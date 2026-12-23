import { toError } from "../errors";
import type { StorageAdapter, StoredMeta, StoredRecord, WriteOp, WriteResult } from "./types";

// ==============================
// Deferred adapter
//
// Forwards to an adapter chosen on first use. Used for backends whose code is loaded
// lazily (OPFS) and for fallback chains (`storage: ["indexeddb", "memory"]`), where the
// first candidate that answers a read is kept.
// ==============================

export type StorageCandidate = {
    kind: string;
    persistent: boolean;
    load: () => StorageAdapter | Promise<StorageAdapter>;
};

type Blockable = { onBlocked?: (listener: () => void) => () => void };

export class DeferredAdapter implements StorageAdapter {
    private pending: Promise<StorageAdapter> | null = null;
    private current: StorageAdapter | null = null;
    private readonly blockedListeners = new Set<() => void>();

    constructor(
        private readonly candidates: readonly StorageCandidate[],
        /** Called for every candidate that was skipped. */
        private readonly onSkip?: (kind: string, error: Error) => void
    ) {}

    get kind(): string {
        return this.current?.kind ?? this.candidates[0]?.kind ?? "none";
    }

    get persistent(): boolean {
        return this.current?.persistent ?? this.candidates[0]?.persistent ?? false;
    }

    onBlocked(listener: () => void): () => void {
        this.blockedListeners.add(listener);
        return () => this.blockedListeners.delete(listener);
    }

    private active(): Promise<StorageAdapter> {
        if (!this.pending) {
            const pending = this.choose();
            this.pending = pending;
            pending.catch(() => {
                if (this.pending === pending) this.pending = null; // allow a retry
            });
        }
        return this.pending;
    }

    private async choose(): Promise<StorageAdapter> {
        let lastError: unknown;
        for (const [i, candidate] of this.candidates.entries()) {
            try {
                const adapter = await candidate.load();
                (adapter as Blockable).onBlocked?.(() => {
                    for (const listener of this.blockedListeners) listener();
                });
                // Some browsers expose a backend that fails on first use: probe it.
                if (this.candidates.length > 1) await adapter.getSystem("probe");
                this.current = adapter;
                return adapter;
            } catch (error) {
                lastError = error;
                if (i < this.candidates.length - 1) this.onSkip?.(candidate.kind, toError(error));
            }
        }
        throw lastError;
    }

    async loadMeta(namespace: string): Promise<Array<[string, StoredMeta]>> {
        return (await this.active()).loadMeta(namespace);
    }
    async getMeta(namespace: string, keys: readonly string[]): Promise<Map<string, StoredMeta>> {
        return (await this.active()).getMeta(namespace, keys);
    }
    async get(namespace: string, keys: readonly string[]): Promise<Map<string, StoredRecord>> {
        return (await this.active()).get(namespace, keys);
    }
    async write(namespace: string, ops: readonly WriteOp[]): Promise<WriteResult> {
        return (await this.active()).write(namespace, ops);
    }
    async clear(namespace: string): Promise<void> {
        return (await this.active()).clear(namespace);
    }
    async getSystem(key: string): Promise<unknown> {
        return (await this.active()).getSystem(key);
    }
    async initSystem(key: string, create: () => unknown): Promise<unknown> {
        return (await this.active()).initSystem(key, create);
    }
    async migrateLegacy(
        namespace: string,
        key: string,
        convert: (legacy: unknown) => StoredRecord | undefined
    ): Promise<StoredRecord | undefined> {
        return (await this.active()).migrateLegacy?.(namespace, key, convert);
    }
    async legacyKeys(): Promise<string[]> {
        return (await (await this.active()).legacyKeys?.()) ?? [];
    }
    async hasLegacy(): Promise<boolean> {
        return (await (await this.active()).hasLegacy?.()) ?? false;
    }
    async deleteLegacy(namespace: string, keys?: readonly string[]): Promise<void> {
        await (await this.active()).deleteLegacy?.(namespace, keys);
    }
    async dropLegacy(): Promise<number> {
        return (await (await this.active()).dropLegacy?.()) ?? 0;
    }

    close(): void {
        this.current?.close();
    }
}
