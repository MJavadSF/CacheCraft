# Benchmarks

Run with `npm run bench` (real Chromium via Playwright; IndexedDB on a localhost origin).
Numbers vary between runs and machines by roughly ±30 %; compare libraries within one run.
CacheCraft does more per call than a bare key-value store (expiry, decoding, stats, events, access tracking).
Chromium 159.0.8154.112 · 2026-12-23 · 200 keys, ~1 KB JSON values

| Benchmark | ops/sec | mean (ms) | p99 (ms) |
|---|---:|---:|---:|
| get · CacheCraft | 3,737 | 0.310 | 0.722 |
| get · CacheCraft + memoryCache | 483,880 | 0.002 | 0.100 |
| get · idb-keyval | 5,969 | 0.210 | 0.500 |
| get · localForage | 5,836 | 0.220 | 0.600 |
| get · Dexie | 5,930 | 0.231 | 0.600 |
| set · CacheCraft | 2,586 | 0.437 | 1.000 |
| set · idb-keyval | 3,625 | 0.319 | 0.890 |
| set · localForage | 4,120 | 0.301 | 0.900 |
| set · Dexie | 3,065 | 0.433 | 0.900 |
| getMany(50) · CacheCraft | 137 | 7.665 | 11.696 |
| bulkGet(50) · Dexie | 266 | 3.880 | 9.980 |
| getOrSet (hit) · CacheCraft | 4,217 | 0.267 | 0.600 |
