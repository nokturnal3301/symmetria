import { expect } from "bun:test";
import {
  and,
  or,
  not,
  createDatabase,
  schema,
  int,
  bool,
  type Predicate,
} from "../../../packages/runtime/src";
import { isolatedDriver, test } from "../../support/isolated-driver";

test("generated write filters agree with PostgreSQL across NULLs and range boundaries", async () => {
  const driver = isolatedDriver();
  const db = createDatabase({
    schema: schema({
      samples: { id: int, n: int.nullable, seen: bool.default(false) },
    }),
    driver,
  });
  driver.createTables(db);
  try {
    const values = [null, -2, -1, 0, 1, 2];
    await db.samples.insert(values.map((n, id) => ({ id, n })));
    // Read the unguarded expression in PostgreSQL. A refused UPDATE must
    // really match every row; an accepted one must return exactly those IDs.
    type Filter = Parameters<ReturnType<typeof db.samples.update>["where"]>[0];
    type Field = Parameters<Filter>[0]["n"];
    const leaves: ((n: Field) => Predicate)[] = [
      (n) => n.is(null),
      (n) => n.isNot(null),
      ...[-1, 0, 1].flatMap((cut) => [
        (n: Field) => n.below(cut),
        (n: Field) => n.atLeast(cut),
        (n: Field) => n.is(cut),
      ]),
    ];
    let refused = 0;
    for (const a of leaves) {
      for (const b of leaves) {
        for (const combine of [
          (a: Predicate, b: Predicate) => or(a, b),
          (a: Predicate, b: Predicate) => and(a, not(b)),
        ]) {
          const filter: Filter = ({ n }) => combine(a(n), b(n));
          const selected = await db.samples(({ id }) => ({ id }), {
            where: filter,
          });
          const write = db.samples
            .update({ seen: true })
            .where(filter)
            .returning("id");
          try {
            const rows = await write;
            // These values represent every interval and endpoint in this
            // grammar, plus NULL. Matching them all is a tautology.
            expect(selected.length).toBeLessThan(values.length);
            expect(rows.map((r) => r.id).sort()).toEqual(
              selected.map((r) => r.id).sort(),
            );
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                error.message.includes("where() leaves no condition")
              )
            )
              throw error;
            expect(selected).toHaveLength(values.length);
            refused++;
          }
        }
      }
    }
    expect(refused).toBeGreaterThan(0);
  } finally {
    await db.$close();
  }
});
