# Switching from Prisma or Drizzle

Start with one read against the **same PostgreSQL database**. Your current
migration tool can continue deploying while you compare results.

In a fresh directory with `DATABASE_URL` set:

```sh
npm install symmetria pg
npm install -D symmetria-kit
npx --package symmetria-kit symmetria pull src/database/schema.ts
npx --package symmetria-kit symmetria init
npx --package symmetria-kit symmetria inspect
```

Review the names and warnings in `src/database/schema.ts`. The examples below
use a `users` table with `id`, `name` and `email`. If your keys differ, use the
keys in that module. SQL names can stay unchanged via `.named("User")`.

## Prisma: a unique lookup

```ts
const before = await prisma.user.findUnique({
  where: { email },
  select: { id: true, name: true },
});
```

```ts
import { db } from "./src/database/index.ts";

const after = await db
  .users(({ id, name }) => ({ id, name }), { where: { email }, limit: 1 })
  .first();
```

Compare both a known address and a missing one. Normalize a missing result with
`after ?? null` if your caller expects Prisma's `null`. For writes, set Prisma's
`@updatedAt` explicitly when it was maintained by the client. See
[Prisma conventions](reference.md#moving-from-prisma) for implicit junction
tables, named indexes, `SERIAL` and `_prisma_migrations`.

## Drizzle: a filtered page

```ts
const before = await drizzleDb
  .select({ id: users.id, name: users.name })
  .from(users)
  .where(gt(users.id, lastId))
  .orderBy(asc(users.id))
  .limit(20);
```

```ts
import { db } from "./src/database/index.ts";

const query = db.users(({ id, name }) => ({ id, name }), {
  where: ({ id }) => id.above(lastId),
  orderBy: { id: "asc" },
  limit: 20,
});
console.log(query.toSQL());
const after = await query;
```

Compare the IDs in order, including the page after the last row. Declare
relations recorded only in Drizzle's application code by hand: `pull` sees
database foreign keys. If `__drizzle_migrations` lives in the application
schema, add `--ignore-table __drizzle_migrations` to `pull`, `drift` and
`adopt`, or configure `ignoreTables` for subsequent commands.

## Transfer migrations when ready

Decide on one migration writer. Stop schema deployments with the previous tool,
pull the final schema into a separate file for comparison, reconcile warnings
and review the generated SQL:

```sh
npx --package symmetria-kit symmetria drift --strict
npx --package symmetria-kit symmetria generate initial
npx --package symmetria-kit symmetria adopt
npx --package symmetria-kit symmetria status
```

Run `adopt` on each matching existing database. It records the baseline without
running its `CREATE TABLE` statements. Use `migrate` for empty databases and
future changes. Keep the previous migration history until all deployments have
switched. See [adoption](reference.md#adopting-an-existing-database).
