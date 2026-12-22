# Core concepts

[← Symmetria](../README.md) · [API reference](reference.md) ·
[Advanced recipes](advanced.md) · [Runnable examples](../examples/README.md)

A post has one author and may have an editor. Use those two relationships to
learn when to select a field, when to return a nested object and when to join
tables explicitly.

The examples use the schema below. Compared with
[Get started](../README.md#get-started), users have an `active` flag and posts
have an optional editor instead of a `published` flag. Choose how to follow
along:

- **Offline:** use `appSchema.posts(...)` instead of `db.posts(...)`. Call
  `toSQL()` to see the SQL and parameters. Skip the connection and `await`.
- **With PostgreSQL:** start a fresh project, run `init` and use this schema
  before generating the initial migration. Run the
  [transaction example](#5-write-rows-and-group-work-in-a-transaction) once to
  give the reads a post with an author and no editor.

## 1. Describe data once, connect where needed

A schema describes tables and relationships. It can generate SQL without opening
a connection, so migrations can import it independently of your application.

```ts
// src/database/schema.ts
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
  title: text,
  author: one(users.posts),
  editor: maybe(users.edited),
  views: bigint.default(0n),
});

export const appSchema = schema({ users, posts });
```

`posts: many` and `edited: many` name two different lists on a user. The
declarations on `posts` say which foreign key fills each list:

| PostgreSQL column | TypeScript key | In `db.posts` | In `db.users` |
| ----------------- | -------------- | ------------- | ------------- |
| `posts.author_id` | `authorId`     | `author.name` | `posts(...)`  |
| `posts.editor_id` | `editorId`     | `editor.name` | `edited(...)` |

If Ada wrote a post and Lin edited it, that post appears in Ada's `posts` and
Lin's `edited`. Both directions use the same stored IDs. `one(users.posts)`
requires an author. `maybe(users.edited)` allows `editorId` to be `null`. Both
create an index by default. Use `.noIndex` to skip it. See
[relations](reference.md#relations-one-maybe-many) for the available modifiers.

### Connect the schema

The generated connection imports `appSchema`. Here is the equivalent setup with
a pool of up to ten connections. Import `db` from this module in the following
examples.

```ts
// src/database/index.ts
import { createDatabase } from "symmetria";
import { postgres } from "symmetria/pg";
import { appSchema } from "./schema.ts";

export const db = createDatabase({
  schema: appSchema,
  driver: postgres({ url: process.env.DATABASE_URL!, max: 10 }),
});
```

Official drivers ship in the same package. `symmetria/driver` and `symmetria/pg`
use node-postgres (install `pg`); `symmetria/bun` uses Bun's native SQL pool.

`createDatabase` preserves the schema's types and scopes and reuses its
metadata. `await db.$close()` closes the supplied driver; database handles using
the same driver share its lifetime.

## 2. A shape describes the result

The projection selects result fields. A separate options object controls which
rows SQL returns and their order. Both callbacks receive the same typed source,
so you can filter or sort by fields without selecting them.

```ts
const query = db.posts(
  ({ title, views }) => ({
    title,
    views,
  }),
  {
    where: ({ views }) => views.above(10),
    orderBy: ({ id }) => id.descending,
    limit: 20,
  },
);

console.log(query.toSQL()); // SQL and bound parameters; no execution
const rows = await query; // { title: string; views: bigint }[]
```

### Query conventions

**Destructure columns and relations from the first argument, SQL tools from the
second.** Return an object with the keys you want in the result:

```ts
const labels = db.posts(({ title, editor }, { coalesce }) => ({
  title,
  editor: coalesce(editor.name, "Unassigned"),
}));
```

Here `title` keeps its name. `editor` in the argument list is a relation;
`editor` in the result is a string. `coalesce` returns the first non-null value,
so a post without an editor shows `"Unassigned"`.

The same pattern works in `where`, `orderBy` and nested queries. For example,
`({ views }) => views.above(10)` can filter by `views` even if you only return
`title`. TypeScript offers the fields of the current table in each callback.

- **Read a field through its relation.** Write `author.name` for a string,
  `author(({ name }) => ({ name }))` for an object and `posts(...)` for a list.
  Use `authorId` when you need the key itself.
- **Put the filter on the thing it should change.** Filter `editor` to hide a
  name. Filter `db.posts` to remove a post. Put sorting and limits on the
  collection they apply to.
- **Import a helper for reuse** when you share an expression across functions.
  An imported `coalesce` builds the same SQL as the one in the second argument.
- **Reach for an explicit JOIN** when you want different matching rules or a
  source outside the declared relationships.

The second argument also offers `join`, `leftJoin`, `innerJoin`, `crossJoin` and
`whereNotNull`. These tools change the current query, so they are available only
inside its callbacks. See
[SQL expression helpers](reference.md#sql-expression-helpers).

Two tools also narrow the result type. An explicit
[`innerJoin()`](#4-use-an-explicit-join-when-its-behavior-matters) requires a
match. `whereNotNull(column)` adds `IS NOT NULL` and returns the column without
`null` in its type.

### How many rows do you expect?

Building a query or calling `toSQL()` does not execute it. Use `await query` to
run the query, or `query.execute()` when a function expects a promise. Choose a
method based on what your application should do if the query returns zero rows
or more than one:

| Method             | Result                | What it checks                |
| ------------------ | --------------------- | ----------------------------- |
| `await query`      | Array, possibly empty | Accepts any number of rows    |
| `query.first()`    | First row or `null`   | Requests at most one row      |
| `query.maybeOne()` | One row or `null`     | Rejects multiple rows         |
| `query.one()`      | One row               | Rejects zero or multiple rows |

Use `orderBy` when the first row must be predictable. If you already know the
key, `await db.posts.get(1)` rejects when the post is missing, while
`await db.posts.find(1)` returns `null`. For a unique column, pass an object:
`await db.users.find({ email: "ada@example.com" })`.

## 3. Choose a flat field or a nested result

Most relationship queries start with one of these two forms.

### A related field in the current row

```ts
const cards = await db.posts(({ title, authorId, author, editor }) => ({
  title,
  authorId,
  authorName: author.name,
  editorName: editor.name,
}));
```

`authorId` reads the ID without a JOIN. The names need JOINs: INNER JOIN for the
required author and LEFT JOIN for the optional editor. If the transaction
example gives Ada ID `1`, you get:

```json
[
  {
    "title": "A first post",
    "authorId": 1,
    "authorName": "Ada",
    "editorName": null
  }
]
```

INNER JOIN only returns matching rows. If PostgreSQL row-level security hides
the author, the author JOIN leaves that post out. This is how the returned
`authorName` can remain a non-null `string`. A `count()` keeps the JOIN too,
unless the schema says
[`rowSecurity: false`](reference.md#tables-without-row-level-security).

A `$scope()` on `users` works differently: the path becomes a LEFT JOIN, so the
post stays and `authorName` reads `null` there, although its type still says
`string` ([scoped databases](reference.md#scoped-databases)). Use
`innerJoin(author)` to keep only the posts whose author the scope admits.

### Filter the name or the post?

Suppose Ada is active, Lin is inactive and a third post has no editor. You want
every post, but only active editors should appear by name:

```ts
const activeEditors = await db.posts(({ title, author, editor }) => ({
  title,
  author: author.name,
  editor: editor({ where: { active: true } }).name,
}));
```

The filter belongs to `editor`. Symmetria adds it to the `LEFT JOIN` condition.
You get `editor: string | null` directly, with no object to unwrap. Even a
required `author` can fail a filter, so
`author({ where: { active: true } }).name` also returns `string | null`.

Now suppose you want **only posts with an active editor**. Move the filter to
the posts query:

```ts
const reviewed = await db.posts(
  ({ title, editor }) => ({
    title,
    editor: editor.name,
  }),
  { where: ({ editor }) => editor.active.is(true) },
);
```

<!-- explore:visibility -->

| Assigned editor | `editor.name` | Filter on `editor` | Filter on `db.posts` |
| --------------- | ------------- | ------------------ | -------------------- |
| Ada, active     | `"Ada"`       | `"Ada"`            | `"Ada"`              |
| Lin, inactive   | `"Lin"`       | `null`             | Post omitted         |
| No editor       | `null`        | `null`             | Post omitted         |

To read several fields with the same condition, give the filtered relation a
name. Both fields use one join. The original `editor` still sees Lin:

```ts
const contacts = db.posts(({ title, editor }) => {
  const active = editor({ where: { active: true } });

  return {
    title,
    assigned: editor.name,
    displayName: active.name,
    contact: active.email,
  };
});
```

See [filtered fields](reference.md#filtered-to-one-fields) for callback
conditions and how to follow a filtered relation further.

### An object or collection inside the current row

```ts
const articles = await db.posts(({ title, author }) => ({
  title,
  author: author(({ name }) => ({ name })),
}));
// { title: string; author: { name: string } | null }[]

const authors = await db.users(({ name, posts }) => ({
  name,
  posts: posts(({ title }) => ({ title }), {
    orderBy: ({ id }) => id.descending,
    limit: 3,
  }),
}));
// { name: string; posts: { title: string }[] }[]
```

`posts(...)` looks up posts by `author_id`. To look them up by `editor_id`,
destructure `edited` instead and call `edited(...)`. Each query executes one SQL
statement. The nested limit is **three posts per user**. Users without posts get
`[]`, and nested collections do not multiply the outer rows.

To return the active editor as a **single object**, put the fields inside the
relation callback. This keeps the ID and name together, even when you add more
fields later:

```ts
const bylines = await db.posts(({ title, editor }) => ({
  title,
  editor: editor(
    ({ id, name }) => ({
      id,
      name,
    }),
    { where: { active: true } },
  ),
}));
```

Ada's post has `editor: { id: 1, name: "Ada" }` if her ID is 1. Lin's has
`editor: null`. If you build an object yourself from two filtered fields, you
get an object with two null fields instead.

### Why a required author still has a nullable object

A required foreign key guarantees that a referenced row exists. A nested query
can still filter it out:

```ts
const filtered = await db.posts(({ title, author }) => ({
  title,
  author: author(({ name }) => ({ name }), {
    where: ({ name }) => name.is("Ada"),
  }),
}));
```

A post written by Grace remains in `filtered`, with `author: null`. Scopes and
row-level security can also hide related rows. Nested to-one types therefore
conservatively include `null`, even for required foreign keys.

| Shape                                      | Missing related result                          | Effect on parent rows                             |
| ------------------------------------------ | ----------------------------------------------- | ------------------------------------------------- |
| `author.name`                              | Required INNER JOIN finds no match              | Parent is omitted (a scope keeps it, with `null`) |
| `editor.name`                              | `null`                                          | LEFT JOIN retains the parent                      |
| `editor({ where: { active: true } }).name` | `null` even for an assigned but inactive editor | Filtered LEFT JOIN retains the parent             |
| `author(({ name }) => ({ name }))`         | `null`                                          | Nested projection retains the parent              |
| `posts(({ title }) => ({ title }))`        | `[]`                                            | Nested projection retains the parent              |

## 4. Use an explicit JOIN when its behavior matters

For example, to return only posts with a visible editor:

```ts
const edited = await db.posts(({ title, editor }, { innerJoin }) => ({
  title,
  editorName: innerJoin(editor).name,
}));
// { title: string; editorName: string }[]
```

<!-- explore:joins -->

`innerJoin` requires a match; `leftJoin` retains unmatched parents and makes
joined fields nullable. Both infer the target and ON condition from the relation
or its foreign key. Destructure `editorId` instead of `editor` and
`innerJoin(editorId)` works too. `author` and `editor` identify the two roles of
`users`. The shorthand `join` chooses a kind from the relationship:

| Source for `join(...)`                        | Automatic choice |
| --------------------------------------------- | ---------------- |
| Required forward foreign key                  | INNER            |
| Optional forward foreign key                  | LEFT             |
| Reverse or many-to-many relationship          | LEFT             |
| A source reached through an optional ancestor | LEFT propagates  |
| A target table a `$scope()` filters           | LEFT             |

An INNER JOIN preserves each column's own nullability; a nullable column stays
nullable. Joining a collection can produce several rows per parent. Choose a
nested callback when you want an array instead. See
[JOIN details](reference.md#local-joins) for aliases, repeated sources and
custom ON conditions.

## 5. Write rows and group work in a transaction

Writes use scalar columns such as `authorId`. `returning()` names the returned
columns, or takes a shape callback:

```ts
await db.$transaction(async (transaction) => {
  const author = await transaction.users
    .insert({ name: "Ada", email: "ada@example.com" })
    .returning("id");

  await transaction.posts.insert({
    title: "A first post",
    authorId: author.id,
    editorId: null,
    views: 0,
  });
});
```

The first run creates Ada and her post. If the email already exists, PostgreSQL
rejects the insert and the transaction does not add a post. To attach a post to
an existing user, replace the insert with
`await transaction.users.get({ email: "ada@example.com" })`.

A single-row insert with `returning` returns an object; a bulk insert returns an
array. Await every operation inside a transaction and use the supplied
transaction handle. Throwing rolls back the work. See
[writes](reference.md#insert-update-delete) and
[transactions](reference.md#transactions) for updates, conflicts and savepoints.

A mistake in the query itself, such as an unknown column, throws where the query
is built.

A problem with the values, such as `null` for a required column or `1.5` for an
`int`, rejects the promise when the write runs, before anything is sent, so
`.catch()` and `try { await … }` handle request data in one place (see
[when errors surface](reference.md#when-errors-surface)).

## 6. Keep large values exact at the JSON boundary

Bigint writes and comparisons accept safe JavaScript integers: `views.above(10)`
and `{ views: 42 }` work. Schema defaults use bigint literals, such as
`bigint.default(0n)`. Use bigint literals for larger inputs too, such as
`9007199254740993n`. An unsafe integer `number` input rejects the query when it
runs.

Results remain JavaScript `bigint`; decimal `numeric()` values are strings. For
PostgreSQL integer-range values, `int` gives ordinary `number` results. Choose
the storage type for the domain rather than converting large results to `number`
and losing precision.

Arithmetic stays exact the same way, and its result type is what PostgreSQL
returns. `quantity.multiply(price)` and `quantity.divide(2)` are decimal strings
(division never drops the fraction); `quantity.quotient(2)` is the whole-number
part, a `number`.

A fraction next to an integer column is written as text,
`quantity.multiply("1.5")`; `quantity.multiply(1.5)` rejects the query like
`1.5` written to an `int`. `real` and `doublePrecision` columns stay floats (see
[arithmetic](reference.md#arithmetic)).

JSON has no bigint type. `JSON.stringify` throws on a JavaScript `bigint` by
default. Use a replacer to convert only those values, including nested ones:

```ts
const body = JSON.stringify(rows, (_key, value) =>
  typeof value === "bigint" ? value.toString() : value,
);
const response = new Response(body, {
  headers: { "content-type": "application/json" },
});
```

For example, `9007199254740993n` becomes `"9007199254740993"`. Converting it to
`number` first would round it to `9007199254740992`. Document those response
fields as strings. Clients can use `BigInt(value)` for exact arithmetic.

## 7. Search, vectors and relations without keys

The same shapes cover PostgreSQL features that usually need hand-written SQL.
`searchDocument()` builds a weighted full-text document from several columns;
`.search()`, `.searchRank()` and `.searchHeadline()` filter, order and
highlight.

Declaring the same document with `index(...).using("gin")` makes the index
usable by the query.

`vector(n)` from `symmetria/vector` stores pgvector embeddings written as plain
number arrays, with `cosineDistance()`, `l2Distance()`, `innerProduct()` and
`l1Distance()` for ordering and HNSW or IVFFlat indexes.

For a question like “How do I undo a migration?”, a relevant passage might say
“roll back” instead of “undo”. Combine a word index with an embedding model to
search for both the words and the idea.

```ts
import { bm25 } from "symmetria/search";
import { voyage4 } from "symmetria/voyage";

const chunks = table({
  id: int.auto,
  content: text,
}).search(({ content }) => ({
  about: {
    words: bm25(content),
    meaning: voyage4(content),
  },
}));
```

The migration creates the indexes and a hidden vector column. Each insert fills
that column. Once you register the table and connect, one statement ranks the
passages and returns up to six matches:

```ts
await db.chunks.search({ about: "How do I undo a migration?", limit: 6 });
```

See [search by words and meaning](reference.md#search-by-words-and-meaning) for
the PostgreSQL extensions, model credentials and ranking options.

### Relate tables without a foreign key

In a separate legacy schema, a post might store an author's name instead of an
ID. Define how the two columns match once:

```ts
const users = table({
  id: int.auto,
  name: text,
});
const posts = table({
  id: int.auto,
  title: text,
  authorName: text,
}).relations(({ authorName }, { to }) => ({
  author: to(users).one(({ name }) => authorName.is(name)),
}));
const legacy = schema({ users, posts });
const byAuthor = legacy.posts(({ title, author }) => ({
  title,
  author: author.name,
}));
```

`author.name`, nested `author(...)` and `innerJoin(author)` then work like any
other relation; the to-one side is always optional because no key guarantees a
match.

When several users share the name, `one()` takes the first match by the target's
primary key, so a post never appears twice. Nothing is added to the database or
to migrations.

## 8. Read large results in batches

To export many rows, build a query without a total limit. Using `limit: 20`
would stop the export after twenty rows, even with a larger batch size.

```ts
const exportPosts = db.posts(({ id, title }) => ({ id, title }), {
  orderBy: { id: "asc" },
});

for await (const row of exportPosts.stream({ size: 1000 })) {
  console.log(row.id, row.title);
}
```

The loop receives one row at a time. The driver fetches up to 1,000 rows at a
time through a PostgreSQL cursor and keeps one pool connection for the
transaction.

If another query is waiting for a connection and the consumer stops asking for
rows for a minute, the stream releases the connection and the next read fails.
See [streaming rows](reference.md#streaming-rows) for `idleTimeoutMs`.

For a web page where the user might come back later, use
[cursor pages](reference.md#cursor-pages) instead. Save the next cursor with the
filters and ordering and request another page only when the user asks.

## Where to go next

- [Runnable examples](../examples/README.md) for complete programs.
- [Reusable shapes](reference.md#reusable-projections) for shared projections.
- [Scopes](reference.md#scoped-databases) for tenant and visibility filters that
  also check every row a scoped write leaves behind.
- [SQL names](reference.md#sql-names) for existing tables with different naming
  conventions, and
  [reference modifiers](reference.md#reference-modifiers-and-the-earlier-spelling)
  for keys that point at a unique column instead of the primary key.
- [Full-text search](reference.md#full-text-search),
  [vectors](reference.md#vectors-pgvector) and
  [relations without a foreign key](reference.md#relations-without-a-foreign-key).
- [Streaming rows](reference.md#streaming-rows) and
  [transactions](reference.md#transactions) with retries.
- [API reference](reference.md) for precise rules and advanced SQL.
- [Kit](../packages/kit/README.md) for migrations and interactive tools.

Use `Infer<typeof db.users>`, `InferInsert<typeof db.users>` and
`InferUpdate<typeof db.users>` to name the row, insert and update types in a
function signature. For transactions that may need to run again after a
serialization failure or deadlock, see the `retries` option in
[transactions](reference.md#transactions).

Application imports come from `symmetria`, a driver (`symmetria/bun` or
`symmetria/pg`), the feature entries used above (`symmetria/vector`,
`symmetria/search` and the embedding models such as `symmetria/voyage`) and
`symmetria-kit`.

`symmetria/driver` aliases the `pg` adapter; `symmetria/internal` is the private
integration bridge used by the matching Kit release.
