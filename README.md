<p align="center">
  <img src="docs/assets/symmetria-banner.svg" width="1280" alt="Symmetria wordmark beside a ribbon of blue, violet and pink light.">
</p>

<h1 align="center">Symmetria</h1>

<p align="center">
  <strong>A type-safe, SQL-first query builder for PostgreSQL and TypeScript.</strong><br>
  Select the fields you want, including nested collections. PostgreSQL returns them in one statement.<br>
  Node.js · Bun · ESM
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="https://nokturnal3301.github.io/symmetria/playground.html">Playground</a> ·
  <a href="https://nokturnal3301.github.io/symmetria/">Documentation</a> ·
  <a href="https://nokturnal3301.github.io/symmetria/reference.html">API reference</a> ·
  <a href="examples/README.md">Examples</a>
</p>

Symmetria covers the work you would give to an ORM: declare tables and relations
once in TypeScript, read related and nested rows with inferred result types,
write in transactions and generate SQL migrations from the same schema.
Full-text search and pgvector queries use that schema too, and `toSQL()` shows
the statement of a query before it runs.

**[Symmetria Kit](#symmetria-kit)** is the migration CLI. It imports your
PostgreSQL schema, generates SQL migrations and tests upgrades and rollbacks.
Trace a slow request, inspect its query plan and get index suggestions in the
same terminal.

**[Benchmarks](#performance)** · In our PostgreSQL test, Symmetria typically
took **1.036 ms**<!-- benchmark:nested --> to fetch 50 users, up to three posts
each and their tags.
[Compare with hand-written SQL, Drizzle, Kysely and Prisma](benchmarks/report/README.md).

**[AI coding agents](#ai-coding-agents)** · `symmetria init` writes Symmetria's
rules into `AGENTS.md`, the package ships a cheat sheet, and
[llms.txt](https://nokturnal3301.github.io/symmetria/llms.txt) lists every guide
as plain Markdown.

## Schema and query

One user can write many posts. Each post has one author. Start with the same two
tables as the
[playground](https://nokturnal3301.github.io/symmetria/playground.html?example=1):

```ts
import { schema, table, int, text, many, one, bool, bigint } from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  posts: many,
});

const posts = table({
  id: int.auto,
  author: one(users.posts),
  title: text,
  published: bool.default(false),
  views: bigint.default(0n),
});

const db = schema({ users, posts });
```

`posts: many` names the reverse relationship. `author: one(users.posts)`
connects the two directions with one foreign key: `posts.author_id` points to
`users.id`. From a post, read `authorId` for the key or `author.name` for the
writer's name. From a user, call `posts(...)` to follow the link back.

**Destructure what you need, return what you want.** The first callback argument
gives you the table's columns and relations. Here `({ name, posts })` takes both
from `users`, and `({ title, views })` takes two fields from each post. The
query reads up to twenty users and three published posts **per user**:

```ts
const authors = db.users(
  ({ name, posts }) => ({
    name,
    posts: posts(
      ({ title, views }) => ({
        title,
        views,
      }),
      {
        where: { published: true },
        orderBy: { id: "desc" },
        limit: 3,
      },
    ),
  }),
  { orderBy: { id: "asc" }, limit: 20 },
);

console.log(authors.toSQL());
```

Run both blocks together with just `symmetria` installed to see the SQL and
parameters. With a [PostgreSQL connection](#new-database), `await authors`
returns the rows. If Ada has one published post and one draft, and Grace has no
posts, you get:

```js
[
  { name: "Ada", posts: [{ title: "Typed SQL", views: 42n }] },
  { name: "Grace", posts: [] },
];
```

`posts(...)` finds posts whose `author_id` matches the current user's `id`. The
filter removes Ada's draft and keeps Grace in the result. TypeScript infers the
nested array, including `views: bigint`.

## Why Symmetria

- **One round trip for a nested read.** PostgreSQL filters, sorts and limits
  each collection. You don't have to issue a query per author or regroup flat
  rows in JavaScript.
- **The selected fields determine the type.** Omit a field and TypeScript
  catches code that still reads it. PostgreSQL `numeric` values stay exact as
  decimal strings, even inside nested results.
- **One schema for queries and migrations.** Define tables in TypeScript or
  [import an existing database](#existing-database). Review the generated SQL
  before applying a change.

## Get started

Try the
[nested read](https://nokturnal3301.github.io/symmetria/playground.html?example=1)
without installing anything. The
[first query tutorial](https://nokturnal3301.github.io/symmetria/first-query.html)
walks through the generated SQL for a join.

For a local project, use **PostgreSQL 14+** and **Node.js 24.11+ or Bun
1.4.4+**. In an ESM project, install the runtime, PostgreSQL driver and Kit with
**npm**:

```sh
npm install symmetria pg
npm install -D symmetria-kit
```

Or with **Bun**:

```sh
bun add symmetria pg
bun add -d symmetria-kit
```

With Bun, use `bunx --bun` in place of `npx` below. The generated connection
uses `pg` on both runtimes. To use Bun's native pool, change the driver import
to `symmetria/bun`.

Set `DATABASE_URL` in `.env` or export it in your shell:

```sh
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/my_app
```

Choose the path that matches your database: [empty](#new-database) or
[already has tables](#existing-database).

### New database

Create the empty PostgreSQL database named in `DATABASE_URL`. Then generate the
project files:

```sh
npx --package symmetria-kit symmetria init
```

Replace **`src/database/schema.ts`** with this version of the
[opening schema](#schema-and-query). It exports `appSchema` for the connection
and migrations, and adds an index for the nested read.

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
  posts: many,
});

const posts = table({
  id: int.auto,
  author: one(users.posts),
  title: text,
  published: bool.default(false),
  views: bigint.default(0n),
}).indexes(({ authorId, published, id }) => ({
  latest: index(authorId, published, id.descending),
}));

export const appSchema = schema({ users, posts });
```

The `latest` index lets PostgreSQL find published posts for one author in
descending ID order. It starts with `authorId`, so `author` gets no separate
index.

Generate the migration, review `migrations/000001_initial/up.sql`, then apply
it:

```sh
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria migrate --plan
npx --package symmetria-kit symmetria migrate
```

`init` creates `src/database/index.ts`. It connects `appSchema` to PostgreSQL
using `DATABASE_URL` and exports `db`. The files `init` writes import each other
the way your `tsconfig.json` takes it (`./schema.ts`, `./schema.js` or
`./schema`); write your own imports the same way. Save this script next to it:

```ts
// src/database/read.ts
import { db } from "./index.ts";

try {
  const authors = await db.users(
    ({ name, posts }) => ({
      name,
      posts: posts(({ title, views }) => ({ title, views }), {
        where: { published: true },
        orderBy: { id: "desc" },
        limit: 3,
      }),
    }),
    { orderBy: { id: "asc" }, limit: 20 },
  );

  console.dir(authors, { depth: null });
} finally {
  await db.$close();
}
```

Run `node --env-file-if-exists=.env src/database/read.ts` or
`bun src/database/read.ts` from the project root. An empty database prints `[]`.
To reproduce the result above, run this SQL once in that database and run the
script again:

```sql
INSERT INTO users (name, email) VALUES
  ('Ada', 'ada@example.com'),
  ('Grace', 'grace@example.com');

INSERT INTO posts (author_id, title, views, published)
SELECT id, 'Typed SQL', 42, true FROM users WHERE email = 'ada@example.com';
INSERT INTO posts (author_id, title)
SELECT id, 'Unfinished draft' FROM users WHERE email = 'ada@example.com';
```

### Existing database

In a fresh project, run `pull` **before** `init`. It writes
`src/database/schema.ts`: review the table names and warnings. `init` uses the
imported schema for the connection.

```sh
npx --package symmetria-kit symmetria pull
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria drift --strict
```

You can now query your own tables and keep your current migration tool. To move
migrations to Kit, first resolve differences reported by `drift`. Then generate
and review the initial SQL and record it as already applied:

```sh
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria adopt
```

`adopt` checks the existing schema without replaying `CREATE TABLE`. See
[switching from Prisma or Drizzle](docs/switching.md) for a gradual migration.

## Relationships become SQL

For a feed, select the author's ID and name side by side. This example and the
ones below use `db` from the new database. Run them before closing the
connection.

```ts
const feed = db.posts(
  ({ title, authorId, author }) => ({
    title,
    authorId,
    authorName: author.name,
  }),
  {
    where: { published: true },
    orderBy: { id: "desc" },
    limit: 10,
  },
);

console.log(feed.toSQL());
```

`authorId` reads `posts.author_id` directly. Reading `author.name` adds an
`INNER JOIN` on `posts.author_id = users.id`. Remove the `authorName` line and
compare the SQL. Even with `author` in the argument list, the join disappears.

Put a filter on the relation when you want to hide a field but keep the post.
For example, show a byline only for authors with a published post:

```ts
const bylines = db.posts(({ title, author }) => ({
  title,
  byline: author({
    where: ({ posts }) => posts.some(({ published }) => published.is(true)),
  }).name,
}));
```

If an author has only drafts, their posts still appear with `byline: null`.
TypeScript infers `string | null` even though the author is required. See the
[query conventions](docs/guide.md#query-conventions) and
[compare filtering a field with filtering a row](docs/guide.md#filter-the-name-or-the-post).

## Compose and reuse

Define an author card once. Use it on its own or inside a post:

```ts
const userCard = db.users.shape(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
}));

const cards = await db.users(userCard, { orderBy: { id: "asc" }, limit: 20 });
const articles = await db.posts(({ title, author }) => ({
  title,
  author: author(userCard),
}));
```

`posts.sum.views` totals **all** the author's posts, including drafts.
PostgreSQL returns a decimal sum for `bigint` inputs. Ada's total is `"42"`;
Grace's is `null` because there are no rows to add. For the same query with
different inputs, use [prepared queries](docs/reference.md#prepared-queries).

## Write with the same schema

Create a user and their first post together. If the second insert fails,
PostgreSQL rolls back the first.

```ts
const post = await db.$transaction(async (tx) => {
  const author = await tx.users
    .insert({ name: "Lin", email: "lin@example.com" })
    .returning("id");

  return await tx.posts
    .insert({ title: "First post", authorId: author.id })
    .returning("id");
});

const updated = await db.posts
  .byId(post.id)
  .update(({ views }) => ({ views: views.plus(1n) }))
  .returning("id", "views");
```

The update increments the counter in PostgreSQL in a single statement. Two
requests can increment it without overwriting each other's changes. See
[upserts](docs/reference.md#upsert-by-a-unique-key),
[nested inserts](docs/reference.md#atomic-nested-inserts) and
[transactions](docs/reference.md#transactions).

## Symmetria Kit

[Symmetria Kit](packages/kit/README.md) is the companion CLI. It reads the same
TypeScript schema as your queries. [Install it](#get-started) and run
`npx --package symmetria-kit symmetria` to open the terminal dashboard, or use
individual commands in package scripts and CI:

| Task                                                                  | Command                    | What you get                                                    |
| --------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------- |
| [Import existing tables](#existing-database)                          | `symmetria pull`           | TypeScript declarations for your PostgreSQL schema.             |
| [Brief a coding agent](#ai-coding-agents)                             | `symmetria agents`         | Symmetria's rules in `AGENTS.md` and the project's agent files. |
| [Explore relations](docs/reference.md#diff-and-inspect)               | `symmetria inspect`        | A browser for fields, foreign keys, indexes and SQL.            |
| [Preview a rollout](#migrations-you-can-read)                         | `symmetria migrate --plan` | Pending statements and transaction boundaries before execution. |
| [Test an upgrade](docs/reference.md#disposable-database-verification) | `symmetria verify`         | A rehearsal of migrations and rollback in disposable databases. |
| [Check for drift](docs/reference.md#detect-schema-drift)              | `symmetria drift`          | Differences between the declared schema and the live database.  |
| [Trace a request](docs/performance.md)                                | `symmetria profile`        | SQL and timings from your running application's profiler.       |
| [Find missing indexes](docs/reference.md#live-request-profiler)       | `symmetria advise`         | Index suggestions from a live trace or saved plan.              |

### See what actually runs

Use `feed.toSQL()` without a database. With Kit installed,
`await feed.inspect()` opens the SQL, parameters, results and query plan in your
terminal.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/query-inspector.png">
  <img src="docs/assets/query-inspector.webp" width="1280" alt="The query inspector: generated SQL, bound parameters, nested results and PostgreSQL EXPLAIN plans.">
</picture>

For a slow request, [connect the profiler](docs/performance.md). Press **t** to
rank queries by total database time. `symmetria advise` suggests indexes from a
live trace or a saved PostgreSQL plan.

<details>
<summary>Watch the profiler trace a request</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/profiler.png">
  <img src="docs/assets/profiler.webp" width="1280" alt="The live profiler opens a request, shows its SQL and timings, and explains a query plan.">
</picture>

</details>

<details>
<summary>Browse the schema with symmetria inspect</summary>

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/kit-schema.png">
  <img src="docs/assets/kit-schema.webp" width="1280" alt="The schema browser explores tables and relations, follows a foreign key, and previews indexes and DDL.">
</picture>

</details>

Use `symmetria graph schema.html` to share a
[searchable offline map](https://nokturnal3301.github.io/symmetria/schema.html).

### Migrations you can read

`symmetria generate` writes SQL you can review in Git. `migrate --plan` shows
the statements and transaction boundaries. `status` reports which migrations the
database has applied.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/kit-migrations.png">
  <img src="docs/assets/kit-migrations.webp" width="1280" alt="A migration is generated, applied, inspected in the history, then rolled back in an isolated database.">
</picture>

<details>
<summary>Rename a column without losing its data</summary>

Give `generate` a rename hint so it can preserve the values. Drops require
`--allow-destructive`. `lint` checks the SQL saved on disk.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-safety.png">
  <img src="docs/assets/migration-safety.gif" width="1280" alt="Generation rejects an implicit rename, an explicit rename keeps the row, and lint detects a saved DROP COLUMN.">
</picture>

</details>

<details>
<summary>Check an upgrade and rollback</summary>

`verify` replays migrations in disposable databases. `drift` detects differences
between your schema and a live database.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-verification.png">
  <img src="docs/assets/migration-verification.gif" width="1280" alt="Verification asserts that an existing user survives upgrade and rollback; drift detects a removed default; adoption succeeds once reconciled.">
</picture>

</details>

<details>
<summary>Recover a failed concurrent index build</summary>

A concurrent index build runs outside a transaction. A failed migration stays
`incomplete` until `repair` verifies the corrected state.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/migration-recovery.png">
  <img src="docs/assets/migration-recovery.gif" width="1280" alt="A concurrent unique index fails on duplicates, the migration stays incomplete, and a verified repair permits the retry.">
</picture>

</details>

See the [Kit guide](packages/kit/README.md) for commands, flags and recovery.

## AI coding agents

A coding agent knows Prisma and Drizzle better than Symmetria and tends to write
their API. Four things keep it on track:

- **A cheat sheet.** [One page](docs/agents.md) of tested Symmetria code and the
  mistakes to avoid. It ships in the package as
  `node_modules/symmetria/AGENTS.md`, so an agent reads the version you have
  installed.
- **Rules in your project.** `symmetria init` adds a short block of rules to
  `AGENTS.md` and to the agent files the project already has: `CLAUDE.md`,
  `GEMINI.md` and the rule files of Cursor, Copilot, Windsurf and Zed.
  `symmetria agents` refreshes the block after an upgrade, and `init --no-ai`
  leaves it out. See
  [rules for coding agents](docs/reference.md#rules-for-coding-agents).
- **Examples on hover.** The type declarations in the package carry a
  description and a tested example for the public API. An editor shows them when
  you hover over a function or a method, and an agent that reads the `.d.ts`
  files finds them next to the signature.
- **Errors that say what to write.** A call in another library's shape, such as
  `where: { views: { gt: 10 } }` or `findMany()`, throws with the Symmetria form
  in its message.
- **The documentation as text.**
  [llms.txt](https://nokturnal3301.github.io/symmetria/llms.txt) links every
  page as Markdown.
  [llms-small.txt](https://nokturnal3301.github.io/symmetria/llms-small.txt)
  holds setup, the core concepts and the everyday reference in one file of about
  28,000 tokens, and
  [llms-full.txt](https://nokturnal3301.github.io/symmetria/llms-full.txt) the
  whole documentation.

## Search, vectors and tables without keys

| Task                              | Guide                                                                                | Runnable example                  |
| --------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------- |
| Rank matches and highlight words  | [Full-text search](docs/reference.md#full-text-search)                               | [search.ts](examples/search.ts)   |
| Find similar items with pgvector  | [Vector columns and indexes](docs/reference.md#vectors-pgvector)                     | [vectors.ts](examples/vectors.ts) |
| Join legacy tables by a predicate | [Relations without a foreign key](docs/reference.md#relations-without-a-foreign-key) | [legacy.ts](examples/legacy.ts)   |

For a single ranked list that combines text matches with embedding similarity,
see
[search by words and meaning](docs/reference.md#search-by-words-and-meaning).

## Performance

The benchmark checks that each implementation returns the same data before
timing it. Each value is the typical time in **milliseconds** to build one
query, run it and decode the result on a warmed-up database. Lower is faster.
Read down a column to compare the same work across libraries.

**Nested keyset** reads 50 users after a given ID, up to three posts per user
and their tags. **INSERT 500** times the whole batch. To repeat the
[experiment](benchmarks/README.md#run), run `bun run --cwd benchmarks docker`
from the repository root with Docker Compose installed.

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

## Where to go next

- **Learn:** [Core concepts](docs/guide.md) · [API reference](docs/reference.md)
  · [Advanced recipes](docs/advanced.md)
- **Build:** [Runnable examples](examples/README.md) ·
  [Next.js, Hono and Elysia](starters/README.md) ·
  [VS Code SQL preview](vscode/README.md)
- **Install:** [symmetria](https://www.npmjs.com/package/symmetria) ·
  [symmetria-kit](https://www.npmjs.com/package/symmetria-kit)
- **Project:** [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) ·
  [Security](SECURITY.md) · [MIT](LICENSE)
