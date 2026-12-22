# Switching from Prisma or Drizzle

This guide moves a PostgreSQL application from Prisma or Drizzle to Symmetria
one query at a time.

Start with one read against the **same PostgreSQL database**. Your current
migration tool can continue deploying while you compare results.

| Goal                          | Start here                                           | What to check                                                          |
| ----------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| Try a read                    | [Import the schema](#inspect-the-existing-database)  | Compare the returned rows. You can keep using your current migrations. |
| Replace a Prisma lookup       | [Look up a unique email](#prisma-a-unique-lookup)    | Check both a matching email and a missing one.                         |
| Replace a Drizzle query       | [Read a page](#drizzle-a-filtered-page)              | Check row order and the boundary between pages.                        |
| Move migration history to Kit | [Record a baseline](#transfer-migrations-when-ready) | Verify `status` on each database before deploying further changes.     |

## Inspect the existing database

Use a fresh directory with `DATABASE_URL` pointing to the database you already
use. Run `pull` **before** `init` so the generated connection uses your tables
rather than a starter schema.

```sh
npm install symmetria pg
npm install -D symmetria-kit
npx --package symmetria-kit symmetria pull
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria inspect
```

`pull` writes `src/database/schema.ts`. Review the names and warnings in it. The
examples below use a `users` table with `id`, `name` and `email`. If your keys
differ, use the keys in that module. SQL names can stay unchanged via
`.named("User")`.

The examples below use `db`, the connection exported by the generated
`src/database/index.ts`. Compare the two implementations with the same input
values. For a standalone script, close the pool with `await db.$close()` in
`finally`.

## Prisma: a unique lookup

Prisma selects fields by name and returns `null` for a missing record:

```ts
const before = await prisma.user.findUnique({
  where: { email },
  select: { id: true, name: true },
});
```

With a unique `email` column, `find()` accepts the key and a projection. It also
returns `null` when there is no match:

```ts
const after = await db.users.find({ email }, ({ id, name }) => ({ id, name }));
```

If the imported schema doesn't declare `email` as unique, a lookup by this key
is not available. Check the unique constraint in the database and the warnings
from `pull`.

For writes, set Prisma's `updatedAt` field explicitly when Prisma's `@updatedAt`
attribute previously handled it for you. See
[Prisma conventions](reference.md#moving-from-prisma) for implicit junction
tables, named indexes, `SERIAL` and `_prisma_migrations`.

## Drizzle: a filtered page

Assume `lastId` is the last ID from the previous page. Drizzle uses `gt` to
exclude that row from the next page:

```ts
const before = await drizzleDb
  .select({ id: users.id, name: users.name })
  .from(users)
  .where(gt(users.id, lastId))
  .orderBy(asc(users.id))
  .limit(20);
```

Keep the same comparison, ordering and limit. Call `toSQL()` to check the
statement and bound value before you run it:

```ts
const query = db.users(({ id, name }) => ({ id, name }), {
  where: ({ id }) => id.above(lastId),
  orderBy: { id: "asc" },
  limit: 20,
});
console.log(query.toSQL());
const after = await query;
```

If the stored IDs are `1`, `4` and `7`, a page after `4` contains only `7`. A
page after `7` is empty. Using `atLeast(lastId)` would repeat the final row of
the previous page.

Compare the IDs in order, including the page after the last row. Declare
relations recorded only in Drizzle's application code by hand: `pull` sees
database foreign keys.

If `__drizzle_migrations` lives in the application schema, add
`--ignore-table __drizzle_migrations` to `pull`, `drift` and `adopt`, or
configure `ignoreTables` for subsequent commands.

## Transfer migrations when ready

Decide on one migration writer. Stop schema deployments with the previous tool,
pull the final schema into a separate file for comparison and reconcile
warnings. Check the schema before generating the baseline:

```sh
npx --package symmetria-kit symmetria drift --strict
```

If `drift --strict` reports a difference, compare the reported object with the
database, correct the declaration or your ignore rules, then run the check
again. Once the two match, generate the baseline:

```sh
npx --package symmetria-kit symmetria generate initial
```

Review `migrations/000001_initial/up.sql` against the existing tables. Use
`adopt` to record that they already exist, then verify the recorded history:

```sh
npx --package symmetria-kit symmetria adopt
npx --package symmetria-kit symmetria status
```

Repeat `adopt` on each matching existing database. It records the baseline
without running its `CREATE TABLE` statements. Use `migrate` for empty databases
and future changes. Keep the previous migration history until all deployments
have switched. See [adoption](reference.md#adopting-an-existing-database).
