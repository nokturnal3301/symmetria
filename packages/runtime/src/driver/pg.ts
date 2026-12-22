/**
 * `symmetria/pg`: PostgreSQL adapter built on node-postgres pools.
 */
import { isDate } from "node:util/types";
import { Pool, types, type PoolConfig, type QueryResult } from "pg";
import type { CompiledQuery, ExecutionResult } from "../query/plan/types";
import type { QueryProfiler } from "../observability/profiling";
import { timestampFromText } from "../query/codecs";
import { postgresParameters } from "./parameters";
import {
  isConnectionError,
  refuseRolledBackCommit,
  sqlState,
  unanswered,
} from "./errors";
import {
  createPostgresDriver,
  type PostgresDriver,
  type PostgresConnection,
} from "./pool";

/**
 * node-postgres pool options (`pg.PoolConfig` without `types`, which the
 * adapter sets), declared here so the published types need no `@types/pg`.
 * Callback options receive node-postgres objects.
 */
export type PostgresOptions = {
  /** The connection URL: `postgres://user:password@host:5432/database`. */
  readonly url?: string | undefined;
  /**
   * A profiler made with `createProfiler()`, which then records this pool's
   * queries.
   */
  readonly profiler?: QueryProfiler | undefined;
  /**
   * Send reads and writes as named prepared statements, which PostgreSQL
   * parses once per connection instead of on every call. Off unless set:
   * a connection pooler in transaction mode needs its own support for them.
   */
  readonly prepare?: boolean | undefined;
  /** node-postgres's own name for `url`. */
  readonly connectionString?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly user?: string | undefined;
  readonly password?: string | (() => string | Promise<string>) | undefined;
  readonly database?: string | undefined;
  /** `true` or Node.js `tls.ConnectionOptions`. */
  readonly ssl?: boolean | object | undefined;
  readonly sslnegotiation?: "postgres" | "direct" | undefined;
  readonly enableChannelBinding?: boolean | undefined;
  /** The most connections the pool opens. */
  readonly max?: number | undefined;
  readonly min?: number | undefined;
  readonly idleTimeoutMillis?: number | null | undefined;
  /**
   * How long a query may wait for a connection before it fails, in
   * milliseconds.
   */
  readonly connectionTimeoutMillis?: number | undefined;
  readonly maxUses?: number | undefined;
  readonly maxLifetimeSeconds?: number | undefined;
  readonly allowExitOnIdle?: boolean | undefined;
  readonly keepAlive?: boolean | undefined;
  readonly keepAliveInitialDelayMillis?: number | undefined;
  /**
   * PostgreSQL ends a statement that runs longer than this, in milliseconds.
   */
  readonly statement_timeout?: false | number | undefined;
  readonly query_timeout?: number | undefined;
  readonly lock_timeout?: number | undefined;
  readonly idle_in_transaction_session_timeout?: number | undefined;
  readonly application_name?: string | undefined;
  readonly fallback_application_name?: string | undefined;
  readonly options?: string | undefined;
  readonly client_encoding?: string | undefined;
  readonly pipeline?: boolean | undefined;
  readonly log?: ((...messages: unknown[]) => void) | undefined;
  readonly Promise?: PromiseConstructorLike | undefined;
  /** A socket factory: `() => stream.Duplex`. */
  readonly stream?: (() => unknown) | undefined;
  /** A `pg.Client` subclass. */
  readonly Client?: (new () => object) | undefined;
  /** Receives each new `pg.PoolClient`. */
  readonly onConnect?: ((client: never) => void | Promise<void>) | undefined;
  readonly verify?:
    | ((client: never, done: (error?: Error) => void) => void)
    | undefined;
};
export type { PostgresDriver } from "./pool";

/** `2024-01-31 12:00:00.123` (also BC) as UTC; infinity stays text for the codec to report. */
const utcTimestamp = (value: string): Date | string =>
  timestampFromText(value) ?? value;

// Per-pool parsers preserve integer precision without changing pg's global state.
const parsers: NonNullable<PoolConfig["types"]> = {
  getTypeParser: (oid: number, format) => {
    if (oid === 20 && format !== "binary") {
      return BigInt;
    }

    // timestamp without time zone is UTC, as Bun.SQL reads it.
    if (oid === 1114 && format !== "binary") {
      return utcTimestamp;
    }

    if (oid === 1115 && format !== "binary") {
      const parseArray = types.getTypeParser(
        1009 as Parameters<typeof types.getTypeParser>[0],
        "text",
      ) as (value: string) => (string | null | unknown[])[];

      // An array of more dimensions keeps its nested arrays, which the
      // column's codec refuses by name.
      return (value: string) =>
        parseArray(value).map((entry) =>
          entry === null || Array.isArray(entry) ? entry : utcTimestamp(entry),
        );
    }

    // date and interval stay text so both drivers agree; symmetria's codecs
    // keep `YYYY-MM-DD` and PostgreSQL's interval form.
    if ((oid === 1082 || oid === 1186) && format !== "binary") {
      return (value: string) => value;
    }

    if (
      (oid === 1231 || oid === 1003 || oid === 1182 || oid === 1187) &&
      format !== "binary"
    ) {
      return types.getTypeParser(
        1009 as Parameters<typeof types.getTypeParser>[0],
        "text",
      );
    }

    return types.getTypeParser(
      oid as Parameters<typeof types.getTypeParser>[0],
      format,
    );
  },
};

/** Statements worth preparing: one SELECT or write, not DDL, cursors or transaction control. */
const PREPARABLE = /^(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b/;
const PREPARED_LIMIT = 500;
/**
 * How many given-up names the pool lists for the connections that have not
 * closed them yet. A connection further behind than the list is long
 * compares the names it has prepared with the ones in use instead.
 */
const RETIRED_WINDOW = 1024;

/**
 * The part of a node-postgres client that closes a prepared statement: its
 * connection writes the protocol's Close message, and `parsedStatements` is
 * where node-postgres keeps the names the server has parsed. Neither is
 * documented, so both are looked for (see `wireOf`).
 */
type Wire = {
  readonly close: (message: { type: "S"; name: string }) => void;
  readonly parsedStatements: Record<string, unknown>;
};

/** What the adapter knows about one connection's prepared statements. */
type Session = {
  readonly wire: Wire | undefined;
  /** How many of the pool's given-up names this connection has dealt with. */
  retired: number;
};

const wireOf = (client: object): Wire | undefined => {
  const wire = (client as { connection?: Partial<Wire> | null }).connection;

  return typeof wire?.close === "function" &&
    typeof wire.parsedStatements === "object" &&
    wire.parsedStatements !== null
    ? (wire as Wire)
    : undefined;
};

/**
 * Whether a text sent without values can be a named statement. Without
 * values node-postgres uses the simple protocol, which also takes several
 * commands in one text, where a prepared statement takes one; and a text
 * that reads a parameter it was given no value for is refused there by the
 * statement's own error, not by a protocol error on the bind. A text is
 * surely neither when it holds no `;` and no `$1`, wherever they stand (a
 * quoted one only keeps its statement unnamed).
 */
const nameableWithoutValues = (sql: string): boolean =>
  !sql.includes(";") && !/\$\d/.test(sql);

/**
 * A parameter node-postgres sends as JSON text: an object that is not bytes,
 * a Date or an array, and does not convert itself with `toPostgres()`.
 */
const sentAsJson = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  !ArrayBuffer.isView(value) &&
  !Array.isArray(value) &&
  !isDate(value) &&
  typeof (value as { toPostgres?: unknown }).toPostgres !== "function";

/**
 * The values of a named statement with their JSON text made here.
 * node-postgres makes that text only while it binds, when the statement is
 * already on its way: a value JSON cannot hold (a BigInt inside, a circular
 * reference, a `toJSON()` that throws) fails there, and node-postgres then
 * closes the statement on the server while it goes on counting the name as
 * prepared. Made here, the same text fails before anything is sent.
 */
const withJsonText = (values: unknown[]): unknown[] =>
  values.some(sentAsJson)
    ? values.map((value) => (sentAsJson(value) ? JSON.stringify(value) : value))
    : values;

/**
 * A failure that leaves the client unusable: the connection was lost or the
 * server ended the session, or node-postgres failed without a SQLSTATE, so not
 * because of a statement. Ordinary SQL errors and Symmetria's own parameter
 * errors keep their healthy connection.
 */
const brokenConnection = (error: unknown): boolean =>
  isConnectionError(error) || unanswered(error);

/**
 * A PostgreSQL connection pool on node-postgres, for Node.js and Bun; the
 * application installs the `pg` package. Takes a URL or the pool's options.
 * Pass it to `createDatabase()`; `db.$close()` closes it.
 *
 * @example
 * import { postgres } from "symmetria/pg";
 * const driver = postgres({ url: process.env.DATABASE_URL!, max: 10 });
 * const db = createDatabase({ schema: appSchema, driver });
 */
export const postgres = (
  connection: string | PostgresOptions,
): PostgresDriver => {
  const { profiler, url, prepare, ...options } =
    typeof connection === "string" ? { url: connection } : connection;
  const config = {
    ...options,
    ...(url ? { connectionString: url } : {}),
    types: parsers,
  } as PoolConfig;

  const pool = new Pool(config);
  pool.on("error", () => {});
  // The parsers read PostgreSQL's default output forms. A database or role
  // may set others: DateStyle `SQL, DMY` prints 05/03/2024, which would read
  // as the wrong day or not at all; IntervalStyle changes an interval's text;
  // `bytea_output = escape` is not the hex form; `extra_float_digits = 0`
  // prints a double short of its last digits. Every new connection asks for
  // the defaults first. The statement is queued ahead of the first query; it
  // only fails with its connection, which the query behind it then reports.
  pool.on("connect", (client) => {
    client
      .query(
        "SET DateStyle TO ISO; SET IntervalStyle TO postgres; SET bytea_output TO hex; SET extra_float_digits TO 1",
      )
      .catch(() => {});
  });

  let cancellation: Pool | undefined;

  // One name per statement text, shared by the pool's connections; each
  // connection prepares a name the first time it runs it. At most
  // PREPARED_LIMIT texts have a name at a time, so a connection holds no
  // more prepared statements than that. When they are all taken, a text
  // new to the pool is sent unnamed and remembered (`candidates`); when it
  // comes again it takes the name of a text that has not run since the
  // texts were last gone through (`used`), oldest first. So one-off texts
  // (IN lists and literal LIMITs of every length, OFFSET pages) cost what
  // an unnamed statement costs, and a statement that runs again and again
  // is prepared from its second run, whatever came before it.
  const statementNames = new Map<string, { name: string; used: boolean }>();
  const candidates = new Set<string>();
  let statementOrdinal = 0;
  // The names given up, oldest first, for each connection to close where it
  // prepared them; `retiredBefore` counts those no longer listed.
  const retired: string[] = [];
  let retiredBefore = 0;
  // Whether every client so far can close a statement (see `Wire`). A pool
  // of clients that cannot gives no name up: texts beyond the limit are
  // sent unnamed there, as they were before names were given up at all.
  let closes = true;
  const sessions = new WeakMap<object, Session>();

  const retire = (name: string) => {
    retired.push(name);

    if (retired.length > 2 * RETIRED_WINDOW) {
      retired.splice(0, RETIRED_WINDOW);
      retiredBefore += RETIRED_WINDOW;
    }
  };

  /** Gives up the name of the oldest text that has not run since it was last passed over. */
  const makeRoom = () => {
    // A Map lists its entries oldest first, and one set again while it is
    // gone through comes up last: a text that ran is kept for another round.
    for (const [sql, entry] of statementNames) {
      statementNames.delete(sql);

      if (!entry.used) {
        retire(entry.name);

        return;
      }

      entry.used = false;
      statementNames.set(sql, entry);
    }
  };

  /** Whether a text that found every name taken has been sent before; remembers it if not. */
  const seenBefore = (sql: string): boolean => {
    if (candidates.delete(sql)) {
      return true;
    }

    if (candidates.size >= PREPARED_LIMIT) {
      // A Set lists its values oldest first.
      for (const oldest of candidates) {
        candidates.delete(oldest);
        break;
      }
    }

    candidates.add(sql);

    return false;
  };

  const statementName = (sql: string): string | undefined => {
    if (!prepare || !PREPARABLE.test(sql)) {
      return undefined;
    }

    const known = statementNames.get(sql);

    if (known) {
      known.used = true;

      return known.name;
    }

    if (statementNames.size >= PREPARED_LIMIT) {
      if (!closes || !seenBefore(sql)) {
        return undefined;
      }

      makeRoom();
    }

    const name = `symmetria_${statementOrdinal++}`;

    statementNames.set(sql, { name, used: false });

    return name;
  };

  const sessionOf = (client: object): Session => {
    let session = sessions.get(client);

    if (!session) {
      const wire = wireOf(client);

      closes &&= wire !== undefined;
      // A new connection has prepared nothing: the names given up so far
      // are not its concern.
      session = { wire, retired: retiredBefore + retired.length };
      sessions.set(client, session);
    }

    return session;
  };

  /**
   * Closes on one connection the statements whose names the pool has given
   * up since the connection last did so. The protocol's Close message is
   * written ahead of the statement about to be sent and is answered with
   * it: no round trip of its own, and unlike `DEALLOCATE` it is taken
   * inside a failed transaction too. A connection's statements are sent
   * one at a time (the pool gives a connection to one statement, and
   * `serial.ts` orders those of a transaction or session), so none that
   * uses a name is still held back by node-postgres when the name is closed.
   */
  const closeRetired = (session: Session) => {
    const total = retiredBefore + retired.length;

    if (session.retired === total) {
      return;
    }

    const { wire } = session;

    if (wire) {
      const { parsedStatements } = wire;
      const close = (name: string) => {
        if (name in parsedStatements) {
          wire.close({ type: "S", name });
          delete parsedStatements[name];
        }
      };

      if (session.retired >= retiredBefore) {
        for (
          let index = session.retired - retiredBefore;
          index < retired.length;
          index += 1
        ) {
          close(retired[index]!);
        }
      } else {
        const current = new Set<string>();

        for (const entry of statementNames.values()) {
          current.add(entry.name);
        }

        for (const name of Object.keys(parsedStatements)) {
          if (name.startsWith("symmetria_") && !current.has(name)) {
            close(name);
          }
        }
      }
    }

    session.retired = total;
  };
  // A column a statement reads changed its type since the connection
  // prepared it. node-postgres would keep sending the stale name on that
  // connection, and every connection that prepared it would fail the same
  // way: the text gets a new name, which each connection prepares afresh.
  // The first connection to fail moves the text on; calls in flight on the
  // others fail with the old name after that, and are stale all the same.
  const staleStatement = (
    error: unknown,
    sql: string,
    name: string,
  ): boolean => {
    if (
      sqlState(error) !== "0A000" ||
      !/cached plan must not change result type/.test(
        error instanceof Error ? error.message : String(error),
      )
    ) {
      return false;
    }

    if (statementNames.get(sql)?.name === name) {
      statementNames.delete(sql);
      // The other connections that prepared the old name close it too.
      retire(name);
    }

    return true;
  };

  const result = (value: QueryResult | QueryResult[]): ExecutionResult => {
    if (Array.isArray(value)) {
      return {
        rows: value.flatMap((entry) => entry.rows),
        affectedRows: value.reduce(
          (count, entry) => count + (entry.rowCount ?? entry.rows.length),
          0,
        ),
      };
    }

    return {
      rows: value.rows,
      affectedRows: value.rowCount ?? value.rows.length,
    };
  };

  const connect = async (): Promise<PostgresConnection> => {
    const client = await pool.connect();
    let released = false;
    let failure: Error | undefined;
    // Set when a statement failed with something that is not the server's
    // answer: node-postgres gave up on its own (a value it could not convert
    // while binding, `query_timeout`). The server may not have got the
    // statement, may be running it still or may have run it, BEGIN and COMMIT
    // included, so nobody knows whether the session is inside a transaction;
    // and node-postgres may count a name as prepared that the server no
    // longer holds, and would bind to the missing statement from then on.
    // The connection sends the rest of its statements unnamed and is closed
    // when released.
    let unsynced: Error | undefined;

    // A server that ends the session reports why (57P01, 25P03), and the
    // closed socket follows as "Connection terminated unexpectedly": the
    // first error is the one that says what happened.
    const onError = (error: Error) => {
      failure ??= error;
    };

    client.on("error", onError);

    const release = (error?: Error | true) => {
      if (!released) {
        released = true;
        client.removeListener("error", onError);
        client.release(error ?? failure ?? unsynced);
      }
    };

    // Only a pool that prepares statements keeps track of them.
    const session = prepare ? sessionOf(client) : undefined;

    /** Sends a statement, named or not; see `unsynced`. */
    const send = (
      statement: string | { name: string; text: string; values: unknown[] },
      values?: unknown[],
    ): Promise<QueryResult | QueryResult[]> =>
      client.query(statement, values).catch((error: unknown) => {
        if (!sqlState(error)) {
          unsynced ??=
            error instanceof Error ? error : new Error(String(error));
        }

        throw error;
      });

    return {
      execute: async (query) => {
        if (failure) {
          throw failure;
        }

        const values = postgresParameters(query.parameters, true);
        // A statement without values is named too when it is surely one
        // command; any other goes by the simple protocol as before.
        const name =
          !unsynced && (values.length || nameableWithoutValues(query.sql))
            ? statementName(query.sql)
            : undefined;

        if (!name) {
          const answer = await send(query.sql, values);

          refuseRolledBackCommit(query.sql, (answer as QueryResult).command);

          return result(answer);
        }

        const bound = withJsonText(values);

        if (session) {
          closeRetired(session);
        }

        try {
          return result(await send({ name, text: query.sql, values: bound }));
        } catch (error) {
          if (!staleStatement(error, query.sql, name)) {
            throw error;
          }

          // Inside a transaction the error has aborted it: the server
          // refuses this too (25P02), the error stands, and the old statement
          // is closed ahead of the connection's next named statement (see
          // `closeRetired`), or with the connection.
          const aborted = await send(`DEALLOCATE "${name}"`).then(
            () => false,
            (refusal: unknown) => sqlState(refusal) === "25P02",
          );

          if (aborted) {
            throw error;
          }

          // Outside a transaction the failed statement did nothing: it runs
          // once more, under the text's new name.
          const renamed = statementName(query.sql);

          return result(
            await (renamed
              ? send({ name: renamed, text: query.sql, values: bound })
              : send(query.sql, bound)),
          );
        }
      },
      release,
      // node-postgres closes a client released with `true`.
      discard: async () => release(true),
    };
  };

  return createPostgresDriver(
    {
      execute: async (query: CompiledQuery) => {
        const connection = await connect();

        try {
          return await connection.execute(query);
        } catch (error) {
          // A client killed mid-query may not have noticed its closed socket
          // yet; returned to the pool, it would fail the next query.
          if (brokenConnection(error)) {
            connection.release(
              error instanceof Error ? error : new Error(String(error)),
            );
          }

          throw error;
        } finally {
          connection.release();
        }
      },
      connect,
      cancel: async (pid) => {
        cancellation ??= new Pool({ ...config, max: 1 }).on("error", () => {});
        await cancellation.query("SELECT pg_cancel_backend($1)", [pid]);
      },
      close: async () => {
        try {
          await pool.end();
        } finally {
          await cancellation?.end();
        }
      },
      max: pool.options.max,
    },
    profiler,
  );
};
