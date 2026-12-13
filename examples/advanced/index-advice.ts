import assert from "node:assert/strict";
import { bool, index, int, many, one, schema, table } from "symmetria";
import { advisePlan, diffSchemas, migrationSnapshot } from "symmetria-kit";
import { testDatabase } from "symmetria-kit/testing";

const users = table({ id: int, posts: many });
const posts = table({ id: int, author: one(users.posts), published: bool });
const model = schema({ users, posts });
const indexed = schema({
  users,
  posts: posts.indexes((row) => ({
    latest: index(row.authorId, row.published, row.id.descending),
  })),
});

const fixture = await testDatabase({
  url: process.env.DATABASE_URL!,
  schema: model,
});
try {
  const { database: db, driver } = fixture;
  const execute = (sql: string) => driver.execute({ sql, parameters: [] });
  // Twenty prolific authors have 5,000 posts each; the other 1,980 have 20.
  await execute("INSERT INTO users SELECT generate_series(1, 2000)");
  await execute(`INSERT INTO posts (id,author_id,published)
    SELECT (u.id-1)*5000+n, u.id, n%3=0
    FROM users u CROSS JOIN LATERAL
    generate_series(1,CASE WHEN u.id<=20 THEN 5000 ELSE 20 END) n`);
  await execute("ANALYZE posts");
  const feed = db.users(
    ({ id, posts }) => ({
      id,
      posts: posts(({ id }) => ({ id }), {
        where: { published: true },
        orderBy: { id: "desc" },
        limit: 3,
      }),
    }),
    { orderBy: { id: "asc" }, limit: 20 },
  );
  const measure = async () => {
    const rows = await feed.execute();
    const plans = [];
    for (let i = 0; i < 5; i++) {
      const report = await feed.inspect({
        interactive: false,
        explain: "analyze",
      });
      const plan = report.explanation!.plan;
      const ms = plan[0]!["Execution Time"];
      assert(typeof ms === "number");
      plans.push({ plan, ms });
    }
    const middle = plans.sort((a, b) => a.ms - b.ms)[2]!;
    console.log(
      "Middle PostgreSQL execution time of five reads (ms):",
      middle.ms,
    );
    return { plan: middle.plan, rows };
  };
  const before = await measure();
  console.log("Candidates:", advisePlan(before.plan, model.$snapshot()));
  // Apply a reviewed schema change to this disposable fixture only.
  const change = diffSchemas(
    migrationSnapshot(model.$snapshot()),
    migrationSnapshot(indexed.$snapshot()),
  );
  for (const statement of change.up) await execute(statement);
  const after = await measure();
  assert.deepEqual(after.rows, before.rows);
  assert.equal(after.rows.length, 20);
  assert(after.rows.every((row) => row.posts.length === 3));
  console.log("index example verified: same 60 posts");
} finally {
  await fixture.close();
}
