# Symmetria

Build PostgreSQL queries in TypeScript. Select a field from a related table,
return a nested list or calculate a total in one SQL statement. TypeScript
infers the result from the fields you select.

**PostgreSQL 14+ · Node.js 24.11+ or Bun 1.4.4+ · ESM · MIT**

[Playground](https://nokturnal3301.github.io/symmetria/playground.html) ·
[First query](https://nokturnal3301.github.io/symmetria/first-query.html) ·
[API reference](https://nokturnal3301.github.io/symmetria/reference.html) ·
[Migrations](https://www.npmjs.com/package/symmetria-kit)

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

## Define a schema

Start with two tables. A user can have many posts. A post belongs to one author.
Save this as `schema.ts`:

```ts
// schema.ts
import { schema, table, one, many, int, text, bool, bigint } from "symmetria";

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

export const appSchema = schema({ users, posts });
```

`author: one(users.posts)` gives you `post.author`, `post.authorId` and
`user.posts`. The migration creates an indexed `author_id` foreign key. Use
`maybe(users.posts)` if a post can have no author. Columns are required unless
declared nullable.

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

Use a field path for a flat result, or call the relation to return an object:

```ts
const feed = db.posts(({ title, author }) => ({
  title,
  authorName: author.name,
  profile: author(({ name, email }) => ({ name, email })),
}));

const recent = feed({ orderBy: { id: "desc" }, limit: 5 });
const published = recent({ where: { published: true } });
```

`published` adds a filter without changing `recent` or `feed`. In this schema
`authorName` is a string. A nested to-one selection such as `profile` can return
`null` if a filter hides the related row. See
[how joins affect missing rows](https://nokturnal3301.github.io/symmetria/guide.html#3-choose-a-flat-field-or-a-nested-result).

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

| I need to…                                                  | Reference                                                                                    |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Map existing SQL names or join tables without a foreign key | [Schemas and relations](https://nokturnal3301.github.io/symmetria/api-schema.html)           |
| Model enums, JSON, constraints and indexes                  | [Columns and indexes](https://nokturnal3301.github.io/symmetria/api-columns.html)            |
| Map every enum label to a result with `.match()`            | [Enum mappings](https://nokturnal3301.github.io/symmetria/api-select.html#enum-mappings)     |
| Batch reads, paginate or stream an export                   | [Relations and pagination](https://nokturnal3301.github.io/symmetria/api-reads.html)         |
| Upsert rows, insert a graph or retry a transaction          | [Writes and transactions](https://nokturnal3301.github.io/symmetria/api-writes.html)         |
| Rank or group results in PostgreSQL                         | [Aggregates, windows and CTEs](https://nokturnal3301.github.io/symmetria/api-analytics.html) |
| Search by text, vectors or both                             | [Search and pgvector](https://nokturnal3301.github.io/symmetria/api-search.html)             |
| Handle specific PostgreSQL failures                         | [Error classes](https://nokturnal3301.github.io/symmetria/api-types.html#error-classes)      |

## License

[MIT](https://github.com/nokturnal3301/symmetria/blob/main/LICENSE)
