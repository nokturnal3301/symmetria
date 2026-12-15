# Framework starters

Serve the same `GET /api/users` endpoint with Next.js, Hono or Elysia. Each
starter reads PostgreSQL on the server and returns JSON to the client.

## Choose a runtime

Copy the contents of one directory from `starters/` into an empty project. Each
includes its own `package.json`. The links below open the route handlers so you
can compare them before choosing.

| Directory                           | Runtime                              | Endpoint         |
| ----------------------------------- | ------------------------------------ | ---------------- |
| [next](next/app/api/users/route.ts) | Next.js App Router on Node.js 24.11+ | `GET /api/users` |
| [hono](hono/server.ts)              | Hono on Bun 1.4.4+                   | `GET /api/users` |
| [elysia](elysia/server.ts)          | Elysia on Bun 1.4.4+                 | `GET /api/users` |

## Connect a new database

Create an empty PostgreSQL 14+ database. From the copied project, install the
packages and use `symmetria init` to create the connection, schema and migration
config. For an [existing database](../docs/switching.md), follow the import
steps instead of generating an initial migration here.

```sh
npm install
export DATABASE_URL=postgres://user:password@localhost/my_app
npm run db:init
npm run db:generate
# Review migrations/000001_initial/up.sql
npm run db:migrate
npm run dev
```

## Check the response

Open `http://localhost:3000/api/users`. An empty table returns `[]`. In a second
terminal, connect to the same database and insert a row:

```sql
INSERT INTO users (name, email)
VALUES ('Ada', 'ada@example.org')
RETURNING id, name;
```

Refresh the endpoint. `init` uses a UUID for `users.id`. Your response will have
the same ID that `RETURNING` printed, for example:

```json
[{ "id": "d494269e-0b65-4068-b10b-6a1f56abdc20", "name": "Ada" }]
```

Each handler returns up to twenty IDs and names, ordered by ID. Random UUIDs
don't sort by insertion time. The email is stored but isn't selected. Reuse the
module's database client across requests so the connection pool stays open.

## Use your own schema

The Hono and Elysia scripts use Bun, even when started with npm. Set `PORT` to
run them on another port. Next.js uses the Node.js runtime for this route. When
you import an existing schema, change the table name and selected fields in the
route to match `src/database/schema.ts`. Keep `DATABASE_URL` on the server.

If you add a PostgreSQL `bigint` field to the response,
[convert it to a decimal string](../docs/guide.md#6-keep-large-values-exact-at-the-json-boundary)
before returning JSON. That keeps large values exact for the client.
