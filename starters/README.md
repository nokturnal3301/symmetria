# Framework starters

Copy one directory out of this repository into an empty project:

| Directory                           | Runtime                              | Endpoint         |
| ----------------------------------- | ------------------------------------ | ---------------- |
| [next](next/app/api/users/route.ts) | Next.js App Router on Node.js 24.11+ | `GET /api/users` |
| [hono](hono/server.ts)              | Hono on Bun 1.4.4+                   | `GET /api/users` |
| [elysia](elysia/server.ts)          | Elysia on Bun 1.4.4+                 | `GET /api/users` |

Each starter includes a route and uses `symmetria init` to create the
connection, schema and migration config in the same project. Use a new
PostgreSQL database. From the copy:

```sh
npm install
export DATABASE_URL=postgres://user:password@localhost/my_app
npm run db:init
npm run db:generate
# Review migrations/000001_initial/up.sql
npm run db:migrate
npm run dev
```

Open `http://localhost:3000/api/users`. An empty table returns `[]`. To see a
row, run `INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.org');` in
PostgreSQL and refresh. Each handler returns up to twenty IDs and names, ordered
by ID. It uses one database client per module so requests share the pool.
Next.js uses the Node.js runtime for the route; keep the connection on the
server.

The Hono and Elysia scripts use Bun, even when started with npm. Set `PORT` to
run them on another port. For an [existing database](../docs/switching.md), pull
before `db:init` and adapt the projection to the actual table names.
