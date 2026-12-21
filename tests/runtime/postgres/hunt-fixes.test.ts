import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  schema,
  table,
  many,
  one,
  index,
  int,
  text,
  numeric,
  minimum,
  sql,
  customType,
  operatorClass,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import { vector } from "../../../packages/runtime/src/entries/vector";
import { embedder } from "../../../packages/runtime/src/entries/search";
import { testDatabase, transactionPooling } from "../../support/postgres";
import { hasExtension } from "../../support/extensions";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

const moment = customType<Date>("timestamptz", {
  encode: (value) => value,
  decode: (value) => new Date(value as string | Date),
});
const tags = table({ id: int.auto, label: text.unique, books: many });
const books = table({ id: int.auto, title: text, tags: many(tags.books) });
const amounts = table({ id: int.auto, amount: numeric });
const moments = table({ id: int.auto, at: moment });
const model = schema({ tags, books, amounts, moments });

describe.skipIf(!databaseUrl)("fixes of the 2.4.0 bug hunt", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
  let database: typeof isolated.database;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: model,
      prefix: "symmetria_hunt",
      max: 4,
    });
    database = isolated.database;
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("connectOrCreate of the same rows in opposite orders does not deadlock", async () => {
    await database.tags.insert([{ label: "bun" }, { label: "postgres" }]);

    const results = await Promise.allSettled(
      Array.from({ length: 48 }, (_, position) =>
        database.books.insert({
          title: `book ${position}`,
          tags: {
            connectOrCreate:
              position % 2
                ? [{ label: "bun" }, { label: "postgres" }]
                : [{ label: "postgres" }, { label: "bun" }],
          },
        }),
      ),
    );

    expect(
      results.flatMap((result) =>
        result.status === "rejected" ? [String(result.reason)] : [],
      ),
    ).toEqual([]);
    expect(await database.tags((tag) => ({ id: tag.id })).count()).toBe(2);
    expect(await database.books((book) => ({ id: book.id })).count()).toBe(48);

    // A row that is not there yet is still created, once.
    await Promise.all(
      Array.from({ length: 8 }, (_, position) =>
        database.books.insert({
          title: `late ${position}`,
          tags: { connectOrCreate: [{ label: "new" }] },
        }),
      ),
    );
    expect(await database.tags((tag) => ({ id: tag.id })).count()).toBe(3);
  });

  test("omitted relation names and unique keys are never taken from Object.prototype", async () => {
    const labels = table({
      id: int.auto,
      constructor: text.nullable.unique,
      name: text.unique,
      toString: many,
    });
    const articles = table({ id: int.auto, label: one(labels.toString) });
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ labels, articles }),
    });
    try {
      const { labels, articles } = fixture.database;
      const flat = labels.insert({ name: "first" });
      expect(flat.toSQL().parameters).toEqual(["first"]);
      await flat;
      for (const name of ["first", "second"]) {
        await articles.insert({ label: { connectOrCreate: { name } } });
      }
      expect(
        await articles((r) => ({ name: r.label.name }), {
          orderBy: (r) => r.id.asc,
        }),
      ).toEqual([{ name: "first" }, { name: "second" }]);
    } finally {
      await fixture.close();
    }
  });

  test("a JavaScript number in a numeric column keeps every digit", async () => {
    const few = [{ amount: (0.1 + 0.2) as never }];
    const many_ = Array.from({ length: 120 }, () => ({
      amount: (0.1 + 0.2) as never,
    }));

    await database.amounts.insert(few);
    await database.amounts.insert(many_);

    const stored = await database.amounts((row) => ({ amount: row.amount }), {
      distinct: true,
    });

    expect(stored).toEqual([{ amount: "0.30000000000000004" }]);
  });

  test("a Date outside years 1 to 9999 is written the same in both insert forms", async () => {
    const caesar = new Date(Date.UTC(2000, 2, 15, 1, 2, 3));
    caesar.setUTCFullYear(-43);
    const far = new Date(Date.UTC(12000, 0, 1));

    await database.moments.insert([{ at: caesar }, { at: far }]);
    await database.moments.insert(
      Array.from({ length: 120 }, (_, position) => ({
        at: position % 2 ? caesar : far,
      })),
    );

    const stored = await database.moments((row) => ({ at: row.at }), {
      distinct: true,
      orderBy: (row) => row.at.asc,
    });

    expect(stored.map((row) => row.at.getTime())).toEqual([
      caesar.getTime(),
      far.getTime(),
    ]);
  });

  test("$close() ends open streams instead of waiting for their loops", async () => {
    const open = async () => {
      const fresh = await testDatabase({
        url: databaseUrl!,
        schema: model,
        prefix: "symmetria_hunt_stream",
        max: 2,
      });

      await fresh.database.amounts.insert(
        Array.from({ length: 20 }, (_, position) => ({
          amount: String(position),
        })),
      );

      return fresh;
    };
    const rows = (database: typeof isolated.database) =>
      database.amounts((row) => ({ id: row.id })).stream({ size: 3 });

    // A loop that closes the database and stops: the usual way out.
    const first = await open();
    let read = 0;

    for await (const _row of rows(first.database)) {
      read += 1;

      if (read === 4) {
        await first.database.$close();
        break;
      }
    }

    expect(read).toBe(4);
    await first.close();

    // A loop that reads on is told why it cannot.
    const second = await open();
    const reading = (async () => {
      for await (const _row of rows(second.database)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 20));
    await second.database.$close();
    await expect(reading).rejects.toThrow(
      "symmetria: the database was closed while this stream was open",
    );
    await second.close();
  });

  test("$close() inside its own transaction fails instead of waiting forever", async () => {
    await expect(
      database.$transaction(async () => {
        await isolated.database.$close();
      }),
    ).rejects.toThrow(
      "symmetria: $close() was called inside a $transaction() of the same database; close it after the transaction ends",
    );
    // The database is still open.
    expect(await database.tags((tag) => ({ id: tag.id })).count()).toBe(3);
  });
});

const size = 8;
const unit = (seed: number): number[] => {
  const values = Array.from({ length: size }, (_, position) =>
    Math.sin(seed * (position + 1) * 12.9898),
  );
  const length = Math.hypot(...values);

  return values.map((value) => value / length);
};
const fixed = embedder(size, async (texts) => texts.map(() => unit(1)), {
  name: "fixed",
});
const items = table({
  id: int.auto,
  kind: text,
  body: text,
  position: vector(size),
})
  .indexes((item) => ({
    position: index(operatorClass(item.position, "vector_l2_ops")).using(
      "hnsw",
    ),
  }))
  .search((item) => ({ about: { meaning: fixed(item.body) } }));
const vectors = schema({ items }, { extensions: ["vector"] });
const available = await hasExtension(databaseUrl, "vector");

describe.skipIf(!available)("nearest rows through an HNSW index", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof vectors>>>;
  let database: typeof isolated.database;
  const question = unit(7);
  // One row in fifty is "rare", and never among the nearest of the question.
  const rare = 60;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: vectors,
      prefix: "symmetria_hunt_vector",
      max: 2,
      searchPath: ["public"],
    });
    database = isolated.database;
    await database.items.insert(
      Array.from({ length: 3000 }, (_, position) => {
        const point = unit(position + 100);

        return {
          kind: position % 50 === 0 ? "rare" : "common",
          body: `item ${position}`,
          position: point,
          about: point,
        };
      }),
    );
    await isolated.driver.execute({ sql: "ANALYZE", parameters: [] });
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("a filter and a long LIMIT get every row they ask for", async () => {
    const filtered = await database.items((item) => ({ id: item.id }), {
      where: { kind: "rare" },
      orderBy: (item) => item.position.l2Distance(question).asc,
      limit: 25,
    });

    expect(filtered).toHaveLength(25);

    const long = await database.items((item) => ({ id: item.id }), {
      orderBy: (item) => item.position.l2Distance(question).asc,
      limit: 300,
    });

    expect(long).toHaveLength(300);
  });

  test("a stream reads the rows an await reads", async () => {
    const query = database.items((item) => ({ id: item.id }), {
      where: { kind: "rare" },
      orderBy: (item) => item.position.l2Distance(question).asc,
    });
    const streamed: number[] = [];

    for await (const row of query.stream({ size: 20 })) {
      streamed.push(row.id);
    }

    expect(streamed).toEqual((await query).map((row) => row.id));
    expect(streamed).toHaveLength(rare);
  });

  const byDistance = () =>
    database.items((item) => ({ id: item.id }), {
      where: { kind: "rare" },
      orderBy: (item) => [item.position.l2Distance(question).asc, item.id.asc],
    });

  test("pages by distance cover every row once", async () => {
    const query = byDistance();
    const paged: number[] = [];
    let after: Parameters<typeof query.page>[0]["after"] = null;

    for (;;) {
      const page = await query.page({ size: 7, after });

      paged.push(...page.items.map((row) => row.id));

      if (!page.nextCursor) {
        break;
      }

      after = page.nextCursor;
    }

    const all = (await query).map((row) => row.id);

    expect(all).toHaveLength(rare);
    expect(new Set(paged).size).toBe(rare);
    expect(paged).toEqual(all);
  });

  const expectExactSort = async (query: { toSQL: () => CompiledQuery }) => {
    const { sql, parameters } = query.toSQL();
    // An HNSW scan can happen to find every match. Check the plan too, even
    // when this server would normally prefer a sequential scan.
    const plan = await isolated.driver.transaction(async (transaction) => {
      await transaction.execute({
        sql: "SET LOCAL enable_seqscan = off",
        parameters: [],
      });
      await transaction.execute({
        sql: "SET LOCAL enable_hashagg = off",
        parameters: [],
      });
      const result = await transaction.execute({
        sql: `EXPLAIN (COSTS OFF) ${sql}`,
        parameters,
      });

      return (Array.isArray(result) ? result : result.rows)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
    });

    expect(plan).not.toContain("items_position_idx");
  };

  test("a full distance sort cannot use the approximate index", async () => {
    await expectExactSort(byDistance());
  });

  test("a filtered minimum sees rows outside the first neighbours", async () => {
    const filtered = database.items(
      (item) => ({ nearest: minimum(item.position.l2Distance(question)) }),
      { where: { kind: "rare" } },
    );
    await expectExactSort(filtered);
    const distances = await database.items(
      (item) => ({ d: item.position.l2Distance(question) }),
      { where: { kind: "rare" } },
    );
    expect(await filtered).toEqual([
      { nearest: Math.min(...distances.map(({ d }) => d)) },
    ]);
  });

  test("a distance interpolated in SQL cannot truncate a window or a minimum", async () => {
    const ranked = database.items((row) => ({
      position: sql<number>`(row_number() OVER (ORDER BY ${row.position.l2Distance(question).asc}))::int`,
    }));
    const total = database.items(
      () => ({ n: sql<number>`(count(*) OVER ())::int` }),
      { orderBy: (row) => row.position.l2Distance(question).asc, limit: 1 },
    );
    const nearest = database.items(
      (row) => ({ d: sql<number>`min(${row.position.l2Distance(question)})` }),
      { where: { kind: "rare" } },
    );
    await expectExactSort(ranked);
    await expectExactSort(total);
    await expectExactSort(nearest);
    expect(await ranked).toHaveLength(3000);
    expect(await total).toEqual([{ n: 3000 }]);
    const rows = await database.items(
      (row) => ({ d: row.position.l2Distance(question) }),
      { where: { kind: "rare" } },
    );
    expect(await nearest).toEqual([{ d: Math.min(...rows.map((r) => r.d)) }]);
  });

  test("a constant leading key cannot promote an unwidened distance scan", async () => {
    const result = database.items((item) => ({ id: item.id }), {
      where: { kind: "common" },
      orderBy: (item) => [
        item.kind.asc,
        item.position.l2Distance(question).asc,
      ],
      limit: 120,
    });
    await expectExactSort(result);
    expect(await result).toHaveLength(120);
  });

  test("grouping and deduplicating distances cannot read just the first neighbours", async () => {
    const grouped = database.items(
      (item, { count }) => ({
        d: item.position.l2Distance(question),
        n: count(),
      }),
      {
        groupBy: (item) => [item.position.l2Distance(question)],
        having: (item) => item.position.l2Distance(question).atLeast(0),
        orderBy: (item) => item.position.l2Distance(question).asc,
      },
    );
    const distinct = database.items(
      (item) => ({ d: item.position.l2Distance(question) }),
      { distinct: true },
    );
    await expectExactSort(grouped);
    await expectExactSort(distinct);
    const groups = await grouped;
    expect(groups.reduce((total, row) => total + row.n, 0)).toBe(3000);
    expect((await distinct).map(({ d }) => d).sort((a, b) => a - b)).toEqual(
      groups.map(({ d }) => d),
    );
  });

  test("a distance projected through a CTE still widens a nearest scan", async () => {
    const distances = database
      .items((item) => ({ id: item.id, d: item.position.l2Distance(question) }))
      .cte("distances");
    const nearest = await distances({
      orderBy: (item) => item.d.asc,
      limit: 100,
    });

    expect(new Set(nearest.map((row) => row.id)).size).toBe(100);
    const all = distances((item) => ({ id: item.id, d: item.d }), {
      orderBy: (item) => [item.d.asc, item.id.asc],
      distinct: true,
    });

    await expectExactSort(all);
    expect(await all).toHaveLength(3000);
  });

  test("window ranks, streams and cursors see the whole distance ordering", async () => {
    const ranked = database.items(
      (item, { rowNumber }) => ({
        id: item.id,
        position: rowNumber().over({
          orderBy: [item.position.l2Distance(question).asc, item.id.asc],
        }),
      }),
      {
        orderBy: (item) => [
          item.position.l2Distance(question).asc,
          item.id.asc,
        ],
      },
    );

    await expectExactSort(ranked);
    const rows = await ranked;
    expect(rows).toHaveLength(3000);
    expect(rows.at(-1)?.position).toBe(3000);
    const streamed: number[] = [];

    for await (const row of ranked.stream({ size: 500 })) {
      streamed.push(row.id);
    }

    expect(streamed).toEqual(rows.map((row) => row.id));
    const first = await ranked.page({ size: 100 });
    expect(first.items).toEqual(rows.slice(0, 100));
    expect(first.nextCursor).not.toBeNull();
    const second = await ranked.page({ size: 100, after: first.nextCursor });
    expect(second.items).toEqual(rows.slice(100, 200));
  });

  test("a selected distance stays valid as a DISTINCT ordering", async () => {
    const rows = await database.items(
      (item) => ({ id: item.id, distance: item.position.l2Distance(question) }),
      {
        where: { kind: "rare" },
        distinct: true,
        orderBy: (item) => [
          item.position.l2Distance(question).asc,
          item.id.asc,
        ],
        offset: 1,
      },
    );

    expect(rows).toHaveLength(rare - 1);
    const distances = rows.map((row) => row.distance);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });

  test("a filtered search by meaning finds the rows of the filter", async () => {
    const found = await database.items.search((item) => ({ kind: item.kind }), {
      about: question,
      where: { kind: "rare" },
      limit: 10,
    });

    expect(found).toEqual(Array.from({ length: 10 }, () => ({ kind: "rare" })));

    const scoped = await database
      .$scope({ items: (item) => item.kind.is("rare") })
      .items.search((item) => ({ kind: item.kind }), {
        about: question,
        limit: 10,
      });

    expect(scoped).toHaveLength(10);
    expect(
      await database.items.search((item) => ({ id: item.id }), {
        about: question,
        limit: 80,
      }),
    ).toHaveLength(80);
  });
});

test.skipIf(!available || transactionPooling)(
  "a short HNSW scan recovers equal vectors before applying the offset or ranking a search",
  async () => {
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: vectors,
      max: 1,
      searchPath: ["public"],
    });
    try {
      // Identical points can leave whole groups unreachable in the index
      // even with iterative scanning and a large candidate budget.
      const { items } = fixture.database;
      const point = [1, 0, 0, 0, 0, 0, 0, 0];
      await fixture.driver.execute({
        sql: `INSERT INTO items(kind, body, position, about)
              SELECT 'same', 'text', $1::text::vector, $1::text::vector
              FROM generate_series(1, 3000)`,
        parameters: [JSON.stringify(point)],
      });
      await fixture.driver.execute({
        sql: "SET enable_seqscan = off",
        parameters: [],
      });
      const tail = items((r) => ({ id: r.id }), {
        orderBy: (r) => r.position.l2Distance(point).asc,
        limit: 15,
        offset: 2985,
      });
      expect(await tail).toHaveLength(15);
      const all = await items.search((r) => ({ id: r.id }), {
        about: point,
        candidates: 3000,
        limit: 3000,
      });
      expect(all.map((row) => row.id)).toEqual(
        Array.from({ length: 3000 }, (_, i) => i + 1),
      );
    } finally {
      await fixture.close();
    }
  },
);

test.skipIf(!available)(
  "an IVFFlat window numbers rows in final distance order",
  async () => {
    const places = table({ id: int.auto, point: vector(3) }).indexes(
      (place) => ({
        point: index(operatorClass(place.point, "vector_l2_ops"))
          .using("ivfflat")
          .with({ lists: 16 }),
      }),
    );
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: schema({ places }, { extensions: ["vector"] }),
      max: 1,
      searchPath: ["public"],
    });
    try {
      const { database, driver } = isolated;
      for (const sql of [
        "INSERT INTO places (point) SELECT ARRAY[sin(i),cos(i),sin(i*3)]::vector FROM generate_series(1,2000) i",
        "REINDEX TABLE places",
        "ANALYZE places",
      ]) {
        await driver.execute({ sql, parameters: [] });
      }
      const point = [1, 0, 0];
      const nearest = database.places(
        (place, { rowNumber }) => ({
          d: place.point.l2Distance(point),
          position: rowNumber().over({
            orderBy: place.point.l2Distance(point).asc,
          }),
        }),
        { orderBy: (place) => place.point.l2Distance(point).asc, limit: 500 },
      );
      expect(nearest.toSQL().sql).not.toContain("relaxed_order");
      const rows = await nearest;
      expect(rows).toHaveLength(500);
      expect(rows.map(({ position }) => position)).toEqual(
        rows.map((_, index) => index + 1),
      );
      const distances = rows.map(({ d }) => d);
      expect(distances).toEqual([...distances].sort((a, b) => a - b));
    } finally {
      await isolated.close();
    }
  },
);
