# Benchmarks

[Results](report/README.md) · [Machine-readable summary](report/summary.json)

Compare Symmetria, Drizzle, Kysely, Prisma and hand-written Bun.SQL on one
PostgreSQL dataset. The suite checks the rows returned by each implementation
before measuring it.

## Read the report

Start with the operation closest to your application. The same implementation
can be quick at one task and slower at another.

| Question                                      | Where to look                                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| How long does one call take?                  | [Common operations](report/README.md#common-operations) shows typical times in milliseconds. For `INSERT 500` that time covers all 500 rows.        |
| What happens with several requests in flight? | Expand a [read](report/README.md#reads) or [write](report/README.md#writes) to compare completed operations per second with 16 workers.             |
| Why is a deep page slow?                      | Compare [OFFSET plans](report/README.md#plan-experiment-offset-depth) with the nested keyset read. Check when each query limits the users it loads. |
| What does building SQL cost by itself?        | [Client only](report/README.md#client-only) excludes PostgreSQL and measures a new query each time.                                                 |

## Run

Requires Bun, Git and Docker Compose v2. From the repository root:

```sh
bun run --cwd benchmarks docker
```

The launcher builds the pinned runner, compares results with an independent
implementation, captures SQL and execution plans and measures three passes.
Containers and the dedicated disk volume are removed on exit. Output:
`.cache/runs/<run-id>/` inside this folder.

## Workload

| Area        | Scenarios                                                                    |
| ----------- | ---------------------------------------------------------------------------- |
| Reads       | Primary-key lookup; 20 posts + author JOIN; nested first page; nested keyset |
| Writes      | Single INSERT + RETURNING; INSERT 500 rows; atomic bigint UPDATE             |
| Query plans | Nested OFFSET 0 / 1000 / 1900; direct and page-first raw controls            |
| Client      | Fresh nested query construction + SQL, without database I/O                  |

Fixture: 2,000 users, 40,000 posts, 100 tags and 109,747 deterministic links.
Includes empty relations, timestamp ties and bigint values above 2^53.

## Method

- **Environment:** Bun 1.4.4 / PostgreSQL 16.10 images pinned by digest; frozen
  dependencies; 2 CPUs and 2 GiB per container; disk volume; fsync, synchronous
  commit and full-page writes on. Pool size 16. Native architecture.
- **Correctness first:** separate validation processes check ordered reads,
  seven pagination positions, missing/empty results, all 501 inserted rows and
  concurrent increments. The oracle assembles flat database rows independently
  of the adapters.
- **Independent passes:** fresh process/database per adapter/pass, deterministic
  inputs, changing adapter order, full-pool warmup and identical seed checksums.
- **Read timing:** at least 2 seconds and 100 sequential operations; at least 2
  seconds at concurrency 16. Actual wall time includes in-flight drain. Before
  timing, every read runs 8 times on each connection and then sequentially for
  one second (`BENCH_WARMUP_MS`), so a pass does not depend on when the runtime
  finishes compiling the library's code.
- **Write timing:** fixed budgets equalize table growth; reset between phases.
  INSERT 1: 256 sequential / 64 per concurrent worker; INSERT 500: 32 / 4;
  UPDATE: 512 / 128. These are short bursts, not sustained ingestion tests.
- **Timing:** sort the times in each pass and take the middle value. With three
  passes, the report shows the middle of those three values and puts the fastest
  and slowest pass results in brackets. See
  [Reading the results](report/README.md#reading-the-results) for slower calls
  and SQL statement counts.
- **Evidence:** source snapshots, manifests, SQL/plans and raw samples are
  hashed. Reporting validates completeness, budgets, durations and recomputes
  statistics.

Prisma uses node-postgres; other adapters use Bun.SQL, including this suite's
Kysely dialect. Prisma supports concurrent unique-lookup batching. Deep OFFSET
compares specific SQL plans; Kysely can also express page-first SQL. Prepared
Symmetria is labelled separately and only measured for three OFFSET scenarios.

This is one warm, synthetic dataset at concurrency 1/16. It does not measure
HTTP serialization, WAN, cold starts, transactions, skew or saturation curves.
CPU quotas do not reserve cores; macOS containers share the Docker VM and host.

## Develop and publish

From `benchmarks/`, use the run ID printed by the launcher. The example uses the
run in the checked-in report. Replace it with the ID of your local run.

```sh
bun install --frozen-lockfile
bun run generate
bun run check
run=.cache/runs/2026-12-13T00-16-47-003Z-f36372bf
bun run report "$run"
```

`bun run publish "$run"` is a local report generator. It verifies the evidence
and updates `report/README.md`, `report/summary.json`, the SVG chart and the
headline time and table in the root README. The site reads its headline time
from `report/summary.json` at build time. Edit the
[report template](src/render/report.ts) to change the generated text. Keep the
chart, table and report together so readers see one consistent run.

For a short pipeline check only, run the following in `benchmarks/`. The report
generator rejects this shortened run for publication:

```sh
BENCH_PASSES=1 BENCH_SEQ_MS=50 BENCH_CONC_MS=50 BENCH_WARMUP_MS=0 BENCH_MIN_SAMPLES=5 bun run docker
```

Publishing also packs the run (manifest, raw samples, plans and the measured
source) into `.cache/publication/<run-id>.tar.gz`, verifies that the archive
reproduces the same summary, and records its SHA-256 in `report/summary.json`.
The archive stays out of the repository; keep it alongside a published result
when the raw evidence has to be shared.

## Layout

```text
benchmarks/
├── src/        # adapters, workers, harness, rendering and local diagnostics
├── docker/     # pinned runner and PostgreSQL environment
├── fixtures/   # SQL and Prisma schemas
├── report/     # one current report and its summary
└── .cache/     # ignored runs, generated client and profiling output
```

`bun run micro` measures client-side query construction, compilation and
decoding with a stub driver. It prints a local diagnostic table without database
I/O.

Public precedents:
[Drizzle's benchmark dashboard and source](https://orm.drizzle.team/benchmarks),
[Prisma's open comparison suite](https://github.com/prisma/prisma-orm-benchmarks)
and
[Drizzle's Northwind sample results](https://github.com/drizzle-team/drizzle-northwind-benchmarks-pg).
Those workloads and numbers are independent of this suite.
