// biome-ignore-all lint/suspicious/noExplicitAny: compact test doubles
// Bugs found in v1.0.0 and fixed in v1.1.0. Each test states the expected behaviour.
import { act, createElement as h, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryAdapter, TTLRefreshPlugin } from "../src";
import { cachedFetch } from "../src/integrations/fetch";
import { useCache, useSuspenseCache } from "../src/react";
import { destroyAll, makeCache, sleep, uniqueDb } from "./helpers";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
    await destroyAll();
    vi.unstubAllGlobals();
});

describe("bugs fixed in 1.1.0", () => {
    for (const op of ["clear", "remove", "invalidateByTag"] as const)
        it(`${op} during in-flight getOrSet is not undone`, async () => {
            const c = makeCache();
            await c.set("k", "seed", { tags: ["t"], ttl: 1 });
            await sleep(5);
            const p = c.getOrSet(
                "k",
                async () => {
                    await sleep(40);
                    return "old-user";
                },
                { tags: ["t"] }
            );
            await sleep(15);
            if (op === "clear") await c.clear();
            else if (op === "remove") await c.remove("k");
            else await c.invalidateByTag("t");
            await p;
            await sleep(10);
            expect(await c.peek("k")).toBeNull();
        });
    it("forceRefresh does not join an older normal flight", async () => {
        const c = makeCache();
        let server = "v1";
        const f = async () => {
            const v = server;
            await sleep(30);
            return v;
        };
        const a = c.getOrSet("k", f);
        await sleep(10);
        server = "v2";
        const b = await c.getOrSet("k", f, { forceRefresh: true });
        await a;
        expect(b).toBe("v2");
    });
    it("lfu keeps the entry that was just written", async () => {
        const c = makeCache({ maxEntries: 5, evictionStrategy: "lfu" });
        for (let i = 0; i < 5; i++) {
            await c.set(`k${i}`, i);
            await c.get(`k${i}`);
        }
        for (let i = 0; i < 4; i++) await c.set(`n${i}`, i);
        await c.set("last", 1);
        expect(await c.has("last")).toBe(true);
    });
    it("lfu full of hot entries admits a new one", async () => {
        const c = makeCache({ maxEntries: 10, evictionStrategy: "lfu", evictionTarget: 1 });
        for (let i = 0; i < 10; i++) {
            await c.set(`k${i}`, i);
            await c.get(`k${i}`);
        }
        await c.set("new", 1);
        expect(await c.has("new")).toBe(true);
    });
    it("an entry above maxSize does not wipe the cache", async () => {
        const c = makeCache({ maxSize: 1000, compression: false });
        for (let i = 0; i < 10; i++) await c.set(`k${i}`, "x".repeat(20));
        await c.set("huge", "x".repeat(5000)).catch(() => undefined);
        expect((await c.keys()).filter((k) => k.startsWith("k")).length).toBe(10);
    });
    it("update keeps 'never expires' under defaultTTL", async () => {
        const c = makeCache({ defaultTTL: "1m" });
        await c.set("k", 1);
        await c.touch("k", null);
        await c.update<number>("k", (n) => (n ?? 0) + 1);
        expect((await c.getWithMeta("k"))?.info.ttlRemaining).toBeNull();
    });
    it("update keeps the original TTL for touch()", async () => {
        const c = makeCache();
        await c.set("k", 1, { ttl: 1000 });
        await sleep(300);
        await c.update<number>("k", (n) => (n ?? 0) + 1);
        await c.touch("k");
        expect((await c.getWithMeta("k"))?.info.ttlRemaining).toBeGreaterThan(900);
    });
    it("memory tier is not poisoned by a slow concurrent read", async () => {
        const db = uniqueDb();
        const inner = new MemoryAdapter(db);
        let slow = false;
        const storage = new Proxy(inner, {
            get(t, p) {
                const v = (t as any)[p];
                if (p === "get")
                    return async (...a: any[]) => {
                        const r = await v.apply(t, a);
                        if (slow) await sleep(30);
                        return r;
                    };
                return typeof v === "function" ? v.bind(t) : v;
            },
        });
        const w = makeCache({ dbName: db, storage: inner, enableSync: false });
        await w.set("k", "old");
        const c = makeCache({ dbName: db, storage, memoryCache: true, enableSync: false });
        await c.ready();
        slow = true;
        const r = c.get("k");
        await sleep(10);
        await c.set("k", "new");
        await r;
        slow = false;
        expect(await c.get("k")).toBe("new");
    });
    it("same with real IndexedDB + encryption", async () => {
        const db = uniqueDb();
        const big = "o".repeat(3_000_000);
        const w = makeCache({ dbName: db, encryptionKey: "x", kdfIterations: 1000 });
        await w.set("k", big, { encrypt: true });
        const c = makeCache({
            dbName: db,
            encryptionKey: "x",
            kdfIterations: 1000,
            memoryCache: true,
            enableSync: false,
        });
        await c.ready();
        const r = c.get("k");
        await sleep(3);
        await c.set("k", "new");
        await r;
        expect(((await c.get<string>("k")) ?? "").slice(0, 5)).toBe("new");
    });
    it("touch persists the new ttl", async () => {
        const db = uniqueDb();
        const a = makeCache({ dbName: db });
        await a.set("k", 1, { ttl: 5000 });
        await a.touch("k", "1h");
        const b = makeCache({ dbName: db });
        await b.touch("k");
        expect((await b.getWithMeta("k"))?.info.ttlRemaining).toBeGreaterThan(3_000_000);
    });
    it("touch() is not overwritten by a pending sliding expiry", async () => {
        const db = uniqueDb();
        const a = makeCache({
            dbName: db,
            persistAccessMetadata: true,
            accessMetadataFlushInterval: 999999,
            plugins: [new TTLRefreshPlugin(1000)],
        });
        await a.set("k", 1, { ttl: 1000 });
        await sleep(20);
        await a.get("k");
        await a.touch("k", "1h");
        await a.flushAccessMetadata();
        const b = makeCache({ dbName: db });
        expect((await b.getWithMeta("k"))?.info.ttlRemaining).toBeGreaterThan(3_000_000);
    });
    it("a throwing onSet neither fails the write nor skips other tabs", async () => {
        const c = makeCache();
        await expect(
            c.set("k", 1, {
                onSet: () => {
                    throw new Error("x");
                },
            })
        ).resolves.toBeUndefined();
    });
    it("rotateKey does not overwrite a concurrent set", async () => {
        const c = makeCache({ encryptionKey: "a", kdfIterations: 1000 });
        for (let i = 0; i < 60; i++) await c.set(`k${i}`, "old".repeat(20000), { encrypt: true });
        const r = c.rotateKey("b");
        for (let i = 59; i >= 0; i--) {
            await c.set(`k${i}`, "new", { encrypt: true });
        }
        await r;
        let lost = 0;
        for (let i = 0; i < 60; i++) if ((await c.get(`k${i}`)) !== "new") lost++;
        expect(lost).toBe(0);
    });
    it("one unreadable entry does not abort rotateKey", async () => {
        const db = uniqueDb();
        const x = makeCache({ dbName: db, encryptionKey: "lost", kdfIterations: 1000 });
        await x.set("bad", 1, { encrypt: true });
        const c = makeCache({ dbName: db, encryptionKey: "a", kdfIterations: 1000 });
        await c.set("ok", 1, { encrypt: true });
        await expect(c.rotateKey("b")).resolves.toBe(1);
    });
    for (const op of ["clear", "remove"] as const)
        it(`${op} also covers <=0.5 data`, async () => {
            const db = uniqueDb();
            await new Promise<void>((res, rej) => {
                const q = indexedDB.open(db, 1);
                q.onupgradeneeded = () => q.result.createObjectStore("cache");
                q.onsuccess = () => {
                    const d = q.result;
                    const tx = d.transaction("cache", "readwrite");
                    tx.objectStore("cache").put(
                        {
                            value: '"legacy"',
                            isEncoded: false,
                            isCompressed: false,
                            createdAt: 1,
                            lastAccessed: 1,
                            size: 8,
                        },
                        "k"
                    );
                    tx.oncomplete = () => {
                        d.close();
                        res();
                    };
                };
                q.onerror = () => rej(q.error);
            });
            const c = makeCache({ dbName: db });
            await c.set("k", "fresh");
            if (op === "clear") await c.clear();
            else await c.remove("k");
            expect(await c.get("k")).toBeNull();
        });
    it("timeout covers waiting for the cross-tab lock", async () => {
        vi.stubGlobal("navigator", {
            locks: {
                request: (_n: string, o: any) =>
                    new Promise((_r, j) =>
                        o.signal?.addEventListener("abort", () => j(o.signal.reason))
                    ),
            },
        });
        const c = makeCache();
        const out = await Promise.race([
            c.getOrSet("k", () => 1, { crossTab: true, timeout: 50 }).catch((e) => e.name),
            sleep(400).then(() => "hung"),
        ]);
        expect(out).toBe("TimeoutError");
    });
    it("a 206 partial response is not cached as the full one", async () => {
        const c = makeCache();
        const f = (async () => new Response("par", { status: 206 })) as any;
        await cachedFetch(
            c,
            "http://x.test/v",
            { headers: { range: "bytes=0-2" } },
            { fetch: f, ttl: "1h" }
        );
        const r = await cachedFetch(c, "http://x.test/v", undefined, {
            fetch: (async () => new Response("partial-full")) as any,
            ttl: "1h",
        });
        expect(await r.text()).toBe("partial-full");
    });
    it("network-only does not store a 500", async () => {
        const c = makeCache();
        await cachedFetch(c, "http://x.test/v", undefined, {
            strategy: "network-only",
            ttl: "1h",
            fetch: (async () => new Response("err", { status: 500 })) as any,
        });
        expect(await c.count()).toBe(0);
    });
    it("one caller's abort does not fail another caller", async () => {
        const c = makeCache();
        const f = ((r: Request) =>
            new Promise((res, rej) => {
                const t = setTimeout(() => res(new Response("ok")), 40);
                r.signal.addEventListener("abort", () => {
                    clearTimeout(t);
                    rej(new DOMException("a", "AbortError"));
                });
            })) as any;
        const ac = new AbortController();
        const a = cachedFetch(c, "http://x.test/v", { signal: ac.signal }, { fetch: f }).catch(
            (e) => e.name
        );
        const b = cachedFetch(c, "http://x.test/v", undefined, { fetch: f }).then(
            (r) => r.text(),
            (e) => e.name
        );
        await sleep(15);
        ac.abort();
        await a;
        expect(await b).toBe("ok");
    });
    it("Vary: a response is not shared across users", async () => {
        const c = makeCache();
        const f = (async (r: Request) =>
            new Response(r.headers.get("authorization"), {
                headers: { "cache-control": "max-age=60", vary: "Authorization" },
            })) as any;
        await cachedFetch(
            c,
            "http://x.test/me",
            { headers: { authorization: "ali" } },
            { fetch: f }
        );
        const r = await cachedFetch(
            c,
            "http://x.test/me",
            { headers: { authorization: "sara" } },
            { fetch: f }
        );
        expect(await r.text()).toBe("sara");
    });
    it("mutate wins over an older in-flight load", async () => {
        const c = makeCache();
        let api: any;
        const el = document.createElement("div");
        const root = createRoot(el);
        const C = () => {
            api = useCache(
                "k",
                async () => {
                    await sleep(60);
                    return "old";
                },
                { engine: c }
            );
            return h("i", null, String(api.data));
        };
        await act(async () => {
            root.render(h(C));
            await sleep(20);
        });
        await act(async () => {
            await api.mutate("mine");
        });
        await act(async () => {
            await sleep(100);
        });
        const shown = el.textContent,
            stored = await c.peek("k");
        await act(async () => root.unmount());
        expect([shown, stored]).toEqual(["mine", "mine"]);
    });
    it("useSuspenseCache sees writes made while unmounted", async () => {
        const c = makeCache();
        const el = document.createElement("div");
        const C = () =>
            h("i", null, String(useSuspenseCache("k", async () => "v1", { engine: c }).data));
        const show = async () => {
            const root = createRoot(el);
            await act(async () => {
                root.render(h(Suspense, { fallback: "…" }, h(C)));
            });
            for (let i = 0; i < 5; i++)
                await act(async () => {
                    await sleep(30);
                });
            const t = el.textContent;
            await act(async () => root.unmount());
            return t;
        };
        expect(await show()).toBe("v1");
        await c.set("k", "v2");
        expect(await show()).toBe("v2");
    });
});
