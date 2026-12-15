import { expect } from "bun:test";
import { test, isolatedDriver } from "../../support/isolated-driver";
import {
  schema,
  bool,
  int,
  text,
  type QueryColumn,
  createProfiler,
  createDatabase,
  self,
  sql,
  bigint,
  numeric,
} from "../../../packages/runtime/src";

test("filtering a related field keeps parent rows and isolates editor, author and scope filters", async () => {
  const driver = isolatedDriver();
  const db = createDatabase({
    schema: schema({
      users: {
        id: int,
        name: text,
        active: bool,
        manager: self.nullable,
      },
      posts: ({ users }) => ({
        id: int,
        author: users,
        editor: users.nullable.inverse("edited"),
      }),
    }),
    driver,
  });
  driver.createTables(db);
  try {
    await db.users.insert([
      { id: 1, name: "Ada", active: true, managerId: null },
      { id: 2, name: "Lin", active: false, managerId: 1 },
    ]);
    await db.posts.insert([
      { id: 1, authorId: 2, editorId: 1 },
      { id: 2, authorId: 1, editorId: 2 },
      { id: 3, authorId: 1, editorId: null },
    ]);
    const cards = db.posts.shape(({ author, editor }) => {
      const active = editor({ where: { active: true } });
      return {
        active: active.name,
        assigned: editor.name,
        inactive: editor({ where: { active: false } }).name,
        author: author({ where: { active: true } }).name,
      };
    });
    const options = { orderBy: { id: "asc" } } as const;
    expect(await db.posts(cards, options)).toEqual([
      { active: "Ada", assigned: "Ada", inactive: null, author: null },
      { active: null, assigned: "Lin", inactive: "Lin", author: "Ada" },
      { active: null, assigned: null, inactive: null, author: "Ada" },
    ]);
    const scoped = db.$scope({ users: (user) => user.id.isNot(1) });
    expect((await scoped.posts(cards, options))[0]).toEqual({
      active: null,
      assigned: null,
      inactive: null,
      author: null,
    });
    const byManager = db.posts(
      ({ editor, authorId }) => ({
        editor: editor({ where: (user) => user.manager.id.is(authorId) }).name,
        manager: editor({ where: { active: false } }).manager.name,
      }),
      options,
    );
    expect(await byManager).toEqual([
      { editor: null, manager: null },
      { editor: "Lin", manager: "Ada" },
      { editor: null, manager: null },
    ]);
    const writers = db.users(({ id }) => ({ id })).as("writers");
    const firstEdit = db.posts((post, { innerJoin }) => {
      const writer = innerJoin(writers, (user) => user.id.is(post.authorId));
      return {
        editor: post.editor({
          where: (user) => [
            user.id.isNot(writer.id),
            user
              .edited({ orderBy: { id: "asc" }, limit: 1 })
              .maximum.id.above(1),
          ],
        }).name,
      };
    }, options);
    expect(await firstEdit).toEqual([
      { editor: null },
      { editor: "Lin" },
      { editor: null },
    ]);
    expect(
      await db.posts(({ editor }) => ({ name: editor.name }), {
        where: ({ editor }) => editor.active.is(true),
      }),
    ).toEqual([{ name: "Ada" }]);
  } finally {
    await db.$close();
  }
});

test("nested scopes see an outer JOIN added after an earlier relation resolved bindings", async () => {
  const driver = isolatedDriver();
  const database = createDatabase({
    schema: schema({
      users: { id: int, name: text },
      posts: ({ users }) => ({ id: int, title: text, author: users }),
    }),
    driver,
  });
  driver.createTables(database);

  try {
    await database.users.insert([
      { id: 1, name: "Ada" },
      { id: 2, name: "Lin" },
    ]);
    await database.posts.insert([
      { id: 1, title: "First", authorId: 1 },
      { id: 2, title: "Second", authorId: 2 },
    ]);
    const query = database.users(
      (user, { leftJoin }) => {
        const early = user.posts((post) => ({ title: post.title }));
        const peer = leftJoin(database.users.as("peer"), (peer) =>
          peer.id.is(user.id),
        );
        const late = user.posts(
          (post) => ({
            title: post.title,
            peer: peer.name,
          }),
          { where: (post) => post.authorId.is(peer.id) },
        );

        return { id: user.id, early, late };
      },
      { orderBy: (user, { leftJoin }) => user.id.ascending },
    );
    expect(await query).toEqual([
      {
        id: 1,
        early: [{ title: "First" }],
        late: [{ title: "First", peer: "Ada" }],
      },
      {
        id: 2,
        early: [{ title: "Second" }],
        late: [{ title: "Second", peer: "Lin" }],
      },
    ]);
  } finally {
    await database.$close();
  }
});

test("query options preserve cached branches when locking comes first or later validation fails", () => {
  const database = schema({ users: { id: int, name: text } });
  const base = database.users((user) => ({ id: user.id, name: user.name }));
  const original = base.toSQL();
  const branch = base({
    forUpdate: true,
    where: (user) => user.id.above(3),
    orderBy: (user) => user.id.descending,
    offset: 2,
    limit: 4,
  });
  const compiled = branch.toSQL();
  expect(compiled.sql).toContain('ORDER BY "users"."id" DESC');
  expect(compiled.sql).toContain("LIMIT 4\nOFFSET 2\nFOR UPDATE");
  expect(compiled.parameters).toEqual([3]);
  expect(() =>
    branch({
      where: (user) => user.id.below(10),
      orderBy: (user) => user.id.ascending,
      limit: -1,
    }),
  ).toThrow(/nonnegative/);
  expect(base.toSQL()).toEqual(original);
  expect(branch.toSQL()).toEqual(compiled);
  expect(base((user) => ({ renamed: user.name })).toSQL().sql).toContain(
    '"users"."name" AS "renamed"',
  );
  expect(base.toSQL()).toEqual(original);
});

test("shapes reject malformed clauses, asynchronous callbacks and escaped JOIN helpers", () => {
  const database = schema({
    users: { id: int, name: text },
    posts: ({ users }) => ({ id: int, author: users }),
  });
  const invoke = database.users as (
    callback: (user: { name: QueryColumn<string, "name"> }) => unknown,
    options?: object,
  ) => unknown;

  expect(() => invoke((user) => ({ name: user.name, $where: true }))).toThrow(
    /not a field/,
  );

  for (const options of [
    { typo: 1 },
    { where: true },
    { having: 5 },
    { orderBy: [] },
    { groupBy: [] },
    { limit: -1 },
    { offset: 1.5 },
  ]) {
    expect(() => invoke((user) => ({ name: user.name }), options)).toThrow();
  }

  expect(() => invoke(async (user) => ({ name: user.name }))).toThrow(
    /synchronously/,
  );
  expect(() => invoke(() => ({}))).toThrow(/at least one/);
  expect(() =>
    invoke((user) => ({ name: user.name, posts: database.posts })),
  ).toThrow(/selected fields/);

  let escaped = () => {};

  database.posts((post, { innerJoin }) => {
    escaped = () => {
      innerJoin(post.author);
    };

    return { id: post.id };
  });
  expect(escaped).toThrow(/inside their shape callback/);
  expect(() =>
    database.posts((post, { innerJoin }) => {
      innerJoin(post.author.as("author"));
      innerJoin(database.users.as("author"), (author) =>
        author.id.is(post.authorId),
      );

      return { id: post.id };
    }),
  ).toThrow(/duplicate query alias/);
  expect(database.users((user) => ({ name: user.name })).toSQL().sql).toContain(
    'FROM "users"',
  );
});

test("shape handles retain binding ownership and failed construction restores the parent scope", () => {
  const database = schema({ users: { id: int, name: text } });
  let escaped: QueryColumn<string, "name">;
  database.users.as("other")((user) => {
    escaped = user.name;

    return { name: user.name };
  });
  expect(() => database.users(() => ({ name: escaped }))).toThrow(
    /another query scope/,
  );
  expect(
    database
      .users((user) => ({
        peers: database.users(
          (peer) => ({
            name: peer.name,
          }),
          { where: (peer) => peer.id.isNot(user.id) },
        ),
      }))
      .toSQL().sql,
  ).toContain('"users_2"."id" <> "users"."id"');
  expect(
    database
      .users((user) => ({
        peers: database.users(
          (users) => ({
            name: users.name,
          }),
          { where: (users) => users.id.isNot(user.id) },
        ),
      }))
      .toSQL().sql,
  ).toContain('"users_2"."id" <> "users"."id"');
  expect(
    database
      .users((user, { leftJoin }) => {
        const peer = leftJoin(database.users.as("peer"), (peer) =>
          peer.id.is(user.id),
        );

        return {
          peers: database.users.as("peer")(() => ({ name: peer.name })),
        };
      })
      .toSQL().sql,
  ).toContain('FROM "users" AS "peer_2"');
  const query = database.users((user) => {
    expect(() =>
      database.users.as("broken")(() => {
        throw new Error("broken shape");
      }),
    ).toThrow("broken shape");

    return {
      name: user.name,
      peers: database.users.as("peer")((peer) => ({
        name: peer.name,
        owner: user.name,
      })),
    };
  });
  expect(query.toSQL().sql).toContain('"users"."name"');
});

test("profiling preserves callable sources and measures shape construction without executing it", async () => {
  const profiler = createProfiler();
  let executions = 0;
  const database = schema(
    { users: { id: int, name: text } },
    {
      driver: profiler.driver({
        execute: async () => {
          executions += 1;

          return [{ name: "Ada" }];
        },
        close: async () => {},
      }),
    },
  );
  await profiler.trace("shape", async () => {
    const query = database.users((user, { leftJoin }) => {
      leftJoin(database.users.as("peer"), (peer) => peer.id.is(user.id));

      return { name: user.name };
    });
    expect(executions).toBe(0);
    expect(await query).toEqual([{ name: "Ada" }]);
  });
  expect(executions).toBe(1);
  expect(profiler.snapshot()[0]!.buildMs).toBeGreaterThan(0);
  expect(profiler.snapshot()[0]!.queries).toHaveLength(1);
});

test("inferred JOINs reject foreign scopes, non-FK expressions and filtered relations", () => {
  const database = schema({
    users: { id: int, name: text, manager: self.nullable },
  });
  let escaped: QueryColumn<number | null, "managerId">;
  // Plain queries of one table share its root binding; a differently aliased
  // source is a foreign scope.
  database.users.as("people")((user) => {
    escaped = user.managerId;

    return { id: user.id };
  });
  expect(() =>
    database.users((user, { join }) => ({
      id: join(escaped as never).id,
      name: user.name,
    })),
  ).toThrow(/another query scope/);
  expect(() => database.users(() => ({ id: escaped }))).toThrow(
    /another query scope/,
  );

  for (const kind of ["join", "innerJoin", "leftJoin", "crossJoin"] as const) {
    for (const invalid of [
      "scalar",
      "arithmetic",
      "raw",
      "filtered",
      "outer",
    ] as const) {
      expect(() =>
        database.users((user, tools) => {
          const input =
            invalid === "scalar"
              ? user.id
              : invalid === "arithmetic"
                ? user.managerId.plus(1)
                : invalid === "raw"
                  ? sql<number>`1`
                  : invalid === "filtered"
                    ? user.manager({ where: (manager) => manager.id.is(1) })
                    : escaped;
          (tools[kind] as (input: unknown) => unknown)(input);

          return { id: user.id };
        }),
      ).toThrow(/foreign-key|unfiltered relation|query scope/);
    }
  }

  expect(() =>
    database.users((user) => ({
      nested: database.users((peer, { join }) => ({
        id: join(user.managerId).id,
        peer: peer.id,
      })),
    })),
  ).toThrow(/another query scope/);
  expect(() =>
    database.users((user, { leftJoin }) => {
      leftJoin(database.users.as("person"), (peer) => peer.id.is(user.id));
      leftJoin(database.users.as("person"), (peer) => peer.id.is(user.id));

      return { id: user.id };
    }),
  ).toThrow(/duplicate query alias/);
});

test("automatic aliases are deterministic, UTF-8 bounded and preserve explicit names", () => {
  const name = "界".repeat(21);
  const database = schema({ users: { id: int, manager: self.nullable } });
  const people = database.users((user) => ({ id: user.id })).cte(name);

  const build = () =>
    people((person, { leftJoin }) => {
      const other = leftJoin(people, (other) => other.id.is(person.id));

      return {
        id: person.id,
        other: other.id,
        nested: people(
          (nested) => ({
            id: nested.id,
          }),
          { where: (nested) => nested.id.is(person.id) },
        ),
      };
    });

  expect(build().toSQL()).toEqual(build().toSQL());
  expect(build().toSQL().sql).toContain(`AS "${"界".repeat(20)}_2"`);
  const query = database.users((user, { leftJoin }) => {
    const reserved = leftJoin(database.users.as("users_2"), (other) =>
      other.id.is(user.id),
    );
    const generated = leftJoin(database.users, (other) => other.id.is(user.id));

    return { id: user.id, first: reserved.id, second: generated.id };
  });
  expect(query.toSQL().sql).toContain('AS "users_3"');
});

test("callable relations preserve function-metadata column names and nested output named then", async () => {
  const driver = isolatedDriver();
  const database = createDatabase({
    schema: schema({
      users: { id: int, name: text, length: int },
      posts: ({ users }) => ({ id: int, author: users }),
    }),
    driver,
  });
  driver.createTables(database);

  try {
    await database.users.insert({ id: 1, name: "Ada", length: 3 });
    await database.posts.insert({ id: 1, authorId: 1 });
    expect(
      await database.posts((post) => ({
        name: post.author.name,
        length: post.author.length,
        then: database.users(
          (user) => ({
            name: user.name,
          }),
          { where: (user) => user.id.is(post.authorId) },
        ),
      })),
    ).toEqual([{ name: "Ada", length: 3, then: [{ name: "Ada" }] }]);
  } finally {
    await database.$close();
  }
});

test("unordered DISTINCT compares numeric values before encoding nested and batched rows", async () => {
  const driver = isolatedDriver();
  const database = createDatabase({
    schema: schema({
      shops: { id: int },
      prices: ({ shops }) => ({ id: int, shop: shops, amount: numeric }),
    }),
    driver,
  });
  driver.createTables(database);

  try {
    await database.shops.insert({ id: 1 });
    await database.prices.insert(
      ["1", "1.0", "1.00", "2"].map((amount, i) => ({
        id: i + 1,
        shopId: 1,
        amount,
      })),
    );
    const distinct = (db: typeof database) =>
      db.prices(({ amount }) => ({ amount }), { distinct: true });
    const shop = await database
      .shops(({ prices }) => ({
        amounts: prices(({ amount }) => ({ amount }), { distinct: true }),
      }))
      .one();
    const { rows, count } = await database.$batch((db) => ({
      rows: distinct(db),
      count: distinct(db).count(),
    }));

    expect(count).toBe(2);
    for (const results of [await distinct(database), shop.amounts, rows]) {
      // PostgreSQL may keep any of the three spellings of 1.
      expect(results.map(({ amount }) => Number(amount)).sort()).toEqual([
        1, 2,
      ]);
    }
  } finally {
    await database.$close();
  }
});

test("a relation's aggregate inside its own shape, and DISTINCT bigints in a nested collection", async () => {
  const driver = isolatedDriver();
  const database = createDatabase({
    schema: schema({
      users: { id: int, name: text },
      posts: ({ users }) => ({
        id: int,
        title: text,
        views: bigint,
        author: users,
      }),
    }),
    driver,
  });
  driver.createTables(database);

  try {
    await database.users.insert([
      { id: 1, name: "Ada" },
      { id: 2, name: "Bob" },
    ]);
    await database.posts.insert([
      { id: 1, title: "a1", views: 9007199254740993n, authorId: 1 },
      { id: 2, title: "a2", views: 5n, authorId: 1 },
      { id: 3, title: "a3", views: 5n, authorId: 1 },
      { id: 4, title: "b1", views: 7n, authorId: 2 },
    ]);

    expect(
      await database.users(
        (user) => ({
          name: user.name,
          posts: user.posts(
            (post) => ({ title: post.title, ofTotal: user.posts.count() }),
            { orderBy: (post) => post.id.asc, limit: 1 },
          ),
          views: user.posts((post) => ({ views: post.views }), {
            distinct: true,
            orderBy: (post) => post.views.asc,
          }),
          selected: database.posts((post) => ({ views: post.views }), {
            where: (post) => post.authorId.is(user.id),
            distinct: true,
            orderBy: (post) => post.views.desc,
          }),
        }),
        { orderBy: (user) => user.id.asc },
      ),
    ).toEqual([
      {
        name: "Ada",
        posts: [{ title: "a1", ofTotal: 3 }],
        views: [{ views: 5n }, { views: 9007199254740993n }],
        selected: [{ views: 9007199254740993n }, { views: 5n }],
      },
      {
        name: "Bob",
        posts: [{ title: "b1", ofTotal: 1 }],
        views: [{ views: 7n }],
        selected: [{ views: 7n }],
      },
    ]);
  } finally {
    await database.$close();
  }
});
