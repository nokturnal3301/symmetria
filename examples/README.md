# Runnable examples

Try a query in the browser, print SQL locally or
[choose a program by task](#find-an-example). Each file is a Bun program unless
marked for Node.js.

## Compare queries in the browser

In the
[interactive schema](https://nokturnal3301.github.io/symmetria/index.html#show-schema),
select `authorId` to see where PostgreSQL reads `author_id`. Select `author` to
see the join to `users`. Switch to **Nested read** to follow the same link in
reverse, from a user to their posts.

Switch between three versions of a query and watch which of four sample posts
match. Open **Inspect SQL and parameters** to see what changed.

| Question                                   | Interactive example                                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Does a minimum of zero count as a filter?  | [Optional filters](https://nokturnal3301.github.io/symmetria/api-reads.html#try-filters)       |
| How do I hide a name but keep the post?    | [Filter a field or a row](https://nokturnal3301.github.io/symmetria/guide.html#try-visibility) |
| What happens to posts without an editor?   | [Left and inner joins](https://nokturnal3301.github.io/symmetria/guide.html#try-joins)         |
| Does the order of the words matter?        | [Text search](https://nokturnal3301.github.io/symmetria/api-search.html#try-search)            |
| Is a missing key different from JSON null? | [JSON comparisons](https://nokturnal3301.github.io/symmetria/api-columns.html#try-json)        |

## Run the examples locally

| I want to…                                         | What I need                                                  |
| -------------------------------------------------- | ------------------------------------------------------------ |
| [See generated SQL](#print-sql-offline)            | The two built packages. No database connection.              |
| [Read and change rows](#set-up-a-test-database)    | An empty PostgreSQL database for the shared schema and seed. |
| [Try an isolated demo](#advanced-standalone-demos) | A test database where the role can create schemas.           |
| [Trace a slow request](#live-profiler-demo)        | The same schema privileges and two terminals.                |

## Print SQL offline

From the repository root, install the dependencies and build the packages. Leave
`DATABASE_URL` unset for this step.

```sh
bun install --frozen-lockfile
bun run build
bun examples/queries.ts
bun examples/shapes.ts
```

### One key, two directions

[`queries.ts`](queries.ts) prints three statements. Compare how each uses
`posts.author_id`:

1. **Read the ID.** `postKeys` selects `authorId` from `posts`. It doesn't need
   `users` at all.
2. **Read a name.** `recentPosts` takes `authorId` and `author` from the same
   callback argument. Reading `author.name` joins `posts.author_id` to
   `users.id` for the name. The optional editor uses a separate `editor_id` and
   a LEFT JOIN.
3. **Read a list.** `authorFeed` starts at `users`. Destructure
   `({ name, posts })` and call `posts(...)` to return the posts whose
   `author_id` matches that user's `id`.

[`users.ts`](schema/users.ts) declares `posts: many`. The declaration
`author: one(users.posts)` in [`posts.ts`](schema/posts.ts) connects that list
to the author. The reverse list lives in the query result, not in a second
database column.

In `authorFeed`, the outer `posts.some(...)` excludes users with no published
posts. The inner `where` keeps drafts out of each author's list, and `limit: 3`
caps that list. Remove only the outer `where` to keep users who have an empty
list, as in the [opening README example](../README.md).

The shared schema lives in [`users.ts`](schema/users.ts),
[`posts.ts`](schema/posts.ts) and [`tags.ts`](schema/tags.ts).

In these examples `state` is either `"draft"` or `"published"`; the smaller
[Get started](../README.md#get-started) schema uses a boolean instead. For a
walkthrough, read [Core concepts](../docs/guide.md). For a new web project, use
the [Next.js, Hono and Elysia starters](../starters/README.md).

## Set up a test database

Create an empty PostgreSQL database. Generate the migration offline, review the
SQL in `.symmetria-examples/migrations/`, then set your connection URL, apply
the migration and seed the tables.

```sh
bun packages/kit/src/cli/index.ts generate initial --config examples/symmetria.config.ts
export DATABASE_URL=postgres://user:password@localhost/symmetria_examples
bun packages/kit/src/cli/index.ts migrate --config examples/symmetria.config.ts
bun examples/seed.ts
```

The seed creates Ada, four posts and two tags. Run the first read with Bun or
run the Node.js example against the same tables:

```sh
bun examples/read.ts
node examples/node/read.ts
```

Three posts are published; one is a draft. In `examples/read.ts`, the first page
contains two posts and a cursor. The second contains the third post and
`nextCursor: null`. The draft appears on neither page.

## Find an example

Open a file to read its source. Run it from the repository root with
`bun examples/<file>`, for example `bun examples/transactions.ts`.

### Read and write data

| Source                               | What to look for                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| [`queries.ts`](queries.ts)           | Join the author and editor, then limit posts separately for each author.              |
| [`read.ts`](read.ts)                 | Follow a cursor to the next page and look up a post by its unique slug.               |
| [`write.ts`](write.ts)               | Connect an existing author, find or create tags, increment views and delete the post. |
| [`transactions.ts`](transactions.ts) | Lock a row and undo just the changes made inside a savepoint.                         |
| [`analytics.ts`](analytics.ts)       | Rank rows with a window function in a common table expression (CTE).                  |
| [`shapes.ts`](shapes.ts)             | Reuse fields, map enum labels, compute totals and return the top posts per author.    |
| [`node/read.ts`](node/read.ts)       | Read the feed using `symmetria/pg`. Run `node examples/node/read.ts`.                 |

Generation, migration and seeding can be repeated safely. Generated files live
in the ignored `.symmetria-examples/` directory at the repository root, keeping
`examples/` limited to runnable source and configuration.

The write example removes its newly created post; the transaction example rolls
back its temporary title change. All programs close their database pools. The
live profiler runs until stopped. Cursor pagination uses a root-table query
because `page()` does not accept joins; the joined feed is shown separately in
`queries.ts`.

`shapes.ts` prints SQL offline when `DATABASE_URL` is unset; with a connection
it also executes its four queries against the seeded example schema. `reviewed`
shows the editor's name only when someone other than the author edited the post.
A self-edited post still appears, with `editor: null`. Compare the
[query conventions](../docs/guide.md#query-conventions) with `repeated`, which
calls `join(post.authorId)` twice to demonstrate automatic aliases.

An options-only call such as `feed({ limit: 5 })` preserves the projection.
`feed` reuses a user card for author/editor, maps enum labels with `.match()`
and aggregates filtered relations with `.sum` / `.maximum`. `write.ts` updates
and deletes through a primary-key lookup and names the returned columns.

Reusable shapes contain selected fields; filtering and pagination belong in
query or relation calls. The sum returns a decimal string or `null`; the maximum
timestamp returns `Date | null`. Empty collections remain `[]`, and counts
return `0`. See the [API reference](../docs/reference.md) for the full
contracts.

### Inspect and profile

| Source                               | What to look for                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| [`inspect.ts`](inspect.ts)           | Open the SQL, its parameters and the PostgreSQL plan in a terminal.                       |
| [`profile.ts`](profile.ts)           | Separate time spent building SQL, waiting for the driver and decoding rows.               |
| [`profile-live.ts`](profile-live.ts) | Compare one nested query with six separate reads in the [live demo](#live-profiler-demo). |

### Search and advanced workflows

| Source                                                   | What to look for                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [`search.ts`](search.ts)                                 | Rank full-text matches, highlight words and index the search document with GIN.  |
| [`vectors.ts`](vectors.ts)                               | Find nearby vectors by cosine distance with pgvector and an HNSW index.          |
| [`legacy.ts`](legacy.ts)                                 | Map legacy column names, join without a foreign key and page in both directions. |
| [`advanced/author-report.ts`](advanced/author-report.ts) | Count all qualifying posts while showing only the best two per author.           |
| [`advanced/bulk-import.ts`](advanced/bulk-import.ts)     | Import 500 posts in batches, replay the import and check rollback.               |
| [`advanced/work-queue.ts`](advanced/work-queue.ts)       | Claim jobs concurrently with `SKIP LOCKED` and recover expired leases.           |
| [`advanced/index-advice.ts`](advanced/index-advice.ts)   | Add a composite index and check that the same posts come back.                   |

## Advanced standalone demos

The author report prints SQL offline, or runs against the regular
migrated/seeded schema when `DATABASE_URL` is set. Bulk import, the queue, index
advice, `search.ts`, `vectors.ts` and `legacy.ts` create their own isolated
schemas and drop them when finished; none needs the regular seed.

`vectors.ts` installs the `vector` extension into `public` and skips with a
message when the server does not ship pgvector.

```sh
env -u DATABASE_URL bun examples/advanced/author-report.ts
export DATABASE_URL=postgres://user:password@localhost/testdb
bun examples/search.ts
bun examples/vectors.ts
bun examples/legacy.ts
bun examples/advanced/bulk-import.ts
bun examples/advanced/work-queue.ts
bun examples/advanced/index-advice.ts
```

These demos contain executable assertions. See
[Advanced recipes](../docs/advanced.md) for query stages, batching and
transaction choices, expected output, additive tag semantics, at-least-once
delivery and downstream idempotency.

## Live profiler demo

This standalone demo creates an isolated schema with 20 authors and 200 posts,
then sends five concurrent HTTP requests every approximately 1.3 seconds. It
removes its schema when stopped; migrations and the regular seed are not
required.

```sh
# Terminal 1: use a local PostgreSQL database. The demo prints its profiler token.
DATABASE_URL=postgres://user:password@localhost/testdb bun examples/profile-live.ts

# Terminal 2: interactive profiler, with the token from terminal 1.
export SYMMETRIA_PROFILE_TOKEN='paste-the-token-from-terminal-1'
bun packages/kit/src/cli/index.ts profile
```

You can also set `SYMMETRIA_PROFILE_TOKEN` to the same value in both terminals
before starting the demo. Look for these requests:

- `/feed`: a joined page of 20 posts.
- `/authors/nested`: five authors and their posts in one SQL statement.
- `/authors/n-plus-one`: the same root count using six statements; look for
  `↻ 4`.
- `/slow`: an intentional 80 ms PostgreSQL delay.
- `/error`: an intentional unique-constraint violation, marked `ERROR`.

Use **↑/↓** to select, **Enter** to open a request and then its SQL/parameters,
**e** for EXPLAIN, **a** for EXPLAIN ANALYZE on a SELECT, **Esc** to go back and
**q** to close the viewer.

Close the demo with **Ctrl+C** in terminal 1 or
`curl -X POST http://127.0.0.1:7332/stop`. `PROFILE_PORT` and `DEMO_PORT`
override the default profiler/application ports 7331/7332.

## Change the example schema

Point `DATABASE_URL` back at the seeded database. After editing one of the
schema files, inspect the model, review the diff and generate the migration.
Check the SQL before applying it.

```sh
bun packages/kit/src/cli/index.ts inspect --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts diff --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts generate change_name --config examples/symmetria.config.ts
bun packages/kit/src/cli/index.ts migrate --config examples/symmetria.config.ts
```

Example SQL lives in `.symmetria-examples/migrations/<id>/`; snapshots and
manifests live in `.symmetria-examples/migrations/meta/snapshot.json` and
`.symmetria-examples/migrations/meta/migration.json`.

These two files hold the latest generated schema and the whole migration
journal. `--dir` overrides this location. `SYMMETRIA_EXAMPLE_SCHEMA` selects the
migration history schema when using a custom PostgreSQL search path. It defaults
to `public`.

`SYMMETRIA_TEST_DATABASE_URL=... bun run test:examples` verifies these commands
in an isolated schema and temporary migration directory, including repeated
generation/migration/seeding and final stored data. Both are removed afterwards.
