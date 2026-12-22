import { expect, test } from "bun:test";
import {
  schema,
  table,
  prepare,
  lag,
  maximum,
  searchDocument,
  int,
  text,
  bool,
  sql,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import type { TransactionDriver } from "../../../packages/runtime/src/entries/driver";
import { callSites } from "../../../packages/runtime/src/call-site";
import { queryError } from "../../../packages/runtime/src/driver/errors";
import {
  NotFoundError,
  QueryError,
  SymmetriaError,
} from "../../../packages/runtime/src/errors";

const users = table({ id: int.auto, name: text, active: bool.default(true) });
const posts = table({ id: int.auto, title: text, author: users, version: int });

/** A database whose executor records every statement and answers with canned rows. */
const recording = (rows: Record<string, unknown>[] = []) => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    { users, posts },
    {
      executor: async (query) => {
        calls.push(query);

        return rows;
      },
    },
  );

  return { database, calls, last: () => calls.at(-1)! };
};

test("count() and exists() work on tables, filtered sources and lookups", async () => {
  const { database, last } = recording([{ count: "3" }]);

  expect(await database.posts.count()).toBe(3);
  expect(last().sql).toBe('SELECT COUNT(*) AS "count"\nFROM "posts"');

  await database.posts({ where: (post) => post.version.above(1) }).count();
  expect(last().sql).toBe(
    'SELECT COUNT(*) AS "count"\nFROM "posts"\nWHERE "posts"."version" > $1',
  );

  // Limited, grouped or distinct sources count their result rows.
  await database.posts({ limit: 5 }).count();
  expect(last().sql).toBe(
    'SELECT COUNT(*) AS "count"\nFROM (SELECT 1 AS "present"\nFROM "posts"\nLIMIT 5) AS "__symmetria_count"',
  );
  await database
    .posts((post) => ({ title: post.title }), { distinct: true })
    .count();
  expect(last().sql).toContain(
    'FROM (SELECT DISTINCT "posts"."title" AS "title"\nFROM "posts") AS "__symmetria_count"',
  );
  // A locking source locks every row it counts, in its order.
  await database
    .posts({ orderBy: (post) => post.id.descending, forUpdate: true })
    .count();
  expect(last().sql).toBe(
    'SELECT COUNT(*) AS "count"\nFROM (SELECT 1 AS "present"\nFROM "posts"\nORDER BY "posts"."id" DESC\nFOR UPDATE) AS "__symmetria_count"',
  );
  await database
    .posts({ forUpdate: { skipLocked: true, of: ["posts"] } })
    .exists();
  expect(last().sql).toBe(
    'SELECT 1 AS "present"\nFROM (SELECT 1 AS "present"\nFROM "posts"\nFOR UPDATE OF "posts" SKIP LOCKED) AS "__symmetria_exists"\nHAVING COUNT(*) > (0)',
  );
  await database.posts({ orderBy: (post) => post.id.descending }).count();
  expect(last().sql).toBe('SELECT COUNT(*) AS "count"\nFROM "posts"');

  // Scoped databases keep their filters.
  await database
    .$scope({ users: (user) => user.active.is(true) })
    .users.count();
  expect(last().sql).toContain('WHERE "users"."active" = $1');

  await database.users.byId(7).exists();
  expect(last().sql).toBe(
    'SELECT 1 AS "present"\nFROM "users"\nWHERE "users"."id" = $1\nLIMIT 1',
  );
  await database.users({ limit: 3 }).exists();
  expect(last().sql).toEndWith("LIMIT 1");
  const { database: populated } = recording([{ present: 1 }]);
  expect(await populated.users.exists()).toBe(true);
  const { database: empty } = recording([]);
  expect(await empty.users.exists()).toBe(false);

  // PostgreSQL answers a COUNT with one row, always: an executor that
  // answers with none did not return the statement's result, and count()
  // says so instead of reading the table as empty. It was a TypeError,
  // "undefined is not an object (evaluating 'rows[0].count')".
  const noRow =
    "symmetria: count() received no row: a COUNT statement always answers with one row, so the executor did not return the statement's result. An executor that answers every statement with [] must answer this one with [{ count: 0 }]";
  const failure = await empty.users.count().catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(SymmetriaError);
  expect(failure).toMatchObject({
    name: "SymmetriaError",
    code: "SYMMETRIA_EXECUTOR_RESULT",
    message: noRow,
  });
  await expect(empty.posts({ where: { id: 1 } }).count()).rejects.toThrow(
    noRow,
  );
  await expect(
    prepare({ id: int }, ({ id }) =>
      empty.users((user) => ({ name: user.name }), {
        where: (user) => user.id.is(id),
      }),
    ).count({ id: 1 }),
  ).rejects.toThrow(noRow);
  // A count of no rows is a row that says 0.
  const { database: zero } = recording([{ count: "0" }]);

  expect(await zero.users.count()).toBe(0);
});

test("prepared queries offer the query terminals", async () => {
  const { database, last } = recording([{ id: 1, name: "Ada", active: true }]);
  const byName = prepare({ name: text }, (parameters) =>
    database.users((user) => ({ id: user.id, name: user.name }), {
      where: (user) => user.name.is(parameters.name),
    }),
  );

  expect(await byName.one({ name: "Ada" })).toEqual({ id: 1, name: "Ada" });
  expect(last()).toEqual({
    sql: 'SELECT "users"."id" AS "id", "users"."name" AS "name"\nFROM "users"\nWHERE "users"."name" = $1\nLIMIT 2',
    parameters: ["Ada"],
  });
  expect(await byName.first({ name: "Ada" })).toEqual({ id: 1, name: "Ada" });
  expect(last().sql).toEndWith("LIMIT 1");
  expect(await byName.exists({ name: "Ada" })).toBe(true);
  expect(last()).toEqual({
    sql: 'SELECT 1 AS "present"\nFROM "users"\nWHERE "users"."name" = $1\nLIMIT 1',
    parameters: ["Ada"],
  });

  const { database: counted, last: lastCount } = recording([{ count: "2" }]);
  const countByName = prepare({ name: text, size: int }, (parameters) =>
    counted.users((user) => ({ id: user.id }), {
      where: (user) => user.name.is(parameters.name),
      limit: parameters.size,
    }),
  );
  expect(await countByName.count({ name: "Ada", size: 10 })).toBe(2);
  expect(lastCount()).toEqual({
    sql: 'SELECT COUNT(*) AS "count"\nFROM (SELECT 1 AS "present"\nFROM "users"\nWHERE "users"."name" = $1\nLIMIT $2) AS "__symmetria_count"',
    parameters: ["Ada", 10],
  });
  expect(await countByName.exists({ name: "Ada", size: 10 })).toBe(true);
  expect(lastCount().sql).toContain('AS "__symmetria_exists"');
  // A parameterized root LIMIT keeps its SQL; first() and one() bind
  // min(limit, 1) and min(limit, 2), so a LIMIT of 1 never reports two rows.
  const { database: limited, last: lastLimited } = recording([
    { id: 1 },
    { id: 2 },
  ]);
  const page = prepare({ size: int }, (parameters) =>
    limited.users((user) => ({ id: user.id }), {
      orderBy: (user) => user.id.ascending,
      limit: parameters.size,
    }),
  );
  expect(await page.first({ size: 5 })).toEqual({ id: 1 });
  expect(lastLimited()).toEqual({
    sql: 'SELECT "users"."id" AS "id"\nFROM "users"\nORDER BY "users"."id" ASC\nLIMIT $1',
    parameters: [1],
  });
  await expect(page.one({ size: 5 })).rejects.toMatchObject({
    code: "SYMMETRIA_TOO_MANY_ROWS",
  });
  expect(lastLimited().parameters).toEqual([2]);
  await page.maybeOne({ size: 1 }).catch(() => undefined);
  expect(lastLimited().parameters).toEqual([1]);
  await page.first({ size: 0 });
  expect(lastLimited().parameters).toEqual([0]);
  expect(await page({ size: 7 })).toHaveLength(2);
  expect(lastLimited().parameters).toEqual([7]);

  const report = await byName.inspect({ name: "Grace" });
  expect(report.parameters).toEqual(["Grace"]);
  expect(report.sql).toContain('WHERE "users"."name" = $1');
  expect(() => byName.one({} as never)).toThrow(
    /exactly its declared parameters/,
  );

  // Mutations keep the plain prepared interface.
  const update = prepare({ id: int }, (parameters) =>
    database.users.byId(parameters.id).update({ active: false }),
  );
  expect("one" in update).toBe(false);
});

test("page({ before }) runs the reversed order and returns both cursors", async () => {
  const rows = [
    { id: 3, title: "c", __symmetria_cursor_0: "3" },
    { id: 2, title: "b", __symmetria_cursor_0: "2" },
    { id: 1, title: "a", __symmetria_cursor_0: "1" },
  ];
  const { database, last } = recording(rows);
  const feed = database.posts((post) => ({ id: post.id, title: post.title }), {
    orderBy: (post) => post.id.ascending,
  });
  const forward = await feed.page({ size: 2 });

  expect(last().sql).toContain('ORDER BY "posts"."id" ASC\nLIMIT 3');
  expect(forward.items).toEqual([
    { id: 3, title: "c" },
    { id: 2, title: "b" },
  ]);
  expect(forward.previousCursor).toBeNull();
  expect(forward.nextCursor).not.toBeNull();

  const backward = await feed.page({ size: 2, before: forward.nextCursor });
  expect(last().sql).toContain(
    'WHERE "posts"."id" < $1\nORDER BY "posts"."id" DESC NULLS FIRST\nLIMIT 3',
  );
  // The mock answers [3, 2, 1] again; the first two rows are flipped back to the declared order.
  expect(backward.items).toEqual([
    { id: 2, title: "b" },
    { id: 3, title: "c" },
  ]);
  expect(backward.nextCursor).not.toBeNull();
  expect(backward.previousCursor).not.toBeNull();

  const page = await feed.page({ size: 2, after: forward.nextCursor });
  expect(page.previousCursor).not.toBeNull();
  await expect(
    feed.page({
      size: 2,
      after: forward.nextCursor,
      before: forward.nextCursor,
    }),
  ).rejects.toThrow(/either after or before/);
});

test("page() finds a window inside a search expression and filters after it", async () => {
  const { database, last } = recording();

  for (const feed of [
    database.posts(
      (post) => ({
        id: post.id,
        value: lag(post.title)
          .over({ orderBy: post.id.ascending })
          .searchRank("bun"),
      }),
      { orderBy: (post) => post.id.ascending },
    ),
    database.posts(
      (post) => ({
        id: post.id,
        value: lag(post.title)
          .over({ orderBy: post.id.ascending })
          .searchHeadline("bun"),
      }),
      { orderBy: (post) => post.id.ascending },
    ),
    database.posts(
      (post) => ({
        id: post.id,
        value: searchDocument(
          lag(post.title).over({ orderBy: post.id.ascending }),
        ),
      }),
      { orderBy: (post) => post.id.ascending },
    ),
  ]) {
    await feed.page({ size: 2 });
    // The window sees every row; the page is cut from its result.
    expect(last().sql).toContain(') AS "__symmetria_page"\nORDER BY');
  }
});

test("doUpdate() accepts a where condition over the current and proposed rows", () => {
  const { database } = recording();
  const compiled = database.posts
    .insert({ title: "x", authorId: 1, version: 2 })
    .onConflict("id")
    .doUpdate(
      (_post, incoming) => ({
        title: incoming.title,
        version: incoming.version,
      }),
      {
        where: (post, incoming) => incoming.version.above(post.version),
      },
    )
    .toSQL();

  expect(compiled.sql).toEndWith(
    'ON CONFLICT ("id") DO UPDATE SET "title" = "excluded"."title", "version" = "excluded"."version"\nWHERE "excluded"."version" > "posts"."version"',
  );
  expect(
    database.posts
      .insert({ title: "x", authorId: 1, version: 2 })
      .onConflict("id")
      .doUpdate(
        { title: "y" },
        { where: (post) => [post.version.above(1), undefined] },
      )
      .toSQL().sql,
  ).toContain('WHERE ("posts"."version" > $5)');
  expect(() =>
    database.posts
      .insert({ title: "x", authorId: 1, version: 2 })
      .onConflict("id")
      .doUpdate({ title: "y" }, { nope: 1 } as never),
  ).toThrow(/where callback only/);
});

test("returning() callbacks receive scalar tools", () => {
  const { database } = recording();
  const { sql } = database.users
    .insert({ name: "Ada" })
    .returning((user, { coalesce, sql }) => ({
      id: user.id,
      label: coalesce(user.name, "anonymous"),
      upper: sql<string>`upper(${user.name})`,
    }))
    .toSQL();

  expect(sql).toContain(
    'RETURNING "users"."id" AS "id", COALESCE("users"."name", $2) AS "label", upper("users"."name") AS "upper"',
  );
});

test("a query called with no arguments, as node:assert's rejects() calls it, runs", async () => {
  const { rejects, doesNotReject } = await import("node:assert/strict");
  const { database, calls } = recording([{ id: 1 }]);
  const query = database.users((user) => ({ id: user.id }));
  const call = query as unknown as () => unknown;

  // A promise of the query's own result, not a new shape.
  expect(call()).toBeInstanceOf(Promise);
  expect(await call()).toEqual([{ id: 1 }]);
  await doesNotReject(query);
  await rejects(rejects(query), /Missing expected rejection/);
  // The table handle selects nothing yet, so it rejects as when awaited.
  await rejects(
    database.users as unknown as () => Promise<unknown>,
    /db\.users is a table, not a query: awaiting it, compiling it or calling it without arguments reads no rows/,
  );
  // An explicit undefined shape is still refused where it is written.
  expect(() =>
    (query as unknown as (shape: unknown) => unknown)(undefined),
  ).toThrow("a shape requires a synchronous callback");
  expect(calls.length).toBe(4);
});

test("count() and exists() of a list drop the JOINs only its fields read when rowSecurity is false", async () => {
  const orgs = table({ id: int.auto, name: text });
  const members = table({ id: int.auto, name: text, org: orgs });
  const tasks = table({
    id: int.auto,
    title: text,
    owner: members,
    reviewer: members.nullable.inverse("reviews"),
    done: bool,
  });
  const listing = (options: { rowSecurity?: boolean } = {}) => {
    const calls: CompiledQuery[] = [];
    const database = schema(
      { orgs, members, tasks },
      {
        ...options,
        executor: async (query) => {
          calls.push(query);

          return [{ count: "3", present: 1 }];
        },
      },
    );
    return {
      database,
      last: () => calls.at(-1)!.sql,
      list: (options: Record<string, unknown> = {}) =>
        database.tasks(
          (task) => ({
            id: task.id,
            owner: task.owner.name,
            org: task.owner.org.name,
            reviewer: task.reviewer.name,
          }),
          { where: { done: false }, ...options } as never,
        ),
    };
  };
  // The columns the option callbacks below read, as far as they read them.
  type Name = { name: { is: (value: string) => unknown; asc: unknown } };
  type Task = { owner: Name & { org: Name }; reviewer: Name };
  const owner =
    'INNER JOIN "members" AS "owner" ON "tasks"."owner_id" = "owner"."id"';
  const org =
    'INNER JOIN "orgs" AS "owner_org" ON "owner"."org_id" = "owner_org"."id"';
  const reviewer =
    'LEFT JOIN "members" AS "reviewer" ON "tasks"."reviewer_id" = "reviewer"."id"';

  // The option left out: a policy may hide an owner or an org, and the task
  // with it, so every JOIN of the list is counted through, as before.
  const closed = listing();

  expect(await closed.list().count()).toBe(3);
  expect(closed.last()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM "tasks"\n${owner}\n${org}\n${reviewer}\nWHERE "tasks"."done" = $1`,
  );
  await closed.list().exists();
  expect(closed.last()).toBe(
    `SELECT 1 AS "present"\nFROM "tasks"\n${owner}\n${org}\n${reviewer}\nWHERE "tasks"."done" = $1\nLIMIT 1`,
  );

  // Required foreign keys prove the owner and its org exist; nothing but
  // the fields read them, and count() has no fields.
  const open = listing({ rowSecurity: false });

  expect(await open.list().count()).toBe(3);
  expect(open.last()).toBe(
    'SELECT COUNT(*) AS "count"\nFROM "tasks"\nWHERE "tasks"."done" = $1',
  );
  expect(await open.list().exists()).toBe(true);
  expect(open.last()).toBe(
    'SELECT 1 AS "present"\nFROM "tasks"\nWHERE "tasks"."done" = $1\nLIMIT 1',
  );
  // A filter keeps the JOIN it reads and the JOINs that one is reached through.
  await open.list({ where: (task: Task) => task.owner.name.is("Ada") }).count();
  expect(open.last()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM "tasks"\n${owner}\nWHERE "owner"."name" = $1`,
  );
  await open
    .list({ where: (task: Task) => task.owner.org.name.is("Acme") })
    .count();
  expect(open.last()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM "tasks"\n${owner}\n${org}\nWHERE "owner_org"."name" = $1`,
  );
  await open
    .list({ where: (task: Task) => task.reviewer.name.is("Ada") })
    .count();
  expect(open.last()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM "tasks"\n${reviewer}\nWHERE "reviewer"."name" = $1`,
  );
  // A counted page keeps the JOIN its ordering reads.
  await open.list({ orderBy: { id: "asc" }, limit: 5 }).count();
  expect(open.last()).toBe(
    'SELECT COUNT(*) AS "count"\nFROM (SELECT 1 AS "present"\nFROM "tasks"\nWHERE "tasks"."done" = $1\nORDER BY "tasks"."id" ASC\nLIMIT 5) AS "__symmetria_count"',
  );
  await open
    .list({
      orderBy: (task: Task) => task.owner.name.asc,
      limit: 5,
    })
    .count();
  expect(open.last()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM (SELECT 1 AS "present"\nFROM "tasks"\n${owner}\nWHERE "tasks"."done" = $1\nORDER BY "owner"."name" ASC\nLIMIT 5) AS "__symmetria_count"`,
  );
  // DISTINCT counts the rows of its fields, and a row lock names the rows
  // of every joined table: both keep every JOIN.
  await open.list({ distinct: true }).count();
  expect(open.last()).toContain(`${owner}\n${org}\n${reviewer}`);
  await open.list({ forUpdate: true }).count();
  expect(open.last()).toContain(
    `${owner}\n${org}\n${reviewer}\nWHERE "tasks"."done" = $1\nFOR UPDATE OF "tasks", "owner", "owner_org"`,
  );

  // A $scope() on the joined table is a filter the library can see: the
  // JOIN that carries it stays, and what was reached through it goes.
  const scoped = open.database.$scope({
    members: (member) => member.name.isNot("x"),
  });

  await scoped
    .tasks((task) => ({ owner: task.owner.name, org: task.owner.org.name }))
    .count();
  expect(open.last()).toBe(
    'SELECT COUNT(*) AS "count"\nFROM "tasks"\nLEFT JOIN "members" AS "owner" ON ("tasks"."owner_id" = "owner"."id" AND "owner"."name" <> $1)',
  );
  await scoped
    .tasks((task, { innerJoin }) => ({ owner: innerJoin(task.owner).name }))
    .count();
  expect(open.last()).toBe(
    'SELECT COUNT(*) AS "count"\nFROM "tasks"\nINNER JOIN "members" AS "owner" ON ("tasks"."owner_id" = "owner"."id" AND "owner"."name" <> $1)',
  );
  // Hand-written SQL can name a JOIN by its alias: the JOIN stays.
  await open.database
    .tasks((task, { innerJoin }) => {
      innerJoin(task.owner.as("holder"));

      return { id: task.id };
    })
    .count();
  expect(open.last()).toBe('SELECT COUNT(*) AS "count"\nFROM "tasks"');
  await open.database
    .tasks(
      (task, { innerJoin }) => {
        innerJoin(task.owner.as("holder"));

        return { id: task.id };
      },
      { where: () => sql<boolean>`holder.name <> ''` },
    )
    .count();
  expect(open.last()).toContain('INNER JOIN "members" AS "holder"');
});

test("a read that fails leads back to the code that asked for it", async () => {
  // What a driver reports: an error made in a callback of the event loop,
  // whose own stack holds no frame of the code that ran the query.
  const refuse = () =>
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(
          queryError(
            Object.assign(new Error("division by zero"), { code: "22012" }),
          ),
        );
      }, 0);
    });
  let answer: Record<string, unknown>[] | undefined;
  const connection: TransactionDriver = {
    execute: async () => answer ?? refuse(),
    transaction: async (callback) => callback(connection),
  };
  const database = schema(
    { users, posts },
    {
      driver: {
        execute: async () => answer ?? refuse(),
        transaction: async (callback) => callback(connection),
        close: async () => {},
      },
    },
  );
  const list = () =>
    database.users((user) => ({ id: user.id }), {
      orderBy: (user) => user.id.ascending,
    });
  const kept = list();
  // Async functions, which keep their frames: Bun folds a function that
  // only returns a call into its caller.
  const reads: Record<string, () => Promise<unknown>> = {
    "await query": async function applicationCode() {
      return await list();
    },
    "then()": async function applicationCode() {
      return await list().then((rows) => rows);
    },
    "catch()": async function applicationCode() {
      return await list().catch((error: unknown) => {
        throw error;
      });
    },
    "finally()": async function applicationCode() {
      return await list().finally(() => {});
    },
    "one()": async function applicationCode() {
      return await list().one();
    },
    "maybeOne()": async function applicationCode() {
      return await list().maybeOne();
    },
    "first()": async function applicationCode() {
      return await list().first();
    },
    "count()": async function applicationCode() {
      return await list().count();
    },
    "exists()": async function applicationCode() {
      return await database.users.exists();
    },
    "aggregate()": async function applicationCode() {
      return await database.users.aggregate((user) => ({
        last: maximum(user.id),
      }));
    },
    "page()": async function applicationCode() {
      return await list().page({ size: 2 });
    },
    "pages()": async function applicationCode() {
      for await (const page of list().pages({ size: 2 })) {
        void page;
      }
    },
    "stream()": async function applicationCode() {
      for await (const row of list().stream()) {
        void row;
      }
    },
    "get()": async function applicationCode() {
      return await database.users.get(1);
    },
    "find()": async function applicationCode() {
      return await database.users.find(1);
    },
    "get() with a shape": async function applicationCode() {
      return await database.users.get(1, (user) => ({ id: user.id }));
    },
    "byId().one()": async function applicationCode() {
      return await database.users.byId(1).one();
    },
    "byId().first()": async function applicationCode() {
      return await database.users.byId(1).first();
    },
    "await byId()": async function applicationCode() {
      return await database.users.byId(1);
    },
    "$batch()": async function applicationCode() {
      return await database.$batch((batch) => [
        batch.users.count(),
        batch.posts.count(),
      ]);
    },
    "a read in a transaction": async function applicationCode() {
      return await database.$transaction(async (transaction) => {
        return await transaction.users.byId(1).maybeOne();
      });
    },
    // Asked for after an await, as most reads of a request handler are.
    "a read after an await": async function applicationCode() {
      await Promise.resolve();

      return await list().count();
    },
  };
  const failure = async (read: () => Promise<unknown>) => {
    try {
      await read();
    } catch (error) {
      return error as Error;
    }

    throw new Error("the read did not fail");
  };
  const before = callSites();

  try {
    callSites(true);

    for (const [name, read] of Object.entries(reads)) {
      const error = await failure(read);

      expect([name, error.stack!.split("\n")[0]]).toEqual([
        name,
        "QueryError: division by zero",
      ]);
      expect([name, error.stack!.includes("applicationCode")]).toEqual([
        name,
        true,
      ]);
    }

    // A query made in one place and awaited in another leads to where it
    // was made; its terminals lead to where they were called.
    const keptAwaited = await failure(async function elsewhere() {
      return await kept;
    });
    const keptCounted = await failure(async function elsewhere() {
      return await kept.count();
    });

    expect(keptAwaited.stack).toContain("terminals.test.ts");
    expect(keptAwaited.stack).not.toContain("elsewhere");
    expect(keptCounted.stack).toContain("elsewhere");

    // An error of the library's own keeps its frames and gets the place after.
    answer = [];

    const missing = await failure(async function applicationCode() {
      return await database.users.get(1);
    });
    const none = await failure(async function applicationCode() {
      return await list().one();
    });

    for (const error of [missing, none]) {
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.stack!.split("\n")[0]).toBe(
        'NotFoundError: symmetria: expected exactly one row from "users", received 0',
      );
      expect(error.stack).toContain("applicationCode");
    }

    // Recording off: the reads fail alike, with the stack the driver gave.
    answer = undefined;
    callSites(false);

    for (const name of ["await query", "one()", "get()", "$batch()"]) {
      const error = await failure(reads[name]!);

      expect(error).toBeInstanceOf(QueryError);
      expect([name, error.message]).toEqual([name, "division by zero"]);
    }
  } finally {
    callSites(before);
  }
});
