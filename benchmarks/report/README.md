# PostgreSQL benchmark · results

[Run and methodology](../README.md) · [Data and checksums](summary.json)

**3 independent passes · 8 adapters · one complete run.**
Run: `2026-12-13T00-16-47-003Z-f36372bf`. All numbers are recomputed from this run's verified raw samples.

![Every pass: keyset latency, bulk INSERT, point throughput and client construction](../../docs/assets/benchmarks.svg)

## Common operations

Each cell shows the typical time in **milliseconds** for one operation at a time. Lower is faster. The clock includes building the query, binding parameters, running the SQL and decoding the result. INSERT 500 measures the entire batch.

Read down a column to compare the same work. Point looks up a user by ID. List + JOIN reads 20 posts with their authors. Nested keyset reads 50 users after a given ID, with up to three posts each and their tags.

| Adapter | Point | List + JOIN | Nested keyset | INSERT 1 | INSERT 500 | UPDATE |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 0.012 | 0.090 | 1.044 | 0.780 | 4.389 | 0.707 |
| Bun.SQL (page first) | 0.012 | 0.086 | 0.998 | 0.640 | 3.919 | 0.613 |
| Symmetria | 0.015 | 0.107 | 1.036 | 0.776 | 4.718 | 0.709 |
| Drizzle | 0.058 | 0.147 | 1.532 | 0.768 | 8.644 | 0.713 |
| Kysely | 0.017 | 0.142 | 0.966 | 0.749 | 5.046 | 0.681 |
| Prisma (join) | 0.040 | 0.121 | 2.184 | 0.760 | 21.063 | 0.735 |
| Prisma (query) | 0.043 | 0.214 | 1.992 | 0.799 | 21.283 | 0.798 |

Expand a scenario below for slower calls, operations per second and SQL statement counts. The prepared Symmetria variant runs only in the three OFFSET scenarios, so it has no row in this overview.

## Reading the results

- **p50** is the middle time in a pass: half the samples took that long or less. The overview and detailed tables report the middle of the pass results. Brackets give the lowest and highest pass results, not a prediction for a future run.
- **p95 and p99** show slower calls. In a pass, about 95 or 99 out of 100 samples finished within those times. We take the middle result across passes. A dash means a pass had fewer than 100 or 1,000 samples respectively. Each bulk insert pass has only 32 sequential batches.
- **Concurrent ×16** counts completed operations per second with 16 workers. Each worker starts its next operation when the last one finishes. Timing includes the wait for the final operations to finish.
- **SQL/op** counts SQL statements per application operation in the sequential test. Prisma can batch concurrent unique lookups, so one SQL statement can serve several calls.
- Adapter order changes between passes. Every pass and sample is included. The two raw SQL variants use identical queries outside nested reads. Differences between them on those operations show how much timings can vary even for the same SQL.

## Environment

| Setting | Value |
| --- | --- |
| Runtime | Bun 1.4.4 · linux/arm64 |
| Host / VM | Apple M3 Pro / OrbStack |
| Runner cgroup | CPU quota `200000 100000`; RAM `2147483648` bytes |
| Read phase | ≥ 2000 ms and 100 samples; concurrent ≥ 2000 ms |
| Read warm-up | 8 calls on each of 16 connections, then 1000 ms of sequential calls |
| Pool / concurrency | 16 / 16 |
| Dataset | users: 2,000; posts: 40,000; tags: 100; post_tags: 109,747 |
| Dependencies | drizzle-orm 0.45.4; kysely 0.29.7; @prisma/client 7.10.1; @prisma/adapter-pg 7.10.1; pg 8.23.1 |

PostgreSQL: PostgreSQL 16.10 (Debian 16.10-1.pgdg12+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit. Full settings, durability, image IDs and hashes are in `manifest.json`. Source SHA-256: `e5facae3e4aece88be017f375245f3d0f7894beb6dd47a38b58fe25592912150`.

Prisma uses its official adapter-pg/node-postgres; other adapters use Bun.SQL (Kysely through this suite's dialect). This compares those stacks, including their driver costs. SQL and EXPLAIN ANALYZE are captured outside timing.

## Reads

<details>
<summary><strong>Point lookup</strong> · ms/op</summary>

One user by primary key; deterministic ID stream.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 0.012 [0.012–0.013] | 0.021 | 0.051 | 126,629–162,081 |
| Bun.SQL (page first) | 0.012 [0.011–0.013] | 0.025 | 0.053 | 121,733–151,905 |
| Symmetria | 0.015 [0.015–0.016] | 0.061 | 0.071 | 74,853–115,383 |
| Drizzle | 0.058 [0.025–0.060] | 0.068 | 0.102 | 38,588–55,029 |
| Kysely | 0.017 [0.015–0.017] | 0.050 | 0.072 | 85,678–96,298 |
| Prisma (join) | 0.040 [0.040–0.050] | 0.102 | 0.119 | 31,548–38,924 |
| Prisma (query) | 0.043 [0.038–0.044] | 0.085 | 0.161 | 37,564–46,278 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 71,422 | 79,936 [79,863–82,979] | 1.00 |
| Bun.SQL (page first) | 62,339 | 78,308 [73,279–84,215] | 1.00 |
| Symmetria | 48,497 | 50,141 [49,651–51,769] | 1.00 |
| Drizzle | 20,002 | 31,800 [28,468–35,117] | 1.00 |
| Kysely | 43,533 | 46,372 [45,992–52,640] | 1.00 |
| Prisma (join) | 19,066 | 90,386 [77,458–91,467] | 1.00 |
| Prisma (query) | 19,105 | 85,119 [82,491–89,557] | 1.00 |

</details>

<details>
<summary><strong>List + author JOIN</strong> · ms/op</summary>

20 published posts with their author; created_at DESC, id DESC.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 0.090 [0.086–0.092] | 0.112 | 0.169 | 18,316–26,370 |
| Bun.SQL (page first) | 0.086 [0.083–0.089] | 0.103 | 0.114 | 21,857–24,084 |
| Symmetria | 0.107 [0.104–0.113] | 0.138 | 0.305 | 16,676–18,458 |
| Drizzle | 0.147 [0.143–0.154] | 0.184 | 0.398 | 11,862–14,097 |
| Kysely | 0.142 [0.114–0.144] | 0.166 | 0.191 | 13,243–17,102 |
| Prisma (join) | 0.121 [0.119–0.124] | 0.212 | 0.311 | 12,000–14,491 |
| Prisma (query) | 0.214 [0.161–0.240] | 0.300 | 0.572 | 9,079–10,706 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 10,779 | 31,159 [23,205–32,265] | 1.00 |
| Bun.SQL (page first) | 11,060 | 29,950 [25,026–37,912] | 1.00 |
| Symmetria | 8,681 | 26,207 [26,089–27,301] | 1.00 |
| Drizzle | 6,789 | 18,519 [17,973–19,110] | 1.00 |
| Kysely | 6,872 | 19,426 [18,651–24,395] | 1.00 |
| Prisma (join) | 7,161 | 16,614 [12,093–17,362] | 1.00 |
| Prisma (query) | 5,258 | 9,241 [8,919–12,319] | 2.00 |

</details>

<details>
<summary><strong>Nested · first page</strong> · ms/op</summary>

50 users × up to 3 posts × tags; OFFSET 0.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 1.110 [1.090–1.287] | 1.504 | 2.128 | 1,484–1,760 |
| Bun.SQL (page first) | 1.028 [1.004–1.155] | 1.186 | 1.348 | 1,558–1,962 |
| Symmetria | 1.133 [1.083–1.174] | 1.401 | 1.712 | 1,632–1,760 |
| Symmetria (prepared) | 1.022 [0.935–1.062] | 1.299 | 1.700 | 1,817–2,129 |
| Drizzle | 1.387 [1.301–1.481] | 1.837 | 2.278 | 1,274–1,450 |
| Kysely | 1.065 [1.002–1.133] | 1.222 | 1.355 | 1,468–1,992 |
| Prisma (join) | 2.196 [2.166–2.271] | 2.582 | — | 862–887 |
| Prisma (query) | 2.059 [2.055–2.062] | 3.526 | — | 846–928 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 849 | 904 [789–1,074] | 1.00 |
| Bun.SQL (page first) | 946 | 1,036 [963–1,142] | 1.00 |
| Symmetria | 854 | 1,285 [1,158–1,317] | 1.00 |
| Symmetria (prepared) | 944 | 1,364 [1,328–1,525] | 1.00 |
| Drizzle | 687 | 1,422 [1,331–1,569] | 1.00 |
| Kysely | 920 | 1,250 [1,212–1,492] | 1.00 |
| Prisma (join) | 442 | 641 [619–674] | 1.00 |
| Prisma (query) | 436 | 594 [570–695] | 4.00 |

</details>

<details>
<summary><strong>Nested · keyset</strong> · ms/op</summary>

50 users × up to 3 posts × tags; users.id > 1900. No 1900-parent OFFSET discard.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 1.044 [1.037–1.130] | 1.393 | 1.674 | 1,721–1,882 |
| Bun.SQL (page first) | 0.998 [0.992–1.047] | 1.125 | 1.232 | 1,877–1,999 |
| Symmetria | 1.036 [1.035–1.088] | 1.353 | 1.712 | 1,718–1,875 |
| Drizzle | 1.532 [1.435–1.756] | 2.831 | 3.644 | 1,071–1,265 |
| Kysely | 0.966 [0.927–0.992] | 1.166 | 1.404 | 1,962–2,141 |
| Prisma (join) | 2.184 [2.086–2.465] | 2.472 | — | 766–948 |
| Prisma (query) | 1.992 [1.897–2.151] | 3.177 | — | 865–961 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 915 | 1,179 [1,103–1,199] | 1.00 |
| Bun.SQL (page first) | 984 | 1,122 [984–1,228] | 1.00 |
| Symmetria | 929 | 1,472 [1,412–1,503] | 1.00 |
| Drizzle | 603 | 1,401 [960–1,467] | 1.00 |
| Kysely | 985 | 1,420 [1,401–1,677] | 1.00 |
| Prisma (join) | 449 | 680 [661–708] | 1.00 |
| Prisma (query) | 460 | 543 [522–734] | 4.00 |

</details>

## Writes

<details>
<summary><strong>INSERT · one row</strong> · ms/op</summary>

One row with RETURNING id; 256 sequential operations and 64 per concurrent worker.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 0.780 [0.609–0.797] | 0.918 | — | 256–256 |
| Bun.SQL (page first) | 0.640 [0.582–0.700] | 0.804 | — | 256–256 |
| Symmetria | 0.776 [0.714–0.796] | 0.975 | — | 256–256 |
| Drizzle | 0.768 [0.701–1.059] | 0.927 | — | 256–256 |
| Kysely | 0.749 [0.726–0.855] | 0.916 | — | 256–256 |
| Prisma (join) | 0.760 [0.644–0.910] | 0.932 | — | 256–256 |
| Prisma (query) | 0.799 [0.722–0.835] | 1.037 | — | 256–256 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 1,253 | 11,359 [8,941–12,775] | 1.00 |
| Bun.SQL (page first) | 1,521 | 12,705 [11,569–13,902] | 1.00 |
| Symmetria | 1,245 | 10,769 [9,366–10,849] | 1.00 |
| Drizzle | 1,284 | 10,470 [7,070–10,968] | 1.00 |
| Kysely | 1,306 | 11,075 [10,742–12,399] | 1.00 |
| Prisma (join) | 1,285 | 9,103 [7,827–11,428] | 1.00 |
| Prisma (query) | 1,207 | 9,221 [6,009–10,897] | 1.00 |

</details>

<details>
<summary><strong>INSERT · 500 rows</strong> · ms/batch</summary>

500 rows without RETURNING; 32 sequential batches and 4 per worker. One operation is one 500-row batch.

| Adapter | p50 [min–max], ms/batch | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 4.389 [3.906–4.777] | — | — | 32–32 |
| Bun.SQL (page first) | 3.919 [3.808–4.653] | — | — | 32–32 |
| Symmetria | 4.718 [4.693–5.411] | — | — | 32–32 |
| Drizzle | 8.644 [8.547–10.905] | — | — | 32–32 |
| Kysely | 5.046 [4.229–5.291] | — | — | 32–32 |
| Prisma (join) | 21.063 [19.572–21.364] | — | — | 32–32 |
| Prisma (query) | 21.283 [20.735–21.837] | — | — | 32–32 |

| Adapter | Sequential batches/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 222 | 418 [365–426] | 1.00 |
| Bun.SQL (page first) | 241 | 510 [369–525] | 1.00 |
| Symmetria | 208 | 383 [282–395] | 1.00 |
| Drizzle | 113 | 227 [185–230] | 1.00 |
| Kysely | 196 | 435 [348–486] | 1.00 |
| Prisma (join) | 46 | 57 [33–65] | 1.00 |
| Prisma (query) | 46 | 59 [55–59] | 1.00 |

</details>

<details>
<summary><strong>UPDATE · bigint increment</strong> · ms/op</summary>

Atomic views = views + 1 with RETURNING views; 512 sequential operations and 128 per worker.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 0.707 [0.687–0.937] | 0.944 | — | 512–512 |
| Bun.SQL (page first) | 0.613 [0.606–0.682] | 0.974 | — | 512–512 |
| Symmetria | 0.709 [0.686–0.747] | 0.966 | — | 512–512 |
| Drizzle | 0.713 [0.712–0.963] | 1.225 | — | 512–512 |
| Kysely | 0.681 [0.598–0.717] | 0.810 | — | 512–512 |
| Prisma (join) | 0.735 [0.671–0.760] | 1.179 | — | 512–512 |
| Prisma (query) | 0.798 [0.642–0.833] | 1.070 | — | 512–512 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 1,368 | 10,145 [3,464–13,295] | 1.00 |
| Bun.SQL (page first) | 1,470 | 10,413 [9,276–11,732] | 1.00 |
| Symmetria | 1,343 | 10,980 [10,823–11,812] | 1.00 |
| Drizzle | 1,264 | 9,621 [7,877–11,353] | 1.00 |
| Kysely | 1,428 | 10,077 [10,066–12,333] | 1.00 |
| Prisma (join) | 1,212 | 8,770 [7,935–11,560] | 1.00 |
| Prisma (query) | 1,203 | 9,791 [8,426–11,052] | 1.00 |

</details>

## Plan experiment: OFFSET depth

Direct LATERAL and page-first raw return the same data but limit parents at different stages. Kysely can also express page-first SQL. The OFFSET gap belongs to these specific query plans, not an intrinsic ORM or compiler speed ratio.

<details>
<summary><strong>Nested · OFFSET 1000</strong> · ms/op</summary>

Same shape, OFFSET 1000. Tests SQL-plan sensitivity to page depth.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 20.192 [19.542–30.918] | 21.189 | — | 100–102 |
| Bun.SQL (page first) | 1.086 [1.060–1.102] | 1.302 | 1.549 | 1,752–1,812 |
| Symmetria | 1.170 [1.122–1.213] | 1.558 | 1.800 | 1,555–1,660 |
| Symmetria (prepared) | 1.047 [0.998–1.138] | 1.209 | 1.396 | 1,615–2,004 |
| Drizzle | 21.403 [20.594–21.418] | 22.548 | — | 100–100 |
| Kysely | 18.200 [17.076–18.890] | 19.007 | — | 106–117 |
| Prisma (join) | 36.642 [35.584–37.720] | 38.994 | — | 100–100 |
| Prisma (query) | 2.151 [1.846–2.167] | 3.171 | — | 846–993 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 49 | 40 [38–48] | 1.00 |
| Bun.SQL (page first) | 903 | 986 [957–1,033] | 1.00 |
| Symmetria | 791 | 1,149 [804–1,189] | 1.00 |
| Symmetria (prepared) | 933 | 1,176 [1,086–1,345] | 1.00 |
| Drizzle | 47 | 35 [33–35] | 1.00 |
| Kysely | 55 | 39 [38–43] | 1.00 |
| Prisma (join) | 27 | 20 [20–21] | 1.00 |
| Prisma (query) | 434 | 576 [349–649] | 4.00 |

</details>

<details>
<summary><strong>Nested · OFFSET 1900</strong> · ms/op</summary>

Same shape, OFFSET 1900. Compare with page-first raw and keyset to distinguish plan cost from client overhead.

| Adapter | p50 [min–max], ms/op | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 37.963 [37.190–42.322] | 48.434 | — | 100–100 |
| Bun.SQL (page first) | 1.126 [1.089–1.236] | 1.285 | 1.806 | 1,592–1,793 |
| Symmetria | 1.254 [1.231–1.255] | 1.574 | 1.836 | 1,519–1,540 |
| Symmetria (prepared) | 1.075 [1.051–1.177] | 1.217 | 1.425 | 1,648–1,881 |
| Drizzle | 42.460 [39.150–42.816] | 85.247 | — | 100–100 |
| Kysely | 33.567 [31.494–34.671] | 34.835 | — | 100–100 |
| Prisma (join) | 69.105 [64.165–70.909] | 72.027 | — | 100–100 |
| Prisma (query) | 2.193 [1.859–2.981] | 3.283 | — | 594–982 |

| Adapter | Sequential ops/s | Concurrent ×16 [min–max] | SQL/op (seq) |
| --- | ---: | ---: | ---: |
| Bun.SQL (direct LATERAL) | 25 | 23 [23–30] | 1.00 |
| Bun.SQL (page first) | 872 | 870 [839–1,013] | 1.00 |
| Symmetria | 768 | 1,128 [1,066–1,136] | 1.00 |
| Symmetria (prepared) | 908 | 1,031 [976–1,139] | 1.00 |
| Drizzle | 22 | 25 [19–25] | 1.00 |
| Kysely | 30 | 23 [21–27] | 1.00 |
| Prisma (join) | 14 | 11 [11–11] | 1.00 |
| Prisma (query) | 431 | 568 [476–654] | 4.00 |

</details>

## Client only

<details>
<summary><strong>Build + compile · nested query</strong> · µs/build</summary>

Fresh builder and SQL per operation, without database I/O or await. Each sample averages 100 builds; includes construction, not just compilation.

| Adapter | p50 [min–max], µs/build | p95 | p99 | samples/pass |
| --- | ---: | ---: | ---: | ---: |
| Symmetria | 15.743 [15.692–16.803] | 24.208 | 29.648 | 1,064–1,276 |
| Drizzle | 95.080 [92.574–154.921] | 115.541 | — | 117–210 |
| Kysely | 15.971 [15.620–16.393] | 21.012 | 25.526 | 1,153–1,213 |

This scenario measures fresh query construction and synchronous SQL compilation for Symmetria, Drizzle and Kysely. Raw has no ORM compiler; Prisma has no equivalent public synchronous API. Prepared/cache-hit timings are excluded.

</details>

## Scope

One dataset size, mostly uniform relation density, warm cache and concurrency 1/16. Cold starts, WAN, HTTP serialization, sustained writes, transactions, skew and saturation curves are outside this run. Short fixed write budgets measure bursts, not steady-state ingestion capacity.

CPU quotas cap usage without reserving cores. Containers on macOS share the VM and host. Prepared Symmetria has three OFFSET cases only. Prisma query can fetch additional intermediate rows; normalization is only used by the correctness oracle, outside timing.
