> Reading the Markdown source?
> [Open the tutorial](https://nokturnal3301.github.io/symmetria/first-query.html)
> to see the TypeScript and SQL the site builds from the
> [playground example](../src/playground/samples.ts).

# Your first query

Read up to ten published posts with their authors’ IDs and names. You can
[try the query in the playground](https://nokturnal3301.github.io/symmetria/playground.html)
before you install anything. It compiles TypeScript into PostgreSQL without
connecting to a server.

## Describe the tables

One user can write many posts. Each post must have one author. In PostgreSQL,
the `author_id` column on each post points to the `id` of a user.

<div class="relation-map" role="img" aria-label="One user can have many posts. Each posts.author_id points to users.id.">
  <div><small>One user</small><span>users.<b>id</b></span></div>
  <svg viewBox="0 0 160 60" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="relation"><stop stop-color="var(--doc-api)"/><stop offset="1" stop-color="var(--doc-package)"/></linearGradient></defs>
    <path d="M0 30H160 M40 30C90 30 78 6 125 6H160 M40 30C90 30 78 54 125 54H160"/>
  </svg>
  <div><small>Many posts</small><span>posts.<b>author_id</b></span></div>
</div>

Declare both directions in TypeScript. `posts: many` names the list of posts
written by a user. `author: one(users.posts)` connects each post to that list
and supplies `authorId`. You don’t declare `authorId` separately.

```ts
// {{schema}}
```

Suppose Ada’s ID is `1`. A post with `author_id = 1` belongs to Ada:

- In `db.posts`, `authorId` reads `1` from the post itself.
- In the same query, `author.name` follows the link to `users` and reads
  `"Ada"`.
- In `db.users`, `posts(...)` follows the same link in reverse. For Ada, it
  selects posts whose `author_id` is `1`. There is no `posts` column on `users`.

In the
[interactive schema](https://nokturnal3301.github.io/symmetria/index.html#show-schema),
change `one` to `maybe` next to `author`. The SQL switches from `INNER JOIN` to
`LEFT JOIN` so posts without an author still appear. Use the `</>` button to see
the full declaration. This tutorial uses the required author.

`schema()` gives you a typed way to build queries. It doesn’t create tables in
PostgreSQL. To follow along locally, run `npm install symmetria` or
`bun add symmetria` in a TypeScript project. Save this block and the next two in
`preview.ts`.

## Choose the result

`db.posts` takes a callback and an options object. Destructure the fields you
need at the start of the callback: `({ title, authorId, author })`. TypeScript
knows which columns and relations belong to `posts`. The object you **return**
defines the result.

```ts
// {{query}}
```

`title` and `authorId` keep their names. `authorName: author.name` gives the
name from `users` a new key in the result. The options below the callback filter
and sort the posts and limit the result to ten rows.

Try removing just the `authorName` line. The join disappears even though you
still destructure `author`. Reading `author.name` is what adds the join.

## Read the SQL

Append this line to `preview.ts`. It prints the statement and its parameters
without running the query:

```ts
console.log(query.toSQL());
```

Run `bun preview.ts` or `node preview.ts` with Node.js 24.11 or later. Select
`$1` below to see which value the driver sends to PostgreSQL. The join is named
after the relation: the alias `author` refers to the author’s row in `users`.

```sql
{{sql}}
```

| TypeScript                | What PostgreSQL does                                                                    |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `authorId`                | Reads `posts.author_id` and returns it as `authorId`.                                   |
| `author.name`             | Joins the post to its author by ID. The required relation uses `INNER JOIN`.            |
| `published: true`         | Compares the column to `$1`. The driver sends `true` separately as the first parameter. |
| `orderBy: { id: "desc" }` | Starts with the highest post ID.                                                        |
| `limit: 10`               | Returns at most ten matching posts, even if more qualify.                               |

> **Try it:** change `published: true` to `published: false` in the
> [playground](https://nokturnal3301.github.io/symmetria/playground.html) and
> press **Compile SQL**. The parameter changes, but the SQL still says `$1`. Now
> change `10` to `3` and compile again: this time the SQL itself changes to
> `LIMIT 3`.

## Run it against PostgreSQL

Follow [Get started](../../README.md#new-database) through `migrate`. The
preview above didn't need a connection. This step uses the generated connection
and the tables you just created.

If you already inserted Ada and Grace from the README, skip this SQL. Otherwise
run it once in the empty database. It creates Ada and two posts. Only one is
published.

```sql
WITH author AS (
  INSERT INTO users (name, email)
  VALUES ('Ada', 'ada@example.org')
  RETURNING id
)
INSERT INTO posts (author_id, title, published)
SELECT author.id, post.title, post.published
FROM author
CROSS JOIN (VALUES
  ('Typed SQL', true),
  ('Unfinished draft', false)
) AS post(title, published);
```

`symmetria init` creates `src/database/index.ts` and exports `db` from it. Save
`feed.ts` next to that connection. The query is the same as in the preview:

```ts
// src/database/feed.ts
import { db } from "./index.ts";

// {{query}}

try {
  const posts = await query;
  console.log(posts);
} finally {
  await db.$close();
}
```

From the project root, run `bun src/database/feed.ts` or
`node --env-file-if-exists=.env src/database/feed.ts`. The result contains just
the published post. If Ada’s ID is `1`, you get:

```json
[{ "title": "Typed SQL", "authorId": 1, "authorName": "Ada" }]
```

Close the pool at the end of a script. In a web server, share it across requests
and close it when the server shuts down.

## Follow the link in reverse

Start from `users` to get one row per user, including those who haven’t written
any posts. Try this in the
[playground](https://nokturnal3301.github.io/symmetria/playground.html?example=1)
by replacing the query below the table declarations:

```ts
const query = db.users(({ name, posts }) => ({
  name,
  posts: posts(({ title }) => ({ title }), {
    where: { published: true },
  }),
}));
```

In `posts: posts(...)`, the first `posts` names the result field. The second is
the relation you took from `users`. Its callback gets the fields of each
matching post. The SQL matches `users.id` to `posts.author_id` again. Ada’s list
contains `"Typed SQL"` but not her draft. A user without published posts gets an
empty list.

## Check the result

- **Got `[]`?** Check that the database has posts with `published` set to
  `true`. New posts default to `false` in this schema.
- **Missing table?** Check that the migration ran against the same
  `DATABASE_URL` your script uses.
- **Missing `published` or `author` in the editor?** Check that you replaced
  `src/database/schema.ts` with the two-table schema before generating the
  migration. The default `init` project only declares `users`.
- **Need an array of posts per author?** Start from `db.users` and select
  `posts` inside the projection. The
  [nested result example](../../docs/guide.md#an-object-or-collection-inside-the-current-row)
  shows where to put a limit that applies to each author separately.
