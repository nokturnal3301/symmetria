# Framework starters

Serve the same `GET /api/users` endpoint with Next.js, Hono or Elysia. Each
starter reads PostgreSQL on the server and returns JSON to the client.

## Choose a runtime

Copy one directory from `starters/` into an empty project. The links below open
the route handlers so you can compare them before choosing.

| Directory                           | Runtime                              | Endpoint         |
| ----------------------------------- | ------------------------------------ | ---------------- |
| [next](next/app/api/users/route.ts) | Next.js App Router on Node.js 24.11+ | `GET /api/users` |
| [hono](hono/server.ts)              | Hono on Bun 1.4.4+                   | `GET /api/users` |
| [elysia](elysia/server.ts)          | Elysia on Bun 1.4.4+                 | `GET /api/users` |

## Connect a new database

Create an empty PostgreSQL database. From the copied project, install the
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

Open `http://localhost:3000/api/users`. An empty table returns `[]`. Add a row
in PostgreSQL, then refresh the endpoint:

```sql
INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.org');
```

If Ada received ID 1, the response is:

```json
[{ "id": 1, "name": "Ada" }]
```

Each handler returns up to twenty IDs and names, ordered by ID. The email is
stored but isn’t selected. Reuse the module's database client across requests so
the connection pool stays open.

## Use your own schema

The Hono and Elysia scripts use Bun, even when started with npm. Set `PORT` to
run them on another port. Next.js uses the Node.js runtime for this route. When
you import an existing schema, change the table name and selected fields in the
route to match `src/database/schema.ts`. Keep `DATABASE_URL` on the server.
