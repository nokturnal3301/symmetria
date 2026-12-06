import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, rm } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import {
  schema,
  table,
  int,
  text,
  oneOf,
  index,
} from "../../../packages/runtime/src";
import { normalizeResult } from "../../../packages/runtime/src/entries/internal";
import {
  postgres,
  transactionPooling,
  type Driver,
  type SessionDriver,
} from "../../support/postgres";
import {
  detectDrift,
  generateMigration,
  migrationSnapshot,
  migrator,
  verifyMigrations,
  type MigrationEvent,
} from "../../../packages/kit/src";
import { migrationDirectory } from "../../support/directories";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;

const sandbox = async (
  callback: (context: {
    driver: Driver;
    directory: string;
    namespace: string;
    address: string;
  }) => Promise<void>,
) => {
  const namespace = `production_${randomUUID().replaceAll("-", "")}`;
  const directory = await migrationDirectory();
  const address = new URL(url!);
  address.searchParams.set("options", `-c search_path=${namespace}`);
  const driver = postgres({ url: address.toString(), max: 2 });

  try {
    await driver.execute({
      sql: `CREATE SCHEMA "${namespace}"`,
      parameters: [],
    });
    await callback({
      driver,
      directory,
      namespace,
      address: address.toString(),
    });
  } finally {
    await driver.execute({
      sql: `DROP SCHEMA "${namespace}" CASCADE`,
      parameters: [],
    });
    await driver.close();
    await rm(directory, { recursive: true, force: true });
  }
};

/**
 * A TCP proxy in front of the test server. Armed with `cut`, it closes the
 * client's connection at the next `times` statements sent as plain queries
 * that match: before the server gets the statement, or (`forward`) right
 * after, so that the server runs it and the client never hears the answer;
 * with `late`, the server gets it that many milliseconds after the client's
 * side is closed. `created` lists the scratch databases CREATE DATABASE
 * named on the way.
 */
const cuttingProxy = async () => {
  const target = new URL(url!);
  const created: string[] = [];
  let rule:
    | { match: RegExp; forward: boolean; times: number; late: number }
    | undefined;
  const server = createServer((client) => {
    const upstream = connect({
      host: target.hostname,
      port: Number(target.port || 5432),
    });

    client.on("error", () => {});
    upstream.on("error", () => {});
    upstream.on("close", () => client.destroy());
    upstream.on("data", (chunk) => client.write(chunk));
    client.on("close", () => setTimeout(() => upstream.destroy(), 500));
    client.on("data", (chunk: Buffer) => {
      // A plain query: "Q", the length, then the SQL text.
      const sql = chunk[0] === 0x51 ? chunk.subarray(5).toString("utf8") : "";
      const name = /^CREATE DATABASE "(symmetria_verify_\w+)"/.exec(sql)?.[1];

      if (name) {
        created.push(name);
      }

      if (rule && rule.times > 0 && rule.match.test(sql)) {
        rule.times -= 1;

        if (rule.forward && rule.late) {
          setTimeout(() => upstream.write(chunk), rule.late);
        } else if (rule.forward) {
          upstream.write(chunk);
        }

        client.destroy();

        return;
      }

      upstream.write(chunk);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = new URL(url!);

  address.hostname = "127.0.0.1";
  address.port = String((server.address() as AddressInfo).port);

  return {
    url: address.toString(),
    port: address.port,
    created,
    cut: (match: RegExp, forward: boolean, times = 1, late = 0) => {
      rule = { match, forward, times, late };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

describe.skipIf(!url)("production migrations", () => {
  test("a planned rollback reverts what was planned or nothing", () =>
    sandbox(async ({ driver, directory, namespace }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ records: { id: int.auto } }).$snapshot(),
      });
      await generateMigration({
        directory,
        name: "note",
        snapshot: schema({
          records: { id: int.auto, note: text.nullable },
        }).$snapshot(),
      });
      const runner = migrator({ driver, directory, metadataSchema: namespace });
      const [first, second] = await runner.migrate();
      // What the confirmation showed: dropping the column of the second one.
      const planned = [
        ...new Set(
          (await runner.plan({ steps: 1, direction: "down" })).map(
            (step) => step.id,
          ),
        ),
      ];

      expect(planned).toEqual([second!]);
      // Another process rolls it back before the answer arrives.
      await migrator({
        driver,
        directory,
        metadataSchema: namespace,
      }).rollback();

      await expect(runner.rollback({ expected: planned })).rejects.toThrow(
        `symmetria: the applied migrations changed since this rollback was planned: it was to revert ${second}, and would now revert ${first}. Nothing was rolled back`,
      );
      // The table of the first migration is still there.
      expect((await runner.status()).map((entry) => entry.status)).toEqual([
        "applied",
        "pending",
      ]);
      await driver.execute({ sql: "SELECT id FROM records", parameters: [] });
      // The same plan, unchanged, runs.
      expect(await runner.rollback({ expected: [first!] })).toEqual([first!]);
    }));

  test("a pool of one connection cannot prove its sessions are pinned: locks are per transaction and nontransactional migrations are refused", () =>
    sandbox(async ({ directory, namespace, address }) => {
      const single = postgres({ url: address, max: 1 });

      try {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({
            records: { id: int.auto, name: text },
          }).$snapshot(),
        });
        const runner = migrator({
          driver: single,
          directory,
          metadataSchema: namespace,
        });

        // Transactional migrations work, each under a transaction-level lock.
        expect(await runner.migrate()).toHaveLength(1);

        const online = (await generateMigration({
          directory,
          name: "index",
          snapshot: schema({
            records: table({ id: int.auto, name: text }).indexes((record) => ({
              name: index(record.name),
            })),
          }).$snapshot(),
          online: true,
        }))!;

        await expect(runner.migrate()).rejects.toThrow(
          /uses transaction: "none".*its pool has a single connection.*max: 2/s,
        );
        expect((await runner.status()).at(-1)).toMatchObject({
          id: online.id,
          status: "pending",
        });
      } finally {
        await single.close();
      }
    }));

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "cancellation with an uncertain lock result never leaves a session advisory lock behind",
    () =>
      sandbox(async ({ driver, directory, namespace, address }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int } }).$snapshot(),
        });
        const cancellation = new AbortController();
        const interrupted: Driver = {
          ...driver,
          session: (callback) =>
            driver.session!(async (session) =>
              callback({
                ...session,
                execute: async (query) => {
                  const result = await session.execute(query);

                  if (query.sql.includes("pg_try_advisory_")) {
                    cancellation.abort(new Error("uncertain acquisition"));
                    throw cancellation.signal.reason;
                  }

                  return result;
                },
              }),
            ),
        };
        await expect(
          migrator({
            driver: interrupted,
            directory,
            metadataSchema: namespace,
            signal: cancellation.signal,
          }).migrate(),
        ).rejects.toThrow(/uncertain acquisition/);
        const other = postgres(address);

        try {
          expect(
            await migrator({
              driver: other,
              directory,
              metadataSchema: namespace,
              advisoryLockTimeoutMs: 50,
            }).migrate(),
          ).toHaveLength(1);
        } finally {
          await other.close();
        }
      }),
  );
  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "an interrupted nontransactional rollback can be completed without replaying committed DDL",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({ records: { id: int, name: text } });
        const second = schema({
          records: table({ id: int, name: text }).indexes((record) => ({
            name: index(record.name),
          })),
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const added = (await generateMigration({
          directory,
          name: "index",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        await writeFile(
          join(directory, added.id, "down.sql"),
          `${added.down}\nSELECT missing_column;`,
        );
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
          verificationDatabaseUrl: url!,
        });
        await runner.migrate();
        await expect(runner.rollback()).rejects.toMatchObject({
          direction: "down",
          statement: 2,
        });
        expect((await runner.status()).at(-1)).toMatchObject({
          status: "incomplete",
          direction: "down",
          statement: 1,
        });
        await expect(runner.adopt()).rejects.toThrow(/repair incomplete/);
        await runner.repair({ id: added.id, action: "complete" });
        expect((await runner.status()).at(-1)?.status).toBe("pending");
        expect(await runner.migrate()).toEqual([added.id]);
      }),
    // Online DDL: 0.4 s alone, past the default 5 s once on a busy machine.
    30_000,
  );
  test("pinned sessions preserve connection identity and transaction lifecycle guards", () =>
    sandbox(async ({ driver }) => {
      let escaped: SessionDriver | undefined;
      await driver.session!(async (session) => {
        escaped = session;
        const pid = await session.execute({
          sql: "SELECT pg_backend_pid() AS pid",
          parameters: [],
        });
        await session.transaction(async (tx) => {
          expect(
            await tx.execute({
              sql: "SELECT pg_backend_pid() AS pid",
              parameters: [],
            }),
          ).toEqual(pid);
          await expect(
            tx.transaction(async (nested) => {
              await nested.execute({
                sql: "SELECT missing_column",
                parameters: [],
              });
            }),
          ).rejects.toThrow(/missing_column/);
          expect(
            await tx.execute({ sql: "SELECT 1 AS value", parameters: [] }),
          ).toMatchObject({ rows: [{ value: 1 }] });
        });
        expect(
          await session.execute({
            sql: "SELECT pg_backend_pid() AS pid",
            parameters: [],
          }),
        ).toEqual(pid);
      });
      await expect(
        escaped!.execute({ sql: "SELECT 1", parameters: [] }),
      ).rejects.toThrow(/context is closed/);
      await expect(escaped!.cancel!()).rejects.toThrow(/context is closed/);
      await expect(
        driver.session!(async (session) => {
          void session.execute({
            sql: "SELECT pg_sleep(0.01)",
            parameters: [],
          });
        }),
      ).rejects.toThrow(/await all session operations/);
    }));
  test.skipIf(transactionPooling)(
    "a retry is verified against the earlier snapshot when there is no verification server",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({ records: { id: int.auto, name: text } });
        const second = schema({
          records: table({ id: int.auto, name: text }).indexes((record) => ({
            name: index(record.name).unique,
          })),
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
        });
        await runner.migrate();
        await driver.execute({
          sql: "INSERT INTO records(name) VALUES ('same'), ('same')",
          parameters: [],
        });
        const migration = (await generateMigration({
          directory,
          name: "unique",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        await expect(runner.migrate()).rejects.toMatchObject({
          sqlState: "23505",
        });
        await driver.execute({
          sql: "DROP INDEX records_name_idx",
          parameters: [],
        });
        await driver.execute({
          sql: "DELETE FROM records WHERE id = 2",
          parameters: [],
        });
        // meta/migration.json keeps the snapshot from before the latest
        // migration (`undo`); one written by an earlier release has none.
        const journalFile = join(directory, "meta", "migration.json");
        const journal = await readFile(journalFile, "utf8");
        const { undo: _undo, ...withoutUndo } = JSON.parse(journal);
        await writeFile(journalFile, JSON.stringify(withoutUndo, null, 2));
        // Without the snapshot or a server, the error names both ways out.
        await expect(
          runner.repair({ id: migration.id, action: "retry" }),
        ).rejects.toThrow(/--snapshot <file>.*--verify-url/);
        // Only the snapshot of that boundary is accepted.
        await expect(
          runner.repair({
            id: migration.id,
            action: "retry",
            snapshot: migrationSnapshot(second.$snapshot()),
          }),
        ).rejects.toThrow(/does not match the target migration hash/);
        await runner.repair({
          id: migration.id,
          action: "retry",
          snapshot: migrationSnapshot(first.$snapshot()),
        });
        expect(await runner.migrate()).toEqual([migration.id]);

        // With the journal's `undo`, a retry of the latest migration needs
        // neither: the boundary before it is verified against that snapshot.
        await writeFile(journalFile, journal);
        await runner.rollback();
        await driver.execute({
          sql: "INSERT INTO records(name) VALUES ('again'), ('again')",
          parameters: [],
        });
        await expect(runner.migrate()).rejects.toMatchObject({
          sqlState: "23505",
        });
        // The leftover invalid index is still drift from that boundary.
        await expect(
          runner.repair({ id: migration.id, action: "retry" }),
        ).rejects.toThrow(/invalid-index .*found records_name_idx/);
        await driver.execute({
          sql: "DROP INDEX records_name_idx",
          parameters: [],
        });
        await driver.execute({
          sql: "DELETE FROM records WHERE name = 'again'",
          parameters: [],
        });
        await runner.repair({ id: migration.id, action: "retry" });
        expect(await runner.migrate()).toEqual([migration.id]);
      }),
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "online unique-index failure persists incomplete state and requires verified repair",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({ records: { id: int.auto, name: text } });
        const second = schema({
          records: table({ id: int.auto, name: text }).indexes((record) => ({
            name: index(record.name).unique,
          })),
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
          verificationDatabaseUrl: url!,
        });
        await runner.migrate();
        await driver.execute({
          sql: "INSERT INTO records(name) VALUES ('same'), ('same')",
          parameters: [],
        });
        const migration = (await generateMigration({
          directory,
          name: "unique",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        expect(migration.up).toContain("CREATE UNIQUE INDEX CONCURRENTLY");
        await expect(runner.migrate()).rejects.toMatchObject({
          migration: migration.id,
          statement: 1,
          sqlState: "23505",
        });
        expect((await runner.status()).at(-1)).toMatchObject({
          status: "incomplete",
          statement: 0,
          direction: "up",
        });
        await expect(runner.migrate()).rejects.toThrow(/incomplete/);
        await expect(
          runner.repair({ id: migration.id, action: "complete" }),
        ).rejects.toThrow(/invalid-index/);
        // A retry names the leftover invalid index and how to reconcile it.
        await expect(
          runner.repair({ id: migration.id, action: "retry" }),
        ).rejects.toThrow(
          /unexpected invalid index records_name_idx \(left by a failed CONCURRENTLY build; DROP INDEX CONCURRENTLY it before retrying\)/,
        );
        await driver.execute({
          sql: "DROP INDEX records_name_idx",
          parameters: [],
        });
        await driver.execute({
          sql: "DELETE FROM records WHERE id = 2",
          parameters: [],
        });
        await runner.repair({ id: migration.id, action: "retry" });
        expect(await runner.migrate()).toEqual([migration.id]);
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot: second.$snapshot(),
            metadataSchema: namespace,
          }),
        ).toEqual([]);
        expect(await runner.rollback()).toEqual([migration.id]);
      }),
  );

  test.skipIf(transactionPooling)(
    "a failed online migration can be fixed in its file and retried",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({ records: { id: int.auto, name: text } });
        const second = schema({
          records: table({ id: int.auto, name: text }).indexes((record) => ({
            name: index(record.name).unique,
          })),
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
          verificationDatabaseUrl: url!,
        });
        await runner.migrate();
        await driver.execute({
          sql: "INSERT INTO records(name) VALUES ('same'), ('same')",
          parameters: [],
        });
        const migration = (await generateMigration({
          directory,
          name: "unique",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        await expect(runner.migrate()).rejects.toMatchObject({
          sqlState: "23505",
        });

        // The natural fix: remove the duplicates in the migration itself.
        const file = join(directory, migration.id, "up.sql");
        await writeFile(
          file,
          `DELETE FROM records WHERE id = 2;\n\n${await readFile(file, "utf8")}`,
        );

        // The edit does not lock the journal: status still reads it, and
        // migrate still names the incomplete migration instead of a checksum.
        expect((await runner.status()).at(-1)).toMatchObject({
          status: "incomplete",
        });
        await expect(runner.migrate()).rejects.toThrow(
          /incomplete .*its files changed since it ran.*use repair/,
        );
        await driver.execute({
          sql: "DROP INDEX records_name_idx",
          parameters: [],
        });
        await runner.repair({ id: migration.id, action: "retry" });
        expect(await runner.migrate()).toEqual([migration.id]);
        expect(await runner.status()).toMatchObject([
          { status: "applied" },
          { status: "applied" },
        ]);
        // The edited SQL is what ran.
        expect(
          JSON.stringify(
            await driver.execute({
              sql: "SELECT count(*)::int AS count FROM records",
              parameters: [],
            }),
          ),
        ).toContain('"count":1');
        // An applied migration is still protected against edits.
        await writeFile(file, `${await readFile(file, "utf8")}\n-- edited\n`);
        await expect(runner.status()).rejects.toThrow(/checksum mismatch/);
      }),
  );

  test("each commits its predecessor while a failing default batch remains atomic", () =>
    sandbox(async ({ driver, directory, namespace }) => {
      const initial = (await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ records: { id: int } }).$snapshot(),
      }))!;
      const second = (await generateMigration({
        directory,
        name: "separate",
        empty: true,
        transaction: "each",
      }))!;
      await writeFile(
        join(directory, second.id, "up.sql"),
        "INSERT INTO records VALUES (1); SELECT missing_column;",
      );
      const runner = migrator({ driver, directory, metadataSchema: namespace });
      expect(
        (await runner.plan()).map((step) => [step.group, step.transaction]),
      ).toEqual([
        [1, "batch"],
        [2, "each"],
      ]);
      await expect(runner.migrate()).rejects.toMatchObject({
        sqlState: "42703",
        statement: 2,
      });
      expect(await runner.status()).toMatchObject([
        { id: initial.id, status: "applied" },
        { id: second.id, status: "pending" },
      ]);
      expect(
        await driver.execute({ sql: "SELECT * FROM records", parameters: [] }),
      ).toMatchObject({ rows: [] });
    }));

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "session advisory locks survive commit boundaries and have a bounded wait",
    () =>
      sandbox(async ({ driver, directory, namespace, address }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({ records: { id: int } }).$snapshot(),
        });
        const slow = (await generateMigration({
          directory,
          name: "slow",
          empty: true,
          transaction: "none",
        }))!;
        await writeFile(
          join(directory, slow.id, "up.sql"),
          "SELECT pg_sleep(0.3);",
        );
        const entered = Promise.withResolvers<void>();
        const events: MigrationEvent[] = [];
        const first = migrator({
          driver,
          directory,
          metadataSchema: namespace,
          onEvent: (event) => {
            events.push(event);

            if (
              event.migration === slow.id &&
              event.type === "statement-start"
            ) {
              entered.resolve();
            }
          },
        });
        const other = postgres(address);
        const running = first.migrate();

        try {
          await entered.promise;
          await expect(
            migrator({
              driver: other,
              directory,
              metadataSchema: namespace,
              advisoryLockTimeoutMs: 30,
            }).migrate(),
          ).rejects.toThrow(/advisory lock timeout/);
          // Reads do not queue behind the running migration.
          expect(
            await migrator({
              driver: other,
              directory,
              metadataSchema: namespace,
              advisoryLockTimeoutMs: 30,
            }).status(),
          ).toMatchObject([
            { status: "applied" },
            { id: slow.id, status: "incomplete", direction: "up" },
          ]);
          await running;
          expect(
            events.filter((event) => event.type === "statement-end"),
          ).toHaveLength(2);
          expect(
            await migrator({
              driver: other,
              directory,
              metadataSchema: namespace,
            }).migrate(),
          ).toEqual([]);
        } finally {
          await running;
          await other.close();
        }
      }),
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "statement timeout and cancellation roll back and preserve structured diagnostics",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const migration = (await generateMigration({
          directory,
          name: "slow",
          empty: true,
        }))!;
        await writeFile(
          join(directory, migration.id, "up.sql"),
          "SELECT pg_sleep(5);",
        );
        await expect(
          migrator({
            driver,
            directory,
            metadataSchema: namespace,
            statementTimeoutMs: 25,
          }).migrate(),
        ).rejects.toMatchObject({ sqlState: "57014", statement: 1 });
        await expect(
          migrator({
            driver,
            directory,
            metadataSchema: namespace,
            signal: AbortSignal.timeout(50),
          }).migrate(),
        ).rejects.toMatchObject({ sqlState: "57014" });
        expect(
          await migrator({
            driver,
            directory,
            metadataSchema: namespace,
          }).status(),
        ).toEqual([{ id: migration.id, status: "pending" }]);
      }),
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "the default statement timeout does not apply to transaction none migrations",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const record = (table: string) =>
          `CREATE TABLE ${table} AS SELECT current_setting('statement_timeout') AS value;`;
        const batch = (await generateMigration({
          directory,
          name: "batch",
          empty: true,
        }))!;
        await writeFile(join(directory, batch.id, "up.sql"), record("batch"));
        const online = (await generateMigration({
          directory,
          name: "online",
          empty: true,
          transaction: "none",
        }))!;
        await writeFile(join(directory, online.id, "up.sql"), record("online"));
        await writeFile(
          join(directory, online.id, "down.sql"),
          "DROP TABLE online;",
        );
        const after = (await generateMigration({
          directory,
          name: "after",
          empty: true,
        }))!;
        await writeFile(join(directory, after.id, "up.sql"), record("after"));
        const seen = async (table: string) =>
          normalizeResult(
            await driver.execute({
              sql: `SELECT value FROM ${table}`,
              parameters: [],
            }),
          ).rows[0]!.value;

        await migrator({
          driver,
          directory,
          metadataSchema: namespace,
        }).migrate();
        // A long CREATE INDEX CONCURRENTLY is not cancelled after ten minutes;
        // the transactions around it keep the default.
        expect(await seen("batch")).toBe("10min");
        expect(await seen("online")).toBe("0");
        expect(await seen("after")).toBe("10min");

        // A configured timeout applies to every migration.
        const configured = migrator({
          driver,
          directory,
          metadataSchema: namespace,
          statementTimeoutMs: 25000,
        });
        await configured.rollback({ steps: 2 });
        await driver.execute({ sql: "DROP TABLE after", parameters: [] });
        await configured.migrate();
        expect(await seen("online")).toBe("25s");
        expect(await seen("after")).toBe("25s");
      }),
  );

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "online enum additions retain the type OID and permit new defaults after commit",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({
          records: {
            id: int.auto,
            state: oneOf("draft", "done").default("draft"),
          },
        });
        const second = schema({
          records: {
            id: int.auto,
            state: oneOf("draft", "active", "done").default("active"),
          },
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
        });
        await runner.migrate();

        const oid = () =>
          driver.execute({
            sql: "SELECT 'records_state_enum'::regtype::oid AS oid",
            parameters: [],
          });

        const before = await oid();
        const migration = (await generateMigration({
          directory,
          name: "active",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        expect(migration.up).toContain("ADD VALUE E'active' BEFORE E'done'");
        expect(migration.up).not.toContain("RENAME TO");
        await runner.migrate();
        expect(await oid()).toEqual(before);
        expect(
          await driver.execute({
            sql: "INSERT INTO records DEFAULT VALUES RETURNING state",
            parameters: [],
          }),
        ).toMatchObject({ rows: [{ state: "active" }] });
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot: second.$snapshot(),
            metadataSchema: namespace,
          }),
        ).toEqual([]);
      }),
  );

  test("DDL lock timeout releases the migration lock and restores session settings", () =>
    sandbox(async ({ driver, directory, namespace, address }) => {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: schema({ records: { id: int } }).$snapshot(),
      });
      const runner = migrator({
        driver,
        directory,
        metadataSchema: namespace,
        lockTimeoutMs: 30,
      });
      await runner.migrate();
      await generateMigration({
        directory,
        name: "name",
        snapshot: schema({
          records: { id: int, name: text.nullable },
        }).$snapshot(),
      });
      const blocker = postgres(address);
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holding = blocker.transaction!(async (tx) => {
        await tx.execute({
          sql: "LOCK TABLE records IN ACCESS EXCLUSIVE MODE",
          parameters: [],
        });
        locked.resolve();
        await release.promise;
      });

      try {
        await locked.promise;
        await expect(runner.migrate()).rejects.toMatchObject({
          sqlState: "55P03",
        });
      } finally {
        release.resolve();
        await holding;
        await blocker.close();
      }

      expect(
        await driver.execute({ sql: "SHOW lock_timeout", parameters: [] }),
      ).toMatchObject({ rows: [{ lock_timeout: "0" }] });
      expect(await runner.migrate()).toHaveLength(1);
    }));

  test("drift detects defaults, identity, FK actions, constraints, enum order and unrelated _key indexes", () =>
    sandbox(async ({ driver, directory, namespace }) => {
      const users = table({ id: int.auto, name: text.unique });
      const model = schema({
        users,
        posts: table({
          id: int.auto,
          author: users,
          count: int.default(3),
          state: oneOf("draft", "done").default("draft"),
        }).checks((post) => ({ positive: post.count.atLeast(1) })),
      });
      await generateMigration({
        directory,
        name: "initial",
        snapshot: model.$snapshot(),
      });
      const runner = migrator({ driver, directory, metadataSchema: namespace });
      await runner.migrate();

      const drift = () =>
        detectDrift({
          execute: driver.execute,
          snapshot: model.$snapshot(),
          metadataSchema: namespace,
        });

      expect(await drift()).toEqual([]);

      for (const sql of [
        "ALTER TABLE posts ALTER COLUMN count SET DEFAULT 4",
        "ALTER TABLE users ALTER COLUMN id SET GENERATED BY DEFAULT",
        "ALTER TABLE users DROP CONSTRAINT users_name_key",
        "ALTER TABLE posts DROP CONSTRAINT posts_author_id_fkey",
        "ALTER TABLE posts ADD CONSTRAINT posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id) ON UPDATE CASCADE NOT VALID",
        "ALTER TABLE posts DROP CONSTRAINT posts_positive_check",
        "ALTER TABLE posts ADD CONSTRAINT posts_positive_check CHECK (count >= 0) NOT VALID",
        "CREATE INDEX unrelated_key ON users(name)",
        "ALTER TYPE posts_state_enum ADD VALUE 'active' BEFORE 'done'",
      ]) {
        await driver.execute({ sql, parameters: [] });
      }

      expect((await drift()).map((finding) => finding.kind)).toEqual(
        expect.arrayContaining([
          "default-mismatch",
          "identity-mismatch",
          "missing-constraint",
          "constraint-mismatch",
          "invalid-constraint",
          "extra-index",
          "enum-mismatch",
        ]),
      );
      await expect(runner.adopt()).rejects.toThrow(/schema does not match/);
      expect((await runner.status())[0]?.status).toBe("applied");
    }));

  // A session lock and nontransactional statements need a pinned server.
  test.skipIf(transactionPooling)(
    "online constraints validate existing data and finish with the declared catalog",
    () =>
      sandbox(async ({ driver, directory, namespace }) => {
        const first = schema({ records: { id: int, name: text.nullable } });
        const second = schema({
          records: table({ id: int, name: text.unique }).checks((record) => ({
            name: record.name.isNot(""),
          })),
        });
        await generateMigration({
          directory,
          name: "initial",
          snapshot: first.$snapshot(),
        });
        const runner = migrator({
          driver,
          directory,
          metadataSchema: namespace,
        });
        await runner.migrate();
        await driver.execute({
          sql: "INSERT INTO records VALUES (1, 'retained')",
          parameters: [],
        });
        const migration = (await generateMigration({
          directory,
          name: "validate",
          snapshot: second.$snapshot(),
          online: true,
        }))!;
        expect(migration.up).toContain("NOT VALID");
        expect(migration.up).toContain("VALIDATE CONSTRAINT");
        expect(migration.up).toContain("UNIQUE USING INDEX");
        await runner.migrate();
        expect(
          await detectDrift({
            execute: driver.execute,
            snapshot: second.$snapshot(),
            metadataSchema: namespace,
          }),
        ).toEqual([]);
      }),
  );

  test(
    "verify runs real SQL, populated hooks and rollback checks in disposable databases",
    () =>
      sandbox(async ({ directory, namespace }) => {
        await generateMigration({
          directory,
          name: "initial",
          snapshot: schema({
            records: { id: int.auto, name: text },
          }).$snapshot(),
        });
        const added = (await generateMigration({
          directory,
          name: "note",
          snapshot: schema({
            records: { id: int.auto, name: text, note: text.nullable },
          }).$snapshot(),
        }))!;
        const phases: string[] = [];
        expect(
          await verifyMigrations({
            directory,
            url: url!,
            schemaName: namespace,
            metadataSchema: namespace,
            beforeMigration: async ({ driver, migration, phase }) => {
              phases.push(`${migration}:${phase}`);

              if (migration === added.id && phase === "up") {
                await driver.execute({
                  sql: "INSERT INTO records(name) VALUES ('retained')",
                  parameters: [],
                });
              }
            },
            afterMigration: async ({ driver, migration }) => {
              if (migration === added.id) {
                expect(
                  await driver.execute({
                    sql: "SELECT name FROM records",
                    parameters: [],
                  }),
                ).toMatchObject({ rows: [{ name: "retained" }] });
              }
            },
          }),
        ).toMatchObject({ verified: true });
        expect(phases).toHaveLength(6);
        await writeFile(
          join(directory, added.id, "down.sql"),
          "-- deliberately broken rollback",
        );
        await expect(
          verifyMigrations({ directory, url: url! }),
        ).rejects.toThrow(/rollback.*catalog/);
        await writeFile(
          join(directory, added.id, "up.sql"),
          "-- schema and SQL diverge",
        );
        await expect(
          verifyMigrations({ directory, url: url! }),
        ).rejects.toThrow(/missing-column/);
      }),
    30000,
  );

  test(
    "verify drops its scratch database when the administrative connection is lost, and names one it cannot drop",
    () =>
      sandbox(async ({ driver, directory }) => {
        const proxy = await cuttingProxy();
        const existing = async (names: readonly string[]) =>
          normalizeResult(
            await driver.execute({
              sql: "SELECT datname::text AS name FROM pg_database WHERE datname = ANY($1::text[])",
              parameters: [names],
            }),
          ).rows.map((row) => row.name);

        try {
          const added = (await generateMigration({
            directory,
            name: "initial",
            snapshot: schema({ records: { id: int.auto } }).$snapshot(),
          }))!;

          // The drop cannot be sent: it is sent again on a new connection.
          proxy.cut(/^DROP DATABASE/, false);
          expect(
            await verifyMigrations({ directory, url: proxy.url }),
          ).toMatchObject({ verified: true });
          expect(proxy.created).toHaveLength(2);
          expect(await existing(proxy.created)).toEqual([]);

          // The connection is lost while CREATE DATABASE runs: the server
          // goes on creating a database the client never heard of.
          proxy.cut(/^CREATE DATABASE/, true);
          await expect(
            verifyMigrations({ directory, url: proxy.url }),
          ).rejects.toThrow(/Connection terminated|ECONNRESET|socket/i);
          expect(proxy.created).toHaveLength(3);
          expect(await existing(proxy.created)).toEqual([]);

          // Then every drop loses its connection too: whether the database
          // exists is not known, and the error says so.
          proxy.cut(/^(?:CREATE|DROP) DATABASE/, true, 100);
          await expect(
            verifyMigrations({ directory, url: proxy.url }),
          ).rejects.toThrow(
            new RegExp(
              `^symmetria: the verification database "symmetria_verify_\\w+" could not be dropped and may be left \\(the connection was lost while it was created\\) on 127\\.0\\.0\\.1:${proxy.port}: .+\\. Drop it by hand: DROP DATABASE IF EXISTS "symmetria_verify_\\w+" WITH \\(FORCE\\)$`,
            ),
          );
          expect(proxy.created).toHaveLength(4);
          expect(await existing(proxy.created)).toEqual([]);

          // No drop gets through: the error names the database left behind
          // and how to drop it, and keeps the failure it came after.
          await writeFile(
            join(directory, added.id, "up.sql"),
            "-- schema and SQL diverge",
          );
          proxy.cut(/^DROP DATABASE/, false, 100);

          const error = (await verifyMigrations({
            directory,
            url: proxy.url,
          }).then(
            () => undefined,
            (failure: unknown) => failure,
          )) as Error & { cause: Error };
          const left = proxy.created.at(-1)!;

          expect(proxy.created).toHaveLength(5);
          expect(error.message).toMatch(
            new RegExp(
              `^symmetria: the verification database "${left}" could not be dropped and is left on 127\\.0\\.0\\.1:${proxy.port}: .+\\. Drop it by hand: DROP DATABASE "${left}" WITH \\(FORCE\\)$`,
            ),
          );
          expect(error.cause.message).toMatch(
            /^symmetria: verified SQL differs from the latest snapshot/,
          );
          expect(await existing(proxy.created)).toEqual([left]);
        } finally {
          await proxy.close();

          for (const name of await existing(proxy.created)) {
            await driver.execute({
              sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
              parameters: [],
            });
          }
        }
      }),
    30000,
  );

  test(
    "verify looks again for a scratch database whose creation lost its connection, and names one that may still appear",
    () =>
      sandbox(async ({ driver, directory }) => {
        const proxy = await cuttingProxy();
        const existing = async (names: readonly string[]) =>
          normalizeResult(
            await driver.execute({
              sql: "SELECT datname::text AS name FROM pg_database WHERE datname = ANY($1::text[])",
              parameters: [names],
            }),
          ).rows.map((row) => row.name);
        const LOST = /Connection terminated|ECONNRESET|socket/i;

        try {
          await generateMigration({
            directory,
            name: "initial",
            snapshot: schema({ records: { id: int.auto } }).$snapshot(),
          });

          // The statement reaches the server after the client's side of the
          // connection is gone: the first look finds neither the database
          // nor the session creating it, a later one does.
          proxy.cut(/^CREATE DATABASE/, true, 1, 300);
          await expect(
            verifyMigrations({ directory, url: proxy.url }),
          ).rejects.toThrow(LOST);
          // Time enough for a creation nobody ended to finish.
          await Bun.sleep(1500);
          expect(proxy.created).toHaveLength(1);
          expect(await existing(proxy.created)).toEqual([]);

          // It never reaches the server, which verify cannot know: after
          // about two seconds the error names the database that may still
          // appear and how to drop it, and keeps the failure it came after.
          proxy.cut(/^CREATE DATABASE/, false);

          const started = performance.now();
          const error = (await verifyMigrations({
            directory,
            url: proxy.url,
          }).then(
            () => undefined,
            (failure: unknown) => failure,
          )) as Error & { cause: Error };
          const name = proxy.created.at(-1)!;

          expect(proxy.created).toHaveLength(2);
          expect(error.message).toBe(
            `symmetria: the verification database "${name}" may still appear on 127.0.0.1:${proxy.port}: the connection was lost while it was created, and neither it nor the session creating it was seen within 2 seconds. If it appears, drop it by hand: DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
          );
          expect(error.cause.message).toMatch(LOST);
          expect(performance.now() - started).toBeGreaterThan(1900);
          expect(await existing(proxy.created)).toEqual([]);
        } finally {
          await proxy.close();

          for (const name of await existing(proxy.created)) {
            await driver.execute({
              sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
              parameters: [],
            });
          }
        }
      }),
    30000,
  );
});
