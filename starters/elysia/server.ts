import { Elysia } from "elysia";
import { db } from "./src/database/index.ts";

const app = new Elysia()
  .get("/api/users", async () =>
    db
      .users(({ id, name }) => ({ id, name }), {
        orderBy: { id: "asc" },
        limit: 20,
      })
      .execute(),
  )
  .onStop(() => db.$close())
  .listen(Number(process.env.PORT ?? 3000));
console.log(app.server?.url.href);
process.once("SIGTERM", () => {
  void app.stop();
});
