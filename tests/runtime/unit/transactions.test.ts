import { expect, test } from "bun:test";
import {
  schema,
  int,
  text,
  index,
  type CompiledQuery,
} from "../../../packages/runtime/src";
import type {
  Driver,
  TransactionDriver,
} from "../../../packages/runtime/src/entries/driver";
import { transactionOptionsSQL } from "../../../packages/runtime/src/driver/transactions";

test("transaction views route queries through the scoped driver and retain inferred results", async () => {
  const rootCalls: CompiledQuery[] = [];
  const scopedCalls: CompiledQuery[] = [];
  const nestedCalls: CompiledQuery[] = [];
  const nestedDriver: TransactionDriver = {
    execute: async (query) => {
      nestedCalls.push(query);

      return [{ name: "Nested" }];
    },
    transaction: async (callback) => callback(nestedDriver),
  };
  const scopedDriver: TransactionDriver = {
    execute: async (query) => {
      scopedCalls.push(query);

      return [{ name: "Scoped" }];
    },
    transaction: async (callback) => callback(nestedDriver),
  };
  const driver: Driver = {
    execute: async (query) => {
      rootCalls.push(query);

      return [];
    },
    transaction: async (callback) => callback(scopedDriver),
    close: async () => {},
  };
  const model = schema(
    { records: { id: int.auto, name: text } },
    { driver, indexes: ({ records }) => ({ byName: index(records.name) }) },
  );
  const result = await model.$transaction(async (transaction) => {
    const rows = await transaction
      .records((records) => ({ name: records.name }))
      .execute();
    const nested = await transaction.$transaction(async (savepoint) =>
      savepoint.records((records) => ({ name: records.name })).execute(),
    );
    await transaction.$createIndexes().execute();
    expect(transaction.$snapshot()).toEqual(model.$snapshot());
    // @ts-expect-error PostgreSQL disallows concurrent index creation in transactions
    expect(() => transaction.$createIndexes({ concurrently: true })).toThrow(
      /CONCURRENTLY/,
    );
    expect("$close" in transaction).toBe(false);

    return { rows, nested };
  });
  expect(result).toEqual({
    rows: [{ name: "Scoped" }],
    nested: [{ name: "Nested" }],
  });
  expect(rootCalls).toHaveLength(0);
  expect(scopedCalls).toHaveLength(2);
  expect(nestedCalls).toHaveLength(1);
  type Expect<Condition extends true> = Condition;
  type InferredResult = Expect<
    typeof result.rows extends { name: string }[] ? true : false
  >;
});

test("executor-only schemas cannot silently emulate transactions", async () => {
  const model = schema({ records: { id: int } }, { executor: async () => [] });
  await expect(model.$transaction(async () => 1)).rejects.toThrow(
    /does not support transactions/,
  );
});

test("transaction options are whitelisted and DEFERRABLE requires serializable read-only", () => {
  expect(
    transactionOptionsSQL({
      isolationLevel: "serializable",
      readOnly: true,
      deferrable: true,
    }),
  ).toBe("ISOLATION LEVEL SERIALIZABLE, READ ONLY, DEFERRABLE");
  expect(transactionOptionsSQL()).toBe("");
  expect(() => transactionOptionsSQL({ deferrable: true })).toThrow(
    /SERIALIZABLE READ ONLY/,
  );
  expect(() =>
    // @ts-expect-error arbitrary SQL is not an isolation level
    transactionOptionsSQL({ isolationLevel: "read committed; COMMIT" }),
  ).toThrow(/isolation level/);
});

test("row locks use typed aliases, compose with pagination and preserve query branches", () => {
  const model = schema({ records: { id: int, name: text } });
  const base = model.records((records) => ({ id: records.id }), { limit: 2 });
  expect(
    base({ forUpdate: { of: ["records"], skipLocked: true } }).toSQL().sql,
  ).toEndWith('LIMIT 2\nFOR UPDATE OF "records" SKIP LOCKED');
  expect(base({ forShare: { noWait: true } }).toSQL().sql).toEndWith(
    "FOR SHARE NOWAIT",
  );
  expect(base.toSQL().sql).not.toContain("FOR UPDATE");
  expect(() => base({ forUpdate: { noWait: true, skipLocked: true } })).toThrow(
    /either/,
  );
  expect(() => base({ forUpdate: { of: ["missing"] } })).toThrow(
    /existing query aliases/,
  );
});

test("transactions retry serialization failures and deadlocks, nothing else", async () => {
  const attempts: unknown[] = [];
  const make = (failures: unknown[]) => {
    let calls = 0;
    const driver: Driver = {
      execute: async () => [],
      close: async () => {},
      transaction: async (callback, options) => {
        attempts.push(options);
        const failure = failures[calls++];

        if (failure) {
          throw failure;
        }

        return callback({
          execute: async () => [{ ok: true }],
          transaction: async (nested) =>
            nested({
              execute: async () => [],
              transaction: async () => {
                throw new Error("unused");
              },
            }),
        });
      },
    };

    return { driver, calls: () => calls };
  };
  const serialization = Object.assign(new Error("conflict"), { code: "40001" });
  const deadlock = Object.assign(new Error("deadlock"), { errno: "40P01" });
  const unique = Object.assign(new Error("duplicate"), { code: "23505" });

  const retried = make([serialization, deadlock]);
  const database = schema({ users: { id: int } }, { driver: retried.driver });
  const originalRandom = Math.random;
  Math.random = () => 1;
  const started = performance.now();

  try {
    expect(
      await database.$transaction(async () => "done", {
        retries: 3,
        retryDelayMs: 5,
        isolationLevel: "serializable",
      }),
    ).toBe("done");
  } finally {
    Math.random = originalRandom;
  }

  expect(retried.calls()).toBe(3);
  // Retry settings never reach the driver; the transaction options do.
  expect(attempts[0]).toEqual({ isolationLevel: "serializable" });
  expect(performance.now() - started).toBeGreaterThanOrEqual(5 + 10 - 2);

  const exhausted = make([serialization, serialization]);
  await expect(
    schema({ users: { id: int } }, { driver: exhausted.driver }).$transaction(
      async () => "never",
      { retries: 1, retryDelayMs: 0 },
    ),
  ).rejects.toBe(serialization);
  expect(exhausted.calls()).toBe(2);

  const other = make([unique]);
  await expect(
    schema({ users: { id: int } }, { driver: other.driver }).$transaction(
      async () => "never",
      { retries: 5, retryDelayMs: 0 },
    ),
  ).rejects.toBe(unique);
  expect(other.calls()).toBe(1);

  const plain = make([serialization]);
  await expect(
    schema({ users: { id: int } }, { driver: plain.driver }).$transaction(
      async () => "never",
    ),
  ).rejects.toBe(serialization);
  expect(plain.calls()).toBe(1);

  await expect(
    schema({ users: { id: int } }, { driver: plain.driver }).$transaction(
      async () => "never",
      { retries: 25 },
    ),
  ).rejects.toThrow(/between 0 and 20/);
  await expect(
    schema({ users: { id: int } }, { driver: plain.driver }).$transaction(
      async () => "never",
      { retryDelayMs: -1 },
    ),
  ).rejects.toThrow(/non-negative/);
});

test("retry waits double up to a second, or retryDelayMs when it is longer", async () => {
  const serialization = Object.assign(new Error("conflict"), { code: "40001" });
  const conflicting = (failures: number): Driver => {
    let calls = 0;

    return {
      execute: async () => [],
      close: async () => {},
      transaction: async (callback) => {
        if (calls++ < failures) {
          throw serialization;
        }

        return callback({
          execute: async () => [],
          transaction: async () => {
            throw new Error("unused");
          },
        });
      },
    };
  };
  const waits: number[] = [];
  const originalRandom = Math.random;
  const originalTimeout = globalThis.setTimeout;
  Math.random = () => 1;
  // Record each wait and continue at once.
  globalThis.setTimeout = ((resolve: () => void, delay: number) => {
    waits.push(delay);

    return originalTimeout(resolve, 0);
  }) as typeof setTimeout;

  try {
    for (const retryDelayMs of [10, 3000]) {
      await schema(
        { users: { id: int } },
        { driver: conflicting(20) },
      ).$transaction(async () => "done", { retries: 20, retryDelayMs });
    }
  } finally {
    Math.random = originalRandom;
    globalThis.setTimeout = originalTimeout;
  }

  expect(waits.slice(0, 20)).toEqual([
    10,
    20,
    40,
    80,
    160,
    320,
    640,
    ...Array(13).fill(1000),
  ]);
  expect(waits.slice(20)).toEqual(Array(20).fill(3000));
});

test("a bound database builds table handles on first use and still lists every table", async () => {
  const calls = { users: 0, posts: 0 };
  const connection: TransactionDriver = {
    execute: async () => [],
    transaction: async (callback) => callback(connection),
  };
  const model = schema(
    {
      users: { id: int.auto, name: text },
      posts: { id: int.auto, title: text },
    },
    {
      driver: {
        execute: async () => [],
        transaction: async (callback) => callback(connection),
        close: async () => {},
      },
    },
  );
  // Tables come first, in the snapshot's (sorted) order.
  const members = [
    "posts",
    "users",
    "$scope",
    "$batch",
    "$snapshot",
    "$createIndexes",
    "$transaction",
  ];

  expect(Object.keys(model)).toEqual([...members, "$close"]);
  expect(Object.isFrozen(model)).toBe(true);
  expect(model.users).toBe(model.users);
  expect({ ...model }.posts).toBe(model.posts);
  expect(Object.hasOwn(model, "users")).toBe(true);

  const scoped = model.$scope({
    users: (user) => {
      calls.users += 1;

      return user.id.is(1);
    },
    posts: (post) => {
      calls.posts += 1;

      return post.id.is(1);
    },
  });

  // $scope() ran each callback it was given once; binding a transaction runs
  // none, and a query runs only the callback of the table it reads.
  expect(calls).toEqual({ users: 1, posts: 1 });

  await scoped.$transaction(async (transaction) => {
    expect(Object.keys(transaction)).toEqual(members);
    expect(calls).toEqual({ users: 1, posts: 1 });
    expect(transaction.users).toBe(transaction.users);
    expect(transaction.users).not.toBe(scoped.users);
    await transaction.users((user) => ({ id: user.id }));
  });
  expect(calls.posts).toBe(1);
  expect(calls.users).toBeGreaterThan(1);

  // A callback that cannot be a filter still fails $scope() itself.
  expect(() => model.$scope({ users: (() => 1) as never })).toThrow();
});

test("every bound database shares the methods of its queries and runs them on its own connection", async () => {
  const sent: string[] = [];
  const row = { id: 1, name: "Ada", title: "T", count: 1 };
  let ordinal = 0;
  // Every transaction and savepoint gets a connection of its own, as a pool
  // gives one; a statement names the connection that ran it.
  const connect = (name: string): TransactionDriver => {
    let open = true;
    const connection: TransactionDriver & { close: () => void } = {
      execute: async (query) => {
        if (!open) {
          throw new Error(`${name} has ended`);
        }

        sent.push(`${name}: ${query.sql.split("\n", 1)[0]!.slice(0, 6)}`);

        return { rows: [row], affectedRows: 1 };
      },
      transaction: async (callback) => {
        const nested = connect(`${name}/savepoint ${++ordinal}`);

        try {
          return await callback(nested);
        } finally {
          (nested as typeof connection).close();
        }
      },
      close: () => {
        open = false;
      },
    };

    return connection;
  };
  const model = schema(
    {
      users: { id: int.auto, name: text },
      posts: { id: int.auto, title: text },
    },
    {
      driver: {
        execute: async (query) => {
          sent.push(`pool: ${query.sql.split("\n", 1)[0]!.slice(0, 6)}`);

          return { rows: [row], affectedRows: 1 };
        },
        transaction: async (callback) => {
          const connection = connect(`transaction ${++ordinal}`);

          try {
            return await callback(connection);
          } finally {
            (connection as TransactionDriver & { close: () => void }).close();
          }
        },
        close: async () => {},
      },
    },
  );
  const members = [
    "shape",
    "by",
    "byId",
    "get",
    "find",
    "insert",
    "upsert",
    "update",
    "delete",
    "$name",
  ];
  const scoped = model.$scope({ users: (user) => user.name.is("Ada") });
  type Users = typeof model.users;
  let kept: Users | undefined;
  let keptLookup: ReturnType<Users["byId"]> | undefined;
  let keptQuery: PromiseLike<unknown> | undefined;

  // One prototype for the queries and one for the key lookups of every
  // database; a table's own members stay its own, on each of them.
  const queries = Object.getPrototypeOf(model.users);
  const lookups = Object.getPrototypeOf(model.users.byId(1));

  expect(Object.isFrozen(queries)).toBe(true);
  expect(Object.isFrozen(lookups)).toBe(true);
  expect(Object.getPrototypeOf(lookups)).toBe(queries);
  expect(Object.keys(model.users)).toEqual(members);
  expect(Object.isFrozen(model.users)).toBe(true);
  expect(model.users.$name).toBe("users");

  await model.$transaction(async (transaction) => {
    kept = transaction.users;
    keptLookup = transaction.users.byId(1);
    keptQuery = transaction.posts((post) => ({ id: post.id }));

    for (const bound of [transaction.users, scoped.users, transaction.posts]) {
      expect(Object.getPrototypeOf(bound)).toBe(queries);
      expect(Object.keys(bound)).toEqual(members);
      expect(Object.isFrozen(bound)).toBe(true);
    }

    expect(Object.getPrototypeOf(keptLookup)).toBe(lookups);
    expect(Object.getPrototypeOf(keptQuery)).toBe(queries);
    expect(transaction.users).not.toBe(model.users);
    expect(transaction.users.get).not.toBe(model.users.get);

    // Detached members and methods stay bound to their own database.
    const { get, insert } = transaction.users;
    const { one } = keptLookup;
    const { count } = model.users;

    await get(1);
    await one();
    await insert({ name: "Bo" });
    await count();
    await model.users.get(1);
    await scoped.users.find(1);
    await transaction.$transaction(async (savepoint) => {
      await savepoint.users.byId(1).first();
      await transaction.users.count();
    });
    await transaction.$scope({ posts: (post) => post.id.is(1) }).posts.count();
  });

  expect(sent).toEqual([
    "transaction 1: SELECT",
    "transaction 1: SELECT",
    "transaction 1: INSERT",
    "pool: SELECT",
    "pool: SELECT",
    "pool: SELECT",
    "transaction 1/savepoint 2: SELECT",
    "transaction 1: SELECT",
    "transaction 1: SELECT",
  ]);

  // A second transaction is another connection, and what was kept from the
  // first one still belongs to the first, which has ended.
  sent.length = 0;
  await model.$transaction(async (transaction) => {
    expect(transaction.users).not.toBe(kept);
    await transaction.users.get(1);
    await expect(kept!.get(1)).rejects.toThrow("transaction 1 has ended");
    await expect(kept!.count()).rejects.toThrow("transaction 1 has ended");
    await expect(keptLookup!.one()).rejects.toThrow("transaction 1 has ended");
    await expect(Promise.resolve(keptQuery)).rejects.toThrow(
      "transaction 1 has ended",
    );
    await expect(kept!.insert({ name: "Cy" }).execute()).rejects.toThrow(
      "transaction 1 has ended",
    );
  });
  expect(sent).toEqual(["transaction 3: SELECT"]);

  // A scope stays with the database it was given to.
  const scopedSQL = scoped.users.byId(1).toSQL();
  const plainSQL = model.users.byId(1).toSQL();

  expect(scopedSQL.parameters).toEqual(["Ada", 1]);
  expect(plainSQL.parameters).toEqual([1]);
  await model.$transaction(async (transaction) => {
    expect(transaction.users.byId(1).toSQL()).toEqual(plainSQL);
    expect(
      transaction
        .$scope({ users: (user) => user.name.is("Ada") })
        .users.byId(1)
        .toSQL(),
    ).toEqual(scopedSQL);
  });
  await scoped.$transaction(async (transaction) => {
    expect(transaction.users.byId(1).toSQL()).toEqual(scopedSQL);
    expect(transaction.posts.byId(1).toSQL().parameters).toEqual([1]);
  });
});
