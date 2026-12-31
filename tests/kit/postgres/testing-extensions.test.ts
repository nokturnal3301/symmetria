import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  customType,
  schema,
  table,
  int,
  text,
} from "../../../packages/runtime/src";
import {
  bm25,
  embedder,
  fullText,
} from "../../../packages/runtime/src/entries/search";
import { vector } from "../../../packages/runtime/src/entries/vector";
import { testDatabase } from "../../../packages/kit/src/testing";
import { postgres, transactionPooling } from "../../support/postgres";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
const admin = databaseUrl ? postgres({ url: databaseUrl, max: 1 }) : undefined;
const rows = (result: unknown) =>
  (Array.isArray(result)
    ? result
    : (result as { rows: unknown[] }).rows) as Record<string, unknown>[];
const available =
  admin &&
  rows(
    await admin.execute({
      sql: "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'",
      parameters: [],
    }),
  ).length > 0;

// A database of its own, so the extension is surely missing before the test.
const name = `symmetria_ext_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let url: string;

beforeAll(async () => {
  if (!available) {
    return;
  }

  await admin!.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });
  const target = new URL(databaseUrl!);

  target.pathname = `/${name}`;
  url = target.toString();
});

afterAll(async () => {
  if (available) {
    await admin!.execute({
      sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
      parameters: [],
    });
  }

  await admin?.close();
});

const lengths = embedder(2, async (texts) =>
  texts.map((value) => [value.length, 1]),
);
const notes = table({ id: int.auto, body: text }).search((note) => ({
  about: { words: fullText(note.body), meaning: lengths(note.body) },
}));
const model = schema({ notes });

test.skipIf(!available)(
  "testDatabase() installs the extensions a schema needs and finds their types",
  async () => {
    // No CREATE EXTENSION beforehand and no searchPath option.
    for (let round = 0; round < 2; round += 1) {
      const isolated = await testDatabase({
        url,
        schema: model,
        prefix: "symmetria_ext",
      });

      try {
        await isolated.database.notes.insert([
          { body: "garage keys" },
          { body: "soup" },
        ]);
        expect(
          await isolated.database.notes.search(
            (note) => ({ body: note.body }),
            { about: "garage", limit: 1 },
          ),
        ).toEqual([{ body: "garage keys" }]);
      } finally {
        await isolated.close();
      }
    }

    // The extension stays in the database's default schema, shared by later tests.
    const probe = postgres({ url, max: 1 });

    try {
      expect(
        rows(
          await probe.execute({
            sql: "SELECT extnamespace::regnamespace::text AS home FROM pg_extension WHERE extname = 'vector'",
            parameters: [],
          }),
        ),
      ).toEqual([{ home: "public" }]);
    } finally {
      await probe.close();
    }
  },
);

test.skipIf(!available)(
  "testDatabase() installs vector for a plain vector column, and pg_search together with the vector it requires",
  async () => {
    const searchable =
      rows(
        await admin!.execute({
          sql: "SELECT 1 FROM pg_available_extensions WHERE name = 'pg_search'",
          parameters: [],
        }),
      ).length > 0;
    // template0 has no extension created, whatever the image put into template1.
    const bare = async (
      suffix: string,
      run: (url: string) => Promise<void>,
    ) => {
      const database = `${name}_${suffix}`;
      const target = new URL(databaseUrl!);

      target.pathname = `/${database}`;
      await admin!.execute({
        sql: `CREATE DATABASE "${database}" TEMPLATE template0`,
        parameters: [],
      });

      try {
        await run(target.toString());
      } finally {
        await admin!.execute({
          sql: `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`,
          parameters: [],
        });
      }
    };

    // The snapshot names `vector` for a search or with the `extensions`
    // option only; the column's type needs it as much.
    await bare("plain", async (url) => {
      const points = table({ id: int.auto, at: vector(2) });
      const isolated = await testDatabase({
        url,
        schema: schema({ points }),
        prefix: "symmetria_ext",
      });

      try {
        await isolated.database.points.insert([{ at: [1, 0] }, { at: [0, 1] }]);
        expect(
          await isolated.database.points((point) => ({ id: point.id }), {
            orderBy: (point) => point.at.cosineDistance([0, 1]).ascending,
            limit: 1,
          }),
        ).toEqual([{ id: 2 }]);
      } finally {
        await isolated.close();
      }
    });

    // A type of the schema's own that is named `vector` (here a domain) is
    // no reason to ask for the extension: creating it fails beside such a
    // type ("type vector already exists"), which failed the test database.
    await bare("own", async (url) => {
      const prepare = postgres({ url, max: 1 });

      try {
        await prepare.execute({
          sql: "CREATE DOMAIN public.vector AS integer[]",
          parameters: [],
        });
      } finally {
        await prepare.close();
      }

      const clock = customType<number[]>("vector", {
        encode: (value: number[]) => value,
        decode: (value: unknown) => value as number[],
      });
      const isolated = await testDatabase({
        url,
        schema: schema({ points: table({ id: int.auto, at: clock.nullable }) }),
        prefix: "symmetria_ext",
        searchPath: ["public"],
      });

      try {
        await isolated.database.points.insert({ at: [1, 2] });
        expect(
          await isolated.database.points((point) => ({ at: point.at })),
        ).toEqual([{ at: [1, 2] }]);
      } finally {
        await isolated.close();
      }
    });

    if (!searchable) {
      return;
    }

    // pg_search requires vector: by words alone the schema does not name it,
    // and with a meaning beside them it comes after pg_search in the list.
    for (const [suffix, about] of [
      ["words", (note: { body: never }) => ({ words: bm25(note.body) })],
      [
        "both",
        (note: { body: never }) => ({
          words: bm25(note.body),
          meaning: lengths(note.body),
        }),
      ],
    ] as const) {
      await bare(suffix, async (url) => {
        // A non-public default schema must not take pg_search's vector type.
        const address = new URL(url);
        address.searchParams.set("options", "-c search_path=pg_catalog");
        const indexed = table({ id: int.auto, body: text }).search(
          (note) => ({ about: about(note as never) }) as never,
        );
        const isolated = await testDatabase({
          url: address.toString(),
          schema: schema({ indexed }),
          prefix: "symmetria_ext",
        });

        await isolated.close();
      });
    }
  },
);

test.skipIf(!databaseUrl)(
  "testDatabase refuses bad options before it creates anything, and cleans up after any later failure",
  async () => {
    const prefix = `symmetria_leak_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const opened: { closed: boolean }[] = [];
    // Every pool testDatabase opens, and whether it was closed.
    const driver = (options: { url: string; max: number }) => {
      const pool = postgres(options);
      const entry = { closed: false };

      opened.push(entry);

      return {
        ...pool,
        close: async () => {
          entry.closed = true;
          await pool.close();
        },
      };
    };
    const leftovers = async () =>
      rows(
        await admin!.execute({
          sql: "SELECT nspname FROM pg_namespace WHERE nspname LIKE $1",
          parameters: [`${prefix}%`],
        }),
      );

    await expect(
      testDatabase({
        url: databaseUrl!,
        schema: schema({ t: table({ id: int.auto }) }),
        prefix,
        searchPath: ["Public"],
        driver,
      }),
    ).rejects.toThrow("search_path entries must be identifiers");
    expect(opened).toEqual([]);

    // Text that is no URL: node-postgres would look up the host "base". With
    // only the `postgres://` forgotten it parses as a URL (`localhost:` or
    // `app:` for a scheme), and node-postgres would connect to localhost
    // instead of the server that was written.
    for (const text of [
      "not a url",
      "localhost:55451/postgres",
      "db.example.invalid:6543/app",
      "app:secretpw@192.0.2.1:6543/app",
      "postgres:app",
    ]) {
      const refused: unknown = await testDatabase({
        url: text,
        schema: schema({ t: table({ id: int.auto }) }),
        prefix,
        driver,
      }).catch((error: unknown) => error);

      // The value is left out: it can hold a password.
      expect((refused as Error).message).toBe(
        "symmetria: invalid test database URL: expected postgres://user:password@host:5432/database",
      );
    }

    expect(opened).toEqual([]);

    // Either spelling of the scheme is one.
    const spelled = await testDatabase({
      url: databaseUrl!.replace(/^postgres(ql)?:/i, "PostgreSQL:"),
      schema: schema({ t: table({ id: int.auto }) }),
      prefix,
      driver,
    });
    await spelled.close();
    expect(opened.splice(0)).toEqual([{ closed: true }, { closed: true }]);

    // A statement that fails after the schema exists drops it and closes both pools.
    await expect(
      testDatabase({
        url: databaseUrl!,
        schema: schema({ t: table({ id: int.auto }) }),
        prefix,
        searchPath: ["missing_schema_for_types"],
        driver: (options) => {
          const pool = driver(options);

          return opened.length === 2
            ? {
                ...pool,
                execute: async () => {
                  throw new Error("refused by the test");
                },
              }
            : pool;
        },
      }),
    ).rejects.toThrow("refused by the test");
    expect(opened).toEqual([{ closed: true }, { closed: true }]);
    expect(await leftovers()).toEqual([]);
  },
);

// PgBouncer refuses a start-up option it does not track (statement_timeout).
test.skipIf(!databaseUrl || transactionPooling)(
  "testDatabase keeps the start-up options of its URL and adds the test schema's search_path last",
  async () => {
    const given = new URL(databaseUrl!);

    // Settings of the caller's own: one with an escaped space in its value,
    // and a search_path that must not replace the test schema's.
    given.searchParams.set(
      "options",
      "-c TimeZone=Asia/Tokyo -c statement_timeout=12345 -c symmetria.lab=two\\ words -c search_path=pg_catalog",
    );

    const isolated = await testDatabase({
      url: given.toString(),
      schema: schema({ things: table({ id: int.auto, label: text }) }),
      prefix: "symmetria_options",
      driver: postgres,
    });

    try {
      const show = async (name: string) =>
        Object.values(
          rows(
            await isolated.driver.execute({
              sql: `SHOW ${name}`,
              parameters: [],
            }),
          )[0]!,
        )[0];

      expect(await show("TimeZone")).toBe("Asia/Tokyo");
      expect(await show("statement_timeout")).toBe("12345ms");
      expect(await show("symmetria.lab")).toBe("two words");
      expect(await show("search_path")).toBe(isolated.namespace);
      // The tables are found through it, on every connection of the pool.
      await isolated.database.things.insert({ label: "kept" });
      expect(
        await Promise.all(
          Array.from({ length: 4 }, () =>
            isolated.database.things((thing) => ({ label: thing.label })),
          ),
        ),
      ).toEqual(Array.from({ length: 4 }, () => [{ label: "kept" }]));
    } finally {
      await isolated.close();
    }
  },
);

test.skipIf(!databaseUrl)(
  "a close() the fixture's own driver refuses changes nothing, and the fixture closes once the session has ended",
  async () => {
    for (const inside of ["session", "transaction"] as const) {
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ logs: table({ id: int.auto, message: text }) }),
        prefix: "symmetria_refused",
        driver: postgres,
        max: 2,
      });
      const there = async () =>
        rows(
          await admin!.execute({
            sql: "SELECT 1 FROM pg_namespace WHERE nspname = $1",
            parameters: [fixture.namespace],
          }),
        ).length === 1;
      const refusal = () =>
        fixture.close().then(
          () => "closed",
          (error: Error) => error.message,
        );

      try {
        // Inside its own session or transaction the driver refuses the
        // close, since each would wait for the other.
        expect(await fixture.driver[inside]!(refusal)).toStartWith(
          `symmetria: close() was called inside a ${inside}() of the same driver`,
        );
        // Nothing was dropped and the pool is open.
        expect(await there()).toBe(true);
        await fixture.database.logs.insert({ message: "still here" });
        expect(
          await fixture.database.logs((log) => ({ message: log.message })),
        ).toEqual([{ message: "still here" }]);

        // The refusal is not the answer of every later close().
        await fixture.close();
        await fixture.close();
        expect(await there()).toBe(false);
        await expect(
          fixture.driver.execute({ sql: "SELECT 1", parameters: [] }),
        ).rejects.toThrow(/closed/);
      } finally {
        await fixture.close().catch(() => {});
        await admin!.execute({
          sql: `DROP SCHEMA IF EXISTS "${fixture.namespace}" CASCADE`,
          parameters: [],
        });
      }
    }
  },
);
