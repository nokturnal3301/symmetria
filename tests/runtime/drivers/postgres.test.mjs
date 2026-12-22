import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { types } from "pg";
import {
  schema,
  table,
  int,
  text,
  bool,
  bigint,
  numeric,
  oneOf,
  jsonb,
  timestamptz,
  uuid,
  prepare,
  createDatabase,
  createProfiler,
  databaseError,
  sql,
} from "../../../packages/runtime/dist/index.js";
import { postgres as pg } from "../../../packages/runtime/dist/pg.js";
import { testDatabase } from "../../../packages/kit/dist/testing.js";

const url = process.env.SYMMETRIA_TEST_DATABASE_URL;
// Through a transaction-pooling PgBouncer, Bun.SQL needs unnamed statements
// and tests of session state (pids, SET, temporary tables, locks) do not apply.
const pooled = process.env.SYMMETRIA_TEST_TRANSACTION_POOLING === "1";
const adapters = [["pg", pg]];

if (typeof Bun !== "undefined") {
  const { postgres } = await import("../../../packages/runtime/dist/bun.js");
  adapters.push([
    "Bun.SQL",
    pooled ? (options) => postgres({ ...options, prepare: false }) : postgres,
  ]);
}

for (const [name, driver] of adapters) {
  test(`${name}: lossless values, prepared queries, nested results and transactions`, {
    skip: !url,
  }, async () => {
    const users = table({
      id: int,
      name: text,
    });

    const model = schema({
      users,
      posts: table({
        id: int,
        author: users,
        value: bigint,
        amounts: numeric(30, 2).array,
        active: bool,
        doc: jsonb(),
        created: timestamptz,
      }),
    });
    const fixture = await testDatabase({
      url,
      schema: model,
      driver,
      max: 1,
    });
    const db = fixture.database;
    const created = new Date("2026-01-01T12:00:00.000Z");

    try {
      await db.users.insert({ id: 1, name: "Ada" });
      await db.posts.insert({
        id: 1,
        authorId: 1,
        value: 9007199254740993n,
        amounts: ["9007199254740993.01", "-0.01"],
        active: true,
        doc: { nested: [true, null] },
        created,
      });
      const lookup = prepare({ id: int }, (p) =>
        db.users(
          (user) => ({
            name: user.name,
            posts: user.posts((post) => ({
              value: post.value,
              amounts: post.amounts,
              active: post.active,
              doc: post.doc,
              created: post.created,
            })),
          }),
          { where: (user) => user.id.is(p.id) },
        ),
      );
      const expected = [
        {
          name: "Ada",
          posts: [
            {
              value: 9007199254740993n,
              amounts: ["9007199254740993.01", "-0.01"],
              active: true,
              doc: { nested: [true, null] },
              created,
            },
          ],
        },
      ];
      assert.deepEqual(await lookup.execute({ id: 1 }), expected);
      assert.deepEqual(await lookup({ id: 1 }), expected);
      assert.deepEqual(await lookup.execute({ id: 2 }), []);
      const modern = db.users(
        ({ name, posts }) => ({
          name,
          posts: posts(
            ({ value, amounts, active, doc, created }) => ({
              value,
              amounts,
              active,
              doc,
              created,
            }),
            { orderBy: ({ id }) => id.descending, limit: 3 },
          ),
        }),
        { where: ({ id }) => id.is(1), limit: 20 },
      );
      assert.deepEqual(await modern, expected);
      assert.deepEqual(await modern({ limit: 1 }), expected);
      const totals = await db.users(({ posts }) => ({
        total: posts.sum.value,
        last: posts.maximum.created,
      }));
      assert.deepEqual(totals, [{ total: "9007199254740993", last: created }]);
      const literals = prepare(
        { active: bool, count: int, label: oneOf("typed", "other") },
        (p) =>
          db.users(() => ({
            active: p.active,
            count: p.count,
            label: p.label,
            nested: { active: p.active, count: p.count, label: p.label },
          })),
      );
      assert.deepEqual(
        await literals.execute({ active: true, count: 2, label: "typed" }),
        [
          {
            active: true,
            count: 2,
            label: "typed",
            nested: { active: true, count: 2, label: "typed" },
          },
        ],
      );
      const update = prepare({ name: text }, (p) =>
        db.users.byId(1).update({ name: p.name }),
      );
      assert.deepEqual(await update({ name: "Grace" }), {
        affectedRows: 1,
      });
      let leaked;
      await assert.rejects(
        db.$transaction(async (tx) => {
          leaked = tx;
          await tx.users.update({ name: "temporary" }).all();
          await tx.$transaction(async (nested) => {
            await nested.users.insert({ id: 2, name: "nested" });
          });
          throw new Error("rollback");
        }),
        /rollback/,
      );
      assert.deepEqual(await db.users((user) => user), [
        { id: 1, name: "Grace" },
      ]);
      await assert.rejects(leaked.users((user) => user).execute(), /closed/);
      await db.$transaction(
        async (tx) => {
          await assert.rejects(
            tx.$transaction(async (nested) => {
              await nested.users.insert({ id: 1, name: "duplicate" });
            }),
          );
          await tx.users.update({ name: "recovered" }).all();
        },
        { isolationLevel: "serializable" },
      );
      assert.equal((await db.users.byId(1).one()).name, "recovered");
      const card = db.users.shape(({ name }) => ({ name }));
      assert.deepEqual(
        await db.users.byId(1).update({ name: "recovered" }).returning(card),
        [{ name: "recovered" }],
      );
      assert.deepEqual(await db.users.insert([]).prepare().execute(), {
        affectedRows: 0,
      });
    } finally {
      await fixture.close();
    }
  });

  test(`${name}: pinned sessions and cancellation retain connection ownership`, {
    skip: !url || pooled,
  }, async () => {
    const pool = driver({ url, max: 1 });

    try {
      await pool.session(async (session) => {
        await session.execute({
          sql: "CREATE TEMP TABLE session_values (id integer)",
          parameters: [],
        });
        await session.transaction((tx) =>
          tx.execute({
            sql: "INSERT INTO session_values VALUES ($1)",
            parameters: [1],
          }),
        );
        await assert.rejects(
          session.transaction(async (tx) => {
            await tx.execute({
              sql: "INSERT INTO session_values VALUES (2)",
              parameters: [],
            });
            throw new Error("rollback");
          }),
          /rollback/,
        );
        assert.deepEqual(
          (
            await session.execute({
              sql: "SELECT id FROM session_values",
              parameters: [],
            })
          ).rows,
          [{ id: 1 }],
        );
        const query = session.execute({
          sql: "SELECT pg_sleep(10)",
          parameters: [],
        });
        const cancelled = assert.rejects(
          query,
          (error) => error.code === "57014" || error.errno === "57014",
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        await session.cancel();
        await cancelled;
        assert.deepEqual(
          (
            await session.execute({
              sql: "SELECT 1 AS value",
              parameters: [],
            })
          ).rows,
          [{ value: 1 }],
        );
      });
    } finally {
      await pool.close();
    }
  });

  test(`${name}: close drains accepted work and rejects new operations`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 1 });
    let started;
    let resume;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const gate = new Promise((resolve) => {
      resume = resolve;
    });
    const transaction = pool.transaction(async (tx) => {
      started();
      await gate;

      return tx.execute({ sql: "SELECT 1 AS value", parameters: [] });
    });
    await ready;
    const queued = pool.execute({ sql: "SELECT 2 AS value", parameters: [] });
    const closing = pool.close();
    assert.equal(pool.close(), closing);

    try {
      await assert.rejects(
        pool.execute({ sql: "SELECT 3", parameters: [] }),
        /closed/,
      );
      await assert.rejects(
        pool.transaction(async () => {}),
        /closed/,
      );
      await assert.rejects(
        pool.session(async () => {}),
        /closed/,
      );
    } finally {
      resume();
      await closing;
    }

    assert.deepEqual((await transaction).rows, [{ value: 1 }]);
    assert.deepEqual((await queued).rows, [{ value: 2 }]);
  });

  test(`${name}: close() inside the driver's own transaction or session is refused`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 2 });
    const value = async (executor, sql) =>
      (await executor.execute({ sql, parameters: [] })).rows[0].value;
    const refusal = (within) =>
      `symmetria: close() was called inside a ${within}() of the same driver that is still open, and is refused: it waits for that ${within}, which may be waiting for it. Close the driver after the ${within} ends; a shutdown timer or signal handler set inside one counts as inside it, so set it outside transactions and sessions`;
    const refused = (within) => (error) => {
      assert.equal(error.message, refusal(within));

      return true;
    };

    try {
      // It would wait for the callback that awaits it.
      await pool.transaction(async (tx) => {
        await assert.rejects(pool.close(), refused("transaction"));
        assert.equal(await value(tx, "SELECT 1 AS value"), 1);
      });
      await pool.session(async (session) => {
        await assert.rejects(pool.close(), refused("session"));
        assert.equal(await value(session, "SELECT 2 AS value"), 2);
      });

      // A close from a timer set inside, which the transaction does not
      // wait for, is refused as well, and the pool stays open.
      let fromTimer;

      await pool.transaction(async (tx) => {
        fromTimer = new Promise((resolve) => {
          setTimeout(
            () =>
              resolve(
                pool.close().then(
                  () => "closed",
                  (error) => error.message,
                ),
              ),
            5,
          );
        });
        await value(tx, "SELECT pg_sleep(0.05)::text AS value");
      });
      assert.equal(await fromTimer, refusal("transaction"));
      assert.equal(await value(pool, "SELECT 3 AS value"), 3);
    } finally {
      await pool.close();
    }
  });

  test(`${name}: $close() the driver would refuse closes nothing and ends no stream, and waits for no timer`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 3 });
    let closes = 0;
    // A wrapper whose close() has work of its own before it closes the pool.
    const db = createDatabase({
      schema: schema({ pg_class: table({ relname: text }) }),
      driver: {
        ...pool,
        close: async () => {
          closes += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          await pool.close();
        },
      },
    });
    const stream = db
      .pg_class((relation) => ({ name: relation.relname }))
      .stream({ size: 5 })
      [Symbol.asyncIterator]();
    const real = globalThis.setImmediate;

    try {
      assert.equal((await stream.next()).done, false);
      await pool.session(async () => {
        await assert.rejects(
          db.$close(),
          /^Error: symmetria: close\(\) was called inside a session\(\) of the same driver that is still open/,
        );
      });
      assert.equal(closes, 0);

      let rows = 1;

      for (
        let step = await stream.next();
        !step.done;
        step = await stream.next()
      ) {
        rows += 1;
      }

      assert.ok(rows > 50);

      // Outside the session it closes, also while a test's fake timers hold
      // setImmediate back. (Under Bun, node-postgres closes its own sockets
      // through setImmediate, so there the timer stays real.)
      if (name === "Bun.SQL" || typeof Bun === "undefined") {
        globalThis.setImmediate = () => 0;
      }

      assert.equal(
        await Promise.race([
          db.$close().then(() => "closed"),
          new Promise((resolve) => setTimeout(resolve, 3000, "waiting")),
        ]),
        "closed",
      );
      assert.equal(closes, 1);
    } finally {
      globalThis.setImmediate = real;
      await pool.close();
    }
  });

  test(`${name}: a transaction PostgreSQL has aborted is not reported as committed`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 1 });
    const send = (executor, sql) => executor.execute({ sql, parameters: [] });

    try {
      // The nested transaction's failure is caught, but its savepoint was
      // gone when its statement failed: there was nothing to roll back to.
      await assert.rejects(
        pool.transaction(async (tx) => {
          await tx
            .transaction(async (nested) => {
              await send(nested, "RELEASE SAVEPOINT symmetria_savepoint_1");
              await send(nested, "SELECT 1 / 0");
            })
            .catch(() => {});

          return "committed";
        }),
        (error) => databaseError(error)?.sqlState === "3B001",
      );
      // A transaction written by hand: PostgreSQL answers its COMMIT with
      // ROLLBACK, without an error, however the COMMIT is written.
      await pool.session(async (session) => {
        for (const commit of [
          "COMMIT",
          "end;",
          "/* done */ commit work",
          ";COMMIT;;",
        ]) {
          await send(session, "BEGIN");
          await assert.rejects(send(session, "SELECT 1 / 0"));
          await assert.rejects(
            send(session, commit),
            /symmetria: the transaction was rolled back, not committed/,
          );
          // With nothing open any more it is PostgreSQL's warning, no error.
          await send(session, commit);
        }

        // A BEGIN the server refuses opens nothing and gets no ROLLBACK: the
        // transaction the session opened by hand goes on.
        await send(session, "BEGIN");
        await send(session, "SAVEPOINT mine");
        await assert.rejects(send(session, "SELECT 1 / 0"));
        await assert.rejects(
          session.transaction(async () => {}),
          (error) => databaseError(error)?.sqlState === "25P02",
        );
        await send(session, "ROLLBACK TO SAVEPOINT mine");
        assert.deepEqual((await send(session, "SELECT 1 AS value")).rows, [
          { value: 1 },
        ]);
        await send(session, "COMMIT");
      });

      // The pool's own connection, left inside an aborted block by one text
      // of several statements, is closed when its BEGIN is refused: the next
      // transaction gets one that works.
      await assert.rejects(send(pool, "BEGIN; SELECT 1 / 0; COMMIT"));
      await assert.rejects(
        pool.transaction((tx) => send(tx, "SELECT 1")),
        (error) => databaseError(error)?.sqlState === "25P02",
      );
      assert.deepEqual(
        (await pool.transaction((tx) => send(tx, "SELECT 1 AS value"))).rows,
        [{ value: 1 }],
      );
    } finally {
      await pool.close();
    }
  });

  test(`${name}: statement errors preserve sessions and disconnected clients recover`, {
    skip: !url || pooled,
  }, async () => {
    const pool = driver({ url, max: 1 });
    const admin = pg(url);

    try {
      await pool.execute({
        sql: "SET application_name = 'symmetria_driver_test'",
        parameters: [],
      });
      await assert.rejects(
        pool.execute({ sql: "SELECT 1 / 0", parameters: [] }),
      );
      assert.equal(
        (await pool.execute({ sql: "SHOW application_name", parameters: [] }))
          .rows[0].application_name,
        "symmetria_driver_test",
      );
      const { pid } = (
        await pool.execute({
          sql: "SELECT pg_backend_pid() AS pid",
          parameters: [],
        })
      ).rows[0];
      await admin.execute({
        sql: "SELECT pg_terminate_backend($1)",
        parameters: [pid],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(
        (await pool.execute({ sql: "SELECT 1 AS value", parameters: [] })).rows,
        [{ value: 1 }],
      );
      await assert.rejects(
        pool.transaction((tx) =>
          tx.execute({
            sql: "SELECT pg_terminate_backend(pg_backend_pid())",
            parameters: [],
          }),
        ),
      );
      assert.deepEqual(
        (await pool.execute({ sql: "SELECT 2 AS value", parameters: [] })).rows,
        [{ value: 2 }],
      );
    } finally {
      await pool.close();
      await admin.close();
    }
  });

  test(`${name}: a connection killed mid-query is discarded and reported as a connection error`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 1 });
    const admin = pg(url);

    try {
      const { pid } = (
        await pool.execute({
          sql: "SELECT pg_backend_pid() AS pid",
          parameters: [],
        })
      ).rows[0];
      const running = pool
        .execute({ sql: "SELECT pg_sleep(5)", parameters: [] })
        .then(
          () => undefined,
          (error) => error,
        );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await admin.execute({
        sql: "SELECT pg_terminate_backend($1)",
        parameters: [pid],
      });
      assert.equal(databaseError(await running)?.kind, "connection");

      for (const value of [1, 2, 3]) {
        assert.deepEqual(
          (
            await pool.execute({
              sql: "SELECT $1::integer AS value",
              parameters: [value],
            })
          ).rows,
          [{ value }],
        );
      }
    } finally {
      await pool.close();
      await admin.close();
    }
  });

  test(`${name}: a session's connection is closed afterwards, with its settings, locks and transaction`, {
    skip: !url || pooled,
  }, async () => {
    const pool = driver({ url, max: 1 });
    const admin = pg(url);
    const lock = 1937339000 + Math.floor(Math.random() * 1000);
    const gone = async (pid) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const { rows } = await admin.execute({
          sql: "SELECT count(*)::integer AS backends, (SELECT count(*)::integer FROM pg_locks WHERE locktype = 'advisory' AND objid = $2) AS locks FROM pg_stat_activity WHERE pid = $1",
          parameters: [pid, lock],
        });

        if (rows[0].backends === 0 && rows[0].locks === 0) {
          return true;
        }

        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      return false;
    };

    try {
      // A server may add extension schemas to the default search path.
      const { rows: initial } = await admin.execute({
        sql: "SELECT current_setting('search_path') AS path",
        parameters: [],
      });
      const pid = await pool.session(async (session) => {
        await session.execute({
          sql: "SET search_path TO nowhere",
          parameters: [],
        });
        await session.execute({
          sql: "SELECT pg_advisory_lock($1)",
          parameters: [lock],
        });
        await session.execute({
          sql: "CREATE TEMP TABLE session_state (id integer)",
          parameters: [],
        });
        await session.execute({ sql: "BEGIN", parameters: [] });

        return (
          await session.execute({
            sql: "SELECT pg_backend_pid() AS pid",
            parameters: [],
          })
        ).rows[0].pid;
      });
      assert.equal(await gone(pid), true);
      const { rows } = await pool.execute({
        sql: "SELECT current_setting('search_path') AS path, to_regclass('session_state') AS temporary, now() = statement_timestamp() AS autocommit",
        parameters: [],
      });
      assert.deepEqual(rows, [
        { path: initial[0].path, temporary: null, autocommit: true },
      ]);

      let failed;
      await assert.rejects(
        pool.session(async (session) => {
          failed = (
            await session.execute({
              sql: "SELECT pg_backend_pid() AS pid",
              parameters: [],
            })
          ).rows[0].pid;
          await session.execute({ sql: "BEGIN", parameters: [] });
          throw new Error("failed session");
        }),
        /failed session/,
      );
      assert.equal(await gone(failed), true);
    } finally {
      await pool.close();
      await admin.close();
    }
  });

  test(`${name}: concurrent transaction statements run one at a time`, {
    skip: !url,
  }, async () => {
    const pool = driver({ url, max: 1 });
    const warnings = [];
    const onWarning = (warning) => warnings.push(warning.message);
    process.on("warning", onWarning);

    try {
      const values = await pool.transaction((tx) =>
        Promise.all(
          [1, 2, 3, 4].map((value) =>
            tx.execute({
              sql: "SELECT $1::integer AS value, pg_sleep(0.01)::text AS slept",
              parameters: [value],
            }),
          ),
        ),
      );
      assert.deepEqual(
        values.map(({ rows }) => rows[0].value),
        [1, 2, 3, 4],
      );
      const select = (driver, value) =>
        driver.execute({
          sql: "SELECT $1::integer AS value",
          parameters: [value],
        });
      // Parent statements wait for a concurrent savepoint; inside its callback
      // the parent is rejected, since it would wait for the savepoint itself.
      const nested = await pool.transaction(async (tx) => {
        const [inner, outer] = await Promise.all([
          tx.transaction(async (savepoint) => {
            await assert.rejects(
              async () => select(tx, 0),
              /await the nested transaction/,
            );

            return (await select(savepoint, 5)).rows[0].value;
          }),
          select(tx, 6),
        ]);

        return [inner, outer.rows[0].value];
      });
      assert.deepEqual(nested, [5, 6]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(
        warnings.filter((message) => message.includes("client.query()")),
        [],
      );
    } finally {
      process.off("warning", onWarning);
      await pool.close();
    }
  });

  test(`${name}: a failed statement names its class, its SQL and the code that ran it`, {
    skip: !url,
  }, async () => {
    const model = schema({
      users: table({ id: int, email: text.unique, name: text }),
    });
    const fixture = await testDatabase({ url, schema: model, driver, max: 1 });
    const db = fixture.database;

    try {
      await db.users.insert({ id: 1, email: "ada", name: "Ada" });

      async function createUser() {
        return await db.users.insert({ id: 2, email: "ada", name: "Again" });
      }
      async function inTransaction() {
        return await db.$transaction(async function transactionBody(tx) {
          return await tx.users.insert({ id: 3, email: "ada", name: "T" });
        });
      }
      async function readsOne() {
        return await db
          .users((user) => ({ id: user.id, bad: sql`1 / 0` }))
          .one();
      }

      const duplicate = await createUser().catch((error) => error);

      // The class in the first line, on both runtimes.
      assert.equal(duplicate.name, "UniqueViolation");
      assert.equal(
        duplicate.stack.split("\n")[0],
        'UniqueViolation: duplicate key value violates unique constraint "users_email_key"',
      );
      // The application's frames: V8 follows the awaiting functions, Bun
      // has the place the write was made.
      assert.match(duplicate.stack, /createUser/);
      assert.match(duplicate.sql, /^INSERT INTO "users"/);
      assert.deepEqual(duplicate.parameters, [2, "ada", "Again"]);
      assert.ok(!Object.keys(duplicate).includes("parameters"));
      assert.deepEqual(duplicate.columns, ["email"]);
      assert.equal(databaseError(duplicate).kind, "unique");

      const inside = await inTransaction().catch((error) => error);

      assert.equal(inside.name, "UniqueViolation");
      assert.match(inside.stack, /transactionBody/);
      assert.match(inside.sql, /^INSERT INTO "users"/);

      const read = await readsOne().catch((error) => error);

      assert.equal(read.stack.split("\n")[0], "QueryError: division by zero");
      assert.match(read.sql, /^SELECT/);
      // A read leads back too: V8 follows the functions that await it, Bun
      // has the place the read was asked for.
      assert.match(read.stack, /readsOne/);

      const broken = () =>
        db.users((user) => ({ id: user.id, bad: sql`1 / 0` }), {
          orderBy: (user) => user.id.ascending,
        });
      const reads = {
        "await query": async function applicationCode() {
          return await broken();
        },
        "maybeOne()": async function applicationCode() {
          return await broken().maybeOne();
        },
        "first()": async function applicationCode() {
          return await broken().first();
        },
        "count()": async function applicationCode() {
          return await db.users({ where: () => sql`1 / 0 = 1` }).count();
        },
        "exists()": async function applicationCode() {
          return await db.users({ where: () => sql`1 / 0 = 1` }).exists();
        },
        "page()": async function applicationCode() {
          return await broken().page({ size: 2 });
        },
        "pages()": async function applicationCode() {
          for await (const page of broken().pages({ size: 2 })) {
            void page;
          }
        },
        "stream()": async function applicationCode() {
          for await (const row of broken().stream()) {
            void row;
          }
        },
        "$batch()": async function applicationCode() {
          return await db.$batch((batch) => [
            batch.users.count(),
            batch.users((user) => ({ bad: sql`1 / 0` })),
          ]);
        },
        // Bun has the place inside the callback, which runs after BEGIN.
        "a read in a transaction": async function outside() {
          return await db.$transaction(async function applicationCode(tx) {
            return await tx.users((user) => ({
              id: user.id,
              bad: sql`1 / 0`,
            }));
          });
        },
        "a read after an await": async function applicationCode() {
          await Promise.resolve();

          return await broken();
        },
      };

      for (const [name, run] of Object.entries(reads)) {
        const failed = await run().then(
          () => undefined,
          (error) => error,
        );

        assert.equal(
          failed?.stack.split("\n")[0],
          "QueryError: division by zero",
          name,
        );
        assert.match(failed.stack, /applicationCode/, name);
      }

      // A key the column's type refuses is PostgreSQL's error on the lookup's
      // statement, and one() without its row an error of the library's own.
      const lookups = schema({ notes: table({ id: uuid, body: text }) });
      const notes = await testDatabase({
        url,
        schema: lookups,
        driver,
        max: 1,
      });

      try {
        for (const [name, run] of Object.entries({
          "get()": async function applicationCode() {
            return await notes.database.notes.get("not-a-uuid");
          },
          "find()": async function applicationCode() {
            return await notes.database.notes.find("not-a-uuid");
          },
          "byId().one()": async function applicationCode() {
            return await notes.database.notes.byId("not-a-uuid").one();
          },
          "byId().first()": async function applicationCode() {
            return await notes.database.notes.byId("not-a-uuid").first();
          },
        })) {
          const failed = await run().then(
            () => undefined,
            (error) => error,
          );

          assert.equal(failed?.name, "QueryError", name);
          assert.match(failed.sql, /^SELECT/, name);
          assert.match(failed.stack, /applicationCode/, name);
        }

        const missing = await (async function applicationCode() {
          return await notes.database.notes.get(
            "00000000-0000-4000-8000-000000000000",
          );
        })().catch((error) => error);

        assert.equal(missing.name, "NotFoundError");
        assert.match(missing.stack, /applicationCode/);
      } finally {
        await notes.close();
      }
    } finally {
      await fixture.close();
    }
  });
}

test("pg parsers preserve numeric arrays and leave global parsers unchanged", {
  skip: !url,
}, async () => {
  const original = types.getTypeParser(20);
  const pool = pg(url);

  try {
    const result = await pool.execute({
      sql: "SELECT 9007199254740993::bigint AS value, ARRAY[9007199254740993.01::numeric, NULL] AS amounts, ARRAY['name'::name] AS names",
      parameters: [],
    });
    assert.deepEqual(result.rows, [
      {
        value: 9007199254740993n,
        amounts: ["9007199254740993.01", null],
        names: ["name"],
      },
    ]);
    assert.equal(types.getTypeParser(20), original);
  } finally {
    await pool.close();
  }
});

test("importing the library loads no HTTP server until the profiler's endpoint starts", {
  // process.moduleLoadList is Node's own list of the built-in modules it loaded.
  skip: typeof Bun !== "undefined",
}, () => {
  const entry = new URL(
    "../../../packages/runtime/dist/index.js",
    import.meta.url,
  ).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const loaded = () =>
        process.moduleLoadList.filter((name) =>
          /^NativeModule (http|_http_server)$/.test(name),
        ).length;
      const { createProfiler } = await import(${JSON.stringify(entry)});
      const before = loaded();
      const server = await createProfiler().serve({ port: 0 });
      await server.stop(true);
      console.log(JSON.stringify([before, loaded() > 0]));`,
    ],
    { encoding: "utf8" },
  );

  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [0, true]);
});

test("profiler HTTP listener runs in both runtimes", async () => {
  const profiler = createProfiler();
  const server = await profiler.serve({ port: 0 });

  try {
    const anonymous = await fetch(new URL("/requests", server.url));
    assert.equal(anonymous.status, 403);
    await anonymous.text();
    const response = await fetch(new URL("/requests", server.url), {
      headers: { "x-symmetria-token": server.token },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  } finally {
    await server.stop(true);
  }
});
