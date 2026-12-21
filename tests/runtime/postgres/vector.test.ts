import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  schema,
  table,
  index,
  int,
  text,
  prepare,
  operatorClass,
  exists,
  sql,
  maximum,
  minimum,
  lead,
  or,
} from "../../../packages/runtime/src";
import { vector, halfvec } from "../../../packages/runtime/src/entries/vector";
import { testDatabase, transactionPooling } from "../../support/postgres";
import { hasExtension } from "../../support/extensions";

const documents = table({
  id: int.auto,
  content: text,
  embedding: vector(3),
  optional: vector(3).nullable,
}).indexes((documents) => ({
  embedding: index(operatorClass(documents.embedding, "vector_cosine_ops"))
    .using("hnsw")
    .with({ m: 16, ef_construction: 64 }),
}));
const halves = table({ id: int.auto, half: halfvec(3) });
const model = schema({ documents, halves }, { extensions: ["vector"] });

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
const available = await hasExtension(databaseUrl, "vector");

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : ((result as { rows?: Record<string, unknown>[] }).rows ?? []);

describe.skipIf(!available)("pgvector on PostgreSQL", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
  let database: typeof isolated.database;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: model,
      prefix: "symmetria_vector",
      max: 1,
      searchPath: ["public"],
    });
    database = isolated.database;
    await database.documents.insert([
      { content: "east", embedding: [1, 0, 0] },
      { content: "north", embedding: [0, 1, 0] },
      { content: "north-east", embedding: [0.7, 0.7, 0] },
    ]);
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("embeddings round-trip as number arrays", async () => {
    const rows = await database.documents(
      (doc) => ({ content: doc.content, embedding: doc.embedding }),
      { orderBy: (doc) => doc.id.ascending },
    );

    expect(rows.map((row) => row.content)).toEqual([
      "east",
      "north",
      "north-east",
    ]);
    expect(Array.isArray(rows[0]!.embedding)).toBe(true);
    expect([...rows[0]!.embedding]).toEqual([1, 0, 0]);
    expect(typeof rows[2]!.embedding[0]).toBe("number");
    expect(rows[2]!.embedding[0]).toBeCloseTo(0.7, 5);
  });

  test("a NULL embedding has a NULL distance, as its type says", async () => {
    const rows = await database.documents(
      (doc) => ({
        distance: doc.optional.l2Distance([1, 0, 0]),
        reverse: doc.embedding.cosineDistance(doc.optional),
      }),
      { orderBy: (doc) => doc.id.ascending },
    );

    expect(rows[0]).toEqual({ distance: null, reverse: null });
  });

  test("nearest neighbours order by distance with plausible values", async () => {
    const nearest = await database.documents(
      (doc) => ({
        content: doc.content,
        cosine: doc.embedding.cosineDistance([1, 0.1, 0]),
        l2: doc.embedding.l2Distance([1, 0.1, 0]),
        inner: doc.embedding.innerProduct([1, 0.1, 0]),
        l1: doc.embedding.l1Distance([1, 0.1, 0]),
      }),
      {
        orderBy: (doc) => doc.embedding.cosineDistance([1, 0.1, 0]).ascending,
        limit: 2,
      },
    );

    expect(nearest.map((row) => row.content)).toEqual(["east", "north-east"]);
    expect(nearest[0]!.cosine).toBeGreaterThanOrEqual(0);
    expect(nearest[0]!.cosine).toBeLessThan(nearest[1]!.cosine);
    expect(nearest[0]!.l2).toBeGreaterThanOrEqual(0);
    expect(nearest[0]!.inner).toBeLessThan(0);
    expect(nearest[0]!.l1).toBeCloseTo(0.1, 5);
    expect(typeof nearest[0]!.cosine).toBe("number");

    const filtered = await database.documents((doc) => ({ id: doc.id }), {
      where: (doc) => doc.embedding.l2Distance([0, 1, 0]).below(0.01),
    });
    expect(filtered).toEqual([{ id: 2 }]);
  });

  test("prepared queries bind vector parameters", async () => {
    const nearest = prepare({ query: vector(3), size: int }, (parameters) =>
      database.documents((doc) => ({ content: doc.content }), {
        orderBy: (doc) => doc.embedding.l2Distance(parameters.query).ascending,
        limit: parameters.size,
      }),
    );

    expect(await nearest.execute({ query: [0, 1, 0], size: 1 })).toEqual([
      { content: "north" },
    ]);
    expect(await nearest.execute({ query: [1, 0, 0], size: 1 })).toEqual([
      { content: "east" },
    ]);
  });

  test("the HNSW index exists and serves nearest-neighbour queries", async () => {
    const indexes = rowsOf(
      await isolated.driver.execute({
        sql: "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'documents'",
        parameters: [],
      }),
    ).map((row) => String(row.indexdef));

    expect(
      indexes.some(
        (definition) =>
          definition.includes("USING hnsw") &&
          definition.includes("vector_cosine_ops") &&
          definition.includes("m='16'"),
      ),
    ).toBe(true);

    const compiled = database
      .documents((doc) => ({ id: doc.id }), {
        orderBy: (doc) => doc.embedding.cosineDistance([1, 0, 0]).ascending,
        limit: 2,
      })
      .toSQL();

    // SET LOCAL keeps the planner setting on this transaction's connection.
    const plan = await isolated.driver.transaction(async (transaction) => {
      await transaction.execute({
        sql: "SET LOCAL enable_seqscan = off",
        parameters: [],
      });

      return rowsOf(
        await transaction.execute({
          sql: `EXPLAIN ${compiled.sql}`,
          parameters: [...compiled.parameters],
        }),
      )
        .map((row) => String(row["QUERY PLAN"]))
        .join("\n");
    });

    expect(plan).toContain("documents_embedding_idx");
  });

  test.skipIf(transactionPooling)(
    "a limited distance query keeps NULL rows and computes windows beyond its nearest neighbours",
    async () => {
      const items = table({ id: int, point: vector(3).nullable }).indexes(
        (item) => ({
          point: index(operatorClass(item.point, "vector_cosine_ops")).using(
            "hnsw",
          ),
        }),
      );
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ items }, { extensions: ["vector"] }),
        max: 1,
        searchPath: ["public"],
      });
      try {
        const { items } = fixture.database;
        // The cosine index contains neither the zero vector nor NULL.
        await items.insert([
          { id: 1, point: [1, 0, 0] },
          { id: 2, point: [0, 1, 0] },
          { id: 3, point: [0, 0, 0] },
          { id: 4, point: null },
        ]);
        await fixture.driver.execute({
          sql: "SET enable_seqscan = off",
          parameters: [],
        });
        const question = [1, 0, 0];
        const all = await items((r) => ({ id: r.id }), {
          orderBy: (r) => r.point.cosineDistance(question).asc,
          limit: 4,
        });
        expect(all.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
        let includeNull = false;
        const scoped = fixture.database.$scope({
          items: (r) =>
            includeNull
              ? or(r.point.isNot(null), r.id.is(4))
              : r.point.isNot(null),
        });
        const distances = scoped
          .items((r) => ({
            id: r.id,
            distance: r.point.cosineDistance(question),
          }))
          .cte("distances");
        const nearest = distances((r) => ({ id: r.id }), {
          orderBy: (r) => r.distance.asc,
          limit: 4,
        });
        expect(nearest.toSQL().sql).toContain("hnsw.iterative_scan");
        expect((await nearest).map(({ id }) => id)).toEqual([1, 2, 3]);
        includeNull = true;
        expect(nearest.toSQL().sql).not.toContain("hnsw.iterative_scan");
        expect((await nearest).map(({ id }) => id)).toEqual([1, 2, 3, 4]);
        const rows = await items(
          (r, { count, rowNumber }) => {
            const orderBy = r.point.cosineDistance(question).asc;
            return {
              id: r.id,
              position: rowNumber().over({ orderBy }),
              total: count().over({}),
              entire: count().over({
                orderBy,
                rows: ["unbounded preceding", "unbounded following"],
              }),
              later: lead(r.id, 2).over({ orderBy }),
            };
          },
          {
            where: (r) => r.point.isNot(null),
            orderBy: (r) => r.point.cosineDistance(question).asc,
            limit: 1,
          },
        );
        expect(rows).toEqual([
          { id: 1, position: 1, total: 3, entire: 3, later: 3 },
        ]);
      } finally {
        await fixture.close();
      }
    },
  );

  test.skipIf(transactionPooling)(
    "a short cosine page evaluates SQL in derived tables and subqueries only once",
    async () => {
      const run = (sql: string) =>
        isolated.driver.execute({ sql, parameters: [] });
      await run("CREATE TEMP SEQUENCE cosine_calls");
      const calls = async () =>
        rowsOf(
          await run("SELECT last_value::int AS calls FROM cosine_calls"),
        )[0]!.calls;
      try {
        const source = database
          .documents((row) => ({
            id: row.id,
            point: row.embedding,
            n: sql<number>`nextval('cosine_calls')::int`,
          }))
          .as("source");
        const page = await source((row) => ({ n: row.n }), {
          orderBy: (row) => row.point.cosineDistance([1, 0, 0]).asc,
          limit: 10,
        });
        expect(page).toHaveLength(3);
        expect(await calls()).toBe(3);
        await run("ALTER SEQUENCE cosine_calls RESTART WITH 1");
        const condition = exists(
          database.documents((row) => ({ id: row.id }), {
            where: () => sql<boolean>`nextval('cosine_calls') > 0`,
          }),
        );
        expect(
          await database.documents((row) => ({ id: row.id }), {
            where: () => condition,
            orderBy: (row) => row.embedding.cosineDistance([1, 0, 0]).asc,
            limit: 10,
          }),
        ).toHaveLength(3);
        expect(await calls()).toBe(1);
      } finally {
        await run("DROP SEQUENCE cosine_calls");
      }
    },
  );

  test.skipIf(transactionPooling)(
    "a short indexed cosine page includes zero vectors without scanning twice on a full page",
    async () => {
      const items = table({ id: int, title: text, point: vector(3) })
        .indexes((row) => ({
          point: index(operatorClass(row.point, "vector_cosine_ops")).using(
            "hnsw",
          ),
        }))
        .named("__symmetria_prefix");
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ items }, { extensions: ["vector"] }),
        max: 1,
        searchPath: ["public"],
      });
      try {
        const { items } = fixture.database;
        await items.insert([
          { id: 1, title: "one", point: [1, 0, 0] },
          { id: 2, title: "two", point: [0, 1, 0] },
          { id: 3, title: "b", point: [0, 0, 0] },
          { id: 4, title: "a", point: [0, 0, 0] },
        ]);
        await fixture.driver.execute({
          sql: "SET enable_seqscan = off",
          parameters: [],
        });
        const nearest = prepare({ q: vector(3), size: int, skip: int }, (p) =>
          items((r) => ({ id: r.id }), {
            orderBy: (r) => [r.point.cosineDistance(p.q).asc, r.title.asc],
            limit: p.size,
            offset: p.skip,
          }),
        );
        const full = { q: [1, 0, 0], size: 2, skip: 0 };
        // PG14 may choose a sequential scan with a second sort key.
        const { sql, parameters } = items((r) => ({ id: r.id }), {
          orderBy: (r) => r.point.cosineDistance(full.q).asc,
          limit: full.size,
        }).toSQL();
        expect(parameters.filter((value) => value === "[1,0,0]")).toHaveLength(
          1,
        );
        expect(
          nearest.toSQL(full).parameters.filter((value) => value === "[1,0,0]"),
        ).toHaveLength(1);
        const plan = rowsOf(
          await fixture.driver.execute({
            sql: `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`,
            parameters,
          }),
        )
          .map((row) => row["QUERY PLAN"])
          .join("\n");
        expect(plan).toContain("Index Scan");
        expect(plan).toMatch(/Seq Scan .+never executed/);
        expect(await nearest.execute(full)).toEqual([{ id: 1 }, { id: 2 }]);
        expect(await nearest.execute({ ...full, skip: 1, size: 5 })).toEqual([
          { id: 2 },
          { id: 4 },
          { id: 3 },
        ]);
        expect(await nearest.execute({ ...full, skip: 3 })).toEqual([
          { id: 3 },
        ]);
        expect(await nearest.execute({ ...full, q: [0, 0, 0] })).toEqual([
          { id: 4 },
          { id: 3 },
        ]);
        await items.insert({ id: 5, title: "opposite", point: [-1, 0, 0] });
        expect(await nearest.execute({ ...full, q: [1e-30, 0, 0] })).toEqual([
          { id: 1 },
          { id: 5 },
        ]);
        expect(
          await nearest.execute({ ...full, q: [1e-30, 0, 0], skip: 1 }),
        ).toEqual([{ id: 5 }, { id: 4 }]);
      } finally {
        await fixture.close();
      }
    },
  );

  test("minimum() and maximum() of a halfvec compare element by element", async () => {
    await database.halves.insert([
      { half: [1, 0, 0] as never },
      { half: [0, 1, 0] as never },
    ]);

    expect(
      await database.halves.aggregate((row) => ({
        least: minimum(row.half),
        top: maximum(row.half),
      })),
    ).toEqual({ least: [0, 1, 0], top: [1, 0, 0] } as never);
  });

  test("a NaN distance reads as a number inside a nested result", async () => {
    const [row] = await database.documents(
      (document) => ({
        id: document.id,
        nested: database.documents(
          (inner) => ({
            // The cosine distance to a zero vector is NaN in pgvector.
            distance: inner.embedding.cosineDistance([0, 0, 0]),
          }),
          { where: (inner) => inner.id.is(document.id) },
        ),
      }),
      { limit: 1 },
    );

    expect(typeof row!.nested[0]!.distance).toBe("number");
    expect(Number.isNaN(row!.nested[0]!.distance)).toBe(true);
  });

  test("a reused plan reads the question vector once, not for every row", async () => {
    const query = database
      .documents((doc) => ({ id: doc.id }), {
        where: (doc) => doc.content.isNot("none"),
        orderBy: (doc) => doc.embedding.cosineDistance([1, 0, 0]).asc,
        limit: 2,
      })
      .toSQL();
    const text = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;

    // A kept statement switches to a generic plan after five runs; this one
    // has it from the start. The distance compares against the vector the
    // plan read once, where `$n::text::vector` would parse it on every row.
    const plan = await isolated.driver.transaction(async (transaction) => {
      await transaction.execute({
        sql: "SET LOCAL plan_cache_mode = force_generic_plan",
        parameters: [],
      });
      await transaction.execute({
        sql: `PREPARE nearest_generic AS ${query.sql}`,
        parameters: [],
      });

      try {
        return rowsOf(
          await transaction.execute({
            sql: `EXPLAIN (VERBOSE, COSTS OFF) EXECUTE nearest_generic(${query.parameters.map(text).join(", ")})`,
            parameters: [],
          }),
        ).map((row) => String(Object.values(row)[0]).trim());
      } finally {
        await transaction.execute({
          sql: "DEALLOCATE nearest_generic",
          parameters: [],
        });
      }
    });
    const ordering = plan.filter((line) =>
      /^(?:Sort Key|Order By):/.test(line),
    );

    expect(ordering.length).toBeGreaterThan(0);
    expect(ordering.filter((line) => line.includes("::vector"))).toEqual([]);
    expect(
      await database.documents((doc) => ({ content: doc.content }), {
        orderBy: (doc) => doc.embedding.cosineDistance([1, 0, 0]).asc,
        limit: 1,
      }),
    ).toEqual([{ content: "east" }]);
  });
});
