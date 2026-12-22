import { describe, expect, test } from "bun:test";
import {
  schema,
  table,
  int,
  text,
  timestamptz,
  index,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import { SCHEMA_BIND } from "../../../packages/runtime/src/entries/driver";
import { testDatabase } from "../../support/postgres";

describe.skipIf(!process.env.SYMMETRIA_TEST_DATABASE_URL)(
  "cursor index plans",
  () => {
    test("late single and compound cursor pages seek into indexes without discarding earlier rows", async () => {
      const model = schema({
        posts: table({ id: int, createdAt: timestamptz }).indexes((posts) => ({
          chronological: index(posts.createdAt, posts.id),
        })),
      });
      const fixture = await testDatabase({
        url: process.env.SYMMETRIA_TEST_DATABASE_URL!,
        schema: model,
        max: 1,
      });
      let captured: CompiledQuery | undefined;
      const database = model[SCHEMA_BIND]({
        ...fixture.driver,
        execute: async (query) => {
          captured = query;

          return fixture.driver.execute(query);
        },
      });

      try {
        await fixture.driver.execute({
          sql: "INSERT INTO posts (id, created_at) SELECT position, '2026-01-01T00:00:00Z'::timestamptz + (position / 10) * interval '1 microsecond' FROM generate_series(1, 25000) position",
          parameters: [],
        });
        await fixture.driver.execute({
          sql: "VACUUM ANALYZE posts",
          parameters: [],
        });

        for (const ascending of [true, false]) {
          for (const composite of [false, true]) {
            const query = database.posts(
              (posts) => ({
                id: posts.id,
              }),
              {
                orderBy: (posts) =>
                  composite
                    ? ascending
                      ? [posts.createdAt.ascending, posts.id.ascending]
                      : [posts.createdAt.descending, posts.id.descending]
                    : ascending
                      ? posts.id.ascending
                      : posts.id.descending,
              },
            );
            const first = await query.page({ size: 24000 });
            expect(first.nextCursor).not.toBeNull();
            const second = await query.page({
              size: 20,
              after: first.nextCursor,
            });
            expect(second.items.map(({ id }) => id)).toEqual(
              Array.from({ length: 20 }, (_unused, position) =>
                ascending ? 24001 + position : 1000 - position,
              ),
            );
            const compiled = captured!;
            const result = await fixture.driver.execute({
              ...compiled,
              sql: `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
            });
            const rows = Array.isArray(result) ? result : result.rows;
            const scans: Record<string, unknown>[] = [];

            const visit = (node: Record<string, unknown>): void => {
              if (String(node["Node Type"]).includes("Scan")) {
                scans.push(node);
              }

              (node.Plans as Record<string, unknown>[] | undefined)?.forEach(
                visit,
              );
            };

            visit(
              (
                rows[0]!["QUERY PLAN"] as { Plan: Record<string, unknown> }[]
              )[0]!.Plan,
            );
            expect(scans).toHaveLength(1);
            expect(scans[0]!["Index Cond"]).toBeString();
            expect(scans[0]!["Rows Removed by Filter"] ?? 0).toBe(0);
            expect(scans[0]!["Actual Rows"]).toBe(21);
          }
        }
      } finally {
        await fixture.close();
      }
    });

    test("a late page of a list filtered to one value of a key it is ordered by reads the page, not the table", async () => {
      const task = () => ({
        id: int,
        status: text,
        priority: int.nullable,
        rank: int,
      });
      const model = schema({
        // The primary key is the only index: it serves the order by id that
        // is left once the filter holds the first key to one value.
        tasks: table(task()),
        queued: table(task()).indexes((queued) => ({
          queue: index(queued.status, queued.rank.descending, queued.id),
        })),
      });
      const fixture = await testDatabase({
        url: process.env.SYMMETRIA_TEST_DATABASE_URL!,
        schema: model,
        max: 1,
      });
      let captured: CompiledQuery | undefined;
      const database = model[SCHEMA_BIND]({
        ...fixture.driver,
        execute: async (query) => {
          captured = query;

          return fixture.driver.execute(query);
        },
      });
      /** The scans of the statement sent last, as PostgreSQL ran them. */
      const scansOf = async () => {
        const compiled = captured!;
        const result = await fixture.driver.execute({
          ...compiled,
          sql: `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
        });
        const rows = Array.isArray(result) ? result : result.rows;
        const scans: Record<string, unknown>[] = [];
        const visit = (node: Record<string, unknown>): void => {
          if (String(node["Node Type"]).includes("Scan")) {
            scans.push(node);
          }

          (node.Plans as Record<string, unknown>[] | undefined)?.forEach(visit);
        };

        visit(
          (rows[0]!["QUERY PLAN"] as { Plan: Record<string, unknown> }[])[0]!
            .Plan,
        );

        return {
          sql: compiled.sql,
          indexed: scans.every(
            (scan) => typeof scan["Index Cond"] === "string",
          ),
          // Every row a scan produced or read and threw away.
          read: scans.reduce(
            (total, scan) =>
              total +
              Number(scan["Actual Rows"]) * Number(scan["Actual Loops"]) +
              Number(scan["Rows Removed by Filter"] ?? 0),
            0,
          ),
        };
      };

      try {
        for (const name of ["tasks", "queued"]) {
          await fixture.driver.execute({
            sql: `INSERT INTO ${name} (id, status, priority, rank) SELECT position, (ARRAY['todo', 'doing', 'done'])[1 + position % 3], NULLIF(position % 5, 0), position % 7 FROM generate_series(1, 30000) position`,
            parameters: [],
          });
          await fixture.driver.execute({
            sql: `VACUUM ANALYZE ${name}`,
            parameters: [],
          });
        }

        // Every third task is done, from id 2 on: the page after the first
        // 9,000 of them starts at id 27002. Each row of the list has the
        // cursor's status, so the rows after it are those of a greater id,
        // which the primary key finds where the cursor stands. Asked for a
        // status equal to the filter's and less than the cursor's, as a
        // branch of its own, PostgreSQL read all 30,000 rows to find none.
        const done = database.tasks((task) => ({ id: task.id }), {
          where: { status: "done" },
          orderBy: (task) => [task.status.descending, task.id.ascending],
        });
        const first = await done.page({ size: 9000 });
        const second = await done.page({ size: 20, after: first.nextCursor });

        expect(second.items.map(({ id }) => id)).toEqual(
          Array.from(
            { length: 20 },
            (_unused, position) => 27002 + position * 3,
          ),
        );
        // One scan of the primary key from the cursor on: the 21 rows of the
        // page and the two tasks between each pair of them.
        let page = await scansOf();

        expect(page.sql).toEndWith(
          'FROM "tasks"\nWHERE "tasks"."status" = $1 AND "tasks"."id" > $2\nORDER BY "tasks"."status" DESC, "tasks"."id" ASC\nLIMIT 21',
        );
        expect(page.indexed).toBe(true);
        expect(page.read).toBeLessThan(70);
        // Backward from the end of that page, the same rows but its last
        // one, after the one before them.
        expect(
          (await done.page({ size: 20, before: second.nextCursor })).items.map(
            ({ id }) => id,
          ),
        ).toEqual(
          Array.from(
            { length: 20 },
            (_unused, position) => 26999 + position * 3,
          ),
        );
        expect((await scansOf()).read).toBeLessThan(70);

        // A nullable key: every fifth task has priority 3, from id 3 on.
        const third = database.tasks((task) => ({ id: task.id }), {
          where: { priority: 3 },
          orderBy: (task) => [task.priority.ascending, task.id.ascending],
        });
        const head = await third.page({ size: 5000 });

        expect(
          (await third.page({ size: 20, after: head.nextCursor })).items.map(
            ({ id }) => id,
          ),
        ).toEqual(
          Array.from(
            { length: 20 },
            (_unused, position) => 25003 + position * 5,
          ),
        );
        page = await scansOf();
        expect(page.sql).toEndWith(
          'FROM "tasks"\nWHERE "tasks"."priority" = $1 AND "tasks"."id" > $2\nORDER BY "tasks"."priority" ASC, "tasks"."id" ASC\nLIMIT 21',
        );
        expect(page.indexed).toBe(true);
        expect(page.read).toBeLessThan(110);

        // With more keys after the held one, the page is read as branches
        // that the index starting with it serves: one for the tasks of a
        // lower rank and one for those of the cursor's rank and a greater
        // id (which PostgreSQL may as well read from the primary key).
        const ranked = database.queued((task) => ({ id: task.id }), {
          where: { status: "done" },
          orderBy: (task) => [
            task.status.ascending,
            task.rank.descending,
            task.id.ascending,
          ],
        });
        const expected = (await ranked.execute()).map(({ id }) => id);
        const start = await ranked.page({ size: 5000 });

        expect(
          (await ranked.page({ size: 20, after: start.nextCursor })).items.map(
            ({ id }) => id,
          ),
        ).toEqual(expected.slice(5000, 5020));

        const branches = await scansOf();

        expect(branches.sql).toContain("UNION ALL");
        expect(branches.sql).not.toMatch(/"status" [<>]/);
        expect(branches.indexed).toBe(true);
        expect(branches.read).toBeLessThan(1000);
      } finally {
        await fixture.close();
      }
    });
  },
);
