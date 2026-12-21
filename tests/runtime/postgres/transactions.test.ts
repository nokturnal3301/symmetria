import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  schema,
  prepare,
  index,
  int,
  text,
  bool,
  bigint,
  jsonb,
  sql,
  IsolationLevel,
} from "../../../packages/runtime/src";
import {
  afterLockWait,
  postgres,
  searchPathURL,
  type Driver,
} from "../../support/postgres";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("indexes and transactions on PostgreSQL", () => {
  const namespace = `symmetria_atomic_${crypto.randomUUID().replaceAll("-", "")}`;
  const driver = postgres({ url: searchPathURL(namespace), max: 1 });
  const observerDriver = postgres({ url: searchPathURL(namespace), max: 1 });

  const connect = (connection: Driver) =>
    schema(
      {
        accounts: {
          id: int.auto,
          owner: text,
          email: text,
          active: bool.default(true),
          balance: bigint.default(0n),
          metadata: jsonb<unknown>().nullable,
        },
        entries: ({ accounts }) => ({
          id: int.auto,
          account: accounts,
          externalId: text,
        }),
      },
      {
        driver: connection,
        indexes: ({ accounts, entries }) => ({
          activeEmail: index(accounts.email).unique.where(
            accounts.active.is(true),
          ),
          accountsByBalance: index(accounts.balance.descending).include(
            accounts.owner,
          ),
          accountsLowerOwner: index(sql<string>`lower(${accounts.owner})`),
          accountsMetadata: index(accounts.metadata).using("gin"),
          entriesExternalId: index(entries.accountId, entries.externalId)
            .unique,
        }),
      },
    );

  const model = connect(driver);
  const observer = connect(observerDriver);

  const run = (statement: string) =>
    driver.execute({ sql: statement, parameters: [] });

  const balances = () =>
    model
      .accounts(
        (accounts) => ({
          balance: accounts.balance,
        }),
        { orderBy: (accounts) => accounts.id.ascending },
      )
      .execute();

  beforeAll(async () => {
    await run(`CREATE SCHEMA "${namespace}"`);
    await run(
      "CREATE TABLE accounts (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner text NOT NULL, email text NOT NULL, active boolean NOT NULL DEFAULT true, balance bigint NOT NULL DEFAULT 0, metadata jsonb)",
    );
    await run(
      "CREATE TABLE entries (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, account_id integer NOT NULL REFERENCES accounts(id), external_id text NOT NULL)",
    );
    await model.$createIndexes().execute();
  });
  beforeEach(async () => {
    await run("TRUNCATE accounts, entries RESTART IDENTITY CASCADE");
    await model.accounts
      .insert([
        { owner: "Ada", email: "ada@example.test", balance: 100n },
        { owner: "Grace", email: "grace@example.test", balance: 50n },
      ])
      .execute();
  });
  afterAll(async () => {
    try {
      await run(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    } finally {
      await Promise.all([model.$close(), observer.$close()]);
    }
  });

  test("a relation filter checks the current owner after a concurrent move", async () => {
    await model.entries.insert({ accountId: 1, externalId: "original" });
    for (const write of [
      observer.entries.update({ externalId: "edited" }),
      observer.entries.delete(),
    ]) {
      await run("UPDATE entries SET account_id = 1");
      const result = await afterLockWait(
        driver,
        "UPDATE entries SET account_id = 2",
        () => write.where((entry) => entry.account.owner.is("Ada")).execute(),
      );
      expect(result.affectedRows).toBe(0);
      expect(
        await model.entries((row) => ({
          owner: row.account.owner,
          value: row.externalId,
        })),
      ).toEqual([{ owner: "Grace", value: "original" }]);
    }
    expect(
      await observer.entries
        .delete()
        .where((entry) => entry.account.owner.is("Grace")),
    ).toEqual({ affectedRows: 1 });
  });

  test("PostgreSQL stores compound, covering, expression, GIN and partial unique indexes", async () => {
    const result = await driver.execute({
      sql: "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1",
      parameters: [namespace],
    });
    const rows = Array.isArray(result) ? result : result.rows;
    expect(
      rows.find((row) => row.indexname === "accounts_by_balance")?.indexdef,
    ).toContain("INCLUDE (owner)");
    expect(
      rows.find((row) => row.indexname === "accounts_lower_owner")?.indexdef,
    ).toContain("lower(owner)");
    expect(
      rows.find((row) => row.indexname === "accounts_metadata")?.indexdef,
    ).toContain("USING gin");
    expect(
      rows.find((row) => row.indexname === "active_email")?.indexdef,
    ).toContain("WHERE (active = true)");
    await expect(
      model.accounts
        .insert({ owner: "Duplicate", email: "ada@example.test" })
        .execute(),
    ).rejects.toThrow();
    await model.accounts
      .insert({ owner: "Inactive", email: "ada@example.test", active: false })
      .execute();
    await model.entries
      .insert({ accountId: 1, externalId: "invoice" })
      .execute();
    await expect(
      model.entries.insert({ accountId: 1, externalId: "invoice" }).execute(),
    ).rejects.toThrow();
    await model.entries
      .insert({ accountId: 2, externalId: "invoice" })
      .execute();
  });

  test("CONCURRENTLY creates a real index and IF NOT EXISTS is repeatable", async () => {
    const local = schema(
      { accounts: { id: int.auto, owner: text } },
      {
        driver,
        indexes: ({ accounts }) => ({ concurrentOwner: index(accounts.owner) }),
      },
    );
    await local.$createIndexes({ concurrently: true }).execute();
    await local
      .$createIndexes({ concurrently: true, ifNotExists: true })
      .execute();
    const result = await run(
      "SELECT indisvalid FROM pg_index WHERE indexrelid = 'concurrent_owner'::regclass",
    );
    expect(
      Array.isArray(result)
        ? result[0]?.indisvalid
        : result.rows[0]?.indisvalid,
    ).toBe(true);
    await local.$transaction(async (transaction) => {
      // @ts-expect-error concurrent indexes are unavailable in a transaction
      expect(() => transaction.$createIndexes({ concurrently: true })).toThrow(
        /inside a transaction/,
      );
    });
  });

  test("commit returns callback values and all changes become visible atomically", async () => {
    const result = await model.$transaction(async (transaction) => {
      await transaction.accounts
        .update((accounts) => ({ balance: accounts.balance.minus(25n) }))
        .where((accounts) => accounts.id.is(1))
        .execute();
      await transaction.accounts
        .update((accounts) => ({ balance: accounts.balance.plus(25n) }))
        .where((accounts) => accounts.id.is(2))
        .execute();
      expect(
        await observer
          .accounts(
            (accounts) => ({
              balance: accounts.balance,
            }),
            { orderBy: (accounts) => accounts.id.ascending },
          )
          .execute(),
      ).toEqual([{ balance: 100n }, { balance: 50n }]);

      return ["transferred", 25n] as const;
    });
    expect(result).toEqual(["transferred", 25n]);
    expect(await balances()).toEqual([{ balance: 75n }, { balance: 75n }]);
  });

  test("callback errors rollback changes and preserve the original error", async () => {
    const failure = new Error("cancel transfer");
    await expect(
      model.$transaction(async (transaction) => {
        await transaction.accounts
          .update({ balance: 0n })
          .where((accounts) => accounts.id.is(1))
          .execute();
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("caught SQL failures still abort the transaction rather than reporting a false commit", async () => {
    await expect(
      model.$transaction(async (transaction) => {
        await transaction.accounts
          .update({ balance: 0n })
          .where((accounts) => accounts.id.is(1))
          .execute();

        try {
          await transaction.accounts
            .insert({ owner: "Duplicate", email: "ada@example.test" })
            .execute();
        } catch {
          /* Intentionally caught: PostgreSQL has still aborted this transaction. */
        }

        return "must not commit";
      }),
    ).rejects.toThrow();
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("nested savepoints rollback independently and permit recovery from constraint errors", async () => {
    await model.$transaction(async (transaction) => {
      await transaction.accounts
        .update({ balance: 90n })
        .where((accounts) => accounts.id.is(1))
        .execute();
      await expect(
        transaction.$transaction(async (savepoint) => {
          await savepoint.accounts
            .update({ balance: 0n })
            .where((accounts) => accounts.id.is(2))
            .execute();
          await savepoint.accounts
            .insert({ owner: "Duplicate", email: "ada@example.test" })
            .execute();
        }),
      ).rejects.toThrow();
      await transaction.$transaction(async (savepoint) => {
        await savepoint.$transaction(async (nested) => {
          await nested.accounts
            .update({ balance: 60n })
            .where((accounts) => accounts.id.is(2))
            .execute();
        });
      });
    });
    expect(await balances()).toEqual([{ balance: 90n }, { balance: 60n }]);
  });

  test("outer rollback also reverts changes released by successful savepoints", async () => {
    await expect(
      model.$transaction(async (transaction) => {
        await transaction.$transaction(async (savepoint) => {
          await savepoint.accounts
            .update({ balance: 0n })
            .where((accounts) => accounts.id.is(1))
            .execute();
        });
        throw new Error("rollback outer");
      }),
    ).rejects.toThrow("rollback outer");
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("transaction and savepoint query handles cannot be executed after their callback", async () => {
    // Queries are thenable: returning one directly would execute it inside the callback.
    const { query } = await model.$transaction(async (transaction) => ({
      query: transaction.accounts((accounts) => ({ id: accounts.id })),
    }));
    await expect(query.execute()).rejects.toThrow(/context is closed/);
    expect(
      await model.$transaction(async (transaction) =>
        transaction.accounts((accounts) => ({ id: accounts.id })),
      ),
    ).toHaveLength(2);
    await model.$transaction(async (transaction) => {
      const { nested } = await transaction.$transaction(async (savepoint) => ({
        nested: savepoint.accounts((accounts) => ({ id: accounts.id })),
      }));
      await expect(nested.execute()).rejects.toThrow(/context is closed/);
      expect(
        await transaction
          .accounts((accounts) => ({ id: accounts.id }))
          .execute(),
      ).toHaveLength(2);
    });
  });

  test("prepared reads bind independently and mutations preserve JSON and bigint codecs", async () => {
    const lookup = prepare(
      { id: int, pattern: text, size: int },
      (parameters) =>
        model.accounts(
          (accounts) => ({
            id: accounts.id,
            owner: accounts.owner,
            balance: accounts.balance,
            metadata: accounts.metadata,
          }),
          {
            where: (accounts) => [
              accounts.id.is(parameters.id),
              accounts.owner.ilike(parameters.pattern),
            ],
            limit: parameters.size,
          },
        ),
    );
    const results = await Promise.all([
      lookup.execute({ id: 1, pattern: "a%", size: 1 }),
      lookup.execute({ id: 2, pattern: "g%", size: 1 }),
    ]);
    expect(results).toEqual([
      [{ id: 1, owner: "Ada", balance: 100n, metadata: null }],
      [{ id: 2, owner: "Grace", balance: 50n, metadata: null }],
    ]);
    const update = prepare(
      { id: int, amount: bigint, metadata: jsonb<unknown>().nullable },
      (parameters) =>
        model.accounts
          .update((accounts) => ({
            balance: accounts.balance.plus(parameters.amount),
            metadata: parameters.metadata,
          }))
          .where((accounts) => accounts.id.is(parameters.id))
          .returning((accounts) => [accounts.balance, accounts.metadata]),
    );
    expect(
      await update.execute({
        id: 1,
        amount: 9007199254740993n,
        metadata: { tags: ["prepared"] },
      }),
    ).toEqual([
      { balance: 9007199254741093n, metadata: { tags: ["prepared"] } },
    ]);
    expect(await update.execute({ id: 2, amount: 1n, metadata: null })).toEqual(
      [{ balance: 51n, metadata: null }],
    );
    expect(
      await run(
        "SELECT jsonb_typeof(metadata) AS kind FROM accounts WHERE id = 1",
      ),
    ).toMatchObject({ rows: [{ kind: "object" }] });
  });

  test("prepared queries retain transaction and savepoint lifetime checks", async () => {
    const escaped = await model.$transaction(async (transaction) => {
      const prepared = prepare({ id: int }, (parameters) =>
        transaction.accounts(
          (accounts) => ({
            balance: accounts.balance,
          }),
          { where: (accounts) => accounts.id.is(parameters.id) },
        ),
      );
      expect(await prepared.execute({ id: 1 })).toEqual([{ balance: 100n }]);
      const nested = await transaction.$transaction(async (savepoint) =>
        savepoint.accounts((accounts) => ({ id: accounts.id })).prepare(),
      );
      await expect(nested.execute()).rejects.toThrow(/context is closed/);

      return prepared;
    });
    await expect(escaped.execute({ id: 1 })).rejects.toThrow(
      /context is closed/,
    );
    await expect(
      model.$transaction(async (transaction) => {
        const write = prepare({ amount: bigint }, (parameters) =>
          transaction.accounts.update({ balance: parameters.amount }).all(),
        );
        await write.execute({ amount: 0n });
        throw new Error("rollback prepared write");
      }),
    ).rejects.toThrow("rollback prepared write");
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("isolation, read-only and deferrable options reach the server", async () => {
    const result = await model.$transaction(
      async (transaction) =>
        transaction
          .accounts((accounts) => ({
            isolation:
              sql<IsolationLevel>`current_setting('transaction_isolation')`.as(
                "isolation",
              ),
            readOnly: sql<string>`current_setting('transaction_read_only')`.as(
              "readOnly",
            ),
            deferrable:
              sql<string>`current_setting('transaction_deferrable')`.as(
                "deferrable",
              ),
          }))
          .first(),
      {
        isolationLevel: IsolationLevel.Serializable,
        readOnly: true,
        deferrable: true,
      },
    );
    expect(result).toEqual({
      isolation: "serializable",
      readOnly: "on",
      deferrable: "on",
    });
    await expect(
      model.$transaction(
        async (transaction) =>
          transaction.accounts.update({ balance: 0n }).execute(),
        { readOnly: true },
      ),
    ).rejects.toThrow();
  });

  test("FOR UPDATE excludes locked rows from a concurrent SKIP LOCKED query", async () => {
    await model.$transaction(async (transaction) => {
      await transaction
        .accounts(
          (accounts) => ({
            id: accounts.id,
          }),
          { where: (accounts) => accounts.id.is(1), forUpdate: true },
        )
        .execute();
      const rows = await observer.$transaction(async (other) =>
        other
          .accounts(
            (accounts) => ({
              id: accounts.id,
            }),
            {
              orderBy: (accounts) => accounts.id.ascending,
              forUpdate: { skipLocked: true },
            },
          )
          .execute(),
      );
      expect(rows).toEqual([{ id: 2 }]);
      await expect(
        observer.$transaction(async (other) =>
          other
            .accounts(
              (accounts) => ({
                id: accounts.id,
              }),
              {
                where: (accounts) => accounts.id.is(1),
                forUpdate: { noWait: true },
              },
            )
            .execute(),
        ),
      ).rejects.toThrow();
    });
  });

  test("count(), exists() and aggregate() of a FOR UPDATE source lock every row it selects", async () => {
    const lockedElsewhere = (id: number) =>
      observer
        .$transaction(async (other) =>
          other
            .accounts((accounts) => ({ id: accounts.id }), {
              where: (accounts) => accounts.id.is(id),
              forUpdate: { noWait: true },
            })
            .execute(),
        )
        .then(
          () => false,
          () => true,
        );

    type Transaction = Parameters<Parameters<typeof model.$transaction>[0]>[0];

    for (const read of [
      (transaction: Transaction) =>
        transaction.accounts({ forUpdate: true }).count(),
      (transaction: Transaction) =>
        transaction.accounts({ forUpdate: true }).exists(),
      (transaction: Transaction) =>
        transaction
          .accounts({ forShare: true })
          .aggregate((_, { count }) => ({ n: count() })),
    ]) {
      await model.$transaction(async (transaction) => {
        await read(transaction);
        expect([await lockedElsewhere(1), await lockedElsewhere(2)]).toEqual([
          true,
          true,
        ]);
      });
    }

    // skipLocked counts, and finds, the rows it could lock.
    await model.$transaction(async (transaction) => {
      await transaction
        .accounts((accounts) => ({ id: accounts.id }), {
          where: (accounts) => accounts.id.is(1),
          forUpdate: true,
        })
        .execute();
      expect(
        await observer.$transaction((other) =>
          other.accounts({ forUpdate: { skipLocked: true } }).count(),
        ),
      ).toBe(1);
      expect(
        await observer.$transaction((other) =>
          other
            .accounts({
              where: (accounts) => accounts.id.is(1),
              forUpdate: { skipLocked: true },
            })
            .exists(),
        ),
      ).toBe(false);
    });
    expect(await model.accounts({ forUpdate: true }).count()).toBe(2);
  });

  test("a repeatable-read transaction retains its snapshot across another connection's commit", async () => {
    await model.$transaction(
      async (transaction) => {
        const query = transaction.accounts(
          (accounts) => ({
            balance: accounts.balance,
          }),
          { where: (accounts) => accounts.id.is(1) },
        );
        expect(await query.first()).toEqual({ balance: 100n });
        await observer.accounts
          .update({ balance: 200n })
          .where((accounts) => accounts.id.is(1))
          .execute();
        expect(await query.first()).toEqual({ balance: 100n });
      },
      { isolationLevel: IsolationLevel.RepeatableRead },
    );
    expect((await balances())[0]?.balance).toBe(200n);
  });

  test("transactional index DDL rolls back with its enclosing callback", async () => {
    const local = schema(
      { accounts: { id: int.auto, owner: text } },
      {
        driver,
        indexes: ({ accounts }) => ({ rolledBackIndex: index(accounts.owner) }),
      },
    );
    await expect(
      local.$transaction(async (transaction) => {
        await transaction.$createIndexes().execute();
        throw new Error("cancel DDL");
      }),
    ).rejects.toThrow("cancel DDL");
    const result = await run("SELECT to_regclass('rolled_back_index') AS name");
    expect(
      Array.isArray(result) ? result[0]?.name : result.rows[0]?.name,
    ).toBeNull();
  });

  test("unfinished operations are drained and rolled back when the callback returns early", async () => {
    let unfinished: Promise<unknown> | undefined;
    await expect(
      model.$transaction(async (transaction) => {
        unfinished = transaction.accounts
          .update({ balance: 0n })
          .where((accounts) => accounts.id.is(1))
          .execute()
          .then(
            () => "updated",
            (error: Error) => error.message,
          );
      }),
    ).rejects.toThrow(/await all transaction operations/);
    // The update ran, but the transaction rolled it back: it must not look successful.
    expect(await unfinished).toBe(
      "symmetria: the transaction ended before this operation was awaited; it was rolled back",
    );
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("an open stream at callback exit fails the transaction instead of committing it", async () => {
    let rows: AsyncIterator<unknown> | undefined;
    await expect(
      model.$transaction(async (transaction) => {
        await transaction.accounts
          .update({ balance: 0n })
          .where((accounts) => accounts.id.is(1))
          .execute();
        rows = transaction
          .accounts((accounts) => ({ id: accounts.id }))
          .stream({ size: 1 })
          [Symbol.asyncIterator]();
        await rows.next();
      }),
    ).rejects.toThrow(/finish or break out of every stream\(\)/);
    await expect(rows!.next()).rejects.toThrow(
      /ended while the stream was open and was rolled back/,
    );
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("a stream left open stops at its transaction's rollback, also with rows fetched before it", async () => {
    let rows: AsyncIterator<{ id: number; balance: bigint }> | undefined;
    await expect(
      model.$transaction(async (transaction) => {
        await transaction.accounts
          .update({ balance: 0n })
          .where((accounts) => accounts.id.is(2))
          .execute();
        // Both rows arrive with the first fetch.
        rows = transaction
          .accounts(
            (accounts) => ({ id: accounts.id, balance: accounts.balance }),
            { orderBy: (accounts) => accounts.id.ascending },
          )
          .stream({ size: 10 })
          [Symbol.asyncIterator]();
        await rows.next();
      }),
    ).rejects.toThrow(/finish or break out of every stream\(\)/);
    // The second row, balance 0, was rolled back.
    await expect(rows!.next()).rejects.toThrow(
      /ended while the stream was open and was rolled back/,
    );
    expect(await rows!.next()).toEqual({ done: true, value: undefined });
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("a stream of the transaction stops inside one of its savepoints without holding it up", async () => {
    const result = await model.$transaction(async (transaction) => {
      const rows = transaction
        .accounts((accounts) => ({ id: accounts.id }), {
          orderBy: (accounts) => accounts.id.ascending,
        })
        .stream({ size: 1 })
        [Symbol.asyncIterator]();
      const first = await rows.next();
      // A fetch on the parent there is refused like a plain parent query,
      // and the cursor closes once the savepoint ends.
      const refused = await transaction.$transaction(async () =>
        rows.next().then(
          () => "fetched",
          (error: Error) => error.message,
        ),
      );
      const broken = transaction
        .accounts((accounts) => ({ id: accounts.id }))
        .stream({ size: 1 })
        [Symbol.asyncIterator]();
      await broken.next();
      // `break` there just ends the loop.
      await transaction.$transaction(async (savepoint) => {
        await savepoint.accounts.count();
        await broken.return!();
      });

      return {
        first: first.value,
        refused,
        count: await transaction.accounts.count(),
      };
    });

    expect(result).toEqual({
      first: { id: 1 },
      refused:
        "symmetria: await the nested transaction before using its parent context",
      count: 2,
    });
  });

  test("a stream inside a transaction leaves the planner's cursor setting as it was", async () => {
    const settings = await model.$transaction(async (transaction) => {
      const setting = (value?: string) =>
        transaction
          .accounts(
            () => ({
              value:
                value === undefined
                  ? sql<string>`current_setting('cursor_tuple_fraction')`
                  : sql<string>`set_config('cursor_tuple_fraction', ${value}, true)`,
            }),
            { limit: 1 },
          )
          .first();

      await setting("0.3");
      const ids: number[] = [];

      for await (const row of transaction
        .accounts((accounts) => ({ id: accounts.id }))
        .stream({ size: 1 })) {
        ids.push(row.id);
      }

      return { ids: ids.length, after: (await setting())!.value };
    });

    expect(settings).toEqual({ ids: 2, after: "0.3" });
  });

  test("a savepoint queues concurrent parent queries and sibling savepoints until it ends", async () => {
    await model.$transaction(async (transaction) => {
      const order: string[] = [];
      const nested = transaction.$transaction(async (savepoint) => {
        await savepoint.accounts
          .update({ balance: 80n })
          .where((accounts) => accounts.id.is(1))
          .execute();
        // The parent waits for this savepoint, so using it here could never finish.
        await expect(
          transaction.accounts((accounts) => ({ id: accounts.id })).execute(),
        ).rejects.toThrow(/await the nested transaction/);
        await expect(transaction.$transaction(async () => 1)).rejects.toThrow(
          /await the nested transaction/,
        );
        order.push("savepoint");
      });
      const parent = transaction
        .accounts((accounts) => ({ balance: accounts.balance }), {
          where: (accounts) => accounts.id.is(1),
        })
        .first();
      const sibling = transaction.$transaction(async (savepoint) => {
        order.push("sibling");

        return savepoint
          .accounts((accounts) => ({ balance: accounts.balance }), {
            where: (accounts) => accounts.id.is(1),
          })
          .first();
      });

      expect(await Promise.all([parent, sibling, nested])).toEqual([
        { balance: 80n },
        { balance: 80n },
        undefined,
      ]);
      expect(order).toEqual(["savepoint", "sibling"]);
    });
    expect((await balances())[0]?.balance).toBe(80n);
  });

  test("savepoints wait for already-issued parent queries", async () => {
    await model.$transaction(async (transaction) => {
      const pending = transaction.accounts
        .update({ balance: 90n })
        .where((accounts) => accounts.id.is(1))
        .execute();
      const balance = await transaction.$transaction(async (savepoint) =>
        savepoint
          .accounts(
            (accounts) => ({
              balance: accounts.balance,
            }),
            { where: (accounts) => accounts.id.is(1) },
          )
          .first(),
      );
      expect(balance).toEqual({ balance: 90n });
      expect(await pending).toEqual({ affectedRows: 1 });
    });
  });

  test("concurrent statements, bulk inserts and nested inserts share one transaction", async () => {
    const rows = Array.from({ length: 70_000 }, (_, index) => ({
      owner: `bulk ${index}`,
      email: `bulk${index}@example.test`,
      active: false,
    }));
    const [first, second, count] = await model.$transaction(
      async (transaction) =>
        Promise.all([
          transaction.accounts.insert(rows.slice(0, 35_000)).execute(),
          transaction.accounts.insert(rows.slice(35_000)).execute(),
          transaction.accounts.count(),
          transaction.accounts.insert({
            owner: "Nested",
            email: "nested@example.test",
            entries: { create: [{ externalId: "e1" }, { externalId: "e2" }] },
          }),
        ]),
    );
    expect([first, second]).toEqual([
      { affectedRows: 35_000 },
      { affectedRows: 35_000 },
    ]);
    expect(count).toBeGreaterThanOrEqual(2);
    expect(
      await model
        .accounts((accounts) => ({ id: accounts.id }), {
          where: (accounts) => accounts.active.is(false),
        })
        .count(),
    ).toBe(70_000);
    expect(
      await model.entries((entries) => ({ externalId: entries.externalId }), {
        orderBy: (entries) => entries.externalId.ascending,
      }),
    ).toEqual([{ externalId: "e1" }, { externalId: "e2" }]);
  });

  test("reads in Promise.all start in the array's order, after the writes before them", async () => {
    const [, counted, renamed, page, batch, exists] = await model.$transaction(
      (transaction) =>
        Promise.all([
          transaction.accounts.insert({
            owner: "Linus",
            email: "linus@example.test",
          }),
          transaction.accounts.count(),
          transaction.accounts.byId(1).update({ owner: "Ada L." }),
          transaction.accounts.get(1),
          transaction.accounts
            .update({ active: false })
            .where((accounts) => accounts.id.is(2)),
          transaction
            .accounts((accounts) => ({ id: accounts.id }), {
              where: (accounts) => accounts.active.is(true),
              orderBy: (accounts) => accounts.id.ascending,
            })
            .page({ size: 5 }),
          transaction.$batch((batch) => [
            batch.accounts.find(3),
            batch.accounts.aggregate((accounts, { count }) => ({
              n: count(),
            })),
          ]),
          transaction.accounts.delete().where((accounts) => accounts.id.is(3)),
          transaction.accounts({ where: { id: 3 } }).exists(),
        ]).then((all) => [all[0], all[1], all[3], all[5], all[6], all[8]]),
    );

    expect(counted).toBe(3);
    expect(renamed).toMatchObject({ id: 1, owner: "Ada L." });
    expect((page as { items: unknown[] }).items).toEqual([
      { id: 1 },
      { id: 3 },
    ]);
    expect(batch).toMatchObject([{ owner: "Linus" }, { n: 3 }]);
    expect(exists).toBe(false);
  });

  test("a read starts when it is awaited, once, and is a promise", async () => {
    const count = model.accounts.count();

    expect(count).toBeInstanceOf(Promise);
    await model.accounts.insert({
      owner: "Linus",
      email: "linus@example.test",
    });
    // Started by the first await, after the insert; later ones share it.
    expect(await count).toBe(3);
    await model.accounts.byId(3).delete();
    expect(await count).toBe(3);
    await expect(model.accounts.get(99)).rejects.toMatchObject({
      code: "SYMMETRIA_RECORD_NOT_FOUND",
    });
    // One that is never awaited never runs, so it holds up nothing.
    expect(
      await model.$transaction(async (transaction) => {
        void transaction.accounts.count();
        void transaction.accounts.get(1);

        return "committed";
      }),
    ).toBe("committed");
  });

  test("a connection whose ROLLBACK failed is closed, not returned to the pool", async () => {
    const single = postgres({ url: databaseUrl!, max: 1 });

    try {
      const pid = async () => {
        const result = await single.execute({
          sql: "SELECT pg_backend_pid() AS pid",
          parameters: [],
        });

        return Number((Array.isArray(result) ? result : result.rows)[0]!.pid);
      };
      const before = await pid();

      // The server ends the session: the ROLLBACK after the callback fails
      // with 57P01, a server error on Bun as on node-postgres.
      await expect(
        single.transaction(async (transaction) => {
          await observerDriver.execute({
            sql: "SELECT pg_terminate_backend($1)",
            parameters: [before],
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          await transaction.execute({ sql: "SELECT 1", parameters: [] });
        }),
      ).rejects.toThrow();
      expect(await pid()).not.toBe(before);
    } finally {
      await single.close();
    }
  });

  test("a nested transaction that cannot be rolled back to its savepoint fails the transaction around it", async () => {
    const send = (
      executor: Pick<Driver, "execute">,
      statement: string,
    ): Promise<unknown> => executor.execute({ sql: statement, parameters: [] });

    const outcome = await driver
      .transaction(async (transaction) => {
        await send(transaction, "UPDATE accounts SET balance = 0 WHERE id = 1");

        // Caught, as after any failed nested transaction; but its savepoint
        // was gone when its statement failed, so PostgreSQL has aborted the
        // whole transaction and would answer COMMIT with ROLLBACK.
        await transaction
          .transaction(async (nested) => {
            await send(nested, "RELEASE SAVEPOINT symmetria_savepoint_1");
            await send(nested, "SELECT 1 / 0");
          })
          .catch(() => {});

        return "committed";
      })
      .catch((error: unknown) => error);

    expect(outcome).toMatchObject({
      sqlState: "3B001",
      cause: { sqlState: "22012" },
    });
    expect(await balances()).toEqual([{ balance: 100n }, { balance: 50n }]);
  });

  test("a COMMIT that PostgreSQL answers with ROLLBACK is an error, however it is written", async () => {
    // What a statement that is one COMMIT may look like.
    const commits = [
      "COMMIT",
      "commit",
      "COMMIT;",
      " COMMIT",
      "END",
      "COMMIT WORK",
      "COMMIT TRANSACTION",
      "END TRANSACTION",
      "COMMIT AND NO CHAIN",
      "/* done */ COMMIT",
      "COMMIT -- done",
      // An empty statement beside it is none.
      "COMMIT;;",
      ";COMMIT",
      "; END ;",
    ];

    await driver.session(async (session) => {
      const send = (statement: string) =>
        session.execute({ sql: statement, parameters: [] });

      for (const [index, commit] of commits.entries()) {
        // A transaction written by hand, with a failed statement in it.
        await send("BEGIN");
        await send("UPDATE accounts SET balance = 0 WHERE id = 1");
        await expect(send("SELECT 1 / 0")).rejects.toThrow();
        await expect(send(commit)).rejects.toThrow(
          "symmetria: the transaction was rolled back, not committed: a statement in it had failed, and PostgreSQL answers the COMMIT of such a transaction with ROLLBACK",
        );

        // The same statement after a healthy write commits it.
        await send("BEGIN");
        await send(`UPDATE accounts SET balance = ${index + 1} WHERE id = 2`);
        await send(commit);
        // Sent with nothing open, it is PostgreSQL's warning, no error.
        await send(commit);
      }

      // A rollback is answered with ROLLBACK as well, and is none.
      await send("BEGIN");
      await send("ROLLBACK");
    });

    expect(await balances()).toEqual([
      { balance: 100n },
      { balance: BigInt(commits.length) },
    ]);
  });

  test("a session transaction whose BEGIN the server refused leaves the session's own transaction as it was", async () => {
    await driver.session(async (session) => {
      const send = (statement: string) =>
        session.execute({ sql: statement, parameters: [] });

      // A transaction the session opened by hand; a statement after its
      // savepoint failed.
      await send("BEGIN");
      await send("UPDATE accounts SET balance = 7 WHERE id = 1");
      await send("SAVEPOINT mine");
      await expect(send("SELECT 1 / 0")).rejects.toThrow();
      // PostgreSQL refuses this BEGIN, which opens nothing: a ROLLBACK after
      // it would end the session's transaction and lose its write.
      await expect(
        session.transaction(async () => "ran"),
      ).rejects.toMatchObject({ sqlState: "25P02" });
      await send("ROLLBACK TO SAVEPOINT mine");
      await send("COMMIT");
    });

    expect(await balances()).toEqual([{ balance: 7n }, { balance: 50n }]);
  });

  test("a pooled connection left inside a transaction block is closed when its BEGIN is refused", async () => {
    const single = postgres({ url: searchPathURL(namespace), max: 1 });
    const send = (executor: Pick<Driver, "execute">, statement: string) =>
      executor.execute({ sql: statement, parameters: [] });

    try {
      // One text of several statements whose second fails leaves the pool's
      // only connection inside an aborted block.
      await expect(
        send(single, "BEGIN; SELECT 1 / 0; COMMIT"),
      ).rejects.toMatchObject({ sqlState: "22012" });
      // The first transaction finds it so, and the next one gets a
      // connection that works.
      await expect(
        single.transaction((transaction) => send(transaction, "SELECT 1")),
      ).rejects.toMatchObject({ sqlState: "25P02" });
      await single.transaction((transaction) =>
        send(transaction, "UPDATE accounts SET balance = 3 WHERE id = 1"),
      );
      await send(single, "SELECT 1");

      // Inside an open block that has run a query, a BEGIN that names an
      // isolation level is refused too.
      await send(single, "BEGIN; SELECT 1");
      await expect(
        single.transaction((transaction) => send(transaction, "SELECT 1"), {
          isolationLevel: IsolationLevel.Serializable,
        }),
      ).rejects.toMatchObject({ sqlState: "25001" });
      await single.transaction(
        (transaction) =>
          send(transaction, "UPDATE accounts SET balance = 4 WHERE id = 2"),
        { isolationLevel: IsolationLevel.Serializable },
      );
    } finally {
      await single.close();
    }

    expect(await balances()).toEqual([{ balance: 3n }, { balance: 4n }]);
  });

  test("closing the driver inside its own transaction or session is refused, and both go on", async () => {
    const refusal = (within: "transaction" | "session") =>
      `symmetria: close() was called inside a ${within}() of the same driver that is still open, and is refused: it waits for that ${within}, which may be waiting for it. Close the driver after the ${within} ends; a shutdown timer or signal handler set inside one counts as inside it, so set it outside transactions and sessions`;

    await model.$transaction(async (transaction) => {
      await expect(driver.close()).rejects.toThrow(refusal("transaction"));
      await transaction.accounts
        .update({ balance: 1n })
        .where((accounts) => accounts.id.is(1))
        .execute();
    });
    await driver.session(async (session) => {
      for (const close of [() => driver.close(), () => model.$close()]) {
        await expect(close()).rejects.toThrow(refusal("session"));
      }

      await session.execute({
        sql: "UPDATE accounts SET balance = 2 WHERE id = 2",
        parameters: [],
      });
    });

    expect(await balances()).toEqual([{ balance: 1n }, { balance: 2n }]);
  });
});
