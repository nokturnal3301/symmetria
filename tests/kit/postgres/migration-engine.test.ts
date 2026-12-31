import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import {
  schema,
  table,
  index,
  createDatabase,
  int,
  text,
  varchar,
  numeric,
  oneOf,
  bigint,
  smallint,
  real,
  doublePrecision,
  customType,
  date,
  timestamp,
  timestamptz,
  time,
  maybe,
  many,
  self,
  sql,
  sqlState,
} from "../../../packages/runtime/src";
import { fullText } from "../../../packages/runtime/src/entries/search";
import {
  postgres,
  transactionPooling,
  type Driver,
} from "../../support/postgres";
import {
  detectDrift,
  discardMigration,
  generateMigration,
  lintMigrationSQL,
  migrator,
  squashMigrations,
  verifyMigrations,
  MigrationExecutionError,
  type MigratorOptions,
} from "../../../packages/kit/src";
import { migrationDirectory } from "../../support/directories";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;

type Sandbox = {
  driver: Driver;
  /** A second pool on the same schema, for work concurrent with `driver`. */
  other: Driver;
  directory: string;
  namespace: string;
  address: string;
  rows: (sql: string, parameters?: unknown[]) => Promise<unknown[]>;
  runner: (overrides?: Partial<MigratorOptions>) => ReturnType<typeof migrator>;
};

const sandbox = async (
  callback: (context: Sandbox) => Promise<void>,
  database = url!,
) => {
  const namespace = `engine_${randomUUID().replaceAll("-", "")}`;
  const directory = await migrationDirectory();
  const address = new URL(database);
  address.searchParams.set("options", `-c search_path=${namespace}`);
  const driver = postgres({ url: address.toString(), max: 2 });
  const other = postgres({ url: address.toString(), max: 2 });

  const rows = async (sql: string, parameters: unknown[] = []) => {
    const result = await driver.execute({ sql, parameters });

    return Array.isArray(result) ? result : result.rows;
  };

  try {
    await rows(`CREATE SCHEMA "${namespace}"`);
    await callback({
      driver,
      other,
      directory,
      namespace,
      address: address.toString(),
      rows,
      runner: (overrides = {}) =>
        migrator({
          driver,
          directory,
          metadataSchema: namespace,
          verificationDatabaseUrl: url!,
          ...overrides,
        }),
    });
  } finally {
    await rows(`DROP SCHEMA "${namespace}" CASCADE`);
    await Promise.all([driver.close(), other.close()]);
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * A sandbox in a database of its own. A CREATE INDEX CONCURRENTLY waits for
 * every older transaction of its database, so the long statements of these
 * tests must not reach the database other suites build indexes in.
 */
const ownDatabase = async (callback: (context: Sandbox) => Promise<void>) => {
  const name = `engine_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres({ url: url!, max: 1 });
  const address = new URL(url!);
  address.pathname = `/${name}`;

  try {
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });
    await sandbox(callback, address.toString());
  } finally {
    await admin.execute({
      sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
      parameters: [],
    });
    await admin.close();
  }
};

const runCli = async (config: string, ...argumentsList: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve("packages/kit/src/cli/index.ts"),
      ...argumentsList,
      "--config",
      config,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, exitCode };
};

/**
 * A driver that offers only whole transactions, like a custom executor without
 * pinned sessions. `afterCommit` runs once a transaction has committed.
 */
const transactionOnly = (
  driver: Driver,
  afterCommit?: () => Promise<void>,
): Driver & { readonly transactions: () => number } => {
  let count = 0;

  return {
    execute: (query) => driver.execute(query),
    close: async () => {},
    transaction: async (callback, options) => {
      const result = await driver.transaction!(callback, options);
      count += 1;
      await afterCommit?.();

      return result;
    },
    transactions: () => count,
  };
};

/**
 * A driver whose sessions cannot pin a server, as through PgBouncer with
 * pool_mode=transaction: every statement and transaction of every client
 * connection runs on whichever server connection is free, here the single one
 * of a one-connection pool. Records the SQL it runs.
 */
const transactionPooler = (address: string) => {
  const server = postgres({ url: address, max: 1 });
  const statements: string[] = [];

  const execute: Driver["execute"] = (query) => {
    statements.push(query.sql);

    return server.execute(query);
  };

  const transaction: NonNullable<Driver["transaction"]> = (callback, options) =>
    server.transaction(
      (tx) =>
        callback({
          execute: (query) => {
            statements.push(query.sql);

            return tx.execute(query);
          },
          transaction: tx.transaction,
        }),
      options,
    );

  const driver: Driver = {
    execute,
    transaction,
    session: (callback) => callback({ execute, transaction }),
    close: () => server.close(),
  };

  return { driver, statements };
};

/** Writes the SQL of an --empty migration. */
const writeMigration = async (
  directory: string,
  id: string,
  up: string,
  down: string,
) => {
  await writeFile(join(directory, id, "up.sql"), up);
  await writeFile(join(directory, id, "down.sql"), down);
};

/** The up.sql of a generated migration, executed without recording history. */
const applyWithoutHistory = async (
  driver: Driver,
  directory: string,
  id: string,
) => {
  await driver.execute({
    sql: await readFile(join(directory, id, "up.sql"), "utf8"),
    parameters: [],
  });
};

describe.skipIf(!url)("migration engine on PostgreSQL", () => {
  test("a narrowing type change needs --allow-destructive and fails instead of cutting values", () =>
    sandbox(async ({ directory, rows, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ users: { id: int.auto, name: text } }).$snapshot(),
      });
      await runner().migrate();
      await rows("INSERT INTO users (name) VALUES ('Alexandria')");
      const shorter = schema({ users: { id: int.auto, name: varchar(5) } });

      await expect(
        generateMigration({
          directory,
          name: "shorten",
          snapshot: shorter.$snapshot(),
        }),
      ).rejects.toThrow(/users\.name: Column "name" narrows from text/);

      const shorten = (await generateMigration({
        directory,
        name: "shorten",
        snapshot: shorter.$snapshot(),
        allowDestructive: true,
      }))!;
      expect(shorten.up).toBe(
        '-- symmetria: destructive: Column "name" narrows from text to varchar(5): values longer than 5 characters make the migration fail, and trailing spaces past the limit are cut.\nALTER TABLE "users" ALTER COLUMN "name" TYPE varchar(5);\n',
      );

      const failure = await runner()
        .migrate()
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(MigrationExecutionError);
      expect((failure as MigrationExecutionError).sqlState).toBe("22001");
      expect(await rows("SELECT name FROM users")).toEqual([
        { name: "Alexandria" },
      ]);

      await rows("UPDATE users SET name = 'Alex'");
      expect(await runner().migrate()).toEqual([shorten.id]);
      expect(await runner().rollback()).toEqual([shorten.id]);
      expect(await rows("SELECT name FROM users")).toEqual([{ name: "Alex" }]);
    }));

  test("a text that becomes an array of limited strings or a rounded number needs --allow-destructive, and the array fails instead of cutting values", () =>
    sandbox(async ({ directory, rows, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          items: { id: int.auto, tags: text, price: text },
        }).$snapshot(),
      });
      await runner().migrate();
      await rows(
        "INSERT INTO items (tags, price) VALUES ('{Alexandria,ok}', '19.999')",
      );
      const typed = schema({
        items: {
          id: int.auto,
          tags: varchar(5).array,
          price: numeric(10, 2),
        },
      });

      await expect(
        generateMigration({
          directory,
          name: "typed",
          snapshot: typed.$snapshot(),
        }),
      ).rejects.toThrow(
        /items\.tags: Column "tags" narrows from text to varchar\(5\)\[\][^]*items\.price: Column "price" narrows from text to numeric\(10,2\)/,
      );

      const migration = (await generateMigration({
        directory,
        name: "typed",
        snapshot: typed.$snapshot(),
        allowDestructive: true,
      }))!;
      expect(migration.up).toContain(
        'ALTER TABLE "items" ALTER COLUMN "tags" TYPE varchar(5)[] USING "tags"::text[];',
      );
      // The saved file is rated as generate rated the change.
      expect(
        lintMigrationSQL(migration.up).filter(
          (finding) => finding.level === "destructive",
        ),
      ).toHaveLength(2);

      const failure = await runner()
        .migrate()
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(MigrationExecutionError);
      expect((failure as MigrationExecutionError).sqlState).toBe("22001");
      expect(await rows("SELECT tags, price FROM items")).toEqual([
        { tags: "{Alexandria,ok}", price: "19.999" },
      ]);

      await rows("UPDATE items SET tags = '{Alex,ok}'");
      expect(await runner().migrate()).toEqual([migration.id]);
      expect(await rows("SELECT tags, price FROM items")).toEqual([
        { tags: ["Alex", "ok"], price: "20.00" },
      ]);
    }));

  test("shorter bit strings, intervals and times cannot silently discard data", () =>
    sandbox(async ({ directory, rows, runner }) => {
      const type = (name: string) =>
        customType<string>(name, { encode: String, decode: String });
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          samples: {
            id: int.auto,
            mask: text,
            flags: text,
            low: int,
            span: text,
            rounded: time,
            local: type("timetz"),
          },
        }).$snapshot(),
      });
      await runner().migrate();
      await rows(`INSERT INTO samples (mask, flags, low, span, rounded, local)
        VALUES ('10111', '{1111,01}', 9, '04:05:36', '04:05:36.789', '12:34:56+03')`);
      const change = {
        directory,
        name: "convert",
        snapshot: schema({
          samples: {
            id: int.auto,
            mask: type("bit(3)"),
            flags: type("varbit(3)").array,
            low: type("bit(3)"),
            span: type("interval hour to minute"),
            rounded: type("interval(0)"),
            local: time,
          },
        }).$snapshot(),
      };
      await expect(generateMigration(change)).rejects.toThrow(
        /samples\.mask:[^]*samples\.flags:[^]*samples\.low:[^]*samples\.span:[^]*samples\.rounded:[^]*samples\.local:/,
      );
      const migration = (await generateMigration({
        ...change,
        allowDestructive: true,
      }))!;
      expect(
        lintMigrationSQL(migration.up).filter(
          (entry) => entry.level === "destructive",
        ),
      ).toHaveLength(6);
      // With permission, assignment still rejects a bit string that would
      // be truncated, both in the column and inside the array.
      await expect(runner().migrate()).rejects.toThrow("bit string length");
      expect(await rows("SELECT mask FROM samples")).toEqual([
        { mask: "10111" },
      ]);
      await rows("UPDATE samples SET mask = '101'");
      await expect(runner().migrate()).rejects.toThrow("bit string too long");
      await rows("UPDATE samples SET flags = '{111,01}'");
      expect(await runner().migrate()).toEqual([migration.id]);
      expect(
        await rows(
          "SELECT mask::text, flags::text, low::text, span::text, rounded::text, local::text FROM samples",
        ),
      ).toEqual([
        {
          mask: "101",
          flags: "{111,01}",
          low: "001",
          span: "04:05:00",
          rounded: "04:05:37",
          local: "12:34:56",
        },
      ]);
    }));

  test("enum labels and float text are independent of the migrating session, including arrays", () =>
    sandbox(async ({ directory, rows, runner, address }) => {
      const label = "2026-01-10 12:34:56";
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          readings: {
            id: int.auto,
            at: oneOf(label, "2026-02-01"),
            value: doublePrecision,
            list: doublePrecision.array,
          },
        }).$snapshot(),
      });
      await runner().migrate();
      const number = "0.12345678901234568";
      await rows(
        `INSERT INTO readings (at, value, list) VALUES ($1, $2, ARRAY[$2::double precision])`,
        [label, number],
      );
      await generateMigration({
        directory,
        name: "convert",
        snapshot: schema({
          readings: {
            id: int.auto,
            at: timestamptz,
            value: text,
            list: text.array,
          },
        }).$snapshot(),
      });
      const url = new URL(address);
      url.searchParams.set(
        "options",
        `${url.searchParams.get("options")} -c TimeZone=America/New_York -c extra_float_digits=-3`,
      );
      const session = postgres({ url: url.toString(), max: 1 });
      try {
        await runner({ driver: session }).migrate();
      } finally {
        await session.close();
      }
      expect(
        await rows(
          `SELECT (at AT TIME ZONE 'UTC')::text AS at, value, list FROM readings`,
        ),
      ).toEqual([{ at: label, value: number, list: [number] }]);
    }));

  test("a float becomes a numeric with every digit it holds, and a text with a time or an offset needs --allow-destructive to become a date or a timestamp", () =>
    sandbox(async ({ directory, rows, runner, address }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          readings: {
            id: int.auto,
            single: real,
            exact: doublePrecision,
            list: doublePrecision.array,
          },
          notes: { id: int.auto, day: text, seen: text },
        }).$snapshot(),
      });
      await runner().migrate();
      await rows(
        "INSERT INTO readings (single, exact, list) VALUES (123456.79, 0.12345678901234568, '{9007199254740992,0.1}')",
      );
      await rows(
        "INSERT INTO notes (day, seen) VALUES ('2024-03-10 12:34:56', '2024-03-10 12:00+05')",
      );

      // PostgreSQL's own cast kept 6 digits of a real and 15 of a double
      // precision: 123457, 0.123456789012346 and 9007199254740990.
      const widened = (await generateMigration({
        directory,
        name: "numbers",
        snapshot: schema({
          readings: {
            id: int.auto,
            single: numeric,
            exact: numeric,
            list: numeric.array,
          },
          notes: { id: int.auto, day: text, seen: text },
        }).$snapshot(),
      }))!;

      expect(
        lintMigrationSQL(widened.up).filter(
          (finding) => finding.level === "destructive",
        ),
      ).toEqual([]);
      // A role or a database may print floats with fewer digits
      // (extra_float_digits below 1): the conversion reads every digit all
      // the same, and the session keeps its setting.
      const lowered = new URL(address);
      lowered.searchParams.set(
        "options",
        `${lowered.searchParams.get("options")} -c extra_float_digits=-3`,
      );
      const session = postgres({ url: lowered.toString(), max: 1 });

      try {
        const printed = async () => {
          const result = await session.execute({
            sql: "SELECT 0.12345678901234568::double precision::text AS printed",
            parameters: [],
          });

          return (Array.isArray(result) ? result : result.rows)[0]!.printed;
        };
        const before = await printed();

        expect(await runner({ driver: session }).migrate()).toEqual([
          widened.id,
        ]);
        expect(await printed()).toBe(before);
      } finally {
        await session.close();
      }

      expect(
        await rows(
          "SELECT single::text, exact::text, list::text FROM readings",
        ),
      ).toEqual([
        {
          single: "123456.79",
          exact: "0.12345678901234568",
          list: "{9007199254740992,0.1}",
        },
      ]);

      const moments = schema({
        readings: {
          id: int.auto,
          single: numeric,
          exact: numeric,
          list: numeric.array,
        },
        notes: { id: int.auto, day: date, seen: timestamp },
      }).$snapshot();

      await expect(
        generateMigration({ directory, name: "moments", snapshot: moments }),
      ).rejects.toThrow(
        /notes\.day: Column "day" narrows from text to date: a time of day written in the values is dropped[^]*notes\.seen: Column "seen" narrows from text to timestamp: a time zone offset written in the values is dropped/,
      );
    }));

  test("a full-text search added to a table with rows stores its document, and follows its columns", () =>
    sandbox(async ({ directory, driver, namespace, rows, runner }) => {
      const columns = (length: number) => ({
        id: int.auto,
        title: varchar(length),
        body: text,
      });
      const plain = schema({ notes: table(columns(40)) });
      const notes = (length: number) =>
        schema({
          notes: table(columns(length)).search((note) => ({
            about: { words: fullText({ A: note.title, B: note.body }) },
          })),
        });
      const clean = (model: { $snapshot: typeof plain.$snapshot }) =>
        detectDrift({
          execute: driver.execute,
          snapshot: model.$snapshot(),
          schemaName: namespace,
          ignoreTables: ["_symmetria_migrations"],
        });

      await generateMigration({
        directory,
        name: "initial",
        snapshot: plain.$snapshot(),
      });
      await runner().migrate();
      await rows(
        "INSERT INTO notes (title, body) VALUES ('Garage keys', 'On the hook by the door'), ('Passport', 'Top drawer of the desk')",
      );

      const searched = (await generateMigration({
        directory,
        name: "search",
        snapshot: notes(40).$snapshot(),
      }))!;

      expect(searched.up).toContain("GENERATED ALWAYS AS");
      await runner().migrate();
      expect(await clean(notes(40))).toEqual([]);

      // Rows written before the search are found: PostgreSQL computed their documents.
      const database = createDatabase({ schema: notes(40), driver });

      expect(
        await database.notes.search((note) => ({ title: note.title }), {
          about: "garage",
        }),
      ).toEqual([{ title: "Garage keys" }]);
      await database.notes.insert({
        title: "Bike",
        body: "Keys are in the shed",
      });
      await database.notes.update(
        { body: "Sold it" },
        { where: { title: "Bike" } },
      );
      expect(
        await database.notes.search((note) => ({ title: note.title }), {
          about: "shed",
        }),
      ).toEqual([]);

      // PostgreSQL refuses to retype a column the document is computed from.
      const wider = (await generateMigration({
        directory,
        name: "wider",
        snapshot: notes(80).$snapshot(),
      }))!;

      await runner().migrate();
      expect(await clean(notes(80))).toEqual([]);
      expect(
        await database.notes.search((note) => ({ title: note.title }), {
          about: "passport",
        }),
      ).toEqual([{ title: "Passport" }]);
      expect(await runner().rollback()).toEqual([wider.id]);
      expect(await clean(notes(40))).toEqual([]);
      expect(await runner().rollback()).toEqual([searched.id]);
      expect(await clean(plain)).toEqual([]);
    }));

  test("widening a column rewrites neither the table nor its indexes", () =>
    sandbox(async ({ directory, driver, namespace, rows, runner }) => {
      const orders = (total: 14 | 16, wideCode: boolean) =>
        schema({
          orders: table({
            id: int.auto,
            total: numeric(total, 2),
            code: wideCode ? text : varchar(10),
          })
            .indexes((order) => ({
              total: index(order.total),
              code: index(order.code),
            }))
            .checks((order) => ({ positive: order.total.atLeast("0") })),
        });

      await generateMigration({
        directory,
        name: "initial",
        snapshot: orders(14, false).$snapshot(),
      });
      await runner().migrate();
      await rows(
        "INSERT INTO orders (total, code) SELECT n, 'c' || n FROM generate_series(1, 500) AS n",
      );

      // A file on disk per table and index: a rewrite or a rebuild gives a new one.
      const files = () =>
        rows(
          "SELECT c.relname, c.relfilenode FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE 'orders%' AND c.relkind IN ('r', 'i') ORDER BY 1",
          [namespace],
        );
      const before = await files();
      const widen = (await generateMigration({
        directory,
        name: "widen",
        snapshot: orders(16, true).$snapshot(),
      }))!;

      expect(widen.up).not.toContain("DROP INDEX");
      expect(await runner().migrate()).toEqual([widen.id]);
      expect(await files()).toEqual(before);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: orders(16, true).$snapshot(),
          schemaName: namespace,
          ignoreTables: ["_symmetria_migrations"],
        }),
      ).toEqual([]);
      await rows(
        "INSERT INTO orders (total, code) VALUES (12345678901234.56, 'a code of any length')",
      );
      await rows("DELETE FROM orders WHERE id > 500");
      // The way back narrows again, with the indexes rebuilt around it.
      expect(await runner().rollback()).toEqual([widen.id]);
      expect(
        await detectDrift({
          execute: driver.execute,
          snapshot: orders(14, false).$snapshot(),
          schemaName: namespace,
          ignoreTables: ["_symmetria_migrations"],
        }),
      ).toEqual([]);
    }));

  test("columns widened in one statement keep their rows, defaults, identity, indexes and keys", () =>
    sandbox(async ({ directory, driver, namespace, rows, runner }) => {
      const project = (wide: boolean) => {
        const users = table({
          id: int.auto,
          email: text.unique,
          assigned: many,
        });
        const labels = table({
          id: int.auto,
          code: (wide ? text : varchar(7)).default("#888888").unique,
          tasks: many,
        });
        const tasks = table({
          id: wide ? bigint.auto : int.auto,
          title: text,
          priority: wide ? bigint.default(0n) : int.default(0),
          rank: wide ? int : smallint,
          ratio: (wide ? doublePrecision : real).default(0.5),
          estimate: (wide ? numeric(10, 2) : numeric(6, 2)).nullable,
          assignee: maybe(users.assigned).setNull,
          parent: maybe(self.subtasks),
          subtasks: many,
          labels: many(labels.tasks),
        })
          .indexes((task) => ({
            board: index(task.rank, task.priority.descending),
            urgent: index(sql<number>`(${task.priority} + 1)`).where(
              task.priority.above(wide ? 1n : (1 as never)),
            ),
          }))
          .checks((task) => ({
            rank: task.rank.above(0),
            priority: task.priority.atLeast(wide ? 0n : (0 as never)),
          }));

        return schema({ users, labels, tasks }).$snapshot();
      };
      const drift = (wide: boolean) =>
        detectDrift({
          execute: driver.execute,
          snapshot: project(wide),
          schemaName: namespace,
          ignoreTables: ["_symmetria_migrations"],
        });
      // Every row as text, and every index, key and check with whether it is valid.
      const state = async () => ({
        tasks: await rows(
          "SELECT id::text, title, priority::text, rank::text, ratio::real::text AS ratio, estimate::text, assignee_id::text, parent_id::text FROM tasks ORDER BY id",
        ),
        labels: await rows("SELECT id::text, code FROM labels ORDER BY id"),
        links: await rows(
          "SELECT tasks_id::text, labels_id::text FROM tasks_labels ORDER BY tasks_id, labels_id",
        ),
        indexes: await rows(
          "SELECT c.relname AS name, i.indisvalid AS valid, i.indisunique AS is_unique, i.indisprimary AS is_primary FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname NOT LIKE '%symmetria%' ORDER BY 1",
          [namespace],
        ),
        constraints: await rows(
          "SELECT r.relname AS relation, c.conname AS name, c.contype::text AS kind, c.convalidated AS valid FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = $1 AND r.relname NOT LIKE '%symmetria%' ORDER BY 1, 2",
          [namespace],
        ),
      });
      const types = () =>
        rows(
          "SELECT c.relname || '.' || a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND (c.relname, a.attname) IN (('tasks', 'id'), ('tasks', 'priority'), ('tasks', 'rank'), ('tasks', 'ratio'), ('tasks', 'estimate'), ('tasks', 'parent_id'), ('tasks_labels', 'tasks_id'), ('labels', 'code')) ORDER BY 1",
          [namespace],
        );
      const refused = async (statement: string, ...states: string[]) => {
        let code: string | undefined;

        try {
          await rows(statement);
        } catch (error) {
          code = sqlState(error);
        }

        expect([
          statement,
          states.includes(code ?? "") ? "refused" : code,
        ]).toEqual([statement, "refused"]);
      };

      await generateMigration({
        directory,
        name: "initial",
        snapshot: project(false),
      });
      await runner().migrate();
      await rows(
        "INSERT INTO users (email) VALUES ('a@example.com'), ('b@example.com')",
      );
      await rows("INSERT INTO labels (code) VALUES ('#111111'), ('#222222')");
      await rows(
        "INSERT INTO tasks (title, priority, rank, ratio, estimate, assignee_id, parent_id) VALUES ('first', 5, 1, 0.25, 12.5, 1, NULL), ('second', 2147483646, 32767, 0.1, 9999.99, 2, 1), ('third', DEFAULT, 3, DEFAULT, NULL, NULL, 2)",
      );
      await rows(
        "INSERT INTO tasks_labels (tasks_id, labels_id) VALUES (1, 1), (2, 1), (2, 2)",
      );

      const before = await state();
      const widen = (await generateMigration({
        directory,
        name: "widen",
        snapshot: project(true),
      }))!;

      // One statement per table for the columns that only get wider. The
      // keys, the foreign keys, the plain index and the defaults are not
      // named anywhere in the migration: PostgreSQL carries them through.
      for (const statement of [
        'ALTER TABLE "labels" ALTER COLUMN "code" TYPE text;',
        'ALTER TABLE "tasks" ALTER COLUMN "id" TYPE bigint, ALTER COLUMN "priority" TYPE bigint, ALTER COLUMN "rank" TYPE integer, ALTER COLUMN "estimate" TYPE numeric(10,2), ALTER COLUMN "parent_id" TYPE bigint;',
        'ALTER TABLE "tasks_labels" ALTER COLUMN "tasks_id" TYPE bigint;',
      ]) {
        expect(widen.up).toContain(statement);
      }

      expect(widen.up).not.toMatch(
        /_pkey|_fkey|_key|tasks_board_idx|"(?:priority|code)" (?:DROP|SET) DEFAULT/,
      );
      expect(await runner().migrate()).toEqual([widen.id]);

      // Nothing was lost on the way: the same rows, and every index, key
      // and check still there and valid, as the schema declares them.
      expect(await state()).toEqual(before);
      expect(await drift(true)).toEqual([]);
      expect(await types()).toEqual([
        { name: "labels.code", type: "text" },
        { name: "tasks.estimate", type: "numeric(10,2)" },
        { name: "tasks.id", type: "bigint" },
        { name: "tasks.parent_id", type: "bigint" },
        { name: "tasks.priority", type: "bigint" },
        { name: "tasks.rank", type: "integer" },
        { name: "tasks.ratio", type: "double precision" },
        { name: "tasks_labels.tasks_id", type: "bigint" },
      ]);
      // The identity goes on where it was, now counting in bigint, and the
      // defaults are the ones the columns had.
      expect(
        await rows(
          "INSERT INTO tasks (title, rank) VALUES ('fourth', 4) RETURNING id::text, priority::text, ratio::text",
        ),
      ).toEqual([{ id: "4", priority: "0", ratio: "0.5" }]);
      expect(
        await rows(
          "SELECT format_type(s.seqtypid, NULL) AS type, s.seqmax::text AS max FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = 'tasks_id_seq'",
          [namespace],
        ),
      ).toEqual([{ type: "bigint", max: "9223372036854775807" }]);
      expect(
        await rows("INSERT INTO labels DEFAULT VALUES RETURNING code"),
      ).toEqual([{ code: "#888888" }]);
      // The room is there.
      await rows(
        "UPDATE tasks SET priority = 9000000000, rank = 40000, estimate = 12345678.25 WHERE id = 4",
      );
      await rows(
        "INSERT INTO labels (code) VALUES ('a code longer than seven characters')",
      );
      // And the keys still refuse what they refused.
      await refused("INSERT INTO labels (code) VALUES ('#111111')", "23505");
      await refused(
        "INSERT INTO tasks (id, title, rank) OVERRIDING SYSTEM VALUE VALUES (1, 'again', 1)",
        "23505",
      );
      await refused(
        "INSERT INTO tasks_labels (tasks_id, labels_id) VALUES (999, 1)",
        "23503",
      );
      await refused(
        "INSERT INTO tasks (title, rank, parent_id) VALUES ('orphan', 1, 999)",
        "23503",
      );
      await refused(
        "INSERT INTO tasks (title, rank) VALUES ('unranked', 0)",
        "23514",
      );
      // A row that is still referenced: 23503, or 23001 from PostgreSQL 18 for
      // a key that restricts the delete.
      await refused("DELETE FROM tasks WHERE id = 1", "23503", "23001");
      await rows(
        "INSERT INTO tasks_labels (tasks_id, labels_id) VALUES (4, 2)",
      );
      await rows("DELETE FROM tasks WHERE id = 4");
      expect(
        await rows("SELECT 1 AS found FROM tasks_labels WHERE tasks_id = 4"),
      ).toEqual([]);

      // The way back narrows, guarded as before: it refuses the long code
      // until that row is gone, and then restores the first schema whole.
      const failure = await runner()
        .rollback()
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(MigrationExecutionError);
      expect((failure as MigrationExecutionError).sqlState).toBe("22001");
      expect(await drift(true)).toEqual([]);
      await rows("DELETE FROM labels WHERE id > 2");
      expect(await runner().rollback()).toEqual([widen.id]);
      expect(await state()).toEqual(before);
      expect(await drift(false)).toEqual([]);
      // The identity counts on from where it was: the two refused inserts
      // above took 5 and 6.
      expect(
        await rows(
          "INSERT INTO tasks (title, rank) VALUES ('fifth', 5) RETURNING id::text, priority::text",
        ),
      ).toEqual([{ id: "7", priority: "0" }]);

      // Undoing the first migration drops every table: the keys between
      // them go first, the key of "tasks" to itself goes with its table.
      const [initial] = await runner().status();

      expect(await runner().rollback()).toEqual([initial!.id]);
      expect(
        await rows(
          "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename NOT LIKE '%symmetria%'",
          [namespace],
        ),
      ).toEqual([]);
    }));

  test(
    "a label added by one batch migration can be used by the next in the same run",
    () =>
      sandbox(async ({ directory, namespace, rows, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published").default("draft"),
            },
          }).$snapshot(),
        });
        const added = (await generateMigration({
          directory,
          name: "add_review",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published", "review").default("draft"),
            },
          }).$snapshot(),
        }))!;
        const used = (await generateMigration({
          directory,
          name: "default_review",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published", "review").default("review"),
            },
          }).$snapshot(),
        }))!;
        expect(added.up).toContain("ADD VALUE E'review'");
        // A default change replaces the default in one statement.
        expect(used.up).toBe(
          `ALTER TABLE "posts" ALTER COLUMN "state" SET DEFAULT E'review';\n`,
        );

        // The group ends after the migration that adds the label.
        expect(
          (await runner().plan()).map((step) => [step.id, step.group]),
        ).toEqual([
          ["000001_initial", 1],
          [added.id, 1],
          [used.id, 2],
        ]);
        expect(await runner().migrate()).toHaveLength(3);
        await rows("INSERT INTO posts DEFAULT VALUES");
        expect(await rows("SELECT state::text AS state FROM posts")).toEqual([
          { state: "review" },
        ]);

        // A fresh installation and every upgrade/rollback boundary replay too.
        expect(
          await verifyMigrations({
            directory,
            url: url!,
            schemaName: namespace,
            metadataSchema: namespace,
          }),
        ).toMatchObject({ verified: true });
      }),
    30000,
  );

  test(
    "a transaction-only driver commits after a migration that adds enum labels, like a session driver",
    () =>
      sandbox(async ({ driver, directory, rows, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published").default("draft"),
            },
          }).$snapshot(),
        });
        const added = (await generateMigration({
          directory,
          name: "add_review",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published", "review").default("draft"),
            },
          }).$snapshot(),
        }))!;
        const used = (await generateMigration({
          directory,
          name: "default_review",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published", "review").default("review"),
            },
          }).$snapshot(),
        }))!;
        const separate = (await generateMigration({
          directory,
          name: "separate",
          snapshot: schema({
            posts: {
              id: int.auto,
              state: oneOf("draft", "published", "review").default("review"),
              note: text.nullable,
            },
          }).$snapshot(),
          transaction: "each",
        }))!;
        const transactional = transactionOnly(driver);

        expect(
          (await runner({ driver: transactional }).plan()).map((step) => [
            step.id,
            step.group,
          ]),
        ).toEqual([
          ["000001_initial", 1],
          [added.id, 1],
          [used.id, 2],
          [separate.id, 3],
        ]);
        expect(await runner({ driver: transactional }).migrate()).toEqual([
          "000001_initial",
          added.id,
          used.id,
          separate.id,
        ]);
        // plan(), then one transaction per group, then the final journal read.
        expect(transactional.transactions()).toBe(5);
        await rows("INSERT INTO posts DEFAULT VALUES");
        expect(await rows("SELECT state::text AS state FROM posts")).toEqual([
          { state: "review" },
        ]);

        // Rollback takes the same groups, newest first.
        expect(
          await runner({ driver: transactional }).rollback({ steps: 2 }),
        ).toEqual([separate.id, used.id]);
        expect(await runner().migrate()).toEqual([used.id, separate.id]);
      }),
    30000,
  );

  test(
    "transaction-only runners continue from the journal and refuse what needs a session",
    () =>
      sandbox(async ({ driver, other, directory, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });

        for (const name of ["add_label", "use_label"]) {
          await generateMigration({ directory, name, empty: true });
        }

        await writeMigration(
          directory,
          "000002_add_label",
          "CREATE TYPE mood AS ENUM ('calm'); ALTER TYPE mood ADD VALUE 'busy';",
          "DROP TYPE mood;",
        );
        await writeMigration(
          directory,
          "000003_use_label",
          "ALTER TABLE records ADD COLUMN mood mood NOT NULL DEFAULT 'busy';",
          "ALTER TABLE records DROP COLUMN mood; ALTER TYPE mood ADD VALUE IF NOT EXISTS 'idle';",
        );

        // A second runner starts between the two groups of the first one: it
        // applies the rest, and the first one finds nothing left to do.
        let second: string[] = [];
        let started = false;
        const first = transactionOnly(driver, async () => {
          if (!started) {
            started = true;
            second = await runner({ driver: transactionOnly(other) }).migrate();
          }
        });

        expect(await runner({ driver: first }).migrate()).toEqual([
          "000001_initial",
          "000002_add_label",
        ]);
        expect(second).toEqual(["000003_use_label"]);
        expect((await runner().status()).map((entry) => entry.status)).toEqual([
          "applied",
          "applied",
          "applied",
        ]);

        // A rollback stops when another runner changed the journal between its
        // groups, instead of reverting migrations it did not choose.
        let migrated = false;
        const rolling = transactionOnly(driver, async () => {
          if (!migrated) {
            migrated = true;
            await runner({ driver: transactionOnly(other) }).migrate();
          }
        });
        await runner().rollback();
        await runner().migrate();
        migrated = false;
        const reverted = runner({ driver: rolling }).rollback({ steps: 2 });
        await expect(reverted).rejects.toThrow(
          'the migration journal changed during rollback: "000003_use_label" is now the latest applied migration, not "000002_add_label"',
        );

        // Nontransactional migrations need a session; nothing runs without one.
        await generateMigration({
          directory,
          name: "concurrent",
          empty: true,
          transaction: "none",
        });
        await expect(
          runner({ driver: transactionOnly(driver) }).migrate(),
        ).rejects.toThrow(
          'migration "000004_concurrent" uses transaction: "none", which needs a driver with sessions',
        );
        expect((await runner().status()).at(-1)).toEqual({
          id: "000004_concurrent",
          status: "pending",
        });
      }),
    30000,
  );

  // Runs with SYMMETRIA_TEST_TRANSACTION_POOLING=1 through a real PgBouncer.
  test.if(transactionPooling)(
    "through a transaction pooler the runner locks each transaction and refuses nontransactional migrations",
    () =>
      sandbox(async ({ directory, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });
        expect(await runner().migrate()).toEqual(["000001_initial"]);
        await generateMigration({
          directory,
          name: "concurrent",
          empty: true,
          transaction: "none",
        });
        await expect(runner().migrate()).rejects.toThrow(
          "this connection pools transactions",
        );
        expect((await runner().status()).at(-1)?.status).toBe("pending");
      }),
  );

  // Compares the simulated pooler with a direct connection.
  test.skipIf(transactionPooling)(
    "a connection that pools transactions migrates under transaction locks and refuses what needs a session",
    () =>
      sandbox(async ({ directory, address, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });
        const pooler = transactionPooler(address);

        try {
          expect(await runner({ driver: pooler.driver }).migrate()).toEqual([
            "000001_initial",
          ]);
          // Each transaction takes its own lock and settings, so none is left
          // on a server connection other clients share.
          expect(
            new Set(
              pooler.statements.filter((sql) => sql.includes("advisory")),
            ),
          ).toEqual(
            new Set([
              "SELECT pg_try_advisory_xact_lock(1937339476, hashtext($1)) AS locked",
            ]),
          );
          await expect(
            pooler.driver.execute({ sql: "SHOW lock_timeout", parameters: [] }),
          ).resolves.toMatchObject({ rows: [{ lock_timeout: "0" }] });

          await generateMigration({
            directory,
            name: "concurrent",
            empty: true,
            transaction: "none",
          });
          await expect(
            runner({ driver: pooler.driver }).migrate(),
          ).rejects.toThrow(
            'migration "000002_concurrent" uses transaction: "none", which needs one server connection for its statements and the migration lock; this connection pools transactions',
          );
          expect((await runner().status()).at(-1)).toEqual({
            id: "000002_concurrent",
            status: "pending",
          });
          // When the check cannot tell, as when another client took the free
          // server, a transaction on another server stops the run before it
          // changes anything, and the session lock is released.
          const sessionServer = postgres({ url: address, max: 1 });
          const otherServer = postgres({ url: address, max: 1 });
          const moving: Driver = {
            execute: otherServer.execute,
            transaction: otherServer.transaction,
            session: (callback) =>
              callback({
                execute: sessionServer.execute,
                transaction: otherServer.transaction,
              }),
            close: async () => {},
          };

          try {
            await expect(runner({ driver: moving }).migrate()).rejects.toThrow(
              /the migration session moved from PostgreSQL process \d+ to \d+: this connection pools transactions/,
            );
          } finally {
            await Promise.all([sessionServer.close(), otherServer.close()]);
          }

          // A direct connection still holds one session lock for the whole run.
          expect(await runner().migrate()).toEqual(["000002_concurrent"]);
        } finally {
          await pooler.driver.close();
        }
      }),
  );

  // Waits for a session lock that a pooled connection does not take.
  test.skipIf(transactionPooling)(
    "Ctrl-C keeps exit code 130 and prints JSON while migrate waits for the lock",
    () =>
      sandbox(async ({ driver, other, directory, namespace, address }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ users: { id: int.auto } }).$snapshot(),
        });
        const config = join(directory, "symmetria.config.ts");
        await writeFile(
          config,
          `export default { directory: ".", databaseUrl: ${JSON.stringify(address)}, metadataSchema: ${JSON.stringify(namespace)}, advisoryLockTimeoutMs: 30000 };\n`,
        );
        const lock = `symmetria:migrations:"${namespace}"."_symmetria_migrations"`;

        await other.session!(async (session) => {
          await session.execute({
            sql: "SELECT pg_advisory_lock(1937339476, hashtext($1))",
            parameters: [lock],
          });
          const child = Bun.spawn(
            [
              process.execPath,
              resolve("packages/kit/src/cli/index.ts"),
              "migrate",
              "--json",
              "--config",
              config,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );

          // Wait until the CLI is trying the lock, so its handler is installed.
          for (let attempt = 0; attempt < 200; attempt += 1) {
            const result = await driver.execute({
              sql: "SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE query LIKE 'SELECT pg_try_advisory_lock%' AND pid <> pg_backend_pid()",
              parameters: [],
            });

            if ((Array.isArray(result) ? result : result.rows)[0]?.waiting) {
              break;
            }

            await Bun.sleep(50);
          }

          child.kill("SIGINT");
          const [stdout, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            child.exited,
          ]);
          await session.execute({
            sql: "SELECT pg_advisory_unlock(1937339476, hashtext($1))",
            parameters: [lock],
          });

          expect(exitCode).toBe(130);
          expect(JSON.parse(stdout)).toEqual({
            error: { message: "symmetria: interrupted" },
          });
        });
      }),
    30000,
  );

  // In a terminal the spinner runs; its exit must not beat the cancellation.
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    test.skipIf(transactionPooling)(
      `${signal} in a terminal cancels the running statement before migrate exits with ${code}`,
      () =>
        sandbox(async ({ driver, directory, namespace, address }) => {
          await generateMigration({
            directory,
            name: "initial",
            snapshot: schema({ notes: { id: int.auto } }).$snapshot(),
          });
          await generateMigration({ directory, name: "slow", empty: true });
          await writeMigration(
            directory,
            "000002_slow",
            // The namespace in the statement tells this run's backend from
            // those of other suites on the same server.
            `ALTER TABLE notes ADD COLUMN x integer; SELECT pg_sleep(30), '${namespace}'::text;`,
            "ALTER TABLE notes DROP COLUMN x;",
          );
          const config = join(directory, "symmetria.config.ts");
          await writeFile(
            config,
            `export default { directory: ".", databaseUrl: ${JSON.stringify(address)}, metadataSchema: ${JSON.stringify(namespace)} };\n`,
          );
          await runCli(config, "migrate", "--to", "000001_initial");

          const sleeping = async () => {
            const result = await driver.execute({
              sql: "SELECT count(*)::integer AS running FROM pg_stat_activity WHERE query LIKE '%pg_sleep(30)%' AND query LIKE '%' || $1 || '%' AND state = 'active' AND pid <> pg_backend_pid()",
              parameters: [namespace],
            });

            return (Array.isArray(result) ? result : result.rows)[0]!
              .running as number;
          };
          const child = Bun.spawn(
            [
              process.execPath,
              resolve("packages/kit/src/cli/index.ts"),
              "migrate",
              "--config",
              config,
            ],
            {
              env: { ...process.env, TERM: "xterm-256color" },
              terminal: { cols: 100, rows: 30, data: () => {} },
            },
          );

          let exitCode: number | null;
          let left: number;

          try {
            // A loaded server can take a while to start the CLI.
            for (let attempt = 0; attempt < 400; attempt += 1) {
              if (await sleeping()) {
                break;
              }

              await Bun.sleep(50);
            }

            expect(await sleeping()).toBe(1);

            if (signal === "SIGINT") {
              // Ctrl-C as a terminal sends it.
              child.terminal!.write("\u0003");
            } else {
              child.kill("SIGTERM");
            }

            exitCode = await child.exited;
            // Read before the cleanup below cancels anything left.
            left = await sleeping();
          } finally {
            // A failed check must not leave the statement holding the table
            // the sandbox drops.
            child.kill("SIGKILL");
            await driver.execute({
              sql: "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(30)%' AND query LIKE '%' || $1 || '%' AND pid <> pg_backend_pid()",
              parameters: [namespace],
            });
          }

          expect(exitCode).toBe(code);
          // Cancelled and rolled back before the exit: no statement, no column.
          expect(left).toBe(0);
          const column = await driver.execute({
            sql: `SELECT count(*)::integer AS columns FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'notes' AND column_name = 'x'`,
            parameters: [namespace],
          });
          expect(
            (Array.isArray(column) ? column : column.rows)[0]!.columns,
          ).toBe(0);
        }),
      30000,
    );
  }

  test.skipIf(transactionPooling)(
    "Ctrl-C at either rollback question exits with 130 and rolls nothing back",
    () =>
      sandbox(async ({ directory, namespace, address, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ notes: { id: int.auto } }).$snapshot(),
        });
        await generateMigration({
          directory,
          name: "extra",
          snapshot: schema({
            notes: { id: int.auto, extra: text.nullable },
          }).$snapshot(),
        });
        const config = join(directory, "symmetria.config.ts");
        await writeFile(
          config,
          `export default { directory: ".", databaseUrl: ${JSON.stringify(address)}, metadataSchema: ${JSON.stringify(namespace)} };\n`,
        );
        expect((await runCli(config, "migrate")).exitCode).toBe(0);

        // One step drops a column: a Cancel / Roll back menu. Two steps drop
        // the table: the database name typed out.
        for (const [steps, prompt] of [
          ["1", "Roll back"],
          ["2", "to continue"],
        ] as const) {
          let output = "";
          const decoder = new TextDecoder();
          const child = Bun.spawn(
            [
              process.execPath,
              resolve("packages/kit/src/cli/index.ts"),
              "rollback",
              "--steps",
              steps,
              "--no-animation",
              "--config",
              config,
            ],
            {
              env: { ...process.env, TERM: "xterm-256color" },
              terminal: {
                cols: 100,
                rows: 30,
                data: (_terminal, data) => {
                  output += decoder.decode(data, { stream: true });
                },
              },
            },
          );

          for (let attempt = 0; attempt < 200; attempt += 1) {
            if (output.includes(prompt)) {
              break;
            }

            await Bun.sleep(50);
          }

          await Bun.sleep(200);
          child.terminal!.write("\u0003");

          expect(await child.exited).toBe(130);
          expect(output).toContain("Rollback cancelled; nothing was changed.");
          expect(output).not.toContain("Aborted");
        }

        expect((await runner().status()).map((entry) => entry.status)).toEqual([
          "applied",
          "applied",
        ]);
      }),
    30000,
  );

  test(
    "verify compares a declared table even when ignoreTables names it, as drift does",
    () =>
      sandbox(async ({ directory, namespace }) => {
        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ audit: { id: int.auto } }).$snapshot(),
        }))!;
        // A down.sql that forgets the table it should drop.
        await writeFile(join(directory, initial.id, "down.sql"), "SELECT 1;");

        await expect(
          verifyMigrations({
            directory,
            url: url!,
            schemaName: namespace,
            metadataSchema: namespace,
            ignoreTables: ["audit", "spatial_ref_sys"],
          }),
        ).rejects.toThrow(`rollback of ${initial.id}`);
      }),
    30000,
  );

  test("a migration discarded after a run read the directory is not applied or adopted, with a session lock and with a lock per transaction", () =>
    sandbox(async ({ driver, directory, namespace, rows, runner }) => {
      const initial = (await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ users: { id: int.auto } }).$snapshot(),
      }))!;
      expect(await runner().migrate()).toEqual([initial.id]);

      const journal = () =>
        rows(`SELECT id FROM "${namespace}"._symmetria_migrations ORDER BY id`);

      // A driver whose first connection waits, as one to a distant database
      // does: the run has read the directory and holds no lock yet.
      const gated = (lock: "session" | "transaction") => {
        let reached!: () => void;
        const read = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let open!: () => void;
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        const held = async <Result>(work: () => Promise<Result>) => {
          reached();
          await gate;

          return work();
        };
        const slow: Driver =
          lock === "session"
            ? {
                execute: (query) => driver.execute(query),
                transaction: (callback, options) =>
                  driver.transaction!(callback, options),
                session: (callback) => held(() => driver.session!(callback)),
                close: async () => {},
              }
            : {
                execute: (query) => driver.execute(query),
                transaction: (callback, options) =>
                  held(() => driver.transaction!(callback, options)),
                close: async () => {},
              };

        return { slow, read, open };
      };

      for (const [lock, command] of [
        ["session", "migrate"],
        ["transaction", "migrate"],
        ["session", "adopt"],
      ] as const) {
        const note = (await generateMigration({
          directory,
          name: `note_${lock}_${command}`,
          snapshot: schema({
            users: { id: int.auto, note: text.nullable },
          }).$snapshot(),
        }))!;
        const { slow, read, open } = gated(lock);
        const running =
          command === "migrate"
            ? runner({ driver: slow }).migrate()
            : runner({ driver: slow }).adopt({ to: note.id });
        running.catch(() => {});
        await read;
        expect(await discardMigration({ directory })).toMatchObject({
          id: note.id,
        });
        open();

        await expect(running).rejects.toThrow(
          `symmetria: the migrations directory changed after this run read it: "${note.id}" is no longer there (a discard or squash ran in between, or its files were edited). Nothing more was done to the database; check status and run the command again`,
        );
        expect(await journal()).toEqual([{ id: initial.id }]);
        expect(
          await rows(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users'",
            [namespace],
          ),
        ).toEqual([{ column_name: "id" }]);
      }

      // A lock taken per transaction is free between two of them: the
      // migration of the second one is discarded there, and is not applied.
      const one = (await generateMigration({
        directory,
        name: "one",
        transaction: "each",
        snapshot: schema({
          users: { id: int.auto, one: text.nullable },
        }).$snapshot(),
      }))!;
      const two = (await generateMigration({
        directory,
        name: "two",
        transaction: "each",
        snapshot: schema({
          users: { id: int.auto, one: text.nullable, two: text.nullable },
        }).$snapshot(),
      }))!;
      let between = false;
      const stepwise = transactionOnly(driver, async () => {
        if (!between) {
          between = true;
          expect(await discardMigration({ directory })).toMatchObject({
            id: two.id,
          });
        }
      });

      await expect(runner({ driver: stepwise }).migrate()).rejects.toThrow(
        `symmetria: the migrations directory changed after this run read it: "${two.id}" is no longer there`,
      );
      expect(await journal()).toEqual([{ id: initial.id }, { id: one.id }]);

      // A migration added in between is not the run's: it applies what it read.
      const late = (await generateMigration({
        directory,
        name: "late",
        snapshot: schema({
          users: { id: int.auto, one: text.nullable, late: text.nullable },
        }).$snapshot(),
      }))!;
      const { slow, read, open } = gated("session");
      const running = runner({ driver: slow }).migrate();
      await read;
      const later = (await generateMigration({
        directory,
        name: "later",
        snapshot: schema({
          users: {
            id: int.auto,
            one: text.nullable,
            late: text.nullable,
            later: text.nullable,
          },
        }).$snapshot(),
      }))!;
      open();
      expect(await running).toEqual([late.id]);
      expect(await runner().migrate()).toEqual([later.id]);
    }));

  test("adopt without history refuses data-only migrations it cannot tell apart", () =>
    sandbox(async ({ driver, directory, namespace, rows, runner }) => {
      const initial = (await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ users: { id: int.auto, name: text } }).$snapshot(),
      }))!;
      const seed = (await generateMigration({
        directory,
        name: "seed",
        empty: true,
      }))!;
      await writeFile(
        join(directory, seed.id, "up.sql"),
        "INSERT INTO users (name) VALUES ('admin');",
      );
      await applyWithoutHistory(driver, directory, initial.id);

      await expect(runner().adopt()).rejects.toThrow(
        "matches multiple local migrations (000001_initial, 000002_seed)",
      );
      expect(
        await rows("SELECT to_regclass($1)::text AS name", [
          `"${namespace}"._symmetria_migrations`,
        ]),
      ).toEqual([{ name: null }]);

      expect(await runner().adopt({ to: initial.id })).toEqual([initial.id]);
      expect(await runner().migrate()).toEqual([seed.id]);
      expect(await rows("SELECT name FROM users")).toEqual([{ name: "admin" }]);
    }));

  test(
    "status reports while another migrate holds its transaction open",
    () =>
      sandbox(async ({ driver, other, directory, namespace, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ users: { id: int.auto } }).$snapshot(),
        });
        await runner().migrate();
        const slow = (await generateMigration({
          directory,
          name: "slow",
          empty: true,
        }))!;
        await writeFile(
          join(directory, slow.id, "up.sql"),
          "SELECT pg_sleep(3);",
        );
        const observer = migrator({
          driver: other,
          directory,
          metadataSchema: namespace,
        });

        const running = runner().migrate();

        try {
          // Wait until the migration's transaction is inside pg_sleep.
          for (let attempt = 0; attempt < 100; attempt++) {
            const active = await other.execute({
              sql: "SELECT count(*)::int AS count FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(3)' AND state = 'active'",
              parameters: [],
            });

            if (
              (Array.isArray(active) ? active : active.rows)[0]?.count === 1
            ) {
              break;
            }

            await Bun.sleep(20);
          }

          const started = performance.now();
          expect(
            (await observer.status()).map((entry) => entry.status),
          ).toEqual(["applied", "pending"]);
          expect(performance.now() - started).toBeLessThan(1500);
        } finally {
          expect(await running).toEqual([slow.id]);
        }

        // A journal held by DDL turns into a clear error instead of a hang.
        await driver.transaction!(async (tx) => {
          await tx.execute({
            sql: `LOCK TABLE "${namespace}"._symmetria_migrations IN ACCESS EXCLUSIVE MODE`,
            parameters: [],
          });
          await expect(observer.status()).rejects.toThrow(
            /journal .* is locked by another session; status gave up after 2000ms/,
          );
        });
      }),
    20000,
  );

  test("SQL-standard function bodies and rule action lists run as single statements", () =>
    sandbox(async ({ directory, rows, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          records: { id: int.auto, name: text },
        }).$snapshot(),
      });
      const routines = (await generateMigration({
        directory,
        name: "routines",
        empty: true,
      }))!;
      await writeFile(
        join(directory, routines.id, "up.sql"),
        `CREATE FUNCTION record_label(amount integer) RETURNS text LANGUAGE sql
BEGIN ATOMIC
  SELECT CASE WHEN amount > 1 THEN 'many' ELSE 'one' END;
END;

CREATE TABLE audit (name text);

CREATE RULE records_audit AS ON INSERT TO records DO ALSO (
  INSERT INTO audit VALUES (NEW.name);
  INSERT INTO audit VALUES (NEW.name || ';')
);
`,
      );
      await writeFile(
        join(directory, routines.id, "down.sql"),
        "DROP RULE records_audit ON records; DROP TABLE audit; DROP FUNCTION record_label(integer);",
      );

      expect(
        (await runner().plan()).find((step) => step.id === routines.id)
          ?.statements,
      ).toHaveLength(3);
      expect(await runner().migrate()).toHaveLength(2);
      expect(await rows("SELECT record_label(2) AS label")).toEqual([
        { label: "many" },
      ]);
      await rows("INSERT INTO records (name) VALUES ('a')");
      expect(await rows("SELECT name FROM audit ORDER BY name")).toEqual([
        { name: "a" },
        { name: "a;" },
      ]);
      expect(await runner().rollback()).toEqual([routines.id]);
    }));

  test("a rename with a using hint rolls back with the data", () =>
    sandbox(async ({ directory, rows, runner }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({
          users: { id: int.auto, ageText: text },
        }).$snapshot(),
      });
      await runner().migrate();
      await rows("INSERT INTO users (age_text) VALUES ('42')");
      const retype = (await generateMigration({
        directory,
        name: "retype",
        snapshot: schema({ users: { id: int.auto, age: int } }).$snapshot(),
        renames: { columns: { users: { age_text: "age" } } },
        using: {
          users: { age: { up: '"age"::integer', down: '"age"::text' } },
        },
      }))!;
      // Down retypes while the column still has the new name, then renames it back.
      expect(retype.down).toBe(
        'ALTER TABLE "users" ALTER COLUMN "age" TYPE text USING "age"::text;\n\nALTER TABLE "users" RENAME COLUMN "age" TO "age_text";\n',
      );

      expect(await runner().migrate()).toEqual([retype.id]);
      expect(await rows("SELECT age FROM users")).toEqual([{ age: 42 }]);
      expect(await runner().rollback()).toEqual([retype.id]);
      expect(await rows("SELECT age_text FROM users")).toEqual([
        { age_text: "42" },
      ]);
      expect(await runner().migrate()).toEqual([retype.id]);
    }));

  test(
    "adopt and drift leave ignored undeclared tables out",
    () =>
      sandbox(async ({ driver, directory, namespace, rows, runner }) => {
        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        }))!;
        const latest = (await generateMigration({
          directory,
          name: "note",
          snapshot: schema({
            records: { id: int.auto, note: text.nullable },
          }).$snapshot(),
        }))!;
        await applyWithoutHistory(driver, directory, initial.id);
        await rows("CREATE TABLE spatial_ref_sys (srid integer PRIMARY KEY)");
        await rows("CREATE TABLE _prisma_migrations (id varchar(36))");
        const ignoreTables = ["spatial_ref_sys", "_prisma_migrations"];

        // The historical boundary is replayed in a disposable database.
        await expect(runner().adopt({ to: initial.id })).rejects.toThrow(
          /unexpected tables: .*spatial_ref_sys/,
        );
        expect(
          await runner({ ignoreTables }).adopt({ to: initial.id }),
        ).toEqual([initial.id]);
        expect(await runner().migrate()).toEqual([latest.id]);
        // The latest boundary is compared with the snapshot directly.
        await expect(runner().adopt()).rejects.toThrow(/extra-table/);
        expect(await runner({ ignoreTables }).adopt()).toEqual([
          initial.id,
          latest.id,
        ]);

        const snapshot = schema({
          records: { id: int.auto, note: text.nullable },
        }).$snapshot();
        const drift = {
          execute: driver.execute,
          snapshot,
          metadataSchema: namespace,
        };
        expect(
          (await detectDrift(drift)).map(
            (finding) => `${finding.kind} ${finding.table}`,
          ),
        ).toEqual([
          "extra-table _prisma_migrations",
          "extra-table spatial_ref_sys",
        ]);
        expect(await detectDrift({ ...drift, ignoreTables })).toEqual([]);

        // A declared table is compared even when the list names it.
        await rows("ALTER TABLE records ADD COLUMN extra text");
        expect(
          await detectDrift({
            ...drift,
            ignoreTables: [...ignoreTables, "records"],
          }),
        ).toEqual([
          { kind: "extra-column", table: "records", column: "extra" },
        ]);
      }),
    30000,
  );

  // A none migration needs a session, which a transaction pooler does not give.
  test.skipIf(transactionPooling)(
    "a failed migration says what was rolled back with it and what the run had already committed",
    () =>
      sandbox(async ({ directory, rows, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });
        await runner().migrate();

        const custom = async (
          name: string,
          up: string,
          down: string,
          transaction?: "each" | "none",
        ) => {
          const migration = (await generateMigration({
            directory,
            name,
            empty: true,
            ...(transaction ? { transaction } : {}),
          }))!;

          await writeFile(join(directory, migration.id, "up.sql"), up);
          await writeFile(join(directory, migration.id, "down.sql"), down);

          return migration.id;
        };
        const failure = (run: Promise<unknown>) =>
          run.then(
            () => undefined,
            (error: unknown) => error as MigrationExecutionError,
          );
        const statuses = async () =>
          (await runner().status())
            .slice(1)
            .map((entry) => entry.status)
            .join(" ");
        const first = await custom(
          "first",
          "ALTER TABLE records ADD COLUMN a text;\n",
          "ALTER TABLE records DROP COLUMN a;\nSELECT 1 / 0;\n",
        );
        const second = await custom(
          "second",
          "ALTER TABLE records ADD COLUMN b text;\n",
          "ALTER TABLE records DROP COLUMN b;\n",
        );
        const third = await custom(
          "third",
          "ALTER TABLE records ADD COLUMN c text;\nSELECT 1 / 0;\n",
          "SELECT 1 / 0;\n",
        );
        const columns = async () =>
          (
            await rows(
              "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'records' ORDER BY ordinal_position",
            )
          )
            .map((row) => (row as { column_name: string }).column_name)
            .join(" ");

        // One batch, one transaction: the two that ran before the failing
        // one go back to pending with it.
        const batch = await failure(runner().migrate());

        expect(batch).toBeInstanceOf(MigrationExecutionError);
        expect(batch!.message).toBe(
          `symmetria: migration "${third}" failed (up, statement 2, SQLSTATE 22012): division by zero\nPostgreSQL rolled back the whole transaction, which also held "${first}", "${second}" (migrations of one batch share a transaction): they are pending again, and nothing of "${third}" is applied. The schema and data are as they were before the command.\n\nSQL:\nSELECT 1 / 0`,
        );
        expect(batch!.outcome).toEqual({
          rolledBack: [first, second, third],
          completed: [],
        });
        expect(await statuses()).toBe("pending pending pending");
        expect(await columns()).toBe("id");

        // A transaction of its own: the batch before it had committed and
        // stays applied.
        const meta = join(directory, "meta", "migration.json");
        const withTransaction = async (transaction: "each" | "none") => {
          const journal = JSON.parse(await readFile(meta, "utf8"));

          journal.migrations.at(-1).transaction = transaction;
          await writeFile(meta, `${JSON.stringify(journal, null, 2)}\n`);
        };

        await withTransaction("each");

        const each = await failure(runner().migrate());

        expect(each!.message).toBe(
          `symmetria: migration "${third}" failed (up, statement 2, SQLSTATE 22012): division by zero\nPostgreSQL rolled back the transaction of "${third}": nothing of it is applied. Applied earlier in this run, in transactions that had committed, and kept: "${first}", "${second}".\n\nSQL:\nSELECT 1 / 0`,
        );
        expect(each!.outcome).toEqual({
          rolledBack: [third],
          completed: [first, second],
        });
        expect(await statuses()).toBe("applied applied pending");
        expect(await columns()).toBe("id a b");

        // A rollback of a batch says the same of what it had reverted.
        const down = await failure(runner().rollback({ steps: 2 }));

        expect(down!.message).toBe(
          `symmetria: migration "${first}" failed (down, statement 2, SQLSTATE 22012): division by zero\nPostgreSQL rolled back the whole transaction, which also held "${second}" (migrations of one batch share a transaction): it is still applied, and nothing of "${first}" is reverted. The schema and data are as they were before the command.\n\nSQL:\nSELECT 1 / 0`,
        );
        expect(down!.outcome).toEqual({
          rolledBack: [second, first],
          completed: [],
        });
        expect(await statuses()).toBe("applied applied pending");
        expect(await columns()).toBe("id a b");

        // Without a transaction nothing is rolled back: the statement that
        // had committed stays, and the journal says the migration is incomplete.
        await withTransaction("none");

        const none = await failure(runner().migrate());

        expect(none!.message).toBe(
          `symmetria: migration "${third}" failed (up, statement 2, SQLSTATE 22012): division by zero\nNothing was rolled back: "${third}" runs with transaction: "none", so each of its statements committed as it finished and those before statement 2 stay applied. The journal records the migration as incomplete: inspect the database, then use repair.\n\nSQL:\nSELECT 1 / 0`,
        );
        expect(none!.outcome).toBeUndefined();
        expect(await statuses()).toBe("applied applied incomplete");
        expect(await columns()).toBe("id a b c");
        // The journal keeps the failure itself, without the note.
        expect((await runner().status()).at(-1)!.error).toBe(
          `symmetria: migration "${third}" failed (up, statement 2, SQLSTATE 22012): division by zero\n\nSQL:\nSELECT 1 / 0`,
        );
      }),
    30000,
  );

  test(
    "a first migration that finds its tables there names drift and adopt; a journal that does not match the local chain says what it found and what to run",
    () =>
      sandbox(async ({ directory, rows, runner }) => {
        const first = schema({ records: { id: int.auto } });
        const initial = (await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        }))!;

        // The schema is there, built by other means; the journal is empty.
        await rows(
          "CREATE TABLE records (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY)",
        );

        const NOTE =
          "The database already holds what this migration creates, and its journal records no applied migration: the schema was built outside these migrations (an existing database, another tool, or a journal that was dropped). Compare it with the chain first (`symmetria drift`), then record the chain as applied instead of running it (`symmetria adopt`, adopt() in the API).";
        const existing = await runner()
          .migrate()
          .then(
            () => undefined,
            (error: unknown) => error as MigrationExecutionError,
          );

        expect(existing).toBeInstanceOf(MigrationExecutionError);
        expect(existing!.sqlState).toBe("42P07");
        expect(existing!.message).toBe(
          `symmetria: migration "${initial.id}" failed (up, statement 1, SQLSTATE 42P07): relation "records" already exists\nPostgreSQL rolled back the transaction of "${initial.id}": nothing of it is applied. The schema and data are as they were before the command.\n${NOTE}\n\nSQL:\n${existing!.sql}`,
        );
        expect(await runner().adopt()).toEqual([initial.id]);

        // A later migration that meets an existing object is another story:
        // the journal has history, and adopt is not the answer.
        const added = (await generateMigration({
          directory,
          name: "notes",
          snapshot: schema({
            records: { id: int.auto },
            notes: { id: int.auto },
          }).$snapshot(),
        }))!;

        await rows("CREATE TABLE notes (id integer)");
        await expect(runner().migrate()).rejects.toThrow(
          `relation "notes" already exists\nPostgreSQL rolled back the transaction of "${added.id}": nothing of it is applied. The schema and data are as they were before the command.\n\nSQL:`,
        );
        await rows("DROP TABLE notes");
        expect(await runner().migrate()).toEqual([added.id]);

        const ADOPT =
          "run adopt (`symmetria adopt`, adopt() in the API): it checks that the database schema matches the local chain, then records that chain as applied";

        // The journal holds a migration the local chain has later on.
        await rows(
          `DELETE FROM _symmetria_migrations WHERE id = '${initial.id}'`,
        );
        await expect(runner().status()).rejects.toThrow(
          `symmetria: applied migration "${added.id}" is missing or out of order in the local chain: the database applied it as migration 1, where the local chain has "${initial.id}"; locally it comes later, as migration 2. "${initial.id}" was added before a migration that is already applied (two branches merged, or a directory renamed): give it an ID after the applied ones. If the history was rewritten on purpose, ${ADOPT}`,
        );
        expect(await runner().adopt()).toEqual([initial.id, added.id]);

        // After a squash the journal names migrations the chain no longer has.
        const squashed = (await squashMigrations({
          directory,
          name: "baseline",
        }))!;

        for (const read of [
          () => runner().status(),
          () => runner().migrate(),
          () => runner().plan(),
        ]) {
          await expect(read()).rejects.toThrow(
            `symmetria: applied migration "${initial.id}" is missing or out of order in the local chain: the database applied it as migration 1, where the local chain has "${squashed.id}", and no local migration has that ID. If the local history was squashed or rewritten, ${ADOPT}. If the migration was applied from another branch, get its files here instead; and if this is another project's database, check the database URL and the migrations directory`,
          );
        }

        expect(await runner().adopt()).toEqual([squashed.id]);
        expect(await runner().status()).toMatchObject([
          { id: squashed.id, status: "applied" },
        ]);

        // A journal longer than the chain: a migration applied from elsewhere.
        await rows(
          "INSERT INTO _symmetria_migrations (id, checksum, snapshot_hash) VALUES ('000002_elsewhere', 'x', 'y')",
        );
        await expect(runner().status()).rejects.toThrow(
          'symmetria: applied migration "000002_elsewhere" is missing or out of order in the local chain: the database applied it as migration 2, and the local chain has one migration, none with that ID. If the local history was squashed or rewritten, ',
        );
      }),
    30000,
  );

  test(
    "CLI failures carry PostgreSQL's DETAIL once and print JSON with --json",
    () =>
      sandbox(async ({ directory, address, namespace, rows }) => {
        const config = join(directory, "config.ts");
        await writeFile(
          config,
          `export default ${JSON.stringify({ directory: "files", databaseUrl: address, metadataSchema: namespace })};\n`,
        );
        const files = join(directory, "files");
        const initial = (await generateMigration({
          directory: files,
          name: "initial",
          snapshot: schema({
            users: { id: int.auto, email: text },
          }).$snapshot(),
        }))!;
        expect((await runCli(config, "migrate")).exitCode).toBe(0);
        await rows(
          "INSERT INTO users (email) VALUES ('ada@example.com'), ('ada@example.com')",
        );
        await generateMigration({
          directory: files,
          name: "unique_email",
          snapshot: schema({
            users: { id: int.auto, email: text.unique },
          }).$snapshot(),
        });

        const plain = await runCli(config, "migrate", "--no-color");
        expect(plain.exitCode).toBe(1);
        expect(plain.stderr).toContain(
          "DETAIL: Key (email)=(ada@example.com) is duplicated.",
        );
        expect(
          plain.stderr.split("could not create unique index"),
        ).toHaveLength(2);

        // What the failure undid is said in words and, as JSON, in fields.
        expect(plain.stderr).toContain(
          'PostgreSQL rolled back the transaction of "000002_unique_email": nothing of it is applied. The schema and data are as they were before the command.\n\nSQL:\n',
        );

        const json = await runCli(config, "migrate", "--json");
        expect(json.exitCode).toBe(1);
        expect(JSON.parse(json.stdout)).toMatchObject({
          error: {
            migration: "000002_unique_email",
            direction: "up",
            statement: 1,
            sqlState: "23505",
            detail: "Key (email)=(ada@example.com) is duplicated.",
            rolledBack: ["000002_unique_email"],
            completed: [],
          },
        });

        // --to an applied migration says where the database stands.
        expect(
          await runCli(config, "migrate", "--to", initial.id),
        ).toMatchObject({
          exitCode: 0,
          stdout: `Database is already at ${initial.id}.\n`,
        });
        await rows("DELETE FROM users WHERE id = 2");
        expect((await runCli(config, "migrate")).exitCode).toBe(0);
        expect(
          await runCli(config, "migrate", "--to", initial.id),
        ).toMatchObject({
          exitCode: 0,
          stdout: `${initial.id} is already applied; the database is further along, at 000002_unique_email. Use rollback to go back.\n`,
        });
      }),
    30000,
  );
  /** Waits until a statement matching `pattern` runs in another session, and returns its process. */
  const runningBackend = async (
    rows: Sandbox["rows"],
    pattern: string,
  ): Promise<number> => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const [row] = (await rows(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query LIKE $1 AND state = 'active' AND pid <> pg_backend_pid()",
        [pattern],
      )) as { pid: number }[];

      if (row) {
        return Number(row.pid);
      }

      await Bun.sleep(25);
    }

    throw new Error(`no statement like ${pattern} started`);
  };

  // Terminates the migration session's server process, which a pooler hides.
  test.skipIf(transactionPooling)(
    "a migration whose connection is lost mid-statement reports that migration and statement",
    () =>
      ownDatabase(async ({ directory, rows, runner, namespace }) => {
        // Tagged, so that only this test's statement is terminated.
        const sleep = `SELECT pg_sleep(30), '${namespace}'::text`;
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });
        await runner().migrate();

        for (const transaction of ["batch", "none"] as const) {
          const slow = (await generateMigration({
            directory,
            name: `slow_${transaction}`,
            empty: true,
            transaction,
          }))!;
          const up = join(directory, slow.id, "up.sql");
          await writeFile(
            up,
            `ALTER TABLE records ADD COLUMN ${transaction} text;\n${sleep};\n`,
          );
          // Handled from the start: the failure can arrive before the
          // terminating query below has answered.
          const run = runner()
            .migrate()
            .then(
              () => undefined,
              (failure: unknown) => failure as MigrationExecutionError,
            );
          await rows("SELECT pg_terminate_backend($1)", [
            await runningBackend(rows, sleep),
          ]);
          const error = await run;

          // The cleanup on the lost session failed too; it is a note, not the error.
          expect(error).toBeInstanceOf(MigrationExecutionError);
          expect(error).toMatchObject({
            migration: slow.id,
            direction: "up",
            statement: 2,
            sql: sleep,
            sqlState: "57P01",
          });
          expect(error!.message).toMatch(
            /\nAfterwards, restoring the session settings and releasing the migration lock failed too: .+\. PostgreSQL releases the session's lock when the session ends\.\n\nSQL:\n/,
          );
          expect(error!.message.endsWith(`\n\nSQL:\n${sleep}`)).toBe(true);

          if (transaction === "batch") {
            // Rolled back; the next run applies it once its SQL is fixed.
            expect((await runner().status()).at(-1)).toEqual({
              id: slow.id,
              status: "pending",
            });
            await writeFile(up, "SELECT 1;\n");
            expect(await runner().migrate()).toEqual([slow.id]);
          } else {
            // The first statement committed; a fresh connection recorded the error.
            expect((await runner().status()).at(-1)).toMatchObject({
              id: slow.id,
              status: "incomplete",
              statement: 1,
              error: expect.stringContaining(
                `migration "${slow.id}" failed (up, statement 2, SQLSTATE 57P01)`,
              ),
            });
            expect((await runner().status()).at(-1)?.running).toBeUndefined();
          }
        }
      }),
    30000,
  );

  // A none migration needs a session, which a transaction pooler does not give.
  test.skipIf(transactionPooling)(
    "a listener that throws when told of a failed statement does not replace the migration's error",
    () =>
      sandbox(async ({ directory, runner }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int.auto } }).$snapshot(),
        });
        await runner().migrate();

        // Before or after a statement nothing has failed yet: a listener
        // that throws there stops the run with its own error.
        const added = (await generateMigration({
          directory,
          name: "note",
          snapshot: schema({
            records: { id: int.auto, note: text.nullable },
          }).$snapshot(),
        }))!;

        for (const point of ["statement-start", "statement-end"] as const) {
          await expect(
            runner({
              onEvent: (event) => {
                if (event.type === point) {
                  throw new Error(`stopped at ${point}`);
                }
              },
            }).migrate(),
          ).rejects.toThrow(`stopped at ${point}`);
          expect((await runner().status()).at(-1)).toEqual({
            id: added.id,
            status: "pending",
          });
        }

        await runner().migrate();

        for (const transaction of ["batch", "none"] as const) {
          const failing = (await generateMigration({
            directory,
            name: `failing_${transaction}`,
            empty: true,
            transaction,
          }))!;
          const up = join(directory, failing.id, "up.sql");

          await writeFile(
            up,
            `ALTER TABLE records ADD COLUMN ${transaction} text;\nSELECT 1 / 0;\n`,
          );

          const events: string[] = [];
          const error = await runner({
            // A logger or a metrics client that fails.
            onEvent: (event) => {
              events.push(`${event.statement}:${event.type}`);

              if (event.type === "statement-error") {
                throw new Error("the logger is down");
              }
            },
          })
            .migrate()
            .then(
              () => undefined,
              (failure: unknown) => failure as MigrationExecutionError,
            );

          expect(events).toEqual([
            "1:statement-start",
            "1:statement-end",
            "2:statement-start",
            "2:statement-error",
          ]);
          // The statement's failure, with what the listener threw as a line.
          expect(error).toBeInstanceOf(MigrationExecutionError);
          expect(error).toMatchObject({
            migration: failing.id,
            statement: 2,
            sqlState: "22012",
          });
          // Then what the failure left: a batch is rolled back, a none
          // migration keeps the statements that had committed.
          const left =
            transaction === "batch"
              ? `PostgreSQL rolled back the transaction of "${failing.id}": nothing of it is applied. The schema and data are as they were before the command.`
              : `Nothing was rolled back: "${failing.id}" runs with transaction: "none", so each of its statements committed as it finished and those before statement 2 stay applied. The journal records the migration as incomplete: inspect the database, then use repair.`;

          expect(error!.message).toBe(
            `symmetria: migration "${failing.id}" failed (up, statement 2, SQLSTATE 22012): division by zero\nThe onEvent listener threw when told of this failure: the logger is down\n${left}\n\nSQL:\nSELECT 1 / 0`,
          );
          expect(error!.outcome).toEqual(
            transaction === "batch"
              ? { rolledBack: [failing.id], completed: [] }
              : undefined,
          );

          if (transaction === "batch") {
            expect((await runner().status()).at(-1)).toEqual({
              id: failing.id,
              status: "pending",
            });
            await writeFile(up, "SELECT 1;\n");
            await runner().migrate();
          } else {
            // The journal records why the migration stopped, not the listener.
            expect((await runner().status()).at(-1)).toMatchObject({
              id: failing.id,
              status: "incomplete",
              statement: 1,
              error: expect.stringMatching(
                /^symmetria: migration "\w+" failed \(up, statement 2, SQLSTATE 22012\): division by zero\n/,
              ),
            });
          }
        }
      }),
    30000,
  );

  test.skipIf(transactionPooling)(
    "a promise an onEvent listener returns is never left unhandled, and what a listener throws always has a text",
    () =>
      sandbox(async ({ directory, runner }) => {
        // What the process would hear of as an unhandled rejection.
        const unhandled: unknown[] = [];
        const hear = (error: unknown) => {
          unhandled.push(error);
        };

        process.on("unhandledRejection", hear);

        try {
          const initial = (await generateMigration({
            directory,
            name: "initial",
            snapshot: schema({ records: { id: int.auto } }).$snapshot(),
          }))!;
          const seen: string[] = [];

          // The listener is synchronous: a promise it returns is not awaited,
          // so one that fails at every event changes nothing in the run.
          expect(
            await runner({
              onEvent: async (event) => {
                seen.push(event.type);

                throw new Error("the logger is down");
              },
            }).migrate(),
          ).toEqual([initial.id]);
          expect(seen).toEqual(["statement-start", "statement-end"]);

          const failing = (await generateMigration({
            directory,
            name: "failing",
            empty: true,
          }))!;

          await writeFile(
            join(directory, failing.id, "up.sql"),
            "SELECT 1;\nSELECT 1 / 0;\n",
          );

          const message = async (
            onEvent: NonNullable<MigratorOptions["onEvent"]>,
          ) => {
            const error = await runner({ onEvent })
              .migrate()
              .then(
                () => undefined,
                (failure: unknown) => failure,
              );

            expect(error).toBeInstanceOf(MigrationExecutionError);

            return (error as Error).message;
          };
          const FAILED = `symmetria: migration "${failing.id}" failed (up, statement 2, SQLSTATE 22012): division by zero`;
          // The run's own note, what the failed transaction undid, comes last.
          const SQL = `\nPostgreSQL rolled back the transaction of "${failing.id}": nothing of it is applied. The schema and data are as they were before the command.\n\nSQL:\nSELECT 1 / 0`;
          const atError = (fail: () => unknown) => (event: { type: string }) =>
            event.type === "statement-error" ? fail() : undefined;

          // A promise that has failed by the time the listener returns is
          // noted like a throw.
          expect(
            await message(
              atError(() => Promise.reject(new Error("the logger is down"))),
            ),
          ).toBe(
            `${FAILED}\nThe onEvent listener threw when told of this failure: the logger is down${SQL}`,
          );
          // A promise of another realm, as a listener defined in a node:vm
          // context returns, is a promise too.
          expect(
            await message(
              atError(
                runInContext(
                  '() => Promise.reject(new Error("the logger is down"))',
                  createContext({}),
                ),
              ),
            ),
          ).toBe(
            `${FAILED}\nThe onEvent listener threw when told of this failure: the logger is down${SQL}`,
          );
          // One that fails later is not waited for: the error is on its way.
          expect(
            await message(
              atError(async () => {
                await Bun.sleep(5);

                throw new Error("too late");
              }),
            ),
          ).toBe(`${FAILED}${SQL}`);
          // A thrown value without text does not take the error's place.
          expect(
            await message(
              atError(() => {
                throw Object.create(null);
              }),
            ),
          ).toBe(
            `${FAILED}\nThe onEvent listener threw when told of this failure: a value that cannot be shown as text${SQL}`,
          );

          // Past the late failure above and the turn in which a rejection
          // nobody handles is reported.
          await Bun.sleep(50);
          expect(unhandled).toEqual([]);
        } finally {
          process.off("unhandledRejection", hear);
        }
      }),
    30000,
  );

  test(
    "the runner never starts or awaits what an onEvent listener returns",
    () =>
      sandbox(async ({ directory, runner, other, rows }) => {
        const logs = schema({ log: { id: int.auto, line: text } });

        await generateMigration({
          directory,
          name: "initial",
          snapshot: logs.$snapshot(),
        });
        await runner().migrate();

        // An application's database on a pool of its own; every statement
        // it sends is counted.
        let sent = 0;
        const app = createDatabase({
          schema: logs,
          driver: {
            ...other,
            execute: (query) => {
              sent += 1;

              return other.execute(query);
            },
          },
        });
        let started = 0;

        // Each of these runs when something calls its own `then`: a write, a
        // query and a read are lazy, and so is a hand-made thenable.
        for (const [what, returned] of [
          ["a write", (type: string) => app.log.insert({ line: type })],
          ["a query", () => app.log((log) => ({ line: log.line }))],
          ["a read", () => app.log.count()],
          [
            "a thenable",
            () => ({
              then: () => {
                started += 1;

                throw new Error("started");
              },
            }),
          ],
          [
            "a promise whose own then fails",
            () =>
              Object.assign(Promise.resolve(), {
                then: () => {
                  started += 1;

                  throw new Error("started");
                },
              }),
          ],
          [
            "a promise whose constructor cannot be read",
            () =>
              Object.defineProperty(Promise.resolve(), "constructor", {
                get: () => {
                  throw new Error("no constructor");
                },
              }),
          ],
          [
            "a value that cannot be looked at",
            () => {
              const { proxy, revoke } = Proxy.revocable({}, {});

              revoke();

              return proxy;
            },
          ],
        ] as const) {
          const three = (await generateMigration({
            directory,
            name: "three",
            empty: true,
          }))!;

          await writeFile(
            join(directory, three.id, "up.sql"),
            "SELECT 1;\nSELECT 2;\nSELECT 3;\n",
          );
          // The run ends as it does without a listener, at every event.
          expect([
            what,
            await runner({ onEvent: (event) => returned(event.type) })
              .migrate()
              .catch((error: Error) => error.message),
          ]).toEqual([what, [three.id]]);
        }

        // Time for anything that was started to arrive.
        await Bun.sleep(100);
        expect({ sent, started }).toEqual({ sent: 0, started: 0 });
        expect(await rows("SELECT count(*)::int AS n FROM log")).toEqual([
          { n: 0 },
        ]);
      }),
    30000,
  );

  // A failover or network blip drops the pool's idle connections with the
  // session's; the pool hands them out until each fails, here with
  // node-postgres's EPIPE on a closed socket.
  test.skipIf(transactionPooling)(
    "a none migration's error reaches the journal when the pool's idle connections were lost with its session",
    () =>
      ownDatabase(async ({ directory, driver, rows, runner, namespace }) => {
        const sleep = `SELECT pg_sleep(30), '${namespace}'::text`;
        const slow = (await generateMigration({
          directory,
          name: "slow",
          empty: true,
          transaction: "none",
        }))!;
        await writeFile(
          join(directory, slow.id, "up.sql"),
          `CREATE TABLE records (id int);\n${sleep};\n`,
        );
        let dead = 0;
        const flaky: Driver = {
          ...driver,
          transaction: (callback, options) => {
            if (dead > 0) {
              dead -= 1;

              return Promise.reject(
                Object.assign(new Error("write EPIPE"), {
                  errno: -32,
                  syscall: "write",
                  code: "EPIPE",
                }),
              );
            }

            return driver.transaction!(callback, options);
          },
        };
        // Handled from the start, as the failure may arrive at any time.
        const run = runner({ driver: flaky })
          .migrate()
          .then(
            () => undefined,
            (failure: unknown) => failure as MigrationExecutionError,
          );
        const backend = await runningBackend(rows, sleep);
        dead = 2;
        await rows("SELECT pg_terminate_backend($1)", [backend]);
        const error = await run;

        expect(dead).toBe(0);
        expect(error).toBeInstanceOf(MigrationExecutionError);
        expect(error!.message).not.toContain("journal does not record");
        expect((await runner().status()).at(-1)).toMatchObject({
          id: slow.id,
          status: "incomplete",
          statement: 1,
          error: expect.stringContaining(
            `migration "${slow.id}" failed (up, statement 2, SQLSTATE 57P01)`,
          ),
        });
      }),
    30000,
  );

  // With the server down, a new connection is refused: the write is not
  // tried again for ten seconds. While connections keep failing as lost
  // ones, an abort (Ctrl-C) ends the wait.
  test.skipIf(transactionPooling)(
    "a none migration's error is reported at once when new connections are refused, or when the wait is aborted",
    async () => {
      const failedRun = (failure: () => Error, abort?: AbortController) => {
        let attempts = 0;
        let result: [MigrationExecutionError, number, number] | undefined;

        return ownDatabase(
          async ({ directory, driver, rows, runner, namespace }) => {
            const sleep = `SELECT pg_sleep(30), '${namespace}'::text`;
            const slow = (await generateMigration({
              directory,
              name: "slow",
              empty: true,
              transaction: "none",
            }))!;
            await writeFile(
              join(directory, slow.id, "up.sql"),
              `CREATE TABLE records (id int);\n${sleep};\n`,
            );
            const flaky: Driver = {
              ...driver,
              transaction: () => {
                attempts += 1;

                return Promise.reject(failure());
              },
            };
            // The failed connection can reject before pg_terminate_backend
            // returns to the observer. Listen before requesting termination.
            const run = runner({
              driver: flaky,
              ...(abort ? { signal: abort.signal } : {}),
            })
              .migrate()
              .then(
                () => undefined,
                (failure: unknown) => failure as MigrationExecutionError,
              );
            await rows("SELECT pg_terminate_backend($1)", [
              await runningBackend(rows, sleep),
            ]);
            const lost = performance.now();

            if (abort) {
              setTimeout(() => abort.abort(new Error("interrupted")), 300);
            }

            const error = await run;
            result = [error!, performance.now() - lost, attempts];
          },
        ).then(() => result!);
      };

      const [refused, refusedAfter, refusedAttempts] = await failedRun(() =>
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
          code: "ECONNREFUSED",
        }),
      );

      expect(refusedAttempts).toBe(1);
      expect(refusedAfter).toBeLessThan(2000);
      expect(refused).toBeInstanceOf(MigrationExecutionError);
      expect(refused.message).toContain(
        "The migration journal does not record this error: connect ECONNREFUSED 127.0.0.1:5432.",
      );

      const [aborted, abortedAfter, abortedAttempts] = await failedRun(
        () =>
          Object.assign(new Error("write EPIPE"), {
            errno: -32,
            syscall: "write",
            code: "EPIPE",
          }),
        new AbortController(),
      );

      expect(abortedAttempts).toBeGreaterThan(1);
      expect(abortedAfter).toBeLessThan(2000);
      expect(aborted).toBeInstanceOf(MigrationExecutionError);
      expect(aborted.message).toContain(
        "The migration journal does not record this error: interrupted while waiting for a connection.",
      );
    },
    30000,
  );

  // The wait ends while a new connection is still opening (here 1.5 s late).
  // The attempt then writes nothing, so the message holds; and the abort
  // cancels nothing on the lost session, where a cancellation's own new
  // connection would wait as long as the server does not answer.
  test.skipIf(transactionPooling)(
    "a journal write the wait gave up on writes nothing, and an abort after the session was lost cancels nothing",
    () =>
      ownDatabase(async ({ directory, driver, rows, runner, namespace }) => {
        const sleep = `SELECT pg_sleep(30), '${namespace}'::text`;
        const slow = (await generateMigration({
          directory,
          name: "slow",
          empty: true,
          transaction: "none",
        }))!;
        await writeFile(
          join(directory, slow.id, "up.sql"),
          `CREATE TABLE records (id int);\n${sleep};\n`,
        );
        let late = false;
        let cancels = 0;
        const attempts: Promise<unknown>[] = [];
        const hanging: Driver = {
          ...driver,
          transaction: (callback, options) => {
            if (!late) {
              return driver.transaction!(callback, options);
            }

            const attempt = Bun.sleep(1500).then(() =>
              driver.transaction!(callback, options),
            );
            attempts.push(attempt.catch(() => {}));

            return attempt;
          },
          session: (callback) =>
            driver.session!((session) =>
              callback({
                ...session,
                cancel: () => {
                  cancels += 1;

                  return new Promise<void>(() => {});
                },
              }),
            ),
        };
        const abort = new AbortController();
        const run = runner({ driver: hanging, signal: abort.signal }).migrate();
        const backend = await runningBackend(rows, sleep);
        late = true;
        await rows("SELECT pg_terminate_backend($1)", [backend]);
        setTimeout(() => abort.abort(new Error("interrupted")), 300);
        const started = performance.now();
        const error = await run.then(
          () => undefined,
          (failure: unknown) => failure as MigrationExecutionError,
        );

        expect(performance.now() - started).toBeLessThan(1500);
        expect(error).toBeInstanceOf(MigrationExecutionError);
        expect(error!.message).toContain(
          "The migration journal does not record this error: interrupted while waiting for a connection.",
        );
        expect(cancels).toBe(0);
        await Promise.all(attempts);
        const entry = (await runner().status()).at(-1);
        expect(entry).toMatchObject({
          id: slow.id,
          status: "incomplete",
          statement: 1,
        });
        expect(entry?.error).toBeUndefined();
      }),
    30000,
  );

  // New connections reach the server but get no answer (a frozen server, a
  // pooler waiting for its backend). Ctrl-C ends the journal's wait; the CLI
  // prints the migration's error and exits without waiting for the attempt.
  test.skipIf(transactionPooling)(
    "the CLI reports a none migration's error at once on Ctrl-C while new connections get no answer",
    async () => {
      const upstream = new URL(url!);
      type Link = {
        upstream?: { write: (chunk: Uint8Array) => void; end: () => void };
        pending: Uint8Array[];
      };
      const links = new Set<{ end: () => void; data: Link }>();
      let hang = false;
      const proxy = Bun.listen<Link>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          async open(client) {
            client.data = { pending: [] };
            links.add(client);

            if (hang) {
              return;
            }

            client.data.upstream = await Bun.connect({
              hostname: upstream.hostname,
              port: Number(upstream.port || 5432),
              socket: {
                data: (_server, chunk) => {
                  client.write(chunk);
                },
                close: () => {
                  client.end();
                },
                error: () => {
                  client.end();
                },
              },
            });

            for (const chunk of client.data.pending) {
              client.data.upstream.write(chunk);
            }

            client.data.pending = [];
          },
          data(client, chunk) {
            if (client.data.upstream) {
              client.data.upstream.write(chunk);
            } else {
              client.data.pending.push(new Uint8Array(chunk));
            }
          },
          close(client) {
            links.delete(client);
            client.data.upstream?.end();
          },
          error(client) {
            client.data.upstream?.end();
          },
        },
      });

      try {
        await ownDatabase(async ({ directory, address, rows, namespace }) => {
          const proxied = new URL(address);
          proxied.hostname = "127.0.0.1";
          proxied.port = String(proxy.port);
          const config = join(directory, "config.ts");
          await writeFile(
            config,
            `export default ${JSON.stringify({ directory: "files", databaseUrl: proxied.toString(), metadataSchema: namespace })};\n`,
          );
          const files = join(directory, "files");
          const sleep = `SELECT pg_sleep(30), '${namespace}'::text`;
          const slow = (await generateMigration({
            directory: files,
            name: "slow",
            empty: true,
            transaction: "none",
          }))!;
          await writeFile(
            join(files, slow.id, "up.sql"),
            `CREATE TABLE records (id int);\n${sleep};\n`,
          );
          const child = Bun.spawn(
            [
              process.execPath,
              resolve("packages/kit/src/cli/index.ts"),
              "migrate",
              "--config",
              config,
            ],
            { stdout: "pipe", stderr: "pipe" },
          );
          const output = Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          const guard = setTimeout(() => child.kill("SIGKILL"), 20000);

          try {
            await runningBackend(rows, sleep);
            hang = true;

            for (const link of links) {
              link.data.upstream?.end();
              link.end();
            }

            await Bun.sleep(300);
            child.kill("SIGINT");
            const interrupted = performance.now();
            const exitCode = await child.exited;
            const [, stderr] = await output;

            expect(performance.now() - interrupted).toBeLessThan(3000);
            expect(exitCode).toBe(130);
            expect(stderr).toContain(
              `migration "${slow.id}" failed (up, statement 2`,
            );
            expect(stderr).toContain(
              "The migration journal does not record this error: interrupted while waiting for a connection.",
            );
            expect(stderr).not.toContain("exited before");
          } finally {
            clearTimeout(guard);
            child.kill("SIGKILL");
          }
        });
      } finally {
        hang = false;

        for (const link of links) {
          link.end();
        }

        proxy.stop(true);
      }
    },
    40000,
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "an online index waits for older transactions without the default lock timeout; a configured one applies",
    () =>
      ownDatabase(async ({ directory, rows, runner, other }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({
            records: { id: int.auto, name: text },
            reports: { id: int.auto },
          }).$snapshot(),
        });
        await runner().migrate();
        const online = (await generateMigration({
          directory,
          name: "name_index",
          online: true,
          snapshot: schema({
            records: table({ id: int.auto, name: text }).indexes((record) => ({
              name: index(record.name),
            })),
            reports: { id: int.auto },
          }).$snapshot(),
        }))!;
        const up = join(directory, online.id, "up.sql");
        expect(await readFile(up, "utf8")).toContain(
          "CREATE INDEX CONCURRENTLY",
        );
        // Statements that may block others keep the default.
        await writeFile(
          up,
          `${await readFile(up, "utf8")}\nCREATE TABLE seen AS SELECT current_setting('lock_timeout') AS value;\n`,
        );
        const after = (await generateMigration({
          directory,
          name: "after",
          empty: true,
        }))!;
        await writeFile(
          join(directory, after.id, "up.sql"),
          "CREATE TABLE seen_after AS SELECT current_setting('lock_timeout') AS value;\n",
        );

        // A report on another table that runs longer than the 5 s default:
        // the concurrent build waits for it, which blocks nobody.
        const report = other.execute({
          sql: "SELECT count(*), pg_sleep(6) FROM reports",
          parameters: [],
        });
        await runningBackend(rows, "SELECT count(*), pg_sleep(6)%");
        const started = performance.now();
        expect(await runner().migrate()).toEqual([online.id, after.id]);
        expect(performance.now() - started).toBeGreaterThan(4000);
        await report;
        expect(
          await rows(
            "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('records_name_idx')",
          ),
        ).toEqual([{ indisvalid: true }]);
        expect(await rows("SELECT value FROM seen")).toEqual([{ value: "5s" }]);
        expect(await rows("SELECT value FROM seen_after")).toEqual([
          { value: "5s" },
        ]);

        // A lock timeout you set applies to it too.
        const pair = (await generateMigration({
          directory,
          name: "pair_index",
          empty: true,
          transaction: "none",
        }))!;
        await writeFile(
          join(directory, pair.id, "up.sql"),
          "CREATE INDEX CONCURRENTLY records_pair_idx ON records (id, name);\n",
        );
        const again = other.execute({
          sql: "SELECT count(*), pg_sleep(3) FROM reports",
          parameters: [],
        });
        await runningBackend(rows, "SELECT count(*), pg_sleep(3)%");
        await expect(
          runner({ lockTimeoutMs: 500 }).migrate(),
        ).rejects.toMatchObject({
          migration: pair.id,
          statement: 1,
          sqlState: "55P03",
        });
        await again;
      }),
    40000,
  );

  // A session lock needs a pinned server.
  test.skipIf(transactionPooling)(
    "a connection that opens slowly is not taken for a transaction pooler",
    async () => {
      const upstream = new URL(url!);
      type Link = {
        upstream?: { write: (chunk: Uint8Array) => void; end: () => void };
        pending: Uint8Array[];
        closed?: boolean;
      };
      // Each new connection reaches the server 1.5 s late, as over TLS and
      // a password exchange to a distant server.
      const proxy = Bun.listen<Link>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          open(client) {
            client.data = { pending: [] };
            setTimeout(async () => {
              if (client.data.closed) {
                return;
              }

              client.data.upstream = await Bun.connect({
                hostname: upstream.hostname,
                port: Number(upstream.port || 5432),
                socket: {
                  data: (_server, chunk) => {
                    client.write(chunk);
                  },
                  close: () => {
                    client.end();
                  },
                  error: () => {
                    client.end();
                  },
                },
              });

              for (const chunk of client.data.pending) {
                client.data.upstream.write(chunk);
              }

              client.data.pending = [];
            }, 1500);
          },
          data(client, chunk) {
            if (client.data.upstream) {
              client.data.upstream.write(chunk);
            } else {
              client.data.pending.push(new Uint8Array(chunk));
            }
          },
          close(client) {
            client.data.closed = true;
            client.data.upstream?.end();
          },
          error(client) {
            client.data.upstream?.end();
          },
        },
      });

      try {
        await ownDatabase(async ({ directory, address, namespace }) => {
          const slow = new URL(address);
          slow.hostname = "127.0.0.1";
          slow.port = String(proxy.port);
          const pool = postgres({ url: slow.toString(), max: 3 });
          const sessionSQL: string[] = [];
          const recorded: Driver = {
            ...pool,
            session: (callback) =>
              pool.session!((session) =>
                callback({
                  ...session,
                  execute: (query) => {
                    sessionSQL.push(query.sql);

                    return session.execute(query);
                  },
                }),
              ),
          };

          try {
            const initial = (await generateMigration({
              directory,
              name: "initial",
              snapshot: schema({
                records: { id: int.auto, name: text },
              }).$snapshot(),
            }))!;
            const online = (await generateMigration({
              directory,
              name: "name_index",
              online: true,
              snapshot: schema({
                records: table({ id: int.auto, name: text }).indexes(
                  (record) => ({ name: index(record.name) }),
                ),
              }).$snapshot(),
            }))!;

            expect(
              await migrator({
                driver: recorded,
                directory,
                metadataSchema: namespace,
              }).migrate(),
            ).toEqual([initial.id, online.id]);
            // The batch migration ran under the session lock, as on any
            // direct connection, not under a lock per transaction.
            expect(sessionSQL).toContain(
              "SELECT pg_try_advisory_lock(1937339476, hashtext($1)) AS locked",
            );
          } finally {
            await pool.close();
          }
        });
      } finally {
        proxy.stop(true);
      }
    },
    60000,
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "an online migration that changes a foreign key's action never leaves the table without the key",
    () =>
      ownDatabase(async ({ directory, rows, runner }) => {
        const build = (cascade: boolean) => {
          const users = table({
            id: int.auto,
            score: cascade ? int : int.nullable,
          });

          return schema({
            users,
            posts: table({
              id: int.auto,
              author: cascade ? users.onDelete.cascade : users,
            }),
          }).$snapshot();
        };

        await generateMigration({
          directory,
          name: "initial",
          snapshot: build(false),
        });
        await runner().migrate();
        await rows("INSERT INTO users (score) VALUES (NULL)");
        await rows("INSERT INTO posts (author_id) VALUES (1)");
        const online = (await generateMigration({
          directory,
          name: "cascade",
          online: true,
          snapshot: build(true),
        }))!;

        // One statement drops the key and adds it with the new action.
        expect(online.up).toContain(
          'ALTER TABLE "posts" DROP CONSTRAINT "posts_author_id_fkey", ADD CONSTRAINT "posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users" ("id") ON DELETE CASCADE NOT VALID;',
        );

        const keys = () =>
          rows(
            "SELECT confdeltype AS action, convalidated AS valid FROM pg_constraint WHERE conrelid = 'posts'::regclass AND contype = 'f'",
          );

        // The NULL in users.score stops the migration before the key's turn:
        // the key is as it was, and still refuses a post without its user.
        await expect(runner().migrate()).rejects.toThrow();
        expect(await keys()).toEqual([{ action: "r", valid: true }]);
        await expect(
          rows("INSERT INTO posts (author_id) VALUES (999)"),
        ).rejects.toThrow(/posts_author_id_fkey/);

        // What the stopped migration left is undone by hand before a retry:
        // the check it validates a NOT NULL through.
        const [check] = await rows(
          "SELECT conname AS name FROM pg_constraint WHERE conrelid = 'users'::regclass AND contype = 'c'",
        );
        await rows(
          `ALTER TABLE users DROP CONSTRAINT "${(check as { name: string }).name}"`,
        );
        await rows("UPDATE users SET score = 0");
        await runner().repair({ id: online.id, action: "retry" });
        expect(await runner().migrate()).toEqual([online.id]);
        expect(await keys()).toEqual([{ action: "c", valid: true }]);
        await rows("DELETE FROM users");
        expect(await rows("SELECT count(*)::int AS posts FROM posts")).toEqual([
          { posts: 0 },
        ]);

        // Back to the first action, the same way.
        expect(await runner().rollback()).toEqual([online.id]);
        expect(await keys()).toEqual([{ action: "r", valid: true }]);
      }),
    40000,
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "status tells an online migration another process runs from an interrupted one, and drift names the repair",
    () =>
      ownDatabase(
        async ({ directory, address, namespace, rows, runner, other }) => {
          const config = join(directory, "config.ts");
          await writeFile(
            config,
            `export default ${JSON.stringify({ directory: ".", databaseUrl: address, metadataSchema: namespace })};\n`,
          );
          await generateMigration({
            directory,
            name: "initial",
            snapshot: schema({ records: { id: int.auto } }).$snapshot(),
          });
          await runner().migrate();
          const long = (await generateMigration({
            directory,
            name: "long",
            empty: true,
            transaction: "none",
          }))!;
          await writeFile(
            join(directory, long.id, "up.sql"),
            "SELECT pg_sleep(5);\nCREATE TABLE done (id integer);\n",
          );
          await writeFile(
            join(directory, long.id, "down.sql"),
            "DROP TABLE done;\n",
          );

          // Running in this process: its journal row is incomplete, and it
          // holds the migration lock.
          const run = runner().migrate();
          await runningBackend(rows, "SELECT pg_sleep(5)%");
          const status = await runCli(config, "status", "--json");
          expect(status.exitCode).toBe(0);
          expect(JSON.parse(status.stdout).migrations.at(-1)).toMatchObject({
            id: long.id,
            status: "incomplete",
            running: true,
          });
          expect((await runCli(config, "status")).stdout).toContain(
            `incomplete ${long.id} · up · 0 confirmed statements · running in another process`,
          );
          // It needs no repair: lint of the pending chain waits for it.
          expect(await runCli(config, "lint", "--pending")).toMatchObject({
            exitCode: 1,
            stderr: expect.stringContaining(
              `migration "${long.id}" is running in another process`,
            ),
          });
          expect(await runCli(config, "drift")).toMatchObject({
            exitCode: 0,
            stdout: expect.stringContaining(
              "Another process holds the migration lock and is still running it",
            ),
          });
          // Another migrate waits for the lock and says who holds it.
          await expect(
            runner({ driver: other, advisoryLockTimeoutMs: 200 }).migrate(),
          ).rejects.toThrow(
            /^symmetria: migration advisory lock timeout after 200ms: PostgreSQL process \d+ \(active for \d+s\) holds the migration lock\. .*pg_terminate_backend\(\d+\)$/,
          );
          expect(await run).toEqual([long.id]);

          // One that stopped part-way needs repair, and drift says so.
          const broken = (await generateMigration({
            directory,
            name: "broken",
            empty: true,
            transaction: "none",
          }))!;
          await writeFile(
            join(directory, broken.id, "up.sql"),
            "CREATE TABLE half (id integer);\nSELECT 1/0;\n",
          );
          await expect(runner().migrate()).rejects.toMatchObject({
            migration: broken.id,
            statement: 2,
            sqlState: "22012",
          });
          const stopped = await runCli(config, "status", "--json");
          expect(stopped.exitCode).toBe(1);
          expect(await runCli(config, "lint", "--pending")).toMatchObject({
            exitCode: 1,
            stderr: expect.stringContaining(
              "repair incomplete migrations before linting the pending chain",
            ),
          });
          expect(JSON.parse(stopped.stdout).migrations.at(-1)).toEqual({
            id: broken.id,
            status: "incomplete",
            appliedAt: expect.any(String),
            direction: "up",
            statement: 1,
            error: expect.stringContaining("division by zero"),
          });
          const drift = await runCli(config, "drift");
          expect(drift.exitCode).toBe(0);
          expect(drift.stdout).toBe(
            `Migration ${broken.id} is incomplete (up, 1 confirmed statement): the schema is between two migrations, so drift does not compare it.\nIt stopped with: migration "${broken.id}" failed (up, statement 2, SQLSTATE 22012): division by zero\nInspect the database, then run \`symmetria repair ${broken.id} --action retry\` after undoing what it did, or \`--action complete\` after finishing it by hand.\n`,
          );
          expect((await runCli(config, "drift", "--strict")).exitCode).toBe(1);
          expect(
            JSON.parse((await runCli(config, "drift", "--json")).stdout),
          ).toMatchObject({
            findings: [],
            incomplete: { id: broken.id, direction: "up", statement: 1 },
          });
          await expect(runner().migrate()).rejects.toThrow(
            `migration "${broken.id}" is incomplete (up, 1 confirmed statement): it stopped part-way, and no other process is running it (none holds the migration lock). Inspect the database and use repair`,
          );
        },
      ),
    40000,
  );
});
