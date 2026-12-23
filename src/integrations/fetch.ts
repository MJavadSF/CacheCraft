import { bytesToBase64 } from "../base64";
import type { CacheEngine, WriteGuard } from "../cache-engine";
import { optionalDuration } from "../duration";
import { TimeoutError } from "../errors";
import type { Duration } from "../types";

// ==============================
// cachedFetch — fetch() backed by CacheCraft, with HTTP caching semantics.
//
//   const res = await cachedFetch(cache, "/api/products");                 // "http"
//   const res = await cachedFetch(cache, url, init, { strategy: "stale-while-revalidate", ttl: "5m" });
//
// • "http" (default) honours Cache-Control (max-age, no-store, no-cache), Expires,
//   stale-while-revalidate, stale-if-error, and ETag / Last-Modified (conditional
//   requests, 304 refreshes the entry).
// • `Vary` is honoured: a response is only reused for requests with the same values.
// • Concurrent requests for the same key share one network request.
// • Only GET/HEAD are cached, never partial content (Range requests go straight to the
//   network). Bodies are buffered (needed to store them).
// • Responses carry `x-cachecraft-cache: HIT | MISS | STALE | REVALIDATED | BYPASS`.
// ==============================

export type FetchStrategy =
    | "http"
    | "cache-first"
    | "network-first"
    | "stale-while-revalidate"
    | "cache-only"
    | "network-only";

export type CachedFetchOptions = {
    strategy?: FetchStrategy;
    /** Fixed TTL; overrides the response's caching headers. */
    ttl?: Duration;
    /** Cache key (default: `fetch:<METHOD>:<url>` plus `varyHeaders`). */
    key?: string | ((request: Request) => string);
    /** Request headers whose values are part of the key (e.g. `["accept-language"]`). */
    varyHeaders?: string[];
    /**
     * Reuse a response even when the request headers named by its `Vary` differ.
     * Default: false. (Cross-origin, `Vary` is only visible to scripts when the server
     * exposes it; use `varyHeaders` there.)
     */
    ignoreVary?: boolean;
    /** Which responses may be stored. Default: `response.ok`. A 206 never is. */
    cacheable?: (response: Response) => boolean;
    /** network-first: fall back to the cache after this long. */
    networkTimeout?: Duration;
    tags?: readonly string[];
    encrypt?: boolean;
    priority?: number;
    /** Custom fetch implementation (default: global `fetch`). */
    fetch?: typeof fetch;
};

type StoredResponse = {
    url: string;
    status: number;
    statusText: string;
    headers: Array<[string, string]>;
    body: Uint8Array | null;
    storedAt: number;
    /** Fingerprint of the request headers named by the response's `Vary`. */
    vary?: string;
};

type CacheStatus = "HIT" | "MISS" | "STALE" | "REVALIDATED" | "BYPASS";

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function toResponse(stored: StoredResponse, status: CacheStatus): Response {
    const headers = new Headers(stored.headers);
    headers.set("x-cachecraft-cache", status);
    const body = NULL_BODY.has(stored.status)
        ? null
        : (stored.body as Uint8Array<ArrayBuffer> | null);
    const response = new Response(body, {
        status: stored.status,
        statusText: stored.statusText,
        headers,
    });
    try {
        Object.defineProperty(response, "url", { value: stored.url });
    } catch {
        /* read-only in some runtimes */
    }
    return response;
}

async function toStored(response: Response): Promise<StoredResponse> {
    const body = NULL_BODY.has(response.status)
        ? null
        : new Uint8Array(await response.arrayBuffer());
    const headers: Array<[string, string]> = [];
    response.headers.forEach((value, name) => {
        headers.push([name, value]);
    });
    return {
        url: response.url,
        status: response.status,
        statusText: response.statusText,
        headers,
        body,
        storedAt: Date.now(),
    };
}

function header(stored: StoredResponse, name: string): string | undefined {
    return stored.headers.find(([n]) => n.toLowerCase() === name)?.[1];
}

function directives(cacheControl: string | undefined): Map<string, string | true> {
    const out = new Map<string, string | true>();
    for (const part of (cacheControl ?? "").split(",")) {
        const [name, value] = part.trim().split("=");
        if (name) out.set(name.toLowerCase(), value?.replace(/^"|"$/g, "") ?? true);
    }
    return out;
}

/** Header names in `Vary` (`undefined` for `*`: never reusable). */
function varyNames(headers: Headers): string[] | undefined {
    const names = (headers.get("vary") ?? "")
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
        .sort();
    return names.includes("*") ? undefined : names;
}

/**
 * Hash of the varying request headers. They may hold credentials, so the values
 * themselves are never written to storage. `undefined` when hashing is unavailable.
 */
async function varyFingerprint(
    names: readonly string[],
    request: Request
): Promise<string | undefined> {
    if (names.length === 0) return "";
    if (typeof crypto === "undefined" || !crypto.subtle) return undefined;
    const text = JSON.stringify(names.map((name) => [name, request.headers.get(name)]));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return bytesToBase64(new Uint8Array(digest));
}

async function matchesVary(stored: StoredResponse, request: Request): Promise<boolean> {
    const names = varyNames(new Headers(stored.headers));
    if (!names) return false;
    return names.length === 0 || (await varyFingerprint(names, request)) === stored.vary;
}

/** A `delta-seconds` directive in ms. */
function seconds(cc: Map<string, string | true>, name: string): number | undefined {
    const value = cc.get(name);
    return typeof value === "string" && /^\d+$/.test(value) ? Number(value) * 1000 : undefined;
}

const DAY = 86_400_000;

/** How long an expired response stays useful (stale directives, revalidation). */
function staleLifetime(stored: StoredResponse): number {
    const cc = directives(header(stored, "cache-control"));
    const revalidatable =
        header(stored, "etag") !== undefined || header(stored, "last-modified") !== undefined;
    return Math.max(
        seconds(cc, "stale-while-revalidate") ?? 0,
        seconds(cc, "stale-if-error") ?? 0,
        revalidatable ? DAY : 0
    );
}

/** Freshness lifetime from the headers, or `undefined` when the response must not be stored. */
export function freshnessFromHeaders(stored: StoredResponse, now = Date.now()): number | undefined {
    const cc = directives(header(stored, "cache-control"));
    if (cc.has("no-store")) return undefined;
    const validators =
        header(stored, "etag") !== undefined || header(stored, "last-modified") !== undefined;
    if (cc.has("no-cache")) return validators ? 0 : undefined;
    const maxAge = seconds(cc, "max-age");
    if (maxAge !== undefined) return maxAge;
    const expires = header(stored, "expires");
    if (expires !== undefined) {
        const at = Date.parse(expires);
        const date = Date.parse(header(stored, "date") ?? "") || now;
        return Number.isNaN(at) ? 0 : Math.max(at - date, 0);
    }
    const lastModified = Date.parse(header(stored, "last-modified") ?? "");
    if (!Number.isNaN(lastModified)) {
        // Heuristic freshness (RFC 9111 §4.2.2): 10 % of the age, at most a day.
        return Math.min(Math.max(now - lastModified, 0) * 0.1, DAY);
    }
    return validators ? 0 : undefined;
}

/** One network request, shared by every caller that asked for the same thing. */
type NetworkRun = {
    promise: Promise<StoredResponse>;
    guard: WriteGuard;
    controller: AbortController;
    waiters: number;
    /** A background refresh runs to completion whatever its callers do. */
    background: boolean;
};

const inflight = new WeakMap<CacheEngine, Map<string, NetworkRun>>();

/** Follow a run until `signal` aborts; the request itself stops when nobody is left. */
function follow(run: NetworkRun, signal: AbortSignal): Promise<StoredResponse> {
    run.waiters++;
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            leave();
            const reason = signal.reason ?? new DOMException("Aborted", "AbortError");
            if (run.waiters <= 0 && !run.background) run.controller.abort(reason);
            reject(reason);
        };
        const leave = (): void => {
            run.waiters--;
            signal.removeEventListener("abort", onAbort);
        };
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        run.promise.then(
            (value) => {
                leave();
                resolve(value);
            },
            (error) => {
                leave();
                reject(error);
            }
        );
    });
}

function keyFor(request: Request, options: CachedFetchOptions): string {
    if (typeof options.key === "function") return options.key(request);
    if (typeof options.key === "string") return options.key;
    let key = `fetch:${request.method}:${request.url}`;
    for (const name of options.varyHeaders ?? []) {
        key += `|${name.toLowerCase()}=${request.headers.get(name) ?? ""}`;
    }
    return key;
}

async function withTimeout<T>(promise: Promise<T>, ms: number | undefined): Promise<T> {
    if (ms === undefined) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`Network timed out after ${ms}ms`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** Fetch through the cache. Throws like `fetch` on network errors with nothing cached. */
export async function cachedFetch(
    engine: CacheEngine,
    input: RequestInfo | URL,
    init?: RequestInit,
    options: CachedFetchOptions = {}
): Promise<Response> {
    const request = new Request(input, init);
    const doFetch = options.fetch ?? fetch;
    const strategy = options.strategy ?? "http";
    const cacheable =
        (request.method === "GET" || request.method === "HEAD") && !request.headers.has("range");
    if (!cacheable) return doFetch(request);

    const key = keyFor(request, options);
    const { signal } = request;

    /** Store a network response if it may be stored. */
    const save = async (
        guard: WriteGuard,
        response: Pick<Response, "status" | "headers">,
        stored: StoredResponse,
        allowed: boolean
    ): Promise<void> => {
        if (!allowed || response.status === 206) return;
        const names = varyNames(new Headers(stored.headers));
        if (!options.ignoreVary) {
            const vary = names && (await varyFingerprint(names, request));
            if (vary === undefined) return;
            if (vary) stored.vary = vary;
        }
        await store(engine, guard, stored, options);
    };
    const mayStore = (response: Response): boolean =>
        options.cacheable ? options.cacheable(response) : response.ok;

    if (strategy === "network-only") {
        const guard = engine.openGuard(key, options.tags);
        try {
            const response = await doFetch(request);
            const stored = await toStored(response);
            await save(guard, response, stored, mayStore(response));
            return toResponse(stored, "MISS");
        } finally {
            engine.closeGuard(guard);
        }
    }

    let cached = await engine
        .getWithMeta<StoredResponse>(key, { allowStale: true })
        .catch(() => null);
    // Another user's / language's response: neither served nor revalidated.
    if (cached && !options.ignoreVary && !(await matchesVary(cached.value, request))) cached = null;
    const fresh = cached !== null && !cached.info.stale;

    const startNetwork = (conditional: StoredResponse | undefined): NetworkRun => {
        let runs = inflight.get(engine);
        if (!runs) {
            runs = new Map();
            inflight.set(engine, runs);
        }
        const pending = runs;
        // Only identical requests share a response: headers may select another one.
        const headerList: Array<[string, string]> = [];
        request.headers.forEach((value, name) => {
            headerList.push([name, value]);
        });
        const id = JSON.stringify([key, request.url, headerList]);
        const existing = pending.get(id);
        // Not a run that was invalidated (cache cleared) or aborted meanwhile.
        if (existing?.guard.live && !existing.controller.signal.aborted) return existing;

        const guard = engine.openGuard(key, options.tags);
        const controller = new AbortController();
        const load = async (): Promise<StoredResponse> => {
            const headers = new Headers(request.headers);
            const etag = conditional && header(conditional, "etag");
            const lastModified = conditional && header(conditional, "last-modified");
            if (etag) headers.set("if-none-match", etag);
            if (lastModified) headers.set("if-modified-since", lastModified);
            const response = await doFetch(
                new Request(request.clone(), { headers, signal: controller.signal })
            );
            if (response.status === 304 && conditional) {
                // Not modified: refresh headers/lifetime of the cached copy.
                const refreshed: StoredResponse = { ...conditional, storedAt: Date.now() };
                const updates = await toStored(response);
                for (const name of ["cache-control", "expires", "date", "etag", "last-modified"]) {
                    const value = header(updates, name);
                    if (value !== undefined) {
                        refreshed.headers = refreshed.headers.filter(
                            ([n]) => n.toLowerCase() !== name
                        );
                        refreshed.headers.push([name, value]);
                    }
                }
                await save(guard, response, refreshed, true);
                return Object.assign(refreshed, { revalidated: true });
            }
            const stored = await toStored(response);
            await save(guard, response, stored, mayStore(response));
            return stored;
        };
        const run: NetworkRun = {
            guard,
            controller,
            waiters: 0,
            background: false,
            promise: load().finally(() => {
                engine.closeGuard(guard);
                if (pending.get(id) === run) pending.delete(id);
            }),
        };
        run.promise.catch(() => undefined); // delivered to the followers
        pending.set(id, run);
        return run;
    };
    const network = (conditional: StoredResponse | undefined): Promise<StoredResponse> =>
        follow(startNetwork(conditional), signal);
    const refreshInBackground = (conditional: StoredResponse): void => {
        startNetwork(conditional).background = true;
    };

    const fromNetwork = async (conditional?: StoredResponse): Promise<Response> => {
        const stored = await network(conditional);
        const revalidated = (stored as { revalidated?: boolean }).revalidated === true;
        return toResponse(stored, revalidated ? "REVALIDATED" : "MISS");
    };

    switch (strategy) {
        case "cache-only":
            if (cached && fresh) return toResponse(cached.value, "HIT");
            return new Response(null, { status: 504, statusText: "Gateway Timeout (cache-only)" });

        case "stale-while-revalidate":
            if (cached) {
                // Background refresh; a failure keeps serving the stale copy.
                if (!fresh) refreshInBackground(cached.value);
                return toResponse(cached.value, fresh ? "HIT" : "STALE");
            }
            return fromNetwork();

        case "network-first":
            try {
                return await withTimeout(
                    fromNetwork(cached?.value),
                    optionalDuration(options.networkTimeout)
                );
            } catch (error) {
                if (cached && !signal.aborted)
                    return toResponse(cached.value, cached.info.stale ? "STALE" : "HIT");
                throw error;
            }

        case "cache-first":
            if (cached && fresh) return toResponse(cached.value, "HIT");
            try {
                return await fromNetwork(cached?.value);
            } catch (error) {
                if (cached && !signal.aborted) return toResponse(cached.value, "STALE");
                throw error;
            }

        default: {
            // "http"
            if (!cached) return fromNetwork();
            if (fresh) return toResponse(cached.value, "HIT");
            const cc = directives(header(cached.value, "cache-control"));
            const strict = cc.has("must-revalidate") || cc.has("no-cache");
            const staleFor = Date.now() - (cached.info.expiresAt ?? 0);
            if (!strict && staleFor < (seconds(cc, "stale-while-revalidate") ?? 0)) {
                refreshInBackground(cached.value);
                return toResponse(cached.value, "STALE");
            }
            try {
                const response = await fromNetwork(cached.value);
                const failed = [500, 502, 503, 504].includes(response.status);
                if (failed && !strict && staleFor < (seconds(cc, "stale-if-error") ?? 0))
                    return toResponse(cached.value, "STALE");
                return response;
            } catch (error) {
                if (!signal.aborted && !cc.has("must-revalidate"))
                    return toResponse(cached.value, "STALE");
                throw error;
            }
        }
    }
}

async function store(
    engine: CacheEngine,
    guard: WriteGuard,
    stored: StoredResponse,
    options: CachedFetchOptions
): Promise<void> {
    const explicit = optionalDuration(options.ttl);
    const ttl = explicit ?? freshnessFromHeaders(stored);
    if (ttl === undefined) return; // no-store, or nothing to revalidate with
    await engine
        .setGuarded(guard, stored, {
            ttl,
            keepStale: staleLifetime(stored),
            ...(options.tags ? { tags: options.tags } : {}),
            ...(options.encrypt ? { encrypt: true } : {}),
            ...(options.priority !== undefined ? { priority: options.priority } : {}),
            // Bodies are usually already compressed (gzip/br on the wire, images).
            compress: false,
        })
        .catch(() => undefined); // caching is best-effort; the response is still returned
}

/**
 * A request handler for Service Workers and Workbox routes:
 *
 *   self.addEventListener("fetch", (e) => e.respondWith(handler({ request: e.request })));
 *   registerRoute(({ url }) => url.pathname.startsWith("/api/"), handler);   // Workbox
 */
export function createFetchHandler(
    engine: CacheEngine,
    options: CachedFetchOptions = {}
): (context: { request: Request }) => Promise<Response> {
    return ({ request }) => cachedFetch(engine, request, undefined, options);
}
