import { postgres as bunSQL } from "../../packages/runtime/src/entries/bun";
import { postgres as pg } from "../../packages/runtime/src/entries/pg";
import {
  testDatabase as isolated,
  type TestDatabaseOptions,
} from "../../packages/kit/src/testing";
import type { BindableSchema } from "../../packages/runtime/src/schema/binding";
import type { SchemaSnapshot } from "../../packages/runtime/src";
import type { PostgresDriver } from "../../packages/runtime/src/entries/driver";
export type {
  Driver,
  SessionDriver,
} from "../../packages/runtime/src/entries/driver";

/**
 * `SYMMETRIA_TEST_TRANSACTION_POOLING=1` runs the suites through a PgBouncer in
 * transaction mode: Bun.SQL uses unnamed statements (`prepare: false`), as the
 * reference requires there, and tests that need session state skip.
 */
export const transactionPooling =
  process.env.SYMMETRIA_TEST_TRANSACTION_POOLING === "1";

/** Bun.SQL with the options the test server needs. */
export const bun: typeof bunSQL = (connection) =>
  transactionPooling
    ? bunSQL({
        ...(typeof connection === "string" ? { url: connection } : connection),
        prepare: false,
      })
    : bunSQL(connection);

/** node-postgres with named prepared statements (`SYMMETRIA_TEST_DRIVER=pg-prepared`). */
const pgPrepared: typeof pg = (connection) =>
  pg({
    ...(typeof connection === "string" ? { url: connection } : connection),
    prepare: true,
  });

export const postgres =
  process.env.SYMMETRIA_TEST_DRIVER === "pg"
    ? pg
    : process.env.SYMMETRIA_TEST_DRIVER === "pg-prepared"
      ? pgPrepared
      : bun;

/** Exercise legacy string parsing where supported; PostgreSQL 19 requires standard strings. */
export const testStringMode = async (driver: ReturnType<typeof postgres>) => {
  const result = await driver.execute({
    sql: "SHOW server_version_num",
    parameters: [],
  });
  return Number(
    (Array.isArray(result) ? result : result.rows)[0]!.server_version_num,
  ) < 190000
    ? "off"
    : "on";
};

/** The test URL whose connections start with `search_path` set to `namespace`. */
export const searchPathURL = (namespace: string, ...rest: string[]): string => {
  const url = new URL(
    process.env.SYMMETRIA_TEST_DATABASE_URL ?? "postgres://localhost/postgres",
  );
  url.searchParams.set(
    "options",
    `-c search_path=${[namespace, ...rest].join(",")}`,
  );

  return url.toString();
};

export const testDatabase = <
  Model extends BindableSchema & { $snapshot: () => SchemaSnapshot },
>(
  options: TestDatabaseOptions<Model>,
) => isolated({ ...options, driver: postgres });

/** Commit the competing change only once the second connection is waiting
 * on our row. A delay alone could let the second statement start too late. */
export const afterLockWait = async <Result>(
  driver: PostgresDriver,
  change: string,
  write: () => Promise<Result>,
): Promise<Result> => {
  let pending: Promise<Result>;
  await driver.transaction(async (transaction) => {
    await transaction.execute({ sql: change, parameters: [] });
    pending = write();
    // A query failure can arrive before the observer sees a lock.
    pending.catch(() => {});
    for (let attempt = 0; attempt < 300; attempt++) {
      const result = await transaction.execute({
        sql: "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        parameters: [],
      });
      if ((Array.isArray(result) ? result : result.rows).length) {
        return;
      }
      await Bun.sleep(5);
    }
    throw new Error("The second writer did not wait for the row lock");
  });
  return pending!;
};
