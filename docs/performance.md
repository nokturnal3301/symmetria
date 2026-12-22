# Find expensive PostgreSQL queries

Start with a slow request, identify the SQL that takes the most time across
calls, then compare its execution plan before and after a change. If you already
have a PostgreSQL plan, [review it offline](#review-a-saved-plan).

## Measure the whole request

Use the `users` table from [Get started](../README.md#get-started). Save this as
`profile.ts` in your project root. Run `bun profile.ts` or
`node --env-file-if-exists=.env profile.ts` and leave the process running.

```ts
import { createDatabase, createProfiler } from "symmetria";
import { postgres } from "symmetria/pg";
import { appSchema } from "./src/database/schema.ts";

const profiler = createProfiler();
const db = createDatabase({
  schema: appSchema,
  driver: profiler.driver(postgres(process.env.DATABASE_URL!)),
});
const server = await profiler.serve();
console.log(server.url.href, server.token);
const feed = () =>
  profiler.trace("authors", () =>
    db.users({ orderBy: { id: "asc" }, limit: 20 }).execute(),
  );
await feed();
```

In a second terminal, set the token printed by the first. Run `profile` and open
the **authors** trace. Quit with **q** before running `advise`. Stop the first
terminal with **Ctrl+C** when finished.

```sh
export SYMMETRIA_PROFILE_TOKEN='token returned by serve'
npx --package symmetria-kit symmetria profile
npx --package symmetria-kit symmetria advise
```

### Pick a query to investigate

`profile` shows individual calls. Press **t** in the request list to rank
SELECTs by total database time. Enter jumps to the slowest call in a group. Open
a query and press **e** for an estimate or **a** to run it again with actual
timings.

`advise` groups completed SELECTs with identical SQL and ranks the groups by
total time spent waiting for the driver. Ten calls taking 5 ms each use 50 ms in
total, so they rank above a single 40 ms call.

For the top five groups it asks PostgreSQL for an estimated plan of the slowest
retained call. The report shows query IDs, times and possible indexes; it omits
parameter values.

A read of a whole table with relation aggregates (`tasks.count()`,
`tasks.sum.points`) groups the related table once, which reads every related row
the role can see. If row-level security policies hide most of the parent rows
from that role, declare the schema with
[`rowSecurity: true`](reference.md#tables-without-row-level-security): the
aggregates are then computed for the rows the read returns.

The small example may produce no suggestions. For a comparison with repeated
queries, run the [live profiler demo](../examples/README.md#live-profiler-demo).
Compare the single nested read with the six calls used to fetch users and their
posts separately.

## Review a saved plan

Export `DATABASE_URL` in the shell before calling `psql`; it doesn't load your
project's `.env`. This example looks up the three published posts with the
highest IDs for one author.

Use the `posts` table from [Get started](../README.md#get-started).
`EXPLAIN ANALYZE` **runs the statement** to measure it. Omit `ANALYZE` if you
only want PostgreSQL's estimate.

```sh
psql "$DATABASE_URL" -XAtc 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM posts WHERE author_id = 7 AND published ORDER BY id DESC LIMIT 3' > plan.json
npx --package symmetria-kit symmetria advise plan.json --json
```

Once you have `plan.json`, `advise` can read it offline. Even with `ANALYZE`,
row counts can be approximate because PostgreSQL rounds some averages before the
advisor multiplies them by the number of scans. The same analysis is available
as `advisePlan(plan, appSchema.$snapshot())` from `symmetria-kit`.

## Test an index suggestion

The schema in [Get started](../README.md#get-started) already declares this
index. If your own schema has no equivalent index and the plan shows a separate
sort on `posts`, try this definition on a test database:

```ts
// In the posts declaration, import index from "symmetria".
const indexed = posts.indexes((row) => ({
  latest: index(row.authorId, row.published, row.id.descending),
}));
```

The two equality keys narrow the scan to one author's published posts. The third
key puts the latest rows first so PostgreSQL can stop after three. Compare the
plan, returned IDs and timings on representative data.

Include the cost of maintaining the extra index during inserts and updates. The
advisor suggests ordinary btree keys for simple equalities and sort columns. It
skips complex expressions and checks the declared schema for equivalent indexes
when available. It never creates an index.

### Reproduce the comparison

Run [the index example](../examples/advanced/index-advice.ts) with
`DATABASE_URL` set to a test database. It creates a temporary schema with 2,000
authors and 139,600 posts, measures the read before and after adding the index,
verifies the same 60 posts came back and drops the schema.

```sh
DATABASE_URL=postgres://user:password@localhost/testdb bun examples/advanced/index-advice.ts
```

## What the library itself costs

The steps above look for time PostgreSQL spends. Symmetria's own share is small
and worth knowing when a request runs many short queries or a process starts
often.

| Work                                | Bun     | Node.js |
| ----------------------------------- | ------- | ------- |
| Import `symmetria` in a new process | 10.5 ms | 16.4 ms |
| A transaction with one lookup       | 5.3 µs  | 8.4 µs  |
| A transaction with three statements | 18.5 µs | 32.5 µs |
| `$scope()` followed by one list     | 10.6 µs | 17.1 µs |
| `$batch()` of two reads             | 15.6 µs | 17.8 µs |

A microsecond (µs) is a thousandth of a millisecond: a transaction with one
lookup costs the library about five thousandths of a millisecond on top of what
PostgreSQL and the network take.

**How these were measured.** The times count the library alone: the driver was
replaced by one that answers at once, so no database or network time is in them.
Each figure in the table is the middle value of 13 rounds of 3,000 operations on
an Apple M3 Pro, and the import time the middle value of 21 fresh processes
importing the built package.

Compared with 4.2.2, measured the same way:

- **Import.** 14.7 ms became 10.5 ms under Bun and 24.3 ms became 16.4 ms under
  Node.js. `node:http` is loaded when the profiler's server starts and
  `node:crypto` when a hash is first needed, not when the package is imported.
- **Transactions, scopes and batches.** A `$transaction()`, a `$scope()` and a
  `$batch()` each hand their callback a database of its own. Building it took
  most of the library's time in a short transaction: 17.9 µs for a transaction
  with one lookup under Bun, now 5.3 µs. Each of the four rows above costs the
  library between half and three quarters less than before.
- **Timestamps.** Reading one `timestamptz` or `timestamp` value took 267
  billionths of a second under Bun and now takes 69. A nested result with many
  timestamps decodes in about a third of the time (68.8 µs became 24.5 µs in the
  test).
- **Lookups.** `db.users.byId(id).first()` builds its statement once per table,
  as `find()` and `get()` do: under Bun 3.65 µs became 1.73 µs.

**Prepared statements on node-postgres.** With
`postgres({ url, prepare: true })` the `pg` adapter names its statements, so
PostgreSQL parses each text once per connection. A statement without values,
such as a list without filters or an unfiltered `count()`, is now named as well.
The option stays off by default because a connection pooler in transaction mode
must support named statements; see
[prepared statements on pg](reference.md#prepared-statements-on-pg).
