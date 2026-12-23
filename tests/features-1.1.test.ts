import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { type CacheEngine, type CacheError, MemoryAdapter } from "../src";
import { cachedFetch } from "../src/integrations/fetch";
import { cacheStore } from "../src/integrations/svelte";
import { useCache } from "../src/integrations/vue";
import { destroyAll, makeCache, sleep, uniqueDb } from "./helpers";

afterEach(async () => {
    await destroyAll();
    vi.unstubAllGlobals();
});

const remaining = async (cache: CacheEngine, key: string) =>
    (await cache.getWithMeta(key))?.info.ttlRemaining;

describe("ttl: null and functions", () => {
    it("null never expires, whatever defaultTTL says", async () => {
        const cache = makeCache({ defaultTTL: "1m" });
        await cache.set("a", 1, { ttl: null });
        await cache.setBlob("b", new Blob(["x"]), { ttl: null });
        await cache.batchSet([{ key: "c", value: 1, options: { ttl: null } }]);
        await cache.getOrSet("d", () => 1, { ttl: null });
        for (const key of ["a", "b", "c", "d"]) {
            const [m] = await cache.queryMeta({ pattern: key });
            expect(m?.expiresAt, key).toBeUndefined();
        }
    });

    it("a function computes the ttl from the value", async () => {
        const cache = makeCache({ defaultTTL: 5000 });
        const ttl = (v: { ttl?: number | null }) => v.ttl;
        await cache.getOrSet("n", () => ({ ttl: 90_000 }), { ttl });
        await cache.set("never", { ttl: null }, { ttl });
        await cache.set("default", {}, { ttl });
        expect(await remaining(cache, "n")).toBeGreaterThan(80_000);
        expect(await remaining(cache, "never")).toBeNull();
        expect(await remaining(cache, "default")).toBeLessThanOrEqual(5000);
    });
});

describe("shouldCache", () => {
    it("returns the value without storing it", async () => {
        const cache = makeCache();
        const shouldCache = (v: number[]) => v.length > 0;
        expect(await cache.getOrSet("k", () => [] as number[], { shouldCache })).toEqual([]);
        expect(await cache.has("k")).toBe(false);
        await cache.getOrSet("k", () => [1], { shouldCache });
        expect(await cache.get("k")).toEqual([1]);
    });
});

describe("keepStale / maxStale", () => {
    it("cleanup and plain reads keep what maxStale promises", async () => {
        const cache = makeCache();
        const opt = { ttl: 5, fallbackToStale: true, maxStale: "1h" } as const;
        await cache.getOrSet("k", () => "v", opt);
        await cache.set("plain", "x", { ttl: 5 });
        await sleep(15);
        expect(await cache.cleanup()).toBe(1);
        expect(await cache.get("k")).toBeNull();
        expect(await cache.has("k")).toBe(false);
        const down = () => {
            throw new Error("down");
        };
        expect(await cache.getOrSet("k", down, opt)).toBe("v");
    });

    it("is deleted once the stale window is over", async () => {
        const cache = makeCache();
        await cache.set("k", 1, { ttl: 5, keepStale: 10 });
        await sleep(30);
        expect(await cache.cleanup()).toBe(1);
    });
});

describe("getOrSetMany", () => {
    it("loads only the missing keys, once, and keeps the order", async () => {
        const cache = makeCache();
        await cache.set("b", "cached");
        const loader = vi.fn(async (keys: string[]) => new Map(keys.map((k) => [k, `v-${k}`])));
        const out = await cache.getOrSetMany(["a", "b", "c", "a"], loader, {
            ttl: "1m",
            tags: ["t"],
        });
        expect([...out]).toEqual([
            ["a", "v-a"],
            ["b", "cached"],
            ["c", "v-c"],
        ]);
        expect(loader).toHaveBeenCalledTimes(1);
        expect(loader.mock.calls[0]?.[0]).toEqual(["a", "c"]);
        await cache.getOrSetMany(["a", "b", "c"], loader);
        expect(loader).toHaveBeenCalledTimes(1);
        expect(await cache.keysByTag("t")).toEqual(["a", "c"]);
    });

    it("accepts objects and aligned arrays; missing values are left out", async () => {
        const cache = makeCache();
        expect([...(await cache.getOrSetMany<number>(["a", "b"], () => ({ a: 1 })))]).toEqual([
            ["a", 1],
        ]);
        expect([...(await cache.getOrSetMany<number>(["x", "y"], () => [undefined, 2]))]).toEqual([
            ["y", 2],
        ]);
        expect(await cache.count()).toBe(2);
        await expect(cache.getOrSetMany(["p", "q"], () => [1])).rejects.toThrow(/1 values for 2/);
    });

    it("shares in-progress work with getOrSet in both directions", async () => {
        const cache = makeCache();
        const single = vi.fn(async () => {
            await sleep(30);
            return "single";
        });
        const loader = vi.fn(async (keys: string[]) => {
            await sleep(30);
            return keys.map(() => "many");
        });
        const a = cache.getOrSet("a", single);
        await sleep(10);
        const many = cache.getOrSetMany(["a", "b"], loader);
        await sleep(10);
        const b = cache.getOrSet("b", single);
        expect([...(await many).values()]).toEqual(["single", "many"]);
        expect([await a, await b]).toEqual(["single", "many"]);
        expect(single).toHaveBeenCalledTimes(1);
        expect(loader.mock.calls[0]?.[0]).toEqual(["b"]);
    });

    it("retries, times out, aborts, and applies shouldCache / forceRefresh", async () => {
        const cache = makeCache();
        let calls = 0;
        const flaky = (keys: string[]) => {
            if (++calls === 1) throw new Error("flaky");
            return keys.map(() => calls);
        };
        await cache.getOrSetMany(["a", "b"], flaky, {
            retry: { retries: 1, delay: 1 },
            shouldCache: () => true,
        });
        expect(calls).toBe(2);
        const forced = await cache.getOrSetMany(["a"], flaky, { forceRefresh: true });
        expect(forced.get("a")).toBe(3);
        await cache.getOrSetMany(["n"], () => [0], { shouldCache: (v) => v > 0 });
        expect(await cache.has("n")).toBe(false);
        const never = () => new Promise<never[]>(() => undefined);
        await expect(cache.getOrSetMany(["t"], never, { timeout: 10 })).rejects.toMatchObject({
            code: "TIMEOUT",
        });
        const controller = new AbortController();
        let inner: AbortSignal | undefined;
        const aborted = cache.getOrSetMany(
            ["z"],
            (_k, ctx) => {
                inner = ctx.signal;
                return never();
            },
            { signal: controller.signal }
        );
        await sleep(5);
        controller.abort();
        await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
        expect(inner?.aborted).toBe(true);
    });

    it("does not store a key that was removed meanwhile", async () => {
        const cache = makeCache();
        const p = cache.getOrSetMany(["a", "b"], async (keys) => {
            await sleep(30);
            return keys.map(() => 1);
        });
        await sleep(10);
        await cache.remove("a");
        expect((await p).size).toBe(2);
        expect(await cache.keys()).toEqual(["b"]);
    });
});

describe("storage fallback chain", () => {
    it("uses the first backend that works and reports the skipped one", async () => {
        const errors: Error[] = [];
        const broken = new Proxy(new MemoryAdapter(uniqueDb()), {
            get: (t, p) =>
                p === "getSystem"
                    ? async () => {
                          throw new Error("blocked");
                      }
                    : Reflect.get(t, p),
        });
        const cache = makeCache({
            storage: [broken, "memory"],
            onError: (e) => errors.push(e),
        });
        await cache.set("k", new Date(0));
        expect(await cache.get("k")).toEqual(new Date(0));
        expect(cache.info.storage).toBe("memory");
        expect((errors[0] as CacheError).code).toBe("STORAGE_FALLBACK");
        expect(await cache.namespace("ns").count()).toBe(0);
    });

    it("falls back when IndexedDB does not exist, and prefers it when it does", async () => {
        const preferred = makeCache({ storage: ["indexeddb", "memory"] });
        await preferred.set("k", 1);
        expect(preferred.info).toMatchObject({ storage: "indexeddb", persistent: true });
        vi.stubGlobal("indexedDB", undefined);
        const cache = makeCache({ storage: ["indexeddb", "memory"], onError: () => undefined });
        await cache.set("k", 1);
        expect(cache.info).toMatchObject({ storage: "memory", persistent: false });
        expect(await cache.get("k")).toBe(1);
    });

    it("never falls back on a server", async () => {
        vi.stubGlobal("window", undefined);
        vi.stubGlobal("indexedDB", undefined);
        const cache = makeCache({ storage: ["indexeddb", "memory"], onError: () => undefined });
        await expect(cache.set("k", 1)).rejects.toMatchObject({ code: "UNSUPPORTED_ENV" });
    });
});

describe("invalidation while work is in progress", () => {
    it("a removal in another tab outdates this tab's run; an expiry does not", async () => {
        const dbName = uniqueDb();
        const a = makeCache({ dbName });
        const b = makeCache({ dbName });
        await b.ready();
        await a.set("k", "seed");
        const run = b.getOrSet("k", () => sleep(60).then(() => "old"), { forceRefresh: true });
        await sleep(15);
        await a.remove("k");
        await run;
        expect(await a.get("k")).toBeNull();

        await a.set("e", 0, { ttl: 1 });
        await sleep(15);
        const kept = b.getOrSet<string>("e", () => sleep(60).then(() => "new"), {
            forceRefresh: true,
        });
        await sleep(15);
        await a.cleanup();
        await kept;
        expect(await b.get("e")).toBe("new");
    });

    it("clear() during cachedFetch keeps the response out", async () => {
        const cache = makeCache();
        const fetch = (async () => {
            await sleep(40);
            return new Response("mine", { headers: { "cache-control": "max-age=60" } });
        }) as unknown as typeof globalThis.fetch;
        const p = cachedFetch(cache, "https://api.test/me", undefined, { fetch });
        await sleep(15);
        await cache.clear();
        expect(await (await p).text()).toBe("mine");
        expect(await cache.count()).toBe(0);
    });

    it("an explicit set beats an older getOrSet run", async () => {
        const cache = makeCache({ memoryCache: true });
        const run = cache.getOrSet("k", () => sleep(40).then(() => "old"));
        await sleep(10);
        await cache.set("k", "new");
        expect(await run).toBe("old");
        expect(await cache.get("k")).toBe("new");
    });

    it("mutate wins in Vue and Svelte too", async () => {
        const cache = makeCache();
        const slow = () => sleep(60).then(() => "old");
        const vue = useCache("v", slow, { engine: cache });
        const svelte = cacheStore(cache, "s", slow);
        let shown: unknown;
        const off = svelte.subscribe((s) => {
            shown = s.data;
        });
        await sleep(15);
        await vue.mutate("mine");
        await svelte.mutate("mine");
        await sleep(90);
        await nextTick();
        expect([vue.data.value, shown]).toEqual(["mine", "mine"]);
        expect(vue.isValidating.value).toBe(false);
        expect(await cache.getMany(["v", "s"])).toEqual(
            new Map([
                ["v", "mine"],
                ["s", "mine"],
            ])
        );
        off();
    });
});

describe("oversized entries", () => {
    it("are reported, and don't leave the old value behind", async () => {
        const errors: string[] = [];
        const cache = makeCache({
            maxSize: 1000,
            compression: false,
            tagQuotas: { img: { maxSize: 100 } },
            onError: (e) => errors.push((e as CacheError).code),
        });
        await cache.set("k", "small");
        await cache.set("k", "x".repeat(5000));
        expect(await cache.get("k")).toBeNull();
        const [r1, r2] = await cache.batchSet<unknown>([
            { key: "a", value: "x".repeat(200), options: { tags: ["img"] } },
            { key: "b", value: 1 },
        ]);
        expect([r1?.success, r2?.success]).toEqual([false, true]);
        expect(errors).toEqual(["ENTRY_TOO_LARGE", "ENTRY_TOO_LARGE"]);
    });

    it("a batch larger than the budget still ends within it", async () => {
        const cache = makeCache({ maxEntries: 5 });
        await cache.batchSet(Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, value: i })));
        expect(await cache.count()).toBe(5);
    });
});

describe("cachedFetch: stale directives", () => {
    const server = (cacheControl: string) => {
        const state = { status: 200, calls: 0 };
        const fetch = (async () => {
            state.calls++;
            return new Response(`v${state.calls}`, {
                status: state.status,
                headers: { "cache-control": cacheControl },
            });
        }) as unknown as typeof globalThis.fetch;
        const cache = makeCache();
        const get = async () => {
            const r = await cachedFetch(cache, "https://api.test/d", undefined, { fetch });
            return [await r.text(), r.headers.get("x-cachecraft-cache")];
        };
        return { state, cache, get };
    };

    it("stale-while-revalidate serves stale once and refreshes in the background", async () => {
        const { get, cache } = server("max-age=0, stale-while-revalidate=60");
        expect(await get()).toEqual(["v1", "MISS"]);
        await sleep(5);
        await cache.cleanup();
        expect(await get()).toEqual(["v1", "STALE"]);
        await sleep(30);
        expect(await get()).toEqual(["v2", "STALE"]);
    });

    it("stale-if-error replaces a 5xx, and only then", async () => {
        const { get, state } = server("max-age=0, stale-if-error=60");
        await get();
        await sleep(5);
        state.status = 503;
        expect(await get()).toEqual(["v1", "STALE"]);
        state.status = 404;
        expect(await get()).toEqual(["v3", "MISS"]);
    });
});

/**
 * A storage whose operations take effect at once but report back late, in order — what a
 * busy IndexedDB looks like to a tab while another tab writes.
 */
function laggy(dbName: string, delay: () => number): MemoryAdapter {
    let last: Promise<unknown> = Promise.resolve();
    return new Proxy(new MemoryAdapter(dbName), {
        get(target, name) {
            const member = Reflect.get(target, name);
            if (typeof member !== "function") return member;
            return (...args: unknown[]) => {
                const result = member.apply(target, args);
                const previous = last;
                last = (async () => {
                    await previous;
                    await sleep(delay());
                })();
                return last.then(() => result);
            };
        },
    });
}

describe("concurrency", () => {
    it("another tab's write during our own set is not hidden by the memory tier", async () => {
        const dbName = uniqueDb();
        const a = makeCache({ dbName, storage: laggy(dbName, () => 30), memoryCache: true });
        const b = makeCache({ dbName, storage: "memory" });
        await Promise.all([a.ready(), b.ready()]);
        const mine = a.set("k", "a");
        await sleep(5);
        await b.set("k", "b");
        await mine;
        await sleep(120);
        expect(await b.get("k")).toBe("b");
        expect(await a.get("k")).toBe("b");
    });

    it("memory, index and storage agree after random concurrent work", async () => {
        let seed = 7;
        const random = (n: number) => {
            seed = (seed * 48271) % 2147483647;
            return seed % n;
        };
        for (let round = 0; round < 15; round++) {
            const dbName = uniqueDb();
            const config = { dbName, encryptionKey: "k", kdfIterations: 1000 };
            const open = () =>
                makeCache({
                    ...config,
                    memoryCache: true,
                    // Every other round: a storage with unpredictable latency.
                    storage: round % 2 ? laggy(dbName, () => random(4)) : "memory",
                });
            const a = open();
            const b = open();
            const jobs: Array<Promise<unknown>> = [];
            for (let i = 0; i < 80; i++) {
                const cache = random(3) ? a : b;
                const key = `k${random(4)}`;
                const encrypt = random(2) === 0;
                const options = { encrypt, tags: [key] };
                const work = [
                    () => cache.set(key, `set-${i}`.repeat(1 + random(400)), options),
                    () => cache.get(key),
                    () => cache.remove(key),
                    () => cache.getOrSet(key, () => sleep(random(6)).then(() => `f-${i}`), options),
                    () => cache.getOrSetMany([key, "k0"], (ks) => ks.map(() => `m-${i}`), options),
                    () => cache.update<string>(key, (v) => `${v ?? ""}u`.slice(-50)),
                    () => cache.invalidateByTag(key),
                    () => (random(6) ? cache.touch(key, "1h") : cache.clear()),
                ][random(8)] as () => Promise<unknown>;
                jobs.push(work());
                if (random(3) === 0) await sleep(random(3));
            }
            await Promise.all(jobs);
            await sleep(60);
            const truth = makeCache({ ...config, storage: "memory" });
            for (const key of ["k0", "k1", "k2", "k3"]) {
                const stored = await truth.peek(key);
                expect(await a.get(key), `a ${key} round ${round}`).toEqual(stored);
                expect(await b.get(key), `b ${key} round ${round}`).toEqual(stored);
            }
            expect((await a.keys()).sort()).toEqual((await truth.keys()).sort());
        }
    });
});
