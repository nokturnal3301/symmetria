import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  schema,
  int,
  smallint,
  real,
  doublePrecision,
  date,
  text,
  timestamp,
  timestamptz,
  prepare,
  bigint,
  bytea,
  createDatabase,
  sql,
  QueryError,
  ConnectionError,
} from "../../../packages/runtime/src";
import { bun, transactionPooling } from "../../support/postgres";
import { postgres as pg } from "../../../packages/runtime/src/entries/pg";
import { testDatabase } from "../../../packages/kit/src/testing";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;

const model = schema({
  samples: {
    id: int,
    count: int.nullable,
    small: smallint.nullable,
    single: real.nullable,
    double: doublePrecision.nullable,
    day: date.nullable,
    local: timestamp.nullable,
    zoned: timestamptz.nullable,
    numbers: int.array.nullable,
    singles: real.array.nullable,
    title: text.nullable,
  },
});

type Fixture = Awaited<ReturnType<typeof testDatabase<typeof model>>>;

/** Rows of a raw statement, as PostgreSQL's text output when the SQL casts to text. */
const select = async (
  { driver }: Fixture,
  sql: string,
  parameters: unknown[] = [],
): Promise<Record<string, unknown>[]> => {
  const result = await driver.execute({ sql, parameters });

  return Array.isArray(result) ? result : result.rows;
};

describe.skipIf(!url)(
  "values read and written alike by Bun.SQL and node-postgres",
  () => {
    const fixtures: [string, Fixture][] = [];

    beforeAll(async () => {
      for (const [name, driver] of [
        ["Bun.SQL", bun],
        ["node-postgres", pg],
      ] as const) {
        fixtures.push([
          name,
          await testDatabase({
            url: url!,
            schema: model,
            driver,
            max: 2,
            prefix: "symmetria_parity",
          }),
        ]);
      }
    });

    afterAll(async () => {
      await Promise.all(fixtures.map(([, fixture]) => fixture.close()));
    });

    /** Runs the scenario on both drivers and returns each result by driver name. */
    const both = async <Result>(
      scenario: (fixture: Fixture) => Promise<Result>,
    ): Promise<Record<string, Result>> => {
      const results: Record<string, Result> = {};

      for (const [name, fixture] of fixtures) {
        await fixture.driver.execute({
          sql: "TRUNCATE samples",
          parameters: [],
        });
        results[name] = await scenario(fixture);
      }

      return results;
    };

    test("a number, a bigint or a boolean given for a text column is compared as its text by both", async () => {
      // The types refuse it; plain JavaScript does not. node-postgres sent
      // every value as text, Bun.SQL with its own type, which PostgreSQL
      // refused: operator does not exist: text = integer.
      const results = await both(async ({ database }) => {
        await database.samples.insert([
          { id: 1, title: "5" },
          { id: 2, title: "true" },
          { id: 3, title: "6" },
          { id: 4, title: "-0" },
          { id: 5, title: "0" },
        ]);
        const ids = async (where: unknown) =>
          (
            await database.samples(({ id }) => ({ id }), {
              where: where as never,
              orderBy: { id: "asc" },
            })
          ).map(({ id }) => id);

        return {
          number: await ids({ title: 5 }),
          bigint: await ids({ title: 5n }),
          boolean: await ids({ title: true }),
          listed: await ids((sample: { title: { in: Function } }) =>
            sample.title.in([5, 6]),
          ),
          between: await ids((sample: { title: { between: Function } }) =>
            sample.title.between(5, 6),
          ),
          // Negative zero keeps its sign, as a write of it does.
          negativeZero: await ids({ title: -0 }),
          zero: await ids({ title: 0 }),
        };
      });

      expect(results["Bun.SQL"]).toEqual(results["node-postgres"]!);
      expect(results["Bun.SQL"]).toEqual({
        number: [1],
        bigint: [1],
        boolean: [2],
        listed: [1, 3],
        between: [1, 3],
        negativeZero: [4],
        zero: [5],
      });
    });

    test("the rows of a statement are counted alike, also where PostgreSQL's completion message counts none", async () => {
      // Bun.SQL reported 0 rows for an EXPLAIN that returned its plan, which
      // the profiler showed.
      const counted = async ({ driver }: Fixture, sql: string) => {
        const result = await driver.execute({ sql, parameters: [] });

        return Array.isArray(result)
          ? [result.length, result.length]
          : [result.rows.length, result.affectedRows];
      };
      const results = await both(async (fixture) => ({
        inserted: await counted(
          fixture,
          "INSERT INTO samples (id) VALUES (1), (2), (3)",
        ),
        returned: await counted(
          fixture,
          "UPDATE samples SET id = id + 10 WHERE id < 3 RETURNING id",
        ),
        selected: await counted(fixture, "SELECT id FROM samples"),
        explained: await counted(
          fixture,
          "EXPLAIN (COSTS OFF) SELECT id FROM samples",
        ),
        shown: await counted(fixture, "SHOW server_version_num"),
        deleted: await counted(fixture, "DELETE FROM samples"),
      }));

      expect(results["Bun.SQL"]).toEqual(results["node-postgres"]!);
      expect(results["Bun.SQL"]).toEqual({
        inserted: [0, 3],
        returned: [2, 2],
        selected: [3, 3],
        explained: [1, 1],
        shown: [1, 1],
        deleted: [0, 3],
      });
    });

    test("integer[] and real[] read back from parameterized queries and RETURNING", async () => {
      const results = await both(async ({ database }) => ({
        returned: await database.samples
          .insert({ id: 1, numbers: [1, -2], singles: [0.1, 0.5] })
          .returning((sample) => ({
            numbers: sample.numbers,
            singles: sample.singles,
          })),
        filtered: await database.samples(
          (sample) => ({ numbers: sample.numbers, singles: sample.singles }),
          { where: (sample) => sample.id.atLeast(1) },
        ),
      }));

      for (const result of Object.values(results)) {
        expect(result).toEqual({
          returned: { numbers: [1, -2], singles: [0.1, 0.5] },
          filtered: [{ numbers: [1, -2], singles: [0.1, 0.5] }],
        });
      }
    });

    test("real reads as PostgreSQL prints it and both float types keep -0", async () => {
      const results = await both(async (fixture) => {
        const { database } = fixture;
        const returned = await database.samples
          .insert({ id: 1, single: 0.1, double: -0, singles: [-0, 1.1] })
          .returning((sample) => ({
            single: sample.single,
            double: sample.double,
            singles: sample.singles,
          }));
        const filtered = await database.samples(
          (sample) => ({ single: sample.single, double: sample.double }),
          { where: (sample) => sample.single.is(0.1) },
        );
        const stored = await select(
          fixture,
          "SELECT single::text AS single, double::text AS double, singles::text AS singles FROM samples",
        );

        return { returned, filtered, stored };
      });

      for (const { returned, filtered, stored } of Object.values(results)) {
        expect(returned).toEqual({
          single: 0.1,
          double: -0,
          singles: [-0, 1.1],
        });
        expect(Object.is(returned.double, -0)).toBe(true);
        expect(Object.is(returned.singles![0], -0)).toBe(true);
        expect(filtered).toEqual([{ single: 0.1, double: -0 }]);
        expect(stored).toEqual([
          { single: "0.1", double: "-0", singles: "{-0,1.1}" },
        ]);
      }
    });

    test("searchRank() reads the real value PostgreSQL prints on both drivers", async () => {
      const results = await both(async (fixture) => {
        const { database } = fixture;
        await database.samples.insert([
          { id: 1, title: "bun and postgres" },
          { id: 2, title: "postgres sql bun bun sql" },
        ]);
        const query = database.samples(
          (sample) => ({
            id: sample.id,
            rank: sample.title.searchRank("bun sql"),
          }),
          { orderBy: (sample) => sample.id.ascending },
        );
        const compiled = query.toSQL();
        const printed = await select(
          fixture,
          `SELECT "rank"::text AS "rank" FROM (${compiled.sql}) AS ranked ORDER BY "id"`,
          compiled.parameters,
        );

        return {
          ranks: (await query).map(({ rank }) => rank),
          printed: printed.map(({ rank }) => Number(rank)),
        };
      });

      for (const { ranks, printed } of Object.values(results)) {
        expect(ranks).toEqual(printed);
      }

      expect(results["Bun.SQL"]).toEqual(results["node-postgres"]!);
    });

    test("dates read in PostgreSQL's form, with and without parameters", async () => {
      const days = ["0999-05-05", "0044-03-15 BC", "infinity", "-infinity"];
      const results = await both(async ({ database }) => {
        await database.samples.insert(days.map((day, id) => ({ id, day })));
        const lookup = prepare({ from: int }, (parameters) =>
          database.samples((sample) => ({ day: sample.day }), {
            where: (sample) => sample.id.atLeast(parameters.from),
            orderBy: (sample) => sample.id.ascending,
          }),
        );

        return {
          plain: await database.samples((sample) => ({ day: sample.day }), {
            orderBy: (sample) => sample.id.ascending,
          }),
          parameterized: await lookup({ from: 0 }),
        };
      });

      for (const result of Object.values(results)) {
        expect(result.plain.map(({ day }) => day)).toEqual(days);
        expect(result.parameterized.map(({ day }) => day)).toEqual(days);
      }
    });

    test("BC and distant timestamps read back as the same Dates", async () => {
      const caesar = new Date("-000043-03-15T12:00:00.000Z");
      const future = new Date("+010000-01-01T00:00:00.000Z");
      const results = await both(async (fixture) => {
        const { database, driver } = fixture;
        await database.samples.insert([
          { id: 1, local: caesar, zoned: caesar },
          { id: 2, local: future, zoned: future },
        ]);
        const rows = await database.samples(
          (sample) => ({ local: sample.local, zoned: sample.zoned }),
          { orderBy: (sample) => sample.id.ascending },
        );
        const nested = await database.samples((sample) => ({
          payload: { local: sample.local, zoned: sample.zoned },
        }));
        const stored = await select(
          fixture,
          "SELECT local::text AS local FROM samples ORDER BY id",
        );
        await driver.execute({
          sql: "UPDATE samples SET local = 'infinity' WHERE id = 2",
          parameters: [],
        });
        const infinite = await database
          .samples((sample) => ({ local: sample.local }))
          .then(
            () => "read",
            (error: Error) => error.message,
          );

        return { rows, nested, stored, infinite };
      });

      for (const result of Object.values(results)) {
        expect(result.rows).toEqual([
          { local: caesar, zoned: caesar },
          { local: future, zoned: future },
        ]);
        expect(
          result.nested.sort(
            (left, right) =>
              left.payload.local!.getTime() - right.payload.local!.getTime(),
          ),
        ).toEqual(result.rows.map((payload) => ({ payload })));
        expect(result.stored).toEqual([
          { local: "0044-03-15 12:00:00 BC" },
          { local: "10000-01-01 00:00:00" },
        ]);
        expect(result.infinite).toMatch(/cannot represent timestamp value/);
      }
    });

    test("historic timestamptz instants survive a process time zone with second offsets", async () => {
      const instants = [
        // Kyiv's local mean time was UTC+2:02:04 until 1924, Monrovia's UTC-0:44:30 until 1972.
        "1920-06-01T12:00:00.000Z",
        "1971-06-01T12:00:00.000Z",
        "2026-06-01T12:00:00.000Z",
      ];
      const original = process.env.TZ;

      try {
        for (const zone of ["Europe/Kyiv", "Africa/Monrovia"]) {
          process.env.TZ = zone;
          const results = await both(async (fixture) => {
            const { database } = fixture;
            await database.samples.insert(
              instants.map((instant, id) => ({ id, zoned: new Date(instant) })),
            );
            const stored = await select(
              fixture,
              `SELECT to_char(zoned AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS zoned FROM samples ORDER BY id`,
            );
            const found = await Promise.all(
              instants.map((instant) =>
                database
                  .samples((sample) => ({ id: sample.id }), {
                    where: (sample) => sample.zoned.is(new Date(instant)),
                  })
                  .count(),
              ),
            );

            return { stored: stored.map((row) => row.zoned), found };
          });

          for (const result of Object.values(results)) {
            expect(result).toEqual({ stored: instants, found: [1, 1, 1] });
          }
        }
      } finally {
        if (original === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = original;
        }
      }
    });

    test("integer columns reject fractional and out-of-range numbers before either driver sends them", async () => {
      const results = await both(async ({ database }) => {
        // The queries build; running them rejects before anything is sent.
        const failure = (query: PromiseLike<unknown>) =>
          Promise.resolve(query).then(
            () => "accepted",
            (error: Error) => error.message,
          );

        await database.samples.insert({ id: 1, count: 7, small: 3 });

        return [
          await failure(
            database.samples((sample) => ({ id: sample.id }), {
              where: (sample) => sample.count.above(6.5),
            }),
          ),
          await failure(
            database.samples((sample) => ({ id: sample.id }), {
              where: (sample) => sample.count.is(2 ** 31),
            }),
          ),
          await failure(database.samples.insert({ id: 2, small: 70000 })),
          await database.samples((sample) => ({ id: sample.id }), {
            where: (sample) => sample.count.above(6),
          }),
        ];
      });

      expect(results["Bun.SQL"]).toEqual(results["node-postgres"]!);
      expect(results["Bun.SQL"]).toEqual([
        // A value compared with a column names it, as one written to it does.
        'symmetria: integer values are integers from -2147483648 to 2147483647, received 6.5 (column "samples.count")',
        'symmetria: integer values are integers from -2147483648 to 2147483647, received 2147483648 (column "samples.count")',
        'symmetria: smallint values are integers from -32768 to 32767, received 70000 (column "samples.small")',
        [{ id: 1 }],
      ]);
    });

    test("NULL array elements written outside Symmetria and invalid Dates fail loudly", async () => {
      const results = await both(async ({ database, driver }) => {
        await driver.execute({
          sql: "INSERT INTO samples (id, numbers) VALUES (1, '{1,NULL,3}')",
          parameters: [],
        });

        return {
          read: await database
            .samples((sample) => ({ numbers: sample.numbers }))
            .then(
              () => "read",
              (error: Error) => error.message,
            ),
          invalid: await Promise.resolve()
            .then(() =>
              database.samples.insert({ id: 2, zoned: new Date("x") }),
            )
            .then(
              () => "written",
              (error: Error) => error.message,
            ),
        };
      });

      for (const result of Object.values(results)) {
        expect(result.read).toMatch(
          /integer\[\] value from the database contains a NULL element/,
        );
        expect(result.invalid).toMatch(
          /timestamptz values must be valid Dates/,
        );
      }
    });
  },
);

describe.skipIf(!url)("named prepared statements on node-postgres", () => {
  // Named statements need a pooler that tracks them; the pooling run uses
  // one that does not (max_prepared_statements = 0), where `prepare: true`
  // is documented not to work.
  test.skipIf(transactionPooling)(
    "one read or write without values is prepared as well; any other text is sent as before",
    async () => {
      const prepared = async (prepare: boolean) => {
        const driver = pg({ url: url!, max: 1, prepare });
        const run = async (sql: string) => {
          const result = await driver.execute({ sql, parameters: [] });

          return Array.isArray(result) ? result : result.rows;
        };

        try {
          // One command and no values: prepared once, answered alike every time.
          for (const _ of [1, 2, 3]) {
            expect(
              await run("SELECT 20 AS size, now() <= now() AS live"),
            ).toEqual([{ size: 20, live: true }]);
          }

          // Several commands: the simple protocol takes them, a statement not.
          expect(await run("SELECT 1 AS a; SELECT 2 AS a")).toEqual([
            { a: 1 },
            { a: 2 },
          ]);
          // A `;` anywhere keeps a text unnamed: a quoted one, or the last.
          expect(await run("SELECT ';' AS quoted")).toEqual([{ quoted: ";" }]);
          expect(await run("SELECT 3 AS last;")).toEqual([{ last: 3 }]);

          // A parameter without its value is the statement's own error, as it
          // was, and the connection stays in use.
          const missing = await run("SELECT $1::int AS value").catch(
            (error: unknown) => error,
          );

          expect(missing).toBeInstanceOf(QueryError);
          expect(missing).not.toBeInstanceOf(ConnectionError);
          expect((missing as Error).message).toContain(
            "there is no parameter $1",
          );
          // Not a read or a write: never prepared.
          await run("SHOW server_version_num");

          return (
            await run(
              "SELECT name, statement FROM pg_prepared_statements ORDER BY name;",
            )
          ).map((row) => `${row.name}: ${row.statement}`);
        } finally {
          await driver.close();
        }
      };

      expect(await prepared(true)).toEqual([
        "symmetria_0: SELECT 20 AS size, now() <= now() AS live",
      ]);
      expect(await prepared(false)).toEqual([]);
    },
  );

  test.skipIf(transactionPooling)(
    "one-off statements stay within the limit on names, and a statement that comes again is prepared after them",
    async () => {
      const driver = pg({ url: url!, max: 1, prepare: true });
      const run = async (sql: string, parameters: unknown[] = []) => {
        const result = await driver.execute({ sql, parameters });

        return Array.isArray(result) ? result : result.rows;
      };
      // The `;` keeps the question itself unnamed and out of its own answer.
      const prepared = async () =>
        (
          await run(
            "SELECT count(*)::int AS names, count(*) FILTER (WHERE statement LIKE '%$1%')::int AS lookups FROM pg_prepared_statements;",
          )
        )[0];
      const oneOff = (limit: number) =>
        run(`SELECT 1 AS one FROM generate_series(1, 3) LIMIT ${limit}`);

      try {
        // Every text is another statement: a literal LIMIT of every length,
        // with no values. The texts beyond the limit run unnamed.
        for (let limit = 1; limit <= 520; limit++) {
          expect(await oneOff(limit)).toHaveLength(Math.min(limit, 3));
        }

        expect(await prepared()).toEqual({ names: 500, lookups: 0 });

        // A statement that is new after them runs unnamed once. When it comes
        // again it is prepared, and the server has closed the oldest of the
        // others for it: still 500.
        for (const value of [1, 2, 3]) {
          expect(await run("SELECT $1::int AS value", [value])).toEqual([
            { value },
          ]);
        }

        expect(await prepared()).toEqual({ names: 500, lookups: 1 });
        expect(
          await run(
            "SELECT name FROM pg_prepared_statements WHERE statement LIKE '% LIMIT 1';",
          ),
        ).toEqual([]);

        // One-off texts go on passing, and the statement keeps its name.
        for (let limit = 521; limit <= 1100; limit++) {
          await oneOff(limit);
        }

        expect(await run("SELECT $1::int AS value", [4])).toEqual([
          { value: 4 },
        ]);
        expect(await prepared()).toEqual({ names: 500, lookups: 1 });
      } finally {
        await driver.close();
      }
    },
  );

  test.skipIf(transactionPooling)(
    "a statement prepared before its column changed type is prepared again",
    async () => {
      const before = schema({ items: { id: int, n: int } });
      const fixture = await testDatabase({
        url: url!,
        schema: before,
        driver: (options) => pg({ ...options, prepare: true }),
        max: 2,
        prefix: "symmetria_prepared",
      });
      const read = (database: typeof fixture.database) =>
        database.items((item) => ({ n: item.n }), {
          where: (item) => item.id.is(1),
        });

      try {
        await fixture.database.items.insert([
          { id: 1, n: 1 },
          { id: 2, n: 2 },
        ]);
        // Both connections prepare the statement.
        await Promise.all(
          Array.from({ length: 6 }, () => read(fixture.database)),
        );
        await fixture.driver.execute({
          sql: "ALTER TABLE items ALTER COLUMN n TYPE bigint",
          parameters: [],
        });

        // PostgreSQL refuses the old plan ("cached plan must not change result
        // type"); outside a transaction the call runs again under a new name.
        const migrated = createDatabase({
          schema: schema({ items: { id: int, n: bigint } }),
          driver: fixture.driver,
        });

        for (let call = 0; call < 6; call += 1) {
          expect(await read(migrated as never)).toEqual([{ n: 1n }] as never);
        }
      } finally {
        await fixture.close();
      }
    },
  );

  /** The pool, a transaction or a session: whatever runs a statement. */
  type Executor = {
    readonly execute: (query: {
      sql: string;
      parameters: unknown[];
    }) => Promise<
      Record<string, unknown>[] | { rows: Record<string, unknown>[] }
    >;
  };

  const rows = async (
    executor: Executor,
    sql: string,
    parameters: unknown[] = [],
  ): Promise<Record<string, unknown>[]> => {
    const result = await executor.execute({ sql, parameters });

    return Array.isArray(result) ? result : result.rows;
  };

  /** A pool of `max` connections on a table whose column `n` changes its type. */
  const retyped = async (max: number) => {
    const fixture = await testDatabase({
      url: url!,
      schema: schema({ items: { id: int, n: int } }),
      driver: (options) => pg({ ...options, prepare: true }),
      max,
      prefix: "symmetria_prepared",
    });
    const read = (executor: Executor = fixture.driver) =>
      rows(executor, "SELECT n FROM items WHERE id = $1", [1]);

    await fixture.database.items.insert({ id: 1, n: 1 });

    return {
      ...fixture,
      read,
      /** Every connection prepares the statement, then the column changes. */
      retype: async (type: "bigint" | "integer") => {
        for (let round = 0; round < 3; round += 1) {
          await Promise.all(Array.from({ length: max * 2 }, () => read()));
        }

        await rows(
          fixture.driver,
          `ALTER TABLE items ALTER COLUMN n TYPE ${type}`,
        );
      },
    };
  };

  // Through a pooler in transaction mode a call has no connection of its own
  // to have prepared the statement on.
  test.skipIf(transactionPooling)(
    "calls in flight on every connection when a column changes its type all run again",
    async () => {
      for (const max of [1, 4]) {
        const fixture = await retyped(max);
        const calls = (count: number) =>
          Promise.all(Array.from({ length: count }, () => fixture.read()));

        try {
          for (const [type, n] of [
            ["bigint", 1n],
            ["integer", 1],
          ] as const) {
            await fixture.retype(type);

            // One call per connection, each with the old plan: PostgreSQL
            // refuses them all at once, and every one of them runs again.
            expect(await calls(max)).toEqual(
              Array.from({ length: max }, () => [{ n }]),
            );
            expect(await calls(max * 3)).toEqual(
              Array.from({ length: max * 3 }, () => [{ n }]),
            );
          }
        } finally {
          await fixture.close();
        }
      }
    },
  );

  test.skipIf(transactionPooling)(
    "after a type change a session statement outside a transaction runs again, and a transaction fails once",
    async () => {
      const fixture = await retyped(2);
      const { driver, read } = fixture;

      try {
        await fixture.retype("bigint");

        expect(
          await driver.session(async (session) => [
            await read(session),
            await read(session),
          ]),
        ).toEqual([[{ n: 1n }], [{ n: 1n }]]);

        // The error has aborted the transaction, so nothing can run again
        // inside it: it fails with PostgreSQL's error, and the next one
        // prepares the statement afresh.
        await fixture.retype("integer");

        const refused = await driver
          .transaction((tx) => read(tx))
          .catch((error: unknown) => error);

        expect(refused).toBeInstanceOf(QueryError);
        expect(refused).toMatchObject({
          sqlState: "0A000",
          message: "cached plan must not change result type",
        });
        expect(await driver.transaction((tx) => read(tx))).toEqual([{ n: 1 }]);

        // The same inside a session: its transaction fails, the session goes on.
        await fixture.retype("bigint");

        expect(
          await driver.session(async (session) => [
            await session
              .transaction((tx) => read(tx))
              .catch((error: { sqlState?: unknown }) => error.sqlState),
            await read(session),
          ]),
        ).toEqual(["0A000", [{ n: 1n }]]);
      } finally {
        await fixture.close();
      }
    },
  );

  // Values node-postgres turns into text only while it binds a statement, and
  // the error it throws for each when it cannot.
  const refusal = new Error("this value has no text");
  const circular: Record<string, unknown> = {};

  circular.self = circular;

  const unbindable: [
    name: string,
    value: unknown,
    thrown: (error: unknown) => boolean,
  ][] = [
    [
      "an object that holds a BigInt",
      { owner: "ada", balance: 10n },
      (error) => error instanceof TypeError && /BigInt/.test(error.message),
    ],
    [
      "a circular object",
      circular,
      (error) =>
        error instanceof TypeError && /circular|cyclic/i.test(error.message),
    ],
    [
      "an object whose toJSON() throws",
      {
        toJSON: () => {
          throw refusal;
        },
      },
      (error) => error === refusal,
    ],
    [
      "an object whose toPostgres() throws",
      {
        toPostgres: () => {
          throw refusal;
        },
      },
      (error) => error === refusal,
    ],
  ];

  // Such a value fails its own statement and whatever transaction holds it,
  // with node-postgres's error, and nothing after it: unnamed statements
  // (`prepare: false`) always behaved so, named ones must too.
  for (const prepare of [true, false]) {
    test.skipIf(transactionPooling)(
      `a value node-postgres cannot turn into text fails only its own statement (prepare: ${prepare})`,
      async () => {
        const fixture = await testDatabase({
          url: url!,
          schema: schema({ logs: { id: int.auto, message: text } }),
          driver: (options) => pg({ ...options, prepare }),
          // One connection, so every later call uses the one that failed.
          max: 1,
          prefix: "symmetria_prepared",
        });
        const { driver } = fixture;
        const failure = (work: Promise<unknown>): Promise<unknown> =>
          work.then(
            () => undefined,
            (error: unknown) => error,
          );
        const logged = async (message: string) =>
          (
            await rows(driver, "SELECT id FROM logs WHERE message = $1", [
              message,
            ])
          ).length;
        let statements = 0;

        try {
          for (const [name, value, thrown] of unbindable) {
            // The failing run is the statement's first on the connection, or
            // comes after the connection has prepared it.
            for (const prepared of [false, true]) {
              for (const place of ["transaction", "savepoint", "session"]) {
                const mark = `${name}, ${prepared ? "prepared" : "new"}, ${place}`;
                const sql = `SELECT $1::jsonb ->> 'owner' AS owner, ${++statements} AS statement`;
                const owner = async (executor: Executor, document: unknown) =>
                  (await rows(executor, sql, [document]))[0]?.owner;
                const log = (executor: Executor) =>
                  rows(executor, "INSERT INTO logs (message) VALUES ($1)", [
                    mark,
                  ]);

                if (prepared) {
                  expect(await owner(driver, { owner: "ada" })).toBe("ada");
                }

                if (place === "transaction") {
                  const failed = await failure(
                    driver.transaction(async (tx) => {
                      await log(tx);
                      await owner(tx, value);
                    }),
                  );

                  expect([mark, thrown(failed)]).toEqual([mark, true]);
                  expect([mark, await logged(mark)]).toEqual([mark, 0]);
                } else if (place === "savepoint") {
                  // The transaction catches the failure of its savepoint and
                  // goes on with the same statement.
                  const [failed, after] = await driver.transaction(
                    async (tx) => {
                      await log(tx);

                      return [
                        await failure(
                          tx.transaction((savepoint) =>
                            owner(savepoint, value),
                          ),
                        ),
                        await owner(tx, { owner: "ada" }),
                      ];
                    },
                  );

                  expect([mark, thrown(failed), after]).toEqual([
                    mark,
                    true,
                    "ada",
                  ]);
                  expect([mark, await logged(mark)]).toEqual([mark, 1]);
                } else {
                  const [failed, after] = await driver.session(
                    async (session) => [
                      await failure(owner(session, value)),
                      await owner(session, { owner: "ada" }),
                    ],
                  );

                  expect([mark, thrown(failed), after]).toEqual([
                    mark,
                    true,
                    "ada",
                  ]);
                }

                // The pool's connection runs the same statement again.
                for (let call = 0; call < 3; call += 1) {
                  expect([mark, await owner(driver, { owner: "ada" })]).toEqual(
                    [mark, "ada"],
                  );
                }
              }
            }
          }
        } finally {
          await fixture.close();
        }
      },
    );
  }

  test.skipIf(transactionPooling)(
    "a document JSON cannot hold, interpolated in a transaction, fails before the statement is sent",
    async () => {
      const fixture = await testDatabase({
        url: url!,
        schema: schema({ logs: { id: int.auto, message: text } }),
        driver: (options) => pg({ ...options, prepare: true }),
        max: 1,
        prefix: "symmetria_prepared",
      });
      const owner = (database: typeof fixture.database, document: unknown) =>
        database.logs((log) => ({
          id: log.id,
          owner: sql<string>`${document}::jsonb ->> 'owner'`,
        }));
      const backend = async () =>
        (await rows(fixture.driver, "SELECT pg_backend_pid() AS pid"))[0]!.pid;

      try {
        await fixture.database.logs.insert({ message: "seed" });
        expect(await owner(fixture.database, { owner: "ada" })).toEqual([
          { id: 1, owner: "ada" },
        ]);

        const pid = await backend();
        // A row of a table with a bigint column is such a document.
        const failed = await fixture.database
          .$transaction(async (tx) => {
            await tx.logs.insert({ message: "rolled back" });
            await owner(tx as never, { owner: "ada", balance: 10n });
          })
          .catch((error: unknown) => error);

        expect(failed).toBeInstanceOf(TypeError);
        expect(
          await fixture.database.logs((log) => ({ message: log.message })),
        ).toEqual([{ message: "seed" }]);

        for (let call = 0; call < 3; call += 1) {
          expect(await owner(fixture.database, { owner: "ada" })).toEqual([
            { id: 1, owner: "ada" },
          ]);
        }

        // Nothing reached the connection, so the pool keeps it.
        expect(await backend()).toBe(pid);
      } finally {
        await fixture.close();
      }
    },
  );

  // node-postgres stops waiting for a statement after `query_timeout`; the
  // statement stays with the server, and what is sent after it waits behind it.
  for (const prepare of [true, false]) {
    test.skipIf(transactionPooling)(
      `with query_timeout, a nested transaction whose rollback could not be sent fails the transaction around it (prepare: ${prepare})`,
      async () => {
        const logs = schema({ logs: { id: int.auto, message: text } });
        const fixture = await testDatabase({
          url: url!,
          schema: logs,
          driver: pg,
          max: 2,
          prefix: "symmetria_prepared",
        });
        const impatient = pg({
          url: `${url!}${url!.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${fixture.namespace}`)}`,
          max: 1,
          prepare,
          query_timeout: 500,
        });
        const database = createDatabase({ schema: logs, driver: impatient });
        // What every other connection sees.
        const stored = async () =>
          (
            await fixture.database.logs((log) => ({ message: log.message }))
          ).map((row) => row.message);
        // Held by another session until the test lets go of it.
        const lock = Math.floor(Math.random() * 2 ** 31);

        try {
          const { nested, outer } = await fixture.driver.session(
            async (holder) => {
              await rows(holder, "SELECT pg_advisory_lock($1)", [lock]);

              let nested: unknown;
              const outer = await database
                .$transaction(async (tx) => {
                  await tx.logs.insert({ message: "outer" });
                  // Caught, as after any failed nested transaction.
                  nested = await tx
                    .$transaction(async (step) => {
                      await step.logs.insert({ message: "nested, first" });
                      // Waits for the lock, past its own time and that of
                      // the rollback to the savepoint, which waits behind
                      // it and is never sent.
                      await step.logs(
                        () => ({
                          waited: sql<string>`pg_advisory_xact_lock(${lock})::text`,
                        }),
                        { limit: 1 },
                      );
                      await step.logs.insert({ message: "nested, last" });
                    })
                    .catch((error: unknown) => error);

                  // The statement ends now, so what the transaction sends
                  // last reaches the server: a COMMIT would keep the
                  // nested transaction's first row.
                  await rows(holder, "SELECT pg_advisory_unlock($1)", [lock]);

                  return "committed";
                })
                .catch((error: unknown) => error);

              return { nested, outer };
            },
          );

          expect(nested).toMatchObject({
            message: "Query read timeout",
            cause: { message: "Query read timeout" },
          });
          expect(outer).toBe(nested);
          expect(await stored()).toEqual([]);

          // The pool goes on with a new connection.
          await database.logs.insert({ message: "next" });
          expect(await stored()).toEqual(["next"]);
        } finally {
          await impatient.close();
          await fixture.close();
        }
      },
    );
  }
});

// A pooler in transaction mode refuses start-up parameters it does not know.
describe.skipIf(!url || transactionPooling)(
  "bytea on Bun.SQL where the server prints it in the escape form",
  () => {
    test("the connection option reads it, and without it the error names the option", async () => {
      const files = schema({ files: { id: int.auto, body: bytea } });
      const escaped = (
        address: string,
        connection?: Record<string, string>,
      ) => {
        const styled = new URL(address);

        styled.searchParams.set(
          "options",
          `${styled.searchParams.get("options") ?? ""} -c bytea_output=escape`.trim(),
        );

        return bun({
          url: styled.toString(),
          max: 1,
          ...(connection ? { connection } : {}),
        });
      };
      const fixture = await testDatabase({
        url: url!,
        schema: files,
        prefix: "symmetria_bytea_escape",
        max: 1,
        driver: ({ url: address }) => escaped(address, { bytea_output: "hex" }),
      });
      const plain = escaped(
        `${url!}${url!.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${fixture.namespace}`)}`,
      );

      try {
        const body = Uint8Array.from([0, 1, 92, 39, 255]);

        await fixture.database.files.insert({ body });
        expect(
          await fixture.database.files((file) => ({ body: file.body })),
        ).toEqual([{ body }]);

        const database = createDatabase({ schema: files, driver: plain });

        const refused = await Promise.resolve(
          database.files((file) => ({ body: file.body })),
        ).catch((error: unknown) => error);

        expect(String((refused as Error).message)).toContain(
          'connection: { bytea_output: "hex" }',
        );
        // Bun's own error, with its code, as before the advice was added.
        expect((refused as { code?: unknown }).code).toBe(
          "ERR_POSTGRES_UNSUPPORTED_BYTEA_FORMAT",
        );
        // Inside nested JSON the value is PostgreSQL's text, read either way;
        // the connection still works.
        expect(
          await database.files((file) => ({ nested: { body: file.body } })),
        ).toEqual([{ nested: { body } }]);
      } finally {
        await plain.close();
        await fixture.close();
      }
    });
  },
);
