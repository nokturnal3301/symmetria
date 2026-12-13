import { expect } from "bun:test";
import {
  createDatabase,
  createProfiler,
  schema,
  table,
  int,
  bool,
  many,
  one,
  index,
} from "../../../packages/runtime/src";
import { advisePlan, rankQueries } from "../../../packages/kit/src";
import { isolatedDriver, test } from "../../support/isolated-driver";

test("a nested top-three read suggests the filter and order keys of the child table", async () => {
  const driver = isolatedDriver();
  const profiler = createProfiler();
  const users = table({ id: int, posts: many });
  const posts = table({ id: int, author: one(users.posts), published: bool });
  const model = schema({ users, posts });
  const db = createDatabase({ schema: model, driver: profiler.driver(driver) });
  driver.createTables(db);
  try {
    for (const sql of [
      "INSERT INTO users SELECT generate_series(1, 100)",
      "INSERT INTO posts (id,author_id,published) SELECT i, 1 + i % 100, i % 3 = 0 FROM generate_series(1,20000) AS i",
      "ANALYZE posts",
    ])
      await driver.execute({ sql, parameters: [] });
    const query = db.users(
      ({ posts }) => ({
        posts: posts(({ id }) => ({ id }), {
          where: { published: true },
          orderBy: { id: "desc" },
          limit: 3,
        }),
      }),
      { limit: 20 },
    );
    await profiler.trace("feed", async () => {
      await query.execute();
      await query.execute();
    });
    const ranked = rankQueries(profiler.snapshot());
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.calls).toBe(2);
    const plan = await profiler.explain(ranked[0]!.id, true);
    const findings = advisePlan(plan, model.$snapshot());
    expect(findings).toContainEqual(
      expect.objectContaining({
        table: "posts",
        expression: "index(row.authorId, row.published, row.id.descending)",
        loops: 20,
      }),
    );
    const indexed = schema({
      users,
      posts: posts.indexes((p) => ({
        recent: index(p.authorId, p.published, p.id.descending),
      })),
    });
    expect(advisePlan(plan, indexed.$snapshot())).toEqual([]);
  } finally {
    await db.$close();
  }
});
