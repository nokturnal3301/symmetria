import { randomUUID } from "node:crypto";
import { createDatabase, type SchemaSnapshot } from "symmetria";
import {
  postgres,
  type SCHEMA_BIND,
  type BindableSchema,
  type PostgresDriver,
} from "symmetria/driver";
import { createSchemaSQL } from "./migrations/diff";
import { extensionStatements } from "./migrations/ddl";
import {
  credentialsSpilled,
  parsePostgresUrl,
  SPILLED_ADVICE,
  trimUrl,
  urlText,
} from "./connection-url";

export type TestDatabaseOptions<Model> = {
  /** PostgreSQL connection URL; the test schema is created inside this database. */
  readonly url: string;
  /** What `schema()` returned: its tables are created in the test schema. */
  readonly schema: Model;
  /** Prefix of the generated schema name (default "symmetria_test"). */
  readonly prefix?: string;
  /** Pool size for the test driver (default 4). */
  readonly max?: number;
  /** Adapter used by both the administration and isolated-schema pools. */
  readonly driver?: (options: { url: string; max: number }) => PostgresDriver;
  /**
   * Schemas appended to the test schema on the search_path, for example `["public"]`
   * when the tables use types from an extension installed there.
   */
  readonly searchPath?: readonly string[];
};

export type TestDatabase<Model extends BindableSchema> = {
  /**
   * The schema bound to the test pool: what `createDatabase()` would return.
   */
  readonly database: ReturnType<Model[typeof SCHEMA_BIND]>;
  /** The test pool itself. */
  readonly driver: PostgresDriver;
  /** The isolated PostgreSQL schema that holds the tables. */
  readonly namespace: string;
  /**
   * Close the pool and drop the schema with everything in it. Called inside
   * a session or transaction of `driver`, it is refused and changes nothing;
   * call it again after that session or transaction has ended.
   */
  readonly close: () => Promise<void>;
};

/**
 * The driver's answer to a close() called inside one of its own sessions or
 * transactions, which would wait for itself: the pool stays open.
 */
const REFUSED_CLOSE =
  /^symmetria: close\(\) was called inside a \w+\(\) of the same driver/;

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : ((result as { rows?: Record<string, unknown>[] }).rows ?? []);

/**
 * The extensions a schema needs (`vector`, `pg_search`), installed once for
 * the database where they are missing, and the schemas their types and
 * operators live in, which the test schema's search_path must name.
 */
const installExtensions = async (
  execute: (sql: string, parameters?: unknown[]) => Promise<unknown>,
  declared: readonly string[],
  /**
   * Extensions the schema does not name and its column types point to. A
   * column of the type `vector` may be the schema's own type of that name
   * (a domain, a composite): where the database has such a type, an
   * extension that cannot be created is not asked for.
   */
  implied: readonly string[] = [],
): Promise<readonly string[]> => {
  const schemas: string[] = [];

  for (const { name, sql } of extensionStatements([...declared, ...implied])) {
    const located = async () =>
      rowsOf(
        await execute(
          `SELECT n.nspname AS home,
             ARRAY(SELECT m.nspname::text FROM pg_depend d JOIN pg_namespace m ON m.oid = d.objid
                   WHERE d.classid = 'pg_namespace'::regclass AND d.refclassid = 'pg_extension'::regclass
                     AND d.refobjid = e.oid AND d.deptype = 'e' ORDER BY m.nspname) AS members
           FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
           WHERE e.extname = $1`,
          [name],
        ),
      )[0] as { home: string; members: string[] | string } | undefined;
    let found = await located();

    if (!found) {
      try {
        // A test schema is dropped, an extension is shared with the next test.
        await execute(sql);
      } catch (error) {
        // Another test may have created it at the same moment.
        found = await located();

        if (
          !found &&
          !declared.includes(name) &&
          !(name === "vector" && declared.includes("pg_search")) &&
          rowsOf(
            await execute(
              "SELECT 1 FROM pg_type WHERE typname = ANY($1::text[]) LIMIT 1",
              [name === "vector" ? ["vector", "halfvec"] : [name]],
            ),
          ).length
        ) {
          continue;
        }

        if (!found) {
          throw new Error(
            `symmetria: the test database needs the "${name}" extension and could not create it (${error instanceof Error ? error.message : String(error)}); install it, or use a role that may`,
            { cause: error },
          );
        }
      }

      found ??= await located();
    }

    if (found) {
      const members = Array.isArray(found.members)
        ? found.members
        : // node-postgres and Bun.SQL both read name[] as an array; text is a fallback.
          String(found.members)
            .replace(/^\{|\}$/g, "")
            .split(",");

      schemas.push(
        found.home,
        ...members.filter((member) => member && member !== "pg_catalog"),
      );
    }
  }

  return schemas.filter(
    (schema) => schema !== "pg_catalog" && /^[a-z_][a-z0-9_]*$/.test(schema),
  );
};

/**
 * An isolated PostgreSQL schema per call: created from the declaration, bound to a
 * fresh pool whose search_path points at it, and dropped on close(). The
 * extensions the declaration needs are installed when missing, and their
 * schemas follow the test schema on the search_path.
 *
 * @example
 * import { testDatabase } from "symmetria-kit/testing";
 * const fixture = await testDatabase({ url: process.env.TEST_DATABASE_URL!, schema: appSchema });
 * await fixture.database.users.insert({ email: "ada@x.io", name: "Ada" });
 * await fixture.close();
 */
export const testDatabase = async <
  Model extends BindableSchema & { readonly $snapshot: () => SchemaSnapshot },
>(
  options: TestDatabaseOptions<Model>,
): Promise<TestDatabase<Model>> => {
  const namespace = `${options.prefix ?? "symmetria_test"}_${randomUUID().replaceAll("-", "")}`;

  if (!/^[a-z_][a-z0-9_]*$/.test(namespace) || namespace.length > 63) {
    throw new Error("symmetria: test schema prefix must be a short identifier");
  }

  // Everything that can be refused is checked before anything is created.
  for (const schemaName of options.searchPath ?? []) {
    if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
      throw new Error("symmetria: search_path entries must be identifiers");
    }
  }

  // node-postgres reads text that is no URL against postgres://base and
  // then reports the host "base"; text with the `postgres://` forgotten
  // (`host:5432/db`, `user:password@host/db`) parses as a URL whose scheme is
  // `host:` or `user:`, leaves it without a host, and it connects to
  // localhost, the wrong server. The message leaves the value out: it can
  // hold a password.
  // White space around it is dropped (a line break after an environment
  // variable's value), and a URL with an `@` after its host is refused: its
  // password ended the host early, and the driver would go to a host named
  // like the user.
  const address =
    typeof options.url === "string" ? trimUrl(options.url) : undefined;
  const connection =
    address === undefined ? undefined : parsePostgresUrl(address);

  if (address === undefined || !connection) {
    throw new Error(
      "symmetria: invalid test database URL: expected postgres://user:password@host:5432/database",
    );
  }

  if (credentialsSpilled(connection)) {
    throw new Error(`symmetria: invalid test database URL: ${SPILLED_ADVICE}`);
  }

  const snapshot = options.schema.$snapshot();
  const statements = createSchemaSQL(snapshot);
  const connect = options.driver ?? postgres;
  const admin = connect({ url: address, max: 1 });

  const adminSQL = (sql: string, parameters: unknown[] = []) =>
    admin.execute({ sql, parameters });

  let created = false;
  let driver: PostgresDriver | undefined;
  let database: TestDatabase<Model>["database"];

  try {
    await adminSQL(`CREATE SCHEMA "${namespace}"`);
    created = true;
    // The snapshot names `vector` for a search by meaning or with the
    // `extensions` option; a plain vector column needs it as much.
    const vectors = snapshot.tables.some((table) =>
      table.columns.some((column) =>
        /^(?:vector|halfvec)\b/.test(column.sqlType),
      ),
    );
    const extensionSchemas = await installExtensions(
      adminSQL,
      snapshot.extensions ?? [],
      vectors ? ["vector"] : [],
    );
    // Start-up settings the caller put in the URL (`-c TimeZone=…`,
    // `-c statement_timeout=…`) stay, as they are written: a value may hold
    // an escaped space. PostgreSQL applies them in order, so the test
    // schema's search_path, written last, is the one in force even when
    // theirs name one too.
    const given = connection.url.searchParams.getAll("options").at(-1);
    connection.url.searchParams.set(
      "options",
      `${given ? `${given} ` : ""}-c search_path=${[
        ...new Set([
          namespace,
          ...(options.searchPath ?? []),
          ...extensionSchemas,
        ]),
      ].join(",")}`,
    );
    driver = connect({
      url: urlText(connection),
      max: options.max ?? 4,
    });

    for (const statement of statements) {
      await driver.execute(statement);
    }

    database = createDatabase({ schema: options.schema, driver });
  } catch (error) {
    // Nothing is left behind, and no open pool keeps the process alive; a
    // failing cleanup step does not hide the error or skip the next step.
    await driver?.close().catch(() => {});

    if (created) {
      await adminSQL(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`).catch(
        () => {},
      );
    }

    await admin.close().catch(() => {});
    throw error;
  }

  const pool = driver;
  let closing: Promise<void> | undefined;

  return Object.freeze({
    database,
    driver: pool,
    namespace,
    close: () =>
      (closing ??= (async () => {
        let refused = false;

        try {
          await pool.close();
        } catch (error) {
          // The driver refuses a close called inside one of its own sessions
          // or transactions and stays open. The schema is still in use then:
          // nothing is dropped, and the next close() starts over, so that
          // one made after the session has ended works.
          refused = error instanceof Error && REFUSED_CLOSE.test(error.message);

          if (refused) {
            closing = undefined;
          }

          throw error;
        } finally {
          if (!refused) {
            try {
              await adminSQL(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
            } finally {
              await admin.close();
            }
          }
        }
      })()),
  });
};
