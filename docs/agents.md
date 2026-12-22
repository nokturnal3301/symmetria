# Symmetria cheat sheet for coding agents

<!-- prettier-ignore-start -->

Symmetria is a type-safe query builder for PostgreSQL and TypeScript: declare tables and relations
once, then call a table with the shape you want back (nested lists come in the same SQL statement).
The `symmetria` CLI (package `symmetria-kit`) writes SQL migrations from the same schema.
PostgreSQL 14+, Node.js 24.11+ or Bun 1.4.4+, ESM only. **It is not Prisma, Drizzle or Kysely:
write what this page shows, not what they taught you.**

Imports: `symmetria` (schema, queries, errors); `symmetria/pg` (`postgres`; install the pg package)
or `symmetria/bun` (`postgres` over Bun's own pool); `symmetria/vector` (`vector`, `halfvec`);
`symmetria/search` (`bm25`, `fullText`, `embedder`); embedding models in `symmetria/voyage`,
`symmetria/openai`, `symmetria/cohere`, `symmetria/google`, `symmetria/mistral`, `symmetria/jina`,
`symmetria/ollama`; `symmetria/better-auth` (`symmetriaAdapter`); `symmetria/opentelemetry`
(`traced`); `symmetria-kit` (`defineMigrationConfig`); `symmetria-kit/testing` (`testDatabase`).

## Schema

```ts
import { createDatabase, schema, table, one, maybe, many, index, prepare, now } from "symmetria";
import { int, text, bool, bigint, numeric, date, timestamptz, jsonb, oneOf } from "symmetria";
import { postgres } from "symmetria/pg";

const users = table({
  id: int.auto, // identity; uuid.v4 for a UUID key
  email: text.unique, // NOT NULL unless .nullable
  name: text,
  active: bool.default(true),
  seenAt: timestamptz.nullable,
  posts: many, // a slot: the reverse side of a key another table declares
  edited: many,
}).indexes(({ email }) => ({ login: index(email.toLowerCase()).unique }));
const tags = table({ id: int.auto, label: text.unique, posts: many });
const posts = table({
  id: int.auto,
  title: text,
  author: one(users.posts), // creates authorId (author_id NOT NULL, foreign key, index)
  editor: maybe(users.edited), // nullable editorId
  tags: many(tags.posts), // many-to-many; the junction table is db.postsTags
  state: oneOf("draft", "published").default("draft"), // PostgreSQL enum
  views: bigint.default(0n),
  price: numeric(10, 2).nullable,
  day: date.nullable,
  meta: jsonb<{ theme?: string }>().nullable,
  createdAt: timestamptz.now, // camelCase keys are snake_case in SQL: created_at
}).indexes(({ authorId, title, createdAt, id }) => ({
  feed: index(authorId, createdAt.descending, id.descending),
  slug: index(authorId, title).unique, // a key for find(), by.slug() and upsert
}));
export const appSchema = schema({ users, tags, posts }); // works offline: .toSQL()
export const db = createDatabase({ schema: appSchema, driver: postgres({ url: process.env.DATABASE_URL! }) });
```

- `author: one(users.posts)` already declares `authorId`; adding `authorId: int` is an error. There
  is no `references()` and no `relations()`.
- Columns and their modifiers are properties, not calls: `int.auto`, `text.nullable`, `.unique`,
  `.index`, `.primaryKey`, `.array`. Only `.default(v)`, `.named("sql_name")`, `numeric(10, 2)` and
  `varchar(n)` take arguments. Also `smallint`, `real`, `doublePrecision`, `timestamp`, `interval`,
  `bytea`; on a table `.primaryKey()`, `.checks()`, `.computed()`.
- Also `one(posts)` (no slot: the reverse side is named after the key's table), `.cascade` after
  it, `maybe(self.replies)` for a tree, `link(users.following, users.followers)` for a many-to-many
  declared on its own.
- `schema(tables, { rowSecurity: false })` is for a database where no row-level security policy
  hides rows; it is not a default to reach for.

## Reads

A read is `db.<table>(projection, options)`. The projection destructures columns and relations and
returns the object you want; SQL tools are its second argument. Nothing runs until it is awaited.

```ts
const feed = db.posts(
  ({ id, title, authorId, author, editor, tags }) => ({
    id,
    title,
    authorId, // the key itself, no JOIN
    author: author.name, // one field through a relation: JOIN
    editor: editor(({ id, name }) => ({ id, name })), // chosen fields: an object, typed `| null`
    tags, // a relation by its name: its rows' own columns (to-many: array; to-one: object or null)
  }),
  {
    where: ({ state, views, title, editorId, author, createdAt }, { or, now }) => [
      state.is("published"), // a list is AND
      or(views.atLeast(100), editorId.isNot(null)),
      title.includes("sql", { ignoreCase: true }), // also startsWith, endsWith: % and _ are escaped
      author.active, // a boolean column is a condition; not(author.active) negates it
      createdAt.above(now().minus("7 days")),
    ],
    orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
    limit: 20,
  },
);
feed.toSQL(); // { sql, parameters }, no connection needed
const authors = db.users(
  ({ name, posts }) => ({
    name,
    written: posts.count(),
    views: posts.sum.views, // also average, minimum, maximum
    latest: posts(({ title }) => ({ title }), { orderBy: { id: "desc" }, limit: 3 }), // per user
  }),
  { where: ({ posts }) => posts.some(({ views }) => views.above(0)), orderBy: { written: "desc" } },
);
const byState = db.posts(({ state }, { count }) => ({ state, total: count() }), {
  groupBy: ({ state }) => [state], // every plain column selected beside an aggregate, or it throws
  having: (_, { selected }) => selected.total.above(1),
});

await db.posts.get(1); // by primary key; rejects with NotFoundError
await db.users.find({ email: "ada@x.io" }); // by a unique key; null when there is none
await db.users({ where: ({ email }) => email.toLowerCase().is("ada@x.io") }).maybeOne();
await feed.first(); // or null; .one() and .maybeOne() reject on a second row
await db.posts({ where: { state: "draft", editorId: null } }).count(); // also .exists()
const list = db.posts(({ id, title }) => ({ id, title }), {
  where: { authorId: 1 },
  // ends in a unique key; deep pages are fast because the schema declares this order (`feed`)
  orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
});
const page = await list.page({ size: 20 }); // { items, nextCursor, previousCursor }
if (page.nextCursor) await list.page({ size: 20, after: page.nextCursor });
for await (const row of list.stream()) void row.id;
const byAuthor = prepare({ author: int }, (p) => db.posts({ where: { authorId: p.author } }));
await byAuthor({ author: 1 });
```

- Comparisons: `is`, `isNot`, `above`, `below`, `atLeast`, `atMost`, `between(a, b)`, `in([...])`,
  `notIn([...])`; `is(null)` is `IS NULL`.
- Text: `startsWith`, `endsWith`, `includes` (use them, not hand-built `like` patterns),
  `toLowerCase()`, `toUpperCase()`, `trim()`, `concat(...)`, `replaceAll(a, b)`.
- Time: `now()` and `today()`, with `.plus("7 days")` and `.minus("1 month")`; date columns take
  them too, as in `day.below(today())`.
- Tools (second argument, also importable from `symmetria`): `and`, `or`, `not`, `when`, `exists`,
  `count`, `sum`, `average`, `coalesce`, `now`, `today`, `dateTrunc`, `rowNumber`, `sql`; callback
  only: `innerJoin`, `leftJoin`, `whereNotNull`, `row`, `selected`.
- Object forms: `where: { state: "draft" }` is equality on columns, `orderBy: { id: "desc" }` takes
  selected fields or columns. Anything else is a callback.
- Also `posts.none(...)`, `posts.every(...)`, `views.plus(1)`, `meta.path("theme")`, raw
  `` sql<boolean>`${title} ~* ${pattern}` ``, the option `forUpdate: { skipLocked: true }`, and
  `query.cte("name")` to read from a query as from a table.

## Writes

```ts
const ada = await db.users.insert({ email: "ada@x.io", name: "Ada" }).returning("id"); // one object
await db.tags.insert([{ label: "sql" }, { label: "bun" }]).returning(); // bulk: an array of rows
const post = await db.posts
  .insert({
    title: "Nested",
    author: { connect: ada.id }, // or authorId: ada.id, never both
    editor: { create: { email: "ed@x.io", name: "Ed" } },
    tags: { connectOrCreate: [{ label: "sql" }, { label: "new" }] },
  })
  .returning(({ id, title }) => ({ id, title }));
await db.posts.byId(post.id).update(({ views }) => ({ views: views.plus(1) }));
await db.users.byId(ada.id).update({ seenAt: now() }); // the database's clock
await db.posts.update({ state: "published" }, { where: ({ views }) => views.above(0) });
await db.posts.delete({ where: { id: post.id } }); // without returning(): { affectedRows }
await db.users.upsert({ email: "ada@x.io", name: "Ada L." }, { by: "email" });
await db.users.insert({ email: "ada@x.io", name: "Ada" }).onConflict("email").doNothing();
await db.$transaction(
  async (tx) => {
    const lin = await tx.users.insert({ email: "lin@x.io", name: "Lin" }).returning("id");
    return tx.posts.insert({ title: "First", authorId: lin.id }).returning();
  }, // a throw rolls back; tx.$transaction(...) is a savepoint
  { retries: 3, isolationLevel: "serializable" },
);
const { items, total } = await db.$batch((db) => ({
  items: db.posts({ orderBy: { id: "desc" }, limit: 20 }),
  total: db.posts.count(), // both in one statement
}));
const mine = db.$scope({ posts: ({ authorId }) => authorId.is(ada.id) }); // filters and checks posts
```

- `update` and `delete` with `returning()` resolve to arrays. Both need `where`, a lookup (`byId`,
  `by.email(...)`) or an explicit `.all()`; without one they throw.
- `$transaction` takes a callback, not a list; use `tx` for every statement and await each one.

## Not Prisma, not Drizzle, not Kysely

Each `wrong:` line is a type error or throws; write what is under it. **The error messages name
the right form: when a call throws, read the message before you guess again.**

```ts
// wrong: db.posts.findMany({ where: { id: 1 } })
// wrong: db.posts.findUnique({ where: { id: 1 } })
db.posts.find(1);
// wrong: db.select().from(posts)
// wrong: db.selectFrom("posts").selectAll()
// wrong: db.posts(({ id }) => ({ id })).where(({ id }) => id.is(1)).limit(1)
// wrong: db.posts({ select: { title: true }, include: { author: true } })
db.posts(({ title, author }) => ({ title, author }), { where: { id: 1 }, limit: 1 });
// wrong: db.posts({ where: { views: { gt: 10 } } })
// wrong: db.posts({ where: ({ views }) => gt(views, 10) })
// wrong: db.posts({ where: ({ views }) => views > 10 })
db.posts({ where: ({ views }) => views.above(10) });
// wrong: db.posts({ where: ({ id }) => id === 1 })
db.posts({ where: { id: 1 } });
// wrong: db.posts({ where: (p) => p.id.is(1) && p.title.is("x") })
db.posts({ where: (p) => [p.id.is(1), p.title.is("x")] });
// wrong: db.posts({ where: (p) => !p.id.is(1) })
db.posts({ where: (p) => p.id.isNot(1) }); // or not(p.id.is(1))
// wrong: db.posts({ where: { OR: [{ id: 1 }, { author: { name: "Ada" } }] } })
db.posts({ where: ({ id, author }, { or }) => or(id.is(1), author.name.is("Ada")) });
// wrong: db.posts({ orderBy: { author: { name: "asc" } }, take: 10 })
// wrong: db.posts({ orderBy: ({ author }) => asc(author.name), limit: 10 })
db.posts({ orderBy: ({ author }) => author.name.ascending, limit: 10 });
// wrong: db.posts(({ state }, { count }) => ({ state, total: count() }))
db.posts(({ state }, { count }) => ({ state, total: count() }), { groupBy: ({ state }) => [state] });
// wrong: db.posts.create({ data: { title: "Hi", authorId: 1 } })
// wrong: db.insert(posts).values({ title: "Hi", authorId: 1 })
// wrong: db.posts.insert({ title: "Hi", authorId: 1 }).returning({ id: true })
db.posts.insert({ title: "Hi", authorId: 1 }).returning("id");
// wrong: db.posts.update({ where: { id: 1 }, data: { title: "Hi" } })
db.posts.byId(1).update({ title: "Hi" });
// wrong: db.posts.byId(1).update({ views: { increment: 1 } })
db.posts.byId(1).update(({ views }) => ({ views: views.plus(1) }));
// wrong: db.posts.update({ title: "Hi" })
db.posts.update({ title: "Hi" }).all(); // every row, on purpose
// wrong: db.$transaction([db.users.count(), db.posts.count()])
db.$batch((db) => [db.users.count(), db.posts.count()]); // reads; writes go in a $transaction callback
// wrong: (await db.posts.byId(1)).title
db.posts.get(1); // the row; an awaited query, byId() included, is an array
// wrong: await db.posts
await db.posts({ orderBy: { id: "asc" }, limit: 50 });
// wrong: table({ id: int().primaryKey(), name: text().notNull() })
// wrong: table({ id: int.auto, authorId: int.references(() => users.id) })
table({ id: int.auto, name: text, author: one(users.posts) });
```

These type-check and run, and are wrong. The comment is how the SQL they send ends.

```ts
db.posts({ where: (p) => p.id.is(1) || p.title.is("x") }); // => "id" = $1
db.posts({ where: { title: undefined } }); // => no WHERE
db.posts({ limit: 10 }); // => no ORDER BY
```

- `||` is JavaScript: only the first condition is sent, without an error. Use `or()`.
- An `undefined` value is skipped in a `where` object, so an empty request field removes its
  filter; an `update` or `delete` whose filter ends up empty throws.
- `limit` without `orderBy` returns any rows: sort what you limit.
- `db` inside `$transaction` runs outside it and survives its rollback: use `tx`.
- `&&` and `!` throw only when written on a column's comparison (`p.id.is(1) && …`, `!p.id.is(1)`).
  On a variable, a renamed column, `startsWith()`/`has()`/`some()`, and as `===` or `!column`, they
  are type errors at most: in plain JavaScript the filter is dropped. Write `and()`, `not()`, `isNot()`.

## Values that surprise

```ts
const row = await db.posts.get(1);
row.views satisfies bigint; // JSON.stringify throws on it: pass a replacer
row.price satisfies string | null; // numeric: exact decimal text; write "19.90"
row.day satisfies string | null; // date: text such as "2026-03-15"
row.createdAt satisfies Date; // timestamptz and timestamp
(await db.posts.count()) satisfies number;
(await authors)[0]?.views satisfies string | null | undefined; // sum() and average() too
JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
```

## Errors

Catch by class (`error instanceof UniqueViolation`):

- With a `code`: `NotFoundError` (`SYMMETRIA_RECORD_NOT_FOUND`), `TooManyRowsError`
  (`SYMMETRIA_TOO_MANY_ROWS`), `OutOfScopeError` (`SYMMETRIA_OUT_OF_SCOPE`), and `ValueError`
  (`SYMMETRIA_INVALID_VALUE`; read `table`, `column`, `problem`) for a value its column cannot
  take in a write, a filter or a key, refused before any SQL is sent.
- From PostgreSQL, a `QueryError`: `UniqueViolation`, `ForeignKeyViolation`, `NotNullViolation`,
  `CheckViolation`, `SerializationFailure`, `DeadlockDetected`, `ConnectionError`; read `sqlState`,
  `kind`, `table`, `constraint`, `columns` (schema keys), `detail`, `sql`, `parameters`.

## Search and vectors

```ts
// Needs extensions: pgvector for vector(), pg_search for bm25() (fullText() needs none).
import { vector } from "symmetria/vector";
import { bm25 } from "symmetria/search";
import { voyage4 } from "symmetria/voyage";

const notes = table({ id: int.auto, body: text, embedding: vector(3) }).search(({ body }) => ({
  about: { words: bm25(body), meaning: voyage4(body) },
}));
const library = schema({ notes });
library.notes.search({ about: "undo a migration", limit: 6 }); // words and meaning, one ranked list
library.notes({ orderBy: ({ embedding }) => embedding.cosineDistance([0, 1, 0]).ascending, limit: 5 });
```

## Migrations

```sh
# npm: npx --package symmetria-kit symmetria <command>
# Bun: bunx --bun --package symmetria-kit symmetria <command>
symmetria init # config, connection module, rules for coding agents
symmetria generate add_post_slug # after each schema edit: writes up.sql and down.sql
symmetria migrate --plan # show the SQL
symmetria migrate # apply it
symmetria status # applied and pending
symmetria drift # the database against the schema
symmetria diff --check # CI: exit 1 when a schema change has no migration
symmetria generate add_index --online # concurrent indexes, phased constraints
symmetria generate rename_title --rename posts.title=headline
symmetria pull # existing database: writes src/database/schema.ts; then init, generate initial,
symmetria adopt # and adopt, which records that migration as applied
```

- Change the schema, then `generate`: no DDL by hand, no edits to an applied migration. A rename
  needs `--rename`, a drop `--allow-destructive`.
- A statement that `lint` flags can carry `-- symmetria: reviewed: <reason>` directly above it, with
  no empty line between; the config key `unmanaged` lists database objects the schema cannot
  declare.

## When unsure

Do not guess from another library. Read the message of the error you got, print `query.toSQL()`,
read this page in the installed package (`node_modules/symmetria/AGENTS.md`), or search the whole
documentation in one file, <https://nokturnal3301.github.io/symmetria/llms-full.txt>.

<!-- prettier-ignore-end -->
