# API reference

[← Symmetria](../README.md) · [Core concepts](guide.md) ·
[Advanced recipes](advanced.md) · [Runnable examples](../examples/README.md)

Start with [installation](../README.md#get-started) or
[compile your first query](https://symmetria.nokturnal.dev/first-query.html).
Use the links below to jump within this file, or
[search the reference by task](https://symmetria.nokturnal.dev/reference.html).

| Task                           | Sections                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Connect to PostgreSQL          | [Schema](#schema-and-connection) · [Relations](#relations-one-maybe-many) · [SQL names](#sql-names) · [Types](#types-in-your-own-code) · [Scopes](#scoped-databases)                                                                                               |
| Define columns and constraints | [Computed fields](#computed-fields-enums-and-json) · [Enums](#enum-types) · [JSON](#read-and-filter-json) · [Indexes](#indexes) · [Keys and checks](#primary-keys-and-check-constraints)                                                                           |
| Build a query                  | [SELECT](#select) · [Shapes](#shape-first-queries) · [JOINs](#local-joins) · [Reusable projections](#reusable-projections) · [Enum mappings](#enum-mappings) · [Text](#text-methods) · [Time](#current-time-and-intervals) · [Prepared queries](#prepared-queries) |
| Read related rows and pages    | [Nested results](#nested-relations) · [Lookups](#unique-key-lookups) · [Batches](#several-reads-in-one-statement) · [Cursor pages](#cursor-pages) · [Streaming](#streaming-rows)                                                                                   |
| Change data                    | [Writes](#insert-update-delete) · [Upserts](#upsert-by-a-unique-key) · [Nested inserts](#atomic-nested-inserts) · [Transactions](#transactions)                                                                                                                    |
| Calculate totals and ranks     | [Aggregates](#aggregates-and-subqueries) · [Relation aggregates](#relation-aggregates) · [CTEs and windows](#ctes-and-window-functions)                                                                                                                            |
| Handle values and connections  | [Codecs](#values-and-drivers) · [Arrays](#arrays) · [Errors](#error-classes) · [Drivers](#postgresql-adapters) · [better-auth](#better-auth)                                                                                                                       |
| Search                         | [Full text](#full-text-search) · [pgvector](#vectors-pgvector) · [Words and meaning](#search-by-words-and-meaning)                                                                                                                                                 |
| Inspect a request              | [Inspector](#query-inspector) · [Profiler](#live-request-profiler) · [Index advice](#index-advice) · [OpenTelemetry](#opentelemetry)                                                                                                                               |
| Generate migrations            | [Setup](#migrations) · [Agent rules](#rules-for-coding-agents) · [CLI flags](#cli-flags) · [Rename hints](#renames-and-using-conversions) · [Lint](#lint-saved-sql) · [Drift](#detect-schema-drift)                                                                |
| Deploy migrations              | [Adopt](#adopting-an-existing-database) · [Plan](#preview-a-migration-plan) · [Verify](#disposable-database-verification) · [Recover](#online-ddl-and-recovery)                                                                                                    |
| Work on Symmetria              | [Development](#development) · [License](#license)                                                                                                                                                                                                                  |

## Schema and connection

The query examples use three tables: users write and edit posts, and each post
can have multiple tags. The schema is usable offline. Only the `db` created at
the end needs a PostgreSQL connection to run queries.

```ts
import {
  schema,
  table,
  one,
  maybe,
  many,
  createDatabase,
  int,
  text,
  bigint,
  bool,
  oneOf,
  timestamptz,
} from "symmetria";
import { postgres } from "symmetria/pg";

// Each declaration can live in its own module.
const users = table({
  id: int.auto,
  name: text.unique,
  active: bool.default(true),
  posts: many,
  edited: many,
});
const tags = table({
  id: int.auto,
  label: text.unique,
  posts: many,
});

const posts = table({
  id: int.auto,
  title: text,
  author: one(users.posts),
  editor: maybe(users.edited),
  tags: many(tags.posts),
  views: bigint.default(0n),
  state: oneOf("draft", "published").default("draft"),
  createdAt: timestamptz.now,
});

export const appSchema = schema({ users, posts, tags });
export const db = createDatabase({
  schema: appSchema,
  driver: postgres({ url: process.env.DATABASE_URL! }),
});
```

Names come from object keys; camelCase maps to snake_case. Columns are non-null
by default. `author: one(users.posts)` creates the `authorId` column, the
`author` relationship of a post and the `posts` of a user; `tags: many(…)` is a
many-to-many relation with its own junction table.

The next section describes these declarations, and
[the one after it](#reference-modifiers-and-the-earlier-spelling) the modifiers
of a reference and the spelling without slots.

### Relations: one, maybe, many

Both sides of a relation can be written where they live. The table that is
referenced declares a _slot_, a name for the rows that point at it, and the
table that holds the foreign key claims it:

```ts
import { table, one, maybe, many, self, int, text } from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  posts: many, // user.posts
  edited: many, // user.edited
  profile: one, // user.profile, at most one row
  comments: many.cascade, // deleting a user deletes their comments
});
const tags = table({
  id: int.auto,
  label: text.unique,
  posts: many,
});
const posts = table({
  id: int.auto,
  title: text,
  author: one(users.posts), // author_id NOT NULL, indexed; post.author
  editor: maybe(users.edited), // editor_id, nullable
  tags: many(tags.posts), // many-to-many: post.tags and tag.posts
});
const profiles = table({
  id: int.auto,
  user: one(users.profile), // unique
});
const comments = table({
  id: int.auto,
  post: one(posts), // no slot named: posts.comments
  author: one(users.comments),
  parent: maybe(self.children), // a tree
  children: many,
});

export const appSchema = schema({ users, tags, posts, profiles, comments });
```

`one(users.posts)` is a required foreign key to `users`, `maybe(…)` an optional
one; both index the key, unless `.noIndex` says otherwise or
[another index starts with it](#indexes).

`users.posts` is a property of the table, so the editor completes it, a mistyped
slot is a type error on that line, and "go to definition" jumps to the other
side. A slot is a name, not a column: the row of `users` has no `posts` field.

- A slot claimed by a key is the reverse relation under that name. `one` as a
  slot (`profile: one`) makes the key unique: a one-to-one.
- A slot may say what deleting the parent does to the rows that claim it:
  `many.cascade` deletes them, `many.setNull` clears the reference (the other
  side must be `maybe()`), `many.restrict` refuses the delete, which is also the
  default. The key can say it instead (`one(users.posts).cascade`), but not both
  with different answers.
- `one(users)` without a slot names the reverse side after the table that holds
  the key, as `author: users` does; if `users` has a slot of that name
  (`comments: many`), the two are the same relation.
- After `one()` / `maybe()`: `.cascade`, `.restrict`, `.setNull` (optional keys
  only), `.unique`, `.noIndex`, `.by("email")`, `.column("author_email")` and
  `.onUpdate.cascade`.
- `maybe(self.children)` claims a slot of the table being declared. TypeScript
  cannot read a property name off `self`, so the types pair the key with the
  table's one slot nothing else claims; a table with two relations to itself
  names them with `self.nullable.inverse("…")`, the
  [earlier spelling](#reference-modifiers-and-the-earlier-spelling).
- A slot nothing claims, a slot claimed twice and a slot named like a table
  method (`index`, `named`, …) are errors, in the types and when `schema()`
  runs.

`tags: many(tags.posts)` declares a many-to-many relation and creates its
junction table: `posts_tags` with `posts_id` and `tags_id` (the two relation
names), both keys as the primary key, an index that starts with the second, and
rows that go when either side is deleted. It is a table of the schema,
`db.postsTags`.

`.with({ addedAt: timestamptz.now })` adds columns to it, `.named("post_tags")`
sets its SQL name and `.restrict` makes a linked row undeletable instead. When
the junction should be declared by itself, both tables carry a bare slot and
`link()` joins them:

```ts
const tags = table({
  id: int.auto,
  label: text.unique,
  posts: many,
});
const posts = table({
  id: int.auto,
  title: text,
  tags: many,
});
const postTags = link(posts.tags, tags.posts, {
  addedAt: timestamptz.now,
});

// Named references instead of slots, as junction() takes them:
const members = link({
  person: people,
  team: teams,
});
```

`link()` is `junction()` whose references cascade unless they say otherwise;
`junction()` keeps PostgreSQL's stricter default.

Inside a `schema()` callback a table is a keyed link and has no slots to name,
so a key is written `one(users)` or `maybe(users.inverse("edited"))` there;
`symmetria pull` writes this form.

A many-to-many of a table with itself joins two slots of that table:

```ts
const users = table({
  id: int.auto,
  name: text,
  following: many,
  followers: many,
});
const follows = link(users.following, users.followers);
// user.following and user.followers; db.follows holds the link rows
```

Each key of the junction is named after the collection its user appears in:
`followers_id` is the user who follows and `following_id` the user who is
followed, so `user.following` and `user.followers` read the same rows from
either end.

Both keys point at `users`, so `users` gets no collection of the link rows
themselves; read them through the junction table (`db.follows`).

### Reference modifiers and the earlier spelling

A relation can also be written without slots, as a reference to the table
itself. This spelling is still accepted and can be mixed with slots in one
schema: `one(users.posts)` is `users.index.inverse("posts")`, and both produce
the same tables, constraints and migrations.

```ts
const posts = table({
  id: int.auto,
  title: text,
  author: users.index,
  editor: users.nullable.inverse("edited"),
});
const postTags = junction({
  post: posts,
  tag: tags,
});
```

`author: users` creates `authorId` and the `author` relationship; `users.unique`
represents a one-to-one relation. The `postTags` junction links posts and tags
in both directions. Its two foreign keys form the primary key.

The primary key already serves lookups by its first key (`post_id`), so
`junction()` also creates an index for the other direction:
`post_tags_tag_id_post_id_idx`, on the second key followed by the first, so the
index itself holds the post ids of a tag. `.inverse("edited")` resolves
ambiguous reverse names.

A reference targets the primary key and creates a `<key>_id` column by default.
Suppose the users table has a unique email address. To store that address
instead of the numeric ID, select the unique column and name the foreign key:

```ts
const writers = table({
  id: int.auto,
  email: text.unique,
});
const articles = table({
  id: int.auto,
  author: writers
    .by("email")
    .column("author_email")
    .nullable.inverse("written"),
});
```

The SQL column is `author_email`. In TypeScript the field is still `authorId`,
but its type follows the email column. In this example the reference is
optional, so the field is `string | null`.

`by()` accepts the primary key or a column marked `.unique`; a unique index
declared in `.indexes()` is not enough. Nested inserts `connect` such a
reference by the referenced value (`author: { connect: "ada@example.com" }`) or
by a key object.

**Reference the same table.** Use `self` with the same modifiers as any other
reference:

```ts
import { self } from "symmetria";

const folders = table({
  id: int.auto,
  parent: self.nullable.onDelete.cascade.inverse("children"),
});
```

Each folder has a `parentId` field, a `parent` relation and a `children`
collection. A root folder has no parent.

A self-reference has no automatic reverse relation; name it with `.inverse()`
when you need one.

`.onUpdate.cascade`, `.onUpdate.restrict` and `.onUpdate.noAction` set the
foreign key's `ON UPDATE` action (the default is PostgreSQL's `NO ACTION`);
databases created by Prisma use `.onUpdate.cascade`.

**What happens when you delete a parent?** The same rules apply to junction
tables.

| Delete action                | Effect on rows that still refer to the parent                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| Restrict (Symmetria default) | PostgreSQL refuses the deletion immediately.                                                          |
| `.onDelete.cascade`          | PostgreSQL deletes the referencing rows too. In the folder example this deletes the subtree.          |
| `.onDelete.setNull`          | The reference becomes nullable. PostgreSQL clears it and keeps the rows.                              |
| `.onDelete.noAction`         | PostgreSQL checks for remaining references at the end of the statement. This is PostgreSQL's default. |

### SQL names

Keys decide SQL names: by default `createdAt` becomes `created_at` and a
reference `author` becomes `author_id`. Two tools cover databases that use other
names, such as the PascalCase tables and camelCase columns Prisma creates:

```ts
const user = table({
  id: int.auto,
  email: text.unique,
  createdAt: timestamp(3).default(sql`CURRENT_TIMESTAMP`),
}).named("User");
const post = table({
  id: int.auto,
  title: text,
  author: user.index.onUpdate.cascade, // "authorId"
  legacyCode: text.named("LEGACY_CODE").nullable,
}).named("Post");

export const appSchema = schema({ user, post }, { casing: "preserve" });
await db.post((post) => ({
  title: post.title,
  author: post.author.email,
}));
// FROM "Post" AS "post" INNER JOIN "User" AS "author" ON "post"."authorId" = "author"."id"
```

`schema(definitions, { casing: "preserve" })` keeps keys as written: `createdAt`
stays `createdAt` and `author` becomes `authorId`.

`.named("User")` on a table and `.named("LEGACY_CODE")` on a column set any SQL
name, under either casing; `users.column("ownerID")` does the same for a
foreign-key column.

Constraint and index names follow the SQL names (`User_pkey`, `User_email_key`,
`Post_authorId_fkey`, `Post_authorId_idx`), which are also Prisma's. Queries,
writes and migrations use the SQL names; shapes and results keep the keys. Two
tables or two columns that end up with the same SQL name are rejected when the
schema is built.

Derived names longer than PostgreSQL's 63-byte limit keep their first 50 bytes
and end in a 12-character hash of the full name, for constraints, indexes
(including `.indexes()` keys and automatic `.index` names) and checks alike, so
long table and column names never need shortening.

A name written out in full, such as a schema-level index name or `.named()`, is
used as it is and must fit.

A result key is a JavaScript name, not an SQL one: a key longer than 63 bytes
(22 Japanese characters, for example) is selected under an alias made of its
first bytes and a hash of the whole key, and comes back under the key itself, at
the top level, in nested objects and relations, in `$batch`, `returning()`,
`page()`, `stream()`, derived tables (`.as()`) and CTEs. Keys that fit are their
own alias.

### Collations

`.collate("C")` sets a text column's collation, which decides how values compare
and sort: `"C"` compares bytes, so `'B' < 'a'` and `LIKE 'abc%'` can use a plain
index; a language collation such as `"en-x-icu"` sorts as people expect.

```ts
const products = table({
  id: int.auto,
  sku: text.collate("C").unique, // "sku" text COLLATE "C" NOT NULL
  name: varchar(200).collate("en-x-icu"),
}).indexes((product) => ({
  // An index key can use another collation than its column.
  byName: index(sql<string>`${product.name} COLLATE "C"`),
}));
```

`text`, `varchar` and text-like custom types accept it, before or after
`.array`; other types throw. Indexes on the column use its collation, and a
reference to the column creates its foreign-key column with the same one.

Migrations create the column with it, and a changed collation becomes
`ALTER COLUMN … TYPE text COLLATE "C"`, which rebuilds the indexes on the
column. `drift` reports a column whose collation differs (`collation-mismatch`)
and an index key whose collation differs (`index-mismatch`).

### Relations without a foreign key

Legacy and analytical tables often relate through plain columns. `.relations()`
declares such a relation by its join predicate:

```ts
const posts = table({
  id: int.auto,
  title: text,
  authorName: text,
  reviewerName: text.nullable,
}).relations((post, { to }) => ({
  author: to(users).one((user) => post.authorName.is(user.name)),
  mentions: to(() => comments).many((comment) =>
    comment.postTitle.is(post.title),
  ),
  reviewer: to(users)
    .one((user) => post.reviewerName.is(user.name))
    .inverse("reviewed"),
}));
```

`post.author.name`, nested `post.mentions(...)`, aggregates such as
`post.mentions.count()`, quantifiers and `innerJoin(post.author)` work as with
foreign-key relations; the predicate becomes the `ON` clause and tenant scopes
are added to it.

A `.one()` relation is always optional (LEFT JOIN, `null` when nothing matches)
because no key guarantees a match; `.inverse("reviewed")` adds a collection on
the target table.

Nothing guarantees a single match either: two users may share a name. A `.one()`
relation therefore resolves to the first matching row ordered by the target's
primary key, among the rows the target's `$scope()` admits, in every form: paths
(`post.author.name`), nested objects, join helpers, `count()` and quantifiers.

A post is never repeated and a nested `post.author(...)` never fails with "more
than one row". The JOIN compares the key with a subquery
(`ON "author"."id" = (SELECT "author_2"."id" … ORDER BY "author_2"."id" ASC LIMIT 1)`),
which PostgreSQL runs once per source row; an index on the compared column
(`users.name`) keeps it fast.

The inverse agrees with it: `user.reviewed` lists a post only under the user the
post resolves to, in the same forms and in write filters
(`users.delete({ where: (user) => user.reviewed.some() })`), so a post is never
counted under two users.

A `.one()` relation to a table without a primary key throws when a query uses it
or its inverse, because there is no stable "first"; declare a primary key or use
`.many()`. The relation adds no column, no constraint and nothing to migrations,
drift or `pull`; it cannot be written through nested inserts.

`to()` accepts a standalone table, a function returning a table, a plain column
record or a keyed link. For example, inside a `posts: ({ users }) => …` schema
callback, pass `users` to `to()`.

Keyed links carry no column types, so their target columns are loosely typed.
The callback runs again for every JOIN with the query's own aliases, so keep it
free of side effects.

`appSchema` is an offline, reusable registry.
`createDatabase({ schema, driver })` binds it to a connection, reusing its
resolved metadata, codecs and scopes without rerunning declaration callbacks.

Pass pool options to `postgres({ url, max: 10 })`. Each returned database
retains its own executor and transaction contexts. Closing it closes that
driver's pool; handles sharing a driver also share its lifetime.

Official drivers are maintained and versioned with the `symmetria` package:
import `postgres` from `symmetria/bun` for Bun.SQL or `symmetria/pg` for
node-postgres.

`symmetria/driver` aliases the `pg` adapter. Schemas and query APIs, including
`createDatabase`, come from `symmetria`.

Use [keyed callbacks](#import-tables-with-pull) for cycles or to distinguish
reference targets with identical structural types. Branded primary keys also
distinguish otherwise identical table declarations. An imported table must be
included in the final registry; one declaration reused under several keys needs
a keyed reference to identify the intended target.

Schema declaration creates metadata and query builders. Apply
[migrations](#migrations) to create the database tables;
[`examples`](../examples/README.md) generates its migrations into
`.symmetria-examples/` and includes an idempotent seed.

`int.auto` and `bigint.auto` are `GENERATED ALWAYS AS IDENTITY`; generated
identities are omitted from writes.

`int.auto.byDefault` is `GENERATED BY DEFAULT AS IDENTITY`: the database still
numbers new rows, but an insert may also give its own id, as with `serial`
(useful while another application, such as a Prisma client, still writes
explicit ids).

For small integers, floating-point numbers, dates, times, intervals, bytes and
network addresses, see [Values and drivers](#values-and-drivers). `uuid.v4`
works on PostgreSQL 14; `uuid.v7` needs PostgreSQL 18 or later.

Use `numeric` and `varchar` on their own or specify limits, for example
`numeric(10, 2)` and `varchar(255)`. Other builders such as `jsonb()` require a
call. If you pass the function itself, a function returning a column or another
invalid value, the error names the table and column and suggests a fix.

A column and its modifiers are properties, not calls. Four spellings carried
over from other libraries throw when the schema is declared, each with the form
to write:

| Written                            | Write                                                     |
| ---------------------------------- | --------------------------------------------------------- |
| `int()`, `text().notNull()`        | `int`, `text`: a column is NOT NULL unless `.nullable`    |
| `oneOf(["draft", "published"])`    | `oneOf("draft", "published")`                             |
| `timestamptz.default("now()")`     | `timestamptz.now`, or ``.default(sql`now()`)``            |
| `table("users", { id: int.auto })` | `table({ id: int.auto })`; the key in `schema()` names it |

A string given to `.default()` is a value, not SQL, so `"now()"` is accepted
only where the column holds text. The query functions `now()` and `today()` are
refused there as well: write `timestamptz.now`, and
``.default(sql`CURRENT_DATE`)`` for a date. For a `timestamp` column without
time zone, see the note on `timestamp.now` under
[Numeric precision, dates and JSON](#numeric-precision-dates-and-json).

### Tables without row-level security

`schema(tables, { rowSecurity: false })` tells Symmetria two things about the
database: no row-level security policy hides rows from the roles your
application connects as, and every declared foreign key is enforced. A required
related row then always exists and is always visible, so a JOIN whose only job
is to confirm that can be left out or postponed:

```ts
export const appSchema = schema({ users, posts, tags }, { rowSecurity: false });

const list = db.posts(({ title, author }) => ({ title, author: author.name }));

await list.count(); // counts posts without joining users
await db.tags(({ label, posts }) => ({ label, posts: posts.count() }));
// counts the rows of the junction table without joining posts
```

| Query                                                                  | Without the option                | With `rowSecurity: false`                         |
| ---------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------- |
| `count()` or `exists()` of a query that reads fields through relations | Keeps every JOIN.                 | Leaves out the JOINs no filter or ordering reads. |
| A count or an unfiltered `some()` over a many-to-many relation         | Joins the junction to the target. | Reads the junction table alone.                   |
| A page with `offset` and a field of a required relation                | Joins first, then skips the rows. | Cuts the page first, then joins its rows.         |
| An `innerJoin(relation)` nothing else reads                            | Keeps the JOIN.                   | Leaves it out.                                    |

In a test on a table of one million tasks, counting the tasks of 50 labels took
2.7 ms instead of 124 ms, and counting a list that reads related names took 3.8
ms instead of 59 ms.

A JOIN stays whenever the statement reads the joined table: in a field it
returns, a filter, an ordering or an aggregate. A JOIN to a table with a
[`$scope()`](#scoped-databases) always stays, and so does every JOIN of a query
with a row lock or of a statement that holds a `` sql`…` `` template, which may
read a joined table by a bare column name.

Leave the option out when any of these holds:

- A policy hides rows from a role the application connects as. Without the JOIN,
  a count includes posts whose author that role cannot read.
- A declared table is really a view, or a foreign key is `NOT VALID` or missing
  in the database, so a referenced row may not exist.

**`rowSecurity: true` says the opposite**: policies do hide rows of these tables
from the roles your application connects as. It changes no result, and every
JOIN in the table above stays as without the option. What it changes is how
[relation aggregates](#relation-aggregates) are computed by a read that has no
`where`, `limit` or `offset`. Left out or `false`, such a read is taken to
return every row of its table, and the related rows of the whole table are
grouped once. A policy is a filter the query does not show: the grouped form
then also reads the related rows of every parent the policy hides. With `true`
the aggregates are computed for each row the read returns, as they are for a
read with a `where`:

```ts
export const appSchema = schema({ projects, tasks }, { rowSecurity: true });

await db.projects(({ id, tasks }) => ({ id, tasks: tasks.count() }));
// counts the tasks of each project the role can read
```

In a test with 10,000 projects and one million tasks, where a policy showed the
role 100 of the projects, counting and summing the tasks of each project took 9
ms computed per project and 44 ms grouped. Without a policy the same read took
562 ms per project and 98 ms grouped. So leave the option out when no policy
hides rows of the parent table, and declare `true` when policies hide most of
them.

The option changes queries only. It is not part of the migration snapshot and
generates no migration. Kit's `drift` reports a table of a `rowSecurity: false`
schema that has row-level security switched on; see
[Detect schema drift](#detect-schema-drift).

### Types in your own code

**Infer a TypeScript type** from a table or query. The first four helpers also
accept standalone table handles.

| Type                            | What it describes                                           |
| ------------------------------- | ----------------------------------------------------------- |
| `Infer<typeof db.users>`        | A row read from the table.                                  |
| `InferInsert<typeof db.users>`  | Values you can insert.                                      |
| `InferUpdate<typeof db.users>`  | Changes you can pass to an update.                          |
| `InferShape<typeof card>`       | One result of a reusable projection or a built query.       |
| `InferSource<typeof db.posts>`  | The first argument of a query callback: columns, relations. |
| `InferOptions<typeof db.posts>` | The options a query of the table takes.                     |

A built query has the type
`Query<Selection, RootTable, Rows, Relations, Scope>`. The selected fields and
the table come first, so an editor's hover shows what the query reads before it
shows the schema. Name such a type with `typeof query` rather than by hand.

`InferSource` and `InferOptions` name the parameter of a helper that you share
between queries:

```ts
import type { InferOptions, InferSource } from "symmetria";

const isPopular = (post: InferSource<typeof db.posts>) =>
  post.views.above(1000n);
const newest: InferOptions<typeof db.posts> = {
  orderBy: { id: "desc" },
  limit: 20,
};

await db.posts(({ title }) => ({ title }), { ...newest, where: isPopular });
```

**Tables with the same columns.** TypeScript compares types by their structure,
so two tables that declare the same columns and slots look alike to it. Claim a
slot of each and the types keep them apart:

```ts
const billing = table({ id: int.auto, street: text, orders: many });
const shipping = table({ id: int.auto, street: text, orders: many });
const orders = table({
  id: int.auto,
  billTo: one(billing.orders),
  shipTo: one(shipping.orders),
});
```

A plain reference (`one(billing)`, `one(shipping)`) to such tables is a type
error that says "Ambiguous table reference"; claim a slot, use a
[keyed callback](#import-tables-with-pull) or brand the primary keys. A nested
`create` through `billing.orders` or `shipping.orders` leaves both keys of the
order out of its input type, so pass them through `insert` on `db.orders`
instead.

**Declaration files.** A project that emits `.d.ts` files (`"declaration": true`
or project references) can export its tables, schema, `db`, a table taken off it
(`export const posts = db.posts`), a scoped database, reusable shapes, prepared
queries, queries, writes, searches and the functions that return rows. Every
type name such a file mentions is exported from `symmetria`. Some are new with
this support, and none of them needs to be written by hand:

- `DatabaseTable` is the type of `db.posts`; in your own code write
  `typeof db.posts`.
- `DateColumn` is the type of a `date` column.
- `RowTraits` appears in the declaration of an exported write for tables with
  `jsonb`, `real` or `date` columns.
- `ValueBrand` is the mark of a branded value. A declaration writes a foreign
  key to a branded key as `string & ValueBrand<"UserId">`, which is the same
  type as `Branded<string, "UserId">`.
- `JsonPathColumn` and `SqlTemplate` are the types of a `path()` and of a `sql`
  fragment among the fields of a query or a shape.

The declaration of `db`, of a table taken off it or of a query spells out the
schema it belongs to, so its size grows with the number of tables and the
relations between them. In a test with tables that each reference the previous
one, 21 tables produced a 1.8 MB file, and 80 tables stopped TypeScript with
error TS7056, "the inferred type of this node exceeds the maximum length the
compiler will serialize".

For a large schema, export functions that return rows
(`export const loadFeed = () => db.posts(card).execute()`) and keep the module
that exports the schema and `db` out of declaration output. A declaration then
holds only the row types.

## SELECT

Use the [reference schema](#schema-and-connection) for the examples in this
chapter. `users.name` is unique in this schema. Call the table to select a list,
or pass a key to `get()` or `find()` to read a single row:

```ts
await db.users(({ id, name }) => ({
  id,
  name,
}));
await db.users.get(42); // the row; rejects when there is none
await db.users.find(42, ({ name }) => ({ name })); // or null
await db.users.find({ name: "Ada" }); // by a unique key
```

`get()` reads one row by its key and rejects with `NotFoundError` when there is
none; `find()` resolves to `null` instead.

The key is the primary key's value, or an object naming the columns of the
primary key or of one unique key: `get({ name: "Ada" })` for the table above, or
`find({ tenant: "team", handle: "ada" })` for a unique index over two columns.

Both take a shape as a second argument and reject (rather than throw) for a
malformed key or an object that is not a key of the table. They read the key
when called, so reusing the key object before `await` cannot change the lookup.
An empty object is never a key, even on a table without a primary key.

`get(42)` is `byId(42).one()` and `find(42)` is `byId(42).maybeOne()`; the
longer form is a query like any other, for a lock, a write or another terminal.

`one()` throws when there is no row or more than one, `maybeOne()` when there is
more than one. The error names the source and carries `code`:
`SYMMETRIA_RECORD_NOT_FOUND` for no row, `SYMMETRIA_TOO_MANY_ROWS` for several.

`byId()` starts a query on a table's primary key and selects all its columns,
including computed fields. It accepts the key's value type, including branded
values and prepared parameters.

A key named `code` works the same way as `id`; composite keys take an object
with all key fields, for example
`memberships.byId({ tenantId: 1, userId: 42 })`. Keyless tables have no typed
`byId()`. It composes with shape callbacks and terminal query methods.

### Join the author and editor

Start with [relation paths](#follow-relations-directly). Selecting a field
through a relation tells Symmetria which table to join and which key to use:

```ts
const query = db.posts(
  ({ title, author, editor }) => ({
    title,
    authorName: author.name,
    editorName: editor.name,
  }),
  {
    where: ({ views }) => views.above(10n),
    orderBy: ({ createdAt }) => createdAt.descending,
    limit: 20,
  },
);

query.toSQL(); // { sql, parameters }; filters use $1, $2, …; fixed LIMIT is literal
const rows = await query;
// { title: string; authorName: string; editorName: string | null }[]
```

`toSQL()` returns this statement, with `["10"]` as its parameters:

```sql
SELECT "posts"."title" AS "title", "author"."name" AS "authorName", "editor"."name" AS "editorName"
FROM "posts"
INNER JOIN "users" AS "author" ON "posts"."author_id" = "author"."id"
LEFT JOIN "users" AS "editor" ON "posts"."editor_id" = "editor"."id"
WHERE "posts"."views" > $1
ORDER BY "posts"."created_at" DESC
LIMIT 20
```

**Names in the SQL.** A joined table is named after the relation that reaches
it: `"author"` and `"editor"` here, `"author_country"` for the two steps of
`author.country.name`. A name that is already taken in the statement gets a
number, such as `"editor_2"` for a second, filtered JOIN of the editor, and the
rows of a nested result are called `"row"`, read whole as `json_agg("row".*)`. A
source that cannot be given such a name safely keeps a reserved one that starts
with `__symmetria_`. The names make the SQL easier to read; they are not an API
and can change. In a `sql` template interpolate the column, `${author.name}`,
and never write an alias by hand.

Here the author is required and the editor is optional. To show the name only
for active editors, use `editor({ where: { active: true } }).name`. See
[filtered to-one fields](#filtered-to-one-fields) and the
[query conventions](guide.md#query-conventions).

An explicit JOIN returns a handle for use in the current callback. LEFT JOIN
makes joined fields nullable; INNER JOIN preserves each column's declared
nullability. Queries are immutable and thenable: `await query` runs it, as does
`.execute()`. `first()` returns one row or `null`.

`join(reference)` chooses INNER for required forward FKs, and LEFT for nullable
FKs, reverse relations and junction relations. LEFT propagates through optional
ancestors. `innerJoin(reference)` and `leftJoin(reference)` set the kind
explicitly.

Relations and direct FK columns infer the target and ON condition. Repeated
sources receive automatic aliases; `.as("reviewer")` assigns an explicit name.
Ordinary JOINs retain SQL row multiplication.

`one()` requires exactly one result; `maybeOne()` allows zero or one and
resolves to `null` when nothing matches. Both reject multiple results, fetching
at most two rows while respecting an existing LIMIT.

Explicit and multi-hop JOINs use the same handles:

```ts
db.posts(({ title, editor, author }, { innerJoin, join }) => {
  const reviewer = innerJoin(editor);
  const writer = join(author);
  const otherPost = join(writer.posts);

  return {
    title,
    reviewer: reviewer.name,
    otherTitle: otherPost.title,
  };
});
```

Use [local JOINs](#local-joins) to combine sources, including a `crossJoin` for
every pair of rows. [Query options](#query-options) control grouping,
duplicates, ordering and pagination.

| To filter by                     | Use                                                                       |
| -------------------------------- | ------------------------------------------------------------------------- |
| Equality or inequality           | `is` or `isNot`. Passing null generates a NULL check.                     |
| A difference that includes nulls | `isDistinctFrom`                                                          |
| A range                          | An ordering comparison or `between` for inclusive bounds                  |
| A list of values                 | `in` or `notIn`                                                           |
| The start, end or part of a text | `startsWith`, `endsWith` or `includes`; see [text methods](#text-methods) |
| A text pattern                   | `like` or its case-insensitive counterpart `ilike`                        |
| A boolean column                 | The column itself, or `not(column)` for false                             |
| Several conditions               | [Combine conditions](#combine-conditions) with `and`, `or` and `not`.     |

**A boolean column is a condition.** `where: ({ active }) => active` is
`active.is(true)`, alone or in a list of conditions, and `not(active)` is its
opposite; a NULL in a nullable column matches neither. The same holds in the
filter of an `update()` or `delete()` and in a `$scope()`.

**Check null separately.** SQL's `NOT IN (…, NULL)` never matches a row, so
Symmetria rejects a null list element when you build the query. For example, to
include unassigned posts as well as posts edited by two people:

```ts
db.posts({
  where: ({ editorId }, { or }) => or(editorId.in([7, 9]), editorId.is(null)),
});
```

<details>
<summary>How PostgreSQL receives long lists</summary>

For more than 1,000 literal values, Symmetria binds one array parameter. The
comparison uses `= ANY(($1)::integer[])` for an integer column. For types such
as enums, PostgreSQL infers the array type from the column instead, using
`= ANY($1)`.

A list of expressions still binds each value separately. If the statement needs
more than 65,535 parameters, Symmetria raises a `QueryError` before sending it.

</details>

On an enum, uuid, date, time, interval or inet column, `like`, `ilike` and
full-text search read the value as text, as PostgreSQL prints it
(`day.like("2024-%")`), and a comparison with a text column compares it as text.

### Shape-first queries

Tables, aliases, relations, derived tables and CTEs are callable. In a query
callback, destructure columns and relations from the first argument and SQL
tools from the second. The keys you return describe the result. The options
after the callback control filtering, ordering and pagination:

```ts
const feed = db.users(
  ({ name, posts }) => {
    const published = posts({ where: { state: "published" } });

    return {
      name,
      publications: published.count(),
      posts: published(
        ({ title, editor, tags }) => ({
          title,
          editor: editor(({ name }) => ({ name })),
          tags: tags(({ label }) => ({ label })),
        }),
        {
          orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
          limit: 3,
        },
      ),
    };
  },
  {
    where: ({ posts }) => posts.some(({ state }) => state.is.published),
    orderBy: ({ id }) => id.ascending,
    limit: 20,
  },
);

await feed;
```

Each nested limit applies per parent. To-many relations produce arrays
(including `[]`); to-one selections produce an object or `null`, with
conservatively nullable types even for required relations. Automatic paths such
as `editor.name` retain their existing JOIN behavior and scalar nullability.

#### Query options

| Option                  | Value                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `where`, `having`       | Predicate or array of predicates combined with `AND`; use `or(...)` for alternatives |
| `orderBy`               | One ordering expression or a nonempty array                                          |
| `groupBy`               | Nonempty array of SQL expressions                                                    |
| `limit`, `offset`       | Nonnegative safe integer or prepared number parameter                                |
| `distinct`              | Boolean; replaces the DISTINCT flag when supplied                                    |
| `forUpdate`, `forShare` | `true` or `{ of?, noWait?, skipLocked? }`; `false`/`undefined` omit the request      |

Use an object for simple equality filters or sort directions. Both the short and
long names work: `asc` means `ascending` and `desc` means `descending`,
including on columns such as `id.asc`.

```ts
await db.posts({ where: { state: "published", editorId: null } });
db.users(
  ({ name, posts }) => ({
    name,
    written: posts.count(),
  }),
  { orderBy: [{ written: "desc" }, { id: "asc" }] },
);
```

Every key of a `where` object is a column of the source and must equal its
value; `null` is `IS NULL` and an `undefined` value leaves the key out, so
optional request fields can be passed through.

The object form compares for equality and nothing else. An operator object from
another library (`{ title: { contains: "x" } }`, `OR: […]`) is refused with a
message that shows the callback to write, here
`where: ({ title }) => title.includes("x")`. A `jsonb` column takes an object as
the JSON value to compare with.

It is the same SQL as `[state.is("published"), editorId.is(null)]`; lists,
ranges and relation paths stay in the callback form. An `orderBy` key is a
selected field or, failing that, a column of the source. Column names are
completed and checked by the types; a selected field's name is checked when the
query is built.

A query that is given options and no fields reads the source's own columns,
computed fields included: `await db.users({ where: { active: true } })`. A CTE
or a derived table reads the fields it was built with the same way,
`await ranked({ where: ({ position }) => position.atMost(3) })`.

A bare table is not such a query (`await db.users` reads nothing and is refused
when awaited), and neither is a grouped source. Inside a shape, the tools carry
the same columns as `row`, for "everything plus":

```ts
db.posts(({ author }, { row }) => ({
  ...row,
  author: author.name,
}));
```

Every option accepts the listed value or a synchronous
`(source, tools) => value` callback. Callbacks receive the projection's full
source and SQL tools, including columns that are not selected.

`undefined` values are ignored. Empty predicate arrays add no restriction;
unknown option names are rejected. The exported
`QueryOptions<Source, Tools, Selected>` type can describe shared options.

#### Sort and group by selected fields

The tools of `orderBy`, `groupBy` and `having` callbacks carry `selected`: the
fields the projection returned, under their names, so a computed field is
written once and then ordered, grouped or filtered by name. The same fields are
also the callbacks' third argument, `(user, tools, selected) => …`.

```ts
db.users(
  ({ name, posts }) => ({
    name,
    views: posts.sum.views,
  }),
  { orderBy: (_, { selected }) => selected.views.descending.nullsLast },
);

db.posts(
  ({ createdAt }, { sql, count }) => ({
    month: sql<string>`to_char(${createdAt}, 'YYYY-MM')`,
    posts: count(),
  }),
  {
    groupBy: (_, { selected }) => [selected.month],
    orderBy: { month: "asc" },
  },
);
```

A selected field is the same expression as in the projection, not a reference to
its alias: the SQL repeats the expression as the same text with the same
parameters, which PostgreSQL requires in a grouped or `distinct` query and which
lets it compute an expression that is selected and ordered by once.

Only fields that are one value are offered: a nested object, a nested collection
or a relation selected with a shape is a type error, and an error when the query
is built for untyped code.

`where` receives no selected fields, because a WHERE runs before aggregates and
window functions exist; filter on source columns there and on aggregates in
`having`.

The fields also reach a relation's own options (`posts(shape, { orderBy })`),
reusable shapes, prepared queries, and options added later to a selected query
(`feed({ orderBy: (_, { selected }) => … })`), where they are the selection the
query already has.

`page()` accepts a selected field in `orderBy` under its usual rule: an
expression over the root table's columns, next to the primary key; an aggregate
over a relation is not one.

#### Compose filters and limits

A projection holds fields only; a `$`-prefixed key in it is rejected.

Each JOIN call in a projection creates a separate JOIN. Option callbacks run
after the projection, so they can reuse its JOINs:

- **Follow a path.** `author.name` uses the JOIN created by
  `innerJoin(authorId)`.
- **Refer to a source.** Calling `innerJoin(source)` without an ON callback
  finds the source if the projection joined it once.
- **Refer to a relation.** Use the same relation and JOIN kind as the
  projection, whether you used `join`, `innerJoin` or `leftJoin`.

If you joined the same source or relation twice, specify the alias, for example
`innerJoin(posts.as("first"))`. An ambiguous call fails.

A `crossJoin` of a relation is a JOIN of its own: a path through the relation
still reads the row's own related row. Filters, ordering and grouping append
across calls; LIMIT/OFFSET and DISTINCT replace previous values when supplied.

An options-only branch preserves the previous projection:

```ts
const page = feed({ limit: 10 });
```

An empty shape with no options is rejected unless its callback added JOINs; with
them it reads the source's own columns. Nested ordinary objects only change the
result structure; they do not imply SQL grouping.

An options-only call also starts a reusable filtered source:
`db.posts({ where: ({ state }) => state.is.published })` reads every column of
the published posts when awaited, and calling it with a shape selects fields
from them.

Relations accept the same form; applying a limit or offset removes their `some`
/ `none` / `every` methods, as with inline pagination.

Fixed numeric LIMIT/OFFSET counts compile as validated integer literals.
Explicit prepared count parameters remain placeholders and are validated when
bound. This lets PostgreSQL cost fixed pagination with the actual counts,
including generic plans.

For row-lock controls, PostgreSQL emits the requested lock. Choose one lock mode
and one of `noWait` / `skipLocked`. `of` names must identify sources in the
query, including aliases introduced by local JOINs.

PostgreSQL cannot lock the rows of the optional side of a LEFT JOIN, which a
path such as `post.editor.name` adds by itself. Without `of`, a query that has a
LEFT JOIN therefore locks what can be locked, its root table and the tables
joined with INNER JOIN (`FOR UPDATE OF "posts"`); a query without one locks
every table.

#### Local JOINs

The second callback argument supplies `join`, `innerJoin`, `leftJoin` and
`crossJoin`. **`join(reference)` is the smart JOIN**: INNER for required forward
foreign keys, LEFT for optional/reverse/junction relations, propagating LEFT
through optional ancestors. Both SQL and handle types reflect that choice.

A relation or direct FK column supplies its ON condition from the schema.
Explicit `innerJoin` and `leftJoin` also accept a table, alias, CTE or derived
table with an ON callback receiving the joined source's columns.

A query with its own fields or options is refused as a join source
(`db.users({ where })`, `db.users.byId(1)`), since its filter, limit and fields
would be lost in a JOIN of its table; select its fields and name it with
`.as("active_users")` to join it as a derived table.

`crossJoin(source)` also accepts a relationship or FK column to infer the
target, but always produces a Cartesian product without ON.

Use a table and an ON callback for a match that the schema does not declare. For
example, check whether an author has already used the same title. Match each
published post to earlier posts by the same author, using the lower ID to
identify an earlier post:

```ts
db.posts(
  ({ id, title, authorId, author }, { leftJoin }) => {
    const previous = leftJoin(db.posts, (other) => [
      other.authorId.is(authorId),
      other.title.is(title),
      other.id.below(id),
    ]);

    return {
      title,
      author: author.name,
      previousId: previous.id,
    };
  },
  { where: { state: "published" } },
);
```

The first use of a title has `previousId: null`. If two earlier posts match, the
query returns two rows for the new post. LEFT JOIN handles make every joined
column nullable; INNER JOIN preserves column nullability. Handles can be
captured by later JOIN callbacks. Repeated sources and self-JOINs get
deterministic automatic aliases:

```ts
db.users(({ name, manager }) => ({
  name,
  manager: manager.name,
  director: manager.manager.name,
}));
```

Here the schema declares a `manager` self-reference. A nullable manager makes
both joined names nullable. Explicit `.as(...)` names must be unique within a
query. Ordinary scalar columns, arithmetic expressions and projected CTE fields
do not carry FK provenance and cannot infer a JOIN target.

`innerJoin(posts)` multiplies rows as an ordinary SQL JOIN; `posts: posts(...)`
builds a nested array. Filtered relation builders remain callable for nested
results; JOIN helpers accept unfiltered references.

Local helpers are valid during their own synchronous projection and option
callbacks. Their handles belong to that query; duplicate explicit aliases and
foreign bindings are rejected.

#### Reusable projections

```ts
const userCard = db.users.shape(({ name, posts }) => ({
  name,
  posts: posts.count(),
}));

db.posts(({ title, author, editor }) => ({
  title,
  author: author(userCard),
  editor: editor(userCard),
}));
db.users.as("member")(userCard);
```

Definition stores the callback without evaluating it. Each use evaluates against
the current row and its local JOIN tools, preserving nested relations, codecs
and nullable to-one results. A projection belongs to its defining table and
contains one or more ordinary fields; pass options when applying the projection.

Projections do not capture a connection. A row-local projection (columns and
scalar SQL tools only) also serves as a `returning()` selector for writes on the
same table; see [INSERT, UPDATE, DELETE](#insert-update-delete).

For example, define a projection on the offline registry, then use it on a
connected database, an alias or the corresponding relation:

```ts
const postCard = appSchema.posts.shape(({ title, state }) => ({
  title,
  status: state.match({ draft: "Draft", published: "Published" }),
}));

db.users(({ name, posts }) => ({
  name,
  recent: posts(postCard, {
    where: ({ state }) => state.is.published,
    orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
    limit: 3,
  }),
}));
db.posts(postCard, { where: ({ views }) => views.above(0n) });
```

Keep reusable callbacks synchronous and derive expressions from their row and
local tools. The application supplies the current executor, transaction and
scopes.

#### Enum mappings

For a column declared with `oneOf("draft", "published")`:

```ts
db.posts(({ state, views }) => ({
  status: state.match({ draft: "Draft", published: "Published" }),
  visibleViews: state.match({ draft: 0n, published: views }),
}));
```

`match` emits SQL CASE. Every enum member is required and extra keys are
rejected.

Branches accept scalar literals or compatible SQL expressions; expression
branches must share a SQL storage type, and literal branches take it: next to
`views` (a `bigint`) the literal `0` reads as `0n`, and the result is typed
`bigint`.

Literals alone must share one type (`"Draft"` and `1` are a type error). Bigint,
Date and expression codecs survive aliases, CTEs and nested JSON. NULL inputs
produce NULL; nullable branch values also remain nullable. Literal values remain
bound parameters. Only finite enum columns expose `.match()`; ordinary `text`
columns do not.

#### SQL expression helpers

Take these helpers from the second callback argument for a query, or import them
from `symmetria` to write a shared function. They are the same functions with
the same TypeScript types:

| Category                | Helpers                                                     |
| ----------------------- | ----------------------------------------------------------- |
| Predicates              | `and`, `or`, `not`, `when`, `exists`, `notExists`           |
| Aggregates and fallback | `count`, `sum`, `average`, `minimum`, `maximum`, `coalesce` |
| Dates                   | `dateTrunc`, `now`, `today`                                 |
| Windows                 | `rowNumber`, `rank`, `denseRank`, `lag`, `lead`, `over`     |
| SQL template            | `sql`                                                       |

`join`, `innerJoin`, `leftJoin`, `crossJoin` and `whereNotNull` belong to a
specific query and are available only through the callback. The first argument
holds the row. For example, count publications by author:

```ts
db.posts(
  ({ author, views }, { count, sum }) => ({
    author: author.name,
    publications: count(),
    views: sum(views),
  }),
  {
    where: ({ state }) => state.is.published,
    groupBy: (_, { selected }) => [selected.author],
    having: (_, { selected }) => selected.publications.above(2),
    orderBy: { publications: "desc" },
  },
);
```

Variables of the projection callback are out of scope in the option callbacks;
`selected` carries the returned fields instead (see
[query options](#shape-first-queries)).

`whereNotNull(column)` adds `IS NOT NULL` to the current query and returns a
non-null typed expression; on a JSON value it also leaves out JSON `null`, which
reads as `null` too. Select or reuse that returned expression:

```ts
db.posts(({ editorId }, { whereNotNull }) => ({
  editorId: whereNotNull(editorId), // number, not number | null
}));
```

This narrows the returned expression; existing handles retain their types. Like
the JOIN helpers, `whereNotNull` is construction-local. Pure expression helpers
can be reused in ordinary functions and nested callbacks.

#### Nested SELECTs and CTEs

An arbitrary selected query in a result field also produces an array in the same
SQL statement. Here `({ id: userId, name })` gives the user's ID a local name so
the inner filter can match it against `authorId`:

```ts
const ranked = db
  .posts(({ authorId, title, views, id }, { rowNumber }) => ({
    authorId,
    title,
    position: rowNumber().over({
      partitionBy: [authorId],
      orderBy: [views.descending, id.ascending],
    }),
  }))
  .cte("ranked_posts");

db.users(({ id: userId, name }) => ({
  name,
  best: ranked(
    ({ title, position }) => ({
      title,
      position,
    }),
    {
      where: ({ authorId, position }) => [
        authorId.is(userId),
        position.atMost(3),
      ],
      orderBy: ({ position }) => position.ascending,
    },
  ),
}));
```

`rowNumber()` returns `number`. Bigints, timestamps and JSON values retain their
codecs through nested results and CTEs. Nested sources can reuse an outer
source's name: separate identities and automatic SQL aliases preserve
correlation.

Callbacks build the query immediately and must return synchronously. Execution
is deferred until `await`, `.execute()` or a terminal operation such as
`.one()`. `.toSQL()` only compiles. Shapes use the existing compiler, prepared
parameters, transactions, `$scope()` predicates and profiler, without a build
plugin.

Compose queries by calling them again. Options-only calls preserve the selected
fields; supplying ordinary fields replaces the projection. Filters, ordering and
grouping append, while LIMIT/OFFSET replace their previous values when supplied.

JOINs made by an earlier call stay, as its filters do: an `innerJoin` still
restricts and multiplies the rows after its fields are replaced. A row lock
asked for by an earlier call stays too; `forUpdate: false` adds none and takes
none away:

```ts
const published = db.posts({ where: ({ state }) => state.is.published });
const titles = published(({ title }) => ({ title }));
const recent = titles({ orderBy: ({ id }) => id.descending, limit: 10 });
```

Each branch is immutable. Destructure fields from the same table in each
callback, even if the previous callback didn't return them.

After selecting fields you can still:

- Name or reuse the query with `as`, `cte` or `recursive`.
- [Prepare](#prepared-queries) or [inspect](#query-inspector) it.
- Read a single row with `first`, `one` or `maybeOne`.
- Count results, check for a match or [read pages](#cursor-pages) with `page`
  and `pages`.

`count()` and `exists()` also work before a selection: `db.posts.count()`,
`db.posts({ where }).exists()` and `db.users.byId(7).exists()`. Both methods use
result rows: a report selecting `count(*)` has one row even for empty input, and
selecting `unnest(tags)` counts the emitted tags.

A limited, grouped or distinct source likewise counts its result rows, and one
with `forUpdate`/`forShare` locks every row it selects (see
[transactions](#transactions)).

An object selection containing exactly one scalar expression supports
`.scalar()` and column `.in(query)` / `.notIn(query)`. For example,
`db.posts(({ id }) => ({ id }), { limit: 1 }).scalar()` is a typed nullable
scalar subquery.

`.in(query)` accepts a subquery over a nullable column of the same type; its
NULLs never match, and, as in SQL, `.notIn(query)` matches no row when the
subquery returns a NULL. Pagination and recursive CTEs keep their existing SQL
restrictions. Write/transaction APIs remain methods on the callable table and
database; SELECT controls describe the read plan.

See [`examples/shapes.ts`](../examples/shapes.ts) for reusable projections, enum
mappings, relation aggregates, explicit JOINs and multi-CTE analytics.

Read callbacks receive the root row first and SQL/JOIN tools second. Write
callbacks receive the row directly; upserts receive `(row, excluded)`. Schema
declaration callbacks such as `posts: ({ users }) => ...` receive table
references rather than query rows.

### Shape the result directly

In the [reference schema](#schema-and-connection), each post has one author.
Return the author's ID and name together under `author` by nesting them in the
object you select:

```ts
db.posts(({ title, author }) => ({
  title,
  author: {
    id: author.id,
    name: author.name,
  },
}));
// { title: string; author: { id: number; name: string } }[]
```

Object keys replace `.as(...)`; nested objects compile to PostgreSQL JSON
builders with codec-aware decoding, including lossless bigint. Terminal
projections can use JSON; intermediate expressions and
equality/grouping-sensitive queries retain JSONB.

LEFT-joined objects retain their shape with nullable fields. Object projections
also work in RETURNING, prepared queries and derived tables.

### Follow relations directly

```ts
db.posts(({ title, authorId, author, editor }) => ({
  title,
  authorId,
  author: author.name,
  editor: editor.name, // string | null
}));
```

`authorId` reads the key stored on the post. Destructuring `author` adds no JOIN
by itself. Reading `author.name` adds a JOIN to `users`.

For a longer path, declare a `country` relation on `users` and select
`author.country.name`. Each step adds a JOIN automatically. Required forward FKs
use INNER; nullable FKs and reverse one-to-one relations use LEFT, including
optional ancestors. A page with `offset` is cut before the LEFT JOINs of its
optional paths, so they run for the rows of the page only.

The same path is reused across SELECT, WHERE, ORDER BY, GROUP BY and HAVING, and
can reuse an existing explicit relation JOIN. Each query branch remains
immutable. `.toSQL()` exposes every generated JOIN. Explicit JOIN `ON` callbacks
reference columns of their declared table aliases.

To-many relations expose collection operations instead of scalar fields:

```ts
db.users(({ name, posts }) => ({
  name,
  posts: posts(
    ({ title, editor }) => ({
      title,
      editor: editor(({ name }) => ({ name })),
    }),
    {
      where: ({ views }) => views.above(0n),
      orderBy: ({ createdAt }) => createdAt.descending,
      limit: 3,
    },
  ),
}));
// { name: string; posts: { title: string; editor: { name: string } | null }[] }[]
```

Collections compile to correlated JSON aggregation in **one statement**, with
LIMIT/OFFSET applied per parent. They can contain further relation collections,
including many-to-many and self relations.

Empty collections are `[]`; a to-one shape returns an object or `null`. Use
`orderBy` for deterministic array ordering. Bigint, numeric, dates and custom
codecs decode recursively. Parameters in filters and LIMIT/OFFSET work with
`prepare()`.

**Return a relation by its name** to get every column of the related rows.
`author` alone is `author((row) => row)`:

```ts
db.posts(({ title, author, tags }) => ({ title, author, tags }));
// { title: string;
//   author: { id: number; name: string; active: boolean } | null;
//   tags: { id: number; label: string }[] }[]
```

A to-one relation comes back as an object or `null`, a to-many relation as an
array, both in the same statement. Computed fields of the related table are
included; its own relations are not.

Method names (`count`, `exists`, `as`, etc.) belong to the relation API. If a
related table has a column with such a name, access it inside its shape
callback, where row fields retain their normal names.

A projection field must be SQL, so these slips are refused when the query is
built, and the message says what to write instead:

| You wrote                                  | Write                                                                |
| ------------------------------------------ | -------------------------------------------------------------------- |
| `written: posts.count`                     | `posts.count()`: the message reads "posts.count is a function"       |
| `titles: posts.title`                      | `posts(({ title }) => ({ title }))`, or `posts` alone for whole rows |
| `` greeting: `Hi ${name}` ``, `name + "!"` | `name.concat("!")` for text, `views.plus(1)` for numbers             |

### Filtered to-one fields

In the [reference schema](#schema-and-connection), `users.active` is a boolean
and `posts.editor` points to at most one user. Put `where` **on the relation**
to decide whether to show that user's name. Keep the post's own filter outside:

```ts
const feed = db.posts(
  ({ title, author, editor }) => ({
    title,
    author: author.name,
    editor: editor({ where: { active: true } }).name,
  }),
  { where: { state: "published" } },
);
```

The result has `title: string`, `author: string` and `editor: string | null`.
The editor is `null` if unassigned, inactive or hidden by a scope. Every
published post with a visible author still appears. The filter is part of the
JOIN:

```sql
LEFT JOIN "users" AS "editor" ON ("posts"."editor_id" = "editor"."id" AND "editor"."active" = $1)
WHERE "posts"."state" = $2
```

`$1` is `true` and `$2` is `"published"`. An outer
`where: ({ editor }) => editor.active.is(true)` would discard posts without an
active editor. [Compare the results](guide.md#filter-the-name-or-the-post).

A callback can compare the editor with the post itself. Reuse the filtered
relation to read multiple fields through the same join:

```ts
const reviews = db.posts(({ authorId, editor }) => {
  const reviewer = editor({
    where: ({ active, id }) => [active.is(true), id.isNot(authorId)],
  });

  return {
    assigned: editor.name,
    reviewer: reviewer.name,
    reviewerId: reviewer.id,
  };
});
```

If the author edited their own post, `assigned` still shows their name while
`reviewer` and `reviewerId` are `null`. The original path and each separately
filtered relation are independent.

- A filter makes the path nullable even for `one()`. Further paths stay
  nullable: with a `manager` relation, `reviewer.manager.name` can be `null`.
- Dot access works after `where` alone. For sorting, grouping, paging or a
  collection, use a nested shape or an aggregate. Explicit `join()` helpers take
  the original unfiltered reference.
- To return an object instead of a scalar, use
  `editor(({ name }) => ({ name }), { where: { active: true } })`. Its type is
  `{ name: string } | null`.

### Filter related rows

```ts
db.users(({ name }) => ({ name }), {
  where: ({ posts }) => posts.some(({ views }) => views.above(0n)),
});

db.users(({ name }) => ({ name }), {
  where: ({ posts }) => posts.none(({ title }) => title.is("Untitled")),
});

db.users(({ name }) => ({ name }), {
  where: ({ posts }) => posts.every(({ editorId }) => editorId.isNot(null)),
});
```

| Filter  | Which users qualify?                                            | User with no posts |
| ------- | --------------------------------------------------------------- | ------------------ |
| `some`  | At least one post matches.                                      | Excluded           |
| `none`  | No post matches.                                                | Included           |
| `every` | All posts match. A SQL NULL condition counts as a failed match. | Included           |

Omit the condition from `some()` or `none()` to test whether any related rows
exist. All three accept a list of conditions joined with AND. You can nest
another relation filter or follow a path to one related row.

PostgreSQL checks `some` with EXISTS. It checks `none` and `every` with NOT
EXISTS, looking for a match or a counterexample respectively.

These checks run before pagination. To test just the selected page, call
`.exists()` on the paginated collection. Projections and aggregates on that
collection also respect the page boundaries.

### Conditional filters and narrowing

Suppose a search form has two optional fields: a title and a minimum view count.
An empty title should leave the search open, but **zero is a valid minimum**.

```ts
const searchPosts = (term?: string, minViews?: number) =>
  db.posts(
    ({ title, views }) => ({
      title,
      views,
    }),
    {
      where: ({ title, views }, { when }) => [
        term && title.ilike(`%${term}%`),
        when(minViews, (n) => views.atLeast(n)),
      ],
    },
  );
```

<!-- explore:filters -->

| Call                     | Filter PostgreSQL receives                                      |
| ------------------------ | --------------------------------------------------------------- |
| `searchPosts("SQL", 10)` | Title contains “SQL”, ignoring case, and views are at least 10. |
| `searchPosts("", 0)`     | Only the view count matters. It must be at least zero.          |
| `searchPosts()`          | No filter. All posts qualify.                                   |

**Use a guard** like `term && …` when an empty value should skip the filter.
Condition lists ignore false, empty strings, zero (including bigint zero),
`null` and `undefined`.

**Use `when`** when the value itself matters. Only `null` and `undefined` skip
the callback. An explicit check such as `minViews !== undefined` also keeps
zero.

#### Combine conditions

A list in `where` requires every remaining condition to match. Use `or` for
alternatives. Here a post qualifies if it is published and has either an editor
or at least 100 views:

```ts
const featured = db.posts({
  where: ({ state, editorId, views }, { and, or }) =>
    and(state.is.published, or(editorId.isNot(null), views.atLeast(100))),
});
```

You can also chain `.and()` and `.or()` on a condition. Successive calls of the
same kind form one group. Group helpers, JOIN conditions, `having` and write
filters skip the same empty entries as a read.

An empty AND group matches every row. An empty OR group matches none.

**JavaScript's `&&`, `||` and `!` do not combine conditions.** A condition is an
object, so `a && b` is `b`, `a || b` is `a` and `!a` is `false`. Three mistakes
are errors where the query is built, and each message shows what to write:
`where: (p) => p.id.is(1) && p.title.is("x")` (return a list or `and(a, b)`),
`where: (p) => !p.id.is(1)` (write `not(a)` or `p.id.isNot(1)`), and a callback
in braces that builds a condition and has no `return`. The check covers `where`,
`having`, `some()`, `none()` and `every()`, JOIN conditions, write filters,
`$scope()` and condition relations.

What is caught is a condition that the callback built and that is not part of
what it returned, when its own text names that very condition: an `&&` after, or
a `!` before, a call of the lost condition's own column and method
(`p.authorId.is(7) && …`, `!authorId.is(7)`; the methods are `is`, `isNot`,
`above`, `below`, `atLeast`, `atMost`, `between`, `in`, `notIn`, `like`, `ilike`
and `isDistinctFrom`), or braces without `return`. What is not caught is sent as
written: a method of the same name on an object of your own
(`user.is("admin") && …`), a condition kept in a variable
(`const a = …; return a && b` sends only `b`), a column renamed in a
destructuring or by a minifier (`({ id: i }) => i.is(1) && …`), a method that
plain values have too (`!title.startsWith("a")` filters nothing), a condition on
a selected field, an expression, a relation or a subquery, and a callback that
builds two conditions and returns one of them (a ternary, an early return, a
filter picked from a map). A bound function has no text to read and is never
refused.

`a || b` cannot be caught: JavaScript never builds `b`, so only `a` is sent,
without an error. Write `or(a, b)`. A guard such as
`term && title.includes(term)` stays valid, because an empty `term` builds no
condition at all.

> **Before updating or deleting:** if every condition drops out, Symmetria
> refuses the write. Returning `false` directly from a write callback is also an
> error. See [whole-table writes](#whole-table-writes).

#### Return only rows with an editor

`whereNotNull` does two things: PostgreSQL excludes posts without an editor, and
TypeScript knows every returned editor ID is a number.

```ts
const edited = db.posts(({ editorId }, { whereNotNull }) => ({
  editorId: whereNotNull(editorId),
}));
```

#### Use a PostgreSQL operator

For a case-insensitive regular expression, use PostgreSQL's `~*` operator.
Declare the result as boolean so Symmetria can use it as a condition:

```ts
const pattern = "^SQL";
const matching = db.posts({
  where: ({ title }, { sql }) => sql<boolean>`${title} ~* ${pattern}`,
});
```

The pattern is a bound parameter. The expression works anywhere a condition
does, including joins, scopes and writes. You can combine or negate it like any
other condition.

An untyped template isn't a condition. The boolean form compiles to
`(…) = (TRUE)`, which PostgreSQL simplifies while planning.

### Several reads in one statement

Use `$batch()` for independent reads that should see the same data. For example,
fetch one author, their ten most recent posts by ID and a count of all their
drafts. Destructure an array when order matters, or name the results in an
object:

```ts
const id = 1;
const [user, recent, drafts] = await db.$batch((db) => [
  db.users.get(id),
  db.posts({ where: { authorId: id }, orderBy: { id: "desc" }, limit: 10 }),
  db.posts({ where: { authorId: id, state: "draft" } }).count(),
]);

const page = await db.$batch((db) => ({
  items: db.posts({ orderBy: { id: "desc" }, limit: 20 }),
  total: db.posts.count(),
}));
```

`$batch()` sends the reads its callback starts as one SQL statement: each read
is a JSON subquery of a single `SELECT`, the way a nested query in a projection
is rendered. That is one round trip on either driver and one snapshot of the
data, so a list and its total cannot disagree.

It also works inside `$transaction`, where separate reads would otherwise run
one after another, and under `$scope()`.

Each read keeps its result type. You can mix lists, single-row lookups, counts,
existence checks, aggregates and cursor pages in the same batch.

The callback is synchronous and returns the reads at once, as an array or an
object; other values pass through. Like the reads, the batch starts when it is
awaited, and the callback runs then; the reads the callback makes join it when
they are made, also when the callback wraps them in `Promise.all()` or an async
helper.

A read that cannot run by itself (a malformed key, no row for `get()`) fails
alone. A statement PostgreSQL rejects fails every read in it.

A callback that throws, or that does not return its reads at once, rejects the
batch with that error and nothing is sent. The reads it had made fail with the
same error: one nobody holds is not reported as an unhandled rejection, and one
that other code kept fails when that code awaits it, as a read of a failed
statement does.

A promise the callback itself made from a read (`Promise.all()`, `.then()`, an
async helper) and did not return fails like any promise nobody handles, so
return such promises or handle their failure.

**Batches are read-only.** TypeScript leaves table writes, table search and
transactions off the batch handle. At execution time, Symmetria also rejects
writes through a lookup, streams and row locks. Counting, checking for a match
or aggregating a locked source still requests locks.

**Shared queries.** Reads that each define a CTE of the same name, as a helper
called once per read does, stay in the one statement: an identical CTE is
defined once and shared, a different one gets its own name in the statement
(`ranked_2`), while each read still names it as it did.

Beyond 1,000 reads or 65,535 bound values the batch becomes several statements,
sent in order. Each of them then reads its own snapshot outside a transaction,
and in one at read committed, so a list and its total can disagree; when they
must agree, run such a batch in
`$transaction(…, { isolationLevel: IsolationLevel.RepeatableRead })`.

Outside a transaction the gain over `Promise.all` is the single connection and
the single snapshot rather than time: both drivers already run independent
queries in parallel.

### Cursor pages

Sort by creation time and then by the primary key. Two posts can have the same
timestamp, but the ID breaks the tie. Request another page only if PostgreSQL
returned enough rows for Symmetria to supply a `nextCursor`.

```ts
const pageQuery = db.posts(
  (post) => ({
    title: post.title,
  }),
  { orderBy: (post) => [post.createdAt.descending, post.id.descending] },
);

const firstPage = await pageQuery.page({ size: 20 });
if (firstPage.nextCursor !== null) {
  const nextPage = await pageQuery.page({
    size: 20,
    after: firstPage.nextCursor,
  });
  console.log(nextPage.items);
}
// firstPage.items contains up to 20 objects with just a title.
```

`pages()` iterates until the cursor runs out:

```ts
for await (const page of pageQuery.pages({ size: 500 })) {
  await archive(page.items);
}
```

Instead of skipping rows with `OFFSET`, PostgreSQL compares the ordering keys
with the last row of the previous page. Symmetria requests one extra row to tell
whether another page exists. `page()` and `pages()` capture the size and cursor
when called. Each iterator starts at that cursor. Overlapping `next()` calls on
the same iterator run in order, each using the preceding page's cursor.

**Declare an index for the order.** With it a deep page costs the same as the
first one. The index holds the `orderBy` columns in their order, after any
columns the filter fixes with `=`. Its directions and NULLS positions are all
those of the `orderBy`, or all the opposite:

```ts
const posts = table({
  id: int.auto,
  author: one(users.posts),
  title: text,
  createdAt: timestamptz.now,
}).indexes(({ authorId, createdAt, id }) => ({
  feed: index(authorId, createdAt.descending, id),
}));

const list = db.posts(({ id, title }) => ({ id, title }), {
  where: { authorId: 1 },
  orderBy: ({ createdAt, id }) => [createdAt.descending, id.ascending],
});
```

When every key sorts in the same direction and none can be NULL, the rows after
a cursor are one range, `("posts"."created_at", "posts"."id") < ($2, $3)`, which
PostgreSQL reads from the index directly. Mixed directions or a nullable key
split them into several ranges: older posts, and posts of the same moment with a
higher ID. Symmetria then reads each range as one branch of a `UNION ALL`, with
the query's filters, order and limit, and sorts the few rows the branches
return. Each branch is a short index scan.

Pages are read in branches only when the schema declares an index for the order:
the primary key, a `.unique` column, or a b-tree index over plain columns from
`.indexes()` or the schema's `indexes` option. A partial index, an expression
key and a named operator class do not count, and neither does an index that
exists in the database but not in the schema. The branches return the columns
the page reads and no others, so a page whose query holds hand-written SQL is
read with one `SELECT`: a `` sql`…` `` template anywhere in it (a field, a
filter, a nested list, a `$scope()` filter, a computed field) may read a column
the branches would not return.

Every other page stays one `SELECT`. Where the first ordering key cannot be
NULL, its condition also bounds that key, so PostgreSQL can start an index scan
at the cursor. That includes a page with `forUpdate` or `forShare`, a query with
hand-written SQL or a window function, an order by vector distance and a filter
that reads a CTE.

The `orderBy` may name a column that the filter fixes with `=` or `is(null)`: a
list of the tasks with `where: { status: "done" }` sorted by
`[status.descending, id.ascending]`. Every row of such a list has the same
status, so the rows after a cursor are found by the other keys alone, here
`"tasks"."id" > $2`, which the primary key serves. A filter fixes a column when
it is one of the conditions that must all hold and compares the column itself
with one value: not `in([...])`, a range, or a condition inside `or()` or
`not()`.

A cursor says where a page starts, not how it is read, so cursors issued by
4.2.2 remain valid. A `$scope()` callback of the table, or of a table in a
nested list, can run one more time for a page after the first.

ORDER BY must use root columns, computed fields or raw SQL over root columns,
and include a full PK or a non-null unique column. Both directions and NULLS
FIRST/LAST work; ordering keys can be omitted from the projection. Cursor values
preserve PostgreSQL timestamp microseconds, array bounds and storage precision.
Dates and timestamps use ISO form, and floating-point keys keep enough digits to
recover the original value even if the session prints fewer. Negative intervals
keep the sign of their time component across changes to `IntervalStyle`.

Long text sort keys produce proportionally long cursors. Cursors are checked
against the query, its parameters (including distinct `NaN`, `Infinity` and
`-Infinity` filters), ordering and the value formats of the ordering columns;
expressions are treated as nullable.

Use `sql.of(column)` to declare the storage type of raw expressions. Pages cover
root-table queries without joins, grouping, DISTINCT, LIMIT or OFFSET.

Every page carries `nextCursor` and `previousCursor`: pass `after` to move
forward or `before` to move back (never both); items always arrive in the
declared order. A `null` cursor marks the last or first page. A backward page
that finds no rows cannot name a next cursor, so keep the cursor you came from.

A cursor is not encrypted or signed: it carries the text of the row's ordering
values (also of ordering columns the projection leaves out) and a hash of the
query, so do not order a client-visible page by a column the client must not
see.

A damaged or made-up cursor is refused with
`invalid page cursor or cursor from another query` before any SQL is sent, also
when a value has the right form but no type of its column's family could hold
it: an integer beyond `bigint`, February 31.

A value that only its own column cannot hold (`40000` for a `smallint`), or an
enum label the schema does not declare, is PostgreSQL's error: the database may
be a migration ahead of a running process, with the column already widened or
the label already added.

With `forUpdate` or `forShare` a page is read from the table itself and locks
its rows and the one extra row it fetches. PostgreSQL refuses a row lock beside
a window function or a set-returning function in the projection.

Without a row lock, a page over a projection that holds raw SQL is read through
a derived table, so that raw SQL which returns several rows or ranks them sees
every filtered row.

PostgreSQL folds that table away for ordinary expressions, which cost nothing
extra. Raw SQL it cannot inline (a volatile function such as `random()`, a
set-returning function such as `unnest()`) makes every page read all the
filtered rows.

### Streaming rows

Use `stream()` when one process needs to read the entire result, for example to
export posts. Use [cursor pages](#cursor-pages) when a client needs to resume in
a later request. If a projection such as `unnest(tags)` produces several rows
with the same ordering key, `page()` cannot resume between them and reports an
error. A stream can read them all.

```ts
const exportPosts = db.posts(({ id, title }) => ({ id, title }));
for await (const row of exportPosts.stream({ size: 1000 })) {
  console.log(JSON.stringify(row));
}
```

`stream()` runs any SELECT through a PostgreSQL server-side cursor: it reserves
a connection, declares a `NO SCROLL` cursor, fetches `size` rows at a time
(default 1000) and closes the cursor when iteration ends, including on an early
`break` or an error.

Memory stays flat regardless of the result size. Inside `$transaction` the
stream uses the transaction's connection and sees its uncommitted writes; the
transaction stays usable between rows, and a stream still open when the callback
returns rolls the transaction back.

Such a stream then stops: reading on fails with "the transaction of this stream
ended while the stream was open and was rolled back", also for rows it had
fetched before, and a `break` there just ends the loop.

Inside one of the transaction's savepoints, reading on a stream of the
transaction itself is refused like any query through the parent ("await the
nested transaction before using its parent context"); breaking out of it there
ends the loop, and its cursor is closed when the savepoint ends.

`$close()` and `driver.close()` do not wait for a stream: they refuse new work
at once (also a stream started after the call), end the open streams'
transactions, and a loop that reads on fails with "the database was closed while
this stream was open".

Unlike `pages()`, no ordering key is required, but the reserved connection is
held until the loop finishes, so do not keep a stream open while waiting on
unrelated work.

#### Queries inside a stream

Outside a transaction the loop holds one of the pool's connections. A query the
loop body sends through the database asks the pool for another, and when the
loop and the transactions or loops around it hold all of them (with `max: 1`,
the loop alone), it is refused at once ("…from inside a stream() loop that holds
the only one, and would wait forever").

That holds whether the loop awaits the query or only starts it, to await after
the loop: when the query is called, the library cannot tell the two apart, and
one the loop waits for would never get a connection.

Start such queries after the loop, raise `max`, or stream inside a
`$transaction` and query through the transaction, whose statements run on the
stream's connection between fetches.

Only a `for await` loop's body is known to read the stream. Rows can also be
read where the library cannot see it: through `ReadableStream.from()`, Node's
`Readable.from()`, an async generator that maps them, or `next()` by hand.

So the code where the stream's iterator is made (where `for await`,
`ReadableStream.from()` or `[Symbol.asyncIterator]()` is called) counts as
having started the stream.

When streams started in the querying code's async context (by it, or by the code
that called it) hold all of the pool's connections, a query is not sent at once:
it waits while one of those streams is still being read, is sent once one gives
its connection back, and is refused with the same "would wait forever" error
once all of them have waited a second for their readers to ask for the next row.

A stream that is fetching rows, or handing out a row its reader asked for,
counts as being read, however long the fetch takes. A query that would wait for
a stream its own code reads, outside a `for await` body, thus fails after a
second instead of waiting.

An async helper with a `for await` loop, called without `await`, leaves its
caller's queries to wait their turn, unless the loop's body spends longer than a
second on a row (awaiting other work before it asks for the next one): the
caller's query is then refused too.

Await the helper, raise `max`, or start the helper outside the caller's async
context, as in `setImmediate(() => exportAll())`.

#### Idle streams

While the loop body runs, the stream waits for its reader to ask for the next
row.

When the reader has asked for none for `idleTimeoutMs` (default 60000, one
minute) while other queries wait for one of the pool's connections, the stream
ends its transaction and gives the connection back; reading on fails with "this
stream was ended because its reader asked for no row for 60000 ms while other
queries waited for a connection".

This frees the pool, within about a minute, from an iterator read partly and
dropped without `return()`, which Bun gives back once it is garbage-collected
but Node.js may not collect for a long time, and from loops whose bodies each
wait for a connection another loop holds.

While no query waits, a reader may pause as long as it likes, and a body that
calls a slow model or service per row keeps its stream under load as long as
each row takes less than the minute.

Pass a shorter time to free a stalled pool sooner,
`stream({ idleTimeoutMs: 5000 })`, a longer one for bodies that pause longer, or
`Infinity` to keep the connection. Inside `$transaction` the transaction holds
the connection, and the option has no effect.

## Query inspector

```ts
await query.inspect();
```

In a terminal this opens a stationary **SQL / Parameters / Results / Explain**
browser in the blue–purple–pink theme. It starts on SQL; Results executes the
query on first visit, and Explain requests an estimated PostgreSQL plan. Results
and plans are cached while browsing.

- `←` / `→`, Tab or `1`–`4`: switch tabs.
- `↑` / `↓`, Page Up/Down, Home/End: navigate.
- Results: `h` / `l` scroll columns; Enter expands the selected row, including
  nested collections, bigint and dates. `r` executes the query again.
- Explain: Enter toggles the plan tree / JSON; `a` runs `EXPLAIN ANALYZE` with
  buffers and actual timings; `r` refreshes the estimated plan.
- Esc, `q` or Ctrl+C closes the browser and restores the terminal. An already
  running request finishes before `inspect()` resolves, preserving transaction
  scope.

The SQL and Parameters tabs work offline. Execution uses the query's original
parameters, LIMIT/OFFSET, codecs and transaction. The inspector loads lazily
when called. `NO_COLOR` disables colors; narrow terminals and resizing are
supported.

Without a terminal, `inspect()` returns a structured report. The same report can
be requested explicitly for scripts:

```ts
const report = await query.inspect({
  interactive: false,
  execute: true,
  explain: true, // use "analyze" for actual execution statistics
});
report.sql;
report.parameters;
report.compileMs;
report.results?.rows; // same exact row type as query.execute()
report.results?.durationMs; // execution + decoding
report.explanation?.plan; // PostgreSQL JSON plan
```

Omitting `execute` and `explain` performs no database calls. To try the browser
with the existing blog example:

```sh
DATABASE_URL=postgres://user:password@localhost/symmetria_examples bun examples/inspect.ts
# Or omit DATABASE_URL to browse SQL and parameters offline.
```

## Live request profiler

```ts
import { createDatabase, createProfiler } from "symmetria";
import { postgres } from "symmetria/driver";
import { appSchema } from "./schema";

const profiler = createProfiler({ capacity: 200 });
const db = createDatabase({
  schema: appSchema,
  driver: postgres({ url: process.env.DATABASE_URL!, profiler }),
});
const profilingServer = await profiler.serve(); // 127.0.0.1:7331

Bun.serve({
  fetch: profiler.fetch(async (request) => {
    const users = await db.users((user) => ({ id: user.id, name: user.name }));
    return Response.json(users);
  }),
});
```

Open `bunx --package symmetria-kit symmetria profile`. Select a request, then a
SQL statement with Enter. `e` requests an estimated plan; `a` explicitly runs
`EXPLAIN ANALYZE`; both show the plan tree of the query inspector.

Escape goes back; `q` exits. Narrow terminals shorten request labels and list
only the database time and rows of each statement. Repeated SQL shapes are
marked `↻`.

`--profile-url` selects another endpoint, path included (a profiler behind a
proxy at `http://host/prefix/` is read at `http://host/prefix/requests`; an
address ending in `/requests` names that endpoint); `--json` returns the
retained requests.

Request labels, SQL, parameters and errors are shown without control characters
or escape sequences, and `bytea` parameters as `\x…` hex.

Every request to the endpoint needs the server's token in an `X-Symmetria-Token`
header, because captured SQL and parameters are as sensitive as
`EXPLAIN ANALYZE`, which re-executes the statement.

`serve()` takes the token from its `token` option, else from
`SYMMETRIA_PROFILE_TOKEN`, else generates one and returns it as
`profilingServer.token`.

The simplest setup exports `SYMMETRIA_PROFILE_TOKEN` (at least 16 printable
characters) in both terminals: `symmetria profile` reads the same variable, or
takes `--profile-token`.

The server binds to `127.0.0.1` or `::1`, validates the request Host, rejects
cross-origin browser requests and answers with `Cache-Control: no-store`.

`createProfiler({ capacity, queryCapacity })` keeps the last 200 requests and
the last 1,000 queries of each request by default; older queries are dropped and
counted in `droppedQueries`.

`profiler.trace("job name", async () => ...)` groups background work. The fetch
wrapper labels requests with HTTP method and pathname; concurrent requests have
independent contexts. This tracing context does not change transaction handling.
`snapshot()` returns a copy of the most recent completed requests.

Timings have distinct meanings:

| Metric   | Includes                                                       |
| -------- | -------------------------------------------------------------- |
| Build    | Synchronous query construction made inside a trace             |
| Compile  | SQL generation at execution time; zero for precompiled queries |
| Database | Driver round trip, pool waiting and result transfer            |
| Decode   | Symmetria result/codec mapping                                 |
| Total    | Entire traced callback, including non-database work            |

Instrumentation is opt-in and adds overhead. Build is request-level; compile,
database and decode are per statement. `one()`/pagination execution helpers are
outside the build timer. Parallel query durations need not add up to total.

EXPLAIN runs on the pool's connection context, so a saved transactional query's
plan may reflect different data or session settings. Only retained SELECTs can
be explained. Parameters remain visible in the local development endpoint. Stop
the endpoint with `await profilingServer.stop()` during shutdown.

### Index advice

`symmetria advise [plan.json]` accepts PostgreSQL `EXPLAIN (FORMAT JSON)` or,
without a file, uses the profiler's `--profile-url` and `--profile-token`. It
groups retained successful SELECTs by exact SQL, adds up their database times
and requests estimates for the slowest call in each of the five most expensive
groups.

`--json` includes the representative ID, total and maximum time, call count and
candidate keys. Plans opened in the profiler and query inspector also show
candidate indexes. See [query performance](performance.md).

`advisePlan(plan, optionalSchemaSnapshot)` returns `IndexAdvice[]`. Pass a
schema to check existing indexes and obtain `index(row.field, …)` examples. A
filter on a `varchar` column is advised like one on a `text` column: PostgreSQL
prints it as `(slug)::text = …`, which an index on the column serves.
`rankQueries(profiler.snapshot())` returns all groups in descending order of
database time. Both functions are exported by `symmetria-kit`.

## OpenTelemetry

`symmetria/opentelemetry` reports every statement and transaction as a span to a
tracer the application passes in. Symmetria itself does not depend on
`@opentelemetry/api`; setting up the SDK and its exporter stays with the
application.

```ts
import { trace } from "@opentelemetry/api";
import { postgres } from "symmetria/pg";
import { traced } from "symmetria/opentelemetry";

const db = createDatabase({
  schema,
  driver: traced(postgres({ url }), {
    tracer: trace.getTracer("my-service"),
    attributes: { "server.address": "db.internal", "db.namespace": "app" },
  }),
});
```

A statement is a client span named after its operation and table
(`SELECT users`) and is a child of the span active when it runs, such as the
HTTP request's.

A read of a CTE is named after the table the CTE reads, and a `$batch()`
statement, whose reads are subqueries, after the table of its first subquery
(`count()`, `exists()` and `aggregate()` reads come before other reads).

`$transaction` is a `transaction` span with its statements as children; a nested
transaction is a `savepoint` span. Following a transaction's statements needs a
context manager, which the OpenTelemetry Node SDK registers.

| Attribute                   | Value                                                                     |
| --------------------------- | ------------------------------------------------------------------------- |
| `db.system.name`            | `postgresql`                                                              |
| `db.operation.name`         | First keyword of the statement after its `WITH` list: `SELECT`, `INSERT`… |
| `db.collection.name`        | The first table the statement names, not a CTE                            |
| `db.query.summary`          | The span's name                                                           |
| `db.query.text`             | The SQL with placeholders; `text: false` leaves it out                    |
| `db.response.returned_rows` | Rows the statement returned                                               |
| `db.response.status_code`   | SQLSTATE of a failed statement (`23505`)                                  |
| `error.type`                | SQLSTATE, or the error's class name without one                           |

Values are never recorded: they travel as parameters, and the text holds `$1` in
their place. What a query fixes when it is built is part of the SQL itself and
so of the text: the numbers of a `limit` and an `offset` (`LIMIT 20`), the keys
of a JSON path (`meta.path("theme")`), a `dateTrunc()` unit and a search
language. If your code takes one of those from a request and it must not be
recorded, pass `text: false`. A failed statement records the exception and sets
the span's status to error, as does the transaction it aborts.

A comparison written `IS DISTINCT FROM` in a `` sql`…` `` field does not name
the span: its `FROM` compares two values.

Both name the error by its class, SQLSTATE and constraint
(`QueryError (23505) on constraint "users_email_key"`) and leave out its message
and stack, where PostgreSQL may quote a value. `traced()` wraps any driver,
including one that already carries a profiler.

## Prepared queries

```ts
import { prepare, int, text } from "symmetria";

const searchPosts = prepare(
  { authorId: int, title: text, size: int },
  (parameters) =>
    db.posts(
      (post) => ({
        id: post.id,
        title: post.title,
      }),
      {
        where: (post) => [
          post.authorId.is(parameters.authorId),
          post.title.ilike(parameters.title),
        ],
        limit: parameters.size,
      },
    ),
);

searchPosts.toSQL({ authorId: 1, title: "%SQL%", size: 20 });
const posts = await searchPosts({ authorId: 1, title: "%SQL%", size: 20 });
// { id: number; title: string }[]
```

A prepared query is callable: `await searchPosts(values)` executes it, and the
detached `searchPosts.execute(values)` and `searchPosts.toSQL(values)` methods
do the same without the object (`const { execute } = searchPosts`).

Prepared SELECTs keep the query terminals with the values as their first
argument: `one(values)`, `maybeOne(values)`, `first(values)`, `count(values)`,
`exists(values)` and `inspect(values, options?)`.

Lookup writes are prepared the same way:
`prepare({ id: int }, (p) => db.users.byId(p.id).update({ active: false }))`.

The factory runs once and SQL is compiled once. Each execution binds a fresh set
of typed values through the column codecs, typed like writes: a `jsonb(schema)`
parameter takes the schema's input.

SELECT, INSERT, UPDATE, DELETE, RETURNING, subqueries, and parameterized
LIMIT/OFFSET share this mechanism. Parameter names and values are required; use
`.nullable` to accept `null`. Query structure, selected fields and the number of
IN-list elements stay fixed.

Placeholders belong to their factory and cannot escape into another query.

**Bind one complete value.** Declare the parameter as `text.array` for a list of
labels or `jsonb()` for a metadata object. Pass the whole list or object when
you run the statement.

The following choices differ in where the parameter appears:

| Expression                             | What happens                                                          |
| -------------------------------------- | --------------------------------------------------------------------- |
| `labels.overlaps(p.labels)`            | One parameter supplies the whole array.                               |
| `labels.overlaps([p.label])`           | Rejected. The parameter is inside an array value.                     |
| `update({ meta: p.meta })`             | One parameter supplies the whole JSON document.                       |
| `update({ meta: { theme: p.theme } })` | Rejected. The parameter is nested inside JSON.                        |
| `id.in([p.first, p.second])`           | Valid. An IN list contains separate expressions, not one array value. |

An array or JSON value cannot contain a column, expression, query or table
either. The builder checks this in filters and writes. Objects with `toJSON()`
and custom types with an encoder supply their own serialized values.

**Comparisons without a column.** When a parameter meets a literal or another
parameter, the first parameter's type determines how PostgreSQL compares the two
sides. For example, an integer comparison becomes `$1::integer < $2::integer`.
The cast omits length and scale.

This rule covers integers, numeric and double precision values, booleans, dates,
times, timestamps, intervals, UUIDs, network addresses and bytes. It also covers
custom types named for these types, such as `customType("int8")`.

A real, a jsonb value and an array carry a cast of their own, which the value
compared with them takes. Texts, enums and every other type (money, citext, a
domain) are sent without one, and PostgreSQL compares two of them as text.

**Inside an expression** a parameter of those types is written with its type
too, because nothing beside it tells PostgreSQL what it is. Otherwise
`id.plus(p.step)` with `step: bigint` would be added as an integer and fail for
a large value, and `coalesce(p.limit, 10)` or `dateTrunc("day", p.since)` would
fail with “could not determine data type of parameter”:

```ts
prepare({ step: bigint, since: timestamptz }, (p) =>
  db.records(({ id, at }) => ({ next: id.plus(p.step) }), {
    where: ({ at }) => at.atLeast(dateTrunc("day", p.since)),
  }),
);
// SELECT ("records"."id" + $1::bigint) AS "next" …
// WHERE "records"."at" >= (date_trunc('day', $2::timestamptz))
```

The same holds for `coalesce()`, the results of a [`.match()`](#enum-mappings)
mapping, a parameter on the left of `in()`, and `p.value.is(null)`. A parameter
compared directly with a column stays a bare `$1`, which takes the column's
type, and a parameter inside a `` sql`…` `` template is sent as you wrote it.

The type is written only where nothing beside the parameter says another one:

- **Among the values of a `coalesce()` or the results of a `.match()`**, beside
  other parameters, bound values and values of exactly its type. Beside a column
  of another type it stays bare and PostgreSQL reads it as that column:
  `coalesce(price, p.fallback)` returns the `numeric` column with every digit,
  whatever `fallback` declares, and `coalesce(note, p.price)` returns the text
  you passed, not the type's own spelling of it.
- **In arithmetic**, where the parameter is a wider whole number than the other
  operand (`id.plus(p.step)` with a `bigint` step) or the other operand is no
  number. A `smallint` or `integer` parameter beside a column of the same or a
  wider type stays bare, as a number written into the SQL would be.
- **A `coalesce()` of parameters is read beside what it is compared with or
  written into.** `label.is(coalesce(p.address, p.fallback))` and
  `update({ label: coalesce(p.address, p.fallback) })` with a text column send
  the parameters bare, so the text you passed is compared and stored
  (`10.9.8.7`, not the address type's `10.9.8.7/32`). So does such a
  `coalesce()` as the one column of a subquery compared with that column.
  Compared with a number, a `coalesce()` of numbers keeps its type. Selected by
  itself, it returns the declared type in PostgreSQL's spelling: a boolean, a
  UUID in lower case.

Prepared LIMIT/OFFSET parameters accept nonnegative safe integers, including
zero. Fixed counts still compile as literals, even inside a prepared query.

With a parameterized root LIMIT, `first(values)` binds the smaller of the limit
and 1, and `one()` / `maybeOne()` the smaller of the limit and 2 to detect a
second row: a limit of 1 therefore reads at most one row and never reports two,
and a limit of 0 finds none.

Each execution reads a named parameter once. A repeated parameter uses the same
encoded value in the filter, in assignments and across the statements of a split
insert. Different column codecs still encode the input separately.

`$scope()` values are not frozen into a prepared query: each execution binds the
current ones (see [scoped databases](#scoped-databases)).

A query with fixed values can use `query.prepare()` and then call the result
without arguments. Prepared queries retain the original executor and transaction
lifetime.

Every query object also compiles its SQL once: repeated `.execute()`, `await`,
`one()`, `first()` and `toSQL()` calls on the same object reuse the compiled
text and only rebuild the parameters array.

Server-side statement caching is managed by the configured driver; a
parameterized LIMIT/OFFSET keeps one SQL text across page values, while literal
counts produce one text per value.

## INSERT, UPDATE, DELETE

With the [reference schema](#schema-and-connection), create an author and a
draft, then update just that post. `returning("id")` gives you the generated key
without a second query.

```ts
const author = await db.users.insert({ name: "Ada" }).returning("id", "name");
// { id: number; name: string }

const post = await db.posts
  .insert({ title: "SQL first", authorId: author.id })
  .returning("id");

await db.posts.update((row) => ({ views: row.views.plus(1) }), {
  where: { id: post.id },
});

// A key lookup can also update or delete a row directly.
await db.users.byId(author.id).update({ name: "Ada Lovelace" });
await db.posts.byId(post.id).delete();
```

### Filter updates and deletes

You can also filter by related rows. These are independent examples: the first
deletes Ada's drafts, the second marks users without posts as inactive.

```ts
await db.posts.delete({
  where: (post) => [post.author.name.is("Ada"), post.state.is.draft],
});
await db.users.update(
  { active: false },
  { where: (user) => user.posts.none() },
);
```

The filter of an UPDATE or DELETE is the `where` option: a callback, a list of
predicates or an object of equalities. An object that names no column (`{}`, or
every value `undefined`) throws rather than write every row; `.all()` remains
the only way to say that.

The chained form is the same statement:
`db.posts.update(values).where((post) => …)` and
`db.posts.delete().where((post) => …)`.

### Upsert by a unique key

`upsert()` inserts a row or updates the one with the same key. Here the unique
key is `name`. In the bulk version only `active` is updated on conflict:

```ts
await db.users.upsert({ name: "Ada", active: true }, { by: "name" });
const rows = [
  { name: "Ada", active: true },
  { name: "Grace", active: false },
];
await db.users
  .upsert(rows, { by: "name", update: ["active"] })
  .returning("id", "name");
```

`by` is the primary key or a unique key: a column, an array of the columns of a
composite key, or the name of a unique index as `by.<name>` takes it
(`upsert(row, { by: "identity" })` for `identity: index(…).unique`). The same
name works as the target of `onConflict("identity")`.

An existing row takes the columns in `update`, by default every column the rows
carry except the key; rows of a bulk upsert must then carry the same columns,
because a column some rows leave out would be overwritten with its default. It
is `insert(…).onConflict(…).doUpdate(…)`, with the same scope checks and the
same refusal of two rows with one key.

`returning("id", "name")` returns those columns and `returning()` the whole row,
next to the callback and reusable-shape forms.

### Bulk inserts and defaults

Bulk INSERT accepts arrays, including rows with different omitted defaults. From
100 rows on, rows that all carry the same columns as plain values are sent as
one array per column (`INSERT … SELECT * FROM unnest($1::integer[], …)`): the
statement has as many parameters as columns, whatever the number of rows.

A row with a `defaultValue`, an SQL expression, a prepared parameter, an enum or
an array column keeps the whole insert in the `VALUES` form, and so does a row
that leaves out a column the others carry.

A `VALUES` insert whose parameters exceed the driver's wire-protocol limit
(65,535 on PostgreSQL) runs as several INSERT statements in one transaction, or
in a savepoint inside one, with `RETURNING` rows concatenated in order.

An `undefined` field is omitted, as with query options, so optional request
fields can be passed through; required columns still fail when `undefined`, and
unknown keys fail even when `undefined`.

For a nullable reference, you can supply a nested `connect` object or leave its
value undefined.

An empty insert sends no SQL. Without `returning()` it reports zero affected
rows; with it you get an empty array. Calling `toSQL()` throws because there is
no statement to show.

`defaultValue` explicitly emits SQL `DEFAULT`. Mutations resolve to
`{ affectedRows }` without `returning()`.

With `returning()`, `insert(object)` resolves to one row (`null` when
`onConflict().doNothing()` skipped it) and `insert(array)`, UPDATE and DELETE
resolve to arrays.

`bigint` columns accept safe integers on write and in comparisons. Relation
paths in `where()` require a primary key and compile to `WHERE EXISTS (…)`. At
PostgreSQL's default isolation level, if a write waits for another writer to
change a post's author, the filter checks the post's current `authorId`.

### Whole-table writes

UPDATE/DELETE without `where()` are refused when compiled; `.all()` spells out a
deliberate whole-table write.

A lookup (`byId()`, `by.email()`) counts as a filter; a `$scope()` does not: it
bounds the write, and every row inside it still takes `.all()`. `where()` may
return an array of predicates combined with `AND`, like the `where` option.

#### When a filter matches every row

If the compiler can tell that a filter matches every row, it reports
`where() leaves no condition`. For example, an empty search prefix from a form
matches every title.

```ts
const prefix = "";

// Refused: every title starts with an empty prefix.
db.posts
  .delete()
  .where((post) => post.title.startsWith(prefix))
  .toSQL();
```

Check the input before constructing the write. If you mean to include all
non-null values, say so with `isNot(null)` on a nullable field. Use `.all()`
when you mean the whole table.

| What made the filter ineffective?                     | Example                                                                                                                                                                                                    |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every optional condition was skipped                  | A missing user ID empties the list. An empty AND or a negated empty OR has the same effect.                                                                                                                |
| An exclusion list or subquery is empty                | `notIn([])` excludes nothing. A subquery limited to zero rows cannot eliminate a match either.                                                                                                             |
| An empty value matches every stored value of its kind | An array contains the empty array. A JSON object contains the empty object. A pattern made entirely of percent signs matches every string, and so does `startsWith("")`, `endsWith("")` or `includes("")`. |
| A result is guaranteed                                | A count or array length is always at least zero. An aggregate without grouping returns one row even for empty input.                                                                                       |
| A value cannot be null                                | A not-null check on a required column or a `coalesce` with a non-null fallback cannot filter anything.                                                                                                     |
| Alternatives cover every case                         | A post either has an editor or it doesn't. The two conditions together select every post.                                                                                                                  |

<details>
<summary>How the check handles opposites, nested groups and SQL templates</summary>

**Empty results.** The check recognizes a negated overlap with an empty array,
negated membership or existence checks on impossible queries, and counts over an
empty relation compared with zero. It also checks empty containers on JSON paths
and case-insensitive wildcard matches.

**Opposites.** A condition or its negation covers every row only when neither
side can return SQL NULL. Required fields, non-null fallbacks, relation
quantifiers, existence checks and null checks meet this rule.

```ts
// Every required ID is either in this list or outside it.
or(id.in([1, 2]), id.notIn([2, 1]));

// The first condition also covers a missing score.
or(score.is(null), score.above(0), score.atMost(0));

// Even a missing value or JSON null has a definite distinctness result.
or(meta.isDistinctFrom(null), meta.is(null));
```

The compiler recognizes opposite equality, membership, ordering, relation and
existence tests on the same operands. This includes comparisons between columns,
both values of a required boolean, repeated or reordered list elements and
distinctness comparisons on expressions.

**Ranges.** On a required number, “below 5 or at least 5” covers the whole
column. The compiler also recognizes overlapping ranges, a single missing point
covered by equality, and a negated range with reversed bounds. It follows nested
groups: negating an AND is equivalent to joining the negated conditions with OR.

**SQL templates.** The same check applies to a condition interpolated on its
own, including parentheses and comparisons with TRUE. `IS TRUE` treats NULL as
false, so negating that test includes NULL rows.

</details>

#### Limits of the filter check

Some filters match every row even though the compiler cannot tell. Review these
cases yourself:

- Arithmetic, paths through relations and custom SQL can hide whether an
  expression ever returns NULL. For example, comparing `id.plus(1)` with the
  same bound in both directions can cover every row.
- Different strings can represent the same number. On a numeric column, testing
  for equality with `"5"` or inequality with `"5.0"` can match every non-null
  value.
- Two ranges with different bounds can overlap. Every non-null name is either at
  least “m” or below “n”.

In a group with more than 1,024 conditions the compiler also skips the search
for opposites and ranges inside a nested group of the same kind.

**Prepared writes.** Symmetria checks the filter again with the actual values on
every execution. It refuses the same whole-table filters it would reject if you
had written those values directly.

| Bound value     | Example that can remove the restriction                              |
| --------------- | -------------------------------------------------------------------- |
| Null            | Testing a non-nullable column with `isNot(p)` or `isDistinctFrom(p)` |
| Zero            | Asking whether a count is at least zero                              |
| Empty array     | Checking whether an array contains every item in the empty list      |
| `%`             | Matching any text in a non-nullable column with `like(p)`            |
| A limit of zero | Excluding values returned by a subquery that cannot return a row     |
| Equal arguments | `or(status.is(a), status.isNot(b))` on a non-nullable status         |

A column compared with a parameter that no other part of the filter compares
(`or(name.is("x"), id.is(p))`) is a condition whatever it binds, and is not
checked again.

Several `where()` calls make one filter: it is refused only when every part
holds for every row, and `.all()`, before or after them, accepts it as a write
to every row. A filter no row passes, such as `in([])`, `overlaps([])` or
`or()`, is a filter and writes nothing.

### Handle conflicts with onConflict

`onConflict().doNothing()` skips a conflicting row. `doUpdate("name", "active")`
assigns those fields from `excluded`; object and callback forms support custom
assignments.

The target is the columns of a key: the primary key, a unique column, every
column of a unique index in any order, or the index by its name. The columns are
sent as you name them and PostgreSQL picks the unique index they fit, which may
be one the schema does not declare. Where none fits (one column of a composite
key, the column of a partial unique index, `index(…).unique.where(…)`) it
answers “there is no unique or exclusion constraint matching the ON CONFLICT
specification” (code 42P10) when the insert runs. `upsert()` checks its `by`
against the declared keys when the query is built.

`doUpdate(values, { where: (current, incoming) => … })` updates the conflicting
row only when the condition holds, for example
`incoming.version.above(current.version)`; otherwise nothing is written,
`affectedRows` is `0` and a single-row `returning()` resolves to `null`.

In a scoped database, a conflicting row outside the scope throws
`SYMMETRIA_OUT_OF_SCOPE` instead (see [scoped databases](#scoped-databases)).
Generated and computed fields cannot be written through the shorthand.

PostgreSQL refuses to `DO UPDATE` the same row twice in one statement, and a
large insert split into several statements would otherwise let the later
duplicate win silently, so two rows with the same conflict key reject with code
`SYMMETRIA_DUPLICATE_CONFLICT_KEY`, whatever the size. For a split upsert,
Symmetria checks the keys, including bound `prepare()` parameters, before
writing the first row. Merge or remove the duplicates first.

PostgreSQL's column type and sorting rules determine what counts as a duplicate.
Two different inputs can still represent **one key**:

| Column                                                   | Examples of equal keys                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `numeric`                                                | `"1"`, `"1.0"` and `"1e0"`, or values that round to the same number at the column's scale |
| `uuid`                                                   | The same UUID in uppercase and lowercase                                                  |
| `char(n)`                                                | The same value with or without padding                                                    |
| Text with a case-insensitive, nondeterministic collation | `"Alpha"` and `"ALPHA"`                                                                   |

An array column (`text.array.unique`) can be the key of an upsert of any size.
Keys that are NULL or SQL expressions are left to PostgreSQL. `doNothing()`
accepts duplicates: the first row is inserted and the rest are skipped, in one
statement or several.

### Select fields with returning

`returning()` callbacks receive the scalar tools as a second argument (`and`,
`or`, `not`, `when`, `coalesce`, `sql`).

`returning()` also accepts a reusable projection of the same table, in flat and
nested inserts, updates and deletes.

The projection must stay row-local: plain columns and scalar SQL tools such as
`sql`, `coalesce` or `when`; its `row` tool is the written row's own columns, as
in a query (`{ ...row, extra }`).

Relations, aggregates, window functions, subqueries and `$` controls are
rejected, and a projection of another table is rejected as well:

```ts
const userCard = db.users.shape(({ id, name }, { sql }) => ({
  id,
  name,
  upper: sql.of(text)`upper(${name})`,
}));

const created = await db.users.insert({ name: "Ada" }).returning(userCard);
// { id: number; name: string; upper: string }
const renamed = await db.users
  .byId(created.id)
  .update({ name: "Ada Lovelace" })
  .returning(userCard);
// { id: number; name: string; upper: string }[]
```

UPDATE assignments, WHERE and RETURNING callbacks receive the row directly,
including nested-insert RETURNING. The upsert callback receives the current row
first and the proposed `excluded` row second:

```ts
await db.users
  .insert({ name: "Ada", active: true })
  .onConflict("name")
  .doUpdate((user, excluded) => ({ name: user.name, active: excluded.active }))
  .returning((user) => ({ id: user.id, active: user.active }));
```

## Unique-key lookups

```ts
import { createDatabase, index, int, schema, table, text } from "symmetria";
import { postgres } from "symmetria/pg";

const users = table({
  id: int.auto,
  email: text.unique,
  name: text,
});
const handles = table({
  id: int.auto,
  tenant: text,
  handle: text,
}).indexes((handle) => ({
  identity: index(handle.tenant, handle.handle).unique,
}));
const db = createDatabase({
  schema: schema({ users, handles }),
  driver: postgres({ url: process.env.DATABASE_URL! }),
});

await db.users.get({ email: "ada@example.com" });
await db.handles.find({ tenant: "team", handle: "ada" });

// A lookup is a query: it takes options, shapes and terminals.
await db.users.by.email("ada@example.com")({ forUpdate: true }).one();

// Lookups also write: one UPDATE or DELETE, no preliminary SELECT.
await db.users.by.email("ada@example.com").update({ name: "Ada" });
await db.handles.by.identity({ tenant: "team", handle: "ada" }).delete();
```

`.by` is inferred from `.unique` columns and table-local named, unconditional
unique indexes over plain columns; `get()` and `find()` accept the same keys as
an object of their columns and read the one row at once.

Composite keys require all fields. Lookups select all root columns, including
computed fields, and compose with ordinary query methods and prepared
parameters.

A key takes what a filter on its column takes, so a `bigint` key accepts a safe
integer (`db.events.find(42)`, `byId(42)`, `connect: 42`) as well as `42n`.

A null or undefined key rejects when the lookup runs. Partial and expression
indexes are excluded; use explicit predicates for them. Primary-key lookup
remains `.byId(...)`, including non-`id` and composite keys.

`.update()` and `.delete()` on a lookup keep the source's write types, `$scope`
filters and transaction binding, accept prepared parameters in the key, and
return `{ affectedRows }` or, with `returning()`, an array of rows. The methods
can be detached: `const { update } = db.users.by.email("ada")`.

## Atomic nested inserts

Insert a post, connect it to an existing author and add two tags. If a tag
already exists, Symmetria links the post to it. If author `1` is missing, the
whole operation fails and no post or tag is added.

```ts
await db.posts
  .insert({
    title: "Relations in SQL",
    author: { connect: 1 },
    tags: { connectOrCreate: [{ label: "bun" }, { label: "postgres" }] },
  })
  .returning("id", "title");
```

### Connect or create related rows

For a single related row, choose one operation. For collections, supply arrays
under the keys below. You can combine operations in one collection.

| Operation         | What to supply                                                 | What happens                                                                                                      |
| ----------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `connect`         | A primary-key value or complete unique-key object              | Links an existing row. A missing row raises `SYMMETRIA_RECORD_NOT_FOUND`.                                         |
| `create`          | A new row, including any nested inserts                        | Infers the parent's foreign key for children. For many-to-many relations it creates both the target and the link. |
| `connectOrCreate` | A flat insert with a unique key and all required target fields | Reuses the existing row without changing its other fields, or inserts the missing row.                            |

A primary key can itself be a JavaScript object, such as a Date, a byte buffer
or a custom value. An object whose fields form a unique key on the target is
interpreted as a key object.

**Choosing the key.** A flat insert skips undefined fields, operations and
relations, even if the row is new. Supply just the identifying key you intend to
use when several alternatives exist. A field that is not a column of the target
is refused as in a plain insert, whether the row exists or has to be created.

Symmetria tries the first complete key in this order: primary key, unique
columns, then indexes. In a reverse relation, keys containing the new parent's
foreign key come last because no row can have that key yet.

<details>
<summary>What happens if two transactions create the same rows?</summary>

Symmetria looks up each target first. A row found at this point needs no lock or
rewrite. A missing row is inserted with ON CONFLICT DO NOTHING. If another
transaction wrote that key in the meantime, the INSERT waits for it to finish,
leaves its row as it is and reads it like a row that was there all along.
Neither the lookup nor the INSERT locks a row that was already there.

Within one relation, lookups and inserts run in key order, so two requests that
supply the same new rows in different orders wait for each other in one
direction only and cannot deadlock. The links keep their input order.

That order covers one relation of one row. An insert that creates the same new
rows through several relations or several root rows (a user as the author of one
post and the editor of another) can meet an insert that creates them the other
way round. PostgreSQL then stops one of the two with `DeadlockDetected`. Run
such an insert in a transaction that tries again:

```ts
await db.$transaction((tx) => tx.posts.insert(rows), { retries: 3 });
```

Under `repeatable read` and `serializable`, a key that another transaction wrote
after yours began fails with `SerializationFailure`, which `retries` covers too.

Numbers, bigints and decimal strings sort by value, dates by time and other text
by character code rather than locale. Composite keys compare one column at a
time. Two spellings PostgreSQL considers equal, such as different cases of a
`citext` key, may still sort differently and deadlock.

</details>

Reverse `connect` reparents the existing child; junction `connect` adds a link.

The children a one-to-many relation's `connect` and `connectOrCreate` entries
name are all found (or created) first, then moved to the parent together, in
primary-key order, so two inserts that move the same rows cannot deadlock,
whatever order, key or operation names them.

They are moved where the relation's last `connect` or `connectOrCreate` stands:
a `create` given after it is written after them. Supply a forward relation or
its scalar FK, never both.

Relation targets require a single-column PK; `byId` and ordinary writes still
support composite keys. Junction writes require its normal inferred two-FK
unique key and no additional required payload. Self-relations need explicitly
named inverses.

### What a nested insert returns

The whole insert, including an array of root inputs, executes in one
transaction. A nested insert inside `$transaction` uses a savepoint and inherits
its isolation. `returning` projects the inserted root; it does not load the
newly created graph.

A single input resolves to one row, an array to an array; without `returning`
the result is `{ affectedRows }` counting the root rows PostgreSQL wrote.

Nested inserts are multi-statement operations with `.returning()`/`.execute()`;
they do not expose `.toSQL()`, `.prepare()` or root `.onConflict()`. Ordinary
flat inserts keep the full SQL builder.

### Batching child rows

A nested insert sends one INSERT per table, not one per row. The new rows of a
table wait for each other and are written together:

```ts
await db.orders.insert([
  {
    customer: { connect: { name: "Ada" } },
    items: {
      create: [
        {
          product: { connect: { sku: "pen" } },
          quantity: 1,
          notes: { create: [{ body: "gift" }] },
        },
        { product: { connect: { sku: "ink" } }, quantity: 1 },
      ],
    },
  },
  {
    customer: { connect: { name: "Lin" } },
    items: {
      create: [{ product: { connect: { sku: "pad" } }, quantity: 3 }],
    },
  },
]);
// SELECT … FROM "customers", SELECT … FROM "products",
// INSERT INTO "orders", INSERT INTO "items", INSERT INTO "item_notes"
```

Two orders, three items and a note are three INSERTs, and so are two hundred
orders. A statement is split only above PostgreSQL's limit of 65,535 parameters.

**What order is guaranteed.** Within a table, rows are inserted in the order
given, so generated identities follow the input: the items above get ids 1, 2
and 3. A row is always written after the rows whose keys it stores.

**What is not.** Nothing else orders the statements. All orders are written
before the first item, where earlier releases wrote the first order's items
before the second order. A trigger or a sequence shared between tables that
relied on that order sees another one.

Rows connected by the same column are read together, once, before the first
write: twenty posts that each `connect` an author are one SELECT of the authors
and one INSERT of the posts.

**Rows that a trigger skips.** A row that a trigger or a rule skips is left out,
as after a plain insert, and is not an error. The insert fails only when it
cannot go on: something still needs the rows of that INSERT (another row stores
their key or links to them, or `returning()` asks for them) and fewer came back
than were sent, so nothing tells which one is missing. The message says so:
`the INSERT of 2 rows into "posts" returned 1, so the rows that depend on them cannot be matched`.

Without `returning()`, `affectedRows` is the number of root rows PostgreSQL says
it wrote, which is less than the rows you gave when a trigger skipped one. If
other rows of the root table share that INSERT, a missing row is counted as a
root, so the number is never more than the root rows stored.

A failure reaches you as it is, whether it is a column the table does not have,
a `returning()` that cannot be read or an error from PostgreSQL, and nothing is
stored. Once a statement has failed, no other is sent.

Rows read together are matched to the values as PostgreSQL compares them: a
`Date` of `12:00:00.123` connects the row whose `timestamptz` key is stored as
`.123`, never one stored as `.123456`, which reads as the same `Date`.

A row this insert creates itself is still found by a later `connect`: when the
lookup finds nothing, the rows that wait are written and it looks again.

A row this insert has moved to a new parent is not found by the key the move
changed. If two new users both write `profile: { connect: { userId: 1 } }`, the
first takes the profile and the second fails with `SYMMETRIA_RECORD_NOT_FOUND`:
no profile belongs to user 1 any more. By a key the move left alone, such as its
primary key, a later operation still finds it.

A row that is gone by the time the insert moves it, because another transaction
deleted it after the lookup, fails the insert with `SYMMETRIA_RECORD_NOT_FOUND`
as well: no relation is reported connected that was not.

Foreign keys take the key as PostgreSQL stores it: a `timestamptz` key keeps its
microseconds, a `customType()` key is not decoded and encoded again.

Dates and timestamps are copied in ISO form and doubles with all their digits,
whatever the session's `DateStyle`, time zone and `extra_float_digits`; a
`customType()` over one of them does so when it declares its `base`.

`connectOrCreate` targets resolve one by one (a row a `connect` of the same
insert has read already is not read again). Targets created through a
many-to-many relation are one INSERT, and the junction rows of one operation
another.

Existing rows connected to a new parent (`posts: { connect: [{ id: 1 }, …] }` on
a new user) are moved one by one as well: each is one UPDATE, so that a row
which is gone or out of scope is named. That suits tens of rows. To move
thousands, insert the parent and move them with one statement in the same
transaction,
`db.posts.update({ authorId: user.id }).where(({ id }) => id.in(ids))`, which
was ten times faster for 8,000 rows in our check.

## CTEs and window functions

```ts
import { rowNumber, sum } from "symmetria";

const ranked = db
  .posts((post) => ({
    id: post.id,
    position: rowNumber().over({
      partitionBy: [post.authorId],
      orderBy: [post.createdAt.descending, post.id.descending],
    }),
    runningViews: sum(post.views).over({
      partitionBy: [post.authorId],
      orderBy: post.id.ascending,
      rows: ["unbounded preceding", "current row"],
    }),
  }))
  .cte("ranked", { materialized: false });

await ranked({ where: (post) => post.position.atMost(3) });
```

Call `.cte(name)` after selecting fields. The result is a typed table source:
select from it, join it, or alias it; given options and no fields, it reads all
its fields. Dependencies are emitted once in a single `WITH` statement;
conflicting names throw.

A CTE cannot take the SQL name of a table (`.cte("posts")` throws): in
PostgreSQL a `WITH` name hides the table of that name everywhere in the
statement, so `FROM "posts"` would silently read the CTE.
`materialized: true | false` emits the PostgreSQL hint; omission uses the
database default. CTEs support SELECT bodies.

`rowNumber()`, `rank()` and `denseRank()` return number after `.over(...)`.
`lag(column, offset?, fallback?)` and `lead(...)` retain the column codec and a
nullable result.

An aggregate becomes a window the same way, `sum(post.views).over(options)`, for
`count`, `sum`, `average`, `minimum` and `maximum`; `over(expression, options)`
is the same as a function.

Sums and averages retain numeric precision. To choose which rows contribute:

- `partitionBy` starts a separate calculation for each group of columns.
- `orderBy` takes one or more sort expressions.
- `rows: [start, end]` sets the window around the current row.

For example, `rows: [{ preceding: 2 }, "current row"]` includes the current row
and up to two earlier rows. You can also look ahead with `following`, or extend
to a partition boundary with `"unbounded preceding"` or `"unbounded following"`.

Offsets must be nonnegative safe integers. PostgreSQL validates expression
legality and frame ordering. Use a CTE to filter a window result because windows
cannot appear directly in WHERE.

Recursive example for a table with `id`, nullable `parentId`, and `name`:

```ts
const tree = db
  .nodes(
    (node) => ({
      id: node.id,
      name: node.name,
    }),
    { where: (node) => node.id.is(rootId) },
  )
  .recursive("tree", (tree) =>
    db.nodes((node, { innerJoin }) => {
      innerJoin(tree, (parent) => node.parentId.is(parent.id));

      return { id: node.id, name: node.name };
    }),
  );

await tree((node) => ({ id: node.id, name: node.name }));
```

The recursive term must return the anchor's fields in the same order and with
compatible types. `UNION ALL` is the default; `{ unionAll: false }` deduplicates
whole rows using `UNION`.

Bound the traversal when the data can contain cycles. The callback's
self-reference is scoped to that CTE. Prepared anchors, nullable columns and
codecs are preserved through the resulting table source.

## Aggregates and subqueries

Use the [users and posts schema](#schema-and-connection). `totals` keeps authors
with more than one post and adds up their views. `activeAuthors` answers a
simpler question: who has at least one post?

```ts
import { count, sum, exists } from "symmetria";

const totals = db.posts(
  (post, { innerJoin }) => {
    const author = innerJoin(post.authorId);

    return {
      name: author.name,
      total: count(),
      views: sum(post.views),
    };
  },
  {
    groupBy: (post) => [post.author.name],
    having: (post, { selected }) => selected.total.above(1),
  },
);

const activeAuthors = db.users((user) => ({ name: user.name }), {
  where: (user) =>
    exists(
      db.posts((post) => ({ id: post.id }), {
        where: (post) => post.authorId.is(user.id),
      }),
    ),
});
```

A plain column selected beside an aggregate needs a `groupBy` that names it.
Without one the query is refused before it is sent, with the `groupBy` to add.

### Return a single aggregate

`aggregate()` returns one object instead of an array of one row. For example,
given an `orders` table with `status` and `amount`, calculate the count and
value of paid orders:

```ts
const { orders, total } = await db
  .orders({ where: { status: "paid" } })
  .aggregate((order, { count, sum }) => ({
    orders: count(),
    total: sum(order.amount),
  }));
```

The aggregates read the rows the source selects: with `limit` or `offset`, the
rows its ordering puts first (`db.orders({ orderBy, limit: 10 })` aggregates
those ten); with `distinct`, its distinct rows; with `forUpdate`/`forShare`, the
rows it locks, in the order its ordering gives.

Otherwise an ordering alone changes nothing. Relation paths
(`order.customer.name`) and relation aggregates (`sum(customer.orders.count())`)
work on all of them.

A grouped source keeps its groups, with its `limit` and `offset` applying to
them, so a shape that yields several rows (a `groupBy`) rejects with
`TooManyRowsError`, and one that yields no row (a grouped source with no groups)
with `NotFoundError`.

A query with `distinct` and selected fields returns distinct values of those
fields rather than rows of its table, so `aggregate()` on it is refused:
`count()` counts its rows, and `query.as("name").aggregate(…)` aggregates its
fields.

**Return types.** A count is a JavaScript number. Sums and averages accept
numbers, bigints and decimals, not text. The result is a decimal string or
`null`.

Integers, bigints and decimals add exactly. For a floating-point column, the
string preserves every digit of PostgreSQL's result. For example, adding 0.1 and
0.2 as double precision values can return `"0.30000000000000004"`.

`minimum()` and `maximum()` retain the value type and codec and add `null` (no
rows, or only NULLs). `coalesce()` supplies a non-null fallback, written like
the column (a `jsonb(schema)` fallback in its input form); JSON `null` falls
back as SQL NULL does, since both read as `null`. It takes a value and one
fallback; a third argument is refused rather than dropped, so nest the calls for
more: `coalesce(a, coalesce(b, 0))`.

A selected query's `.as("recent")` creates a typed derived table; single-column
queries support `in()` and `.scalar()`. Automatic aliases distinguish repeated
sources when correlating a table with itself.

**Ordering.** Minimum and maximum follow PostgreSQL's order for the value type,
even when PostgreSQL has no native aggregate for it:

- For booleans, false sorts first. Symmetria uses `bool_and` for the minimum and
  `bool_or` for the maximum.
- For JSON, UUIDs, bytes, search vectors, embeddings and ranges, Symmetria
  compares single-element arrays and takes the first element of the result. For
  example, the minimum uses
  `MIN(ARRAY[value]) FILTER (WHERE value IS NOT NULL)`.

Custom types follow the same rule when their name or declared `base` identifies
the underlying type.

JSON values order as jsonb does: numbers numerically (`10` above `9`), strings
by their text, and between types objects above arrays above booleans above
numbers above strings; JSON `null` and missing paths are skipped like NULL.

This holds for plain aggregates, grouped queries, relation aggregates and
windows (`over(maximum(post.metadata.path("views")), { … })`).

### Relation aggregates

Relationships expose correlated aggregates directly. These scalar subqueries
support forward, reverse, self and junction relations without multiplying root
rows:

```ts
db.users((user) => ({
  name: user.name,
  posts: user.posts.count(),
  viewed: user.posts({ where: (post) => post.views.above(0n) }).count(),
  hasPosts: user.posts.exists(),
  totalViews: user.posts.sum.views,
  averageViews: user.posts.average.views,
  latestPost: user.posts.maximum.createdAt,
  weightedViews: user.posts.sum((post) => post.views.multiply(2n)),
}));
```

| Method                                                     | Result                                           | Empty input |
| ---------------------------------------------------------- | ------------------------------------------------ | ----------- |
| `count()`                                                  | `number`                                         | `0`         |
| `exists()`                                                 | `boolean`                                        | `false`     |
| `sum.column`, `average.column`, `sum(row => expression)`   | Decimal `string \| null`                         | `null`      |
| `minimum.column`, `maximum.column`, `maximum(row => expr)` | Column or expression type and codec, plus `null` | `null`      |

Aggregates over the same relation with the same filter share one subquery:
`posts.count()`, `posts.sum.views` and `posts.maximum.createdAt` in one shape
read a user's posts once.

In a filtered or limited query the shared subquery is a `LEFT JOIN LATERAL`,
read once per returned row after the page is cut. A top-level query that returns
every row of its table (no `where`, scope, `limit` or `offset`) and counts, sums
or averages all the related rows groups them by their foreign key once and joins
the totals to the parents. The results are the same. A schema declared with
[`rowSecurity: true`](#tables-without-row-level-security) keeps the subquery per
returned row here too, because a policy may leave few of the parents.

A plain column aggregates through a property (`posts.sum.views`); expressions
use the callback form.

`sum` and `average` accept numeric, bigint and decimal columns only; `minimum`
and `maximum` accept any column and order it as described
[above](#aggregates-and-subqueries), JSON paths included
(`posts.maximum((post) => post.metadata.path("views"))`).

Both forms compile to the same SQL. Value aggregates ignore SQL NULL; an
all-NULL input also produces `null`. Filtering applies before aggregation.
LIMIT/OFFSET select the input rows per parent:

```ts
db.users((user) => {
  const recent = user.posts({
    where: (post) => post.state.is.published,
    orderBy: (post) => [post.createdAt.descending, post.id.descending],
    limit: 3,
  });

  return {
    name: user.name,
    recentCount: recent.count(),
    recentViews: recent.sum.views,
  };
});
```

This sums at most three published posts per user. Grouping, HAVING and DISTINCT
run in the inner query before the outer aggregate. With grouping, `count()`
counts groups and a value selector must be valid for the grouped query. For
value aggregates, DISTINCT applies to the selected aggregate input expression.

### Arithmetic

```ts
const totals = db.orderItems((item) => ({
  total: item.quantity.multiply(item.unitPrice), // Decimal
  withTax: item.unitPrice.multiply("1.2"), // Decimal
  perKg: item.unitPrice.divide(item.weight), // Decimal
  half: item.quantity.divide(2), // Decimal: "3.5000000000000000" for 7
  boxes: item.quantity.quotient(12), // number: whole boxes, truncated
  next: item.position.plus(1), // number
  density: item.weight.divide(item.volume), // number: real stays a float
}));
```

`plus`, `minus`, `multiply`, `divide` and `quotient` take a number, a bigint,
decimal text or another numeric column or expression. The SQL spells out
PostgreSQL's promotion with casts, and the result type is what that SQL returns:

| Operands                                                   | `plus`, `minus`, `multiply` | `divide`  | `quotient`         |
| ---------------------------------------------------------- | --------------------------- | --------- | ------------------ |
| `int` / `smallint` with each other or a number             | `number`                    | `Decimal` | `number`           |
| `bigint` with integers                                     | `bigint`                    | `Decimal` | `bigint`           |
| any decimal: a `numeric` column or decimal text            | `Decimal`                   | `Decimal` | `Decimal` (`div`)  |
| any float, without a decimal: `real`, `doublePrecision`, … | `number`                    | `number`  | `number` (`trunc`) |

A nullable operand makes the result nullable, and `sum()` / `average()` of any
of them is `Decimal | null`. Results keep computing as their type:
`quantity.divide(2).plus(1)` is a `Decimal`, `weight.multiply(2).divide(2)` a
`number`.

`divide()` never truncates. Integers and bigints divide as exact `numeric`,
which PostgreSQL gives at least 16 significant digits (`7 / 2` is
`"3.5000000000000000"`).

`quotient()` is integer division, truncated toward zero (`-7` by `2` is `-3`),
in the integer type; a decimal quotient is `div()` and a float's is
`trunc(a / b)`. Dividing by zero, either way, fails the query with PostgreSQL's
`division by zero`.

A JavaScript number takes the type of the side it is combined with. Next to an
`int`, `smallint` or `bigint` column it must be an integer in range, as in
writes and filters: `quantity.multiply(1.5)` fails the query when it runs, with
the same error on both drivers.

Write a fraction as decimal text, `quantity.multiply("1.5")`, for an exact
`Decimal`.

Next to a `smallint` a number is an `integer`, as a SQL literal is, so
`small.plus(1000)` does not overflow at 32767. Floats compute in double
precision: `real` columns and integer operands are cast to it, so both drivers
return the same `number`.

`count()`, the ranking functions and `length()` compute as integers and read as
numbers; JSON values compute as described in
[JSON paths](#computed-fields-enums-and-json).

On a text, enum or date column these methods do not exist, also for enum labels
or `match()` literals that look like numbers (`"1"` is text, not a `Decimal`);
the type error names the method and what it needs, and such an operand throws
where the query is built.

A `sql<Value>` template has no SQL type Symmetria knows, so arithmetic on it, or
with it as the operand, is a type error and throws where the query is built;
type the template with `sql.of(int)` (or another column) instead.

### Text methods

Text columns carry the JavaScript `String` methods that PostgreSQL can run. The
examples use a `users` table with a `name`, a unique `email` and a nullable
`bio`:

```ts
const input = "Ada@Example.com";

db.users({ where: ({ name }) => name.startsWith("Ad") });
// WHERE "users"."name" LIKE $1                    ["Ad%"]

db.users({
  where: ({ bio }) => bio.includes("50%", { ignoreCase: true }),
});
// WHERE "users"."bio" ILIKE $1                    ["%50\\%%"]

db.users({
  where: ({ email }) => email.toLowerCase().is(input.toLowerCase()),
});
// WHERE lower("users"."email") = $1               ["ada@example.com"]

db.users(({ name, email }) => ({ label: name.concat(" <", email, ">") }));
// ("users"."name" || $1 || "users"."email" || $2) AS "label"
```

| Method                                                 | PostgreSQL                                     |
| ------------------------------------------------------ | ---------------------------------------------- |
| `startsWith(text)`, `endsWith(text)`, `includes(text)` | `LIKE`, or `ILIKE` with `{ ignoreCase: true }` |
| `toLowerCase()`, `toUpperCase()`                       | `lower()`, `upper()`                           |
| `trim()`, `trimStart()`, `trimEnd()`                   | `btrim()`, `ltrim()`, `rtrim()`                |
| `concat(...parts)`                                     | `a \|\| b \|\| c`                              |
| `replaceAll(search, replacement)`                      | `replace()`                                    |

The three search methods return a condition; the others return text, so they
chain and work wherever a text column does: projections, filters, orderings,
`update()` values, computed fields, checks and index keys.

The searched text is matched as written. `%`, `_` and `\` in it are escaped, so
`includes("50%")` finds the three characters `50%` and nothing else. The
argument can be a string, a prepared parameter or another column
(`title.includes(author.name)`). A column of another type that is a string in
JavaScript (a `numeric`, a date, a uuid, an enum) is read as its text:
`label.includes(price)` compares with `price::text`, and so do the arguments of
`replaceAll()`. The parts of `concat()` are joined by PostgreSQL's `||`, which
takes a number as it is.

**PostgreSQL is not JavaScript.** Where the two disagree, the database decides:

| Call                          | JavaScript                        | PostgreSQL                                                                        |
| ----------------------------- | --------------------------------- | --------------------------------------------------------------------------------- |
| `toUpperCase()` of `"Straße"` | `"STRASSE"`                       | `"STRAßE"`: case follows the database's collation.                                |
| `trim()`                      | Removes tabs and line breaks too. | Removes spaces only.                                                              |
| `replaceAll("", "-")`         | Puts `-` around every character.  | Changes nothing.                                                                  |
| `replaceAll("@", "$&")`       | `$&` stands for the match.        | `$&` is two ordinary characters.                                                  |
| `concat()` with a NULL part   | Writes `"null"`.                  | The whole result is NULL; use `coalesce(bio, "")` for a part that may be missing. |

An empty search text matches every row that holds a text. A read accepts it; an
`update()` or `delete()` filtered by it alone is
[refused](#when-a-filter-matches-every-row).

**Indexes.** An index key takes the same methods, so a case-insensitive unique
email is `index(email.toLowerCase()).unique`, and a query that filters by
`email.toLowerCase()` uses that index. A prefix search uses a plain index only
when the column has the `C` collation; otherwise declare the key with
`operatorClass(name, "text_pattern_ops")`. `includes()` and `endsWith()` need a
trigram index (`gin_trgm_ops`) to avoid reading every row.

The methods exist on `text` and `varchar` columns, on `customType()` columns
over a text type such as `char` or `citext`, on JSON strings reached with
`path()` and on `sql<string>` fragments. On an enum, uuid, date or number they
are a type error and throw where the query is built. `contains()` belongs to
arrays and JSON: on a text column it is refused with a message that points to
`includes()`.

### Raw SQL expressions

`sql<Value>` is a typed template escape hatch: interpolated values become
parameters and column expressions remain identifiers. It is a template tag only:
`sql(text)` called as a function would run its argument as SQL and throws.

The caller supplies the result type and any PostgreSQL casts needed by raw SQL,
for example:
``sql<string>`concat(${"Hello "}::text, ${users.name})`.as("greeting")``.

`sql.of(column)` types and decodes the fragment like that column type, on every
driver and inside nested JSON: ``sql.of(bool)`${posts.views} > 0` `` returns
booleans, ``sql.of(timestamptz)`…` `` Dates and ``sql.of(bigint)`…` `` bigints.

It also computes and compares as that column: ``sql.of(int)`…`.divide(2)`` is a
`Decimal`, ``sql.of(real)`…`.divide(2)`` a `number`. Raw fragments are
parenthesized wherever they are operands.

A fragment without `.of` comes back as the driver parses it. The two drivers
mostly agree, but not everywhere: Bun can return an `int4[]` as an `Int32Array`
and a `real[]` as a `Float32Array` where node-postgres returns arrays.
``sql.of(int.array)`…` `` returns an array on both.

An interpolated column, expression or `sql` fragment becomes its SQL, a
condition becomes its SQL in parentheses
(``sql<boolean>`${post.title.is("a")} OR ${post.views} > 10` ``) and an ordering
its SQL with the direction
(``sql`row_number() OVER (ORDER BY ${post.views.descending})` ``).

Every other value is bound as a parameter: strings, numbers, bigints, booleans,
`null`, Dates, Buffers, plain JSON objects and arrays of these.

A query, a function, a `Map` or `Set`, a class instance, or an array or object
that holds a column, an expression or a prepared parameter at any depth, is
refused when the template is built, rather than bound as `{}`; interpolate
`query.scalar()` for a subquery's value.

Symmetria writes SQL after a fragment (` AS "key"`, ` DESC`, the next `SET`
assignment, the `$scope()` check of a write), so a fragment must not reach into
it.

A fragment that ends in a `--` comment gets a line break after it. One that
leaves a `/*` comment, a `'…'` string, a `"…"` quoted name or a dollar-quoted
string open is refused when the template is built.

A value interpolated inside a comment or quoted text is refused when the query
compiles, because PostgreSQL does not read a parameter there: write
``sql`${post.title} LIKE '%' || ${term} || '%'` ``, not
``sql`${post.title} LIKE '%${term}%'` ``.

Fragments are read the way PostgreSQL reads them with
`standard_conforming_strings` on, its default: a backslash is an escape only
inside `E'…'`.

The template's text is read with JavaScript's escapes, so a backslash in the SQL
is written `\\`: ``sql`replace(${file.path}, '\\', '/')` ``. An escape that
JavaScript cannot read (`\u` without hex digits, `\x`, `\1`) is refused with the
escape named.

Pass JSON to a raw fragment as text and cast it `::text::jsonb`, not `::jsonb`:
``sql`${JSON.stringify(value)}::text::jsonb` ``.

With Bun's native driver a JSON string bound to a bare `$1::jsonb` is stored as
a JSON _string_ that contains the JSON text (`"{\"theme\":\"dark\"}"`, whose
`jsonb_typeof` is `string`), while node-postgres stores the object; with
`::text::jsonb` both drivers store the object. Symmetria casts its own JSON
parameters this way.

### Date buckets

```ts
import { dateTrunc } from "symmetria";

db.orders(
  (order, { dateTrunc, count }) => ({
    month: dateTrunc("month", order.createdAt, { timeZone: "Europe/Berlin" }),
    orders: count(),
  }),
  {
    groupBy: (order, { selected }) => [selected.month],
    orderBy: { month: "asc" },
  },
);
// date_trunc('month', "orders"."created_at", $1::text)
```

`dateTrunc(unit, value, options?)` is PostgreSQL's `date_trunc`: the start of
the hour, day, week, month or other unit a value falls in.

It works in projections, `where`, `groupBy` and `orderBy`, on `timestamptz`,
`timestamp` and `date` columns and expressions (raw SQL as
``sql.of(timestamptz)`…` ``).

Choose a fixed unit when you build the query. Symmetria validates the name and
writes it into the SQL, so you cannot supply it as a parameter.

| Scale                 | Accepted units                            |
| --------------------- | ----------------------------------------- |
| Fractions of a second | `microseconds`, `milliseconds`            |
| Time of day           | `second`, `minute`, `hour`                |
| Calendar              | `day`, `week`, `month`, `quarter`, `year` |
| Longer periods        | `decade`, `century`, `millennium`         |

The result is a `Date`, `null` where the input is NULL. A `timestamptz` stays a
`timestamptz` and a `timestamp` a `timestamp` (read as UTC, like its column).

A `date` becomes a `timestamptz`, as in PostgreSQL: the midnight that starts the
unit in the session's time zone.

Where a day or month begins depends on the time zone: for a `timestamptz` it is
the session's zone unless `{ timeZone: "Europe/Berlin" }` names one, which
compiles to the three-argument `date_trunc(unit, value, zone)` with the zone as
a bound parameter (a string or a prepared parameter).

`timeZone` applies to `timestamptz` values only; with a `timestamp` or `date` it
is rejected when the query is built. Text and other types are rejected there as
well; the types cannot tell a `date` from `text`, both being strings.

### Current time and intervals

```ts
import { now, today } from "symmetria";

db.tasks({
  where: ({ createdAt }) => createdAt.above(now().minus("7 days")),
});
// WHERE "tasks"."created_at" > (now() - $1::text::interval)     ["7 days"]

db.tasks({ where: ({ dueOn }) => dueOn.below(today()) });
// WHERE "tasks"."due_on" < CURRENT_DATE

await db.users.byId(1).update({ seenAt: now() });
// SET "seen_at" = now()
```

Here `tasks` has a `dueOn` date and a `createdAt` `timestamptz`, and `users` a
nullable `seenAt` `timestamptz`.

`now()` is PostgreSQL's `now()`, a `timestamptz` read as a `Date`. It is the
moment the transaction started, so every statement of a `$transaction` sees the
same value, and it comes from the database's clock rather than from each
application server's. `today()` is `CURRENT_DATE`, a `date` in the session's
time zone, read as text such as `"2026-03-15"`.

`plus(interval)` and `minus(interval)` move `now()`, `today()` or a
`timestamptz`, `timestamp` or `date` column by an interval: PostgreSQL interval
text (`"7 days"`, `"1 month"`, `"90 minutes"`), an `interval` column or a
prepared parameter declared as `interval`. A timestamp stays a timestamp and a
date stays a date (`dueOn.plus("1 month")` is text such as `"2026-04-15"`).
PostgreSQL reads the text, so a spelling it does not know fails the query when
it runs; an empty text is refused where the query is built.

A `timestamp` column (without time zone) holds UTC, and PostgreSQL on its own
would convert `now()` to the session's time zone beside it: five hours back
under `America/New_York`. So where `now()` meets such a column it is sent as the
UTC time, the value a bound `new Date()` has, whatever the session's time zone:

```ts
db.events({ where: ({ startsAt }) => startsAt.above(now().minus("1 hour")) });
// WHERE "events"."starts_at" > (timezone('UTC', now()) - $1::text::interval)

db.events({
  where: ({ startsAt }) =>
    dateTrunc("day", startsAt).is(dateTrunc("day", now())),
});
// WHERE (date_trunc('day', "events"."starts_at")) = (date_trunc('day', timezone('UTC', now())))

await db.events.byId(1).update({ startsAt: now() });
// SET "starts_at" = timezone('UTC', now())
```

`timezone('UTC', now())` is the function behind `now() AT TIME ZONE 'UTC'`. The
form is decided where the two sides meet: the two operands of a comparison (on
either side, each value of a `between()` or an `in()` on its own), or a value
and the column it is written into by an insert, an update or an upsert. When the
other side is a `timestamp` column or an expression of one
(`startsAt.plus("1 day")`, `dateTrunc("day", startsAt)`), every `now()` inside
the expression is the UTC time: alone, moved by an interval, inside
`dateTrunc()`, and as the fallback of `coalesce(endsAt, now())`. So a day is cut
and an interval is counted in UTC, and `"1 day"` is 24 hours. Checks follow the
same rule.

Everything else is sent as you wrote it: `now()` beside a `timestamptz`, an
expression with a `timestamptz` column of its own, a selected field, an
ordering, and hand-written SQL (in `` sql`now()` `` the conversion is yours to
write). `now().between(startsAt, closesAt)` with a `timestamp` and a
`timestamptz` bound compares each on its own:
`timezone('UTC', now()) >= "starts_at" AND now() <= "closes_at"`.

**A `timestamptz` beside a `timestamp`.** The same holds for two columns of the
two types. PostgreSQL would read the `timestamp` in the session's time zone, so
under `America/New_York` one moment stored in both would not equal itself. Where
a value of one type meets a subject of the other, the value is converted at UTC
and the subject stays as written, for an index on it:

```ts
db.events({ where: ({ startsAt, createdAt }) => startsAt.below(createdAt) });
// WHERE "events"."starts_at" < timezone('UTC', "events"."created_at")

await db.events.update(({ createdAt }) => ({ startsAt: createdAt })).all();
// SET "starts_at" = timezone('UTC', "events"."created_at")
```

This covers a comparison, each value of `between()` and `in()`, and a value
written into a column of the other type, when each side is one of the two types
for certain: a column, one moved by an interval, a `coalesce()` or
[`.match()`](#enum-mappings) of one type, a `dateTrunc()` of a `timestamp`, a
`dateTrunc()` with a `timeZone` of its own, and a column of a CTE or the one
column of a subquery that is one of these. A `coalesce()` of prepared parameters
of the same timestamp type also has that type. `has()` on an array compares in
the element's type. For `in()` and `notIn()` with a subquery the outer value is
converted instead, so the subquery keeps its ordering and limit.

The conversion makes the two sides one moment; it does not change how PostgreSQL
counts an interval. A `timestamptz` moved by `"1 day"` is moved in the session's
time zone, which is 23 or 25 hours on the day the clocks change: write
`"24 hours"` where the result must not depend on the session.

Everything else is sent as it is: an expression that mixes both types, a `date`,
a bound value and hand-written SQL. So is a `dateTrunc()` of a `timestamptz` or
of a `date` without a `timeZone`: PostgreSQL cuts that day in the session's time
zone, and the result is a moment it chose by that zone already. Give
`dateTrunc()` a `timeZone` where the day must not depend on the session. A CHECK
and an index condition keep the comparison as you declared it, so existing
constraints do not change.

A `date` column is compared with `today()`. The types refuse `now()` there; past
them it is sent as written, and PostgreSQL compares the date's midnight in the
session's time zone.

Both functions are also in the tools of a query callback.

## Nested relations

```ts
const authors = await db.users(
  (user) => ({
    name: user.name,
    posts: user.posts(
      (post) => ({
        title: post.title,
        editor: post.editor((editor) => ({ name: editor.name })),
      }),
      { orderBy: (post) => post.id.ascending },
    ),
  }),
  {
    where: (user) => user.name.ilike("A%"),
    orderBy: (user) => user.name.ascending,
    limit: 20,
  },
);
```

Nested 1:1, 1:M and M:N loads use one statement with correlated subqueries and
JSON aggregation. Missing collections are `[]`; missing optional single
relations are `null`. Root pagination applies to parents. Ordinary JOINs retain
SQL row multiplication. Specify `orderBy` for deterministic nested collection
order.

When a paginated query projects nested collections, relation aggregates or
`exists()`, Symmetria restricts the root rows first in a derived table that
keeps the root alias, and evaluates the subqueries only for the resulting page;
the outer `ORDER BY` is repeated.

The derived table selects only the columns the rest of the statement reads, so a
role that holds `SELECT` on some columns of a table can run the query. A
`` sql`…` `` template in the rest of the statement may read a column by its name
alone, in any letter case, and that column is selected as well. When a template
names the table itself (`"posts".*`, `to_jsonb(posts)`) or spells a name in
Unicode escapes (`U&"…"`), the derived table selects every column.

The rewrite applies at every nesting level and is skipped for `distinct`,
`groupBy`, `having`, row locks, local JOINs, window functions, bare aggregates,
raw SQL in projections or orderings, orderings by a correlated subquery and
shared aggregates.

Raw SQL is opaque: it may hide a window, aggregate or volatile expression, so it
keeps its original evaluation scope. Raw expressions inside a nested query block
only that query's rewrite.

**Hand-written SQL keeps every table where you wrote it.** A `` sql`…` ``
template may name any column in its scope by a bare name (`rank > 1`), and
Symmetria does not read its text to find out which table that is. So a statement
that holds a template anywhere (a field, a filter, an ordering, a JOIN
condition, a `$scope()` filter, a computed field, a nested query) is written as
4.2.2 wrote it in four places: a page with JOINs is not cut before them, no JOIN
is left out under [`rowSecurity: false`](#tables-without-row-level-security),
[relation aggregates](#relation-aggregates) of a whole table stay one subquery
per row, and a [cursor page](#cursor-pages) is read with one `SELECT`. The rows
are the same as without the template; only these faster forms are skipped. A
page without JOINs is still cut first, as 4.2.2 cut it.

## Values and drivers

| PostgreSQL value      | TypeScript result     | Example                            |
| --------------------- | --------------------- | ---------------------------------- |
| `integer`, `smallint` | `number`              | `42`                               |
| `bigint`              | `bigint`              | `9007199254740993n`                |
| `numeric(10,2)`       | Exact decimal string  | `"19.90"`                          |
| `date`                | Calendar date as text | `"2026-03-15"`                     |
| `timestamptz`         | `Date`                | `new Date("2026-03-15T12:00:00Z")` |
| `bytea`               | `Uint8Array`          | `new Uint8Array([1, 2])`           |

### Numeric precision, dates and JSON

Use this table to choose a column type. Both PostgreSQL drivers return the same
JavaScript values unless a driver limit is noted below.

| Column                     | JavaScript value      | Example or rule                                                      |
| -------------------------- | --------------------- | -------------------------------------------------------------------- |
| `int`, `smallint`          | Number                | Whole numbers within range. `smallint.auto` generates an identity.   |
| `bigint`                   | Bigint                | Writes, comparisons and parameters also accept safe integer numbers. |
| `numeric`                  | Decimal string        | `"202.10"` keeps both decimal places.                                |
| `real`, `doublePrecision`  | Number                | Floating-point values, including negative zero and infinities.       |
| `jsonb<Value>()`           | The declared value    | See [JSON paths](#read-and-filter-json) for missing keys.            |
| `timestamp`, `timestamptz` | Date                  | Use precision 3 for milliseconds.                                    |
| `date`                     | Calendar date as text | `"0999-05-05"`, `"0044-03-15 BC"` or `"infinity"`                    |
| `time`, `interval`         | PostgreSQL text       | `"12:30:00"` or `"1 day 02:00:00"`                                   |
| `inet`                     | Text                  | An IP address or network                                             |
| `bytea`                    | `Uint8Array`          | Raw bytes                                                            |

**Exact decimals.** Write money as text, for example `price: "19.99"`.
JavaScript numbers use binary floating point. Adding 0.1 and 0.2 gives
0.30000000000000004, and above 2⁵³ adjacent integers can become the same number
before PostgreSQL sees them. If you only have a number, `amount.toFixed(2)`
formats it to two places.

`Decimal` is a string type for numeric text and PostgreSQL's three non-finite
values: `NaN`, `Infinity` and `-Infinity`. Sums and averages return a decimal or
null. Enums with numeric-looking labels still accept only their declared
strings.

<details>
<summary>Which inputs pass numeric validation?</summary>

Decimal inputs accept strings so request data can pass through directly.
Symmetria validates the text before sending a write, filter, arithmetic operand
or prepared parameter.

- A sign, fraction, exponent and surrounding spaces are allowed. Examples:
  `"12.50"`, `"-.5"` and `"1e3"`.
- Non-finite values are case-insensitive. The spelling `inf` works too.
- Empty strings, letters and a comma as decimal separator fail. The newer forms
  `0x1F` and `1_000` are rejected because PostgreSQL 14 and 15 cannot read them.

Integer inputs must fit the column. Arithmetic operands use the integer range.
Fractional inputs, such as multiplying an integer quantity by 1.5, fail on both
drivers before the query is sent. See
[when errors surface](#when-errors-surface).

</details>

**JSON null.** The column decides what JavaScript null means when you write it
or set a default:

| Column                              | What PostgreSQL stores  |
| ----------------------------------- | ----------------------- |
| Required JSON allowing a null value | The JSON literal `null` |
| Nullable JSON                       | SQL NULL                |

A nullable column can also contain JSON null, for example after a SQL copy from
a JSON path. Both representations read back as null and follow the same
[comparison rules](#missing-keys-and-json-null).

JSON has no representation for non-finite numbers. Symmetria rejects them at any
depth in a document, path value or parameter instead of silently substituting
null as `JSON.stringify` would. A `bigint` has no JSON form either and is
rejected the same way, with the column and the key it sits under; write it as a
number or as a string. A top-level `toJSON()` must return a value that
serializes to a JSON document; returning `undefined` fails the write.

Defaults are checked like writes when you build the schema. A function, a
fractional integer, an invalid JSON number or null for a required non-JSON
column throws an error naming that column.

<details>
<summary>Floating-point precision and negative zero</summary>

Both floating-point types round-trip NaN, infinities and negative zero,
including as defaults. PostgreSQL's jsonb numbers have no negative zero. A
nested object built through a CTE, derived table, distinct query or grouped read
therefore returns zero in that case.

A `real` uses the shortest decimal that preserves its single-precision value.
You get `0.1` rather than `0.10000000149011612`. The same applies to
`searchRank()`.

</details>

<details>
<summary>Time zones, historical dates and driver limits</summary>

Both drivers treat a timestamp without a time zone as UTC, as do Prisma, Drizzle
and Rails. Process and server time zones do not change the result. Both
timestamp types send dates as UTC ISO text, preserving historical instants even
where local offsets included seconds, as in Kyiv before 1924.

The default of `timestamp.now` does follow the session's time zone. It is
`DEFAULT now()`, which PostgreSQL fills in by converting the current time to the
session's zone, so a row inserted under `America/New_York` gets a time five
hours behind the UTC time the column is read as. Declare the column as
`timestamptz.now`, or keep the database's time zone at UTC
(`ALTER DATABASE … SET timezone = 'UTC'`). `now()` written as a value
(`insert({ startsAt: now() })`) is not affected: it is sent as the time in UTC.

A `timestamptz` column compared with a `timestamp` column, or copied into one,
is converted at UTC as well (see
[current time and intervals](#current-time-and-intervals)). What still follows
the session's time zone is SQL you write by hand, a CHECK that compares the two
types, and a `date` beside a timestamp.

Both drivers support BC years and years beyond 9999. Date defaults follow the
same rules. An invalid JavaScript Date fails before execution. Reading an
infinite timestamp throws because JavaScript has no corresponding Date.

Calendar dates have no time-zone shift. The pg adapter reads dates and intervals
as text. Bun.SQL first converts a date to a JavaScript Date, whose range ends on
275760-09-13. Read later dates as text or use the pg adapter.

</details>

### Validate JSON and define custom types

`jsonb(schema)` accepts [Standard Schema](https://standardschema.dev) validators
such as Zod, Valibot and ArkType. The database stores the **input**. A read
returns the validated **output**. When serialization changes the input, for
example through `toJSON()`, both the original and the serialized document must
pass validation.

For example, this schema accepts a timestamp string and returns a Date:

```ts
import { z } from "zod";
import { jsonb } from "symmetria";

const payload = jsonb(
  z.object({
    at: z.string().transform((text) => new Date(text)),
  }),
);
```

| Operation                   | Which form to use                                                                                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Insert, update or upsert    | Plain JSON such as `{ at: "2026-11-09T10:00:00Z" }`. Validation is synchronous. Invalid input reports the issue paths.                                      |
| Read the whole field        | The output has a Date in `at`. Invalid stored data fails the read. Writing this output straight back fails because the input expects a string.              |
| Filter or supply a fallback | Use the input form. Comparisons, list membership, containment, prepared parameters and `coalesce` operate on stored JSON, including through joins and CTEs. |
| Read inside a field         | `event.payload.path("at")` returns the stored string.                                                                                                       |

**Whole elements versus paths.** Reading a whole element of a validated array
with `log.history.path(0)` runs the schema, just like reading the column. Going
one level deeper with `path(0, "at")` returns the string. Comparison values
still use the input type.

A JSON `null` in a validated field or array element goes through the schema. SQL
NULL and a missing array element read as `null`. For example, if the schema
converts `null` to `"nil"`, the first element of `[null]` reads as `"nil"` and
the missing second element reads as `null`. This also works for plain columns
nested in an object in a CTE or derived table. If an intermediate query has
already combined the two nulls into a single JSON value (for example in a
recursive CTE or a custom SQL expression), select the validated column
separately to retain the distinction.

This distinction also applies to a nested object returned through a relation,
selected query or CTE. For example, `audit.path("entry")` reads the validated
field, while `audit.path("entry", "at")` reads inside the stored JSON.

For native PostgreSQL arrays, use the column's `.array` modifier. For example,
`text.array` returns an array of strings. See [Arrays](#arrays) and
[full-text search](#full-text-search).

**Custom types.** Define a conversion with `customType` and an encoder and
decoder. The runtime recognizes PostgreSQL aliases, including `int8` for bigint,
`dec` for decimal and `_int8` for a bigint array. In nested results, batches and
aggregates it preserves the same precision as the built-in column builder.

For a domain, name the underlying type. This example keeps decimal digits as
text even in a nested result:

```ts
import { customType, type Decimal } from "symmetria";

const amount = customType<Decimal>("amount", { base: "numeric(30,10)" });
```

<details>
<summary>How the base type affects encoding and comparisons</summary>

The base controls conversion, not the SQL column declaration. A timestamp with
time zone as the base produces JavaScript dates. If you supply codecs, `decode`
receives the base type's value and `encode` returns input for the base type.

PostgreSQL compares a domain column with a value of its underlying type. The
comparison value is not rounded to the domain precision or checked against its
constraints first. A `citext` column with a text base still compares without
regard to case, and an enum still follows its own order.

Array containment and overlap are different: an array of a domain requires
another array of the same domain, so the input elements take the domain type.

</details>

**Branded IDs.** A `uuid.v4.brand("UserId")` column passes its TypeScript brand
to foreign keys. Name the type with `Branded<string, "UserId">`. The database
still stores an ordinary UUID.

**Custom executors.** Pass an `executor` to the schema options. Return
`{ rows, affectedRows }`, a node-postgres result with `rowCount`, or a row array
with a `count` property, as returned by Bun.SQL and postgres.js.

A plain array works when its length gives the affected row count. A write
without `returning()` provides no rows to count, so returning a plain array
causes an error **after the write ran**. Return the affected count explicitly.

JSON parameters use serialized text with explicit SQL casts. Selected aliases
identify result keys. Call `await db.$close()` to close a configured driver's
pool.

### When errors surface

**While building the query**, Symmetria checks its structure. Unknown fields and
relations, conflicting CTE names, invalid options and invalid conflict columns
throw here. So do arithmetic on an untyped SQL template and enum mappings that
mix incompatible literal types.

Code written in another library's form throws here too, with a message that
shows what to write: a JavaScript operator on a column (`views > 10`,
`name + "!"`), `String(column)` or a column in a template string, a condition
that a filter callback loses to `&&`, to `!` or to a missing `return`, an
operator object in a `where` object, and methods such as `findMany()` or
`db.select()`.

An aggregate beside a plain column without a `groupBy` is reported one step
later, when the query is run, compiled with `toSQL()` or `prepare()`, or
embedded in another query, because a later call may still add the `groupBy`.

**At compilation**, an update or deletion needs a filter or an explicit
`.all()`. A filter that disappears when optional values are missing can
otherwise write the entire table. Prepared writes repeat this check on each
execution. See [whole-table writes](#whole-table-writes).

**Input errors reject the promise at execution.** When you await a query or call
a method such as `execute()` or `one()`, Symmetria checks the values before it
sends a statement. This applies to both reads and writes.

| Check         | Examples of invalid input                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Required data | A missing required field, null in a non-nullable column or an update with no values                                     |
| Numbers       | Fractional or out-of-range integers, including arithmetic operands; unsafe numbers for bigint; non-numeric decimal text |
| Data formats  | An invalid date, a NULL array element or input rejected by a JSON schema or custom codec                                |
| Keys          | A null lookup key or duplicate conflict keys in an upsert                                                               |

PostgreSQL itself checks unknown enum labels when the statement runs.

A value its column cannot take is a [`ValueError`](#error-classes) that names
the table and the column, in a write, a filter or a lookup key alike. That
includes an object or an array given for a column that holds one value, and for
a prepared parameter.

So `insert(body).catch(handle)` and `try { await … } catch` see every value
error the same way, and building a query never throws because of its values.

`toSQL()` returns SQL rather than a promise, so it throws value errors directly,
as does `prepare()` for values fixed in the query; parameters of a prepared
query and `$scope()` values are checked at every execution. Messages and codes
are the same in every case.

**What if you await the same read twice?** It depends on what you stored.

| Value you keep                                                    | When it runs                                                 | What the next await does                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------- |
| A query or write builder                                          | Each time you await it or call `then`, `catch` or `finally`  | Runs the statement again.                 |
| A single-result read, such as `get()`, `one()` or `count()`       | The first time something awaits or subscribes to the promise | Reuses the result, including a rejection. |
| The promise from `execute()`, `inspect()` or a prepared execution | When you call the method                                     | Reuses the result.                        |

```ts
const query = db.posts({ where: { state: "published" } });
const count = query.count();

await count; // Runs the count.
await count; // Shares the first result.
await query; // Reads the posts.
await query; // Reads them again.
```

The single-result rule also covers `find`, `maybeOne`, `first`, existence
checks, aggregates, cursor pages and batches. A lazy read that nobody awaits or
subscribes to never runs. `Promise.all()` starts lazy operations in array order.

<details>
<summary>Promise identity and request context</summary>

Query and write builders fit where TypeScript expects a promise, but
`instanceof Promise` is false. `Object.prototype.toString` identifies them as
`SymmetriaQuery` or `SymmetriaWrite`. Single-result reads return real promises.

A read keeps the asynchronous context in which you created it. That includes
scope callbacks reading `AsyncLocalStorage`, the profiler's request and the
tracer's span, even if you await the read elsewhere.

</details>

What the awaiting code holds counts where it awaits: a read of a transaction
awaited inside one of its savepoints is refused like any query through the
parent, and one through the database awaited where transactions hold every
connection is refused as well, instead of waiting forever.

Inside a `$batch()` callback a read joins the batch when it is made, also when
the callback wraps it (`Promise.all`, an async helper).

### Error classes

```ts
import { UniqueViolation, ValueError } from "symmetria";

try {
  await db.users.insert({ name: "Ada" });
} catch (error) {
  if (error instanceof UniqueViolation) {
    console.log("Already taken:", error.columns); // ["name"]
    console.log(error.constraint); // "users_name_key"
  } else if (error instanceof ValueError) {
    console.log(error.table, error.column, error.problem);
  } else {
    throw error;
  }
}
```

**Application errors** extend `SymmetriaError`. Each has a stable code, and each
of the classes below identifies the table.

| Error                       | What happened                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `NotFoundError`             | A required lookup, `one()` or a nested `connect` found no row. Its code is `SYMMETRIA_RECORD_NOT_FOUND`. |
| `TooManyRowsError`          | A read that expected at most one row found more.                                                         |
| `OutOfScopeError`           | A write would violate the active scope.                                                                  |
| `DuplicateConflictKeyError` | An upsert supplied the same conflict key more than once.                                                 |
| `ValueError`                | A value cannot be stored or compared in its column. Its code is `SYMMETRIA_INVALID_VALUE`.               |

A plain `SymmetriaError` with the code `SYMMETRIA_EXECUTOR_RESULT` means a
custom executor did not return a statement's result: `count()` received no row,
or a write's result does not say how many rows it changed.

A `ValueError` is raised before any SQL is sent. `table` and `column` are the
schema's keys, and the message ends with them:
`integer values are integers from -2147483648 to 2147483647, received 1.5 (column "posts.stock")`.
A value that belongs to no column, such as one compared with an expression, has
neither. `problem` says what is wrong:

| `problem`   | The value                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `null`      | `null` for a column that takes none                                                                                     |
| `missing`   | A required column that the insert leaves out                                                                            |
| `invalid`   | A value the column's type cannot hold: `1.5` for an integer, an object for a number, a document its JSON schema rejects |
| `generated` | A value for a column PostgreSQL generates                                                                               |
| `default`   | `defaultValue` for a column that has no default                                                                         |
| `empty`     | An update that sets nothing                                                                                             |

**Database errors** from the built-in adapters extend `QueryError`. PostgreSQL's
SQLSTATE code determines the subclass. Unmapped codes give you a plain
`QueryError`.

| PostgreSQL reported                             | Error class                                                |
| ----------------------------------------------- | ---------------------------------------------------------- |
| Duplicate or missing referenced key             | `UniqueViolation`, `ForeignKeyViolation`                   |
| A null, check or exclusion constraint violation | `NotNullViolation`, `CheckViolation`, `ExclusionViolation` |
| A concurrency conflict                          | `SerializationFailure`, `DeadlockDetected`                 |
| A failed connection or interrupted session      | `ConnectionError`                                          |

<details>
<summary>Which server and network errors count as connection failures?</summary>

A `ConnectionError` has kind `"connection"`. Look at its SQLSTATE to distinguish
these cases:

- **Class 08:** a connection exception. This includes protocol errors (08P01),
  such as binding the wrong number of values.
- **57P01–57P05:** PostgreSQL refused or ended the session, for example during
  shutdown or after an administrator terminated the backend.
- **25P03 and 25P04:** a session timeout.
- **53300:** the server had no free connection slot. A later attempt may
  succeed.
- **Socket failure without a server code:** a dropped connection such as
  `ECONNRESET` or `EPIPE` reports 08006. Failure to open it reports 08001.

</details>

Both drivers expose `kind` and `sqlState`. If PostgreSQL supplies them, the
error also includes the table, column, constraint and detail.

**The statement.** `sql` is the text of the statement that failed, with `$1`
placeholders, and `parameters` the values it was sent with. `parameters` is not
enumerable: `JSON.stringify(error)` and a logger that copies an error's own
properties print the SQL and leave the values out. Read `error.parameters` when
you want them.

**The columns of a violated constraint.** `UniqueViolation`,
`ForeignKeyViolation`, `NotNullViolation` and `CheckViolation` carry `columns`:
the schema's keys of the columns the constraint is declared on, `["email"]` or
`["tenantId", "slug"]`, so a form can mark the field without parsing a
constraint name. It is `undefined` for a constraint the schema does not declare,
for an index on an expression and for a constraint of another table than the one
the statement wrote.

The driver's own error is its `cause`, and that error's fields (`code`, `errno`,
`hint`, …) are copied onto it, so `sqlState(error)` and `databaseError(error)`
read it as before. A custom driver or executor throws whatever it throws;
`databaseError()` describes those too.

**Stacks lead to your code.** PostgreSQL's answer arrives in a callback of the
event loop, so a database error is created where no application function is
running. Symmetria puts the frames of the code that ran the query back into
`error.stack`, for reads and writes:

```text
UniqueViolation: duplicate key value violates unique constraint "users_email_key"
    …
    at async createUser (src/users.ts:11:38)
    at async handler (src/routes.ts:12:35)
```

| Runtime | How the frames are found                                                                    | Cost                                   |
| ------- | ------------------------------------------------------------------------------------------- | -------------------------------------- |
| Node.js | From the functions that `await` the query, read only when an error occurs.                  | Nothing until a query fails.           |
| Bun     | The place each query is made is recorded, because Bun cannot follow the `await` of a query. | A fraction of a microsecond per query. |

Recording is on under Bun and off under Node.js. `callSites(true)`,
`callSites(false)` and `callSites("auto")` from `symmetria` set it, and so does
`SYMMETRIA_CALL_SITES=1` or `0` in the environment; `callSites()` returns the
setting in effect.

Under Bun, a query that is built in one function and awaited in another leads to
where it was built, and inside `$transaction()` the frames start at the
transaction callback. Errors of `search.reindex()`, `search.missing()` and
`inspect()` keep the driver's stack.

### PostgreSQL adapters

```ts
import { postgres } from "symmetria/pg"; // Node.js or Bun; install pg (no @types/pg needed)
// import { postgres } from "symmetria/bun"; // Bun's built-in SQL pool

const driver = postgres({ url: process.env.DATABASE_URL!, max: 10 });
const db = createDatabase({ schema: appSchema, driver });
```

`symmetria/driver` re-exports `symmetria/pg`. Both adapters compile the same
PostgreSQL SQL and normalize execution results to `{ rows, affectedRows }`.

The `pg` adapter accepts `pg.PoolConfig` options plus `url` and `profiler`; its
type declarations describe those options themselves, so TypeScript projects need
no `@types/pg`. The Bun adapter accepts Bun SQL PostgreSQL options plus
`profiler`. Both preserve bigint and numeric values.

The `pg` adapter installs parsers per pool, leaving global node-postgres
configuration untouched, and sets the output settings its parsers rely on for
every new connection (`DateStyle` ISO, `IntervalStyle` postgres, `bytea_output`
hex, `extra_float_digits` 1), so a database or role that prints dates,
intervals, binary values or doubles another way still reads correctly.

`bytea` inside nested results is also read in the `escape` form on either
adapter.

#### Prepared statements on pg

`postgres({ url, prepare: true })` on the `pg` adapter sends every read and
write that has values as a named prepared statement, which PostgreSQL parses
once per connection instead of on every call: on a local database a point read
took 15% less time and a list with a JOIN 27% less, a nested read 6%.

A statement without values is named as well when its text is one command: it
holds no `;` and no `$1`-style placeholder. That covers a list without filters
and an unfiltered `count()`. Other texts without values, such as several
commands sent through `driver.execute()`, go unnamed as before.

It is off unless set, for three reasons that are PostgreSQL's own. A connection
pooler in transaction mode must support prepared statements (PgBouncer 1.21+
with `max_prepared_statements`).

After several executions PostgreSQL may switch a prepared statement to one
general plan for all values, which is usually as good and occasionally much
worse than a plan made for each value (`plan_cache_mode = force_custom_plan`
keeps the latter).

And when a migration changes the type of a column a prepared statement reads,
PostgreSQL refuses the statement with "cached plan must not change result type":
outside a transaction the adapter prepares it again under a new name and runs
it, so the call succeeds; inside one the error has already aborted the
transaction, so that one transaction fails and the next one prepares the
statement again.

A statement that binds a value to the retyped column, in a filter or a write, is
another matter: on a connection that prepared it, PostgreSQL keeps the
parameter's old type, so a value only the new type holds is refused there
(`out of range for type integer`, `operator does not exist`) until the
connection is replaced.

Restart the application, or close its pool, after a migration that changes a
column's type.

A connection holds at most 500 prepared statements, with or without values. Once
500 texts have a name, a text the pool has not seen (an IN list or a literal
limit of another length, the next OFFSET page) is sent unnamed, so a one-off
statement costs what it costs without `prepare`. When the same text comes a
second time it takes the name of one of the statements that have gone unused the
longest, and each connection closes that one. A statement that keeps running is
therefore prepared from its second run, however many one-off texts came before
it.

#### Prepared statements on Bun

Bun's pool prepares statements by default and turns it off with
`prepare: false`.

Bun sends most values in binary, so text settings rarely matter. If your
database or role changes output formats, pass the expected defaults when you
create the pool:

```ts
import { postgres } from "symmetria/bun";

const driver = postgres({
  url,
  connection: {
    IntervalStyle: "postgres",
    extra_float_digits: 1,
    bytea_output: "hex",
  },
});
```

Bun has no hook to run SET statements on each new connection. A connection
pooler must allow these startup parameters, so the adapter only sends them when
you ask for them.

Bun.SQL cannot read a `bytea` column in the `escape` form; the query fails with
an error that names this option.

A number, a bigint or a boolean given where a text column is compared in a
filter (`code.is(42)`, `in()`, `between()`, in code that bypasses the types or
with a value from `JSON.parse`) is sent as its text, `"42"`, on both drivers.
Bun.SQL would otherwise send it as a number and PostgreSQL would refuse
`text = integer`, while node-postgres found the row. A `customType()` column is
not touched: its encoder decides. A lookup by key (`find()`, `by.<key>()`,
`get()`) takes the value as given, so pass the key as the string it is.

Transactions and nested savepoints reserve a single connection, and its
operations run one at a time in the order they start on both drivers. Use
`driver.session(async session => { ... })` for connection-local settings,
temporary tables and advisory locks across statements.

A session provides `execute`, `transaction` and `cancel`; cancellation uses a
separate connection and works with a one-connection application pool. A
session's connection is closed afterwards, so its settings, locks and temporary
tables never reach other queries; a transaction it left open is discarded with
it.

**A rolled-back transaction is an error.** After a failed statement aborts a
transaction, PostgreSQL may answer COMMIT with ROLLBACK and no error. Both
adapters report “the transaction was rolled back, not committed”.

This applies to `$transaction` and to a single commit sent through a session.
The check recognizes `END`, `COMMIT WORK` and `COMMIT AND CHAIN`, regardless of
case, comments or surrounding empty statements such as `;COMMIT;;`.

Two statements sent as one text are not checked. Settings every connection needs
belong in the connection options, such as `?options=-c search_path=app` in the
URL, not in a `SET` on the pool. Await every operation before returning from
transaction/session callbacks. Their handles expire afterwards.

#### Close the connection pool

`driver.close()` rejects new work, ends the transactions of open `stream()`
loops (see [Streaming rows](#streaming-rows)), drains already accepted queries,
transactions and sessions, then closes the pools. Repeated close calls share the
same promise.

A close started by code that runs inside a transaction or session of the same
driver that is still open is refused ("close() was called inside a transaction()
of the same driver that is still open, and is refused: …"), and the pool stays
open; `$close()` inside `$transaction()` has the same rule.

Awaited there, the close would wait for the callback that awaits it, and nothing
tells an awaited close from one that is only started: a close the callback does
not await is refused too, and so is one called from a timer or a signal handler
that was set inside the transaction or session and fires while it is open.

Close the driver after the transaction or session has ended, and set shutdown
timers and handlers outside them.

`db.$close()` asks the driver before it closes anything: where the driver would
refuse, `$close()` rejects with the driver's refusal, calls no `close()` and
ends no stream, also when the database was given a wrapper that spreads the
driver (`{ ...driver, close }`), `traced()` or a driver with a profiler.

A driver object that does not carry the driver's own members along is closed
unasked: the refusal then comes from its `close()`, after the database's open
streams were ended. Ordinary SQL errors preserve healthy connections; a
connection that was lost or ended by the server, even in the middle of a query,
is discarded so the next query gets a fresh one.

So is a connection on which a statement failed without the server's answer, such
as one that ran longer than node-postgres's `query_timeout`: the statement may
still run, `BEGIN` and `COMMIT` included, so the connection is closed instead of
going back to the pool, after a `ROLLBACK` where one can still be sent.

A pooled connection whose `BEGIN` the server refuses, because a `BEGIN` sent as
plain SQL had left it inside a transaction block or the server has ended its
session, is closed too, so the next transaction gets another one; inside
`driver.session()` a refused `BEGIN` changes nothing, and a transaction the
session opened by hand stays as it was.

All schema and query APIs also support custom PostgreSQL executors.

#### Transaction pooling (PgBouncer)

Behind a pooler in transaction mode (PgBouncer `pool_mode = transaction`, and
the transaction-mode ports of hosted poolers), each transaction and each
statement outside one may run on a different server connection, and other
clients use the same server connections in between.

Queries, prepared queries, transactions, savepoints, scoped databases and nested
writes work on both adapters. A stream also works because it reads inside a
transaction.

| Adapter       | Setting for transaction pooling                                                               |
| ------------- | --------------------------------------------------------------------------------------------- |
| Bun.SQL       | Use `postgres({ url, prepare: false })` unless the pooler tracks named statements.            |
| node-postgres | The default sends unnamed statements. Only enable `prepare: true` if the pooler tracks names. |

Without tracking, a named statement can reach a server where another client
already used that name. PostgreSQL can reject the duplicate or bind values to
the other statement. PgBouncer 1.21 and later can track names when
`max_prepared_statements` is positive. The default has been 200 since 1.22.

**Connection settings.** A SET outside a transaction can affect the next client
to use the connection. Use SET LOCAL inside a transaction instead.

For a fixed search path, set it on the role and omit it from the URL:

```sql
ALTER ROLE app SET search_path = app;
```

PgBouncer forwards startup options only for parameters it tracks. To set the
search path via the URL you need `track_extra_parameters = search_path` and
PostgreSQL 18 or later. Earlier versions do not report it to PgBouncer.
Unsupported `-c` options fail at connection time.

`driver.session()` cannot pin a server connection there: each of its statements
may run on a different one, so session settings, temporary tables and session
advisory locks (`pg_advisory_lock`) do not carry over to the next statement and
can be left behind for other clients.

`session.cancel()` cancels by process ID and may stop another client's
statement. Use `$transaction` with `pg_advisory_xact_lock` and `SET LOCAL`
instead, or connect directly for work that needs a session. Kit migrations
detect such a connection (see
[execution modes](#execution-modes-timeouts-and-plans)).

## Arrays

```ts
const posts = table({
  id: int.auto,
  title: text,
  tags: text.array,
  scores: bigint.array.nullable,
});
const db = createDatabase({
  schema: schema({ posts }),
  driver: postgres({ url: process.env.DATABASE_URL! }),
});

db.posts(
  (post) => ({
    id: post.id,
    tagCount: post.tags.length(), // cardinality("posts"."tags")
  }),
  { where: (post) => post.tags.has("sql") }, // $1 = ANY("posts"."tags")
);
db.posts(
  (post) => ({
    id: post.id,
  }),
  { where: (post) => post.tags.contains(["bun", "sql"]) },
); // @>
db.posts(
  (post) => ({
    id: post.id,
  }),
  { where: (post) => post.tags.overlaps(["bun", "deno"]) },
); // &&
```

Array parameters are sent as PostgreSQL array literals with an explicit cast;
elements use the column's codec, so `bigint[]` and `timestamptz[]` round-trip
exactly.

Array elements are non-null: `int.array` is `number[]`, and `.nullable` makes
the whole array nullable, not its elements.

PostgreSQL arrays can still hold NULL elements written outside Symmetria;
reading one throws (`integer[] value from the database contains a NULL element`)
rather than returning a value its type does not allow, and writing one fails the
write too.

`has(null)` is refused for the same reason: `NULL = ANY(array)` is never true in
PostgreSQL, whatever the arrays hold, so the filter would match no row, and
under `not()` only the rows whose array is empty. The message gives the SQL that
does find such arrays,
``sql`array_position(${post.scores}, NULL) IS NOT NULL` ``. On a `jsonb` array
`has(null)` finds the arrays that hold the JSON document `null`.

Drop them in SQL where such data exists, for example
``sql.of(bigint.array)`array_remove(${post.scores}, NULL)` ``. `jsonb` arrays
are the exception: an explicit `null` element is the JSON document `null`,
checked by the element schema if there is one. A gap in the array is invalid.
Earlier versions wrote a SQL NULL element instead. If existing elements were
intended as JSON null, `array_replace(docs, NULL, 'null'::jsonb)` converts them
so `contains([null])` and `overlaps([null])` can match them.

An array column has one dimension. Symmetria rejects additional dimensions on
write and read (`multidimensional arrays are not supported`). A JSON document
can itself be an array, as can the input to a custom codec that writes one
scalar per element.

## Full-text search

To find posts containing the words “bun” and “sql”, search the title and body
together. The title gets a higher weight, so a title match contributes more to
the score. This example uses the built-in PostgreSQL text search functions and
can print its SQL offline.

```ts
import {
  schema,
  table,
  int,
  text,
  tsvector,
  index,
  searchDocument,
} from "symmetria";

const posts = table({
  id: int.auto,
  title: text,
  body: text.nullable,
  document: tsvector.nullable, // optional stored vector
}).indexes((post) => ({
  // Use the same expression in the index and the query.
  search: index(
    searchDocument({ A: post.title, B: post.body }, { language: "english" }),
  ).using("gin"),
}));

const db = schema({ posts });
const query = db.posts(
  (post) => {
    const document = searchDocument(
      { A: post.title, B: post.body },
      { language: "english" },
    );

    return {
      title: post.title,
      relevance: document.searchRank("bun sql", {
        weights: [0.1, 0.2, 0.4, 1],
        normalization: 32,
      }),
      snippet: post.body.searchHeadline("bun sql", {
        language: "english",
        startSel: "<b>",
        stopSel: "</b>",
        maxWords: 20,
      }),
    };
  },
  {
    where: (post) =>
      searchDocument(
        { A: post.title, B: post.body },
        { language: "english" },
      ).search("bun sql"),
    orderBy: (_post, { selected }) => selected.relevance.descending,
  },
);

console.log(query.toSQL());
```

### Match words and phrases

Compare “Typed SQL” with “SQL typed”. Both contain the same two words, but only
the first matches the phrase “typed SQL”.

<!-- explore:search -->

`text.search(query, options)` compiles to
`to_tsvector(language, column) @@ <parser>(language, query)` and `searchRank()`
to `ts_rank(...)`; the configuration defaults to `"simple"`. A `tsvector` column
is matched and ranked as it is, without `to_tsvector()`.

| Mode                  | What the input means                                | Example                                                                             |
| --------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `websearch` (default) | Quoted phrases, alternatives with OR and exclusions | `SQL -typed` excludes titles containing “typed”.                                    |
| `plain`               | All words must match, in any order.                 | `typed SQL` matches both titles.                                                    |
| `phrase`              | Words must appear in sequence.                      | `typed SQL` matches only the first title.                                           |
| `raw`                 | PostgreSQL's `to_tsquery` syntax                    | `post:*` matches a prefix. Invalid syntax raises an error, so validate input first. |

**Search several fields together.** `searchDocument` accepts one column, an
array of columns or a map of weights from A to D. A query uses the document's
language unless you override it.

<details>
<summary>How document fields and custom types become searchable text</summary>

Symmetria uses `coalesce` to replace a missing part with an empty string, or an
empty object for JSON. It casts known non-text types such as enums, UUIDs,
numbers, dates and arrays to text. PostgreSQL applies each part's weight with
`setweight`.

For a custom type, document construction, search, ranking and highlighting use
the declared `base`. Without one Symmetria passes the value through: a domain
might already be text or JSON.

If the domain wraps a date or an extension type such as `ltree` or `hstore`, the
problem may surface only when you migrate an index or run a query. A domain over
jsonb also needs a base for document construction, though direct matching,
ranking and highlighting can read its string values.

Declare `base: "jsonb"` for a JSON domain. For an enum, use
`oneOf(…).typeName(…)`. For extension types, keep the searchable text in a text
column.

</details>

Declaring the same expression with `index(...).using("gin")` in `.indexes()`
makes the GIN index usable by the query: the index reads every part as the query
does.

Such an index cannot hold an enum, a `date`, an `interval`, `money`, a
timestamp, a range, a multirange or an array (or a `customType()` whose `base`
is one of them), whose text PostgreSQL does not count as fixed (a renamed enum
value, the session's `DateStyle`): `schema()` refuses it, and queries still
search those columns.

### Rank and highlight matches

`searchRank(query, { weights, normalization, coverDensity })` returns a number,
or `null` when the text or query column is NULL. PostgreSQL takes the weights in
D, C, B, A order. In this example the title (A) has weight `1` and the body (B)
has weight `0.4`.

Normalization `32` divides each score by itself plus one, keeping the same
order. Set `coverDensity: true` to use `ts_rank_cd()`, which also accounts for
how close the matching words are to each other.

`searchHeadline` calls PostgreSQL's `ts_headline` on the original text. It
cannot highlight a stored search vector because the vector no longer contains
the source text.

- **Markers:** `startSel` and `stopSel` surround matches.
- **Length:** `minWords`, `maxWords` and `shortWord` control excerpt boundaries.
- **Fragments:** `highlightAll`, `maxFragments` and `fragmentDelimiter` control
  how much of the document to show and how to join excerpts.

Query strings bind as parameters and work with `prepare()`.

### Store the search document

After connecting the schema above, supply a typed SQL expression for the
`document` column. TypeScript rejects a plain string.

```ts
import { sql } from "symmetria";

const title = "Typed SQL";
await db.posts.insert({
  title,
  document: sql.of(tsvector)`to_tsvector('english', ${title})`,
});
```

Keep this column current with a trigger or the write path. Alternatively, index
`searchDocument()` directly, as above, or use
[`fullText()`](#word-and-vector-indexes) to have PostgreSQL maintain a generated
column.

## Vectors (pgvector)

For a nearest-neighbour search, store each document alongside the vector
returned by your embedding model. Here `embed(content)` and `query` must come
from the same model and each contain 1,536 numbers. The query returns up to five
matches, with smaller cosine distances first.

```ts
import { schema, table, index, int, text, operatorClass } from "symmetria";
import { vector } from "symmetria/vector";

const documents = table({
  id: int.auto,
  content: text,
  embedding: vector(1536),
}).indexes((document) => ({
  embedding: index(operatorClass(document.embedding, "vector_cosine_ops"))
    .using("hnsw")
    .with({ m: 16, ef_construction: 64 }),
}));

export const appSchema = schema({ documents }, { extensions: ["vector"] });
```

After [connecting the schema](#schema-and-connection), insert a document and
compare the query vector with the stored vectors:

```ts
await db.documents.insert({ content, embedding: await embed(content) });

const matches = await db.documents(
  (doc) => ({
    content: doc.content,
    distance: doc.embedding.cosineDistance(query),
  }),
  {
    orderBy: (doc) => doc.embedding.cosineDistance(query).ascending,
    limit: 5,
  },
);
```

`vector(n)` from `symmetria/vector` declares a pgvector column; `vector()`
accepts any length, but indexes need a fixed one.

`halfvec(n)` is the same in half precision (pgvector 0.7+): half the space for
the column and its index, HNSW indexes of up to 4,000 dimensions instead of
2,000, and the `halfvec_l2_ops` / `halfvec_cosine_ops` / `halfvec_ip_ops`
operator classes.

Values, distances and parameters work the same on both. Embeddings are written
and read as plain `number[]`; the row type is the branded `Vector`, which has no
array or JSON methods.

Select a distance, filter by it or order by it. The result is a number, or
`null` when an operand is NULL.

| Method           | Operator | How to read the score                                                                         |
| ---------------- | -------- | --------------------------------------------------------------------------------------------- |
| `l2Distance`     | `<->`    | Straight-line distance. Identical vectors have distance zero.                                 |
| `cosineDistance` | `<=>`    | Zero means the same direction; two means opposite directions.                                 |
| `innerProduct`   | `<#>`    | PostgreSQL returns the negative inner product, so smaller scores mean a larger inner product. |
| `l1Distance`     | `<+>`    | Sum of absolute differences across dimensions. Requires pgvector 0.7 or later.                |

The argument is a `number[]`, another vector column or expression, or a
`prepare()` parameter declared with `vector(n)`; it binds as
`(SELECT $1::text::vector)`, so the statement reads it once.

Written as a bare cast, it would be read again for every row compared whenever
PostgreSQL plans the statement once for all values, which it may do from the
sixth run of a statement a connection keeps prepared (Bun's default): for a
vector of 1024 numbers that made a filtered search 15 to 30 times slower.

Such a plan for all values still sorts every row a `where` leaves rather than
following the vector index, about 3 µs a row; where filtered searches over many
rows matter, `postgres({ url, prepare: false })` plans each statement for its
values.

Nearest-neighbour queries are `orderBy` a distance plus `limit`, which lets HNSW
and IVFFlat indexes serve them.

An HNSW index is approximate in a way that can silently lose rows: it picks
`hnsw.ef_search` candidates (40 unless set) and applies the query's other
filters afterwards, so `limit: 100`, or a `where` that most neighbours fail,
would return fewer rows than exist.

When the first sort key is an ascending distance and the query has a `limit`,
Symmetria widens the index scan for that statement. It asks for enough rows to
cover `limit` and `offset` (up to 1,000 initially). From pgvector 0.8 the scan
can continue in distance order until enough rows pass the filters
(`hnsw.iterative_scan = strict_order`). Even then, HNSW can run out of reachable
rows, especially when many vectors are identical. For a declared HNSW index,
Symmetria retries a short page with an exact sort in the same statement, before
applying `offset`. A full page of defined distances needs no second scan.

The settings are made with `set_config(…, true)`, which lasts for the
transaction; outside `$transaction()` that is the one statement. A filter that
keeps very few rows makes the index look far, so index the filter column as
well: PostgreSQL then sorts those few rows exactly instead.

An IVFFlat index the schema declares on the column reads on past its nearest
lists in the same way (`ivfflat.iterative_scan = relaxed_order`); it then
returns rows only roughly in order, so the statement sorts the rows it got once
more, exactly. How many lists it starts with is still `ivfflat.probes`, yours to
set.

Without `limit`, ordering by distance sorts all matching rows exactly, even with
an `offset` or a second sort key. `page()` uses the same exact ordering so pages
cover every row once. Both avoid the approximate vector index, which can skip
matches even when PostgreSQL uses it for only the first sort key. `stream()`
plans its cursor to read every row (`cursor_tuple_fraction = 1`), so it returns
what `await` returns. Inside `$transaction()` the setting is back to its earlier
value once the cursor is declared.

The same rules apply when you select the distance in a CTE or derived table and
order by it outside. A distance after another sort key uses an exact sort, even
if a filter fixes that first key to a single value. `minimum()` of a distance,
`groupBy` and `distinct` also use exact distances: PostgreSQL could otherwise
use the approximate index even without an explicit `orderBy`.

Neither index stores `NULL`. A distance sort on a nullable vector column uses an
exact sort unless a filter such as `row.embedding.isNot(null)` excludes those
rows. `table.search()` supplies that filter. Cosine indexes also omit zero
vectors, which have no direction. For an ordinary `cosineDistance()` sort with a
declared cosine index, Symmetria falls back to an exact sort if the index cannot
fill the requested page with defined distances. This includes zero vectors in
their PostgreSQL order (`NaN` sorts after all finite distances in ascending
order). If repeating the scan could take a lock or run a user-provided SQL
expression twice, Symmetria uses one exact sort instead. This includes SQL
inside a join condition, a subquery or a derived table.

Window aggregates, `lead()` and `lag()` use the full input, even with a `limit`.
Window positions over a declared HNSW or IVFFlat index use an exact sort.
Sorting rows after the scan would be too late to correct their positions.
Symmetria also protects a distance expression interpolated into a `sql`
template, for example in a custom `MIN` or a window's `ORDER BY`.

`schema(defs, { extensions: ["vector"] })` records the extension in the
snapshot: generated migrations start with
`CREATE EXTENSION IF NOT EXISTS "vector" CASCADE`, `drift` reports
`missing-extension`, and removing it from the schema leaves a comment in the
migration instead of dropping the extension, since other schemas may depend on
it. `CASCADE` also creates an extension the named one requires and that is not
there yet, as `pg_search` requires `vector`; where everything is installed it
changes nothing.

## Search by words and meaning

Use `words` to match terms, `meaning` to match similar ideas, or both to rank
results in one statement. The example below uses the `pg_search` extension for
BM25 word ranking, `pgvector` for vectors and Voyage to turn text into vectors.
For word search on a standard PostgreSQL installation, use
[`fullText()`](#word-and-vector-indexes) on its own.

```ts
import { schema, table, one, many, uuid, text } from "symmetria";
import { bm25 } from "symmetria/search";
import { voyage4 } from "symmetria/voyage";

const notes = table({
  id: uuid.v4,
  title: text,
  chunks: many,
});

const chunks = table({
  id: uuid.v4,
  note: one(notes.chunks),
  owner: text,
  title: text,
  content: text,
}).search((chunk) => ({
  about: {
    words: bm25({ A: chunk.title, B: chunk.content }),
    meaning: voyage4(chunk.title, chunk.content),
  },
}));

export const appSchema = schema({ notes, chunks });
```

Connect `appSchema` as in [Schema and connection](#schema-and-connection). Given
an existing note ID, its owner and a piece of text, insert the chunk and search
only that owner's rows:

```ts
// The embedding is computed with the row.
await db.chunks.insert({ noteId, owner, title, content });

const found = await db.chunks.search(
  (chunk) => ({ content: chunk.content, note: chunk.note.title }),
  { where: { owner }, about: "where are the garage keys?", limit: 6 },
);
```

### Word and vector indexes

Choose a name other than `where`, `limit` or `candidates`: these are options of
`search()`. You can declare several searches together or call `.search()` more
than once.

The `pg_search` extension allows one BM25 index per table. To search more
columns, include them in that index or use PostgreSQL's built-in full-text
search for the other declarations. The schema rejects a second BM25 index.

| When you want to match…                                               | Declare                                | What PostgreSQL stores                                 |
| --------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------ |
| Words on a standard PostgreSQL server                                 | `words: fullText(parts, { language })` | A generated search document and a GIN index            |
| Words with more weight for rare terms and adjustments for text length | `words: bm25(parts)`                   | A BM25 index from `pg_search`                          |
| Similar ideas even when the words differ                              | `meaning: model(...columns)`           | A vector column and an HNSW cosine index from pgvector |

Supply one column, an array of columns or a weight map for word search. The
weights run from A (most important) to D (least important).

**Built-in full-text search.** The default language configuration, `"simple"`,
keeps words as written rather than reducing them to a stem. PostgreSQL updates
the hidden search document on every write, even outside Symmetria. Ranking reads
that document instead of parsing each match again.

Adding this search to an existing table computes the stored vector for every
row, so PostgreSQL rewrites the table once.

**BM25.** Load `pg_search` through `shared_preload_libraries`. The
`paradedb/paradedb` image does this when it creates a data directory. If a
different image initialized your database, set the option and restart the
server.

Two limits of the extension are worth knowing before you rely on it:

- **A JSON column is searched by its top-level strings.** A json or jsonb column
  given to `bm25()` is found by a value that is a string or a list of strings.
  Words inside an object (`{ "title": "red apple" }`) are indexed under their
  path and a question does not find them. Put such text in a column of its own,
  or use `fullText()` for it.
- **`pg_search` 0.25.5 to at least 0.26.6 can fail a filtered search with
  `bitmap intersection stream … claimed twice`.** It happens when `where` (or a
  `$scope()`) filters by a column that has an index of its own and rows of the
  table were updated since the BM25 index was built. The statement is correct,
  and the same SQL written by hand fails too. Until the extension fixes it,
  switch off the plan that fails; the search stays as fast in our checks:

  ```sql
  ALTER DATABASE app SET paradedb.enable_bitmap_intersection = off;
  ```

<details>
<summary>Which columns can each word index read?</summary>

Both accept text, variable-length character columns and case-insensitive text.
For built-in search, fixed-length characters also work, and UUIDs, decimals,
network addresses and times are read as text.

A generated column needs an expression PostgreSQL considers immutable. Built-in
search therefore rejects enums, dates, intervals, money, timestamps, ranges,
multiranges and arrays. For example, renaming an enum label or changing the date
format could change the text without a row update.

BM25 accepts text, `varchar`, `citext`, JSON, jsonb and arrays of text or
`varchar`. Other built-in types, including fixed-length strings and search
vectors, fail because the extension cannot index or search them as words.

A custom type with an explicit base must have a supported base. Without one,
Symmetria passes the type through. Embeddings can use any column; see
[how values become text](#write-and-refresh-embeddings).

</details>

**Embeddings.** The hidden, nullable column takes the name of the search. For
example, `about` with Voyage 4 stores a vector of 1,024 numbers. Whole-row reads
and `returning()` omit it. You can refer to it explicitly as `chunk.about`,
without a typed field.

With pgvector 0.7 or later, append `.half` to the model call to store two bytes
per number instead of four. That roughly halves the column and index size and
raises the index limit from 2,000 to 4,000 dimensions. Rounding can change the
order of close matches.

The extensions are recorded by the declaration itself: migrations start with
`CREATE EXTENSION IF NOT EXISTS … CASCADE` for `vector` and `pg_search` as
needed, without `extensions: [...]` in the schema options. A search by `bm25()`
alone names only `pg_search`. Migrations install `vector` first in `public`,
where `pg_search` looks for `public.vector`. If you use vector columns outside
`public`, include `public` after your own schema on the `search_path`.

Everything else is an ordinary column and ordinary indexes in the snapshot, so
`generate`, `drift` and `rollback` treat a search like any other change; `pull`
reads a full-text search back as its declaration (`words: fullText(…)`, without
the column and index it creates) and a meaning search as its vector column and
index.

### Choose an embedding model

Each module calls the service's HTTP API directly, without an extra dependency.
The number in parentheses is the length of each vector. For example, `voyage4`
represents each piece of text with 1,024 numbers.

| Module              | Ready models                                         | Any other model           | Key                                |
| ------------------- | ---------------------------------------------------- | ------------------------- | ---------------------------------- |
| `symmetria/voyage`  | `voyage4`, `voyage4Lite`, `voyage4Large` (1,024)     | `voyage(model, options)`  | `VOYAGE_API_KEY`                   |
| `symmetria/openai`  | `textEmbedding3Small`, `textEmbedding3Large` (1,536) | `openai(model, options)`  | `OPENAI_API_KEY`                   |
| `symmetria/cohere`  | `embedV4` (1,536), `embedMultilingualV3` (1,024)     | `cohere(model, options)`  | `COHERE_API_KEY`                   |
| `symmetria/google`  | `geminiEmbedding` (1,536)                            | `google(model, options)`  | `GEMINI_API_KEY`, `GOOGLE_API_KEY` |
| `symmetria/mistral` | `mistralEmbed` (1,024)                               | `mistral(model, options)` | `MISTRAL_API_KEY`                  |
| `symmetria/jina`    | `jinaV3` (1,024)                                     | `jina(model, options)`    | `JINA_API_KEY`                     |
| `symmetria/ollama`  | `ollama("bge-m3")` and other local models            | `ollama(model, { size })` | none: runs on your machine         |

`options` are `{ apiKey, size, baseUrl, timeoutMs, signal }`. `size` is the
embedding's length, which becomes the column's type; models that can shorten
their output are asked for that length, and those whose own output is longer
than the 2,000 numbers pgvector indexes (`text-embedding-3-large`,
`gemini-embedding-001`) default to 1,536.

To keep all 3,072 dimensions of the larger model, use half precision. This
standalone declaration uses the OpenAI model instead of Voyage:

```ts
import { openai } from "symmetria/openai";

const model = openai("text-embedding-3-large", { size: 3072 });
const passages = table({
  id: uuid.v4,
  content: text,
}).search((passage) => ({
  about: { meaning: model(passage.content).half },
}));
```

**Custom endpoints.** Set `baseUrl` to reach a server that implements OpenAI's
embeddings API. For Ollama, `OLLAMA_HOST` follows the same rules as the
command-line tool:

- A bare address such as `127.0.0.1` defaults to port 11434.
- A URL keeps its port, credentials and path.
- The client connects to `127.0.0.1` when the server listens on `0.0.0.0`.

Each request may take `timeoutMs` milliseconds, its answer included (60,000
unless given); a service that does not answer by then fails the write or search
with an error that names it, instead of holding it, and the transaction it runs
in, forever.

Aborting `signal` (an `AbortSignal`, such as one an application aborts at
shutdown) fails the requests under way.

A source without a module is one function,
`embedder(size, async (texts, kind) => vectors)` from `symmetria/search`, where
`kind` is `"document"` for rows and `"query"` for questions.

A model is asked only when a row is written or a question is searched, so
building the schema, generating migrations and tests with another model need no
network. The request each module sends is tested against a stand-in; only
Voyage's and Ollama's shapes were also exercised through a running application.

### Write and refresh embeddings

`insert()` and `upsert()` ask the model once for all the rows that need an
embedding, before the statement is sent. Rows created by a nested insert get
theirs as well, with one request per `INSERT` the nested write sends (rows
written alongside children are inserted one at a time); for many rows a bulk
`insert()` per table asks fewer times.

A row whose embedded column is a foreign key that a nested operation fills
(`category: { connect: "billing" }` under a search that embeds `categoryId`) is
embedded the same way, when the nested write inserts it with the key in place,
so its text holds the key.

If the nested write copies a key as a SQL expression to preserve its exact
stored value (for example, a `timestamptz` with microseconds), the row is
written without that embedding for `reindex()` to compute. A value you supply
directly, including a `customType()` value, is available to the model.

A row that brings its own (`{ ...row, about: vector }`) is written as it is.

**What the model receives.** Each column becomes one paragraph, in the order you
listed the columns in the search.

| Input                           | Text sent for embedding                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| String, including a JSON string | The contents without quotes                                                                                                         |
| Number, bigint or boolean       | JavaScript's representation, such as `1.5` or `false`                                                                               |
| PostgreSQL `real`               | The stored precision. One third becomes `0.33333334`.                                                                               |
| `Date`                          | ISO text, for example `2026-11-23T10:00:00.000Z`                                                                                    |
| Bytes                           | PostgreSQL hexadecimal notation, such as `\x0102`                                                                                   |
| Array or object                 | JSON with sorted object keys, including in JSON columns. Arrays of bytes or `real` use the same conversions as individual elements. |

For a JSON column the model reads the JSON sent to PostgreSQL, including the
result of a custom `toJSON()` method. In a `jsonb[]` column each element is a
separate JSON document.

A row whose text is empty or only spaces (as JavaScript's `\s` counts them,
no-break spaces and byte order marks included), or not known before PostgreSQL
writes it, is written without an embedding (`NULL`) for `reindex()` to compute:
a column given as a SQL expression or a column left out that has a default. An
upsert that inserts a new row embeds it just like an insert, including when you
omit a nullable source with no default.

An upsert's update list (`update: [...]`, `doUpdate(...)`) that names every
source column updates the embedding with them, whether you supplied it or the
model computed it. A `doUpdate()` callback can also copy every source directly
from its second argument (`excluded`). A list that names only some of the
sources clears the embedding, since the stored text is partly unknown. If none
of its sources are updated, the existing embedding stays in place unless
explicitly replaced. These rules apply separately to each search on the table.

Build the write with the values you want to store. A write that waits for a
model captures the row, supplied vectors and update list when you build it.
Editing those inputs later cannot change the text the model sees or the values
that go with it. For a single-statement insert or upsert, `doUpdate()`, its
`where` condition and `returning()` callbacks run once when you build the write.
Reusing it asks the model again without rebuilding those expressions.

If the model fails, the write is rejected and nothing is sent. A write the rows
already fail (a missing required column, a value its column cannot hold, an
unknown column, a chained call that cannot be made) is rejected before the model
is asked.

A nested insert checks each level's rows when that level is written, so a
mistake in a child row is found after the model answered for the rows above it.

The write is still chained as usual (`returning()`, `onConflict()`); only
`toSQL()` and `prepare()` on such a write throw, because the statement does not
exist until the embedding does.

That is any `insert()` or `upsert()` of a row whose embedded columns have text,
whatever their type (a number or a date as well as a string); a row that brings
its embedding, or whose text is empty or not known, has a `toSQL()`. Like any
write it runs each time it is awaited, asking the model again.

Inside `$transaction` it keeps the place in the transaction's order it took when
it started: the model is asked at once, and the write runs in a savepoint that
holds the connection until the model has answered, so operations started after
it wait for it (embed beforehand and pass the vectors when that matters).

As with chunked and nested inserts, a failure caught from such a write leaves
the transaction usable.

#### Reindex missing embeddings

An `UPDATE` that changes one of the embedded columns sets the embedding to
`NULL` in the same statement, because it would describe the old text; an
`UPDATE` that sets the embedding itself keeps what it sets.

If an embedding includes a foreign key with `onUpdate.cascade` or `setNull`,
PostgreSQL can change that key when the parent changes. Kit generates a trigger
on the referencing table that clears the affected embeddings in the same
operation. On an existing schema, generate and apply the migration to install
it. The migration preserves existing vectors. If earlier cascades left stale
vectors, set those embeddings to `NULL` before running `reindex()`.

The row is found by its words meanwhile. `await db.chunks.search.reindex()`
computes every missing embedding and resolves to the number of rows it embedded.
Use it after adding a search to a table that already contains data:

```ts
const missing = await db.chunks.search.missing();
if (missing > 0) {
  const updated = await db.chunks.search.reindex({ batch: 50 });
  console.log(`Embedded ${updated} rows`);
}
```

`batch: 50` sends up to 50 rows at a time and continues until the work is done.
The available options are:

- `where` narrows the work, as in any query.
- `batch` is how many rows go to the model at once and are written by one
  `UPDATE` (100 unless given).
- `order: "desc"` starts from the highest primary key instead of the lowest:
  with increasing keys (`int.auto`, `uuid.v7`) the newest rows come first.

`reindex()` reads each row's values through their codecs and builds the text as
an insert does. For `jsonb(schema)` and its arrays, it validates and embeds the
stored input, before any read transform. It uses a consistent spelling across
connections: UTC for timestamps with time zones, hex for bytes and ISO 8601 for
intervals. It compares floating-point values at full precision.

So a row gets the text an insert of the values read gets; where PostgreSQL
stores a value in its own form (a uuid's letter case, a `numeric`'s scale, an
inet's `/32`, a `Date` in a `date` column), an insert embeds the value as
written and `reindex()` the value as stored.

A row whose embedded columns are all empty, spaces, NULL or JSON `null` has
nothing to embed, so `reindex()` does not read it, and `missing()` does not
count it.

That is decided in SQL from the stored value; for a column whose codec changes
the text (an encrypted or encoded column) the stored text decides, so a row
whose stored text decodes to only spaces gets no embedding, yet stays counted
and is read again by each call.

A row whose embedded columns change while the model is answering keeps no
embedding of the old values: it is skipped and embedded by the next call. A row
that got an embedding in the meantime keeps it. `reindex()` checks `where` again
when writing, so a row that no longer matches is skipped too.

Rows are found and paged by their primary key as stored, so a key that reads in
another form (a `timestamptz` with microseconds, which a `Date` does not hold, a
`numeric` read as a number, a `customType()` that decodes) is embedded once like
any other.

`await db.chunks.search.missing({ where })` counts the embeddings `reindex()`
would compute now, which makes progress visible without SQL.

Both take an object of options or nothing. Anything else (`reindex(null)`,
`reindex(50)`, `missing("…")`) is refused with a message that lists the options,
before any row is read.

### Rank search results

`search(shape?, options)` takes the shape of any query, or none for whole rows,
and resolves to rows ordered best first:

| Option                    | Value                                                                     |
| ------------------------- | ------------------------------------------------------------------------- |
| a search's name (`about`) | A question as a string, an embedding, or `{ text, vector }`               |
| `where`                   | As in any query; applied inside each way of searching                     |
| `limit`                   | Rows to return, 10 unless given                                           |
| `candidates`              | Rows each way of searching contributes, `max(40, 4 × limit)` unless given |

A string is matched by words where the search declares them and embedded by the
model where it declares a meaning. An array is an embedding you computed
yourself, and `{ text, vector }` gives both without a call to the model. Any
word of the question may match: a question shares few words with its answer.

Give `search()` a nonzero vector whose cosine distance is defined at the
column's precision. A stored zero vector gets no rank by meaning; its row can
still match by words. If `where` joins several matching children, their parent
counts once in the ranking, in `missing()` and in each `reindex()` batch.

PostgreSQL's parser makes the words of a full-text question as it made the
document's. Each word is asked bare and, where characters surround it that the
parser keeps with it (a path's slash, a number's sign, a URL's query), also with
them, so `İstanbul`, `/etc/hosts` and `-5` find the rows that contain them.

Punctuation the parser drops (`keys?`, `(account,`) asks nothing more, and
punctuation around a word never loses a row the bare word finds. The first 64
distinct words of a question count.

A path that begins with `~`, `./` or `../` is stored in another form as the very
first word of a text than further in. A question that names such a path bare
(`~/notes.txt`, `./run.sh`) asks for both forms; one written inside quotes,
backticks or after a colon asks for the usual form only.

A database created with `LC_CTYPE 'C'` lowercases only A–Z, so `ÉCOLE` and
`école` are two words there. A question that has a word in two letter cases asks
for both (`ÉCOLE` after `école`; also `ΟΔΟΣ` beside `οδος`, whose last letter
PostgreSQL and JavaScript lowercase differently), after everything above. In any
other database the second spelling finds the rows the first finds; for a word of
several parts written twice (`wi-fi WI-FI`) the order of the rows found by it
can differ from the order one spelling gives.

Such a database also reads every other character beyond ASCII as a letter: a
no-break space, a dash or an emoji is part of the word around it, or a word of
its own. A question does not ask for those. `prix total` typed with a no-break
space finds the rows that hold `prix` or `total` as words, not the row that
holds the two joined by that space, and `🚀` alone asks for nothing. Store such
text with ordinary spaces, or create the database with a UTF-8 locale, where
PostgreSQL parts the words as the question does.

However long or repetitive a question is, the query it sends stays bounded: a
word of more than 16 runs of letters and digits is asked by its first run, and
the other spellings fit in 128 operands and 256 runs of letters and digits.

A search runs each time it is awaited (or `execute()` is called), as a query
does: a search object kept and awaited again finds rows written since and uses
the current `$scope()` tenant.

Its question is embedded once per search object and asked of the model again
only after a failure. Inside `$transaction` a search that waits for the model
keeps its place in the transaction's order, as a write that waits for an
embedding does.

With `where`, or under `$scope()`, a search by meaning first counts the rows
that pass the filter, up to 10,001.

Up to 10,000 of them are ranked exactly, one by one, which a filter on an
indexed column (a tenant, an owner, a note) makes a matter of milliseconds; more
than that use the vector index. If it runs out before finding `candidates`
matches, the statement retries with an exact sort. It assigns positions to the
final candidates after excluding zero vectors. An empty question finds nothing
and asks no model.

Each way of searching is a ranked list of primary keys in a CTE, limited to
`candidates`; several lists are merged by reciprocal rank fusion, where a row
scores `1 / (60 + its place)` in every list that has it, and the table is joined
to the result.

It is one statement, it runs under `$scope()` and inside `$transaction` like any
query, and `await search.toSQL()` shows it. The table needs a single-column
primary key.

If the model fails at search time and the search also declares words, the rows
are found by words alone and the result says so: `rows.partial` is
`{ search: "about", error }`. A search that has only a meaning rejects instead.
An answer with missing components, the wrong number of vectors, a zero vector or
numbers too large or small for cosine distance counts as a model failure.

### Change an existing search

Stored embeddings describe the text of the declared columns as the declared
model reads it, so migrations follow both:

- A model replaced by one of another length changes the column's type
  (`vector(1024)` to `vector(1536)`). No stored embedding can be converted, so
  the migration empties the column (`USING NULL`).
- Another model of the same length (by its name, the `name` of `embedder()`), or
  other columns (`voyage4(chunk.content)` becoming
  `voyage4(chunk.title, chunk.content)`), keeps the type, and the migration
  empties the column with `UPDATE … SET about = NULL`. A renamed column is the
  same text and changes nothing.
- `.half` added or removed converts the stored embeddings in place
  (`USING about::halfvec(1024)`) and builds the index again with
  `halfvec_cosine_ops` or `vector_cosine_ops`; nothing has to be embedded again.

Emptying a column is reported as destructive: `generate` refuses it without
`--allow-destructive`, and `reindex()` computes the embeddings again after the
migration. Snapshots written by releases before 3.3.0 did not record the model
and the columns.

The first `generate` after the upgrade records them: when the schema needs no
other change it writes a migration without SQL (both files hold a
`-- symmetria:` comment that says so; applying it changes nothing in the
database), and `diff` announces it.

Every change after that is noticed. A change made before that record was saved,
such as a new model in the same step as the upgrade, is not noticed; clear the
column by hand once.

Changing the parts of `words: fullText(...)` changes the expression of its
stored column, which PostgreSQL can only compute again: the migration drops and
adds the column, which rewrites the table and builds every index on it again,
the vector index included.

The same happens when a column it reads changes its type, also to a wider one,
which PostgreSQL refuses under a stored column. `generate` and `lint` say so in
both cases; on a large table run such a migration in a quiet hour. A renamed
column changes nothing in the table, and `lint` reports nothing for it.

A search by `words: bm25(...)` keeps the names of its columns inside the
pg_search index.

A migration that renames one of them, or the table's key column, drops the index
before the rename and creates it again after it (`lint`: an index build that
blocks writes); with the old names every search would fail, and after a renamed
key every read and write of the table. Renaming any other column of the table is
the single `RENAME COLUMN`.

Not included: a search inside a nested relation (`note.chunks.search(...)`) and
inside `$batch()`.

## better-auth

```ts
import { betterAuth } from "better-auth";
import { symmetriaAdapter } from "symmetria/better-auth";

export const auth = betterAuth({
  database: symmetriaAdapter(db),
  emailAndPassword: { enabled: true },
});
```

`symmetria/better-auth` is a [better-auth](https://better-auth.com) database
adapter; `better-auth` is an optional peer dependency.

The auth tables are tables of your schema, keyed and named as better-auth names
its models and fields (`user`, `session.userId`, `account`, `verification`, and
whatever its plugins add), so they are migrated by `symmetria generate`, related
to your own tables (`author: one(user)`) and queried like any other.

`npx auth generate` writes them through the adapter: a module of `table()`
declarations and `authTables`, to spread into the schema.

```ts
import { authTables, user } from "./auth-schema";

const posts = table({
  id: int.auto,
  title: text,
  author: one(user).cascade,
});
export const appSchema = schema({ ...authTables, posts });
```

| Source in better-auth            | Generated declaration                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| Dates                            | `timestamptz`                                                                           |
| IDs                              | Text generated by better-auth, including UUIDs. Serial ID generation fails at startup.  |
| Required and optional references | `one(target)` and `maybe(target)`, respectively                                         |
| Plugin tables                    | Their declared indexes come along. A single-column index becomes `.unique` or `.index`. |

References cascade on deletion unless better-auth specifies another action. “No
action” maps directly to `.onDelete.noAction`. With “set default” there is no
explicit default, so an optional reference becomes null. A required reference
uses NO ACTION.

A reference whose key does not end in `Id` keeps its SQL name and gets a `…Id`
key (`requestedBy: maybe(user).cascade.column("requested_by")` holds
`requestedById`), one to another field names it (`.by("email")`).

Field names you give better-auth (`user: { fields: { name: "full_name" } }`)
become the SQL names under either casing (`name: text.named("full_name")`,
`user: one(user).column("owner")`) while the keys stay better-auth's field
names; the adapter translates between the two, also when a name you give is
another field's key (`fields: { image: "name", name: "full_name" }`).

A model name that is not a JavaScript name keeps its key and gets an export name
(`"auth-user": authUser`); such a field name is a quoted key
(`"first-name": text.nullable`).

A field declared as a list of literals (`type: ["pro", "free"]`) is a
`oneOf("pro", "free")` enum column. Run it again after adding a plugin and
generate a migration from the difference.

`symmetriaAdapter(db, { usePlural, debugLogs })`: `usePlural` when the tables
are keyed `users`, `sessions`; `npx auth generate` then writes them so.

`db` may be a `$scope()` of the database. better-auth's transactions run inside
`db.$transaction`, a single-use row (a verification token) is taken by one
`DELETE … RETURNING` while its filter still holds, which only one of two
concurrent callers wins, a counter (`incrementOne`) changes one row while its
filter still holds and counts a NULL from 0, and a table the schema lacks is
named in the error.

Where values are compared as better-auth's SQL adapters compare them: a number
for a string field as text, a missing (`undefined`) value and an ordering
against `null` match no row, `null` in an `in` list matches nothing and makes a
`not_in` list match no row.

An enum column (a field declared as a list of literals) is compared and sorted
as text, as those adapters store it: `gt` and `sortBy` go by spelling, not by
the order of the list, and a value outside the list matches no row with `eq` and
`in` and every row that holds a value with `ne` and `not_in`; written, such a
value is PostgreSQL's to refuse.

An operator the adapter does not know is refused rather than read as equality.
An update or delete whose filter holds for every row (`not_in` an empty list) is
refused; better-auth sends no where to mean every row.

Numbers of a `bigint` field come back as numbers while they are safe integers.
Joins are left to better-auth, which reads related rows with separate queries.

## Scoped databases

For a schema whose `posts` and `comments` tables each declare `tenantId`:

```ts
const tenant = db.$scope({
  posts: (post) => post.tenantId.is(tenantId),
  comments: (comment) => comment.tenantId.is(tenantId),
});

await tenant.posts((post) => ({ id: post.id })); // WHERE "posts"."tenant_id" = $1
await tenant.users((user) => ({ posts: user.posts.count() }));
// If post 7 belongs to this tenant, moving it outside the scope rejects
// with SYMMETRIA_OUT_OF_SCOPE.
await tenant.posts.byId(7).update({ tenantId: otherTenantId });
```

Scope callbacks, UPDATE values and RETURNING callbacks see the table's columns
only; a relation path there is reported as such. Filter through relations in
`where()`, which checks related rows with `EXISTS`.

`$scope()` returns a database with the same type whose reads, updates and
deletes of the scoped tables carry the predicate: root queries, `byId()`, unique
lookups, shape projections, relation paths, explicit joins (in `ON`), nested
collections and quantifiers.

A scoped table keeps its scope when it is joined into a query of another
database: `db.posts((post, { innerJoin }) => … innerJoin(tenant.users, …))`
reads only the tenant's users, and a narrower
`tenant.$scope({ users: … }).users` joined into a `tenant` query adds its own
condition.

A join source is a table, its alias or a derived table (`query.as("name")`); a
query with its own fields or options (`where`, `limit`) is refused there, since
a JOIN of its table would drop them.

`$scope()` takes an object whose properties are the callbacks: a plain object,
or a class instance whose methods are named after the tables (called with the
instance as `this`); inherited and non-enumerable properties count.

A `Map`, a `Set`, an array, a function, a promise or no argument at all is
refused, as is a key that names no table (a class instance's own fields other
than functions may hold data for its methods).

A scope must restrict rows: a callback whose result holds for every row is
refused, whether `$scope()` runs it or a later execution does.

The optional-filter idiom of `where` lists,
`(post) => and(tenant && post.tenantId.is(tenant))`, renders `TRUE` without a
tenant, so the reads and writes of such a database reject with
`the $scope() filter of "posts" holds for every row` instead of reaching every
tenant's rows.

Scopes use the same [whole-table filter check](#whole-table-writes) as updates
and deletes. It recognizes, for example:

- An empty AND group or a condition joined to its opposite with OR.
- A not-null check on a column that cannot be null.
- A pattern of just `%` on a required column, including UUIDs, dates, timestamps
  and enums.

Wrapping one of these conditions alone in a boolean SQL template still triggers
the check.

It looks for these forms and is no proof: a column inside arithmetic
(`post.views.plus(1)`) or inside other SQL of a template
(``sql`lower(${post.slug})` ``) is not caught.

It catches a scope whose conditions were all skipped, or one written in such a
form that holds for every row by itself; it does not catch a missing tenant
beside another real condition:
`(post) => and(tenant && post.tenantId.is(tenant), post.deleted.is(false))`
without a tenant reads every tenant's rows that are not deleted.

Refuse a missing tenant before the query runs (throw where the request carries
none), rather than skipping its condition.

An emptied list is a condition in a scope, as it is not in a write: a denylist
`(user) => user.id.notIn(blocked)` with nobody blocked admits every row, and
`contains(required)` with nothing required, or `not(overlaps(excluded))` with
nothing excluded, admits every row that holds a value.

A narrower scope that adds nothing to the scope it narrows is allowed. To read
every tenant on purpose, use the unscoped database.

### Scoped writes

Writes are checked too, like a row-level security `WITH CHECK` policy: every row
a scoped database inserts or updates must satisfy its table's scope as stored,
after defaults and triggers.

That covers flat, bulk and chunked inserts, the rows `onConflict().doNothing()`
inserts, both paths of an upsert, `update()` with `where()` or `.all()`, lookup
updates and every table a nested `create` or `connectOrCreate` writes.

A row that would end up outside the scope, such as an insert for another tenant
or `tenant.posts.update({ tenantId: otherTenant })`, fails the whole operation
with code `SYMMETRIA_OUT_OF_SCOPE` and the table's name in `table`, and nothing
is written, also when a chunked or nested insert has already run some of its
statements. A scope that is NULL for a row counts as outside.

The check runs in the same statement (its `RETURNING` clause evaluates the scope
for every written row), so it costs no extra round trip, and unscoped databases
add nothing to their SQL. Deletes remove only rows the scope admits.

An UPDATE or DELETE of every row of the scope takes `.all()`, as in an unscoped
database: `tenant.posts.delete()` is refused. To write a row that deliberately
belongs elsewhere, use the unscoped database.

An upsert never rewrites a row outside the scope either:
`ON CONFLICT … DO UPDATE` checks the conflicting row first, and a row the scope
filters out throws `SYMMETRIA_OUT_OF_SCOPE`
(`upsert on "posts" conflicted with a row outside the database scope`).

With `doUpdate(values, { where })`, a conflicting row inside the scope whose
condition is false is skipped as without a scope (`affectedRows: 0`, a single
`returning()` resolves to `null`), while a row outside the scope throws.

`doNothing()` writes nothing for a conflicting row, wherever it lies. Nested
`connect` only finds rows inside the scope, and `connectOrCreate` throws
`SYMMETRIA_OUT_OF_SCOPE` for an existing row outside it.

Inside `$transaction`, a violation aborts the transaction like any failed SQL
statement: the operations after it and the transaction itself reject with the
same `SYMMETRIA_OUT_OF_SCOPE` error.

Chunked and nested inserts, and writes that wait for an embedding, run in a
savepoint there, as does `transaction.$transaction()`, so a violation caught
from one of them leaves the transaction usable.

### How scopes affect joins

A scope can hide the row a required key points at: a comment of this tenant
written by a user of another, or by a user a "not deleted" scope leaves out. The
comment stays in the result.

A path through the relation (`comment.author.name`, also in `where`, `orderBy`
and the smart `join()`) is a LEFT JOIN whenever its target table has a scope, so
the field reads as `null` there, although its type still says `string`: the
types do not know which tables a database scopes.

`every()` counts such a comment as failing its condition. The nested form
`comment.author(shape)` is typed as nullable and returns `null` in the same
case; `innerJoin(comment.author)` keeps only the comments whose author the scope
admits.

A junction table is a table like any other and takes a scope under its own name
(`db.$scope({ postsTags: (link) => link.tenantId.is(tenantId) })`).

Every read through the relation then sees only the links the scope admits:
nested collections, `count()`, `some()` / `none()` / `every()` and
`join(post.tags)`.

A nested `connect` writes a link of two keys, so a column the scope reads must
have a default that lands inside the scope; otherwise the insert fails with
`SYMMETRIA_OUT_OF_SCOPE` and nothing is written. Insert such links through the
junction itself (`tenant.postsTags.insert({ postsId, tagsId, tenantId })`).

Scopes compose: a scoped database can be scoped again and the predicates are
ANDed. Transactions inherit the scope, and `transaction.$scope()` narrows it
further inside the callback.

Scope callbacks see the table's own columns, so they may read a value that
changes, such as the current tenant from `AsyncLocalStorage`. They run when a
query or write is built, which fixes the SQL, and again every time it executes,
which binds the values current at that moment.

A query object kept and awaited again, a `prepare()`d query or write, a lookup's
`update()` and nested relations therefore always use the current tenant, never
the one from when they were built.

When a callback's SQL itself changes, such as an `in([...])` list of a different
length, the statement is compiled again for that execution. A value the column's
codec rejects, such as a fractional tenant id for an `int` column, fails each
execution that uses it rather than the build.

## Computed fields, enums and JSON

```ts
import { int, sql, table, text } from "symmetria";

const users = table({
  id: int.auto,
  firstName: text,
  lastName: text,
}).computed((user) => ({
  fullName: sql<string>`concat_ws(' ', ${user.firstName}, ${user.lastName})`,
}));
```

Computed fields are named SQL expressions. They are available to SELECT, WHERE,
JOIN aliases, RETURNING and nested loading, and are excluded from INSERT/UPDATE
and physical table DDL. Chained callbacks can refer to previously computed
fields. Use pure callbacks: expressions are built for the current SQL
alias/scope.

For `state: oneOf("draft", "published")`, `posts.state.is("published")`
autocompletes the labels; `posts.state.is.published` and
`posts.state.isNot.draft` are the same predicates as properties. Use
[`.match()`](#enum-mappings) for an exhaustive SQL CASE projection; it preserves
branch codecs and nullable inputs.

### Enum types

Each `oneOf()` column gets its own PostgreSQL type, named
`<table>_<column>_enum` (`posts_state_enum`). `.typeName()` chooses the name
instead, and columns that name the same type share it:

```ts
const role = oneOf("USER", "ADMIN").typeName("Role");

schema({
  users: {
    id: int.auto,
    role: role.default("USER"),
  },
  invites: {
    id: int.auto,
    role,
    previousRole: role.nullable,
  },
});
// CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN'), once, used by all three columns
```

Call `.typeName()` before `.nullable` or `.default()`. Columns sharing a type
must list the same labels in the same order; anything else is rejected when the
schema is built, naming both columns. Queries pass enum values as untyped
parameters, so the type's name never appears in query SQL.

Migrations treat a named type like a derived one: a new label that nothing in
the same migration uses is added with `ALTER TYPE … ADD VALUE`; removing or
reordering labels rebuilds the type and converts every column that uses it.

A type that keeps its labels and its columns under a new name, from a changed
`.typeName()` or a renamed table or column behind a derived name, is renamed in
place with `ALTER TYPE … RENAME TO`. `drift` compares the type of each column,
the labels and their order.

### Read and filter JSON

`path()` reads a key or array position inside a `jsonb` column. This query looks
for posts that use a dark theme and have the tag `sql`. It returns the first
tag, which may be different from the tag that matched.

```ts
import { schema, table, int, jsonb } from "symmetria";

const posts = table({
  id: int.auto,
  metadata: jsonb<{ settings?: { theme: string }; tags: string[] }>(),
});

const db = schema({ posts });
const query = db.posts(
  ({ id, metadata }) => ({ id, firstTag: metadata.path("tags", 0) }),
  {
    where: ({ metadata }) => [
      metadata.path("settings", "theme").is("dark"),
      metadata.path("tags").contains(["sql"]),
    ],
  },
);

console.log(query.toSQL());
```

For `{"settings":{"theme":"dark"},"tags":["postgres","sql"]}`, `firstTag` is
`"postgres"`. A post without `settings.theme` does not match.

#### Missing keys and JSON null

Take a simpler document with an optional top-level `theme` key. Compare a
missing key, an explicit JSON null and two named themes.

<!-- explore:json -->

JSON paths check keys and numeric array positions, compile to `#>` with the keys
and positions written into the SQL, and retain JSON value types. On a
`jsonb(schema)` column, and inside such a field of a nested result, they follow
the stored (input) shape, since that is what the database holds.

**A key is part of the statement, not a value.** `metadata.path("theme")`
compiles to `("posts"."metadata" #> ARRAY[E'theme'::text])`, with the key as an
escaped literal. PostgreSQL can then match the path with an
[index on it](#index-a-json-key) in every plan, also in a reused prepared
statement, and logged SQL shows which key a query read. Every different key is a
different statement text, so check a key that comes from a request against the
keys you expect before passing it to `path()`. A key longer than 255 characters
is still sent as a value.

**A missing key and JSON null both read as `null`.** Testing for null matches
both. Testing for a different value is not the same as testing whether a key is
missing.

| Operation                                             | Missing key or JSON null                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| `is(null)`                                            | Matches both.                                                             |
| `isNot(null)` or `whereNotNull()`                     | Excludes both.                                                            |
| `coalesce()`                                          | Supplies the fallback for both.                                           |
| Inequality, range checks and `notIn`                  | Neither matches, including when the excluded values come from a subquery. |
| Negating equality, membership, a range or containment | Neither matches. SQL NOT leaves an unknown result unknown.                |
| `isDistinctFrom(null)`                                | Neither is distinct from null.                                            |

Array membership and overlap checks return NULL for either case, just like
`= ANY()` on a NULL array. They also return NULL for a JSON object or scalar
that has no array elements, as does the length. Negating a membership check
still excludes these rows.

**Test for the key itself.** The PostgreSQL `?` operator distinguishes a missing
key from a key with a null value. This query includes a document with an
explicit null theme:

```ts
import { sql } from "symmetria";

db.posts({
  where: (post) => sql<boolean>`${post.metadata} ? 'theme'`,
});
```

**Sorting works differently.** JSON null sorts before all other jsonb values
except an empty top-level array. SQL NULL follows `nullsFirst` or `nullsLast`. A
range such as `between([], [5])` still excludes JSON null.

<details>
<summary>How comparisons preserve SQL NULL and index access</summary>

`contains` uses PostgreSQL's `@>` operator for partial objects and subarrays.
Comparisons leave a required jsonb column unwrapped. Equality, list, range and
containment checks also keep the column or path visible to the planner.

Where necessary a constant NULL preserves an unknown result for JSON null. For
example, these comparisons keep that behavior even in a selected boolean
expression or under NOT inside a SQL template:

```sql
("posts"."meta" > $1::text::jsonb OR ("posts"."meta" = 'null'::jsonb AND NULL))
("posts"."meta" < $1::text::jsonb AND ("posts"."meta" <> 'null'::jsonb OR NULL))
("posts"."meta" = $1::text::jsonb OR ("posts"."meta" = 'null'::jsonb AND NULL))
```

PostgreSQL can drop the constant NULL in a filter. A B-tree or GIN index on the
column, or a partial index with the same condition, can still serve the query.

Equality, lists and the ordering comparisons (`above`, `atLeast`, `below`,
`atMost`, `between`) compare a path the same way, bare, so an index on the path
serves them. `isNot`, `notIn` and `is(null)` on a path wrap it in
`NULLIF(…, 'null'::jsonb)` and do not use that index.

</details>

A prepared equality check bound to JSON null still finds JSON null. An IN
subquery compares values as written. When comparing two JSON values,
`isDistinctFrom` treats JSON null as null on both sides, so two JSON nulls are
not distinct. Binding JSON null to a prepared parameter gives the same result as
calling `isDistinctFrom(null)` directly.

#### Index a JSON key

```ts
const tasks = table({
  id: int.auto,
  meta: jsonb<{ source?: string; points?: number }>().default({}),
}).indexes(({ meta }) => ({
  points: index(meta.path("points")),
  meta: index(meta).using("gin"),
}));
// CREATE INDEX "tasks_points_idx" ON "tasks" USING btree ((("meta" #> ARRAY[E'points'::text])))
// CREATE INDEX "tasks_meta_idx" ON "tasks" USING gin ("meta")
```

`index(meta.path("points"))` serves equality, ranges and `orderBy` on that key:
`meta.path("points").is(8)`, `.between(6, 7)` and
`orderBy: ({ meta }) => meta.path("points").descending`. For filters on several
keys at once, declare one GIN index on the column and filter with
`meta.contains({ source: "api", points: 3 })`.

A partial index can name a key in its condition. An equality is matched as
written, `index(id).where(meta.path("source").is("api"))`. A condition that is
an ordering comparison on a path (`meta.path("points").above(5)`) is stored with
a guard for JSON null that the query's own condition does not have, so
PostgreSQL does not use the index for it. Write that condition with `sql`, in
the form the query sends, and it does:

```ts
const indexed = tasks.indexes(({ id, meta }) => ({
  big: index(id).where(
    sql<boolean>`(${meta} #> ARRAY['points'::text]) > '5'::jsonb`,
  ),
}));
```

`drift` reports no difference for an index declared this way.

### Update a JSON key

`set(key, value)` changes one key of a jsonb value and keeps the rest, where
assigning the column would replace the whole document:

```ts
// settings: jsonb<{ theme: "dark" | "light"; notifications: { email: boolean } }>()
await db.users
  .update(({ settings }) => ({
    settings: settings
      .set("theme", "dark")
      .set(["notifications", "email"], true),
  }))
  .where((user) => user.id.is(1));
// SET "settings" = COALESCE(jsonb_set((jsonb_set(
//   NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'theme'::text],
//   $1::text::jsonb, true)), ARRAY[E'notifications'::text, E'email'::text],
//   $2::text::jsonb, true), "users"."settings")
```

The first argument is a key or, as an array, a path of keys and array positions;
both are checked against the column's JSON type, as for `path()`, and the value
must be what that type holds there (`null` only where the type allows it, stored
as JSON `null`).

The path is read once and cannot contain gaps. The value is bound as JSON text;
the keys are written into the SQL, as for `path()`. A column or expression is
accepted as the value too and stored in its JSON form (`to_jsonb`), SQL NULL as
JSON `null`. Calls chain, and the result is a jsonb expression like the column:
it can be assigned in `update()` or selected.

`set()` compiles to `jsonb_set(…, true)` and behaves like it, except for a
document that is JSON `null`:

- The last key of the path is added when it is missing; a missing parent is not
  created, and the JSON is then left unchanged
  (`set(["notifications", "email"], true)` does nothing in a row that has no
  `notifications` object).
- A NULL column stays NULL: there is no JSON to set a key in. When the column is
  nullable, start from a value: `coalesce(draft, { step: 0 }).set("step", 1)`.
- A document that is JSON `null` stays JSON `null`, in a nullable column and in
  a NOT NULL one: it reads as `null` like a NULL column, and `jsonb_set()` alone
  would fail on it with "cannot set path in scalar". Any other scalar (a JSON
  string or number) still fails with that error. The document is therefore read
  twice in the statement, however many calls are chained.
- A `jsonb(schema)` column's schema validates whole values, so it does not run
  for the value of a single key.

### Expressions on JSON values

A path into a jsonb column is a jsonb value, and PostgreSQL has no LIKE,
arithmetic, SUM or MAX for jsonb.

| Operation                                               | How PostgreSQL evaluates it                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Comparisons, including membership and ranges            | Compares JSON values directly.                                                                                     |
| `like` and `ilike`                                      | Extracts a JSON string as text with `#>> '{}'` before matching.                                                    |
| Arithmetic, including division and quotient             | Uses double precision, like a JavaScript number. A decimal string or column switches the calculation to `numeric`. |
| `sum` and `average`                                     | Adds JSON numbers exactly as `numeric`.                                                                            |
| Text search, ranking, highlighting and search documents | Searches string values. Object keys, numbers and booleans do not contribute words.                                 |
| `minimum` and `maximum`                                 | Uses [jsonb ordering](#aggregates-and-subqueries), so numbers sort numerically.                                    |

A number reached with a path into a typed nested result (a CTE's
`payload: { views: post.views }`) or an array computes as `double precision`
too; its `bigint` and decimal fields keep their SQL type, so
`payload.path("views").plus(1n)` is a `bigint`.

## Indexes

Use `.index` for a single-column B-tree index, including foreign keys:

```ts
schema({
  users: {
    id: int.auto,
    name: text.index,
  },
  posts: ({ users }) => ({
    id: int.auto,
    author: users.index,
    title: text,
  }),
});
// users_name_idx, posts_author_id_idx
```

Modifiers are immutable and compose with `.nullable`, `.default(...)` and
reference actions. A single-column PK or `.unique` already has an index, so
`.index` does not create a redundant one.

The index is named after the SQL column, like the foreign key:
`name: text.named("Name").index` creates `users_Name_idx`.

**References.** `one()` and `maybe()` index their key by default
(`posts_author_id_idx`). The index is left out when another one already serves
lookups by the key: the primary key starts with the column, the column is
`.unique`, or a declared b-tree index starts with it, as
`index(authorId, createdAt.descending)` does. A partial index, an expression
key, a named operator class and another access method do not replace it. To keep
the one-column index as well, declare it; `authorId: index(authorId)` in
`.indexes()` gives it the same name.

A many-to-many junction is indexed in both directions. Its primary key starts
with the first key, and a second index holds the second key followed by the
first: `posts_tags_tags_id_posts_id_idx` on `(tags_id, posts_id)`, named
`<table>_<second>_<first>_idx`. A junction whose second key is unique, or that
declares an index starting with it, gets none.

A project created with 4.2.2 or earlier has `posts_author_id_idx` beside the
longer index and a junction index on the second key alone
(`posts_tags_tags_id_idx`). The next `generate` writes a migration that drops
the first and replaces the second, creating the new index before it drops the
old one. Both drops are cautions, so `--allow-destructive` is not needed, and
`--online` builds and drops them `CONCURRENTLY`. To keep an old index, declare
it: in `.indexes()`, or for a junction in the schema's `indexes` option
(`posts_tags_tags_id_idx: index(postsTags.tagsId)`). `$createIndexes()` never
drops an index, so a database managed with it keeps the old ones until you drop
them.

A unique rule over several columns is declared as a unique index,
`index(posts.tenant, posts.slug).unique` in `.indexes()`, and is created with
`CREATE UNIQUE INDEX`, not as a table `UNIQUE` constraint.

It enforces the same rule, and `by` lookups, `onConflict()` and nested `connect`
accept it as a key.

Declare indexes next to their table with `table(columns).indexes(callback)`. The
callback receives that table's columns, including generated FK columns.

```ts
import {
  createDatabase,
  schema,
  table,
  index,
  sql,
  int,
  text,
  bigint,
  timestamptz,
} from "symmetria";

import { postgres } from "symmetria/driver";

const db = createDatabase({
  schema: schema({
    users: table({
      id: int.auto,
      name: text,
    }).indexes((user) => ({
      lowerName: index(user.name.toLowerCase()).unique,
    })),
    posts: ({ users }) =>
      table({
        id: int.auto,
        title: text,
        author: users,
        views: bigint.default(0n),
        createdAt: timestamptz.now,
      }).indexes((post) => ({
        byAuthorDate: index(post.authorId, post.createdAt.descending).include(
          post.title,
        ),
        viewed: index(post.views).where(post.views.above(0n)),
        untitled: index(post.createdAt).where(sql<boolean>`${post.title} = ''`),
      })),
  }),
  driver: postgres({ url: process.env.DATABASE_URL! }),
});

db.$createIndexes().toSQL(); // CREATE INDEX statements
await db.$createIndexes({ ifNotExists: true }).execute();
```

Supported: compound, unique, partial, expression and covering indexes; `btree`
(default), `hash`, `gin`, `gist`, `spgist`, `brin` via `.using(method)`.

Ordered keys support `.ascending`/`.descending` and `.nullsFirst`/`.nullsLast`.
Method-specific combinations are validated during schema assembly.

PostgreSQL checks operator support and expression immutability. `.where()` takes
a predicate or a boolean expression: ``sql<boolean>`…` `` is written into the
`WHERE` clause as it is, while ``sql<boolean>`…`.is(true)`` would add `= true`.

An expression key ending in `COLLATE "C"` sets that key's collation.

Local names become `<table>_<key>_idx` in snake_case: `byAuthorDate` above
produces `posts_by_author_date_idx`. Keys may repeat across tables; SQL-name
collisions are rejected.

`.indexes()` returns a new table declaration and repeated calls append
definitions. Callbacks run during schema assembly, after all foreign keys and
codecs are resolved. Declarations can be reused across schemas and mixed with
plain column objects.

Scalar and FK types are inferred inside local callbacks when the target key is
available from a non-callback declaration. For keys declared inside other schema
callbacks, including cycles, anchor their types before defining the tables:

```ts
schema.keys({ users: int, teams: int })({
  users: ({ teams }) =>
    table({
      id: int.auto,
      team: teams.nullable.inverse("members"),
    }).indexes((user) => ({
      byTeam: index(user.teamId), // number | null
    })),
  teams: ({ users }) => ({
    id: int.auto,
    owner: users.inverse("ownedTeams"),
  }),
});
```

Anchors must match the actual scalar PK's SQL type, enum values and custom
codec. Without anchors, callback-dependent FK values can remain `unknown`
locally; query, row and insert types are still fully resolved.

Schema-level `schema(definitions, { indexes: ({ posts }) => ({ ... }) })` is
also supported, with fully resolved FK value types. Its keys are schema-wide SQL
names (snake_case, without the table prefix or `_idx` suffix).

A unique index declared there is a key of its table like one declared with
`.indexes()`: `find({ tenant, cover })` and `by.<index name>` accept it, in the
types too.

Index metadata lives in `$snapshot().tables[].indexes`.
`createIndexesSQL(snapshot, options)` also compiles it independently. DDL
literals are escaped directly because PostgreSQL index definitions cannot bind
parameters.

Schema declaration records indexes; generated migrations or
`$createIndexes().execute()` apply them. `concurrently: true` is supported
outside transactions. `ifNotExists` skips an existing name; it does not compare
or replace its definition.

### Operator classes, storage parameters and vector indexes

`operatorClass(key, name)` wraps an index key with a PostgreSQL operator class,
for example `operatorClass(posts.title, "text_pattern_ops")` or
`operatorClass(docs.embedding, "vector_cosine_ops")`; the key may carry an
ordering.

`.with({ m: 16, ef_construction: 64 })` adds storage parameters, and
`.using("hnsw")` / `.using("ivfflat")` select pgvector's access methods, which
take exactly one key without ordering or `INCLUDE`.

Both appear in the snapshot (`opclasses`, `with`), in generated DDL, in `drift`
comparisons and in `pull` output.

## Primary keys and CHECK constraints

```ts
import { schema, table, text, int, numeric } from "symmetria";

const inventory = schema({
  tenants: table({
    code: text,
    name: text,
  }).primaryKey((tenant) => [tenant.code]),
  products: ({ tenants }) =>
    table({
      tenant: tenants.index,
      sku: text,
      price: numeric(12, 2),
      stock: int.default(0),
    })
      .primaryKey((product) => [product.tenantId, product.sku])
      .checks((product) => ({
        positivePrice: product.price.above("0"),
        availableStock: product.stock.atLeast(0),
      })),
});
```

`.primaryKey(callback)` preserves the selected column order, including generated
FK columns. Keys require non-null plain columns. A single column can also use
`code: text.primaryKey`; otherwise a scalar `id` is the conventional PK.

Shorthand references accept one scalar PK with any name: `tenantId` above is a
string referencing `tenants.code`; `tenants.by("slug")` references a unique
column instead. Composite foreign-key targets are not supported.

`.checks(callback)` receives typed columns and returns named predicates or
boolean expressions (``positive: sql`${products.stock} >= 0` ``, written as it
is, without a `= true` comparison). Calls append immutably; names become
`<table>_<key>_check` in snake_case.

CHECK expressions use the same codecs and literal escaping as indexes.
Aggregates, subqueries and foreign callback scopes are rejected. PostgreSQL
CHECK semantics apply: both TRUE and NULL pass; use non-null columns to reject
NULL values.

Keys and checks appear in snapshots, generated DDL and reversible migration
diffs. Checks and indexes that use a retyped or dropped column are rebuilt;
table and column renames keep them, renaming the constraints and indexes whose
names derive from the table or column (`RENAME CONSTRAINT`,
`ALTER INDEX … RENAME`) instead of rebuilding them.

The one index a column rename rebuilds is a `bm25` index that reads the column
(see "Changing a search").

## Transactions

```ts
import { IsolationLevel } from "symmetria";

const article = await db.$transaction(
  async (transaction) => {
    const author = await transaction.users
      .insert({ name: "Grace" })
      .returning("id");

    return transaction.posts
      .insert({ title: "Atomic writes", authorId: author.id })
      .returning("id", "title");
  },
  { isolationLevel: IsolationLevel.Serializable },
);
```

The callback receives the same typed tables bound to one reserved connection.
Its result is returned after COMMIT; a thrown error rolls back and is rethrown.
Use this callback context for every operation in the transaction.

Use `Transaction<typeof db>` for services that receive a transaction:

```ts
import type { Transaction } from "symmetria";

type AppTransaction = Transaction<typeof db>;

const findAuthor = (transaction: AppTransaction, authorId: number) =>
  transaction.users.get(authorId);

await db.$transaction((transaction) => findAuthor(transaction, 1));
```

It infers the exact tables and relations from either the connected database or
`typeof appSchema`. Nested savepoints have the same type.

Pool shutdown and transaction-incompatible index options remain unavailable on
this context. The type distinguishes a transaction from the pool-bound database,
so passing `db` to a transaction-only helper is a compile-time error.

### Isolation, savepoints and locks

Choose an isolation level with `IsolationLevel` or its corresponding string. The
export is both a frozen constant object and a TypeScript union type.

| Level            | What a second read can see                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ReadCommitted`  | A new statement can see changes committed since your last statement.                                                               |
| `RepeatableRead` | Reads keep the same snapshot while still seeing the transaction's own writes.                                                      |
| `Serializable`   | Concurrent work must be consistent with some sequential order. PostgreSQL can abort a transaction that would break that guarantee. |

The corresponding strings are `"read committed"`, `"repeatable read"` and
`"serializable"`. Set `readOnly: true` to disallow writes. The `deferrable`
option applies to serializable, read-only transactions.

**Savepoints.** An async callback can await several operations or return a query
directly. Calling `$transaction` on the transaction handle creates a savepoint.
Catch an inner failure in the outer callback to continue after a successful
rollback to the savepoint.

If the outer transaction fails, its rollback includes successful nested writes.
If the server cannot roll back or release a savepoint, for instance after a lost
connection or query timeout, the state of those writes is unknown.

The nested call then rejects with the cleanup failure and keeps the original
error as its `cause`. Further outer operations also reject. The outer
transaction rolls back even if its callback caught that error.

**Row locks.** `forUpdate` and `forShare` hold locks until the transaction ends.
Limit a lock to an alias with `of: [alias]`, fail immediately with
`noWait: true` or move past busy rows with `skipLocked: true`.

Single-row reads lock the rows they return. Counts, existence checks and
aggregates lock every selected source row in source order. With skip-locked
behavior, a count reports only rows it could lock. Batches reject all reads that
request row locks.

### Execution order

A transaction has one connection. Even with `Promise.all`, operations run one at
a time, in the order they start. For example, the count below includes the new
row:

```ts
await db.$transaction(async (transaction) => {
  const [, total] = await Promise.all([
    transaction.users.insert({ name: "Lin" }),
    transaction.users.count(),
  ]);
  return total;
});
```

This order also applies to chunked inserts, nested writes, searches and writes
that wait for an embedding. Queries normally start when awaited; `execute()`
starts at the call site.

**Inside a savepoint, use its own handle.** The savepoint holds the connection
until it finishes. Parent operations wait for it. Calling the parent from inside
the savepoint would make each wait for the other, so Symmetria rejects that
call.

A read created through the parent but first awaited inside the savepoint has the
same problem. Await it before opening the savepoint or create it again through
the savepoint handle.

> **Finish every operation before returning.** If anything is still running or
> queued, the transaction rolls back. Finish a stream's loop or leave it with
> `break` before the callback ends.

An unfinished operation rejects rather than reporting a successful write. If
nobody handles that rejection, Node.js exits by default. The transaction also
rejects and names the unfinished operation.

After the callback ends, its handles cannot execute queries or read more stream
rows, even buffered ones. A lazy read that was never started does not hold the
transaction open.

### Errors and retries

Catching a SQL error does not restore an aborted transaction. Put work you
expect to recover from inside a savepoint.

**Retrying the whole transaction.** Set `retries` to an integer from 0 to 20. A
serialization failure (40001) or deadlock (40P01) reruns the entire callback on
a fresh connection. Keep external effects such as sending an email outside the
retryable callback.

The delay is random. Its upper bound starts at `retryDelayMs` (10 ms by
default), doubles after each attempt and stops at one second, or at the initial
delay if that was longer.

**Identifying the cause.** `sqlState(error)` returns the PostgreSQL code. Use
`databaseError(error)` for the same structured information on both drivers:
kind, code, message and any reported table, column, constraint or detail.

| Kind                                                      | Meaning                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `unique`, `foreign-key`, `not-null`, `check`, `exclusion` | A database constraint rejected the statement.                                                        |
| `serialization`, `deadlock`                               | The entire transaction can be retried.                                                               |
| `connection`                                              | The connection failed or the server ended the session. See [connection error codes](#error-classes). |
| `other`                                                   | A different database error occurred.                                                                 |

If the helper returns `undefined`, the error did not come from the database. For
example, Symmetria may have rejected input before sending the query.

**Creating indexes.** Ordinary `$createIndexes()` is transactional. Both
TypeScript and the runtime reject concurrent index creation inside a
transaction.

Custom drivers can implement the optional `Driver.transaction` capability and
the recursive `TransactionDriver` contract. An executor-only schema reports that
transactions require a capable driver. Transaction contexts expose no
`$close()`.

## Migrations

| Task                                              | Command                                              | What changes                                           |
| ------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| Compare your edits with the last generated schema | [`diff --sql`](#diff-and-inspect)                    | Prints SQL without changing files or tables.           |
| Save a migration                                  | [`generate add_posts`](#generate-migration-files)    | Writes SQL and updates the local snapshot and journal. |
| Check the SQL                                     | [`lint`](#lint-saved-sql)                            | Reports risks such as dropping a column.               |
| Preview a deployment                              | [`migrate --plan`](#preview-a-migration-plan)        | Reads database history and prints pending statements.  |
| Apply pending migrations                          | [`migrate`](#migrate-and-rollback)                   | Executes SQL and records applied migrations.           |
| Check for manual changes                          | [`drift`](#detect-schema-drift)                      | Compares the live database with the snapshot.          |
| Use tables you already have                       | [`pull` and `adopt`](#adopting-an-existing-database) | Imports a schema, then records a matching baseline.    |

### Initialize a project

For a new database, install `symmetria` and `pg` in your application and
`symmetria-kit` as a development dependency. With existing tables,
[run `pull` first](#adopting-an-existing-database).

Start a project with `npx --package symmetria-kit symmetria init` or
`bunx --bun --package symmetria-kit symmetria init`. It creates modular tables,
an offline schema,
`createDatabase({ schema: appSchema, driver: postgres({ url }) })`, migration
config and `.env.example`. Existing files are preserved. It also writes
[rules for coding agents](#rules-for-coding-agents) to `AGENTS.md`, unless
`--no-ai` is passed.

The new files import each other in the one spelling your project type-checks.
`init` reads the nearest `tsconfig.json` at or above the directory, with what it
extends: a path, or a package such as `@tsconfig/node20`, found as TypeScript
finds it. A base that is not found is skipped.

| `tsconfig.json`                                                               | Import written  |
| ----------------------------------------------------------------------------- | --------------- |
| `allowImportingTsExtensions` or `rewriteRelativeImportExtensions` is on       | `"./schema.ts"` |
| `module` or `moduleResolution` is `nodenext` or `node16`, without those flags | `"./schema.js"` |
| Anything else (`bundler`, as Next.js writes it, and the earlier defaults)     | `"./schema"`    |
| No `tsconfig.json`                                                            | `"./schema.ts"` |

Without a `tsconfig.json` the closing lines of `init` name the flag that
spelling needs once you add one. With `--json` the choice is `importExtension`.

Kit loads the config and the schema in all three spellings, under Node and under
Bun. A relative import that ends in `.js`, `.mjs` or `.cjs` and is written in a
TypeScript file names the TypeScript file, as it does for `tsc`: `./schema.js`
is `schema.ts` when that file exists (under Bun also `schema.tsx`, which Node
cannot load), and `schema.js` only when it does not; `.mjs` and `.cjs` stand for
`.mts` and `.cts` the same way. A compiled `schema.js` that `tsc` left beside
its source is therefore not the file `generate` reads. The rule covers your own
imports anywhere in the schema. Imports written in JavaScript files or in files
under `node_modules`, and package names, resolve as the runtime resolves them.

When `src/database/schema.ts` already exists, the connection module and config
import from it: its `appSchema` export, else the one `schema(…)` value the
module exports, by name (as `{ name as appSchema }`) or as its default (also
`const db = schema(…); export default db`).

The module is read, not run, and only these plain top-level forms count; when it
offers no such value, more than one, or something init cannot read with
certainty (`export *`, a re-export, a schema inside an object or a wrapper call,
several declarators in one statement), `init` creates nothing, says what to add
and exits with 1.

Repeating `init` on a project with a migration config or migration history
creates no project file, so it cannot add a second template schema. Set
`DATABASE_URL` before connecting. The generated connection uses `pg` on either
runtime. To use Bun's native SQL pool, import `postgres` from `symmetria/bun`
instead.

If you configure the project by hand, use an offline schema declaration in
`symmetria.config.ts`:

```ts
import { defineMigrationConfig } from "symmetria-kit";
import { appSchema } from "./src/database/schema.ts";

export default defineMigrationConfig({
  schema: appSchema,
  directory: "./migrations",
  databaseUrl: process.env.DATABASE_URL,
});
```

### Rules for coding agents

A coding agent that has learned Prisma or Drizzle writes their API into a
Symmetria project. `init` tells it otherwise: it adds a block of twelve rules to
`AGENTS.md`, which most agents read, and to the agent files the project already
has.

| File                                          | Written when                                      | `--ai` name |
| --------------------------------------------- | ------------------------------------------------- | ----------- |
| `AGENTS.md`                                   | Always; created when the project has none         | `agents`    |
| `CLAUDE.md`, or `.claude/CLAUDE.md`           | It exists and has no `@AGENTS.md` line of its own | `claude`    |
| `.cursor/rules/symmetria.mdc`, `.cursorrules` | `.cursor/rules/` exists; the file exists          | `cursor`    |
| `.github/copilot-instructions.md`             | The file exists                                   | `copilot`   |
| `.windsurfrules`                              | The file exists                                   | `windsurf`  |
| `GEMINI.md`                                   | The file exists                                   | `gemini`    |
| `.rules` (Zed)                                | The file exists                                   | `zed`       |

Claude Code reads `AGENTS.md` by itself only in a project without a `CLAUDE.md`,
which is why an existing `CLAUDE.md` gets the block too, unless it already
imports `AGENTS.md`.

The block stands between `<!-- symmetria:start -->` and
`<!-- symmetria:end -->`. Everything outside the two lines stays as you wrote
it, character for character: trailing spaces, empty lines and Windows line
endings included. Each mark counts only as a whole line of its own, outside a
fenced code block, so a sentence or an example that names the marks is your
text. The rules start with the mistakes no error message can report (`||`
between two conditions, `db` inside a transaction, `limit` without `orderBy`)
and point to the cheat sheet of the installed version,
`node_modules/symmetria/AGENTS.md`.

```sh
symmetria agents                      # write or refresh the block
symmetria agents --ai agents,claude   # choose the files
symmetria init --no-ai                # a project without the rules
```

`symmetria agents [directory]` replaces the text between the marks in place and
reports each file as `created`, `updated` or `unchanged`; run it after an
upgrade. Repeating `init` on an existing project refreshes the block the same
way. `--ai <list>` names the tools instead of the default, by the names in the
table or `all`, separated by commas. A file it names is created when it is
missing; `--ai claude` creates `CLAUDE.md`. A file that already carries the
block is refreshed whatever `--ai` names, so no file keeps the rules of an
earlier release. `init --no-ai` touches none.

Every file is read before any is written, and a file that cannot take the block
does not stop the others or the rest of `init`. It is reported in one of two
ways, with the reason and what to do:

| Reported as   | When                                                                                                                                                                                                                                         | Exit code |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `skipped`     | A directory that only has a rules file's name (`.rules/`), a link that leads out of the project, or a second name of a file that already has the block (`CLAUDE.md` linked to `AGENTS.md`)                                                   | 0         |
| `not written` | The file is not UTF-8 text (UTF-16 from Windows PowerShell 5, Windows-1252), its block is damaged (a start without an end), it cannot be read or written, or `AGENTS.md` or a file you named with `--ai` is a directory. It is left as it is | 1         |

A link that stays inside the project is followed. A UTF-8 byte order mark is
kept. With `--json`, `init` lists the files under `agents` and
`symmetria agents` under `files`, each with its `action` (`created`, `updated`,
`unchanged`, `skipped` or `failed`) and, for the last two, the `reason`.

### Run the CLI

Kit installs the `symmetria` binary. Use
`bunx --package symmetria-kit symmetria`, or `symmetria` inside a package
script. From this repository:

```sh
# Interactive dashboard (terminal only).
bun packages/kit/src/cli/index.ts --config examples/symmetria.config.ts

# Offline schema inspection and code-versus-snapshot diff.
bun packages/kit/src/cli/index.ts inspect posts --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts inspect --relations --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts diff --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts diff --sql --config examples/symmetria.config.ts

# Save the change locally and review it before applying it.
bun packages/kit/src/cli/index.ts generate change_name --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts lint --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts migrate --plan --config examples/symmetria.config.ts
```

`diff` and `generate` compare literal defaults using the column type. For
example, `90 minutes` and `01:30:00` are the same interval, but `1 day` and
`24 hours` generate a migration: adding a calendar day across a daylight-saving
change can give a different time than adding 24 elapsed hours.

A number without a unit is read as PostgreSQL reads it: `1 0:00:00` is one day
and `90` is 90 seconds.

A spelling the comparison does not read (ISO 8601 `P1D`, `1h30m`), or one whose
meaning depends on the `IntervalStyle` setting (`-1 day 2:00`, a minus before
fields without a sign), is compared as written, so replacing it by an equal one
gives a migration that sets the same value.

### CLI flags

`symmetria --help` prints the same list. `symmetria <command> --help`, or
`symmetria help <command>`, prints one command's usage, its own flags and an
example. A mistyped command exits with code 1 and a suggestion
(`unknown command "genrate"; did you mean "generate"?`), also when `--help`
follows it.

A flag of particular commands, such as `--sql`, `--plan`, `--to` or
`--ignore-table`, is refused by the others; the connection, directory,
verification-server, timeout and display flags are accepted everywhere and used
where they apply.

A flag that takes a value refuses an empty one (`--to ""` is not "no `--to`").
The names in parentheses are the matching config and API options.

| Flag                           | Commands                                     | Purpose                                                                                                                                            |
| ------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <file>`              | all                                          | Config module (default `symmetria.config.ts`)                                                                                                      |
| `--dir <directory>`            | all with a project                           | Migrations directory, relative to the working directory                                                                                            |
| `--database-url <url>`         | database commands, `pull`, `lint`            | Connection; overrides `databaseUrl` and `DATABASE_URL`                                                                                             |
| `--connect-timeout <ms>`       | database commands, `pull`, `lint`            | How long the database may take to accept a connection (default 30000; 0 disables)                                                                  |
| `--json`                       | all                                          | One JSON object on stdout, `{"error": …}` on failure                                                                                               |
| `--sql`                        | `diff`                                       | Print executable SQL                                                                                                                               |
| `--diff <file.json>`           | `generate`, `diff`, `lint`                   | Rename hints and `USING` conversions                                                                                                               |
| `--rename <hint>`              | `generate`, `diff`, `lint`                   | A rename hint: `table.old=new` for a column, `old=new` for a table; repeatable                                                                     |
| `--check`                      | `diff`                                       | Exit with code 1 when the schema has changes that no migration covers                                                                              |
| `--empty`                      | `generate`                                   | An empty, editable SQL migration                                                                                                                   |
| `--allow-destructive`          | `generate`                                   | Permit drops and narrowing type changes (`allowDestructive`)                                                                                       |
| `--transaction <mode>`         | `generate`                                   | `batch` (default), `each` or `none` (`transaction`)                                                                                                |
| `--online`                     | `generate`, `diff`, `lint`                   | Concurrent indexes and phased validation (`online`)                                                                                                |
| `--allow-custom-sql`           | `squash`                                     | Drop SQL that generate did not write (`allowCustomSQL`)                                                                                            |
| `--pending`                    | `lint`                                       | Only migrations pending in the database                                                                                                            |
| `--strict`                     | `lint`, `drift`                              | Exit with code 1 for any finding (`lint`: except those a `reviewed` note marks)                                                                    |
| `--to <id>`                    | `migrate`, `adopt`                           | Apply up to, or adopt through, a migration (`to`)                                                                                                  |
| `--steps <n>`                  | `rollback`                                   | Number of migrations to revert (`steps`)                                                                                                           |
| `--yes`                        | `rollback`                                   | Run `down.sql` without asking; required without a terminal                                                                                         |
| `--plan`                       | `migrate`, `rollback`                        | Show SQL and transaction groups without running them                                                                                               |
| `--action <action>`            | `repair`                                     | `retry` or `complete` (`action`)                                                                                                                   |
| `--verify-url <url>`           | `verify`, `adopt`, `repair`, `drift`         | Server for disposable databases (`verificationDatabaseUrl`)                                                                                        |
| `--snapshot <file>`            | `repair`                                     | Snapshot file of the boundary to verify, instead of `--verify-url`                                                                                 |
| `--ignore-table <name>`        | `pull`, `drift`, `adopt`, `repair`, `verify` | Leave an undeclared table out, repeatable (`ignoreTables`)                                                                                         |
| `--advisory-lock-timeout <ms>` | commands that run migrations                 | Migration lock wait (`advisoryLockTimeoutMs`, default 10000)                                                                                       |
| `--lock-timeout <ms>`          | commands that run migrations                 | DDL lock wait (`lockTimeoutMs`, default 5000; 0 disables; in `none`, no default for concurrent index builds, drops and reindexes and `VALIDATE`)   |
| `--statement-timeout <ms>`     | commands that run migrations                 | Statement duration (`statementTimeoutMs`, default 600000; no default limit in `transaction: "none"` migrations)                                    |
| `--force`                      | `pull`, `graph`, `discard`                   | Overwrite the file you name (`pull` without a file name never replaces one); `discard`: no database to ask, or an `up.sql` edited after generation |
| `--compact`                    | `graph`                                      | Entities and relations without column lists                                                                                                        |
| `--relations`                  | `inspect`                                    | Start on, or list, the relations                                                                                                                   |
| `--profile-url <url>`          | `profile`, `advise`                          | Profiler endpoint (default `http://127.0.0.1:7331`)                                                                                                |
| `--profile-token <token>`      | `profile`, `advise`                          | Profiler token (default `SYMMETRIA_PROFILE_TOKEN`)                                                                                                 |
| `--ai <list>`                  | `init`, `agents`                             | Agent files to write: `agents`, `claude`, `cursor`, `copilot`, `windsurf`, `gemini`, `zed` or `all`                                                |
| `--no-ai`                      | `init`                                       | Write no rules for coding agents                                                                                                                   |
| `--no-interactive`             | all                                          | No dashboard, schema browser or rename questions                                                                                                   |
| `--no-color`, `--no-animation` | all                                          | Plain output; no logo or spinner animation                                                                                                         |
| `--help`, `-h`                 | all                                          | Show the commands and flags, or one command's                                                                                                      |
| `--version`, `-v`              | all                                          | Print the version of symmetria-kit                                                                                                                 |

### Interactive dashboard

The dashboard stays in one terminal screen, with a softly animated logo, schema
counts, connection state and pending SQL changes. Set `DATABASE_URL` or pass
`--database-url postgres://user:password@localhost:5432/app` to connect. Use
arrow keys and Enter (or 1–7); Escape leaves the menu, Ctrl-C exits with 130.

Action results stay open in a scrollable view: arrows/Page Up/Page Down scroll,
Enter/Escape return to the dashboard. Exiting restores the original terminal
screen.

`generate` can ask for a name and clarify possible table/column renames
interactively. These choices produce explicit rename SQL in the saved migration.
`--no-interactive` disables prompts; automated runs can provide the existing
`--diff` rename-hint file.

### Destructive changes and type conversions

`generate` stops and lists the changes that could lose data. Review that list
before passing `--allow-destructive`. The flag is required to:

- Drop a table or column.
- Remove an enum label or clear stored search embeddings.
- Convert a column to a type that cannot preserve every existing value.

Generation also reports operations that could block writes or rewrite a table.
[Linting the saved SQL](#lint-saved-sql) gives the same review.

<details>
<summary>Why generated SQL includes review comments</summary>

SQL alone may not show what a change loses. For a narrower type, cleared
embeddings or removed enum labels, the generator adds a
`-- symmetria: destructive: …` comment. Lint reads that comment when reviewing
the saved migration.

The generator also knows when a change can preserve existing data. It marks
these cases with `-- symmetria: caution: …`:

- Removing an index, constraint or enum type the schema no longer declares.
- Rebuilding a primary key that still contains all the old key columns.
- Changing only the actions on a foreign key. An
  [online migration](#online-ddl-and-recovery) replaces such a key in one
  statement, `DROP CONSTRAINT …, ADD CONSTRAINT … NOT VALID`, so no write can
  slip in between the two while the table has no key.

Without that context, lint treats the same hand-written SQL as destructive or
blocking. A `caution` comment counts where the generator writes it, directly
above its statement, or at the end of the statement's own line. Above an empty
line, above another comment (a statement you commented out) or inside the
statement it lowers nothing.

</details>

**Which changes narrow a type?** A value can change even if it still fits. For
example, reducing a price from two decimal places to one can round it.

| Change                                                         | What can happen to existing data                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Shorter character or bit limit                                 | A long value may no longer fit.                                                                      |
| Text or enum to a limited bit string                           | PostgreSQL rejects the wrong length for `bit(n)` and values too long for `varbit(n)`.                |
| Integer to a shorter bit string                                | Only the low bits survive: `9` becomes `001` in `bit(3)`.                                            |
| `inet` to `cidr`                                               | The network prefix remains, but `192.168.1.78/24` becomes `192.168.1.0/24`.                          |
| Currency or negative decimal scale                             | `money` rounds amounts to the currency precision. `numeric(4,-2)` rounds `1234` to `1200`.           |
| Fewer decimal places or conversion to an integer               | PostgreSQL can round values, including floating-point inputs.                                        |
| Smaller integer range or fewer digits before the decimal point | An out-of-range value stops the migration. This includes changing `numeric(10,2)` to `numeric(8,2)`. |
| Integer to boolean                                             | Zero becomes false. Every other integer becomes true.                                                |
| Lower floating-point precision                                 | Distinct numbers can round to the same value.                                                        |
| Fewer fractional-second digits                                 | A time, timestamp or interval loses precision.                                                       |
| Timestamp to date or time                                      | Only the date or the time survives.                                                                  |
| `timetz` to `time`                                             | The time zone offset disappears.                                                                     |
| Interval to time                                               | Months, days and complete 24-hour periods disappear. `26:00:00` becomes `02:00:00`.                  |
| Fewer interval fields                                          | An hour-to-minute interval drops seconds, even when the input is a time, text or enum label.         |
| Text or an enum to a date, time or timestamp                   | A text can hold more than the type keeps: `2024-03-10 12:34:56` becomes a date without its time.     |
| Text or an enum to a number with limited digits                | `numeric(10,2)` rounds `1.239` to `1.24`, and a `real` keeps about six significant digits.           |

The last two rows also cover a text or an enum that becomes an array of those
types. A text that becomes an `integer`, a `bigint`, an unlimited `numeric`, a
`uuid` or a `boolean` is not in the table: such a value either converts whole or
stops the migration.

**A float becomes a decimal through its text.** PostgreSQL's own cast from
`doublePrecision` to `numeric` keeps 15 significant digits and from `real` six,
so `0.12345678901234568` would lose its last two. The generated statement reads
the number as text first, which keeps every digit the column held, and the
change needs no flag unless the new type also limits the digits:

```sql
ALTER TABLE "items" ALTER COLUMN "weight" TYPE numeric
  USING CASE WHEN set_config('extra_float_digits', '1', true) IS NOT NULL
    THEN "weight"::text::numeric END;
```

The text of a float holds every digit with `extra_float_digits` at 1 or more,
which is PostgreSQL's default; a role or a database may set it lower. The
statement sets it for its own transaction, so the session keeps the setting it
had, and the statement reads the same when it is run by hand or outside a
transaction. The same protection applies when the target is text itself,
including an array of strings.

**Widening keeps the column in place.** A change to a type that holds every
existing value is one `ALTER TABLE` per table, with the column's default,
indexes and keys left as they are:

```sql
ALTER TABLE "posts" ALTER COLUMN "title" TYPE varchar(200), ALTER COLUMN "price" TYPE numeric(12,2), ALTER COLUMN "views" TYPE bigint;
```

| Widening                                           | What PostgreSQL does                                        |
| -------------------------------------------------- | ----------------------------------------------------------- |
| `smallint` to `int` or `bigint`, `int` to `bigint` | Rewrites the table and its indexes under a lock; a caution. |
| `varchar(n)` to a longer `varchar` or to `text`    | Changes the declaration without touching the rows.          |
| `numeric` with more digits at the same scale       | Changes the declaration without touching the rows.          |

A widened key and the foreign keys that reference it change together, one
statement per table, and the constraints stay. Three things are still dropped
and created again around the change: a CHECK, an index expression and a
partial-index condition that name a widened integer column. `real` to
`doublePrecision`, array types and every change with a `using` conversion are
not widenings and keep the longer form.

A change to a length-limited string type is generated without a `USING` cast: an
explicit `::varchar(5)` would silently cut `Alexandria` to `Alexa`, while
PostgreSQL's own assignment cast refuses the long value, so the migration fails
and rolls back with the data intact.

The same holds for the `down.sql` of a widening change: a rollback to the
shorter type fails on values that no longer fit instead of cutting them.

**Check both directions.** Generation fails if PostgreSQL lacks a cast in either
direction. Even an empty table cannot make that SQL valid. Supply both
conversions under `using` in the [diff file](#renames-and-using-conversions).

Examples include a number to UUID, a scalar to its array type, an integer to a
date and a boolean to numeric. Even if the forward cast works, such as jsonb to
integer, the reverse may be missing. Integer to bytes is treated as castless for
compatibility with PostgreSQL before version 18.

pgvector's casts are known. A `real[]` column becomes a `vector` or a `halfvec`,
and either becomes `real[]` again, without a `using` conversion; so do `vector`,
`halfvec` and `sparsevec` into each other. An array of `integer`,
`doublePrecision` or `numeric` casts to a `vector` or a `halfvec` too, but
pgvector has no cast back, so that change asks for the conversion of the
rollback. A `vector` to `doublePrecision[]`, and any array to a `sparsevec`,
have no cast and need a `using` conversion.

**Time zones.** Both migration directions use UTC when a plain cast would depend
on the session's time zone. Who runs the migration therefore cannot change the
stored result.

This applies to conversions between a timestamp with a time zone and a plain
timestamp, date, text or enum label. It also applies to conversions to `timetz`,
arrays of those types and whole arrays represented as text. Generated SQL uses
`AT TIME ZONE 'UTC'` or temporarily sets the session to UTC.

A rename needs a `--diff` hint; it is never guessed from similar names. The API
uses `allowDestructive: true` for intentional removals. Column declarations keep
their order in `CREATE TABLE`; snapshot hashes ignore column order so reordering
source declarations does not create a migration.

A CHECK or an index that is built again only because its condition reads JSON
null as NULL now is written with `-- symmetria: json null: …` and a line of
advice.

`is(null)` and `isNot(null)` of a JSON value read it so since 3.2.0, and
`isNot()`, `notIn()`, `isDistinctFrom()` and the range comparisons since 3.4.0
(the SQL holds `NULLIF(…, 'null'::jsonb)`), so a project created with an earlier
release gets such a migration for a schema it did not change.

A row that holds JSON null where the earlier condition accepted it makes the new
CHECK fail and the migration roll back: fix such rows first, or keep the earlier
condition by writing it with `sql`. `generate` and `lint`, of the schema and of
the saved file, print the note's sentence in place of their usual one, at the
level the statement has.

### Diff and inspect

`diff` compares the current declaration to the latest local snapshot, not to the
live database.

`diff --check` lists the same changes and exits with code 1 when there are any.
Run it in CI to stop a schema edit that was committed without its migration; it
needs no database.

CHECK expressions, partial-index predicates and index key expressions are
compared in a normalized form, so writing the same condition another way is no
change: `users.small.above(-100)` and
``sql<boolean>`(${users.small} > '-100'::integer)` ``, `between()` and its two
comparisons, `in([…])` and `= ANY (ARRAY[…])`, `x = true` and `x`, outer
parentheses, quoting and literal casts.

A different operator, column, value or function is still a change.

In a terminal, `inspect` opens a two-pane schema browser: tables on the left and
Columns / Relations / Indexes / Checks / SQL tabs on the right. Columns have
aligned types (a named enum as `enum "Role"`, a collation as `text collate "C"`)
and compact PK, FK, UNIQUE, NULL, AUTO and DEFAULT badges.

Selecting a row shows its physical name, defaults (including
`GENERATED BY DEFAULT AS IDENTITY`) and constraint details. The SQL tab previews
syntax-highlighted schema DDL, including enums and indexes; its line numbers
count SQL lines, so a wrapped line keeps one number.

`diff` lists the collation, identity generation or enum type that changed on a
modified column, and an enum type rename as one change.

- ↑/↓ select; Tab switches panes; ←/→ or 1–5 switch detail tabs.
- Enter opens a table or follows a selected FK/relation; Backspace retraces the
  previous table and selection.
- `/` searches table names, fields and constraints. Enter keeps the filter;
  Escape cancels editing, clears an active filter, or returns to the dashboard.
  `q` closes the browser, as in the query inspector and the profiler.
- Page Up/Down and Home/End navigate long lists or SQL. Narrow terminals show
  one pane at a time; Tab switches between them.
- `inspect posts` starts on that table; `inspect --relations` starts on the
  Relations tab. `--no-interactive` prints the plain schema listing, with each
  index's operator classes, `INCLUDE` columns, storage parameters and `WHERE`
  predicate.

### JSON output and exit codes

Inspection reads the schema declaration and works without a connection.

With `--json`, every command prints a single object to stdout. On success, read
the list from the key for that command:

| Command or option | Result key                                            |
| ----------------- | ----------------------------------------------------- |
| `drift`           | `findings`, and `unmanaged` for what it left alone    |
| `lint`            | `findings`, and `reviewed` for statements with a note |
| `status`          | `migrations`                                          |
| `--plan`          | `steps`                                               |
| `inspect`         | `tables`                                              |
| `profile`         | `requests`                                            |

On failure, read `error.message`. A migration failure also identifies the
migration, direction and statement, with the SQL, SQLSTATE and PostgreSQL detail
when available.

The exit code is 0 on success, 1 on failure (and for `lint` / `drift` findings
as described below), 130 after Ctrl-C and 143 after SIGTERM.

Ctrl-C or SIGTERM during `migrate`, `rollback` or another database command first
cancels the running statement and waits up to five seconds for its rollback, so
no lock outlives the process; a second Ctrl-C exits at once, and so does the
first while no connection to the database (for `verify`, to the verification
server) has been made.

When the server does not answer in that time, the CLI exits anyway and says
whether a statement may still be running (on stdout as the JSON error with
`--json`).

A database that does not accept a connection within `--connect-timeout` (30
seconds unless set; 0 waits as long as the operating system does) ends the
command with an error that names the host and port; the limit covers every
connection the command opens to the database and to the verification server
(`--verify-url`), and none of their statements.

Ctrl-C at a question (the rollback confirmation, a rename, a typed name, the
dashboard menu), in the schema browser or in the profiler exits with 130 too;
Escape closes the question without it. `diff --sql` emits SQL.

Terminal output includes colored diffs, migration state and loading spinners
with elapsed time; piped output stays plain. `--no-color` and `NO_COLOR` disable
colors, and `--no-animation` disables the logo shimmer and spinner animation.

Failed migrations report the failing statement and the underlying PostgreSQL
error with its `DETAIL` (for example which key value is duplicated) and `HINT`.

Text from the database (errors, names, stored values) reaches a terminal without
escape sequences, control characters or bidirectional overrides; only the CLI's
own colours are written, and piped output keeps every byte.

### Generate migration files

`generate` compares the schema with the latest local snapshot and needs no
database connection. SQL and metadata have separate directories:

```text
migrations/
├── 000001_initial/
│   ├── up.sql
│   └── down.sql
└── meta/
    ├── snapshot.json
    └── migration.json
```

There are always just two metadata files, regardless of the migration count:

- `snapshot.json` stores the latest **generated** schema, used by `generate`,
  `diff`, `lint`, `drift` and `squash`.
- `migration.json` stores a versioned journal with a `migrations` array. Each
  entry contains its ID, parent and before/after schema hashes, without a full
  snapshot.

Generation updates the shared pair and adds an SQL directory. Commit them
together. Applying or rolling back migrations updates database history, not the
local snapshot or journal; rollback executes the corresponding `down.sql` files.
Missing SQL directories, inconsistent chains and snapshot hashes are rejected.

Failed generation or squash restores the previous files. `generate --json`
reports both `directory` and `metadataDirectory`. An unchanged schema produces
no migration. `generate backfill --empty` creates an empty SQL migration and
appends a journal entry without changing the snapshot.

#### Renames and USING conversions

- DDL covers extensions, tables, enums, identities, defaults, nullability,
  PK/FK, CHECK, unique constraints and indexes (operator classes, storage
  parameters and access methods included), with dependency-aware creation and
  removal.
- A rename is one flag: `generate rename_title --rename posts.title=headline`
  for a column, `--rename people=users` for a table. Repeat the flag for several
  renames. Names are SQL names, and a column of a renamed table is written under
  the table's new name. When `generate` refuses a change as a drop, its message
  holds the `--rename` flag to paste.
- The same hints, and directional `USING` conversions, come from
  `generate <name> --diff changes.json` (also read by `diff` and `lint`). Names
  in that file are SQL names; columns and conversions are keyed by the new table
  name. A key the file does not know, such as `rename` for `renames`, is refused
  with the two keys it takes:

  ```json
  {
    "renames": {
      "tables": { "people": "users" },
      "columns": { "users": { "full_name": "name" } }
    },
    "using": {
      "users": {
        "age": { "up": "\"age\"::integer", "down": "\"age\"::text" }
      }
    }
  }
  ```

  A table rename keeps its constraints and indexes, renamed to the new
  conventional names; a column rename does the same for the constraints on that
  column. `using` supplies the `USING` expression for a type change in each
  direction, so `rollback` can restore the previous type. Both expressions name
  columns by their new names: `up` runs after the rename, and `down` runs before
  it is reverted, because down SQL retypes a renamed column first and renames it
  back afterwards.

### Migrate and rollback

| Command              | Effect                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `migrate --to <id>`  | Applies through the target. An already applied target only reports the current position. |
| `rollback --plan`    | Prints the SQL without running it.                                                       |
| `rollback --steps 2` | Runs the latest two applied migrations' `down.sql` files, newest first.                  |

Before rollback the CLI lists statements that remove data or database objects.
Confirm the list to proceed. Dropping or emptying whole tables requires typing
the database name, including when undoing an initial migration or a squashed
baseline.

Without a terminal, rollback requires `--yes`. In a menu, a digit only moves the
selection. Press Enter to run the action.

### Lint saved SQL

`lint` inspects saved `up.sql` files and any ungenerated schema diff. It exits
with code 1 for destructive or blocking findings by default; `--strict` also
fails on cautionary findings. A finding of a statement that carries a
`-- symmetria: reviewed: <reason>` note (see below) is listed apart and never
counts, with or without `--strict`.

`--pending` uses database history to select only pending SQL files; while
another process still runs a migration, it stops and says to lint when that
migration finishes.

Offline lint checks the entire saved chain, including previously applied
migrations. Comments and quoted strings never affect a finding, and each action
of a multi-action `ALTER TABLE` is reviewed on its own; function bodies, `DO`,
`CALL` and other executable SQL require review.

Static lint is conservative and does not prove a migration safe for every row.

Adding a nullable column, or a `NOT NULL` column with a constant default, and
renames (pending in the schema diff or already generated) pass without findings;
a `NOT NULL` column without a default is generated as `ADD COLUMN` plus a
`-- Backfill …` marker and `SET NOT NULL`, so the backfill can be written into
the SQL before it is applied.

As generated, that `SET NOT NULL` is a blocking finding: it fails when the table
has rows. Replace the marker with an `UPDATE` that fills the column and the
finding becomes a caution:

```sql
ALTER TABLE "users" ADD COLUMN "locale" text;

UPDATE "users" SET "locale" = 'en' WHERE "locale" IS NULL;
ALTER TABLE "users" ALTER COLUMN "locale" SET NOT NULL;
```

Lint lowers the rating only when the script cannot have left a NULL in the
column. Anything it cannot be sure of keeps the finding blocking:

- The `UPDATE` writes every row: no `WHERE`, or `WHERE` the column `IS NULL`, no
  `FROM` and no `ONLY` (which skips the rows of partitions and child tables).
- The value cannot be NULL: a constant, `now()`, `gen_random_uuid()`,
  `nextval(…)`, or `COALESCE(…, constant)`. A constant may carry one cast
  (`'{}'::jsonb`, `0::bigint`); a cast of anything else may give NULL and does
  not count. Lint does not know which other columns hold NULL, so
  `lower("name")` or a subquery does not count.
- The table is written the same way in both statements: with the same schema, or
  without one and with no change of `search_path` in between.
- Every name means in PostgreSQL what it says. A column called `"user"`,
  `"current_date"` or `"true"` has to be quoted in the `WHERE` as well:
  unquoted, `WHERE user IS NULL` asks about the session's role, and the `UPDATE`
  writes no row. `WHERE accounts.user IS NULL` names the column too.
- Nothing between the two statements writes rows or renames a table or a column.
  An index, a constraint, a default, a comment, a `SET` or a `LOCK` may stand
  there; an `INSERT`, another `UPDATE`, a `DELETE`, `COPY`, `MERGE`, a `DO`
  block, a function call, `ATTACH PARTITION` or any statement lint does not know
  ends the proof. Fill two columns in one `UPDATE`, or each one right before its
  own `SET NOT NULL`.
- The migration has not created or switched a rule, a trigger or row-level
  security, and has run no `DO` block, before the `UPDATE`: any of them can keep
  it from writing a row. A setting between the two statements must be one lint
  can read by name (`SET lock_timeout = '5s'`); any other may be `search_path`.

The caution stays because PostgreSQL still scans the table under a lock, and a
trigger or another session can still leave a NULL.

**Reviewed statements.** A line `-- symmetria: reviewed: <reason>` says that a
person has checked a statement. The findings of that statement leave the count,
`lint --strict` passes, and the output lists them apart with the reason:

```sql
ALTER TABLE "users" ADD COLUMN "locale" text;

-- symmetria: reviewed: 40 rows in production, the update takes milliseconds
UPDATE "users" SET "locale" = 'en' WHERE "locale" IS NULL;
-- symmetria: reviewed: 40 rows, the scan under the lock is instant
ALTER TABLE "users" ALTER COLUMN "locale" SET NOT NULL;
```

```text
No risky operations found.

Reviewed in the SQL (2), not counted:
REVIEWED    000005_add_locale: Statement 2: Contains a schema change, data operation or executable SQL requiring review.
            caution; reviewed: 40 rows in production, the update takes milliseconds
REVIEWED    000005_add_locale: Statement 3: Sets NOT NULL on a column that statement 2 of this migration fills in every row; PostgreSQL scans the table under a lock that blocks reads and writes, and the statement fails if a row holds NULL after all (one that another session wrote after the backfill, or that a trigger changed).
            caution; reviewed: 40 rows, the scan under the lock is instant
```

A note marks one statement, and its place decides which:

- On a line of its own, it marks the statement that starts directly below it.
  Other `-- symmetria:` notes and the `-- Backfill …` marker may stand between
  the two. An empty line or any other comment may not, so a note left above a
  statement you commented out does not move to the next one.
- At the end of a line, it marks the statement that ends on that line:
  `DROP TABLE "old"; -- symmetria: reviewed: empty since March`.

A note marks every finding of its statement and never a second statement. A note
anywhere else marks nothing: inside a statement, above an empty line, at the end
of the file, or without a reason. Lint reports such a note as a caution with its
line number, and the statement it was meant for stays counted:

```text
CAUTION     000005_add_locale: Line 3: the note "-- symmetria: reviewed: the table is empty until the launch" belongs to no statement, so it marks nothing.
            Write it on a line of its own directly above the statement it is for, with no empty line and no other comment between them, or at the end of the line that statement ends on. A note marks one whole statement.
```

Write the note before the migration is applied. The file's checksum covers it,
so adding it afterwards makes `migrate` stop with a checksum mismatch. Before
that, a note is not an edit of the SQL: `squash` and `discard` treat a generated
migration whose only change is such a note as untouched. With `--json` the
reviewed findings come under `reviewed`, each with its `level` and the
`reviewed` reason. Every finding of a saved file names its `migration` and its
`statement`; a finding about a note that marks nothing has `statement: 0` and
the `line` of the note.

**Checks that can block writes.** PostgreSQL may scan existing rows while it
adds a constraint. A constraint written inside ADD COLUMN receives the same
review as one added separately.

| Change                                               | What to check                                                                                                                                                                                            |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Set a column to NOT NULL                             | A validated `CHECK (column IS NOT NULL)` from earlier in the migration can prove the condition. The online mode uses this pattern. An `UPDATE` right before it that fills the column makes it a caution. |
| Add a primary key, unique constraint or unique index | PostgreSQL may need to check every key. A new primary key without values fails on NULL.                                                                                                                  |
| Add a check or foreign key                           | Add it with `NOT VALID`, then run `VALIDATE CONSTRAINT` separately.                                                                                                                                      |

**New columns.** A column added without a default holds only NULLs, which a
foreign key or ordinary unique key accepts. An identity, sequence or UUID
generator supplies separate values. In those cases lint can avoid a blocking
finding for a key on the new column.

This exception stops applying if a backfill, USING expression or DO block may
have changed the column in between. A clock or random default can repeat, so
lint still flags a key that relies on it. It does not apply to a unique key
declared `NULLS NOT DISTINCT` either: there two NULLs are equal, so a column of
NULLs fails the key as soon as the table has two rows.

A table the migration creates is new and empty, and a key added to it cannot
fail. `CREATE TABLE IF NOT EXISTS` proves neither: the table may have been there
with rows, so a key added to it afterwards is reviewed like any other. After a
`DROP TABLE` of the same table earlier in the file it does create the table, and
counts as `CREATE TABLE`.

**Rebuilds and rewrites.** Recreating a check or key after a type change, such
as widening a primary key to bigint, is a caution. Adding an identity or a
volatile default is also a caution because PostgreSQL rewrites the table.
Examples include UUID generators, `random()`, `clock_timestamp()` and
`nextval()`.

**Destructive conversions.** An explicit cast to a limited `varchar` or `char`
can truncate data even if the type is quoted or schema-qualified. That includes
the types that keep one character without saying so: `::char`,
`CAST(… AS character)`, `nchar`, `national character` and the one-byte `"char"`.
`bpchar`, `varchar` and `character varying` without a length keep the whole
value and are not flagged. Lint also flags a USING expression that replaces
every row with the same constant, such as NULL, zero or an empty JSON object.

### Detect schema drift

Run `drift` to compare the live database with the latest snapshot. Use
`--strict` in CI when differences should fail the check.

| Object               | What the comparison covers                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Tables and columns   | Missing or extra objects, column types, collations, nullability, defaults and identity generation |
| Constraints          | Primary, unique and foreign keys, referential actions, checks and validation status               |
| Indexes              | Missing, extra or invalid indexes, operator classes, key collations and storage parameters        |
| Enums and extensions | Enum labels and their order, and declared extensions that are not installed                       |
| Row-level security   | A table with security switched on, when the schema says `rowSecurity: false`                      |

Each difference is a finding with a `kind` (`missing-index`, `type-mismatch`,
…), the table and what was expected and found. Where the kind alone does not say
what to do, the finding carries a `note`, printed under it and present in
`--json`. For example, a database created with 4.2.2 or earlier keeps an index
the schema [no longer declares](#indexes):

```text
extra-index           "posts" (expected nothing, found posts_author_id_idx)
  the schema declares no index on "author_id" alone: lookups by it use index "posts_latest_idx", which starts with the same column; earlier releases of symmetria created this index as well. Drop it (DROP INDEX "posts_author_id_idx"), or keep it by declaring it: .indexes() on the table, or the indexes option of schema().
```

Without `--strict` the command exits with code 0, and its last line says so.

**Objects the schema cannot declare.** A generated column, an exclusion
constraint, a foreign key over several columns or an index the schema cannot
name would be reported on every run. List them under `unmanaged` in the config,
and `drift`, `adopt`, `repair` and `verify` leave exactly those objects as the
database has them:

```ts
export default defineMigrationConfig({
  schema: appSchema,
  directory: "./migrations",
  databaseUrl: process.env.DATABASE_URL,
  unmanaged: [
    { table: "users", column: "initial", generated: '"left"(full_name, 1)' },
    {
      table: "posts",
      constraint: "posts_views_no_overlap",
      definition: "EXCLUDE USING btree (title WITH =) WHERE ((views > 1000))",
    },
    {
      table: "posts",
      rowSecurity: true,
      reason: "the app connects as the owner",
    },
  ],
});
```

| Entry                                   | What it leaves alone                                                        |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `{ table, column, generated? }`         | The generation expression of a column the schema declares as a plain column |
| `{ table, constraint, definition? }`    | A constraint the schema does not declare                                    |
| `{ table, index, definition? }`         | An index the schema does not declare                                        |
| `{ table, rowSecurity: true, reason? }` | Row-level security on a table of a `rowSecurity: false` schema              |

[`pull`](#objects-outside-the-generated-schema) writes the first three for you.
`drift` lists what it left alone after the findings, and an entry that no longer
matches anything in the database is listed as `stale-unmanaged`, to be removed.
The price is that `generate` never sees these objects: a new database built from
the migrations lacks them unless a migration with custom SQL
(`generate <name> --empty`) creates them.

**Row-level security.** With
[`rowSecurity: false`](#tables-without-row-level-security) the schema promises
that no policy hides rows from the application. `drift` reports each table that
has row-level security switched on as `row-security`, also when the role it
connects as bypasses the policies. A policy on a table where row-level security
is switched off hides no row, and is not reported. If the application only
connects as roles the policies do not apply to, add the `rowSecurity: true`
entry above with your reason; if it also connects as a role they hide rows from,
remove `rowSecurity: false` from `schema()`. The entry vouches for one table to
`drift`; it is not the `rowSecurity: true` of `schema()`, which says that
policies do hide rows from the application.

When the database is some migrations behind the local chain (after a `rollback`,
or before a deploy), the pending changes are not drift and are not listed:
`drift` says how many migrations the database is behind and which one was
applied last.

A database that has applied none of the migrations is the exception: it is
compared with the latest snapshot, the way an existing database is checked
before [`adopt`](#adopting-an-existing-database). On an empty database, or after
every migration was rolled back, each table is therefore listed as missing, and
`--strict` exits with code 1.

`drift` compares with the latest snapshot only, so the older state is checked
only with `--verify-url` (or `verificationDatabaseUrl`): the applied migrations
are replayed in a disposable database and the two catalogs are compared.

**Pending migrations.** JSON output keeps `findings` empty and reports the
migration counts, last applied migration, pending work and differences under
`behind`. The value of `behind.verified` tells you whether the replay matched.
It is null if no check ran. Strict mode exits with code 1 only when the
comparison finds a difference.

**Incomplete migration.** There is no single snapshot to compare with. The
command names the migration, the error and the required repair, or tells you
that another process is still running it.

In JSON, `incomplete` identifies the migration ID, direction, statement, running
status and error. Strict mode exits with code 1 unless the migration is still
running.

`drift` inspects the connection's `current_schema()`, independently of
`metadataSchema`, and excludes the journal in its configured schema and the
undeclared tables listed in `ignoreTables` (config) or `--ignore-table <name>`
(repeatable): tables of another tool or service, or PostGIS `spatial_ref_sys`.

`adopt`, `repair` and `verify` leave the same tables out of every comparison,
including replayed historical boundaries, and the CLI always adds Prisma's
`_prisma_migrations`.

The partitions of a declared table are left out as well: `events_2026_01` of a
partitioned `events` is part of that table, not an extra one, so it needs no
`--ignore-table` and never stops `adopt`. Where the schema does not declare the
parent either, the parent is reported, like any undeclared table, and its
partitions are not listed beside it.

A table the schema declares is compared even when the list names it. `pull`
takes the same list (without the automatic `_prisma_migrations`, which it
reports).

`detectDrift`, `migrator`, `verifyMigrations` and `pullSchema` take the same
`ignoreTables` option, with nothing ignored by default.

### Squash migration history

`squash <name>` replaces the chain with one baseline migration that creates the
latest snapshot; databases that applied the old chain run `adopt`, which
verifies the live schema before rewriting recorded history (`adopt --to <id>`
chooses a baseline explicitly).

The new baseline comes from the snapshot. Custom SQL such as seeds, views and
functions may not be in it, so `squash` stops and lists the affected migrations.

It recognizes SQL in an `--empty` migration and compares generated `up.sql`
files with their original checksums. For older migrations without those
checksums it can only recognize the first case.

Copy that SQL into a migration after the baseline, or pass `--allow-custom-sql`
(`allowCustomSQL: true`) to drop it. An unchanged applied migration retains its
exact boundary.

If several replacement migrations have the same schema hash, use `--to` to
identify the intended baseline; data-only migrations cannot be distinguished by
their schema hash alone, so `adopt` refuses and names them, also on a database
without history, rather than record a seed that never ran.

Historical targets are reconstructed by replaying SQL into a disposable database
using `verificationDatabaseUrl` / `--verify-url`. The API can instead accept
`adopt({ to, snapshot })` when the supplied snapshot hash matches that target.
The latest target uses the shared snapshot directly.

### Transaction boundaries and checksums

**Where a batch commits.** By default a migration or rollback batch runs in one
transaction. A migration that adds an enum label ends its group. Run
`migrate --plan` to see the boundaries before applying the batch.

For example, suppose the first migration adds a `scheduled` label and the next
uses it as a default:

1. PostgreSQL adds the label and commits the first group.
2. The next group can now use `scheduled`. Using it in the transaction that
   added it would raise SQLSTATE 55P04.
3. If the second group fails, the new label stays committed.

<details>
<summary>How concurrent migration runners coordinate</summary>

All drivers use the same groups. Both official drivers hold a session-wide
advisory lock across the entire run.

A custom driver with transactions but no sessions locks each group separately
and rereads the journal before starting it. A second runner can acquire the lock
between groups and continue from the last commit. A rollback stops if the latest
migration changed, rather than reverting a different migration.

</details>

**Journal.** The default is `public._symmetria_migrations`. Override its schema
and table with `metadataSchema` and `metadataTable`. The journal always uses a
qualified name. Application tables and types follow the connection's search
path.

Migration and adoption create a missing journal schema inside the transaction.
Status and rollback do not. A run leaves an up-to-date journal definition alone,
so it does not lock out status checks.

**Checksums.** Applied checksums cover SQL in both directions and journal
entries, including schema hashes. Adding a migration leaves earlier checksums
intact. Missing, reordered or edited applied migrations fail before execution.

Line endings do not change the result. CRLF counts as LF, and checksums recorded
from CRLF files by earlier releases still match.

**Paths.** Config paths are relative to the config module. An explicit `--dir`
is relative to the working directory.

| Situation                                                                                         | What to expect                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An explicit directory is missing, or neither a config nor the default migrations directory exists | Commands that need migration history fail and name the path they checked.                                                                                                                                                        |
| The project has a config but no first migration                                                   | Migration, status, rollback, verification, squash and recovery commands exit successfully and tell you to run `symmetria generate <name>`. JSON includes `missingDirectory`. The dashboard explains this in place of its counts. |
| A program calls `loadMigrations` or `migrator` with a missing directory                           | The API reads an empty chain.                                                                                                                                                                                                    |

Dot-files such as `.DS_Store` are ignored in both the migrations directory and
`meta/`. Any other unexpected entry beside the two metadata JSON files is
rejected by name.

### Database URLs

Use a URL starting with `postgres://` or `postgresql://`. A bare `host:5432/app`
could make node-postgres connect to localhost instead, so the CLI rejects it.
Errors name the setting, never the URL. Surrounding whitespace, including a
trailing newline, is trimmed.

| Connection            | Where to set it                                   |
| --------------------- | ------------------------------------------------- |
| Project database      | `--database-url`, `databaseUrl` or `DATABASE_URL` |
| Verification database | `--verify-url` or `verificationDatabaseUrl`       |

For a Unix socket, use `postgres:///app?host=/var/run/postgresql`. The project
database also accepts a directory such as `/var/run/postgresql`.

**Passwords.** A raw slash, question mark or hash can end the host section
early. If an `@` then appears after the host, the CLI rejects the URL. Encode
these characters in the password:

| Character | URL encoding |
| --------- | ------------ |
| `/`       | `%2F`        |
| `?`       | `%3F`        |
| `#`       | `%23`        |
| `@`       | `%40`        |

The verification server needs a URL, since a database of it has to be named: a
socket directory alone is refused there. `verifyMigrations`,
`migrator({ verificationDatabaseUrl })` and `testDatabase` hold their URL to the
same rule.

### Discard an unapplied migration

Use `discard` to remove the most recent local migration before any database has
applied it.

`discard` asks the configured database before it takes a migration back, and
also refuses while another process holds the migration lock there (a `migrate`
whose transaction is still open has written its journal row where no other
session sees it); `--force` does not override that.

A migration that stopped part-way there (an online one whose statement failed)
is neither applied nor unapplied, and `rollback` refuses it. `discard` says so
and names the two ways on with [`repair`](#repair-an-incomplete-migration). Undo
by hand what the migration did and run `repair --action retry`: it is pending
again and is discarded as it is. Do not roll back then: nothing of it is
applied, so `rollback` would revert the migration before it. Or finish by hand
what it began, run `repair --action complete`, roll it back, then discard it.

A run that has read the directory and holds no lock yet is covered from both
sides: `discard` asks again while it holds the directory's own lock, and
`migrate`, `rollback`, `adopt` and `repair` read the directory again once they
hold the migration lock.

A run that finds a migration gone or changed since it first read it stops with
`the migrations directory changed after this run read it` and applies nothing
more; a migration added meanwhile is left for the next run.

When both start at the same moment, both may stop; run them again.
`discardMigration({ confirm })` is where the CLI asks: `confirm` is called with
the directory locked and the migration about to leave, and its rejection keeps
the migration.

### Edit up.sql and down.sql

Generated down SQL restores schema structure; it cannot recreate deleted data.
Data backfills and nontrivial conversions can be added to the SQL before
applying.

Constraint violations or enum values that cannot be narrowed cause an atomic
rollback of the current transactional group. The runner manages transaction
boundaries; explicit `BEGIN`, `COMMIT` and savepoints in migration files are
rejected.

Statements split the way psql splits them: SQL-standard function bodies
(`CREATE FUNCTION … BEGIN ATOMIC … END`, including `CASE … END` inside) and
parenthesized `CREATE RULE … DO ALSO (…; …)` action lists stay one statement,
for execution, `--plan` and lint alike.

### Schema diagrams

Use `symmetria graph schema.html` to generate a searchable, standalone browser.
[Open the example schema](https://symmetria.nokturnal.dev/schema.html) and click
a relation to focus on that table and its neighbours. `--compact` collapses the
initial column lists. Use `--force` to replace an existing file.

`symmetria graph [file]` renders the declared schema, or the latest migration
snapshot when the config declares none, as a Mermaid `erDiagram`. Without a file
it prints the diagram; a `.md` target gets a `mermaid` fence, any other file
receives the bare diagram, and existing files need `--force`.

Entities list each column with its SQL type (enum columns show the enum type),
`PK`, `FK` and `UK` markers and `nullable` / `identity` notes.

A column name Mermaid cannot take as an attribute (a space, a quote, a leading
digit) is written with `_` in their place (`First Name` as `First_Name`, `2fa`
as `_2fa`) and its real name in the note; a relation label with such characters
is quoted.

`--compact` prints entities and relations only. Edges read parent to child: `||`
exactly one parent, `|o` optional parent (nullable foreign key), `o{` many
children, `o|` at most one child (unique foreign key); `--` marks identifying
relations whose foreign key is part of the child's primary key (junctions,
one-to-one detail tables) and `..` the others.

`--json` returns `{ tables, edges }`; `schemaGraph(snapshot)` and
`renderMermaid(graph, { fenced, compact })` do the same in code.

### Adopting an existing database

Start with [the import walkthrough](switching.md#inspect-the-existing-database).
You can read from the imported tables before you decide to move migration
history. Run `adopt` only after the baseline matches the existing database.

#### Import tables with pull

`symmetria pull [file]` introspects the connection's `current_schema()` and
writes a schema module (default `src/database/schema.ts`, where `init` looks for
it). `pull` does not replace a file unless you name it and pass `--force`:
`symmetria pull src/database/schema.ts --force`. Without a file name it stops
when `src/database/schema.ts` exists, with `--force` too, because that file may
be the schema your application is written against.

The connection comes from `--database-url`, the config when it loads, or
`DATABASE_URL`, so the command also works before any config exists. Tables are
declared in the keyed-callback form so declaration order and cycles do not
matter:

```ts
export const appSchema = schema({
  postTags: ({ posts, tags }) =>
    link({
      post: posts,
      tag: tags,
    }),
  posts: ({ users }) =>
    table({
      id: int.auto,
      author: one(users).cascade,
      editor: maybe(users.inverse("postsByEditor")).noIndex.setNull,
      title: text,
    }),
  tags: table({
    id: int.auto,
    name: text.unique,
  }),
  users: table({
    id: int.auto,
    email: text.unique,
    posts: many,
    postsByEditor: many,
  }),
});
```

Here `posts.editor_id` has no index in the database, so the key says `.noIndex`;
`author_id` has one, which is the default and needs no word.

#### What pull maps directly

- **Names.** `pull` chooses the `casing` that fits most table and column names
  and adds `.named()` for the rest.
- **Identities and defaults.** `integer`, `bigint` and `smallint` identities
  keep their generation mode (`int.auto`, or `int.auto.byDefault` for
  `GENERATED BY DEFAULT`). Literal defaults, `now()`, `gen_random_uuid()` and
  `uuidv7()` are preserved.
- **Types.** Standard text, boolean, UUID, jsonb, numeric, date, time, interval,
  binary and network columns and their arrays map to the
  [corresponding builders](#numeric-precision-dates-and-json). The import keeps
  timestamp precision, string limits and collations.
- **Enums.** Each enum in the imported schema becomes `oneOf()`. A type shared
  by several columns or named differently from `<table>_<column>_enum` keeps its
  name through `.typeName("Role")` on each column.
- **Keys and relations.** `pull` recognizes composite primary keys,
  single-column unique constraints and single-column foreign keys to a primary
  or unique key, including `ON UPDATE CASCADE` and `RESTRICT`. A nonstandard
  column name uses `.column("<name>")`, a unique target uses `.by("<column>")`.
  A primary key made of exactly two such foreign keys identifies a junction
  table.
- **Indexes and checks.** Indexes keep their ordering, operator classes, key
  collations, `INCLUDE` columns, predicates and storage parameters. A plain
  single-column B-tree index named `<table>_<column>_idx` becomes `.index`.
  Derived names over 63 bytes are recognized by their hash. Other names are
  preserved exactly. `pull` also imports CHECK constraints. One whose derived
  name is over 63 bytes is the exception: the hash at its end hides the key it
  was declared with, so `pull` names it by the readable part and prints the
  `RENAME CONSTRAINT` statement that gives it the name the pulled schema
  expects.
- **Names beyond ASCII.** A name in lowercase letters or letters without case of
  any script (`заказы`, `注文`, `straße`) is its own key. A foreign-key column
  `заказ_id` becomes the relation `заказ`, and an index named
  `<table>_<key>_idx` is declared by its key. A name with capitals, spaces or
  other signs gets a key made of its letters and keeps the name through
  `.named("<name>")`.

#### Conditions and computed index keys

`pull` translates checks, index filters and computed index keys when the builder
can reproduce the expression PostgreSQL stored. This covers:

- Comparisons with literals, other columns and nulls, including distinctness.
- Lists, ranges, pattern matching and logical combinations.
- Enum labels, boolean columns, timestamps and arithmetic.

For example, these expressions compare two computed numbers and combine two
filters:

```ts
users.score.plus(1).above(users.lower.multiply(2));
and(t.status.is("active"), t.deletedAt.is(null));
```

A division is declared as PostgreSQL computes it: `items / 2` between integers
is `boxes.items.quotient(2)`, which drops the remainder as the database does,
and `divide()` stands only for a division of `numeric` or `double precision`
values, which is exact in the database too.

The rest stays a boolean expression, ``sql<boolean>`(length(${t.name}) > 0)` ``:
function calls, casts the DSL would not write, and literals of another type than
the column (a `bigint` compared with an integer literal uses another operator
than `big.below(10n)`).

So does every condition that names a `json` or `jsonb` column, or a column of a
domain over one (`payload IS NOT NULL`, a comparison of two such columns): the
DSL's `is(null)`, `isNot()` and comparisons count a stored JSON null as NULL,
which is another condition, so the text stays as the database holds it.

One stored as `((…) = true)`, as older pulls declared it, loses the comparison.
A schema written with the DSL, migrated and pulled back needs no migration, and
pulling a database built from a pulled schema gives back the same schema. The
one exception is a CHECK whose derived name is over 63 bytes: it comes back
under a shorter key, and the migration is the rename `pull` printed.

A name that collides with an import, a local declaration or a reserved word gets
an alias in callbacks. For example, `({ date: dateTable }) => …` leaves the
`date` column builder available.

A table whose name `schema()` reserves as a key (`then`, `constructor`,
`prototype`) gets another key and keeps its name:
`thenValue: table({ … }).named("then")`. So does a table whose key would be
`toString`, `valueOf` or `toJSON`. `schema()` accepts these keys, but JavaScript
calls them by itself, and with a table under one of them `` `${db}` `` throws.

#### Review pull warnings

Start with the `// pull:` comments in the generated module and the command's
review list. With `--json`, each entry in `warnings` has a `code` and may
include a suggested `fix`. Review the SQL before applying a fix. Run `pull`
again and compare the new module with the first one.

**Constraint names.** The imported schema keeps the meaning of a constraint
whose name differs from the default for a primary, unique, foreign or check key.
The suggested fix renames it. This includes junction keys such as Prisma's
`_CategoryToPost_AB_pkey`.

**Serial columns.** An imported serial column keeps its `nextval()` default, but
migrations from the module do not create the sequence. For a sequence owned by
one integer column and used by no other column, the suggested fix:

1. Drops the default, then detaches and removes the old sequence.
2. Creates a `BY DEFAULT` identity. It starts above both the highest stored ID
   and the last sequence value, so neither gets issued again.
3. Keeps explicit IDs working. Once all clients stop supplying IDs, migrate to
   `int.auto` with `SET GENERATED ALWAYS`.

A shared or independently created sequence keeps its default. You get a
`sequence` warning without a fix because removing it could break other users.

**Unsupported types.** Types without a builder, enums from another schema and
arrays of enums use `customType()` with a pass-through codec. The result
contains the driver's native values.

PostgreSQL 15 and later also allow a negative decimal scale or a scale greater
than the precision. The numeric builder does not, so the import uses a custom
type with a numeric base. For example:

```ts
const fraction = customType<Decimal>("numeric(3,5)", { base: "numeric" });
```

This preserves decimal text and numeric comparisons. Conditions stay as raw SQL
when the builder would reject the literal or produce different SQL. Examples
include comparing a small integer with 40000, putting a literal first in
`7 > score` or explicitly casting a value that is already numeric. Drift checks
compare the stored expression, not just the rows it matches.

**Domains.** The module declares the innermost base type. A bigint domain
returns a bigint, a numeric domain returns a decimal string and a timestamp with
time zone returns a Date, including in nested results and batches. If no builder
exists for the base, the driver supplies its native value.

The database owns the domain's checks and nullability. Migrations do not create
the domain. Each one appears under `custom-type`.

#### Foreign keys and unique constraints

- A foreign-key column takes the referenced key's type and collation; one whose
  collation differs from its key's is listed.
- A column made unique by a unique index named like the constraint
  (`User_email_key`, as Prisma does) is declared `.unique`; the fix
  `ADD CONSTRAINT … UNIQUE USING INDEX …` turns the index into that constraint
  in place, without rebuilding it.
- Composite, deferrable or cross-schema foreign keys, `ON UPDATE SET NULL` /
  `SET DEFAULT`, and foreign keys to columns without a primary-key or `UNIQUE`
  constraint stay plain columns. A column with more than one foreign key is
  declared with one of them, the one named `<table>_<column>_fkey` or else the
  first by name; each other one is listed with its definition, and a database
  built from the schema lacks it.
- Multi-column unique constraints become unique indexes of the same name. A
  deferrable constraint gets a warning without a fix. It can wait until the end
  of a statement or transaction, while an index rejects even a temporary
  duplicate immediately.
- Operator class parameters such as `gist_trgm_ops (siglen = 64)` appear in the
  warnings. The generated index uses the operator class's defaults.

#### Generated columns and full-text indexes

`pull` reports exclusion constraints, `NULLS NOT DISTINCT` indexes and
constraints, generated-column expressions and partitions without declaring them.
There is one exception for full-text search.

`pull` can reconstruct a full-text search when all of these conditions hold:

1. The generated column is nullable and has the expected name, such as
   `aboutWords`.
2. Its expression exactly matches what `fullText()` would generate.
3. It has the expected GIN index and no other indexes or constraints.
4. The source columns have supported types. These include text, UUIDs, numbers,
   network addresses, times, JSON, supported custom types and domains. A search
   vector can accompany one of those columns.

When these conditions hold, the generated module declares the search and `drift`
finds no difference. Other generated columns stay plain columns with warnings.

> **Check warnings for stored search vectors.** Migrating a plain column in
> place of the generated one would drop the stored documents and leave an empty
> column that nothing populates.

Even a hand-written expression that produces identical words can differ in its
casts or grouping. A document made only of search vectors does not record the
language. A domain over a non-text type without a matching builder, such as
`cidr` or `macaddr`, can also change how a value is read.

#### Objects outside the generated schema

- Views, materialized views and triggers are listed: the schema neither declares
  nor manages them, so migrations leave them alone.
- More that exists only in the database is listed, each under its own code, so
  nothing disappears without a word:
  - `inheritance`: a table created with `INHERITS`. Parent and child are
    declared as two separate plain tables, so a database built from the schema
    does not show the child's rows in the parent.
  - `row-security`: a table with row-level security switched on, or with
    policies. The schema declares neither, so a database built from it leaves
    every row visible and writable. Do not pass `rowSecurity: false` to
    `schema()` for such a database unless the application always connects as a
    role the policies do not apply to.
  - `function`: functions and procedures of the schema that no extension owns,
    in one entry that names them (the first ten when there are more).
  - `sequence`: sequences no column owns, in one entry, each column whose
    default draws from a shared or free-standing sequence, and each identity
    column whose sequence has options (`START WITH 1000`, `INCREMENT BY 10`):
    `.auto` numbers from 1 by 1.
  - `unlogged`: an `UNLOGGED` table, which the schema declares as an ordinary
    one; the fix is `ALTER TABLE … SET LOGGED`.
  - `storage-parameters`: a table created `WITH (fillfactor = 70, …)`. The
    schema declares no table storage parameters, so a database built from it
    creates the table with the defaults.
  - `rule`: a rule (`CREATE RULE`) on a table, with its definition. The schema
    does not manage rules, so migrations neither create nor drop it.
  - `foreign-table`: a foreign table, with its server. It is not declared, so
    queries cannot reach it through the schema.
  - `other-schema`: how many tables live in other schemas, per schema. `pull`
    reads one schema (the connection's current one), so those tables are not in
    the generated module. System schemas and tables owned by extensions are not
    counted.
- A generated column is declared as a plain column, and an exclusion constraint
  is left out. `pull` lists both in an `unmanaged` export of the module, and
  `init` passes that export to the migration config, so `drift` and `adopt`
  accept them ([what the list does](#detect-schema-drift)).
- An index that an earlier release created by default and the current one does
  not (the one-column index beside a longer one, the one-column junction index)
  is declared with a `// pull:` comment that says what removing the line would
  do. The schema then matches the database: no drift, and no migration until you
  delete the line.
- `temporal-key`: a `PRIMARY KEY` or `UNIQUE` constraint of PostgreSQL 18 whose
  last column is `WITHOUT OVERLAPS`. The schema cannot declare it, so `pull`
  writes the constraint to the `unmanaged` export. A unique one is left
  undeclared. For a primary key the columns are still declared as a plain key,
  which the table needs to be read and written by; a database built from the
  migrations then accepts overlapping ranges until a migration with custom SQL
  (`generate --empty`) replaces the key. Without the entry `drift` reports the
  key and `adopt` refuses.
- `junction-index`: a many-to-many junction whose second key has no b-tree index
  over every row. It has none, or only a partial, hash or expression index,
  which does not serve the same lookups. The schema gives every junction that
  index and has no way to leave it out, so `drift` reports it as missing and
  `adopt` refuses until it exists. The entry carries the `CREATE INDEX`
  statement to run (add `CONCURRENTLY` on a large table); the index you have
  stays declared as it is.
- Prisma's `_prisma_migrations` history table is skipped and listed.
- Tables named in `ignoreTables` (config) or `--ignore-table <name>` are left
  out with their indexes, triggers and the enum types only they use, without a
  review entry; a foreign key pointing to one stays a plain column and is
  listed.

#### Moving from Prisma

Point `pull` at the database Prisma manages. The generated module preserves the
database's spelling so queries can run against the existing tables.

| Prisma schema                   | What the generated module keeps                                                     |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| Table and column names          | Original casing and explicit SQL table names such as `.named("User")`               |
| Dates and decimals              | Timestamp precision and decimal limits, such as `timestamp(3)` and `numeric(12, 2)` |
| Other column types              | Big integers, jsonb and text arrays                                                 |
| Relations and indexes           | Cascading key updates, unique columns and the exact names of `@@index` indexes      |
| Enums                           | The enum name and labels, for example `oneOf("USER", "ADMIN").typeName("Role")`     |
| Implicit many-to-many relations | Junction tables such as `_CategoryToPost` with columns `A` and `B`                  |

`drift` then lists only what the warnings announced: each `User_email_key`-style
unique index (fixed by the suggested `ADD CONSTRAINT … USING INDEX`), the
junction keys Prisma names `_CategoryToPost_AB_pkey` (fixed by
`RENAME CONSTRAINT`) and `SERIAL` ids (the fix makes them `BY DEFAULT`
identities that continue after the existing rows).

The CLI leaves Prisma's `_prisma_migrations` out of `drift`, `adopt`, `repair`
and `verify` (the `detectDrift` API reports it unless `ignoreTables` names it),
so the table can stay while Prisma still deploys. The move order:

1. `pull`, apply the fixes you accept, `pull` again.
2. Point the config at the module and run `drift` until only intended findings
   remain.
3. `generate initial`, then `adopt` on each existing database, so Symmetria owns
   the migrations from there.
4. Once no deployment runs `prisma migrate` any more, drop `_prisma_migrations`
   (by hand or in a `generate <name> --empty` migration).

**Moving gradually: Prisma and Symmetria side by side.** Nothing has to switch
at once. Right after `pull`, Symmetria reads and writes the tables Prisma
created, while the Prisma client keeps running against the same database; none
of the suggested fixes is needed for that.

The fixes are what `drift` and `adopt` need, and each one leaves the Prisma
client working: enum types keep the names the client uses (`"Role"`), renamed
constraints are not used by the client, unique indexes become constraints in
place, and the serial fix keeps `BY DEFAULT` identities, so ids the client or a
seed script supplies are still accepted while new rows continue after the
existing ones.

`@updatedAt` is set by the Prisma client, not by the database: rows Symmetria
writes need an explicit `updatedAt`. Once Symmetria owns the migrations, stop
running `prisma migrate`, which would see Symmetria's changes as drift; parts of
the application that still use the Prisma client can regenerate it from
`prisma db pull`.

Point the config at the generated module. Run `drift` until only intended
differences remain, then run `generate initial` and `adopt`.

For programmatic use, call `pullSchema` with an executor. You can also specify
the application schema, journal location and tables to ignore. The result
includes the generated source, schema name, tables, enumerations, extensions and
warnings. `pull` includes extensions that the tables, indexes, defaults and
constraints it reads depend on. An extension used only in application SQL needs
an explicit entry in the schema's `extensions` option.

### Execution modes, timeouts and plans

`generate <name> --transaction batch|each|none` records the execution mode in
the shared journal. The API accepts the same `transaction` option:

- `batch` (default): adjacent batch migrations commit atomically as one group; a
  migration that adds enum labels ends its group, because the next migration may
  use the new label.
- `each`: commit this migration separately; earlier groups remain committed if
  it fails.
- `none`: each SQL statement commits independently. Use for
  `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY` or `VACUUM`.

Both directions use the recorded mode. `batch` and `each` work with every
driver. `none` runs statements outside a transaction and needs a driver with
pinned sessions, as both official drivers have; with a custom driver that only
runs whole transactions, `migrate` refuses such a migration before anything is
applied.

#### Connections and pooling

Run migrations over a direct connection or a session-pooled one, not through a
pooler in transaction mode (see
[transaction pooling](#transaction-pooling-pgbouncer)): there a session's
statements can reach different server connections, so a session advisory lock
would not keep two deploys apart.

The runner checks before taking its lock: when a second connection from the
driver's pool answers from the same PostgreSQL process as the migration session,
or the session's own statements come from two processes, the connection pools
transactions.

`migrate`, `rollback`, `adopt`, `repair` and `--plan` then run as with a
transaction-only driver: every group in its own transaction under
`pg_advisory_xact_lock`, with `SET LOCAL` timeouts, re-reading the journal.

A `none` migration is refused before anything runs ("…this connection pools
transactions (such as PgBouncer with pool_mode=transaction)…"). The second
connection gets up to ten seconds to open, which covers a slow connection to a
distant server (TLS and a password exchange over a long round trip).

A pool of one connection (`max: 1`), or one whose other connections are all in
use, cannot answer, nor can a connection that takes longer to open, and a
session alone cannot tell, because a pooler hands a lone client the same server
every time.

Such a driver is treated like a pooled one, which is safe on a direct connection
too, and a `none` migration is refused with the reason ("…the pool gave it no
connection: its pool has a single connection, or other work holds the others…"
or "…it did not answer within 10000ms…"), so give the driver a connection to
spare for `none` migrations.

If the check was misled (a busy pooler handed the server to another client) and
a migration transaction later lands on another server process, the run stops
with "the migration session moved from PostgreSQL process …" before that
transaction changes anything.

With hosted poolers, point `databaseUrl` (or `DATABASE_URL` for the CLI) at the
direct or session-mode address for migrations.

#### Preview a migration plan

```sh
symmetria migrate --plan --json
symmetria rollback --steps 2 --plan
```

Plans include SQL, migration IDs, execution modes and transaction group numbers;
they do not execute migrations. Config/API settings `advisoryLockTimeoutMs`,
`lockTimeoutMs` and `statementTimeoutMs` use milliseconds and default to 10,000,
5,000 and 600,000 respectively.

A zero advisory timeout tries the lock once; zero disables the PostgreSQL DDL or
statement timeout. The default statement timeout does not apply to the
statements of a `transaction: "none"` migration: it would cancel a long
`CREATE INDEX CONCURRENTLY` after ten minutes and leave an invalid index and an
incomplete migration behind.

Nor does the default lock timeout apply to the statements of such a migration
whose waits block no reads or writes: `CREATE INDEX CONCURRENTLY`,
`DROP INDEX CONCURRENTLY`, `REINDEX … CONCURRENTLY` and an
`ALTER TABLE … VALIDATE CONSTRAINT` with no other action.

A concurrent build waits for every older transaction in the database, so a
five-second timeout would cancel it whenever any report or job runs longer;
these statements wait under a SHARE UPDATE EXCLUSIVE lock, behind which no query
queues.

The other statements of the migration (`ADD CONSTRAINT … NOT VALID`,
`SET NOT NULL`, `DROP CONSTRAINT`) take locks that reads and writes would queue
behind, and keep the default. So does `DETACH PARTITION … CONCURRENTLY`: its
last step takes an ACCESS EXCLUSIVE lock on the partition, and every query of
the partition would wait behind it.

A `statementTimeoutMs`, `lockTimeoutMs`, `--statement-timeout` or
`--lock-timeout` you set yourself applies to every statement. Session settings
are restored when the operation finishes. The CLI cancels work on
SIGINT/SIGTERM; the API accepts an `AbortSignal`.

#### Check status and track progress

`status` reads the journal without taking the migration lock, so it reports
while another process is migrating.

A `none` migration is recorded as `incomplete` before its first statement runs;
while another session holds the migration lock, `status` reports it as running
in another process (`running: true` in `--json` and the API) and exits with
code 0.

Without a lock holder it was interrupted or failed: `status` says "repair
required" and exits with code 1, as for a failure.

When a `migrate` gives up waiting for the lock, its timeout error names the
PostgreSQL process that holds it: a migration still running there, or the server
process of one whose client went away while PostgreSQL still runs its statement.
A running migration only adds rows to the journal, which never blocks the read.

The journal is locked only while a migration creates it or adds the columns an
older journal lacks; `status` (and `lint --pending`, which reads it the same
way) waits at most two seconds for that lock and then fails with a message
saying the journal is locked, instead of hanging.

`onEvent(event)` is a synchronous observer for `statement-start`,
`statement-end` and `statement-error`. Events include migration ID, direction,
one-based statement number, SQL and, after execution, duration.

A `MigrationExecutionError` identifies the migration, direction and statement.
It includes the SQL, SQLSTATE, PostgreSQL's detail and the underlying exception
as `cause`.

That stays the error when the connection is lost during the statement (its
server process terminated, a failover): cleanup that fails on the lost session
afterwards adds a line to the message ("Afterwards, restoring the session
settings and releasing the migration lock failed too: …") instead of replacing
it, and a `none` migration's error is written to the journal over a fresh
connection.

That write is tried again for up to ten seconds while the pool hands out
connections lost with the session; a new connection the server refuses, or an
abort (Ctrl-C), ends it at once, and the message says the journal does not
record the error.

An attempt still waiting for its connection then writes nothing when it gets
one, and the CLI prints the error and exits without waiting for it.

An abort cancels the session's statement only while one runs. `driver.close()`
waits for such an attempt until its connection opens or fails: Bun.SQL gives up
after its `connectionTimeout` (30 seconds by default), while node-postgres waits
for good on a server that accepts connections but never answers, unless
`connectionTimeoutMillis` is set.

The CLI sets it for its own driver, from `--connect-timeout` (30 seconds by
default).

A listener that throws at `statement-start` or `statement-end` stops the run
with its own error, as any failure at that point would. One that throws at
`statement-error` does not replace the statement's failure: that stays the error
the caller gets and the journal records, with a line for the listener ("The
onEvent listener threw when told of this failure: …").

The listener is synchronous: a promise it returns is not awaited at any of the
three events, and the run goes on while it is pending.

Nothing it returns is started either: a Symmetria read or write returned from
the listener (`(event) => db.log.insert(…)` without `await`) is not sent.

A promise's rejection is caught, so it never ends the process as an unhandled
rejection; at `statement-error` it is added to the message like a throw when the
promise has failed by the time the listener returns (an `async` listener that
throws before its first `await`), and dropped when it fails later.

### Online DDL and recovery

`generate <name> --online` sets `transaction: "none"` and generates concurrent
indexes, `NOT VALID` / `VALIDATE CONSTRAINT` phases for checks and foreign keys,
and validated checks before setting existing columns to `NOT NULL`.

New unique constraints on existing columns use a concurrent unique index
followed by `UNIQUE USING INDEX`. Additive enum changes use
`ALTER TYPE ... ADD VALUE` in both modes (PostgreSQL 12+), preserving the type
OID and dependent columns without a table rewrite.

Inside a transaction a new label cannot be used before commit, so a
transactional migration whose defaults or CHECKs already need the new label, or
that turns a column of another type (text, another enum) into the enum, whose
rows may hold the new label, rebuilds the type instead; `--online` commits each
statement and keeps `ADD VALUE`.

Enum removals and reordering rebuild the type and rewrite dependent columns. A
changed default is replaced by a single `SET DEFAULT`, so no commit boundary
leaves the column without one.

A foreign key whose actions change (`ON DELETE`, `ON UPDATE`) while its table,
column and target stay is replaced the same way, by one statement that drops it
and adds it again `NOT VALID`, followed by `VALIDATE CONSTRAINT`. Each online
statement commits by itself, so two statements would leave the table without the
key in between, and a row written then could point at nothing and make the
second statement fail. A key whose table or column is renamed, or whose column
changes its type, in the same migration cannot be replaced in place: it is still
dropped first and added after that change, and `lint` says that the table is
without the key in between.

For populated tables, introduce nullable columns first, deploy compatible code,
backfill in bounded batches, then generate a separate validation migration.
Online execution does not eliminate every lock: constraint attachment and
metadata changes still acquire short-lived locks. Review both SQL directions.

#### Repair an incomplete migration

Before nontransactional SQL starts, the journal stores `incomplete`, direction
and a confirmed-statement count. Success changes it to `applied` (or removes it
after rollback). Failure or disconnect leaves a durable recovery boundary;
subsequent migrate, rollback and adopt refuse to proceed.

```sh
symmetria status --json
# Inspect and reconcile the affected objects and data, then choose a boundary:
symmetria repair 000003_email_index --action retry --verify-url "$VERIFY_DATABASE_URL"
# Or finish the migration manually and confirm its final schema:
symmetria repair 000003_email_index --action complete --verify-url "$VERIFY_DATABASE_URL"
# Without a verification server: the snapshot from before the migration was generated.
git show HEAD~1:migrations/meta/snapshot.json > before.json
symmetria repair 000003_email_index --action retry --snapshot before.json
```

`retry` verifies the schema at the starting boundary and resets the journal so
the unchanged SQL can run again. `complete` verifies the destination boundary
and records completion.

`meta/snapshot.json` holds the latest snapshot, and `meta/migration.json` the
one from before the latest migration (`undo`, written by `generate`; a `squash`
baseline and migrations generated before 3.3.0 have none).

So `complete` on the latest migration needs nothing more, and neither does
`retry` of it when `undo` is there and no verification server is configured.

Other boundaries are verified either by replaying the chain on the
`--verify-url` server or against the snapshot of that point passed with
`--snapshot <file>`: `meta/snapshot.json` as version control has it from before
the migration was generated. Its hash must match the journal's, so another
snapshot is refused.

The API is `runner.repair({ id, action, snapshot? })`. A crash may occur after
PostgreSQL commits but before the statement count is saved; that count is not an
exactly-once guarantee. Reconcile data changes as well as schema before repair.
Schema verification cannot establish whether a backfill, external function or
other data-only operation has already run.

Generation and squash use a durable filesystem publication journal. After a
process crash, `symmetria recover` restores the previous files or finishes
cleanup of a committed publication, and removes the staging directory
(`.symmetria-XXXXXX`) of a generator that stopped before it published anything.

It refuses a lock owned by a live process or another host, and keeps a staging
directory whose `backup/` holds files that no publication record accounts for,
naming it. With no lock left behind it prints `Nothing to recover`
(`recoverMigrationFiles` resolves `false`, and `true` after a recovery).

Keep the SQL directories and both shared metadata files on the same filesystem.
A lock without readable ownership metadata requires manual inspection; the error
names the lock directory. While a lock exists, every command that reads the
migrations stops with a message that names `symmetria recover`.

Ctrl-C or SIGTERM during `generate`, `squash` or `discard` stops before anything
is published and leaves no lock; once the files are being published, they are
published. `generateMigration`, `squashMigrations` and `discardMigration` take
the same `signal`.

### Disposable-database verification

```sh
symmetria verify --verify-url "$VERIFY_DATABASE_URL" --json
```

`verify` requires `--verify-url` or `verificationDatabaseUrl` in the config; it
never falls back to the application `DATABASE_URL`, because it creates and drops
databases on the server it is pointed at. The connection needs `CREATEDB`
permission.

Kit creates uniquely named databases from `template0`, executes migration SQL
there, and drops them in `finally`. It checks a fresh installation against the
latest snapshot, then upgrades each boundary, rolls it back, compares catalogs
and reapplies it.

The drop is sent again, up to four times, over a new connection when the
administrative connection was lost in the meantime. When that connection is lost
while `CREATE DATABASE` runs, Kit cannot know whether the statement reached the
server: for about two seconds it looks for the database and for the session
creating it, ends that session and drops the database.

If neither shows up in that time, the error says that the database may still
appear, with its name and the `DROP DATABASE` to run by hand; a database that
cannot be dropped is named the same way.

When the verification had failed already, that failure is not lost: it is the
`cause` of this error, or, for a `MigrationExecutionError`, stays the error and
gains the line.

A hard process or server crash can still leave a `symmetria_verify_*` database
for manual cleanup; Kit never drops a database another run created. Use a
PostgreSQL instance matching the deployment version and required extensions.

For representative-data tests, use config `verify.beforeMigration` /
`verify.afterMigration`, or the equivalent `verifyMigrations` API hooks:

```ts
import { verifyMigrations } from "symmetria-kit";

await verifyMigrations({
  directory: "./migrations",
  url: process.env.VERIFY_DATABASE_URL!,
  beforeMigration: async ({ driver, migration, phase }) => {
    if (migration === "000002_add_note" && phase === "up") {
      await driver.execute({
        sql: "INSERT INTO users (name) VALUES ($1)",
        parameters: ["existing user"],
      });
    }
  },
  afterMigration: async ({ driver, migration, phase }) => {
    // Assert application-specific data invariants using this disposable driver.
  },
});
```

Hooks run during the upgrade/rollback/reapplication pass; `phase` is `up`,
`down` or `reapply`. Configure `verify.schemaName` for a non-public application
schema.

Managed catalog checks cover tables, columns, constraints, indexes and enums;
use hooks for data preservation and custom SQL objects such as functions and
views. Historical snapshots remain unnecessary.

`connectionTimeoutMs` limits how long the verification server may take to accept
each connection (the CLI passes `--connect-timeout`); it is a whole number of
milliseconds from 0 (no limit) to 2147483647, and anything else is refused.

The error names the server's host and port, also when the URL gives them as
`?host=…&port=…`, never its credentials. `onConnect` is called each time a
connection to it opens.

### Migration APIs and test databases

Import these functions from `symmetria-kit`:

| Task                                      | API                                         |
| ----------------------------------------- | ------------------------------------------- |
| Describe the schema and generate SQL      | `migrationSnapshot`, `createSchemaSQL`      |
| Compare versions or check a live database | `diffSchemas`, `detectDrift`                |
| Review changes before applying them       | `lintMigration`, `lintMigrationSQL`         |
| Write or consolidate migrations           | `generateMigration`, `squashMigrations`     |
| Read the chain or its latest state        | `loadMigrations`, `loadMigrationState`      |
| Verify or recover local files             | `verifyMigrations`, `recoverMigrationFiles` |

Create a runner with `migrator({ driver, directory })`. Use `status` and `plan`
to review work, `migrate` and `rollback` to apply or undo it, and `repair` or
`adopt` to reconcile the journal.

`loadMigrationState` returns the migrations, current snapshot and optional undo
information.

`loadMigrations` returns the SQL chain and checksums; historical migrations do
not carry snapshots.

The one exception is `undo: { migration, snapshot }`, the snapshot from before
the latest migration, which `generate` keeps in the journal so that `discard`
can take that migration back; it is absent after a squash or a discard.
`generateMigration` and `squashMigrations` also return the new snapshot.

Pass an executor and a snapshot to `detectDrift`. The application schema
defaults to `current_schema()` unless you set `schemaName`. The journal defaults
to `public._symmetria_migrations`, matching the migration runner. Set
`metadataSchema` and `metadataTable` to use a different journal.

#### Isolate tests with testDatabase

`symmetria-kit/testing` exports `testDatabase({ url, schema })`: it creates an
isolated PostgreSQL schema, runs the DDL, binds a pool whose `search_path`
points at it and drops everything on `close()`.

Extensions the schema needs (`vector` for a search by meaning or a column
declared with `vector(n)` or `halfvec(n)`, also without `extensions: ["vector"]`
in the schema options, and `pg_search` for `bm25()`) are created in the
database's default schema when they are missing, together with an extension they
require. That needs a role allowed to create them. Their schemas follow the test
schema on the `search_path`, so their types and operators resolve without a
`searchPath` option. The extension stays installed for later tests.

Start-up settings in the URL's `options` parameter (`-c TimeZone=…`,
`-c statement_timeout=…`) apply to the test pool as well; the test schema's
`search_path` is added after them, so it wins over a `search_path` they set.

The URL starts with `postgres://` or `postgresql://`; other text, also a URL
with only the scheme forgotten (`host:5432/db`, which node-postgres would read
as localhost), is refused before anything is created.

White space around it is dropped, a URL whose host comes in the query
(`postgres://user:password@/db?host=/cloudsql/…`) is accepted, and one with an
`@` after its host is refused, as on the command line.

`close()` called inside a session or transaction of the fixture's own driver is
refused by that driver, as its own `close()` is there. The fixture then drops
nothing and stays usable: call `close()` again after the session or transaction
has ended.

## Development

From the repository root, use the versions pinned in `package.json` and
`.node-version`. Start with the checks that don't require PostgreSQL:

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun run test
bun examples/queries.ts
```

For the full suite, use a test database where the role can create schemas and
temporary databases. Set the URL once so the installed-package checks also
exercise the quick start and adoption:

```sh
export SYMMETRIA_TEST_DATABASE_URL=postgres://user:password@localhost/testdb
bun run check:release
```

`tsdown` builds both workspace packages, including declarations, source maps and
package validation; `bun run build:watch` rebuilds on edits. Development
requires Node 24 LTS for the bundler and Bun 1.4.4+ for the runtime.

In `packages/runtime/src`, start with `schema/` for declarations and `query/`
for the compiler. Database adapters live in `driver/` and instrumentation in
`observability/`.

The `embedders/` directory contains the HTTP client for embedding services. Each
package entry point, such as `symmetria/pg`, has a module in `entries/`.

CLI and migration sources live in `packages/kit/src`. Each package builds into
its own `dist` directory. See [building and publishing](publishing.md).

[Tests](../tests/README.md) are split into runtime/Kit unit tests,
CLI/filesystem, PostgreSQL, compile-only types and installed-package checks.
Integration commands require `SYMMETRIA_TEST_DATABASE_URL` and create/drop
isolated schemas.

[Runnable examples](../examples/README.md) cover modular schemas, migrations,
seeding, relations, cursor pages, nested writes, savepoints, CTEs, inspection
and profiling. They also demonstrate reusable projections, enum mappings and
relation aggregates. They use the public packages directly and close their
database pools.

For a documentation change,
[preview the site locally](../site/README.md#local-development).

## License

[MIT](../LICENSE)
