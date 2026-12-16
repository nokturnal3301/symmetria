import { Hono } from "hono";
import { db } from "./src/database/index.ts";

const app = new Hono();

app.get("/api/users", async (c) => {
  const users = await db.users(
    ({ id, name }) => ({
      id,
      name,
    }),
    {
      orderBy: { id: "asc" },
      limit: 20,
    },
  );
  return c.json(users);
});

const server = Bun.serve({
  fetch: app.fetch,
  port: Number(process.env.PORT ?? 3000),
});

console.log(server.url.href);

process.once("SIGTERM", async () => {
  await server.stop();
  await db.$close();
});
