/**
 * The migrator: applies and rolls back migrations against a database, tracking status in the migrations table.
 */
import { setTimeout as delay } from "node:timers/promises";
import { quoteIdentifier } from "symmetria/internal";
import { databaseError, sqlState, type QueryExecutor } from "symmetria";
import type { Driver } from "symmetria/driver";
import {
  checksumMatches,
  loadMigrationState,
  missingMigration,
  type Migration,
  type MigrationState,
} from "./files";
import { detectDrift, formatDriftFindings, unmanagedHint } from "./drift";
import {
  emptySnapshot,
  snapshotHash,
  type MigrationSnapshot,
} from "./snapshot";
import {
  addErrorNote,
  applyStatements,
  MigrationExecutionError,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  executeSQL,
  executionPlan,
  migrationLockHolder,
  reason,
  waitsWithoutBlocking,
  withMigrationConnection,
  type ExecutionOptions,
  type MigrationConnection,
  type ExecutionStep,
} from "./execution";
import { verifyBoundary } from "./verify";
import type { UnmanagedObject } from "./unmanaged";

export type MigratorOptions = ExecutionOptions & {
  driver: Driver;
  directory: string;
  metadataSchema?: string;
  metadataTable?: string;
  /** Administrative URL used only to create disposable databases for historical verification. */
  verificationDatabaseUrl?: string;
  /** Undeclared tables that adoption and repair leave out of their schema comparison. */
  ignoreTables?: readonly string[];
  /**
   * Objects the schema cannot declare that adoption and repair accept in the
   * database (see UnmanagedObject); migrate and rollback never touch them.
   */
  unmanaged?: readonly UnmanagedObject[];
  /** Milliseconds the verification server may take to accept a connection. */
  connectionTimeoutMs?: number;
};
export type MigrationStatus = {
  id: string;
  status: "applied" | "pending" | "incomplete";
  appliedAt?: Date;
  direction?: "up" | "down";
  statement?: number;
  error?: string;
  /**
   * An incomplete migration while another session holds the migration lock:
   * it is still running there (or being repaired), so it needs no repair yet.
   */
  running?: true;
};
type HistoryEntry = {
  id: string;
  checksum: string;
  snapshotHash: string;
  appliedAt: Date;
  state: "applied" | "incomplete";
  direction: "up" | "down";
  statement: number;
  error?: string;
};

/** Journal columns added after the first release; older journals gain them once. */
const JOURNAL_COLUMNS: Readonly<Record<string, string>> = {
  state: "text NOT NULL DEFAULT 'applied'",
  direction: "text NOT NULL DEFAULT 'up'",
  statement: "integer NOT NULL DEFAULT 0",
  error: "text",
};
/** How long status waits for a lock on the journal before reporting it as busy. */
const STATUS_LOCK_TIMEOUT_MS = 2000;
/**
 * How long a failed `transaction: "none"` migration waits for a fresh
 * connection to record its error when its own session was lost.
 */
const JOURNAL_FALLBACK_TIMEOUT_MS = 10000;
/**
 * A new connection refused or never opened (no server, or one that refuses
 * sessions): unlike a pooled connection lost with the session, trying again
 * soon does not help.
 */
export const REFUSED_STATES = new Set(["08001", "08004", "57P03", "53300"]);

/**
 * A snapshot without the embedding records of its searches: what a snapshot
 * saved before those records holds, and all a database can show, as no SQL
 * tells a record.
 */
const withoutEmbeddingRecords = (
  snapshot: MigrationSnapshot,
): MigrationSnapshot => ({
  ...snapshot,
  tables: snapshot.tables.map((table) => ({
    ...table,
    columns: table.columns.map(({ embedding: _record, ...column }) => column),
  })),
});

/**
 * The journal records a migration where the local chain has another one, or
 * none. Three histories lead here, and the message tells them apart by what
 * the local chain holds: a chain squashed or rewritten since the database
 * applied it (adopt records the new one, after checking the schema), a
 * migration applied from another branch whose files are not here (get them),
 * or a chain reordered by a merge (give the new migration a later ID).
 */
const historyMismatch = (
  id: string,
  position: number,
  migrations: readonly Migration[],
): Error => {
  // Every earlier journal entry matched its local migration, so the ID can
  // only be found further on in the local chain.
  const local = migrations.findIndex((migration) => migration.id === id);
  const here = migrations[position]?.id;
  const applied = `the database applied it as migration ${position + 1}`;
  const adopt =
    "run adopt (`symmetria adopt`, adopt() in the API): it checks that the database schema matches the local chain, then records that chain as applied";
  const [found, advice] =
    local >= 0
      ? [
          `${applied}, where the local chain has "${here}"; locally it comes later, as migration ${local + 1}`,
          `"${here}" was added before a migration that is already applied (two branches merged, or a directory renamed): give it an ID after the applied ones. If the history was rewritten on purpose, ${adopt}`,
        ]
      : [
          here === undefined
            ? `${applied}, and the local chain has ${migrations.length === 1 ? "one migration" : `${migrations.length} migrations`}, none with that ID`
            : `${applied}, where the local chain has "${here}", and no local migration has that ID`,
          `If the local history was squashed or rewritten, ${adopt}. If the migration was applied from another branch, get its files here instead; and if this is another project's database, check the database URL and the migrations directory`,
        ];

  return new Error(
    `symmetria: applied migration "${id}" is missing or out of order in the local chain: ${found}. ${advice}`,
  );
};

/**
 * PostgreSQL's "it already exists" errors for what a migration creates: a
 * table or index (42P07), a type, constraint, trigger or extension object
 * (42710), a schema (42P06), a column (42701), a function (42723).
 */
const DUPLICATE_OBJECT_STATES = new Set([
  "42P07",
  "42710",
  "42P06",
  "42701",
  "42723",
]);

const EXISTING_SCHEMA_NOTE =
  "The database already holds what this migration creates, and its journal records no applied migration: the schema was built outside these migrations (an existing database, another tool, or a journal that was dropped). Compare it with the chain first (`symmetria drift`), then record the chain as applied instead of running it (`symmetria adopt`, adopt() in the API).";

const idList = (ids: readonly string[]): string =>
  ids.map((id) => `"${id}"`).join(", ");

/** What the run had committed before a failure, as a sentence after a note; empty when nothing. */
const completedNote = (
  direction: "up" | "down",
  completed: readonly string[],
): string =>
  completed.length
    ? ` ${direction === "up" ? "Applied" : "Reverted"} earlier in this run, in transactions that had committed, and kept: ${idList(completed)}.`
    : "";

/**
 * What a failed transaction of a run undid: the failing migration, and the
 * migrations that shared its transaction (a batch), which are pending again
 * (or still applied, for a rollback).
 */
const failedGroupNote = (
  direction: "up" | "down",
  rolledBack: readonly string[],
  completed: readonly string[],
): string => {
  const others = rolledBack.slice(0, -1);
  const failed = rolledBack.at(-1)!;
  const undone = others.length
    ? `PostgreSQL rolled back the whole transaction, which also held ${idList(others)} (migrations of one batch share a transaction): ${
        direction === "up"
          ? `${others.length === 1 ? "it is" : "they are"} pending again, and nothing of "${failed}" is applied`
          : `${others.length === 1 ? "it is" : "they are"} still applied, and nothing of "${failed}" is reverted`
      }.`
    : `PostgreSQL rolled back the transaction of "${failed}": nothing of it is ${direction === "up" ? "applied" : "reverted"}.`;

  return `${undone}${
    completed.length
      ? completedNote(direction, completed)
      : " The schema and data are as they were before the command."
  }`;
};

/** Names the migrations whose identical schema hash makes a baseline ambiguous. */
const ambiguousBaseline = (migrations: readonly Migration[]): Error =>
  new Error(
    `symmetria: the database schema matches multiple local migrations (${migrations.map((migration) => migration.id).join(", ")}); migrations that change only data cannot be told apart by schema, so choose the baseline with --to <id> (adopt({ to }) in the API)`,
  );

/**
 * Where a migrator keeps its journal, and the name of the advisory lock that
 * guards it: the one definition for code that must agree with a migrator
 * without loading a chain, as `discard` does.
 */
export const migrationJournal = (
  options: Pick<MigratorOptions, "metadataSchema" | "metadataTable">,
) => {
  const metadataSchema = options.metadataSchema ?? "public";
  const metadataTable = options.metadataTable ?? "_symmetria_migrations";
  const qualifiedName = `${quoteIdentifier(metadataSchema)}.${quoteIdentifier(metadataTable)}`;

  return {
    metadataSchema,
    metadataTable,
    qualifiedName,
    lockName: `symmetria:migrations:${qualifiedName}`,
  };
};

export const migrator = (options: MigratorOptions) => {
  const { metadataSchema, metadataTable, qualifiedName, lockName } =
    migrationJournal(options);

  const connection = <Result>(
    callback: (connection: MigrationConnection) => Promise<Result>,
  ) => withMigrationConnection(options.driver, lockName, options, callback);

  /**
   * Creates the journal, or adds columns an older journal lacks. The catalog is
   * read first: ALTER TABLE takes an ACCESS EXCLUSIVE lock until commit even when
   * every column exists, which would block status for the whole migration.
   */
  const ensureJournal = async (execute: QueryExecutor): Promise<void> => {
    const present = (
      await executeSQL(
        execute,
        `SELECT attribute.attname AS name FROM pg_attribute attribute WHERE attribute.attrelid = to_regclass($1) AND attribute.attnum > 0 AND NOT attribute.attisdropped`,
        [qualifiedName],
      )
    ).rows.map((row) => String(row.name));

    if (present.length) {
      const missing = Object.entries(JOURNAL_COLUMNS).filter(
        ([name]) => !present.includes(name),
      );

      if (missing.length) {
        await executeSQL(
          execute,
          `ALTER TABLE ${qualifiedName} ${missing.map(([name, definition]) => `ADD COLUMN IF NOT EXISTS ${name} ${definition}`).join(", ")}`,
        );
      }

      return;
    }

    const namespace = await executeSQL(
      execute,
      "SELECT 1 FROM pg_namespace WHERE nspname = $1",
      [metadataSchema],
    );

    if (!namespace.rows.length) {
      await executeSQL(
        execute,
        `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(metadataSchema)}`,
      );
    }

    await executeSQL(
      execute,
      `CREATE TABLE IF NOT EXISTS ${qualifiedName} (id text PRIMARY KEY, checksum text NOT NULL, snapshot_hash text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp(), ${Object.entries(
        JOURNAL_COLUMNS,
      )
        .map(([name, definition]) => `${name} ${definition}`)
        .join(", ")})`,
    );
  };

  const readHistory = async (
    execute: QueryExecutor,
    create: boolean,
  ): Promise<HistoryEntry[]> => {
    if (create) {
      await ensureJournal(execute);
    } else {
      const exists = await executeSQL(
        execute,
        "SELECT to_regclass($1)::text AS name",
        [qualifiedName],
      );

      if (!exists.rows[0]?.name) {
        return [];
      }
    }

    const result = await executeSQL(
      execute,
      `SELECT id, checksum, snapshot_hash, applied_at, to_jsonb(history)->>'state' AS state, to_jsonb(history)->>'direction' AS direction, to_jsonb(history)->>'statement' AS statement, to_jsonb(history)->>'error' AS error FROM ${qualifiedName} history ORDER BY id COLLATE "C"`,
    );

    return result.rows.map((row) => {
      const statement = Number(row.statement ?? 0);

      if (
        (row.state !== null &&
          !["applied", "incomplete"].includes(String(row.state))) ||
        (row.direction !== null &&
          !["up", "down"].includes(String(row.direction))) ||
        !Number.isSafeInteger(statement) ||
        statement < 0
      ) {
        throw new Error(
          `symmetria: invalid migration journal state at "${row.id}"`,
        );
      }

      return {
        id: String(row.id),
        checksum: String(row.checksum),
        snapshotHash: String(row.snapshot_hash),
        appliedAt: new Date(row.applied_at as string | Date),
        state: row.state === "incomplete" ? "incomplete" : "applied",
        direction: row.direction === "down" ? "down" : "up",
        statement,
        ...(row.error ? { error: String(row.error) } : {}),
      };
    });
  };

  const inspect = async (
    execute: QueryExecutor,
    migrations: Migration[],
    create = false,
    incomplete = false,
  ): Promise<HistoryEntry[]> => {
    const history = await readHistory(execute, create);

    for (const [position, entry] of history.entries()) {
      const migration = migrations[position];

      if (!migration || migration.id !== entry.id) {
        throw historyMismatch(entry.id, position, migrations);
      }

      const edited =
        !checksumMatches(migration, entry.checksum) ||
        migration.manifest.after !== entry.snapshotHash;

      // An incomplete migration may be fixed in place: its files are checked
      // again when repair verifies the schema, so an edit must not lock out
      // status and repair.
      if (edited && entry.state !== "incomplete") {
        throw new Error(
          `symmetria: checksum mismatch for applied migration "${entry.id}"`,
        );
      }

      // Every caller that refuses holds the migration lock: no other process
      // is running the migration.
      if (!incomplete && entry.state === "incomplete") {
        throw new Error(
          `symmetria: migration "${entry.id}" is incomplete (${entry.direction}, ${entry.statement} confirmed ${entry.statement === 1 ? "statement" : "statements"}${edited ? "; its files changed since it ran" : ""}): it stopped part-way, and no other process is running it (none holds the migration lock). Inspect the database and use repair`,
        );
      }

      if (entry.state === "incomplete" && position !== history.length - 1) {
        throw new Error(
          `symmetria: incomplete migration "${entry.id}" is not the last journal entry`,
        );
      }
    }

    return history;
  };

  const targetIndex = (migrations: Migration[], to?: string): number => {
    const target =
      to === undefined
        ? migrations.length - 1
        : migrations.findIndex((migration) => migration.id === to);

    if (to !== undefined && target < 0) {
      throw new Error(`symmetria: unknown migration target "${to}"`);
    }

    return target;
  };

  const record = async (
    execute: QueryExecutor,
    migration: Migration,
    direction: "up" | "down",
  ) => {
    if (direction === "up") {
      await executeSQL(
        execute,
        `INSERT INTO ${qualifiedName} (id, checksum, snapshot_hash) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET checksum = EXCLUDED.checksum, snapshot_hash = EXCLUDED.snapshot_hash, state = 'applied', direction = 'up', statement = 0, error = NULL, applied_at = clock_timestamp()`,
        [migration.id, migration.checksum, migration.manifest.after],
      );
    } else {
      await executeSQL(execute, `DELETE FROM ${qualifiedName} WHERE id = $1`, [
        migration.id,
      ]);
    }
  };

  const checkBoundary = async (
    execute: QueryExecutor,
    state: MigrationState,
    target: number,
    snapshot?: MigrationSnapshot,
  ) => {
    const hash =
      target < 0
        ? snapshotHash(emptySnapshot())
        : state.migrations[target]!.manifest.after;
    // Generate keeps the snapshot from before the latest migration in
    // meta/migration.json (`undo`): the boundary a retry of it goes back to.
    // A verification server, which replays the SQL itself, comes first.
    const { undo } = state;
    const expected =
      snapshot ??
      (target < 0
        ? emptySnapshot()
        : hash === snapshotHash(state.snapshot)
          ? state.snapshot
          : undo &&
              !options.verificationDatabaseUrl &&
              hash === snapshotHash(undo.snapshot)
            ? undo.snapshot
            : undefined);

    if (expected) {
      if (snapshotHash(expected) !== hash) {
        throw new Error(
          "symmetria: verification snapshot does not match the target migration hash; it must be the snapshot written when that migration was generated",
        );
      }

      const findings = await detectDrift({
        execute,
        snapshot: expected,
        metadataSchema,
        metadataTable,
        ...(options.ignoreTables ? { ignoreTables: options.ignoreTables } : {}),
        ...(options.unmanaged ? { unmanaged: options.unmanaged } : {}),
      });

      if (findings.length) {
        const hint = unmanagedHint(findings);

        throw new Error(
          `symmetria: schema does not match the adoption/recovery target\n${formatDriftFindings(findings)}${hint ? `\n${hint}` : ""}`,
        );
      }
    } else {
      if (!options.verificationDatabaseUrl) {
        throw new Error(
          "symmetria: this boundary is not the latest snapshot, so verifying it needs either the snapshot of that point (--snapshot <file>: meta/snapshot.json as it was at that migration, for example `git show <commit>:<dir>/meta/snapshot.json`) or a server for disposable databases (--verify-url, verificationDatabaseUrl)",
        );
      }

      await verifyBoundary({
        ...options,
        execute,
        state,
        target,
        url: options.verificationDatabaseUrl,
        metadataSchema,
        metadataTable,
      });
    }
  };

  /**
   * Saves the error of a failed `transaction: "none"` migration in its journal
   * row. The session may have been lost with the statement (a terminated
   * server process, a failover, a dropped connection): a fresh connection from
   * the pool then writes it. If that fails too, the error says so instead of
   * being replaced.
   */
  const recordFailure = async (
    link: MigrationConnection,
    migration: Migration,
    error: unknown,
  ): Promise<void> => {
    const query = {
      sql: `UPDATE ${qualifiedName} SET error = $2 WHERE id = $1 AND state = 'incomplete'`,
      parameters: [migration.id, reason(error)],
    };

    try {
      await executeSQL(link.session!.execute, query.sql, query.parameters);

      return;
    } catch {
      // Tried again below, away from the session.
    }

    const { driver } = options;
    // Aborted once the wait ends. An attempt still opening its connection
    // then writes nothing: its transaction rolls back, so the error the
    // message says the journal lacks does not appear there later. Only a
    // COMMIT already under way may still record it.
    const timer = new AbortController();
    let committing = false;
    const attempt = async () => {
      if (!driver.transaction) {
        committing = true;
        await executeSQL(driver.execute, query.sql, query.parameters);

        return;
      }

      await driver.transaction(async (tx) => {
        timer.signal.throwIfAborted();
        await executeSQL(
          tx.execute,
          "SELECT set_config('lock_timeout', $1, true)",
          [`${options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS}ms`],
        );
        await executeSQL(tx.execute, query.sql, query.parameters);
        timer.signal.throwIfAborted();
        committing = true;
      });
    };
    // A failover or network blip drops the pool's idle connections with the
    // session's, and the pool hands them out until it notices. A pooled driver
    // discards each that fails, so the write is tried again on the next one,
    // and on a new connection. One the server refuses, or that cannot be
    // opened, ends it: the server is down.
    let lost: unknown;
    const write = async (): Promise<void> => {
      for (let tries = 1; ; tries++) {
        try {
          await attempt();

          return;
        } catch (failure) {
          committing = false;
          const cause = databaseError(failure);

          if (
            cause?.kind !== "connection" ||
            REFUSED_STATES.has(cause.sqlState)
          ) {
            throw failure;
          }

          lost = failure;

          await delay(Math.min(tries * 50, 500), undefined, {
            signal: timer.signal,
          }).catch(() => {});

          if (timer.signal.aborted) {
            throw failure;
          }
        }
      }
    };

    // Ctrl-C ends the wait, and the migration's error is reported at once.
    let interrupt = (): void => {};
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = () =>
        reject(new Error("interrupted while waiting for a connection"));
    });

    options.signal?.addEventListener("abort", interrupt, { once: true });

    if (options.signal?.aborted) {
      interrupt();
    }

    try {
      await Promise.race([
        write(),
        interrupted,
        delay(JOURNAL_FALLBACK_TIMEOUT_MS, undefined, {
          signal: timer.signal,
        }).then(
          () => {
            throw new Error(
              `no connection answered within ${JOURNAL_FALLBACK_TIMEOUT_MS}ms${lost === undefined ? "" : ` (${reason(lost)})`}`,
            );
          },
          () => {},
        ),
      ]);
    } catch (failure) {
      timer.abort();
      const why = reason(failure);

      addErrorNote(
        error,
        committing
          ? `The migration journal may not record this error: ${why}; a write of it was being committed when the wait ended.`
          : `The migration journal does not record this error: ${why}.`,
      );
    } finally {
      options.signal?.removeEventListener("abort", interrupt);
      timer.abort();
    }
  };

  /**
   * Applies migrations one transactional group at a time. Each group's
   * transaction reads the journal again and asks `pending` what is left, given
   * the migrations this run already completed: a transaction-only driver
   * releases the lock between groups, so another runner may have applied or
   * reverted migrations in the meantime.
   */
  /**
   * The chain is read before the connection is made, and a `discard` in the
   * same directory sees the migration lock only once it is held: one that ran
   * in between took a migration out of the directory that this run still
   * holds in memory. Called with the lock held, before anything is applied or
   * recorded: every migration read is still in the directory as it was read.
   * `discard` asks for the lock while it holds the directory's own lock,
   * which the read refuses, so one of the two always sees the other.
   * Migrations added since do not matter.
   */
  const assertOnDisk = async (
    migrations: readonly Migration[],
  ): Promise<void> => {
    const current = (await loadMigrationState(options.directory)).migrations;
    const changed = migrations.find(
      (migration, position) =>
        current[position]?.id !== migration.id ||
        current[position]!.checksum !== migration.checksum,
    );

    if (changed) {
      throw changedOnDisk(
        changed.id,
        current.some((migration) => migration.id === changed.id),
      );
    }
  };

  const changedOnDisk = (id: string, there: boolean): Error =>
    new Error(
      `symmetria: the migrations directory changed after this run read it: "${id}" is ${there ? "not what it was" : "no longer there"} (a discard or squash ran in between, or its files were edited). Nothing more was done to the database; check status and run the command again`,
    );

  const run = async (
    link: MigrationConnection,
    migrations: Migration[],
    direction: "up" | "down",
    pending: (
      history: HistoryEntry[],
      completed: readonly string[],
    ) => Migration[],
  ): Promise<string[]> => {
    const completed: string[] = [];
    let onDisk = false;

    while (true) {
      const next = await link.transaction(async (tx) => {
        const history = await inspect(tx.execute, migrations);
        const remaining = pending(history, completed);

        if (!remaining.length) {
          return undefined;
        }

        const firstRead = !onDisk;

        if (firstRead) {
          await assertOnDisk(migrations);
          onDisk = true;
        }

        // Created, or given the columns an older journal lacks, only when
        // there is work, so an up-to-date run leaves the journal alone.
        await ensureJournal(tx.execute);

        const plan = executionPlan(remaining, direction);

        if (!link.session && plan.some((step) => step.transaction === "none")) {
          const id = plan.find((step) => step.transaction === "none")!.id;
          const needs = `symmetria: migration "${id}" uses transaction: "none", which needs`;

          throw new Error(
            link.pooled
              ? `${needs} one server connection for its statements and the migration lock; this connection pools transactions (such as PgBouncer with pool_mode=transaction): a second connection from the driver's pool reached the migration session's PostgreSQL process, or the session's own statements came from two. Run it over a direct or session-pooled connection`
              : link.unchecked
                ? `${needs} one server connection for its statements and the migration lock. A second connection from the driver's pool checks that the connection does not pool transactions (as PgBouncer with pool_mode=transaction does), and ${link.unchecked}`
                : `${needs} a driver with sessions (driver.session); this driver only runs whole transactions`,
          );
        }

        const [first] = plan;

        if (first!.transaction === "none") {
          const migration = remaining[0]!;

          if (direction === "up") {
            await executeSQL(
              tx.execute,
              `INSERT INTO ${qualifiedName} (id, checksum, snapshot_hash, state, direction) VALUES ($1, $2, $3, 'incomplete', 'up')`,
              [migration.id, migration.checksum, migration.manifest.after],
            );
          } else {
            await executeSQL(
              tx.execute,
              `UPDATE ${qualifiedName} SET state = 'incomplete', direction = 'down', statement = 0, error = NULL WHERE id = $1`,
              [migration.id],
            );
          }

          return { migrations: [migration], transactional: false };
        }

        const group = remaining.filter(
          (_, position) => plan[position]!.group === first!.group,
        );

        // A session keeps the lock from its first transaction to the end. A
        // lock taken per transaction was free since the last one, where a
        // discard could take the latest migration out: its directory is
        // looked for again, which costs less than reading the chain for
        // every transaction.
        if (!firstRead && !link.session) {
          const gone = await missingMigration(
            options.directory,
            group.map((migration) => migration.id),
          );

          if (gone !== undefined) {
            throw changedOnDisk(gone, false);
          }
        }

        for (const [position, migration] of group.entries()) {
          try {
            await applyStatements(tx.execute, migration, direction, options);
          } catch (error) {
            // The transaction ends with this failure and takes back every
            // migration that ran in it: the error says which, and what the
            // run had already committed.
            if (error instanceof MigrationExecutionError) {
              const rolledBack = group
                .slice(0, position + 1)
                .map((entry) => entry.id);

              error.outcome = { rolledBack, completed: [...completed] };
              addErrorNote(
                error,
                failedGroupNote(direction, rolledBack, completed),
              );

              // A first migration that finds its objects there: the schema
              // was built by other means, and adopt is what records it.
              if (
                direction === "up" &&
                !history.length &&
                !completed.length &&
                migration === migrations[0] &&
                DUPLICATE_OBJECT_STATES.has(error.sqlState ?? "")
              ) {
                addErrorNote(error, EXISTING_SCHEMA_NOTE);
              }
            }

            throw error;
          }

          await record(tx.execute, migration, direction);
        }

        options.signal?.throwIfAborted();

        return { migrations: group, transactional: true };
      });

      if (!next) {
        return completed;
      }

      if (!next.transactional) {
        // Statements of a "none" migration commit one by one on the session.
        const session = link.session!;
        const migration = next.migrations[0]!;
        // The default statement timeout would cancel a long CREATE INDEX
        // CONCURRENTLY and leave an invalid index behind; nothing here holds a
        // transaction open, so only a configured timeout applies.
        const statementTimeout = (milliseconds: number) =>
          options.statementTimeoutMs === undefined
            ? executeSQL(
                session.execute,
                "SELECT set_config('statement_timeout', $1, false)",
                [`${milliseconds}ms`],
              )
            : undefined;
        // The default lock timeout would cancel it too, while it waits for
        // any older transaction in the database. Statements whose waits block
        // no reads or writes wait without it; others keep the default, and a
        // configured timeout applies to all.
        let waiting = false;
        const lockTimeout = async (wait: boolean) => {
          if (options.lockTimeoutMs === undefined && wait !== waiting) {
            await executeSQL(
              session.execute,
              "SELECT set_config('lock_timeout', $1, false)",
              [wait ? "0" : `${DEFAULT_LOCK_TIMEOUT_MS}ms`],
            );
            waiting = wait;
          }
        };

        try {
          await statementTimeout(0);
          await applyStatements(
            session.execute,
            migration,
            direction,
            options,
            async (statement) => {
              await executeSQL(
                session.execute,
                `UPDATE ${qualifiedName} SET statement = $2 WHERE id = $1`,
                [migration.id, statement],
              );
            },
            ({ code }) => lockTimeout(waitsWithoutBlocking(code)),
          );
          await record(session.execute, migration, direction);
        } catch (error) {
          await recordFailure(link, migration, error);

          // After the journal has the failure itself: what it left behind is
          // for whoever reads the error now.
          if (error instanceof MigrationExecutionError) {
            addErrorNote(
              error,
              `Nothing was rolled back: "${migration.id}" runs with transaction: "none", so each of its statements committed as it finished and those before statement ${error.statement} stay ${direction === "up" ? "applied" : "reverted"}. The journal records the migration as incomplete: inspect the database, then use repair.${completedNote(direction, completed)}`,
            );
          }

          throw error;
        } finally {
          // A session that failed cannot be set back, and is not used again.
          await Promise.resolve(
            statementTimeout(DEFAULT_STATEMENT_TIMEOUT_MS),
          ).catch(() => {});
          await lockTimeout(false).catch(() => {});
        }
      }

      completed.push(...next.migrations.map((migration) => migration.id));
    }
  };

  return Object.freeze({
    status: async (): Promise<MigrationStatus[]> => {
      const { migrations } = await loadMigrationState(options.directory);
      // A read of committed journal rows: it must not wait for a running
      // migration's advisory lock, so a deploy in progress still reports. A
      // short lock_timeout turns a journal held by DDL into an error, not a hang.
      const read = async (execute: QueryExecutor) => {
        const history = await inspect(execute, migrations, false, true);

        if (!history.some((entry) => entry.state === "incomplete")) {
          return { history, running: false };
        }

        // An incomplete migration is still running while another session
        // holds the migration lock; one that stopped leaves the lock free.
        if ((await migrationLockHolder(execute, lockName)) !== undefined) {
          return { history, running: true };
        }

        // Read again: one that finished since the first read shows as applied.
        return {
          history: await inspect(execute, migrations, false, true),
          running: false,
        };
      };
      const { history, running } = await (options.driver.transaction
        ? options.driver.transaction(
            async (tx) => {
              await executeSQL(
                tx.execute,
                "SELECT set_config('lock_timeout', $1, true)",
                [`${STATUS_LOCK_TIMEOUT_MS}ms`],
              );

              return read(tx.execute);
            },
            { isolationLevel: "read committed", readOnly: true },
          )
        : read(options.driver.execute)
      ).catch((error: unknown) => {
        if (sqlState(error) === "55P03") {
          throw new Error(
            `symmetria: the migration journal ${qualifiedName} is locked by another session; status gave up after ${STATUS_LOCK_TIMEOUT_MS}ms. A migration creating or upgrading the journal holds the lock until it commits; try again when it finishes`,
            { cause: error },
          );
        }

        throw error;
      });

      return migrations.map((migration, position) => {
        const entry = history[position];

        return entry
          ? {
              id: migration.id,
              status: entry.state,
              appliedAt: entry.appliedAt,
              ...(entry.state === "incomplete"
                ? {
                    direction: entry.direction,
                    statement: entry.statement,
                    ...(entry.error ? { error: entry.error } : {}),
                    ...(running ? { running: true as const } : {}),
                  }
                : {}),
            }
          : { id: migration.id, status: "pending" };
      });
    },
    plan: async (
      settings: { to?: string; steps?: number; direction?: "up" | "down" } = {},
    ): Promise<ExecutionStep[]> => {
      const { migrations } = await loadMigrationState(options.directory);

      return connection((link) =>
        link.transaction(async (tx) => {
          const history = await inspect(tx.execute, migrations);
          const direction = settings.direction ?? "up";
          const steps = settings.steps ?? 1;

          if (
            direction === "down" &&
            (!Number.isSafeInteger(steps) ||
              steps < 1 ||
              steps > history.length)
          ) {
            throw new Error(
              `symmetria: invalid rollback steps: ${steps} requested, ${history.length} applied`,
            );
          }

          return executionPlan(
            direction === "up"
              ? migrations.slice(
                  history.length,
                  targetIndex(migrations, settings.to) + 1,
                )
              : migrations
                  .slice(history.length - steps, history.length)
                  .reverse(),
            direction,
          );
        }),
      );
    },
    migrate: async (settings: { to?: string } = {}): Promise<string[]> => {
      const { migrations } = await loadMigrationState(options.directory);
      const target = targetIndex(migrations, settings.to);

      return connection((link) =>
        run(link, migrations, "up", (history) =>
          migrations.slice(history.length, target + 1),
        ),
      );
    },
    rollback: async (
      settings: {
        steps?: number;
        /**
         * The migrations a plan showed, latest first. The rollback reverts
         * exactly these or nothing: if another process changed the journal in
         * between, it stops before running any SQL.
         */
        expected?: readonly string[];
      } = {},
    ): Promise<string[]> => {
      const steps = settings.steps ?? 1;

      if (!Number.isSafeInteger(steps) || steps < 1) {
        throw new Error(
          "symmetria: rollback steps must be a positive safe integer",
        );
      }

      const { migrations } = await loadMigrationState(options.directory);
      // Chosen from the journal the first group reads; later groups revert the
      // rest, and only while it is still the latest applied migration.
      let reverting: Migration[] | undefined;

      return connection((link) =>
        run(link, migrations, "down", (history, completed) => {
          if (!reverting) {
            if (steps > history.length && history.length) {
              throw new Error(
                `symmetria: rollback steps exceed the applied migration count: ${steps} requested, ${history.length} applied`,
              );
            }

            reverting = migrations
              .slice(Math.max(history.length - steps, 0), history.length)
              .reverse();

            const { expected } = settings;

            if (
              expected &&
              (expected.length !== reverting.length ||
                reverting.some(
                  (migration, position) => migration.id !== expected[position],
                ))
            ) {
              throw new Error(
                `symmetria: the applied migrations changed since this rollback was planned: it was to revert ${expected.join(", ") || "nothing"}, and would now revert ${reverting.map((migration) => migration.id).join(", ") || "nothing"}. Nothing was rolled back; check status and run rollback again`,
              );
            }
          }

          const remaining = reverting.filter(
            (migration) => !completed.includes(migration.id),
          );

          if (remaining.length && history.at(-1)?.id !== remaining[0]!.id) {
            throw new Error(
              `symmetria: the migration journal changed during rollback: "${history.at(-1)?.id}" is now the latest applied migration, not "${remaining[0]!.id}"; check status and roll back again`,
            );
          }

          return remaining;
        }),
      );
    },
    adopt: async (
      settings: { to?: string; snapshot?: MigrationSnapshot } = {},
    ): Promise<string[]> => {
      const state = await loadMigrationState(options.directory);
      const { migrations } = state;

      return connection((link) =>
        link.transaction(async (tx) => {
          await assertOnDisk(migrations);
          const history = await readHistory(tx.execute, true);

          if (history.some((entry) => entry.state === "incomplete")) {
            throw new Error(
              "symmetria: repair incomplete migrations before adopting history",
            );
          }

          const latest = history.at(-1);
          let target = targetIndex(migrations, settings.to);

          /** Local migrations that leave the schema at this hash. */
          const matchingHash = (hash: string | undefined): number[] =>
            migrations.flatMap((migration, position) =>
              migration.manifest.after === hash ? [position] : [],
            );

          /**
           * The migrations a journal hash stands for once the embedding
           * records are left out of the local snapshots: a journal written
           * before those records, or by a database that has not applied the
           * migration that only saves them, holds the hash without them,
           * while a squash leaves only hashes with them, and the database is
           * the same either way. Every migration that ends at a matching
           * snapshot is a candidate, as with a hash that matches directly.
           *
           * Only the snapshots the directory holds can be compared: the
           * latest, and the one from before the latest migration. A
           * migration that ends at any other snapshot might match as well,
           * and one after it would then be recorded without its SQL having
           * run; so a chain with such a migration has no candidates here.
           *
           * A match with the records left out does not say which model the
           * stored embeddings came from. So a lone candidate is taken only
           * as the first migration, the baseline a squash writes: all that
           * follows stays pending and runs. A lone later one would record
           * what stands before it, the statement that clears the embeddings
           * of a changed model among it, as applied without running it.
           */
          const unrecorded = (hash: string): number[] => {
            const held = [
              state.snapshot,
              ...(state.undo && state.undo.migration === migrations.at(-1)?.id
                ? [state.undo.snapshot]
                : []),
            ].map((snapshot) => ({
              hash: snapshotHash(snapshot),
              matches: snapshotHash(withoutEmbeddingRecords(snapshot)) === hash,
            }));
            const ends = (migration: Migration) =>
              held.find((entry) => entry.hash === migration.manifest.after);

            const candidates = migrations.every(ends)
              ? migrations.flatMap((migration, position) =>
                  ends(migration)!.matches ? [position] : [],
                )
              : [];

            return candidates.length === 1 && candidates[0] !== 0
              ? []
              : candidates;
          };

          if (settings.to === undefined && latest) {
            const direct = matchingHash(latest.snapshotHash);
            const matching = direct.length
              ? direct
              : unrecorded(latest.snapshotHash);
            const existing = matching.find(
              (position) =>
                migrations[position]!.id === latest.id &&
                checksumMatches(migrations[position]!, latest.checksum),
            );

            if (existing === undefined && matching.length > 1) {
              throw ambiguousBaseline(
                matching.map((position) => migrations[position]!),
              );
            }

            target = existing ?? matching[0] ?? -1;
          } else if (settings.to === undefined && target >= 0) {
            // Without history the latest migration is only a guess: a data-only
            // migration (a seed, an --empty migration) leaves the same schema
            // hash as the one before it, and recording it would skip its SQL.
            const matching = matchingHash(migrations[target]!.manifest.after);

            if (matching.length > 1) {
              throw ambiguousBaseline(
                matching.map((position) => migrations[position]!),
              );
            }
          }

          if (target < 0) {
            throw new Error(
              "symmetria: the database schema matches no local migration; choose the baseline with --to <id> (adopt({ to }) in the API)",
            );
          }

          await checkBoundary(tx.execute, state, target, settings.snapshot);
          await executeSQL(tx.execute, `DELETE FROM ${qualifiedName}`);
          const adopted = migrations.slice(0, target + 1);

          for (const migration of adopted) {
            await record(tx.execute, migration, "up");
          }

          return adopted.map((migration) => migration.id);
        }),
      );
    },
    repair: async (settings: {
      id: string;
      action: "retry" | "complete";
      snapshot?: MigrationSnapshot;
    }): Promise<void> => {
      if (!["retry", "complete"].includes(settings.action)) {
        throw new Error("symmetria: repair action must be retry or complete");
      }

      const state = await loadMigrationState(options.directory);
      await connection((link) =>
        link.transaction(async (tx) => {
          await assertOnDisk(state.migrations);
          const history = await inspect(
            tx.execute,
            state.migrations,
            true,
            true,
          );
          const entry = history.find((entry) => entry.id === settings.id);

          if (
            !entry ||
            entry.state !== "incomplete" ||
            history.at(-1) !== entry
          ) {
            throw new Error(
              `symmetria: repair requires the last, incomplete migration; "${settings.id}" is ${entry ? (entry.state === "incomplete" ? "not the last journal entry" : "applied") : "not in the journal"}`,
            );
          }

          const index = state.migrations.findIndex(
            (migration) => migration.id === entry.id,
          );
          const applied =
            (settings.action === "complete") === (entry.direction === "up");
          await checkBoundary(
            tx.execute,
            state,
            applied ? index : index - 1,
            settings.snapshot,
          );
          await record(
            tx.execute,
            state.migrations[index]!,
            applied ? "up" : "down",
          );
        }),
      );
    },
  });
};
