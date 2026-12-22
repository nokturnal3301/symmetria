import { expect, test } from "bun:test";
import {
  ConnectionError,
  createDatabase,
  databaseError,
  int,
  schema,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import {
  createPostgresDriver,
  type PostgresConnection,
} from "../../../packages/runtime/src/driver/pool";
import { postgresParameters } from "../../../packages/runtime/src/driver/parameters";
import {
  releaseReserved,
  reservedConnection,
} from "../../../packages/runtime/src/driver/bun";
import { postgres as nodePostgres } from "../../../packages/runtime/src/driver/pg";
import { EventEmitter } from "node:events";
import {
  queryError,
  refuseRolledBackCommit,
  scopeViolation,
  sqlState,
} from "../../../packages/runtime/src/driver/errors";

import {
  CheckViolation,
  DeadlockDetected,
  ExclusionViolation,
  ForeignKeyViolation,
  NotFoundError,
  NotNullViolation,
  QueryError,
  SerializationFailure,
  UniqueViolation,
} from "../../../packages/runtime/src/errors";
import {
  callSite,
  callSites,
  located,
  withoutCallSite,
} from "../../../packages/runtime/src/call-site";
import { violatedColumns } from "../../../packages/runtime/src/query/write/violated-columns";
import { index, sql, table, text } from "../../../packages/runtime/src";

const statement = (sql: string): CompiledQuery => ({ sql, parameters: [] });

/**
 * A pool whose connections log statements and record how many overlap.
 * `refuse` returns the error a statement fails with, if it is to fail.
 */
const recordingPool = (
  max = 10,
  refuse?: (sql: string) => Error | undefined,
) => {
  const log: string[] = [];
  const connections = { released: 0, discarded: 0 };
  let running = 0;
  let overlap = 0;

  const connection = (): PostgresConnection => ({
    execute: async (query) => {
      running += 1;
      overlap = Math.max(overlap, running);
      log.push(query.sql);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;

      const refused = refuse?.(query.sql);

      if (refused) {
        throw refused;
      }

      if (query.sql === "FAIL") {
        throw Object.assign(new Error("division by zero"), { code: "22012" });
      }

      // A failed $scope() write check, as Bun.SQL reports it.
      if (query.sql === "OUT OF SCOPE") {
        throw Object.assign(
          new Error(
            'invalid input syntax for type boolean: "SYMMETRIA_OUT_OF_SCOPE:update:team%3Anotes:16384"',
          ),
          { code: "ERR_POSTGRES_SERVER_ERROR", errno: "22P02" },
        );
      }

      return {
        rows: [{ pid: 7, sql: query.sql }],
        affectedRows: 1,
      };
    },
    release: () => {
      connections.released += 1;
    },
    discard: async () => {
      connections.discarded += 1;
    },
  });

  const driver = createPostgresDriver({
    execute: (query) => connection().execute(query),
    connect: async () => connection(),
    cancel: async () => {},
    close: async () => {},
    max,
  });

  return { driver, log, connections, overlap: () => overlap };
};

test("a transaction runs concurrent statements one at a time in call order", async () => {
  const { driver, log, overlap } = recordingPool();

  await driver.transaction(async (tx) => {
    await Promise.all(
      ["a", "b", "c", "d"].map((sql) => tx.execute(statement(sql))),
    );
  });

  expect(overlap()).toBe(1);
  expect(log).toEqual(["BEGIN", "a", "b", "c", "d", "COMMIT"]);
});

test("concurrent savepoints and parent statements queue behind each other", async () => {
  const { driver, log, overlap } = recordingPool();

  await driver.transaction(async (tx) => {
    await Promise.all([
      tx.transaction(async (nested) => {
        await nested.execute(statement("first 1"));
        await nested.execute(statement("first 2"));
      }),
      tx.transaction(async (nested) => {
        await nested.execute(statement("second"));
      }),
      tx.execute(statement("parent")),
    ]);
  });

  expect(overlap()).toBe(1);
  expect(log).toEqual([
    "BEGIN",
    "SAVEPOINT symmetria_savepoint_1",
    "first 1",
    "first 2",
    "RELEASE SAVEPOINT symmetria_savepoint_1",
    "SAVEPOINT symmetria_savepoint_2",
    "second",
    "RELEASE SAVEPOINT symmetria_savepoint_2",
    "parent",
    "COMMIT",
  ]);
});

test("using the parent context inside a nested callback fails instead of waiting for itself", async () => {
  const { driver, log } = recordingPool();

  await driver.transaction(async (tx) => {
    await expect(
      tx.transaction(async () => {
        await tx.execute(statement("parent inside"));
      }),
    ).rejects.toThrow(/await the nested transaction/);
    await expect(
      tx.transaction(async (nested) => {
        await nested.transaction(async () => {
          await tx.transaction(async () => {});
        });
      }),
    ).rejects.toThrow(/await the nested transaction/);
    await tx.execute(statement("after"));
  });

  expect(log).not.toContain("parent inside");
  expect(log.slice(-2)).toEqual(["after", "COMMIT"]);
});

test("operations still pending when the callback returns reject, because the transaction rolls back", async () => {
  const { driver, log } = recordingPool();
  let running: Promise<unknown> | undefined;
  let queued: Promise<unknown> | undefined;

  await expect(
    driver.transaction(async (tx) => {
      await tx.execute(statement("awaited"));
      running = tx.execute(statement("running"));
      queued = tx.execute(statement("queued"));
    }),
  ).rejects.toThrow(/await all transaction operations/);

  for (const operation of [running, queued]) {
    await expect(operation).rejects.toThrow(
      "symmetria: the transaction ended before this operation was awaited; it was rolled back",
    );
  }

  // The queued statement never starts.
  expect(log).toEqual(["BEGIN", "awaited", "running", "ROLLBACK"]);
});

test("a failed statement fails the statements queued behind it without running them", async () => {
  const { driver, log } = recordingPool();
  const failures: unknown[] = [];

  await expect(
    driver.transaction(async (tx) => {
      failures.push(
        ...(await Promise.allSettled([
          tx.execute(statement("FAIL")),
          tx.execute(statement("next")),
        ])),
      );
    }),
  ).rejects.toThrow("division by zero");

  expect(failures).toMatchObject([
    { status: "rejected", reason: { code: "22012" } },
    { status: "rejected", reason: { code: "22012" } },
  ]);
  expect(log).toEqual(["BEGIN", "FAIL", "ROLLBACK"]);
});

test("a failed scope check fails the transaction and the statements behind it as SYMMETRIA_OUT_OF_SCOPE", async () => {
  const { driver, log } = recordingPool();
  const failures: PromiseSettledResult<unknown>[] = [];
  const violation = {
    code: "SYMMETRIA_OUT_OF_SCOPE",
    table: "team:notes",
    message:
      'symmetria: update on "team:notes" would write a row outside the database scope',
  };

  await expect(
    driver.transaction(async (tx) => {
      failures.push(
        ...(await Promise.allSettled([
          tx.execute(statement("OUT OF SCOPE")),
          tx.execute(statement("next")),
        ])),
      );
    }),
  ).rejects.toMatchObject(violation);

  expect(failures.map((failure) => failure.status)).toEqual([
    "rejected",
    "rejected",
  ]);

  for (const failure of failures) {
    const { reason } = failure as PromiseRejectedResult;
    expect(reason).toMatchObject(violation);
    // The driver error stays available as the cause.
    expect((reason as Error).cause).toMatchObject({ errno: "22P02" });
  }

  expect(log).toEqual(["BEGIN", "OUT OF SCOPE", "ROLLBACK"]);
  // A server with translated messages quotes the text differently.
  expect(
    scopeViolation(
      Object.assign(
        new Error(
          "ungültige Eingabesyntax für Typ boolean: »SYMMETRIA_OUT_OF_SCOPE:conflict:posts:16384«",
        ),
        { code: "22P02" },
      ),
    ),
  ).toMatchObject({
    code: "SYMMETRIA_OUT_OF_SCOPE",
    table: "posts",
    message:
      'symmetria: upsert on "posts" conflicted with a row outside the database scope',
  });
  // Other errors pass through unchanged.
  const other = Object.assign(new Error("invalid input syntax"), {
    code: "22P02",
  });
  expect(scopeViolation(other)).toBe(other);
});

test("a stream cursor still open when the callback returns is unfinished work", async () => {
  const { driver, log } = recordingPool();
  const declare = statement(
    'DECLARE "__symmetria_stream_1" NO SCROLL CURSOR FOR SELECT 1',
  );

  await expect(
    driver.transaction(async (tx) => {
      await tx.execute(declare);
    }),
  ).rejects.toThrow(/finish or break out of every stream\(\)/);
  expect(log.at(-1)).toBe("ROLLBACK");

  await driver.transaction(async (tx) => {
    await tx.execute(declare);
    await tx.execute(statement('CLOSE "__symmetria_stream_1"'));
  });
  expect(log.at(-1)).toBe("COMMIT");
});

test("a savepoint that could not be rolled back fails the transaction around it, whatever its callback catches", async () => {
  const savepoint = "SAVEPOINT symmetria_savepoint_1";
  // The driver gave up waiting for an answer: its own error, no SQLSTATE.
  const unanswered = () => new Error("Query read timeout");
  const gone = () =>
    Object.assign(
      new Error('savepoint "symmetria_savepoint_1" does not exist'),
      { code: "3B001" },
    );

  for (const { inside, refuse, cleanup, cause } of [
    {
      // A statement of the savepoint failed and the rollback was not answered.
      inside: "FAIL",
      refuse: (sql: string) =>
        sql === `ROLLBACK TO ${savepoint}` ? unanswered() : undefined,
      cleanup: [`ROLLBACK TO ${savepoint}`],
      cause: { code: "22012" },
    },
    {
      // The release was answered too late: it took place, and nothing is
      // left to roll back to.
      inside: "inside",
      refuse: (sql: string) =>
        sql === `RELEASE ${savepoint}`
          ? unanswered()
          : sql === `ROLLBACK TO ${savepoint}`
            ? gone()
            : undefined,
      cleanup: [`RELEASE ${savepoint}`, `ROLLBACK TO ${savepoint}`],
      cause: { message: "Query read timeout" },
    },
    {
      // Rolled back, but the release after it was not answered.
      inside: "FAIL",
      refuse: (sql: string) =>
        sql === `RELEASE ${savepoint}` ? unanswered() : undefined,
      cleanup: [`ROLLBACK TO ${savepoint}`, `RELEASE ${savepoint}`],
      cause: { code: "22012" },
    },
  ]) {
    const { driver, log } = recordingPool(10, refuse);
    let nested: unknown;
    let after: unknown;
    const outer = await driver
      .transaction(async (tx) => {
        await tx.execute(statement("before"));
        // The way to go on after a nested transaction failed.
        nested = await tx
          .transaction((step) => step.execute(statement(inside)))
          .catch((error: unknown) => error);
        after = await tx
          .execute(statement("after"))
          .catch((error: unknown) => error);

        return "committed";
      })
      .catch((error: unknown) => error);

    // The nested transaction reports the failed clean-up and what led to
    // it; the statement after it and the transaction fail the same way.
    expect(nested).toBeInstanceOf(Error);
    expect((nested as Error).cause).toMatchObject(cause);
    expect(after).toBe(nested);
    expect(outer).toBe(nested);
    expect(log).toEqual([
      "BEGIN",
      "before",
      savepoint,
      inside,
      ...cleanup,
      "ROLLBACK",
    ]);
  }

  // The savepoint around the failed one is rolled back and answers: the
  // transaction around that one goes on.
  const { driver, log } = recordingPool(10, (sql) =>
    sql === "ROLLBACK TO SAVEPOINT symmetria_savepoint_2"
      ? unanswered()
      : undefined,
  );

  expect(
    await driver.transaction(async (tx) => {
      await tx
        .transaction(async (middle) => {
          await middle
            .transaction((inner) => inner.execute(statement("FAIL")))
            .catch(() => {});
        })
        .catch(() => {});
      await tx.execute(statement("after"));

      return "committed";
    }),
  ).toBe("committed");
  expect(log).toEqual([
    "BEGIN",
    "SAVEPOINT symmetria_savepoint_1",
    "SAVEPOINT symmetria_savepoint_2",
    "FAIL",
    "ROLLBACK TO SAVEPOINT symmetria_savepoint_2",
    "ROLLBACK TO SAVEPOINT symmetria_savepoint_1",
    "RELEASE SAVEPOINT symmetria_savepoint_1",
    "after",
    "COMMIT",
  ]);
});

test("a BEGIN that failed is rolled back, and a ROLLBACK that failed too closes the connection", async () => {
  const lost = new Error("Query read timeout");
  const calls: string[] = [];
  const driver = createPostgresDriver({
    execute: async () => ({ rows: [], affectedRows: 0 }),
    connect: async () => ({
      execute: async (query) => {
        calls.push(query.sql);

        // The answer to BEGIN did not come, and nothing after it is answered.
        throw lost;
      },
      // As in the adapters, the first release counts.
      release: (error) => {
        if (!calls.some((call) => /^(closed|returned)/.test(call))) {
          calls.push(error ? `closed: ${error.message}` : "returned");
        }
      },
      discard: async () => {},
    }),
    cancel: async () => {},
    close: async () => {},
    max: 1,
  });
  let ran = false;

  await expect(
    driver.transaction(async () => {
      ran = true;
    }),
  ).rejects.toBe(lost);
  expect(ran).toBe(false);
  // The server may have opened the transaction all the same.
  expect(calls).toEqual(["BEGIN", "ROLLBACK", "closed: Query read timeout"]);
});

test("a BEGIN the server refused gets no ROLLBACK: a session keeps its own transaction, the pool closes the connection", async () => {
  // The server's answers to a BEGIN it does not accept: inside a block a
  // failed statement has aborted, inside an open block, and when it ends or
  // has ended the session.
  for (const [code, message] of [
    [
      "25P02",
      "current transaction is aborted, commands ignored until end of transaction block",
    ],
    [
      "25001",
      "SET TRANSACTION ISOLATION LEVEL must be called before any query",
    ],
    ["57P01", "terminating connection due to administrator command"],
    ["57P03", "the database system is shutting down"],
    ["08006", "connection failure"],
  ] as const) {
    const calls: string[] = [];
    let connections = 0;
    const driver = createPostgresDriver({
      execute: async () => ({ rows: [], affectedRows: 0 }),
      connect: async () => {
        const id = ++connections;
        let released = false;
        // As in the adapters, the first release counts.
        const end = (how: string) => {
          if (!released) {
            released = true;
            calls.push(`${id}: ${how}`);
          }
        };

        return {
          execute: async (query) => {
            calls.push(`${id}: ${query.sql}`);

            // The first two connections are in that state.
            if (query.sql === "BEGIN" && id < 3) {
              throw Object.assign(new Error(message), { code });
            }

            return { rows: [{ pid: id }], affectedRows: 0 };
          },
          release: (error) =>
            end(error ? `closed, ${error.message}` : "returned"),
          discard: async () => end("discarded"),
        };
      },
      cancel: async () => {},
      close: async () => {},
      max: 4,
    });
    let ran = 0;

    // In a session, a ROLLBACK would end the transaction the session opened
    // by hand, and with it the savepoint its caller goes back to.
    await driver.session(async (session) => {
      await expect(
        session.transaction(async () => {
          ran += 1;
        }),
      ).rejects.toMatchObject({ sqlState: code });
      await session.execute(statement("ROLLBACK TO SAVEPOINT mine"));
    });
    // The pool's own connection is not what the pool left it as: it is
    // closed, and the next transaction gets another one.
    await expect(
      driver.transaction(async () => {
        ran += 1;
      }),
    ).rejects.toMatchObject({ sqlState: code });
    await driver.transaction(async (tx) => {
      ran += 1;
      await tx.execute(statement("SELECT 1"));
    });

    expect(ran).toBe(1);
    expect(calls).toEqual([
      "1: SELECT pg_backend_pid() AS pid",
      "1: BEGIN",
      "1: ROLLBACK TO SAVEPOINT mine",
      "1: discarded",
      "2: BEGIN",
      `2: closed, ${message}`,
      "3: BEGIN",
      "3: SELECT 1",
      "3: COMMIT",
      "3: returned",
    ]);
  }
});

test("a COMMIT answered with ROLLBACK is refused in every spelling, and nothing else is taken for one", () => {
  const refusal =
    "symmetria: the transaction was rolled back, not committed: a statement in it had failed, and PostgreSQL answers the COMMIT of such a transaction with ROLLBACK";
  const commits = [
    "COMMIT",
    "commit",
    "Commit",
    "COMMIT;",
    " COMMIT",
    "COMMIT ",
    "\n\tCOMMIT\n;\n",
    "END",
    "end;",
    "COMMIT WORK",
    "COMMIT TRANSACTION",
    "END WORK",
    "END TRANSACTION",
    "COMMIT AND CHAIN",
    "COMMIT AND NO CHAIN",
    "commit transaction and no chain ;",
    "/* done */ COMMIT",
    "/* a /* nested */ comment */ COMMIT",
    "-- done\nCOMMIT",
    "COMMIT -- done",
    "COMMIT /* done */ WORK /* now */ ; -- over",
    // Empty statements beside it are none: PostgreSQL answers one tag.
    "COMMIT;;",
    ";COMMIT",
    "COMMIT; ;",
    "; COMMIT ;",
    "END;;",
    ";;; commit work ;;;",
    "; -- first\n/* then */ END TRANSACTION AND NO CHAIN ; /* over */ ; -- done",
    `${";".repeat(500)}COMMIT${" ;".repeat(500)}`,
  ];

  for (const sql of commits) {
    expect(() => refuseRolledBackCommit(sql, "ROLLBACK")).toThrow(refusal);
    // A commit that committed.
    expect(() => refuseRolledBackCommit(sql, "COMMIT")).not.toThrow();
  }

  // Statements PostgreSQL answers with ROLLBACK that are no COMMIT: a
  // rollback, a word that only starts like one, several statements at once
  // (the tag is the last one's), COMMIT inside a comment or a string.
  for (const sql of [
    "ROLLBACK",
    "ROLLBACK TO SAVEPOINT symmetria_savepoint_1",
    "ABORT",
    "ENDPOINT",
    "END_OF_DAY",
    "COMMITTED",
    "commit$",
    "COMMIT PREPARED 'transfer'",
    "COMMIT; ROLLBACK",
    "COMMIT; BEGIN; ROLLBACK",
    "END; SELECT 1; ROLLBACK",
    "COMMIT WORK TRANSACTION",
    "COMMIT AND",
    "COMMIT 1",
    "-- COMMIT\nROLLBACK",
    "/* COMMIT */ ROLLBACK",
    "/* /* */ COMMIT */ ROLLBACK",
    "SELECT 'COMMIT'",
    "",
    ";",
    ";;",
    ";ROLLBACK",
    "COMMIT;; ROLLBACK",
    "; COMMIT; SELECT 1",
    "COMMIT; COMMIT",
    "COMMIT ; WORK",
    "COMMIT TRANSACTION AND NO CHAIN NOW",
  ]) {
    expect(() => refuseRolledBackCommit(sql, "ROLLBACK")).not.toThrow();
  }

  // The text is read once, however many comments it starts with.
  const started = performance.now();

  refuseRolledBackCommit(
    `${"/* note */ -- more\n".repeat(50_000)}ROLLBACK`,
    "ROLLBACK",
  );
  expect(() =>
    refuseRolledBackCommit(`${"/* note */ ".repeat(50_000)}COMMIT`, "ROLLBACK"),
  ).toThrow(refusal);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("close() inside a transaction or session of the same driver is refused instead of waiting for itself", async () => {
  const { driver, log } = recordingPool(4);
  const other = recordingPool(4);
  const database = createDatabase({
    schema: schema({ records: { id: int } }),
    driver,
  });
  const refusal = (within: "transaction" | "session") =>
    `symmetria: close() was called inside a ${within}() of the same driver that is still open, and is refused: it waits for that ${within}, which may be waiting for it. Close the driver after the ${within} ends; a shutdown timer or signal handler set inside one counts as inside it, so set it outside transactions and sessions`;

  await driver.transaction(async (tx) => {
    await expect(driver.close()).rejects.toThrow(refusal("transaction"));
    await tx.transaction(async () => {
      await expect(driver.close()).rejects.toThrow(
        "inside a transaction() of the same driver",
      );
    });
    // The transaction goes on, and commits.
    await tx.execute(statement("after the refusal"));
  });
  expect(log.slice(-2)).toEqual(["after the refusal", "COMMIT"]);

  await driver.session(async (session) => {
    for (const close of [() => driver.close(), () => database.$close()]) {
      await expect(close()).rejects.toThrow(refusal("session"));
    }

    await session.transaction(async () => {
      await expect(driver.close()).rejects.toThrow(
        "inside a session() of the same driver",
      );
    });
    await session.execute(statement("still open"));
    // Another driver is not held by this session.
    await other.driver.close();
  });
  expect(log.at(-1)).toBe("still open");

  // A close asked for outside waits for the open transaction; one asked for
  // inside it meanwhile is refused all the same.
  const opened = Promise.withResolvers<void>();
  const closeAsked = Promise.withResolvers<void>();
  const transaction = driver.transaction(async () => {
    opened.resolve();
    await closeAsked.promise;
    await expect(driver.close()).rejects.toThrow("inside a transaction()");
  });

  await opened.promise;

  const closing = driver.close();

  closeAsked.resolve();
  await transaction;
  await closing;

  // A close the callback does not await is refused as well, since nothing
  // tells it from one that is awaited: from a timer set inside that fires
  // while the transaction or session is open, and as the callback's last
  // step. The pool stays open.
  for (const within of ["transaction", "session"] as const) {
    const pool = recordingPool(4);
    const fromTimer = Promise.withResolvers<unknown>();
    let lastStep: Promise<unknown> | undefined;
    const callback = async (inside: {
      execute: (query: CompiledQuery) => Promise<unknown>;
    }) => {
      setTimeout(
        () =>
          fromTimer.resolve(
            pool.driver.close().catch((error: unknown) => error),
          ),
        5,
      );
      await inside.execute(statement("first"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      lastStep = pool.driver.close().catch((error: unknown) => error);
    };

    await (within === "transaction"
      ? pool.driver.transaction(callback)
      : pool.driver.session(callback));

    expect(await fromTimer.promise).toMatchObject({ message: refusal(within) });
    expect(await lastStep).toMatchObject({ message: refusal(within) });
    await pool.driver.execute(statement("after the refusals"));
    expect(pool.log.at(-1)).toBe("after the refusals");
    await pool.driver.close();
  }
});

test("sessions queue their statements and close the connection afterwards", async () => {
  const { driver, log, connections, overlap } = recordingPool();

  await driver.session(async (session) => {
    await Promise.all([
      session.execute(statement("one")),
      session.transaction(async (tx) => {
        await tx.execute(statement("inside"));
        expect(() => session.execute(statement("session inside"))).toThrow(
          /await the session transaction/,
        );
      }),
      session.execute(statement("two")),
    ]);
  });

  expect(overlap()).toBe(1);
  expect(log).toEqual([
    "SELECT pg_backend_pid() AS pid",
    "one",
    "BEGIN",
    "inside",
    "COMMIT",
    "two",
  ]);
  expect(connections).toEqual({ released: 0, discarded: 1 });

  await expect(
    driver.session(async () => {
      throw new Error("failed session");
    }),
  ).rejects.toThrow("failed session");
  expect(connections).toEqual({ released: 0, discarded: 2 });
});

test("node-postgres parameters keep -0 and send Dates as UTC text", () => {
  const instant = new Date("1920-06-01T12:00:00.000Z");
  const parameters = [-0, 0, [-0, 1.5], instant, "text"];

  expect(postgresParameters(parameters, true)).toEqual([
    "-0",
    0,
    '{"-0","1.5"}',
    "1920-06-01T12:00:00.000Z",
    "text",
  ]);
  // Bun.SQL binds numbers and Dates exactly; only arrays become literals.
  expect(postgresParameters(parameters)).toEqual([
    -0,
    0,
    '{"-0","1.5"}',
    instant,
    "text",
  ]);
  expect(postgresParameters([1, "a"], true)).toEqual([1, "a"]);
  expect(() => postgresParameters([new Date("never")], true)).toThrow(
    /valid Dates/,
  );
});

test("databaseError() describes lost and refused connections on both drivers", () => {
  const lost = [
    new Error("Connection terminated unexpectedly"),
    Object.assign(new Error("Connection closed"), {
      code: "ERR_POSTGRES_CONNECTION_CLOSED",
    }),
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    // node-postgres writing to a closed socket: EPIPE looks like a SQLSTATE.
    Object.assign(new Error("write EPIPE"), {
      errno: -32,
      syscall: "write",
      code: "EPIPE",
    }),
    // Any other failed socket call too, such as a write on a closed descriptor.
    Object.assign(new Error("write EBADF"), {
      errno: -9,
      syscall: "write",
      code: "EBADF",
    }),
  ];

  for (const error of lost) {
    expect(databaseError(error)).toEqual({
      kind: "connection",
      sqlState: "08006",
      message: error.message,
    });
    expect(queryError(error)).toBeInstanceOf(ConnectionError);
    expect(sqlState(queryError(error))).toBeUndefined();
  }

  for (const error of [
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    }),
    Object.assign(new Error("Failed to connect"), {
      code: "ERR_POSTGRES_CONNECTION_REFUSED",
    }),
  ]) {
    expect(databaseError(error)).toMatchObject({
      kind: "connection",
      sqlState: "08001",
    });
  }

  // The server ends the session: pg reports `code`, Bun `errno`.
  expect(
    databaseError(
      Object.assign(
        new Error("terminating connection due to administrator command"),
        { code: "57P01" },
      ),
    ),
  ).toMatchObject({ kind: "connection", sqlState: "57P01" });
  expect(
    databaseError({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "08P01" }),
  ).toMatchObject({ kind: "connection" });
  // No connection slot left (server, role or database) or a server that
  // starts or stops: the connection could not be opened, and a retry may.
  for (const error of [
    { code: "53300" },
    { code: "ERR_POSTGRES_SERVER_ERROR", errno: "53300" },
    { code: "57P03" },
  ]) {
    expect(databaseError(error)?.kind).toBe("connection");
    expect(queryError(error)).toBeInstanceOf(ConnectionError);
  }
  expect(databaseError({ code: "53200" })).toMatchObject({ kind: "other" });
  // A cancelled statement leaves the connection usable.
  expect(databaseError({ code: "57014" })).toMatchObject({ kind: "other" });
  expect(databaseError(new Error("symmetria: invalid"))).toBeUndefined();
});

test("a pool request from inside the transactions that hold every connection is refused", async () => {
  const single = recordingPool(1);

  // Awaited, it would wait for the connection its own transaction holds.
  await expect(
    single.driver.transaction(async () => {
      await single.driver.execute(statement("outside"));
    }),
  ).rejects.toThrow(
    "symmetria: this query asks the pool for a connection from inside a transaction that holds the only one, and would wait forever; run it on the transaction's own database (the callback's argument) or raise max",
  );
  expect(single.log).not.toContain("outside");
  await expect(
    single.driver.transaction(() => single.driver.transaction(async () => {})),
  ).rejects.toThrow("would wait forever");
  // The transaction's own connection, and the pool afterwards, work as ever.
  await single.driver.transaction((tx) => tx.execute(statement("inside")));
  await single.driver.execute(statement("after"));
  expect(single.log).toContain("inside");
  expect(single.log).toContain("after");

  const pair = recordingPool(2);

  await pair.driver.transaction(async () => {
    await pair.driver.execute(statement("second connection"));
    await pair.driver.session(async () => {
      await expect(pair.driver.execute(statement("third"))).rejects.toThrow(
        "transactions that hold all 2 of them",
      );
    });
  });
  expect(pair.log).toContain("second connection");
});

test("work a transaction scheduled may use the pool while its COMMIT is on the way", async () => {
  const log: string[] = [];
  const connection = (): PostgresConnection => ({
    execute: async (query) => {
      log.push(query.sql);
      await new Promise((resolve) =>
        setTimeout(resolve, query.sql === "COMMIT" ? 30 : 1),
      );

      return { rows: [], affectedRows: 0 };
    },
    release: () => {},
    discard: async () => {},
  });
  const driver = createPostgresDriver({
    execute: (query) => connection().execute(query),
    connect: async () => connection(),
    cancel: async () => {},
    close: async () => {},
    max: 1,
  });
  let later: Promise<unknown> | undefined;

  await driver.transaction(async (tx) => {
    await tx.execute(statement("INSERT"));
    // Fires during COMMIT, which frees the connection it waits for.
    later = new Promise((resolve, reject) => {
      setTimeout(
        () => driver.execute(statement("later")).then(resolve, reject),
        10,
      );
    });
  });

  await later;
  expect(log).toContain("later");
});

test("$close() from work a transaction started runs once the transaction has ended", async () => {
  const { driver } = recordingPool(4);
  const database = createDatabase({
    schema: schema({ records: { id: int } }),
    driver,
  });
  let closed: Promise<unknown> | undefined;

  await database.$transaction(async () => {
    // A worker started inside the transaction that closes the database later.
    closed = new Promise((resolve, reject) => {
      setTimeout(() => database.$close().then(resolve, reject), 20);
    });
  });

  await expect(closed!).resolves.toBeUndefined();
});

test("a session ended for a transaction's time limit is a lost connection", () => {
  // idle_in_transaction_session_timeout and transaction_timeout end the session.
  for (const code of ["25P03", "25P04"]) {
    expect(
      databaseError(
        Object.assign(new Error("terminating connection due to timeout"), {
          code,
        }),
      ),
    ).toMatchObject({ kind: "connection", sqlState: code });
  }

  // Other states of class 25 are mistakes in the statement, not the connection.
  expect(
    databaseError(
      Object.assign(new Error("read-only transaction"), { code: "25006" }),
    ),
  ).toMatchObject({ kind: "other" });
});

test("a reserved Bun.SQL connection released with an error is closed, whatever its code", async () => {
  const calls: string[] = [];
  const reserved = {
    release: () => {
      calls.push("release");
    },
    close: async () => {
      calls.push("close");
    },
  };

  releaseReserved(reserved);
  // Every server error has this code on Bun; it was taken for a lost socket,
  // and the connection went back to the pool.
  releaseReserved(
    reserved,
    Object.assign(new Error("could not roll back"), {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "XX000",
    }),
  );
  releaseReserved(
    reserved,
    Object.assign(new Error("connection closed"), {
      code: "ERR_POSTGRES_CONNECTION_CLOSED",
    }),
  );
  releaseReserved(reserved, new Error("anything else"));

  expect(calls).toEqual(["release", "close", "close", "close"]);
});

test("a reserved Bun.SQL connection on which a statement failed without the server's answer is closed when released", async () => {
  const released = async (failure?: Error) => {
    const calls: string[] = [];
    const connection = reservedConnection(
      {
        release: () => {
          calls.push("release");
        },
        close: async () => {
          calls.push("close");
        },
      },
      async () => {
        if (failure) {
          throw failure;
        }

        return { rows: [], affectedRows: 0 };
      },
    );

    await connection.execute(statement("BEGIN")).catch(() => {});
    connection.release();
    connection.release();

    return calls;
  };

  expect(await released()).toEqual(["release"]);
  // The server refused the statement: the session is where it was.
  expect(
    await released(
      Object.assign(new Error("division by zero"), {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "22012",
      }),
    ),
  ).toEqual(["release"]);
  // Symmetria refused a value before anything was sent.
  expect(
    await released(new Error("symmetria: parameters must be valid Dates")),
  ).toEqual(["release"]);
  // No answer: the statement may have run, BEGIN included.
  expect(
    await released(
      Object.assign(new Error("Connection closed"), {
        code: "ERR_POSTGRES_CONNECTION_CLOSED",
      }),
    ),
  ).toEqual(["close"]);
  expect(await released(new TypeError("no binary form"))).toEqual(["close"]);
});

type Sent = {
  readonly client: number;
  readonly name?: string;
  readonly text: string;
  readonly values?: unknown[];
};

/**
 * The node-postgres adapter over clients that answer from `respond` instead
 * of a server: an Error is thrown, a string is the command tag of an answer
 * without rows, anything else is the rows. `sent` lists what each client was
 * asked, `closed` the clients the pool has ended.
 *
 * With `wire`, a client has what the adapter closes a prepared statement
 * with, as a node-postgres client does: `connection.close()`, listed in
 * `sent` as `Close <name>`, and `connection.parsedStatements`, the names the
 * client has prepared (`holds`). Its answers then come without a timer.
 */
const scriptedNodePostgres = (
  respond: (sent: Sent) => unknown,
  options: { max?: number; prepare?: boolean; wire?: boolean } = {},
) => {
  const { wire, ...poolOptions } = options;
  const sent: Sent[] = [];
  const closed: number[] = [];
  const holding: Record<string, unknown>[] = [];
  let clients = 0;

  class Client extends EventEmitter {
    readonly id = clients++;
    // What the pool reads before it takes a client back.
    readonly _queryable = true;
    readonly _ending = false;
    readonly connection = wire
      ? {
          parsedStatements: (holding[this.id] = {} as Record<string, unknown>),
          close: ({ name }: { name: string }) => {
            sent.push({ client: this.id, text: `Close ${name}` });
          },
        }
      : undefined;

    connect(done: (error?: Error) => void) {
      queueMicrotask(() => done());
    }

    end(done?: () => void) {
      closed.push(this.id);
      done?.();
    }

    async query(
      config: string | { name?: string; text: string; values?: unknown[] },
      values?: unknown[],
    ) {
      const asked: Sent =
        typeof config === "string"
          ? { client: this.id, text: config, ...(values ? { values } : {}) }
          : { client: this.id, ...config };

      // The settings every new connection asks for are not the test's.
      if (!asked.text.startsWith("SET DateStyle")) {
        sent.push(asked);
      }

      // Calls made together are all on their way before any is answered.
      await (wire
        ? Promise.resolve()
        : new Promise((resolve) => setTimeout(resolve, 1)));

      const answer = respond(asked);

      if (answer instanceof Error) {
        throw answer;
      }

      // node-postgres counts a name as prepared once the server parsed it.
      if (this.connection && asked.name) {
        this.connection.parsedStatements[asked.name] = asked.text;
      }

      if (typeof answer === "string") {
        return { rows: [], rowCount: 0, command: answer };
      }

      const rows = (answer as unknown[] | undefined) ?? [];

      return { rows, rowCount: rows.length };
    }
  }

  return {
    driver: nodePostgres({ prepare: true, max: 3, ...poolOptions, Client }),
    sent,
    closed,
    /** The names a client has prepared, by node-postgres's own count. */
    holds: (client: number) => Object.keys(holding[client] ?? {}),
    /** What one client was asked, as the statement's name or its text. */
    asked: (client: number) =>
      sent
        .filter((entry) => entry.client === client)
        .map((entry) => entry.name ?? entry.text),
  };
};

const stalePlan = () =>
  Object.assign(new Error("cached plan must not change result type"), {
    code: "0A000",
  });

test("node-postgres: every connection whose prepared statement went stale runs it once more under the new name", async () => {
  const lookup = { sql: "SELECT n FROM items WHERE id = $1", parameters: [1] };
  let retyped = false;
  const { driver, asked } = scriptedNodePostgres((query) =>
    retyped && query.name === "symmetria_0" ? stalePlan() : [{ n: 1 }],
  );

  // Three calls at once: each connection prepares the statement.
  await Promise.all([1, 2, 3].map(() => driver.execute(lookup)));
  retyped = true;

  // All three are refused, and only the first still finds the old name
  // registered: every one of them runs again.
  expect(
    await Promise.all([1, 2, 3].map(() => driver.execute(lookup))),
  ).toEqual([1, 2, 3].map(() => ({ rows: [{ n: 1 }], affectedRows: 1 })));

  for (const client of [0, 1, 2]) {
    expect(asked(client)).toEqual([
      "symmetria_0",
      "symmetria_0",
      'DEALLOCATE "symmetria_0"',
      "symmetria_1",
    ]);
  }

  await driver.close();
});

test("node-postgres: a statement refused again after it was prepared anew fails after that one run", async () => {
  const lookup = { sql: "SELECT n FROM items WHERE id = $1", parameters: [1] };
  const { driver, asked } = scriptedNodePostgres(
    (query) => (query.name ? stalePlan() : []),
    { max: 1 },
  );

  for (const names of [
    ["symmetria_0", "symmetria_1"],
    ["symmetria_1", "symmetria_2"],
  ]) {
    await expect(driver.execute(lookup)).rejects.toMatchObject({
      sqlState: "0A000",
    });
    expect(asked(0).splice(-3)).toEqual([
      names[0]!,
      `DEALLOCATE "${names[0]}"`,
      names[1]!,
    ]);
  }

  expect(asked(0)).toHaveLength(6);
  await driver.close();
});

test("node-postgres: a stale statement keeps its place among the named ones", async () => {
  let stale: string | undefined;
  const { driver, sent } = scriptedNodePostgres(
    (query) => (query.name && query.name === stale ? stalePlan() : []),
    { max: 1 },
  );
  const statement = (ordinal: number) => ({
    sql: `SELECT ${ordinal} WHERE $1`,
    parameters: [true],
  });
  const name = async (ordinal: number) => {
    await driver.execute(statement(ordinal));

    return sent.at(-1)!.name;
  };

  // 500 texts get a name; the next one is sent unnamed.
  for (let ordinal = 0; ordinal < 500; ordinal += 1) {
    await driver.execute(statement(ordinal));
  }

  expect(await name(7)).toBe("symmetria_7");
  expect(await name(500)).toBeUndefined();

  // The stale text gives up its name for a new one: still 500 names.
  stale = "symmetria_7";
  expect(await name(7)).toBe("symmetria_500");
  expect(await name(7)).toBe("symmetria_500");
  expect(await name(500)).toBeUndefined();
  expect(await name(8)).toBe("symmetria_8");

  await driver.close();
});

test("node-postgres: when every name is taken, a text that comes again takes the name of one that did not", async () => {
  const { driver, sent, asked, holds } = scriptedNodePostgres(() => [], {
    max: 1,
    wire: true,
  });
  const statement = (ordinal: number) => ({
    sql: `SELECT ${ordinal} WHERE $1`,
    parameters: [true],
  });
  const name = async (ordinal: number) => {
    await driver.execute(statement(ordinal));

    return sent.at(-1)!.name;
  };

  for (let ordinal = 0; ordinal < 500; ordinal += 1) {
    await driver.execute(statement(ordinal));
  }

  // The first text runs again: it is one to keep.
  expect(await name(0)).toBe("symmetria_0");
  // A text new to the pool is sent unnamed, as every one-off text is.
  expect(await name(500)).toBeUndefined();
  expect(await name(501)).toBeUndefined();
  expect(holds(0)).toHaveLength(500);
  expect(sent.some((entry) => entry.text.startsWith("Close"))).toBe(false);

  // It comes again: the oldest text that did not run again gives its name
  // up, and the connection closes that statement ahead of this one.
  expect(await name(500)).toBe("symmetria_500");
  expect(asked(0).slice(-2)).toEqual(["Close symmetria_1", "symmetria_500"]);
  expect(holds(0)).toHaveLength(500);
  expect(holds(0)).not.toContain("symmetria_1");
  // From then on it is prepared, and so is the text that kept running.
  expect(await name(500)).toBe("symmetria_500");
  expect(await name(0)).toBe("symmetria_0");
  // The text that lost its name is new again: unnamed once, then named.
  expect(await name(1)).toBeUndefined();
  expect(await name(1)).toBe("symmetria_501");
  expect(asked(0).slice(-2)).toEqual(["Close symmetria_2", "symmetria_501"]);

  // However many one-off texts pass, the connection holds 500 statements
  // and the texts that keep running keep their names.
  for (let ordinal = 1000; ordinal < 6000; ordinal += 1) {
    await driver.execute(statement(ordinal));

    if (ordinal % 100 === 0) {
      await driver.execute(statement(0));
      await driver.execute(statement(500));
    }
  }

  expect(holds(0)).toHaveLength(500);
  expect(await name(0)).toBe("symmetria_0");
  expect(await name(500)).toBe("symmetria_500");
  expect(sent.filter((entry) => entry.text.startsWith("Close"))).toHaveLength(
    2,
  );

  await driver.close();
});

test("node-postgres: each connection closes a name given up where it prepared it, however far behind it is", async () => {
  const { driver, sent, asked, holds } = scriptedNodePostgres(() => [], {
    max: 2,
    wire: true,
  });
  const statement = (ordinal: number) => ({
    sql: `SELECT ${ordinal} WHERE $1`,
    parameters: [true],
  });
  const both = (ordinal: number) =>
    Promise.all([
      driver.execute(statement(ordinal)),
      driver.execute(statement(ordinal)),
    ]);
  const twice = async (ordinal: number) => {
    await driver.execute(statement(ordinal));
    await driver.execute(statement(ordinal));
  };
  const closes = (client: number) =>
    asked(client).filter((text) => text.startsWith("Close"));

  // Both connections prepare the first two texts; one of them, the rest.
  await both(0);
  await both(1);

  for (let ordinal = 2; ordinal < 500; ordinal += 1) {
    await driver.execute(statement(ordinal));
  }

  const busy = sent.at(-1)!.client;
  const idle = 1 - busy;

  expect(holds(idle)).toEqual(["symmetria_0", "symmetria_1"]);

  // Texts that come twice take the names of the texts that ran once; the
  // first two ran twice and are passed over until those are gone.
  for (let ordinal = 1000; ordinal < 1498; ordinal += 1) {
    await twice(ordinal);
  }

  expect(closes(busy)).toHaveLength(498);
  expect(closes(busy)).not.toContain("Close symmetria_0");
  expect(closes(idle)).toEqual([]);

  // The next one takes the first name, which both connections prepared.
  await twice(1498);
  expect(asked(busy).slice(-2)).toEqual(["Close symmetria_0", "symmetria_998"]);
  // The other connection closes it ahead of its next named statement, and
  // none of the 498 it never prepared.
  await both(1);
  expect(asked(idle).slice(-2)).toEqual(["Close symmetria_0", "symmetria_1"]);
  expect(closes(idle)).toEqual(["Close symmetria_0"]);
  expect(holds(idle)).toEqual(["symmetria_1"]);

  // Far more names are given up than the pool lists while one connection
  // runs nothing: it then closes every statement it has whose name is no
  // longer a text's.
  await driver.execute(statement(1));

  const waiting = 1 - sent.at(-1)!.client;
  const held = holds(waiting);
  const closedBefore = closes(waiting).length;

  expect(held).toContain("symmetria_1");

  for (let ordinal = 2000; ordinal < 4600; ordinal += 1) {
    await twice(ordinal);
  }

  expect(holds(waiting)).toEqual(held);
  expect(holds(1 - waiting)).toHaveLength(500);
  await both(4599);
  expect(closes(waiting).slice(closedBefore)).toEqual(
    held.map((name) => `Close ${name}`),
  );
  expect(holds(waiting)).toEqual([sent.at(-1)!.name!]);
  expect(holds(1 - waiting)).toHaveLength(500);

  await driver.close();
});

test("node-postgres: a stale statement inside a transaction fails it, and the next one prepares anew", async () => {
  const lookup = { sql: "SELECT n FROM items WHERE id = $1", parameters: [1] };
  let aborted = false;
  const { driver, asked, closed } = scriptedNodePostgres(
    (query) => {
      if (query.name === "symmetria_0") {
        aborted = true;

        return stalePlan();
      }

      if (query.text === "ROLLBACK") {
        aborted = false;
      }

      // Nothing runs in an aborted transaction.
      return aborted
        ? Object.assign(
            new Error(
              "current transaction is aborted, commands ignored until end of transaction block",
            ),
            { code: "25P02" },
          )
        : [{ n: 1 }];
    },
    { max: 1 },
  );

  await expect(
    driver.transaction((tx) => tx.execute(lookup)),
  ).rejects.toMatchObject({
    sqlState: "0A000",
    message: "cached plan must not change result type",
  });
  expect(await driver.transaction((tx) => tx.execute(lookup))).toEqual({
    rows: [{ n: 1 }],
    affectedRows: 1,
  });
  expect(asked(0)).toEqual([
    "BEGIN",
    "symmetria_0",
    'DEALLOCATE "symmetria_0"',
    "ROLLBACK",
    "BEGIN",
    "symmetria_1",
    "COMMIT",
  ]);
  // The connection was healthy throughout.
  expect(closed).toEqual([]);

  await driver.close();
});

test("node-postgres: a named statement that fails without a server error leaves the rest of the transaction unnamed and costs the connection", async () => {
  const lookup = { sql: "SELECT n FROM items WHERE id = $1", parameters: [1] };
  // node-postgres gives up on its own, as when a value's toPostgres() throws
  // while the statement is bound: the server has then dropped the statement
  // that node-postgres still counts as prepared.
  const gaveUp = new Error("no text for this value");
  let fail = true;
  const { driver, asked, closed } = scriptedNodePostgres(
    (query) => (query.name && fail ? gaveUp : [{ n: 1 }]),
    { max: 1 },
  );

  const [refused, after] = await driver.transaction(async (tx) => [
    await tx
      .transaction((savepoint) => savepoint.execute(lookup))
      .catch((error: unknown) => error),
    await tx.execute(lookup),
  ]);

  expect(refused).toBe(gaveUp);
  expect(after).toEqual({ rows: [{ n: 1 }], affectedRows: 1 });
  expect(asked(0)).toEqual([
    "BEGIN",
    "SAVEPOINT symmetria_savepoint_1",
    "symmetria_0",
    "ROLLBACK TO SAVEPOINT symmetria_savepoint_1",
    "RELEASE SAVEPOINT symmetria_savepoint_1",
    // The same text, sent without its name.
    lookup.sql,
    "COMMIT",
  ]);
  // The pool closed that connection; the next call gets a new one, which
  // prepares the statement itself.
  expect(closed).toEqual([0]);

  fail = false;
  await driver.execute(lookup);
  expect(asked(1)).toEqual(["symmetria_0"]);
  expect(closed).toEqual([0]);

  await driver.close();
});

test("node-postgres: a connection on which a statement of a transaction failed without the server's answer is closed, whatever the statement", async () => {
  const lookup = { sql: "SELECT n FROM items WHERE id = $1", parameters: [1] };
  const cursor = 'DECLARE "__symmetria_stream_1" NO SCROLL CURSOR FOR SELECT 1';

  for (const prepare of [false, true]) {
    for (const late of [
      "BEGIN",
      "SELECT 1",
      lookup.sql,
      cursor,
      "SAVEPOINT symmetria_savepoint_1",
      "RELEASE SAVEPOINT symmetria_savepoint_1",
      "COMMIT",
      "ROLLBACK",
    ]) {
      let answered = false;
      // node-postgres stops waiting after `query_timeout`, while the
      // statement is with the server, which may run it: BEGIN has then
      // opened a transaction, COMMIT has ended one.
      const { driver, asked, closed, sent } = scriptedNodePostgres(
        (query) =>
          !answered && query.text === late
            ? new Error("Query read timeout")
            : [],
        { max: 1, prepare },
      );
      const failed = await driver
        .transaction(async (tx) => {
          await tx.execute(statement("SELECT 1"));
          await tx.execute(lookup);
          await tx.execute(statement(cursor));
          await tx.execute(statement('CLOSE "__symmetria_stream_1"'));
          await tx.transaction((nested) =>
            nested.execute(statement("SELECT 2")),
          );

          if (late === "ROLLBACK") {
            throw new Error("callback failed");
          }
        })
        .catch((error: Error) => error.message);
      const mark = `${late}, prepare: ${prepare}`;

      expect([mark, failed]).toEqual([
        mark,
        late === "ROLLBACK" ? "callback failed" : "Query read timeout",
      ]);
      // Rolled back where a statement could still be sent, and closed.
      expect([mark, asked(0).at(-1)]).toEqual([mark, "ROLLBACK"]);
      expect([mark, closed]).toEqual([mark, [0]]);

      // The pool's next call gets a connection of its own.
      answered = true;
      await driver.execute(statement("SELECT 3"));
      // By its text: with `prepare`, one read without values has a name too.
      expect([
        mark,
        sent.filter((entry) => entry.client === 1).map((entry) => entry.text),
      ]).toEqual([mark, ["SELECT 3"]]);
      await driver.close();
    }
  }
});

test("node-postgres: a pooled connection whose BEGIN the server refused is closed, and the next transaction gets a new one", async () => {
  // The connection was left inside a transaction block that a failed
  // statement has aborted.
  const { driver, asked, closed } = scriptedNodePostgres(
    (query) =>
      query.client === 0 && query.text === "BEGIN"
        ? Object.assign(
            new Error(
              "current transaction is aborted, commands ignored until end of transaction block",
            ),
            { code: "25P02" },
          )
        : [],
    { max: 1 },
  );

  await expect(
    driver.transaction((tx) => tx.execute(statement("SELECT 1"))),
  ).rejects.toMatchObject({ sqlState: "25P02" });
  expect(asked(0)).toEqual(["BEGIN"]);
  expect(closed).toEqual([0]);

  await driver.transaction((tx) => tx.execute(statement("SELECT 1")));
  // `prepare` is on: the read is sent by its name, also without values.
  expect(asked(1)).toEqual(["BEGIN", "symmetria_0", "COMMIT"]);
  await driver.close();
});

test("node-postgres: a COMMIT that the server answers with ROLLBACK fails the transaction", async () => {
  // PostgreSQL's answer when a failed statement had aborted the transaction.
  const { driver, asked, closed } = scriptedNodePostgres(
    (query) => (query.text === "COMMIT" ? "ROLLBACK" : []),
    { max: 1 },
  );

  await expect(
    driver.transaction((tx) => tx.execute(statement("SELECT 1"))),
  ).rejects.toThrow(
    "symmetria: the transaction was rolled back, not committed: a statement in it had failed, and PostgreSQL answers the COMMIT of such a transaction with ROLLBACK",
  );
  // `prepare` is on: the read is sent by its name, also without values.
  expect(asked(0)).toEqual(["BEGIN", "symmetria_0", "COMMIT", "ROLLBACK"]);
  // Every statement was answered: the connection stays in the pool.
  expect(closed).toEqual([]);
  await driver.close();
});

test("node-postgres: a named statement gets its JSON parameters as text, and one JSON cannot hold fails before it is sent", async () => {
  const bytes = Buffer.from([1, 2]);
  const custom = { toPostgres: () => "(1,2)" };
  const document = { owner: "ada", tags: ["a"] };
  const statement = (...parameters: unknown[]) => ({
    sql: "SELECT $1, $2, $3, $4",
    parameters,
  });
  const named = scriptedNodePostgres(() => [], { max: 1 });

  await named.driver.execute(statement(document, bytes, custom, null));
  // Bytes and values that convert themselves stay node-postgres's to send.
  expect(named.sent[0]).toMatchObject({
    name: "symmetria_0",
    values: ['{"owner":"ada","tags":["a"]}', bytes, custom, null],
  });
  expect(named.sent[0]!.values![2]).toBe(custom);

  const circular: Record<string, unknown> = {};
  const refusal = new Error("no JSON for this");

  circular.self = circular;

  for (const [unserializable, thrown] of [
    [{ balance: 10n }, TypeError],
    [circular, TypeError],
    [
      {
        toJSON: () => {
          throw refusal;
        },
      },
      refusal,
    ],
  ] as const) {
    const failed = await named.driver
      .transaction((tx) => tx.execute(statement(unserializable, 1, 2, 3)))
      .catch((error: unknown) => error);

    if (thrown === refusal) {
      expect(failed).toBe(refusal);
    } else {
      expect(failed).toBeInstanceOf(thrown as typeof TypeError);
    }
  }

  // None of the three statements reached the connection, only the
  // transactions around them, and the pool keeps the connection.
  expect(named.asked(0).slice(1)).toEqual([
    "BEGIN",
    "ROLLBACK",
    "BEGIN",
    "ROLLBACK",
    "BEGIN",
    "ROLLBACK",
  ]);
  expect(named.closed).toEqual([]);
  await named.driver.close();

  // An unnamed statement is sent as before, its values node-postgres's to
  // convert: nothing about it can go out of step.
  const unnamed = scriptedNodePostgres(() => [], { max: 1, prepare: false });

  await unnamed.driver.execute(statement(document, bytes, custom, null));
  expect(unnamed.sent[0]!.name).toBeUndefined();
  expect(unnamed.sent[0]!.values).toEqual([document, bytes, custom, null]);
  expect(unnamed.sent[0]!.values![0]).toBe(document);
  await unnamed.driver.close();
});

test("a database error's stack starts with its own class, and its name is an own property", () => {
  const classes = {
    "23505": UniqueViolation,
    "23503": ForeignKeyViolation,
    "23502": NotNullViolation,
    "23514": CheckViolation,
    "23P01": ExclusionViolation,
    "40001": SerializationFailure,
    "40P01": DeadlockDetected,
    "08006": ConnectionError,
    "22012": QueryError,
  };

  for (const [state, Class] of Object.entries(classes)) {
    // As node-postgres reports it (with a `line` of the server's source,
    // which JavaScriptCore takes for the line of the error) and as Bun.SQL.
    for (const driverError of [
      Object.assign(new Error("refused"), { code: state, line: "666" }),
      Object.assign(new Error("refused"), {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: state,
      }),
    ]) {
      const error = queryError(driverError) as Error;

      expect(error).toBeInstanceOf(Class);
      expect(error.constructor).toBe(Class);
      expect(error.name).toBe(Class.name);
      expect(error.stack!.split("\n")[0]).toBe(`${Class.name}: refused`);
      expect(Object.keys(error)).toContain("name");
      expect(JSON.parse(JSON.stringify(error)).name).toBe(Class.name);
      expect(String(error)).toBe(`${Class.name}: refused`);
    }
  }
});

test("a database error names the statement it answers, and keeps the first one", async () => {
  const refused = () =>
    Object.assign(new Error("duplicate key"), {
      code: "23505",
      table: "users",
      constraint: "users_email_key",
    });
  const first = { sql: "INSERT 1", parameters: ["secret"] };
  const error = queryError(refused(), first) as QueryError;

  expect(error.sql).toBe("INSERT 1");
  expect(error.parameters).toEqual(["secret"]);
  expect(Object.keys(error)).toContain("sql");
  expect(Object.keys(error)).not.toContain("parameters");
  expect(JSON.stringify(error)).not.toContain("secret");
  expect(error.message).toBe("duplicate key");
  // Reported again for a statement that never ran, it still names the first.
  expect(queryError(error, { sql: "INSERT 2", parameters: [] })).toBe(error);
  expect(error.sql).toBe("INSERT 1");
  // Without a statement nothing is claimed.
  expect((queryError(refused()) as QueryError).sql).toBeUndefined();

  // Through a driver: the pool's own statements, a transaction's, a
  // savepoint's and a session's.
  const { driver } = recordingPool(2);
  const failure = (run: () => Promise<unknown>) =>
    run().then(
      () => {
        throw new Error("expected a failure");
      },
      (reason: unknown) => reason as QueryError,
    );
  const direct = await failure(() =>
    driver.execute({ sql: "FAIL", parameters: [1, 2] }),
  );

  expect(direct).toBeInstanceOf(QueryError);
  expect(direct.sql).toBe("FAIL");
  expect(direct.parameters).toEqual([1, 2]);

  const inTransaction = await failure(() =>
    driver.transaction(async (transaction) => {
      await transaction.execute(statement("SELECT 1"));
      await transaction.transaction((savepoint) =>
        savepoint.execute({ sql: "FAIL", parameters: ["inside"] }),
      );
    }),
  );

  expect(inTransaction.sql).toBe("FAIL");
  expect(inTransaction.parameters).toEqual(["inside"]);
  expect(
    (
      await failure(() =>
        driver.session((session) =>
          session.execute({ sql: "FAIL", parameters: ["session"] }),
        ),
      )
    ).parameters,
  ).toEqual(["session"]);

  const begin = recordingPool(1, (sql) =>
    sql === "BEGIN"
      ? Object.assign(new Error("no"), { code: "25001" })
      : undefined,
  );

  expect(
    (await failure(() => begin.driver.transaction(async () => {}))).sql,
  ).toBe("BEGIN");
});

test("a recorded call site replaces a database error's frames and follows Symmetria's own", async () => {
  const before = callSites();

  try {
    callSites(true);

    // Async functions, which keep their frames: Bun folds a function that
    // only returns a call into its caller.
    const site = await (async function applicationCode() {
      const recorded = callSite();

      await Promise.resolve();

      return recorded;
    })();

    expect(site).toBeDefined();
    // The library's own statements record nothing.
    expect(withoutCallSite(() => callSite())).toBeUndefined();

    const database = located(
      queryError(Object.assign(new Error("refused"), { code: "23505" })),
      site,
    ) as Error;

    expect(database.stack!.split("\n")[0]).toBe("UniqueViolation: refused");
    expect(database.stack).toContain("applicationCode");
    expect(database.stack).not.toContain("queryError");
    expect(database.stack).not.toContain("callSite");

    // Symmetria's own error keeps its frames; the site's follow, once.
    const own = await (async function madeDeepInside() {
      const error = new NotFoundError("symmetria: nothing", "users");

      await Promise.resolve();

      return error;
    })();

    located(own, site);
    located(own, site);
    expect(own.stack).toContain("madeDeepInside");
    expect(own.stack!.split("applicationCode")).toHaveLength(2);

    // An error the application threw is the application's.
    const foreign = new Error("mine");
    const stack = foreign.stack;

    expect(located(foreign, site).stack).toBe(stack);
    expect(located("text", site)).toBe("text");

    // A site that is only where execution started gives way to the real one.
    const started = await (async function startedByAnAwait() {
      const recorded = callSite();

      await Promise.resolve();

      return recorded;
    })();
    const twice = queryError(
      Object.assign(new Error("refused"), { code: "22012" }),
    ) as Error;

    located(twice, started, undefined, false);
    expect(twice.stack).toContain("startedByAnAwait");
    located(twice, site);
    expect(twice.stack).toContain("applicationCode");
    expect(twice.stack).not.toContain("startedByAnAwait");
    located(twice, started);
    expect(twice.stack).toContain("applicationCode");

    callSites(false);
    expect(callSite()).toBeUndefined();
    expect(callSites("auto")).toBe(typeof Bun !== "undefined");
  } finally {
    callSites(before);
  }
});

test("violated columns are read from the schema by the constraint's name, or not at all", () => {
  const model = schema({
    members: table({
      id: int.auto,
      email: text.unique,
      nick: text.named("NICK").nullable,
      team: int,
      note: text.nullable,
    })
      .indexes(({ team, nick, email }) => ({
        teamNick: index(team, nick.descending).unique,
        lowered: index(sql<string>`lower(${email})`).unique,
        plain: index(team),
      }))
      .checks((member) => ({
        quoted: member.note.isNot('say "team"'),
        ordered: member.team.atLeast(member.id),
      })),
  });
  const members = model
    .$snapshot()
    .tables.find((entry) => entry.name === "members")!;
  const columns = (kind: string, constraint?: string, column?: string) =>
    violatedColumns(members, {
      kind,
      table: "members",
      ...(constraint ? { constraint } : {}),
      ...(column ? { column } : {}),
    });

  expect(columns("unique", "members_pkey")).toEqual(["id"]);
  expect(columns("unique", "members_email_key")).toEqual(["email"]);
  expect(columns("unique", "members_team_nick_idx")).toEqual(["team", "nick"]);
  // An expression is no column, and an index that is not unique no key.
  expect(columns("unique", "members_lowered_idx")).toBeUndefined();
  expect(columns("unique", "members_plain_idx")).toBeUndefined();
  expect(columns("unique", "made_by_hand")).toBeUndefined();
  expect(columns("unique")).toBeUndefined();
  expect(columns("not-null", undefined, "NICK")).toEqual(["nick"]);
  expect(columns("not-null", undefined, "nowhere")).toBeUndefined();
  // A quoted word inside a text is no column; two columns are both named.
  expect(columns("check", "members_quoted_check")).toEqual(["note"]);
  expect(columns("check", "members_ordered_check")).toEqual(["team", "id"]);
  expect(columns("check", "members_other_check")).toBeUndefined();
  expect(columns("exclusion", "members_email_key")).toBeUndefined();
  expect(columns("foreign-key", "members_team_fkey")).toBeUndefined();
  // Another table's constraint, even under the same name.
  expect(
    violatedColumns(members, {
      kind: "unique",
      table: "people",
      constraint: "members_email_key",
    }),
  ).toBeUndefined();
  expect(
    violatedColumns(members, { kind: "unique", constraint: "members_pkey" }),
  ).toBeUndefined();
});
