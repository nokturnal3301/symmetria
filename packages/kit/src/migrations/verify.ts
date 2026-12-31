/**
 * Replays migrations against a scratch database and compares the resulting catalog with the expected snapshot.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { databaseError, type QueryExecutor } from "symmetria";
import { postgres, type Driver } from "symmetria/driver";
import { quoteIdentifier } from "symmetria/internal";
import { readCatalog } from "./catalog";
import { canonicalJSON } from "./snapshot";
import { detectDrift, formatDriftFindings, undeclaredTables } from "./drift";
import {
  addErrorNote,
  executeSQL,
  MigrationExecutionError,
  type ExecutionOptions,
} from "./execution";
import { loadMigrationState, type MigrationState } from "./files";
import { migrator, REFUSED_STATES } from "./runner";
import {
  unmanagedObjects,
  withoutUnmanaged,
  type UnmanagedObject,
} from "./unmanaged";
import {
  credentialsSpilled,
  parsePostgresUrl,
  SPILLED_ADVICE,
  trimUrl,
  urlText,
} from "../connection-url";

export type VerificationContext = {
  driver: Driver;
  migration: string;
  phase: "up" | "down" | "reapply";
};
export type VerifyOptions = ExecutionOptions & {
  directory: string;
  /** A connection with CREATEDB permission. Only newly created databases receive migration SQL. */
  url: string;
  schemaName?: string;
  metadataSchema?: string;
  metadataTable?: string;
  /**
   * Undeclared tables (other tools, extensions such as PostGIS) left out of
   * catalog comparisons; tables the latest snapshot declares are compared.
   */
  ignoreTables?: readonly string[];
  /**
   * Objects the schema cannot declare (see UnmanagedObject): accepted when a
   * migration with custom SQL creates them, where the comparison with the
   * latest snapshot would otherwise report them.
   */
  unmanaged?: readonly UnmanagedObject[];
  /**
   * Milliseconds the server of `url` may take to accept a connection; without
   * it a server that does not answer is waited for as long as the operating
   * system keeps trying.
   */
  connectionTimeoutMs?: number;
  /**
   * Called each time a connection to the server of `url` opens. Until the
   * first call nothing has reached that server.
   */
  onConnect?: () => void;
  beforeMigration?: (context: VerificationContext) => Promise<void>;
  afterMigration?: (context: VerificationContext) => Promise<void>;
};

/** node-postgres's message when a connection was not accepted in time. */
const CONNECT_TIMEOUT = "Connection terminated due to connection timeout";

/** How many times the drop of a scratch database is sent before it is reported as left behind. */
const DROP_ATTEMPTS = 4;

/**
 * How often, and how far apart, the clean-up looks for a scratch database
 * whose creation lost its connection: the statement can reach the server
 * after the connection is gone (a proxy or a slow link still delivers it),
 * so the first look may find nothing yet. About two seconds in all.
 */
const UNSURE_LOOKS = 5;
const UNSURE_INTERVAL_MS = 500;

/**
 * A connection lost under way, after which the pool opens a new one: not a
 * server that refuses connections or does not answer, which the next try
 * would only wait for again.
 */
const connectionLost = (error: unknown): boolean => {
  const reason = databaseError(error);

  return (
    reason?.kind === "connection" &&
    !REFUSED_STATES.has(reason.sqlState) &&
    reason.message !== CONNECT_TIMEOUT
  );
};

/**
 * The server a connection URL points at, as `host:port` or as its socket
 * directory, for messages: never the credentials, the database or the
 * options. Undefined when the text names no host (node-postgres then takes
 * PGHOST or localhost).
 */
export const serverAddress = (url: string): string | undefined => {
  if (url.startsWith("/")) {
    return `the socket directory ${url.split(" ")[0]}`;
  }

  const parsed = parsePostgresUrl(url);
  // `?host=` (a socket directory, as Cloud SQL uses) overrides the URL's
  // host, and is the only one of a URL whose credentials no host follows.
  const host =
    parsed?.url.searchParams.get("host") ||
    (parsed?.hostless ? undefined : parsed?.url.hostname);

  return host
    ? host.startsWith("/")
      ? `the socket directory ${host}`
      : `${host}:${parsed?.url.searchParams.get("port") || parsed?.url.port || "5432"}`
    : undefined;
};

const disposableDatabase = async <Result>(
  url: string,
  schemaName: string,
  callback: (driver: Driver) => Promise<Result>,
  {
    connectionTimeoutMs,
    onConnect,
  }: Pick<VerifyOptions, "connectionTimeoutMs" | "onConnect"> = {},
): Promise<Result> => {
  // Checked before anything is created. The command line holds its URLs to
  // the same rule; node-postgres ignores the scheme, so text with the
  // `postgres://` forgotten would reach localhost, and a database of the
  // server needs a URL to be named in: a socket directory alone has none.
  const address =
    typeof url === "string" ? parsePostgresUrl(trimUrl(url)) : undefined;

  if (!address) {
    throw new Error(
      "symmetria: invalid verification database URL: expected postgres://user:password@host:5432/database (a socket directory goes in the query: postgres:///postgres?host=/var/run/postgresql)",
    );
  }

  if (credentialsSpilled(address)) {
    throw new Error(
      `symmetria: invalid verification database URL: ${SPILLED_ADVICE}`,
    );
  }

  if (
    connectionTimeoutMs !== undefined &&
    (!Number.isSafeInteger(connectionTimeoutMs) ||
      connectionTimeoutMs < 0 ||
      connectionTimeoutMs > 2147483647)
  ) {
    throw new Error(
      "symmetria: connectionTimeoutMs must be an integer between 0 and 2147483647 milliseconds (0 sets no limit)",
    );
  }

  const connecting = {
    ...(connectionTimeoutMs
      ? { connectionTimeoutMillis: connectionTimeoutMs }
      : {}),
    ...(onConnect ? { onConnect } : {}),
  };
  const text = trimUrl(url);
  const admin = postgres({ url: text, max: 1, ...connecting });
  const name = `symmetria_verify_${randomUUID().replaceAll("-", "")}`;
  const creation = `CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE template0`;
  // "unsure" when the connection was lost while CREATE DATABASE ran: the
  // server may have created it, or may still be creating it.
  let created: boolean | "unsure" = false;
  let driver: Driver | undefined;
  let failure: { error: unknown } | undefined;

  /**
   * Drops the scratch database. A connection lost since it was created, or
   * while the drop is sent, is replaced by the pool, so the drop is sent again
   * a few times; IF EXISTS, as the server may have run a drop whose answer
   * was lost. When the database cannot be dropped, the error names it.
   *
   * With the outcome of CREATE DATABASE unknown, the statement may still be
   * running on the server, or still be on its way there, and would finish
   * after a drop that found nothing. So each look ends the session running
   * it (its statement holds this run's own random name), then drops the
   * database; once either was seen nothing more can appear. While neither
   * shows up the look is repeated, and when the time is over the error says
   * that the database may still appear.
   */
  const drop = async (): Promise<void> => {
    const server = serverAddress(text) ?? "the verification server";
    const unsure = created === "unsure";
    const dropping = `DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`;
    /** Whether the database is gone for good: always, unless it may still appear. */
    const look = async (): Promise<boolean> => {
      if (!unsure) {
        await executeSQL(admin.execute, dropping);

        return true;
      }

      const creating = await executeSQL(
        admin.execute,
        "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query = $1",
        [creation],
      );
      const existing = await executeSQL(
        admin.execute,
        "SELECT 1 FROM pg_database WHERE datname = $1",
        [name],
      );

      await executeSQL(admin.execute, dropping);

      return creating.rows.length > 0 || existing.rows.length > 0;
    };
    let lost = 0;
    let looks = 0;

    while (true) {
      try {
        if (await look()) {
          return;
        }
      } catch (error) {
        lost += 1;

        if (lost < DROP_ATTEMPTS && connectionLost(error)) {
          await delay(lost * 100);
          continue;
        }

        throw new Error(
          `symmetria: the verification database ${quoteIdentifier(name)} could not be dropped and ${unsure ? "may be left (the connection was lost while it was created)" : "is left"} on ${server}: ${error instanceof Error ? error.message : String(error)}. Drop it by hand: DROP DATABASE ${unsure ? "IF EXISTS " : ""}${quoteIdentifier(name)} WITH (FORCE)`,
          { cause: error },
        );
      }

      looks += 1;

      if (looks === UNSURE_LOOKS) {
        throw new Error(
          `symmetria: the verification database ${quoteIdentifier(name)} may still appear on ${server}: the connection was lost while it was created, and neither it nor the session creating it was seen within ${((UNSURE_LOOKS - 1) * UNSURE_INTERVAL_MS) / 1000} seconds. If it appears, drop it by hand: ${dropping}`,
        );
      }

      await delay(UNSURE_INTERVAL_MS);
    }
  };

  try {
    try {
      await executeSQL(admin.execute, creation);
    } catch (error) {
      created = connectionLost(error) && "unsure";
      throw error;
    }

    created = true;
    const target = new URL(address.url);
    target.pathname = `/${name}`;
    // Migrations run in sessions, whose connections are closed afterwards, so
    // every connection takes the search_path from its startup options. The
    // second connection answers the migrator's transaction-pooling check.
    // Start-up settings the URL already carries stay; the search_path,
    // written last, is the one in force.
    const given = target.searchParams.getAll("options").at(-1);
    // Shared extension types (notably public.vector for pg_search) must
    // resolve after the application's own types in the disposable database.
    const path = quoteIdentifier(schemaName).replace(/[\\\s]/g, "\\$&");
    target.searchParams.set(
      "options",
      `${given ? `${given} ` : ""}-c search_path=${path}${schemaName === "public" ? "" : ",public"}`,
    );
    driver = postgres({
      url: urlText({ url: target, hostless: address.hostless }),
      max: 2,
      ...connecting,
    });

    if (schemaName !== "public") {
      await executeSQL(
        driver.execute,
        `CREATE SCHEMA ${quoteIdentifier(schemaName)}`,
      );
    }

    return await callback(driver);
  } catch (error) {
    // The driver's own error names neither the server nor the limit.
    failure = {
      error:
        connectionTimeoutMs &&
        error instanceof Error &&
        error.message === CONNECT_TIMEOUT
          ? Object.assign(
              new Error(
                `symmetria: no connection to the verification server: ${serverAddress(text) ?? "it"} did not answer within ${connectionTimeoutMs}ms`,
              ),
              { code: "ETIMEDOUT" },
            )
          : error,
    };

    throw failure.error;
  } finally {
    // Each step runs whatever the one before it did, and what fails here
    // never replaces the failure above.
    const failed: unknown[] = [];
    const attempt = (step: () => Promise<unknown> | undefined) =>
      Promise.resolve()
        .then(step)
        .catch((error: unknown) => {
          failed.push(error);
        });

    await attempt(() => driver?.close());
    let left: Error | undefined;

    if (created) {
      await drop().catch((error: Error) => {
        left = error;
      });
    }

    await attempt(() => admin.close());

    if (!failure && (left ?? failed[0]) !== undefined) {
      throw left ?? failed[0];
    }

    // The failure stays the error and also says which database is left: as
    // a line of a migration's error, and as the outer error of any other.
    if (left && failure!.error instanceof MigrationExecutionError) {
      addErrorNote(failure!.error, left.message.replace(/^symmetria: /, ""));
    } else if (left) {
      throw new Error(left.message, { cause: failure!.error });
    }
  }
};

/** Catalog rows present on one side only, so a refused repair or adoption says what to reconcile. */
const catalogDifferences = (
  expected: Record<string, readonly unknown[]>,
  actual: Record<string, readonly unknown[]>,
): string[] =>
  Object.keys({ ...expected, ...actual })
    .sort()
    .flatMap((section) => {
      const wanted = new Set((expected[section] ?? []).map(canonicalJSON));
      const found = new Set((actual[section] ?? []).map(canonicalJSON));

      return [
        ...[...found]
          .filter((row) => !wanted.has(row))
          .map((row) => {
            const index = JSON.parse(row) as { name?: string; valid?: boolean };

            return section === "indexes" && index.valid === false
              ? `  unexpected invalid index ${index.name} (left by a failed CONCURRENTLY build; DROP INDEX CONCURRENTLY it before retrying): ${row}`
              : `  unexpected ${section}: ${row}`;
          }),
        ...[...wanted]
          .filter((row) => !found.has(row))
          .map((row) => `  missing ${section}: ${row}`),
      ];
    });

const catalogMatches = (expected: unknown, actual: unknown, label: string) => {
  if (canonicalJSON(expected) !== canonicalJSON(actual)) {
    const differences = catalogDifferences(
      expected as Record<string, readonly unknown[]>,
      actual as Record<string, readonly unknown[]>,
    );
    const shown = differences.slice(0, 20);

    throw new Error(
      [
        `symmetria: ${label}: database catalog does not match the verified migration boundary`,
        ...shown,
        ...(differences.length > shown.length
          ? [`  … ${differences.length - shown.length} more`]
          : []),
      ].join("\n"),
    );
  }
};

type BoundaryOptions = ExecutionOptions & {
  execute: QueryExecutor;
  state: MigrationState;
  target: number;
  url: string;
  directory: string;
  metadataSchema?: string;
  metadataTable?: string;
  ignoreTables?: readonly string[];
  unmanaged?: readonly UnmanagedObject[];
  connectionTimeoutMs?: number;
};

/**
 * Reconstruct an older boundary by replaying SQL; no historical snapshots are
 * persisted. The replay builds no unmanaged object, unless a migration with
 * custom SQL does: both catalogs are compared without what the `unmanaged`
 * entries accept.
 */
const readBoundary = async (
  options: BoundaryOptions,
): Promise<{ expected: unknown; actual: unknown }> => {
  const schemaName = String(
    (await executeSQL(options.execute, "SELECT current_schema() AS name"))
      .rows[0]!.name,
  );
  const ignoreTables = undeclaredTables(
    options.ignoreTables,
    options.state.snapshot,
  );
  // Partitions the schema does not declare are data, as in `drift`: the
  // replay has none of them.
  const declaredTables = options.state.snapshot.tables.map(
    (table) => table.name,
  );
  const unmanaged = unmanagedObjects(options.unmanaged);
  const actual = await withoutUnmanaged(
    await readCatalog({
      ...options,
      schemaName,
      ignoreTables,
      declaredTables,
    }),
    unmanaged,
    { execute: options.execute, schemaName },
  );
  const expected = await disposableDatabase(
    options.url,
    schemaName,
    async (driver) => {
      if (options.target >= 0) {
        await migrator({ ...options, driver }).migrate({
          to: options.state.migrations[options.target]!.id,
        });
      }

      return withoutUnmanaged(
        await readCatalog({
          ...options,
          execute: driver.execute,
          schemaName,
          ignoreTables,
          declaredTables,
        }),
        unmanaged,
        { execute: driver.execute, schemaName },
      );
    },
    options,
  );

  return { expected, actual };
};

/** Refuses a database whose catalog is not what the chain up to `target` builds. */
export const verifyBoundary = async (
  options: BoundaryOptions,
): Promise<void> => {
  const { expected, actual } = await readBoundary(options);
  catalogMatches(
    expected,
    actual,
    "schema does not match the adoption/recovery target",
  );
};

/**
 * What the database has more or less than the chain up to `target` builds, one
 * line each; empty when they match. For `drift` on a database that is
 * intentionally behind the latest snapshot.
 */
export const boundaryDifferences = async (
  options: BoundaryOptions,
): Promise<string[]> => {
  const { expected, actual } = await readBoundary(options);

  return canonicalJSON(expected) === canonicalJSON(actual)
    ? []
    : catalogDifferences(
        expected as Record<string, readonly unknown[]>,
        actual as Record<string, readonly unknown[]>,
      ).map((line) => line.trim());
};

/** Exercise fresh installation, populated upgrades, rollback and reapplication on real PostgreSQL. */
export const verifyMigrations = async (
  options: VerifyOptions,
): Promise<{ migrations: string[]; verified: true }> => {
  const state = await loadMigrationState(options.directory);
  const schemaName = options.schemaName ?? "public";
  const ignoreTables = undeclaredTables(options.ignoreTables, state.snapshot);

  const assertLatest = async (driver: Driver) => {
    const findings = await detectDrift({
      ...options,
      execute: driver.execute,
      snapshot: state.snapshot,
      schemaName,
    });

    if (findings.length) {
      throw new Error(
        `symmetria: verified SQL differs from the latest snapshot\n${formatDriftFindings(findings)}`,
      );
    }
  };

  await disposableDatabase(
    options.url,
    schemaName,
    async (driver) => {
      await migrator({ ...options, driver }).migrate();
      await assertLatest(driver);
    },
    options,
  );
  await disposableDatabase(
    options.url,
    schemaName,
    async (driver) => {
      const runner = migrator({ ...options, driver });

      const catalog = () =>
        readCatalog({
          ...options,
          execute: driver.execute,
          schemaName,
          ignoreTables,
        });

      for (const migration of state.migrations) {
        const before = await catalog();
        const up: VerificationContext = {
          driver,
          migration: migration.id,
          phase: "up",
        };
        await options.beforeMigration?.(up);
        await runner.migrate({ to: migration.id });
        const after = await catalog();
        await options.afterMigration?.(up);
        const down: VerificationContext = { ...up, phase: "down" };
        await options.beforeMigration?.(down);
        await runner.rollback();
        catalogMatches(before, await catalog(), `rollback of ${migration.id}`);
        await options.afterMigration?.(down);
        const reapply: VerificationContext = { ...up, phase: "reapply" };
        await options.beforeMigration?.(reapply);
        await runner.migrate({ to: migration.id });
        catalogMatches(
          after,
          await catalog(),
          `reapplication of ${migration.id}`,
        );
        await options.afterMigration?.(reapply);
      }

      await assertLatest(driver);
    },
    options,
  );

  return {
    migrations: state.migrations.map((migration) => migration.id),
    verified: true,
  };
};
