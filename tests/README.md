# Tests

Run commands from the repository root. Start without a database:

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun run test
```

`bun run test` runs unit, CLI and compile-only type checks. Unit tests set
`SYMMETRIA_FREEZE=1`: accidentally changing a query plan in place fails the
test. The shared test fixtures live in [fixtures](fixtures/keyed-schema.ts) and
are independent of the [runnable examples](../examples/README.md).

## Choose a suite

| Command                    | Scope                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `bun run test:unit`        | SQL, schema metadata, codecs, immutable queries, transactions, profiling; Kit diffs, lint and presentation      |
| `bun run test:cli`         | Project initialization and migration files in temporary directories                                             |
| `bun run test:types`       | Compile-only API contracts in `runtime/types/*.types.ts`                                                        |
| `bun run test:integration` | Real PostgreSQL reads, writes, precision, pagination, CTEs, rollback, savepoints, concurrency and migrations    |
| `bun run test:drivers`     | Shared built-package tests under native Bun and Node.js: values, cancellation, connection recovery and shutdown |
| `bun run test:packages`    | Packed npm artifacts installed into a fresh application, declarations, bundled runtime and installed CLI        |
| `bun run test:examples`    | Runnable examples, temporary generated migrations, idempotent seeding and final database state                  |

## Run against PostgreSQL

Use a [dedicated test database](../CONTRIBUTING.md#build-and-test). Most tests
create and drop unique schemas. Migration verification and the installed README
walkthrough also create temporary databases, so the role needs `CREATEDB`. For a
new isolated test, see
[`testDatabase()`](../docs/reference.md#isolate-tests-with-testdatabase).

```sh
export SYMMETRIA_TEST_DATABASE_URL=postgres://user:password@localhost/testdb
bun run test:integration
bun run test:drivers
bun run test:packages
bun run test:examples
```

The integration runner executes the PostgreSQL suite twice, first with Bun.SQL,
then with node-postgres. The driver suite runs the built packages under Bun and
Node.js. `test:integration`, `test:drivers` and `test:examples` fail immediately
without the test URL.

`test:packages` also runs without a database. With a URL, it extracts the schema
and `read.ts` from the [root README](../README.md), migrates an empty database
and checks that the read returns `[]`. It then imports and adopts existing
tables and checks that their rows survive. For a CLI change, run the
database-backed project scenarios that CI selects explicitly:

```sh
bun test tests/kit/cli/project.test.ts --test-name-pattern "with a database:"
```

For the full package checks, use `bun run check:release`. For changes to site
content, also [build the documentation](../site/README.md#local-development).

## What the tests cover

Migration tests exercise transaction boundaries, failed online changes and
repair, timeouts, cancellation, drift detection and baseline adoption.

`*.types.ts` files are compiled, never executed. Negative contracts use
`@ts-expect-error`; exact inferred results use type equality assertions. Runtime
tests verify invalid-input rejection at execution time alongside SQL
compilation, execution and result decoding.

PostgreSQL fixture setup stays next to its scenarios: transaction tests need
independent observer connections, while migrations and nested writes have their
own lifecycle requirements. `support/query-composition.ts` runs the same complex
query regressions through Bun.SQL and node-postgres: three CTEs, window ranking,
prepared filters, nested collections, junctions, wide JSON and cursor ordering.
`runtime/postgres/cursor-plans.test.ts` and the shared aggregate test inspect
EXPLAIN ANALYZE row/loop counts to catch inefficient plans without timing
thresholds.

`support/shapes.ts` exercises callable queries and their complete SQL tool
context on both adapters, including FK-inferred JOINs, repeated sources,
automatic aliases and controls-only composition, plus reusable projections,
exhaustive enum mappings and relation aggregates across pagination, prepared
values, CTEs and codecs.

`support/scope-freshness.ts` changes the tenant between executions of reused
query objects, prepared reads and writes, lookups, pages, streams and nested
relations, and checks that no statement reaches another tenant's rows.
`support/query-correctness.ts` covers results that used to be silently wrong:
CTE names hiding tables, jsonb transforms, prepared LIMITs in terminals,
duplicate upsert keys across chunks, JSON-path operators and `one()` condition
relations with several matches. `support/scoped-writes.ts` checks that a scoped
database never writes a row outside its scope (inserts, chunked and nested
inserts, upserts, updates, savepoints and transactions), and
`support/error-timing.ts` that value errors reject when a query runs while shape
errors throw where it is built. `support/query-consistency.ts` checks that
results are what their static types say: `jsonb(schema)` filters on the stored
input, every arithmetic combination against hand-written SQL, MIN/MAX of JSON
values, booleans and `uuid`, and JSON null under `coalesce()` and
`whereNotNull()`.

`runtime/types/reusable-shapes.types.ts` checks projection identity, exhaustive
enum mappings, aggregate result types and direct-row mutation callbacks.
Installed-package checks exercise these APIs through the public npm exports as
well.

`kit/unit/agent-guide.test.ts` treats the cheat sheet for coding agents,
[`docs/agents.md`](../docs/agents.md), as code. Its TypeScript blocks compile as
one module, and a second time with only the imports the page itself shows. Every
`// wrong:` line must be a type error or throw, every `// =>` comment must be
how the statement's SQL ends, and each name the prose mentions must exist in the
source. The page may not outgrow 17,000 bytes. `test:examples` also runs the
page as a program against PostgreSQL.

`kit/unit/jsdoc-examples.test.ts` does the same for the `@example` blocks in the
JSDoc of both packages, which an editor shows on hover and which ship in the
`.d.ts` files. It collects every example from `packages/runtime/src` and
`packages/kit/src` and type-checks them as one module, written against the
schema of the cheat sheet's first block. Examples that need no rows are then
built against a stand-in database that answers every statement with no rows, so
what throws when a query or a schema is built fails the test. Where a statement
is followed by `// =>`, the SQL it compiles to must end with that text. An
example with `await` needs rows to mean anything and is type-checked only.
`support/jsdoc-examples.ts` says how an example is read.

`packages/declarations.ts` is what a project exports from its database modules.
`test:packages` compiles it with `declaration: true` against the installed
package, then compiles `packages/declarations-use.ts` against the emitted
`.d.ts`, so a type that cannot be written into a declaration file fails there.

## Optional PostgreSQL extensions

The pgvector tests skip with a message if PostgreSQL cannot provide `vector`. CI
uses `pgvector/pgvector` images to include these tests.

The BM25 half of `runtime/postgres/table-search.test.ts` needs the `pg_search`
extension and skips without it. To run it, point the suites at a ParadeDB
server, which has both `pg_search` and `vector`:

```sh
docker run -d --name symmetria-paradedb -e POSTGRES_PASSWORD=secret \
  -p 127.0.0.1:55442:5432 paradedb/paradedb:latest
# Wait for PostgreSQL to accept connections before running the test.
SYMMETRIA_TEST_DATABASE_URL=postgres://postgres:secret@127.0.0.1:55442/postgres \
  bun test tests/runtime/postgres/table-search.test.ts
docker rm -f symmetria-paradedb
```

## PostgreSQL versions and PgBouncer

The documented floor is PostgreSQL 14; CI runs 14, 17 and 18. Before changing
drivers, catalog queries or migrations, run the database suites on each major
version. One container per version, removed afterwards (`postgres:18` works too;
its pgvector suites skip):

```sh
for version in 14 15 16 17 18; do
  docker run -d --name "symmetria-pg$version" -e POSTGRES_PASSWORD=secret \
    -p "127.0.0.1:154$version:5432" "pgvector/pgvector:pg$version"
done

(
  set -e
  for version in 14 15 16 17 18; do
    export SYMMETRIA_TEST_DATABASE_URL="postgres://postgres:secret@127.0.0.1:154$version/postgres"
    pg_isready -d "$SYMMETRIA_TEST_DATABASE_URL"
    bun run test:integration
    bun run test:drivers
    bun run test:examples
  done
)
```

If `pg_isready` reports a server is still starting, rerun the second loop once
the containers are ready. Remove the test containers after the last run:

```sh
docker rm -f symmetria-pg14 symmetria-pg15 symmetria-pg16 symmetria-pg17 symmetria-pg18
```

Tests whose behavior depends on the server version read `server_version_num` and
say why, such as the PostgreSQL 18 `NOT NULL … NOT VALID` case in
`kit/postgres/drift.test.ts` and `uuid.v7` in `kit/postgres/pull.test.ts`.

`SYMMETRIA_TEST_TRANSACTION_POOLING=1` runs the suites through PgBouncer in
transaction mode, with the configuration in `support/pgbouncer/`: Bun.SQL gets
`prepare: false`, and the tests of session state (pinned sessions, session
advisory locks, nontransactional migrations, cancellation by process ID) skip.
The server must be PostgreSQL 18 or newer, because the suites isolate their
schemas with `options=-c search_path=…`, which PgBouncer keeps per client only
when the server reports `search_path`:

```sh
docker network create symmetria-pooling
docker run -d --name symmetria-pooling-postgres --network symmetria-pooling \
  -e POSTGRES_PASSWORD=secret postgres:18
docker run -d --name symmetria-pgbouncer --network symmetria-pooling \
  -p 127.0.0.1:6432:5432 -v "$PWD/tests/support/pgbouncer:/etc/pgbouncer:ro" \
  edoburu/pgbouncer
export SYMMETRIA_TEST_DATABASE_URL=postgres://postgres:secret@127.0.0.1:6432/postgres
SYMMETRIA_TEST_TRANSACTION_POOLING=1 bun run test:integration
SYMMETRIA_TEST_TRANSACTION_POOLING=1 bun run test:drivers
docker rm -f symmetria-pgbouncer symmetria-pooling-postgres
docker network rm symmetria-pooling
```

`kit/postgres/migration-engine.test.ts` then also checks that `migrate` takes
transaction-level locks through the pooler and refuses a nontransactional
migration; the same file covers that behavior on every run with a simulated
pooler. `kit/cli/terminal.test.ts` drives the schema browser in a
pseudo-terminal at several sizes.
