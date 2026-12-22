# Symmetria

Symmetria is a type-safe, SQL-first query builder for PostgreSQL and TypeScript
on Node.js and Bun. Select a field from a related table, return a nested list or
calculate a total in one SQL statement. TypeScript infers the result from the
fields you select. Tables, relations, transactions and migrations cover the work
you would give to an ORM.

**PostgreSQL 14+ · Node.js 24.11+ or Bun 1.4.4+ · ESM · MIT**

[Playground](https://nokturnal3301.github.io/symmetria/playground.html) ·
[First query](https://nokturnal3301.github.io/symmetria/first-query.html) ·
[Query conventions](https://nokturnal3301.github.io/symmetria/guide.html#query-conventions)
· [API reference](https://nokturnal3301.github.io/symmetria/reference.html) ·
[Symmetria Kit](https://www.npmjs.com/package/symmetria-kit) ·
[Benchmarks](https://nokturnal3301.github.io/symmetria/#performance)

**[Symmetria Kit](https://www.npmjs.com/package/symmetria-kit)** can import an
existing PostgreSQL database, generate SQL migrations and test a rollback. Use
its query inspector to see exactly what PostgreSQL ran, or trace a whole request
in the [live profiler](#inspect-and-profile).

**[Compare performance](https://github.com/nokturnal3301/symmetria/blob/main/benchmarks/report/README.md)**
with hand-written SQL, Drizzle, Kysely and Prisma. The benchmark checks that
each returns the same rows, then times reads and writes on the same dataset.

**[AI coding agents](#ai-coding-agents)** · The package ships a cheat sheet,
`node_modules/symmetria/AGENTS.md`, and
[llms.txt](https://nokturnal3301.github.io/symmetria/llms.txt) lists every guide
as plain Markdown.

## Install

For Node.js, install the runtime and node-postgres:

```sh
npm install symmetria pg
```

For Bun's native SQL pool:

```sh
bun add symmetria
```

The core has no runtime dependencies. You can compile queries offline with just
`symmetria`. Add the matching version of `symmetria-kit` when you need the
migration CLI or interactive inspector.

Before you upgrade, read the
[changelog](https://github.com/nokturnal3301/symmetria/blob/main/CHANGELOG.md).
Each release starts with what an existing project has to change.

## Define a schema

Start with two tables. A post has one author and an optional editor. Both are
users. Save this as `schema.ts`:

```ts
// schema.ts
import {
  schema,
  table,
  one,
  maybe,
  many,
  int,
  text,
  bool,
  bigint,
} from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  active: bool.default(true),
  posts: many,
  edited: many,
});

const posts = table({
  id: int.auto,
  author: one(users.posts),
  editor: maybe(users.edited),
  title: text,
  published: bool.default(false),
  views: bigint.default(0n),
});

export const appSchema = schema({ users, posts });
```

`author: one(users.posts)` gives you `post.author`, `post.authorId` and
`user.posts`. The migration creates an indexed `author_id` foreign key.
`editor: maybe(users.edited)` adds a nullable `editor_id` and a separate
collection of the posts a user edited.

## Preview SQL without a database

Save this next to `schema.ts` and run `node preview.ts` or `bun preview.ts`.

```ts
// preview.ts
import { appSchema } from "./schema.ts";

const query = appSchema.posts(
  ({ title, author }) => ({
    title,
    author: author.name,
  }),
  {
    where: { published: true },
    orderBy: { id: "desc" },
    limit: 10,
  },
);

const { sql, parameters } = query.toSQL();
console.log(sql);
console.log(parameters);
```

Look for `INNER JOIN` in the output. Reading `author.name` adds the join to
`users`. The filter uses `$1` and the parameters are `[true]`. Change `true` to
`false` and only the parameter changes. `toSQL()` does not execute the
statement.

## Create the tables

For an empty PostgreSQL database, set `DATABASE_URL` in the environment or in
`.env`. Save this config next to the schema:

```ts
// symmetria.config.ts
import { defineMigrationConfig } from "symmetria-kit";
import { appSchema } from "./schema.ts";

export default defineMigrationConfig({
  schema: appSchema,
  directory: "./migrations",
  databaseUrl: process.env.DATABASE_URL,
});
```

```sh
npm install -D symmetria-kit
npx --package symmetria-kit symmetria generate initial
# Review migrations/000001_initial/up.sql
npx --package symmetria-kit symmetria migrate --plan
npx --package symmetria-kit symmetria migrate
```

On Bun, use `bun add -d symmetria-kit` and `bunx --bun` in place of `npx`. If
you already have tables,
[import them with `pull`](https://nokturnal3301.github.io/symmetria/switching.html)
before generating a migration.

## Write and query

Save this as `main.ts`. On Bun, replace the `symmetria/pg` import with
`symmetria/bun`. Run `node --env-file-if-exists=.env main.ts` or `bun main.ts`.

```ts
// main.ts
import { createDatabase } from "symmetria";
import { postgres } from "symmetria/pg";
import { appSchema } from "./schema.ts";

const db = createDatabase({
  schema: appSchema,
  driver: postgres({ url: process.env.DATABASE_URL! }),
});

try {
  await db.$transaction(async (tx) => {
    const author = await tx.users
      .insert({ name: "Ada", email: "ada@example.com" })
      .returning("id");

    await tx.posts.insert([
      { title: "Typed SQL", authorId: author.id, published: true, views: 42n },
      { title: "Draft", authorId: author.id },
    ]);
  });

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

The first run inserts Ada and two posts. The nested read returns one published
post in **one SELECT**:

```js
[{ name: "Ada", posts: [{ title: "Typed SQL", views: 42n }] }];
```

To run the read again, remove the `$transaction` block. The unique email
prevents inserting Ada twice. The inner `limit` applies to each user separately.
Users without published posts get `posts: []`.

Keep the pool open between requests in a server. The following snippets use the
same `db` inside the `try` block, before the pool closes.

## JOINs and composition

Follow a relation for a field. Call it with a shape for an object or a list.
Here both `author` and `editor` point to `users`; their names in the schema tell
Symmetria which keys to use.

```ts
const feed = db.posts(({ title, author, editor }) => ({
  title,
  authorName: author.name,
  editorName: editor({ where: { active: true } }).name,
  profile: author(({ name, email }) => ({
    name,
    email,
  })),
}));

const recent = feed({ orderBy: { id: "desc" }, limit: 5 });
const published = recent({ where: { published: true } });
```

`authorName` is a string. `editorName` is `string | null`: a missing or inactive
editor leaves the post in the result with a null name. `profile` returns an
object or `null`. `published` filters the posts without changing `recent` or
`feed`.

To keep **only posts with an active editor**, put `where` on `db.posts`. For a
display label, take `coalesce` from the second callback argument:

```ts
const reviewed = db.posts(
  ({ title, editor }) => ({
    title,
    editor: editor.name,
  }),
  { where: ({ editor }) => editor.active.is(true) },
);

const labels = db.posts(({ title, editor }, { coalesce }) => ({
  title,
  editor: coalesce(editor.name, "Unassigned"),
}));
```

Neither example post has an editor, so `await reviewed` returns `[]` and
`await labels` returns both posts with `"Unassigned"`.
[Switch between the filters](https://nokturnal3301.github.io/symmetria/guide.html#try-visibility)
to compare the SQL and results.

## Reusable projections and aggregates

```ts
const userCard = db.users.shape(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
  publishedViews: posts({ where: { published: true } }).sum.views,
}));

const cards = await db.users(userCard);
const articles = await db.posts(({ title, author }) => ({
  title,
  author: author(userCard),
}));
```

The same projection works at the top level and inside `author`. PostgreSQL sums
`bigint` values as `numeric`, so Ada's total is the decimal string `"42"`. With
no matching posts the sum is `null`. Individual `views` stay JavaScript
`bigint`;
[encode them as strings for JSON](https://nokturnal3301.github.io/symmetria/guide.html#6-keep-large-values-exact-at-the-json-boundary).

## Enum mappings

If posts can also be scheduled, a boolean can no longer describe every state.
This separate offline example uses `oneOf()` to declare the choices and
`.match()` to select a label for each one:

```ts
import { int, oneOf, schema } from "symmetria";

const publishing = schema({
  posts: {
    id: int.auto,
    state: oneOf("draft", "scheduled", "published"),
  },
});

const labels = publishing.posts(({ state }) => ({
  label: state.match({
    draft: "Draft",
    scheduled: "Coming soon",
    published: "Published",
  }),
}));
console.log(labels.toSQL());
```

The labels become branches of a SQL `CASE` expression. Add a state to the enum
and TypeScript asks you to handle it in the mapping too.

## Write callbacks

Back in `main.ts`, increment a counter without reading it into JavaScript first:

```ts
const updated = await db.posts
  .byId(1)
  .update(({ views }) => ({ views: views.plus(1n) }))
  .returning("id", "views");
```

This runs one `UPDATE … RETURNING`. It returns an array with the updated row or
`[]` if the ID was missing. A single-object insert with `returning()` gives you
one object. Bulk inserts return arrays. For a whole-table update or delete, you
must explicitly call `.all()`.

## Inspect and profile

| Question                            | Tool                                                                                                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which SQL will run?                 | `feed.toSQL()` returns the statement and bound parameters without a connection.                                                                                                               |
| What did PostgreSQL return?         | `await feed.inspect({ interactive: false })` returns a report. With Kit installed, `await feed.inspect()` opens the terminal inspector.                                                       |
| Which calls make this request slow? | [Profile a request](https://nokturnal3301.github.io/symmetria/performance.html) or [export OpenTelemetry spans](https://nokturnal3301.github.io/symmetria/api-inspection.html#opentelemetry). |

## Drivers

| Import                               | Pool                            | Install              |
| ------------------------------------ | ------------------------------- | -------------------- |
| `symmetria/pg` or `symmetria/driver` | node-postgres on Node.js or Bun | `pg`                 |
| `symmetria/bun`                      | Bun's built-in SQL pool         | No additional driver |

Both adapters preserve numeric precision, support transactions and stream
results through cursors. Use `driver.session()` for work that needs the same
server connection across statements. A transaction-mode pooler cannot provide
that guarantee. With PgBouncer, check the
[prepared statement and pool settings](https://nokturnal3301.github.io/symmetria/api-types.html#transaction-pooling-pgbouncer).

## Capabilities

| I need to…                                                    | Reference                                                                                                             |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Map existing SQL names or join tables without a foreign key   | [Schemas and relations](https://nokturnal3301.github.io/symmetria/api-schema.html)                                    |
| Model enums, JSON, constraints and indexes                    | [Columns and indexes](https://nokturnal3301.github.io/symmetria/api-columns.html)                                     |
| Map every enum label to a result with `.match()`              | [Enum mappings](https://nokturnal3301.github.io/symmetria/api-select.html#enum-mappings)                              |
| Batch reads, paginate or stream an export                     | [Relations and pagination](https://nokturnal3301.github.io/symmetria/api-reads.html)                                  |
| Upsert rows, insert a graph or retry a transaction            | [Writes and transactions](https://nokturnal3301.github.io/symmetria/api-writes.html)                                  |
| Rank or group results in PostgreSQL                           | [Aggregates, windows and CTEs](https://nokturnal3301.github.io/symmetria/api-analytics.html)                          |
| Search by text, vectors or both                               | [Search and pgvector](https://nokturnal3301.github.io/symmetria/api-search.html)                                      |
| Handle PostgreSQL failures and rejected values (`ValueError`) | [Error classes](https://nokturnal3301.github.io/symmetria/api-types.html#error-classes)                               |
| Search text, change its case or join it                       | [Text methods](https://nokturnal3301.github.io/symmetria/api-analytics.html#text-methods)                             |
| Compare with the database's clock                             | [Current time and intervals](https://nokturnal3301.github.io/symmetria/api-analytics.html#current-time-and-intervals) |

## AI coding agents

A coding agent knows Prisma and Drizzle better than Symmetria and tends to write
their API. This package ships a cheat sheet for it,
`node_modules/symmetria/AGENTS.md`: one page of tested code for the installed
version and the mistakes to avoid
([read it online](https://nokturnal3301.github.io/symmetria/agents.md)).

With [Symmetria Kit](https://www.npmjs.com/package/symmetria-kit),
`symmetria init` adds a short block of rules to your project's `AGENTS.md` and
to the agent files it already has (`CLAUDE.md`, `GEMINI.md` and the rule files
of Cursor, Copilot, Windsurf and Zed), and `symmetria agents` refreshes it after
an upgrade.

The type declarations in this package carry a description and a tested example
for the public API. An editor shows them when you hover over a function or a
method, and an agent that reads `dist/*.d.ts` finds them next to the signature.
A call in another library's shape, such as `where: { views: { gt: 10 } }` or
`findMany()`, throws with the Symmetria form in its message.

The documentation is published as text too:
[llms.txt](https://nokturnal3301.github.io/symmetria/llms.txt) links every page
as Markdown,
[llms-small.txt](https://nokturnal3301.github.io/symmetria/llms-small.txt) holds
the everyday parts in one file and
[llms-full.txt](https://nokturnal3301.github.io/symmetria/llms-full.txt) all of
it.

## License

[MIT](https://github.com/nokturnal3301/symmetria/blob/main/LICENSE)
