# Find expensive PostgreSQL queries

## Measure the whole request

Wrap the driver's calls in the profiler and trace a request. Keep the server
running while your application serves traffic.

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
  profiler.trace("authors", () => db.users({ limit: 20 }).execute());
await feed();
```

```sh
export SYMMETRIA_PROFILE_TOKEN='token returned by serve'
npx --package symmetria-kit symmetria profile
npx --package symmetria-kit symmetria advise
```

`profile` shows individual calls. Press **t** in the request list to rank
SELECTs by total database time. Enter jumps to the slowest call in a group. Open
a query and press **e** for an estimate or **a** to run it again with actual
timings. `advise` groups completed SELECTs with identical SQL and ranks the
groups by total time spent waiting for the driver. Ten calls taking 5 ms each
rank above one taking 40 ms. For the top five groups it asks PostgreSQL for an
estimated plan of the slowest retained call. The report shows query IDs, times
and possible indexes; it omits parameter values.

## Review a saved plan

```sh
psql "$DATABASE_URL" -XAtc 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM posts WHERE author_id = 7 AND published ORDER BY id DESC LIMIT 3' > plan.json
npx --package symmetria-kit symmetria advise plan.json --json
```

The file works offline. `EXPLAIN ANALYZE` executes the statement. Without
`ANALYZE`, the row counts are estimates. With it, counts are approximate because
PostgreSQL can round averages before we multiply them by the number of scans.
The same analysis is available as `advisePlan(plan, appSchema.$snapshot())` from
`symmetria-kit`. For a nested feed with a separate sort on `posts`, try:

```ts
// In the posts declaration, import index from "symmetria".
const indexed = posts.indexes((row) => ({
  latest: index(row.authorId, row.published, row.id.descending),
}));
```

The two equality keys narrow the scan to one author's published posts. The third
key puts the latest rows first so PostgreSQL can stop after three. Compare the
plan, returned IDs and timings on representative data. Include the cost of
maintaining the extra index during inserts and updates. The advisor suggests
ordinary btree keys for simple equalities and sort columns. It skips complex
expressions and checks the declared schema for equivalent indexes when
available. It never creates an index.

Run [the index example](../examples/advanced/index-advice.ts) with
`DATABASE_URL` set to a test database. It creates a temporary schema with 2,000
authors and 139,600 posts, measures the read before and after adding the index,
verifies the same 60 posts came back and drops the schema.
