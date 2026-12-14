<p align="center">
  <img src="docs/assets/symmetria-banner.svg" width="1280" alt="Symmetria wordmark beside a ribbon of blue, violet and pink light.">
</p>

<h1 align="center">Symmetria</h1>

<p align="center">
  <strong>Select the shape. PostgreSQL does the work.</strong><br>
  Read a nested result in one SQL statement, typed down to the last field.<br>
  <strong>Node.js · Bun · TypeScript · ESM</strong>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="docs/reference.md">API reference</a> ·
  <a href="examples/README.md">Examples</a> ·
  <a href="#performance">Benchmarks</a> ·
  <a href="https://nokturnal3301.github.io/symmetria/">Documentation</a> ·
  <a href="https://nokturnal3301.github.io/symmetria/playground.html">Playground</a> ·
  <a href="starters/README.md">Frameworks</a> ·
  <a href="vscode/README.md">VS Code</a> ·
  <a href="docs/switching.md">From Prisma or Drizzle</a>
</p>

```ts
const authors = await db.users(
  ({ name, posts }) => ({
    name,
    posts: posts(
      ({ title, views }) => ({
        title,
        views,
      }),
      {
        where: ({ published }) => published.is(true),
        orderBy: ({ id }) => id.descending,
        limit: 3,
      },
    ),
  }),
  {
    orderBy: ({ id }) => id.ascending,
    limit: 20,
  },
);
// { name: string; posts: { title: string; views: bigint }[] }[]
```

One SQL statement: twenty authors, each with their three latest published posts.
The projection describes the result, the options pick the rows, and the type is
inferred all the way down. `bigint` stays bigint, `numeric` stays a decimal
string, timestamps become Dates, nested JSON included.

## Why Symmetria

**The shape is the query.** You write the result you want; Symmetria compiles it
into one SQL statement, however deep the nesting, with per-parent filters,
limits and aggregates. The example above needs one round trip, even for twenty
authors. See the [benchmarks](#performance) for a comparison with hand-written
SQL and other TypeScript libraries on the same dataset.

**The type is the result.** Every field, nullable join, `bigint`, decimal and
nested collection is inferred from the projection, so the editor already knows
what PostgreSQL will return. Mistakes name the table and column and suggest the
closest match.

**The schema is the source of truth.** One declaration drives queries,
migrations, drift detection and `pull` for databases that already exist,
including Prisma's: any table and column names, keys by unique columns,
relations without foreign keys, full-text search and pgvector. Decimal
arithmetic stays exact (`quantity.multiply(price)` is a decimal, not a float).

**Nothing is hidden.** `inspect()` shows the SQL, the parameters and the plan;
the profiler shows where each millisecond went.

## Relationships become SQL

```ts
const feed = db.posts(
  ({ title, author }) => ({
    title,
    author: author.name,
  }),
  {
    where: ({ author }) => author.name.ilike("A%"),
    limit: 10,
  },
);

const { sql, parameters } = feed.toSQL();
```

`author.name` adds its JOIN; required references use INNER JOIN, optional and
reverse paths, and targets a `$scope()` filters, use LEFT JOIN. Nested
collections become correlated subqueries, so relation loading stays in one
statement.

## Compose and reuse

```ts
const userCard = db.users.shape(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
}));

const authors = db.users(userCard, { limit: 20 });
const feed = db.posts(({ title, author }) => ({
  title,
  author: author(userCard),
}));

const latest = prepare({ authorId: int, size: int }, (p) =>
  db.posts(
    ({ title }) => ({
      title,
    }),
    {
      where: ({ authorId }) => authorId.is(p.authorId),
      limit: p.size,
    },
  ),
);
const posts = await latest({ authorId: 7, size: 3 });
```

A projection belongs to its table and is reused wherever that table appears:
queries, aliases, relations and, when it reads only the row's own columns,
`RETURNING`. Queries are immutable; prepared queries compile once and bind fresh
values on each call.

## See what actually runs

`await feed.inspect()` opens SQL, parameters, results and the EXPLAIN plan in
your terminal. `createProfiler()` records build, compile, database and decode
timings per request for `symmetria profile`, `symmetria inspect` browses the
schema and `symmetria graph schema.html` builds a
[searchable offline map](https://nokturnal3301.github.io/symmetria/schema.html).
[`symmetria advise`](docs/performance.md) reviews the most expensive SELECTs or
a saved PostgreSQL plan and suggests indexes to try. Schema and query mistakes
name the table and column and suggest the closest known name.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/query-inspector.png">
  <img src="docs/assets/query-inspector.webp" width="1280" alt="The query inspector: generated SQL, bound parameters, nested results and PostgreSQL EXPLAIN plans.">
</picture>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/profiler.png">
  <img src="docs/assets/profiler.webp" width="1280" alt="The live profiler opens a request, shows its SQL and timings, and explains a query plan.">
</picture>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/kit-schema.png">
  <img src="docs/assets/kit-schema.webp" width="1280" alt="The schema browser explores tables and relations, follows a foreign key, and previews indexes and DDL.">
</picture>

## Get started

Requires PostgreSQL 14+ and Node.js 24.11+ or Bun 1.4.4+. Run these commands
from the root of your application. Set `DATABASE_URL` in your environment or in
`.env`. For an [existing database](#existing-database), skip the new database
steps.

```sh
npm install symmetria pg
npm install -D symmetria-kit
```

### New database

```sh
npx --package symmetria-kit symmetria init
```

Replace the contents of **`src/database/schema.ts`**, the file imported by both
the generated connection and `symmetria.config.ts`, with this example:

```ts
// src/database/schema.ts
import {
  schema,
  table,
  one,
  many,
  int,
  text,
  bool,
  bigint,
  index,
} from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  posts: many, // user.posts
});

const posts = table({
  id: int.auto,
  author: one(users.posts), // foreign key, index, post.author
  title: text,
  views: bigint.default(0n),
  published: bool.default(false),
}).indexes((post) => ({
  latest: index(post.authorId, post.published, post.id.descending),
}));

export const appSchema = schema({ users, posts });
```

The index lets PostgreSQL go straight to an author's newest published posts.
Generate the migration, review `migrations/000001_initial/up.sql`, then apply
it:

```sh
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria migrate
```

Try `node --env-file-if-exists=.env read.ts` or `bun read.ts`. An empty database
returns `[]`. The first query on this page uses the same `db`.

```ts
// read.ts
import { db } from "./src/database/index.ts";

try {
  console.log(
    await db.users(({ name, posts }) => ({
      name,
      posts: posts(({ title }) => ({ title }), { limit: 3 }),
    })),
  );
} finally {
  await db.$close();
}
```

### Existing database

In a fresh project, pull **before** `init`. Review any warnings. `init` uses the
schema you just pulled and skips the starter table.

```sh
npx --package symmetria-kit symmetria pull src/database/schema.ts
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria drift --strict
```

You can already query the existing tables. To take over migration history,
resolve any differences first, then record the matching baseline with `adopt`:

```sh
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria adopt
```

`adopt` verifies the existing tables instead of creating them again. See
[switching from Prisma or Drizzle](docs/switching.md) for gradual adoption.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/kit-migrations.png">
  <img src="docs/assets/kit-migrations.webp" width="1280" alt="A migration is generated, applied, inspected in the history, then rolled back in an isolated database.">
</picture>

## Migrations you can read

Real CLI output recorded against PostgreSQL; playback is paced for reading.

Renames need explicit hints, drops need `--allow-destructive`, and `lint` reads
the saved SQL:

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-safety.png">
  <img src="docs/assets/migration-safety.gif" width="1280" alt="Generation rejects an implicit rename, an explicit rename keeps the row, and lint detects a saved DROP COLUMN.">
</picture>

`verify` replays install, upgrade and rollback in disposable databases; `drift`
and `adopt` catch manual changes:

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-verification.png">
  <img src="docs/assets/migration-verification.gif" width="1280" alt="Verification asserts that an existing user survives upgrade and rollback; drift detects a removed default; adoption succeeds once reconciled.">
</picture>

Online DDL runs outside transactions; a failed step stays `incomplete` until
`repair` verifies the fix:

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-recovery.png">
  <img src="docs/assets/migration-recovery.gif" width="1280" alt="A concurrent unique index fails on duplicates, the migration stays incomplete, and a verified repair permits the retry.">
</picture>

## Write with the same schema

```ts
await db.$transaction(async (tx) => {
  const author = await tx.users
    .insert({ name: "Ada", email: "ada@example.com" })
    .returning("id");

  await tx.posts.insert({ title: "Typed SQL", authorId: author.id });
});

await db.posts.byId(42).update(({ views }) => ({ views: views.plus(1n) }));

await db.users.by
  .email("ada@example.com")
  .update({ name: "Ada Lovelace" })
  .returning("id", "name");
```

Typed `RETURNING`, upserts, atomic nested inserts, bulk chunking, savepoints,
and writes through unique lookups in one statement.
`$transaction(fn, { retries: 3 })` re-runs the callback after serialization
failures and deadlocks; `query.stream()` iterates any result through a
server-side cursor.

## Search, vectors and tables without keys

```ts
// Full-text search over a weighted document; a GIN index on the same expression serves it.
db.posts(
  ({ title, body }) => ({ title, snippet: body.searchHeadline("bun sql") }),
  {
    where: ({ title, body }) =>
      searchDocument({ A: title, B: body }, { language: "english" }).search(
        "bun sql",
      ),
    orderBy: ({ title, body }) =>
      searchDocument({ A: title, B: body }, { language: "english" }).searchRank(
        "bun sql",
      ).descending,
  },
);

// pgvector: vector(n) columns, distance operators and HNSW / IVFFlat indexes.
db.documents(
  ({ content, embedding }) => ({
    content,
    distance: embedding.cosineDistance(query),
  }),
  {
    orderBy: ({ embedding }) => embedding.cosineDistance(query).ascending,
    limit: 5,
  },
);

// Hybrid search: a table declares what it is found by; one statement ranks by both.
const chunks = table({
  id: int.auto,
  title: text,
  content: text,
}).search((chunk) => ({
  about: {
    words: bm25({ A: chunk.title, B: chunk.content }), // or fullText(...)
    meaning: voyage4(chunk.title, chunk.content), // embedded on insert
  },
}));
await db.chunks.search({ about: "where are the garage keys?", limit: 6 });

// Legacy keys: reference a unique column, keep the old column name.
const comments = table({
  id: int.auto,
  author: users.by("email").column("author_email"),
});

// A relation without a foreign key: tables joined by a predicate.
const posts = table({ id: int.auto, title: text, authorName: text }).relations(
  (post, { to }) => ({
    author: to(users).one((user) => post.authorName.is(user.name)),
  }),
);
db.posts(({ title, author }) => ({ title, author: author.name })); // LEFT JOIN users ON ...
```

[Full-text search](docs/reference.md#full-text-search),
[vectors](docs/reference.md#vectors-pgvector),
[search by words and meaning](docs/reference.md#search-by-words-and-meaning) and
[relations without a foreign key](docs/reference.md#relations-without-a-foreign-key)
use the same shapes, paths and nested collections as everything else.

## Performance

Symmetria, Drizzle, Kysely, Prisma and hand-written SQL on the same PostgreSQL
dataset, correctness checked before timing;
[methodology and raw data](benchmarks/README.md).

<!-- benchmark:start -->
<a href="benchmarks/report/README.md">
  <img src="docs/assets/benchmarks.svg" width="1600" alt="Measured PostgreSQL benchmarks: nested reads, bulk INSERT, concurrent lookups and query construction. All adapters and per-pass ranges are shown.">
</a>

| Adapter                  | Point | List + JOIN | Nested keyset | INSERT 1 | INSERT 500 | UPDATE |
| ------------------------ | ----: | ----------: | ------------: | -------: | ---------: | -----: |
| Bun.SQL (direct LATERAL) | 0.012 |       0.090 |         1.044 |    0.780 |      4.389 |  0.707 |
| Bun.SQL (page first)     | 0.012 |       0.086 |         0.998 |    0.640 |      3.919 |  0.613 |
| Symmetria                | 0.015 |       0.107 |         1.036 |    0.776 |      4.718 |  0.709 |
| Drizzle                  | 0.058 |       0.147 |         1.532 |    0.768 |      8.644 |  0.713 |
| Kysely                   | 0.017 |       0.142 |         0.966 |    0.749 |      5.046 |  0.681 |
| Prisma (join)            | 0.040 |       0.121 |         2.184 |    0.760 |     21.063 |  0.735 |
| Prisma (query)           | 0.043 |       0.214 |         1.992 |    0.799 |     21.283 |  0.798 |

Measured 2026-12-13 with source fingerprint `e5facae3e4ae`. Each time is the
median of the per-run medians in milliseconds; lower is better. INSERT 500
measures a whole batch. Bun 1.4.4 · PostgreSQL 16.10 · Linux/arm64 · Apple M3
Pro / OrbStack · 3 independent passes · 2 CPUs / 2 GiB per container · durable
storage.

[Full results](benchmarks/report/README.md) ·
[Methodology and reproduction](benchmarks/README.md) ·
[Static chart](docs/assets/benchmarks.svg)
<!-- benchmark:end -->

[Guide](docs/guide.md) · [API reference](docs/reference.md) ·
[Advanced recipes](docs/advanced.md) · [Examples](examples/README.md) ·
[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)
