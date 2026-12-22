import { expect, test } from "bun:test";
import {
  schema,
  table,
  junction,
  self,
  one,
  maybe,
  many,
  int,
  text,
  bool,
  bigint,
  jsonb,
  doublePrecision,
  customType,
  index,
  sum,
  count,
  maximum,
  over,
  sql,
  and,
  type CompiledQuery,
  type InferSource,
} from "../../../packages/runtime/src";
import type {
  Driver,
  TransactionDriver,
} from "../../../packages/runtime/src/entries/driver";
import { visibleTables } from "../../../packages/runtime/src/entries/internal";
import { ValueError } from "../../../packages/runtime/src/errors";

const users = table({ id: int.auto, name: text, active: bool.default(true) });
const posts = table({ id: int.auto, title: text, author: users, version: int });
const memberships = table({ org: text, member: int }).primaryKey((row) => [
  row.org,
  row.member,
]);

/** A database whose executor records every statement and answers with canned rows. */
const recording = (rows: Record<string, unknown>[] = []) => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    { users, posts, memberships },
    {
      executor: async (query) => {
        calls.push(query);

        return rows;
      },
    },
  );

  return { database, calls, last: () => calls.at(-1)! };
};

const accounts = table({
  id: int.auto,
  email: text.unique,
  tenant: text,
  handle: text,
}).indexes((account) => ({
  identity: index(account.tenant, account.handle).unique,
}));
const logs = table({ line: text.unique });

const failing = () =>
  schema(
    { users, posts, memberships },
    {
      executor: async () => {
        throw new Error("boom");
      },
    },
  );

test("queries and writes have catch() and finally() like promises", async () => {
  const database = failing();
  const settled: string[] = [];

  expect(
    await database
      .users((user) => ({ id: user.id }))
      .catch((error: Error) => error.message),
  ).toBe("boom");
  expect(
    await database.users
      .insert({ name: "Ada" })
      .catch((error: Error) => error.message),
  ).toBe("boom");
  expect(
    await database.users
      .byId(1)
      .update({ name: "Ada" })
      .returning((user) => [user.id])
      .catch((error: Error) => error.message),
  ).toBe("boom");
  expect(
    await database.posts
      .insert({ title: "x", version: 1, author: { create: { name: "Ada" } } })
      .catch((error: Error) => error.message),
  ).toBe("symmetria: the configured driver does not support transactions");
  await database
    .users((user) => ({ id: user.id }))
    .finally(() => settled.push("select"))
    .catch(() => {});
  await database.users
    .delete()
    .all()
    .finally(() => settled.push("delete"))
    .catch(() => {});
  expect(settled).toEqual(["select", "delete"]);

  // Detached, like then().
  const { catch: caught } = database.users((user) => ({ id: user.id }));
  expect(await caught(() => "handled")).toBe("handled");

  const { database: working } = recording([{ id: 1 }]);
  expect(
    await working.users((user) => ({ id: user.id })).catch(() => []),
  ).toEqual([{ id: 1 }]);
});

test("get() and find() read one row by primary key", async () => {
  const { database, last } = recording([{ id: 7, name: "Ada", active: true }]);

  expect(await database.users.get(7)).toEqual({
    id: 7,
    name: "Ada",
    active: true,
  });
  expect(last()).toMatchObject({
    sql: 'SELECT "users"."id" AS "id", "users"."name" AS "name", "users"."active" AS "active"\nFROM "users"\nWHERE "users"."id" = $1\nLIMIT 2',
    parameters: [7],
  });
  expect(await database.users.find(7)).toMatchObject({ id: 7 });

  await database.users.get(7, (user) => ({ name: user.name }));
  expect(last().sql).toBe(
    'SELECT "users"."name" AS "name"\nFROM "users"\nWHERE "users"."id" = $1\nLIMIT 2',
  );
  await database.memberships.find({ org: "a", member: 2 });
  expect(last().parameters).toEqual(["a", 2]);

  const { database: empty } = recording([]);

  expect(await empty.users.find(7)).toBeNull();
  await expect(empty.users.get(7)).rejects.toMatchObject({
    code: "SYMMETRIA_RECORD_NOT_FOUND",
    table: "users",
  });
  // A malformed key rejects instead of throwing from the call.
  await expect(empty.memberships.get({ org: "a" } as never)).rejects.toThrow(
    '"org" is not the primary key or a unique key of "memberships"; its keys: [org, member]',
  );
  await expect(empty.users.find(null as never)).rejects.toThrow(
    'primary key "id" cannot be null or undefined',
  );
});

test("aggregate() resolves to one object", async () => {
  const { database, last } = recording([{ total: "3", latest: 9 }]);

  expect(
    await database.posts.aggregate((post, { count, maximum }) => ({
      total: count(),
      latest: maximum(post.version),
    })),
  ).toEqual({ total: 3, latest: 9 });
  expect(last().sql).toBe(
    'SELECT COUNT(*) AS "total", MAX("posts"."version") AS "latest"\nFROM "posts"\nLIMIT 2',
  );

  await database
    .posts({ where: (post) => post.version.above(1) })
    .aggregate((_post, { count }) => ({ total: count() }));
  expect(last().sql).toBe(
    'SELECT COUNT(*) AS "total"\nFROM "posts"\nWHERE "posts"."version" > $1\nLIMIT 2',
  );

  // Grouping can return several rows; that is not one aggregate.
  const { database: grouped } = recording([{ total: "1" }, { total: "2" }]);

  await expect(
    grouped.posts.aggregate((_post, { count }) => ({ total: count() })),
  ).rejects.toMatchObject({ code: "SYMMETRIA_TOO_MANY_ROWS" });
});

test("where takes an object of equalities", () => {
  const { database } = recording();
  const sql = (query: { toSQL: () => CompiledQuery }) => query.toSQL();
  const ids = (where: Parameters<typeof database.posts>[1]) =>
    sql(database.posts((post) => ({ id: post.id }), where));

  expect(ids({ where: { title: "Hello", version: 2 } })).toMatchObject({
    sql: 'SELECT "posts"."id" AS "id"\nFROM "posts"\nWHERE "posts"."title" = $1 AND "posts"."version" = $2',
    parameters: ["Hello", 2],
  });
  // The same SQL as the callback form.
  expect(ids({ where: { title: "Hello", version: 2 } })).toEqual(
    ids({
      where: (post) => [post.title.is("Hello"), post.version.is(2)],
    }),
  );
  // undefined leaves a key out; an empty object adds no filter.
  expect(ids({ where: { title: undefined, version: 2 } }).parameters).toEqual([
    2,
  ]);
  expect(ids({ where: {} }).sql).not.toContain("WHERE");
  // A callback may return the object too.
  expect(ids({ where: () => ({ version: 3 }) }).parameters).toEqual([3]);
  // Relations filter the same way.
  expect(
    sql(
      database.users((user) => ({
        posts: user.posts((post) => ({ id: post.id }), {
          where: { version: 1 },
        }),
      })),
    ).sql,
  ).toContain('"version" = $1');

  expect(() => ids({ where: { titel: "x" } as never })).toThrow(
    '"posts.titel" is not a column or relation of "posts" (did you mean "title"?)',
  );
  expect(() => ids({ where: { author: 1 } as never })).toThrow(
    'symmetria: where: "author" is a relation; the object form takes columns, use a callback for relation paths',
  );
  // A list for a column whose value is no list: the object form compares
  // for equality, and the error is a ValueError that names the column.
  const listed = (() => {
    try {
      ids({ where: { version: [1, 2] } as never });
    } catch (error) {
      return error;
    }
  })();

  expect(listed).toBeInstanceOf(ValueError);
  expect(listed).toMatchObject({
    code: "SYMMETRIA_INVALID_VALUE",
    problem: "invalid",
    table: "posts",
    column: "version",
    message:
      'symmetria: where: "version" takes one value, received an array: the object form of where compares for equality. For any of several values write a callback: where: ({ version }) => version.in([1, 2])',
  });
  expect(() =>
    ids({ where: { version: [1, 2, 3, 4, 5, 6] } as never }),
  ).toThrow("({ version }) => version.in([1, 2, 3, 4, …])");
});

test("a value a column refuses in a filter, a key or an assignment names the column", async () => {
  const { database, calls } = recording();
  const refusal = (count: string) =>
    `symmetria: integer values are integers from -2147483648 to 2147483647, received ${count}`;
  const refused = async (
    run: () => unknown,
    column: "version" | "id" | undefined,
    received = "1.5",
  ) => {
    let error: unknown;

    try {
      await run();
    } catch (thrown) {
      error = thrown;
    }

    // The text a codec has always given, then the column.
    expect(error).toBeInstanceOf(ValueError);
    expect(error).toMatchObject({
      code: "SYMMETRIA_INVALID_VALUE",
      problem: "invalid",
      table: column ? (column === "version" ? "posts" : "users") : undefined,
      column,
      message: column
        ? `${refusal(received)} (column "${column === "version" ? "posts" : "users"}.${column}")`
        : refusal(received),
    });
  };
  const ids = (where: unknown) =>
    database.posts((post) => ({ id: post.id }), { where } as never);
  // The values are of the wrong type on purpose.
  type Compared = (...values: unknown[]) => never;
  type Version = {
    version: {
      is: Compared;
      above: Compared;
      in: Compared;
      notIn: Compared;
      between: Compared;
      plus: (value: number) => { is: Compared };
    };
  };
  const by = (filter: (post: Version) => unknown) =>
    ids((post: unknown) => filter(post as Version));

  // Comparisons, lists, ranges and the object form of where.
  await refused(() => ids({ version: 1.5 }), "version");
  await refused(() => ids({ version: 1.5 }).toSQL(), "version");
  await refused(() => by((post) => post.version.is(1.5)), "version");
  await refused(() => by((post) => post.version.above(1.5)), "version");
  await refused(() => by((post) => post.version.in([1, 1.5])), "version");
  await refused(() => by((post) => post.version.notIn([1.5])), "version");
  await refused(() => by((post) => post.version.between(1.5, 2)), "version");
  await refused(
    () => by((post) => post.version.between(1, 2.5)),
    "version",
    "2.5",
  );
  // An alias is still the table's column.
  await refused(
    () => database.posts.as("p")({ where: { version: 1.5 } } as never),
    "version",
  );

  // Key lookups, with and without their compiled statement.
  const key = database.users as unknown as {
    get: (key: unknown, shape?: unknown) => Promise<unknown>;
    find: (key: unknown) => Promise<unknown>;
    byId: (key: unknown) => {
      one: () => Promise<unknown>;
      first: () => Promise<unknown>;
    };
  };

  await refused(() => key.get(1.5), "id");
  await refused(() => key.find(1.5), "id");
  await refused(() => key.byId(1.5).one(), "id");
  await refused(() => key.byId(1.5).first(), "id");
  await refused(
    () => key.get(1.5, (user: { id: unknown }) => ({ id: user.id })),
    "id",
  );
  await refused(
    () =>
      (
        database.$scope({ users: (user) => user.active.is(true) })
          .users as unknown as typeof key
      ).get(1.5),
    "id",
  );

  // Assignments and the filters of writes.
  await refused(
    () =>
      database.posts.update({ version: 1.5 } as never, { where: { id: 1 } }),
    "version",
  );
  await refused(
    () => database.users.update({ name: "x" }, { where: { id: 1.5 } }),
    "id",
  );
  await refused(() => database.users.delete({ where: { id: 1.5 } }), "id");

  // No column of the schema: a derived table's column, an expression.
  await refused(
    () =>
      database.posts((post) => ({ version: post.version })).as("recent")({
        where: { version: 1.5 },
      } as never),
    undefined,
  );
  await refused(() => by((post) => post.version.plus(1).is(1.5)), undefined);

  // Nothing was sent, and the next value is read without a column in mind.
  expect(calls).toEqual([]);
  expect(() => database.users({ where: { id: 2 } }).toSQL()).not.toThrow();
  await refused(
    () => by((post) => post.version.plus(1).is(2.5)),
    undefined,
    "2.5",
  );
});

test("where: an array is one value for a column whose values are arrays", () => {
  const spans = schema(
    {
      spans: table({
        id: int.auto,
        // A range read and written as [from, to).
        period: customType<[number, number]>("int4range", {
          encode: ([from, to]) => `[${from},${to})`,
          decode: (value) =>
            String(value).slice(1, -1).split(",").map(Number) as [
              number,
              number,
            ],
        }),
        tags: text.array,
      }),
    },
    { executor: async () => [] },
  ).spans;

  expect(
    spans((span) => ({ id: span.id }), {
      where: { period: [1, 5] },
    }).toSQL(),
  ).toMatchObject({ parameters: ["[1,5)"] });
  expect(
    spans((span) => ({ id: span.id }), {
      where: { tags: ["a", "b"] },
    }).toSQL().sql,
  ).toContain('"tags" = $1');
});

test("where: null in an object is IS NULL", () => {
  const drafts = schema(
    { drafts: table({ id: int.auto, note: text.nullable }) },
    { executor: async () => [] },
  );

  expect(
    drafts
      .drafts((draft) => ({ id: draft.id }), { where: { note: null } })
      .toSQL().sql,
  ).toBe(
    'SELECT "drafts"."id" AS "id"\nFROM "drafts"\nWHERE "drafts"."note" IS NULL',
  );
});

test("orderBy takes field names, and selected is among the tools", () => {
  const { database } = recording();
  const sql = (query: { toSQL: () => CompiledQuery }) => query.toSQL().sql;
  const report = (orderBy: unknown) =>
    sql(
      database.users(
        (user) => ({ name: user.name, written: user.posts.count() }),
        { orderBy } as never,
      ),
    );
  const callback = report(
    (
      user: never,
      _tools: never,
      selected: { written: { descending: unknown } },
    ) => selected.written.descending,
  );

  // A selected field by name is the callback form's SQL.
  expect(report({ written: "desc" })).toBe(callback);
  expect(
    report(
      (
        _user: never,
        tools: { selected: { written: { descending: unknown } } },
      ) => tools.selected.written.descending,
    ),
  ).toBe(callback);
  // Columns that are not selected work too, in key order, mixed with expressions.
  expect(report({ written: "desc", id: "asc" })).toEndWith(
    'DESC, "users"."id" ASC',
  );
  expect(
    sql(
      database.users((user) => ({ name: user.name }), {
        orderBy: (user) => [{ name: "asc" }, user.id.descending],
      }),
    ),
  ).toEndWith('ORDER BY "users"."name" ASC, "users"."id" DESC');
  expect(report({ written: undefined, id: "asc" })).toEndWith(
    'ORDER BY "users"."id" ASC',
  );

  // The words of the column properties, and the short properties, mean the same.
  expect(report({ written: "descending", id: "ascending" })).toBe(
    report({ written: "desc", id: "asc" }),
  );
  expect(
    sql(
      database.users((user) => ({ name: user.name }), {
        orderBy: (user) => [user.name.asc, user.id.desc.nullsLast],
      }),
    ),
  ).toEndWith('ORDER BY "users"."name" ASC, "users"."id" DESC NULLS LAST');

  expect(() => report({ id: "up" })).toThrow(
    'symmetria: orderBy: "id" must be "asc" or "desc" ("ascending" or "descending"), received "up"',
  );
  expect(() => report({ nmae: "asc" })).toThrow('did you mean "name"');
  expect(() => report({ posts: "asc" })).toThrow(
    'symmetria: orderBy: "posts" is a relation',
  );
  expect(() => report({})).toThrow("orderBy() requires expressions");
  expect(() => report([])).toThrow("orderBy() requires expressions");
});

test("a query given options and no fields reads the whole row", async () => {
  const { database, last } = recording([{ id: 1, name: "Ada", active: true }]);

  expect(await database.users({ where: { active: true }, limit: 5 })).toEqual([
    { id: 1, name: "Ada", active: true },
  ]);
  expect(last().sql).toBe(
    'SELECT "users"."id" AS "id", "users"."name" AS "name", "users"."active" AS "active"\nFROM "users"\nWHERE "users"."active" = $1\nLIMIT 5',
  );
  await database
    .users({ limit: 5 })({ where: { id: 1 } })
    .one();
  expect(last().sql).toEndWith('WHERE "users"."id" = $1\nLIMIT 2');
  expect(database.users({ limit: 1 }).toSQL().sql).toStartWith(
    'SELECT "users"."id" AS "id", "users"."name" AS "name"',
  );
  // Fields chosen later replace the whole row.
  expect(
    database
      .users({ limit: 1 })((user) => ({ name: user.name }))
      .toSQL().sql,
  ).toStartWith('SELECT "users"."name" AS "name"\n');

  // A CTE and a derived table read the fields they were built with.
  const ranked = database
    .posts((post) => ({ id: post.id, author: { name: post.author.name } }))
    .cte("ranked");

  await ranked({ where: { id: 1 }, limit: 3 });
  expect(last().sql).toEndWith(
    'SELECT "ranked"."id" AS "id", "ranked"."author" AS "author"\nFROM "ranked"\nWHERE "ranked"."id" = $1\nLIMIT 3',
  );
  await database
    .users((user) => ({ name: user.name }))
    .as("named")({ limit: 1 })
    .first();
  expect(last().sql).toStartWith('SELECT "named"."name" AS "name"\nFROM (');

  // A bare table or alias is not a query: awaiting one by accident reads
  // nothing, and says which reads to write.
  expect(() =>
    (database.users as unknown as { toSQL: () => unknown }).toSQL(),
  ).toThrow("symmetria: db.users is a table, not a query");
  await expect(
    (
      database.users.as("u") as unknown as { execute: () => Promise<unknown> }
    ).execute(),
  ).rejects.toThrow('symmetria: db.users.as("u") is a table, not a query');
  expect(() => (ranked as unknown as { toSQL: () => unknown }).toSQL()).toThrow(
    'symmetria: "ranked" is a source to read from, not a query',
  );
  expect(() =>
    (
      database.users({ groupBy: (user) => [user.active] }) as unknown as {
        toSQL: () => unknown;
      }
    ).toSQL(),
  ).toThrow("select fields in a shape");
});

test("row spreads the source's columns into a shape", () => {
  const { database } = recording();

  expect(
    database
      .posts((post, { row }) => ({ ...row, author: post.author.name }))
      .toSQL().sql,
  ).toBe(
    'SELECT "posts"."id" AS "id", "posts"."title" AS "title", "posts"."author_id" AS "authorId", "posts"."version" AS "version", "author"."name" AS "author"\nFROM "posts"\nINNER JOIN "users" AS "author" ON "posts"."author_id" = "author"."id"',
  );
  expect(
    database
      .users((user) => ({
        posts: user.posts((_post, { row }) => ({ ...row })),
      }))
      .toSQL().sql,
  ).toContain('"title" AS "title"');
});

test("predicates chain with and() and or()", () => {
  const { database } = recording();
  const where = (
    build: (post: InferSource<typeof database.posts>) => unknown,
  ) =>
    database
      .posts((post) => ({ id: post.id }), { where: build as never })
      .toSQL()
      .sql.split("WHERE ")[1];

  expect(where((post) => post.version.above(1).and(post.title.is("a")))).toBe(
    '("posts"."version" > $1 AND "posts"."title" = $2)',
  );
  // A chain is one flat group, like and(a, b, c).
  expect(
    where((post) =>
      post.version.above(1).and(post.title.is("a")).and(post.id.is(3)),
    ),
  ).toBe(
    '("posts"."version" > $1 AND "posts"."title" = $2 AND "posts"."id" = $3)',
  );
  expect(
    where((post) =>
      post.version.above(1).and(post.title.is("a").or(post.id.is(3), false)),
    ),
  ).toBe(
    '("posts"."version" > $1 AND ("posts"."title" = $2 OR "posts"."id" = $3))',
  );
  expect(where((post) => post.version.above(1).and(undefined))).toBe(
    '("posts"."version" > $1)',
  );
});

test("update() and delete() take their filter as an option", async () => {
  const { database } = recording();
  const chained = database.posts
    .update({ title: "x" })
    .where((post) => post.id.is(1))
    .toSQL();

  expect(
    database.posts.update({ title: "x" }, { where: { id: 1 } }).toSQL(),
  ).toEqual(chained);
  expect(
    database.posts
      .update({ title: "x" }, { where: (post) => post.id.is(1) })
      .toSQL(),
  ).toEqual(chained);
  expect(
    database.posts.delete({ where: { version: 2 } }).toSQL(),
  ).toMatchObject({
    sql: 'DELETE FROM "posts"\nWHERE "posts"."version" = $1',
    parameters: [2],
  });
  // Relation paths and further where() calls work as with the chained form.
  expect(
    database.posts
      .delete({ where: (post) => post.author.name.is("Ada") })
      .where((post) => post.version.is(1))
      .toSQL().sql,
  ).toBe(
    'DELETE FROM "posts"\nWHERE EXISTS (SELECT 1 AS "present"\nFROM "users" AS "author"\nWHERE "posts"."author_id" = "author"."id" AND "author"."name" = $1) AND "posts"."version" = $2',
  );
  // Lookups take the option as one more condition.
  expect(
    database.posts
      .byId(3)
      .update({ title: "x" }, { where: { version: 1 } })
      .toSQL().sql,
  ).toEndWith('WHERE "posts"."id" = $2 AND "posts"."version" = $3');

  // An object that names no column must not become "every row". Request
  // values empty it (`{ id: undefined }`), so the write is refused when it
  // runs and its catch() sees it.
  expect(() => database.posts.delete({ where: {} }).toSQL()).toThrow(
    "symmetria: delete() where: {} names no column; call .all() to delete every row",
  );
  expect(() =>
    database.posts.update({ title: "x" }, { where: { id: undefined } }).toSQL(),
  ).toThrow("update() where: {} names no column");
  await expect(
    database.posts
      .update({ title: "x" }, { where: { id: undefined } })
      .execute(),
  ).rejects.toThrow("update() where: {} names no column");
  // A missing option leaves the statement unrestricted, which is refused as before.
  expect(() => database.posts.delete({ where: undefined }).toSQL()).toThrow(
    'delete() on "posts" has no where(); call .all()',
  );
  expect(() => database.posts.delete({ wher: {} } as never)).toThrow(
    'unknown delete() option "wher"',
  );
  // A write's filter callback may ask an object of the application through
  // a method named like a comparison (a role helper's is(), Express's
  // req.is()) and leave a condition out on one branch: the rows are the
  // ones the returned condition names, and nothing is refused. Only the
  // lost condition's own call, by its column's key and its method, is.
  const user = {
    roles: ["editor"],
    is(role: string) {
      return this.roles.includes(role);
    },
  };
  const written = (source: string) =>
    new Function("user", "and", `return (${source});`)(user, and) as never;

  for (const [where, sent] of [
    [
      'p=>{const own=p.authorId.is(7);const fresh=p.version.above(1);if(!user.is("editor"))return and(own,fresh);return fresh}',
      'WHERE "posts"."version" > $1',
    ],
    [
      'p=>{const own=p.authorId.is(7);const fresh=p.version.above(1);if(user.is("admin")&&own)return undefined;return user.is("editor")?fresh:and(own,fresh)}',
      'WHERE "posts"."version" > $1',
    ],
    [
      'p=>{const own=p.authorId.is(7),fresh=p.version.above(1),list=[fresh];return user.is("author")&&list.push(own),list}',
      'WHERE ("posts"."version" > $1)',
    ],
  ] as const) {
    expect([
      where,
      database.posts.delete({ where: written(where) }).toSQL().sql,
    ]).toEqual([where, `DELETE FROM "posts"\n${sent}`]);
    expect(
      database.posts.update({ title: "x" }).where(written(where)).toSQL().sql,
    ).toEndWith(sent.replace("$1", "$2"));
  }

  expect(() =>
    database.posts.delete({
      where: written(
        'p=>user.is("editor")&&p.authorId.is(7)&&p.version.above(1)',
      ),
    }),
  ).toThrow(
    "symmetria: delete() where: the condition authorId.is(…) was built in the callback and is not part of what it returned",
  );
});

test("upsert() inserts or overwrites the row with the same key", () => {
  const { database } = recording();
  const documents = schema(
    {
      documents: table({
        id: int.auto,
        slug: text.unique,
        title: text,
        body: text.default(""),
      }),
    },
    { executor: async () => [] },
  ).documents;

  expect(
    documents
      .upsert({ slug: "a", title: "A", body: "…" }, { by: "slug" })
      .toSQL(),
  ).toEqual(
    documents
      .insert({ slug: "a", title: "A", body: "…" })
      .onConflict("slug")
      .doUpdate("title", "body")
      .toSQL(),
  );
  // The conflict key and inferred assignments must agree with the input
  // even if a getter returns a different value the next time it is read.
  let keys = 0;
  let titles = 0;
  const captured = documents
    .upsert(
      {
        slug: "a",
        get title() {
          return `title ${++titles}`;
        },
      },
      {
        get by(): "slug" | "id" {
          return ++keys === 1 ? "slug" : "id";
        },
      },
    )
    .toSQL();
  expect(captured.sql).toContain('ON CONFLICT ("slug") DO UPDATE SET "title"');
  expect(captured.parameters).toEqual(["a", "title 1"]);
  expect([keys, titles]).toEqual([1, 1]);
  expect(
    documents
      .upsert(
        [
          { slug: "a", title: "A" },
          { slug: "b", title: "B" },
        ],
        { by: "slug", update: ["title"] },
      )
      .returning("id")
      .toSQL().sql,
  ).toBe(
    'INSERT INTO "documents"\n("slug", "title") VALUES ($1, $2), ($3, $4)\nON CONFLICT ("slug") DO UPDATE SET "title" = "excluded"."title"\nRETURNING "documents"."id" AS "id"',
  );
  // Only the key: the row is kept and still returned.
  expect(
    database.memberships
      .upsert({ org: "a", member: 1 }, { by: ["member", "org"] })
      .toSQL().sql,
  ).toContain(
    'ON CONFLICT ("member", "org") DO UPDATE SET "member" = "excluded"."member", "org" = "excluded"."org"',
  );

  expect(() =>
    // @ts-expect-error the types know the keys too
    documents.upsert({ slug: "a", title: "A" }, { by: "title" }),
  ).toThrow(
    'symmetria: upsert() by: "title" is not the primary key or a unique key of "documents"; its keys: id, slug',
  );
  expect(() =>
    documents.upsert(
      [
        { slug: "a", title: "A", body: "x" },
        { slug: "b", title: "B" },
      ],
      { by: "slug" },
    ),
  ).toThrow(
    'symmetria: upsert() rows carry different columns ("body" is not in every row); list the columns to overwrite',
  );
  expect(() =>
    documents.upsert({ slug: "a", title: "A" }, {} as never),
  ).toThrow('upsert() on "documents" needs the conflict key');
});

test("returning() takes column names, or nothing for the whole row", async () => {
  const { database, last } = recording([{ id: 1, name: "Ada", active: true }]);

  expect(
    await database.users.insert({ name: "Ada" }).returning("id", "name"),
  ).toEqual({ id: 1, name: "Ada" });
  expect(last().sql).toEndWith(
    'RETURNING "users"."id" AS "id", "users"."name" AS "name"',
  );
  await database.users.byId(1).update({ name: "B" }).returning();
  expect(last().sql).toEndWith(
    'RETURNING "users"."id" AS "id", "users"."name" AS "name", "users"."active" AS "active"',
  );
  expect(() =>
    database.users
      .delete()
      .all()
      .returning("nmae" as never),
  ).toThrow('did you mean "name"');
});

test("$batch sends its reads as one statement and settles each read", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    { users, posts, memberships },
    {
      executor: async (query) => {
        calls.push(query);

        // One row, one JSON array per read, in the order the reads joined:
        // get() and count() join the batch when they are made, a query when
        // the batch awaits it.
        return [
          {
            q0: [{ id: 1, name: "Ada", active: true }],
            q1: [{ count: "2" }],
            q2: [{ title: "Notes" }, { title: "Engine" }],
          },
        ];
      },
    },
  );

  const [user, titles, total] = await database.$batch((db) => [
    db.users.get(1),
    db.posts((post) => ({ title: post.title }), { where: { version: 1 } }),
    db.posts.count(),
  ]);

  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    sql: `SELECT (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "users"."id" AS "id", "users"."name" AS "name", "users"."active" AS "active"
FROM "users"
WHERE "users"."id" = $1
LIMIT 2) AS "row") AS "q0", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT (COUNT(*))::text AS "count"
FROM "posts") AS "row") AS "q1", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "posts"."title" AS "title"
FROM "posts"
WHERE "posts"."version" = $2) AS "row") AS "q2"`,
    parameters: [1, 1],
  });
  expect(user).toEqual({ id: 1, name: "Ada", active: true });
  expect(titles).toEqual([{ title: "Notes" }, { title: "Engine" }]);
  expect(total).toBe(2);

  // Nothing to read: nothing is sent.
  calls.length = 0;
  expect(await database.$batch(() => ({ note: "none" }))).toEqual({
    note: "none",
  });
  expect(calls).toHaveLength(0);
  // A table cannot be named like the method.
  expect(() =>
    schema({ $batch: table({ id: int.auto }) } as never, {
      executor: async () => [],
    }),
  ).toThrow('reserved table name "$batch"');
});

test("$batch keeps reads its callback wraps, and CTEs of one name apart by their exact values and from table names", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    {
      readings: table({ id: int, value: doublePrecision }),
      ranked_2: table({ id: int }),
    },
    {
      executor: async (query) => {
        calls.push(query);

        return [
          Object.fromEntries(
            Array.from({ length: 8 }, (_, position) => [
              `q${position}`,
              [{ count: String(position) }],
            ]),
          ),
        ];
      },
    },
  );

  // Reads made inside the callback join the batch wherever they are awaited.
  const helper = async (db: typeof database) => db.readings.count();

  expect(
    await database.$batch((db) => ({
      total: db.readings.count(),
      each: Promise.all([db.readings.count(), db.ranked_2.count()]),
      resolved: Promise.resolve(db.readings.exists()),
      helper: helper(db),
    })),
  ).toEqual({ total: 0, each: [1, 2], resolved: true, helper: 4 });
  expect(calls).toHaveLength(1);

  // NaN, Infinity and -Infinity are different values: three CTEs, and the
  // second name avoids the table ranked_2 that the same batch reads.
  const matching = (db: typeof database, value: number) =>
    db
      .readings((reading) => ({ id: reading.id }), {
        where: (reading) => reading.value.is(value),
      })
      .cte("ranked")((row) => ({ id: row.id }))
      .count();

  calls.length = 0;
  await database.$batch((db) => [
    matching(db, Number.NaN),
    matching(db, Number.POSITIVE_INFINITY),
    matching(db, Number.NEGATIVE_INFINITY),
    matching(db, Number.NaN),
    db.ranked_2.count(),
  ]);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.sql.match(/"ranked(_\d)?" AS \(/g)).toEqual([
    '"ranked" AS (',
    '"ranked_3" AS (',
    '"ranked_4" AS (',
  ]);

  // A new name skips every table of the schema, read or not, and any name
  // the reads' raw SQL contains, such as a table outside the schema.
  const named = (db: typeof database, name: string, value: number) =>
    db
      .readings((reading) => ({ id: reading.id }), {
        where: (reading) => reading.value.is(value),
      })
      .cte(name)((row) => ({ id: row.id }))
      .count();

  calls.length = 0;
  await database.$batch((db) => [
    named(db, "ranked", 1),
    named(db, "ranked", 2),
    named(db, "legacy", 1),
    named(db, "legacy", 2),
    db
      .readings({ where: () => sql<boolean>`EXISTS (SELECT 1 FROM Legacy_2)` })
      .count(),
  ]);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.sql.match(/"(ranked|legacy)(_\d)?" AS \(/g)).toEqual([
    '"ranked" AS (',
    '"ranked_3" AS (',
    '"legacy" AS (',
    '"legacy_3" AS (',
  ]);

  // A long name is shortened so that the new one fits in 63 bytes.
  const long = "é".repeat(31) + "x";

  calls.length = 0;
  await database.$batch((db) => [named(db, long, 1), named(db, long, 2)]);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.sql).toContain(`"${"é".repeat(30)}_2" AS (`);
});

test("a $batch() that fails leaves no read rejected with nobody holding it", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => {
    unhandled.push(reason);
  };
  // Rejections nobody handles are reported once the pending work has run.
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
  const { database, calls } = recording();

  process.on("unhandledRejection", listener);

  try {
    // The callback throws after it made reads: the caller gets its error,
    // nothing is sent, and the reads nobody holds are not reported.
    await expect(
      database.$batch((db) => ({
        total: db.posts.count(),
        user: db.users.get(1),
        rows: db.posts((post) => ({ id: post.id })).execute(),
        items: db.posts((post) => ({ id: post.id }), {
          limit: Number("abc"),
        }),
      })),
    ).rejects.toThrow("symmetria: limit must be a nonnegative safe integer");

    // An async callback that returns its reads without awaiting them.
    await expect(
      database.$batch((async (db: typeof database) => [
        db.posts.count(),
        db.users.find(1),
      ]) as never),
    ).rejects.toThrow("a $batch() callback returns its reads at once");

    // A read the caller kept fails with the batch when it is awaited.
    let kept: Promise<number> | undefined;
    let rows: Promise<unknown> | undefined;

    await expect(
      database.$batch((db) => {
        kept = db.posts.count();
        rows = db.posts((post) => ({ id: post.id })).execute();

        throw new Error("thrown by the callback");
      }),
    ).rejects.toThrow("thrown by the callback");
    await settled();
    await expect(kept).rejects.toThrow("thrown by the callback");
    await expect(rows).rejects.toThrow("thrown by the callback");
    expect(calls).toHaveLength(0);

    // A batch whose statement was sent and failed: a read the callback did
    // not return is not reported either.
    await expect(
      failing().$batch((db) => {
        db.posts.count();

        return [db.users.count()];
      }),
    ).rejects.toThrow("boom");
    await settled();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("get() and find() read one row by a unique key given as an object", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    { accounts, logs },
    {
      executor: async (query) => {
        calls.push(query);

        return [];
      },
    },
  );
  const where = () => calls.at(-1)!.sql.split("\n").at(-2);

  expect(await database.accounts.find({ email: "ada@x.test" })).toBeNull();
  expect(where()).toBe('WHERE "accounts"."email" = $1');
  expect(calls.at(-1)!.parameters).toEqual(["ada@x.test"]);
  // The same statement as the lookup it shortens.
  await database.accounts.by.email("ada@x.test").maybeOne();
  expect(calls.at(-1)).toEqual(calls.at(-2)!);

  // A composite unique index is found by its columns, in any order.
  await database.accounts.find({ handle: "ada", tenant: "team" });
  expect(where()).toBe(
    'WHERE "accounts"."tenant" = $1 AND "accounts"."handle" = $2',
  );
  expect(calls.at(-1)!.parameters).toEqual(["team", "ada"]);
  await database.accounts.find({ id: 7 });
  expect(where()).toBe('WHERE "accounts"."id" = $1');
  await database.accounts.find({ email: "ada@x.test" }, (account) => ({
    id: account.id,
  }));
  expect(calls.at(-1)!.sql).toStartWith('SELECT "accounts"."id" AS "id"\n');
  // A table without a primary key is read by its unique column.
  await database.logs.find({ line: "started" });
  expect(where()).toBe('WHERE "logs"."line" = $1');
  const statements = calls.length;
  await expect(database.logs.find({} as never)).rejects.toThrow(
    '{} is not the primary key or a unique key of "logs"',
  );
  await expect(
    database.logs.get({} as never, (row) => ({ line: row.line })),
  ).rejects.toThrow('{} is not the primary key or a unique key of "logs"');
  expect(calls).toHaveLength(statements);

  await expect(
    database.accounts.get({ email: "ada@x.test" }),
  ).rejects.toMatchObject({ code: "SYMMETRIA_RECORD_NOT_FOUND" });
  await expect(
    database.accounts.get({ tenant: "team" } as never),
  ).rejects.toThrow(
    '"tenant" is not the primary key or a unique key of "accounts"; its keys: id, email, [tenant, handle]',
  );
  await expect(
    database.accounts.find({ email: null } as never),
  ).rejects.toThrow('unique key "email" cannot be null or undefined');
  // A ValueError, with the table, the column and what is wrong.
  await expect(
    database.accounts.find({ email: null } as never),
  ).rejects.toMatchObject({
    name: "ValueError",
    code: "SYMMETRIA_INVALID_VALUE",
    problem: "null",
    table: "accounts",
    column: "email",
  });
});

test("whole-row lookups reuse the key written by a custom encoder", async () => {
  let prefix = "first";
  let encodings = 0;
  const key = customType<string>("text", {
    encode: (value) => {
      encodings++;
      return `${prefix}:${value}`;
    },
    decode: String,
  });
  const statements: CompiledQuery[] = [];
  const db = schema(
    { rows: table({ id: key, code: key.unique }) },
    {
      executor: async (query) => {
        statements.push(query);
        return [{ id: "a", code: "b" }];
      },
    },
  );
  const primary = db.rows.byId("a");
  const unique = db.rows.by.code("b");
  const found = db.rows.find({ code: "c" });
  prefix = "next";
  await primary.one();
  await unique.maybeOne();
  await found;
  expect(statements.map((query) => query.parameters)).toEqual([
    ["first:a"],
    ["first:b"],
    ["first:c"],
  ]);
  expect(encodings).toBe(3);
});

test("an aggregate has over() like the ranking functions", () => {
  const { database } = recording();
  const method = database
    .posts((post) => ({
      running: sum(post.version).over({
        partitionBy: [post.authorId],
        orderBy: post.id.ascending,
        rows: ["unbounded preceding", "current row"],
      }),
      seen: count().over({ partitionBy: [post.authorId] }),
      latest: maximum(post.title).over(),
    }))
    .toSQL();
  const helper = database
    .posts((post) => ({
      running: over(sum(post.version), {
        partitionBy: [post.authorId],
        orderBy: post.id.ascending,
        rows: ["unbounded preceding", "current row"],
      }),
      seen: over(count(), { partitionBy: [post.authorId] }),
      latest: over(maximum(post.title)),
    }))
    .toSQL();

  expect(method).toEqual(helper);
  expect(method.sql).toContain(
    'SUM("posts"."version") OVER (PARTITION BY "posts"."author_id" ORDER BY "posts"."id" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)',
  );
  // Without over() it is still the plain aggregate.
  expect(
    database.posts((post) => ({ total: sum(post.version) })).toSQL().sql,
  ).toBe('SELECT SUM("posts"."version")::numeric AS "total"\nFROM "posts"');
});

test("relation quantifiers take a list of predicates like where", () => {
  const { database } = recording();
  const where = (query: { toSQL: () => CompiledQuery }) =>
    query.toSQL().sql.split("WHERE ").slice(1).join("WHERE ");
  const list = database.users((user) => ({ id: user.id }), {
    where: (user) =>
      user.posts.some((post) => [
        post.version.above(1),
        undefined,
        post.title.is("A"),
      ]),
  });

  expect(where(list)).toBe(
    'EXISTS (SELECT 1 AS "present"\nFROM "posts"\nWHERE "users"."id" = "posts"."author_id" AND "posts"."version" > $1 AND "posts"."title" = $2)',
  );
  // every(): no post fails the conjunction.
  expect(
    where(
      database.users((user) => ({ id: user.id }), {
        where: (user) =>
          user.posts.every((post) => [
            post.version.above(1),
            post.title.is("A"),
          ]),
      }),
    ),
  ).toBe(
    where(
      database.users((user) => ({ id: user.id }), {
        where: (user) =>
          user.posts.every((post) =>
            post.version.above(1).and(post.title.is("A")),
          ),
      }),
    ),
  );
});

test("an ordering by a selected field reuses its text and parameters", () => {
  const { database } = recording();
  const { sql, parameters } = database
    .users(
      (user) => ({
        id: user.id,
        drafts: user.posts({ where: { title: "Draft" } }).count(),
      }),
      {
        where: { active: true },
        orderBy: (user, { selected }) => [selected.drafts.desc, user.id.asc],
      },
    )
    .toSQL();

  // One parameter: PostgreSQL sees one expression and computes it once per row.
  expect(parameters).toEqual(["Draft", true]);
  expect(sql.match(/\$1/g)).toHaveLength(2);
  expect(sql).not.toContain("$3");
  // Of every user, the drafts are counted in one grouped pass, and the
  // ordering reads the count where the field does.
  expect(
    database
      .users(
        (user) => ({
          id: user.id,
          drafts: user.posts({ where: { title: "Draft" } }).count(),
        }),
        {
          orderBy: (user, { selected }) => [selected.drafts.desc, user.id.asc],
        },
      )
      .toSQL(),
  ).toEqual({
    sql: 'SELECT "users"."id" AS "id", COALESCE("__symmetria_grouped_0"."count", 0) AS "drafts"\nFROM "users"\nLEFT JOIN (SELECT "posts"."author_id" AS "__symmetria_key", COUNT(*) AS "count"\nFROM "posts"\nWHERE "posts"."title" = $1\nGROUP BY "posts"."author_id") AS "__symmetria_grouped_0" ON "__symmetria_grouped_0"."__symmetria_key" = "users"."id"\nORDER BY COALESCE("__symmetria_grouped_0"."count", 0) DESC, "users"."id" ASC',
    parameters: ["Draft"],
  });
});

test("aggregates over one relation share one subquery", () => {
  const { database } = recording();
  const card = (options: Record<string, unknown>) =>
    database
      .users(
        (user) => ({
          id: user.id,
          posts: user.posts.count(),
          versions: user.posts.sum.version,
          newest: user.posts.maximum.version,
          oldestId: user.posts.minimum.id,
        }),
        options as never,
      )
      .toSQL().sql;
  const shared =
    'LEFT JOIN LATERAL (SELECT COUNT(*) AS "count", SUM("posts"."version")::numeric AS "sum", MAX("posts"."version") AS "maximum", MIN("posts"."id") AS "minimum"\nFROM "posts"\nWHERE "users"."id" = "posts"."author_id") AS "__symmetria_shared_0" ON TRUE';

  // Every row a filter admits is returned: one subquery per user instead of four.
  expect(card({ where: { active: true } })).toBe(
    `SELECT "users"."id" AS "id", "__symmetria_shared_0"."count" AS "posts", "__symmetria_shared_0"."sum" AS "versions", "__symmetria_shared_0"."maximum" AS "newest", "__symmetria_shared_0"."minimum" AS "oldestId"\nFROM "users"\n${shared}\nWHERE "users"."active" = $1`,
  );
  // Every user is returned: the posts are read once and grouped by author,
  // instead of once per user through their index. A user without posts has
  // no group, so the count reads 0 and the other totals NULL, as before.
  expect(card({})).toBe(
    'SELECT "users"."id" AS "id", COALESCE("__symmetria_grouped_0"."count", 0) AS "posts", "__symmetria_grouped_0"."sum" AS "versions", "__symmetria_grouped_0"."maximum" AS "newest", "__symmetria_grouped_0"."minimum" AS "oldestId"\nFROM "users"\nLEFT JOIN (SELECT "posts"."author_id" AS "__symmetria_key", COUNT(*) AS "count", SUM("posts"."version")::numeric AS "sum", MAX("posts"."version") AS "maximum", MIN("posts"."id") AS "minimum"\nFROM "posts"\nGROUP BY "posts"."author_id") AS "__symmetria_grouped_0" ON "__symmetria_grouped_0"."__symmetria_key" = "users"."id"',
  );
  // A page is cut first; only its rows reach the subquery.
  expect(card({ orderBy: { id: "asc" }, limit: 10 })).toEndWith(
    `ORDER BY "users"."id" ASC\nLIMIT 10) AS "users"\n${shared}\nORDER BY "users"."id" ASC`,
  );
  // Sorting by a total needs it for every row, and a join would compute the
  // other totals for every row too: they stay per-row subqueries.
  expect(
    card({
      orderBy: (
        _user: never,
        { selected }: { selected: { posts: { desc: unknown } } },
      ) => selected.posts.desc,
      limit: 10,
    }),
  ).not.toContain("LATERAL");
  // Different filters are different rows: nothing to share per user.
  expect(
    database
      .users(
        (user) => ({
          all: user.posts.count(),
          named: user.posts({ where: { title: "A" } }).count(),
        }),
        { where: { active: true } },
      )
      .toSQL().sql,
  ).not.toContain("LATERAL");
  // Two sums get two column names.
  const sums = (options: Record<string, unknown>) =>
    database
      .users(
        (user) => ({
          versions: user.posts.sum.version,
          ids: user.posts.sum.id,
        }),
        options as never,
      )
      .toSQL().sql;

  expect(sums({ where: { active: true } })).toContain(
    '"__symmetria_shared_0"."sum" AS "versions", "__symmetria_shared_0"."sum_1" AS "ids"',
  );
  expect(sums({})).toContain(
    '"__symmetria_grouped_0"."sum" AS "versions", "__symmetria_grouped_0"."sum_1" AS "ids"',
  );
});

test("relation aggregates of every parent are computed in one grouped pass", () => {
  const leads = table({ id: int.auto, name: text });
  const teams = table({ id: int.auto, name: text, lead: leads.nullable });
  const players = table({
    id: int.auto,
    team: teams,
    score: int,
    retired: bool.default(false),
  }).indexes((player) => ({ ranking: index(player.teamId, player.score) }));
  const games = table({ id: int.auto, home: teams, visitors: int });
  const badges = table({ id: int.auto, label: text });
  const teamBadges = junction({ team: teams, badge: badges });
  const folders = table({
    id: int.auto,
    name: text,
    parent: maybe(self.children),
    children: many,
  });
  const league = schema({
    leads,
    teams,
    players,
    games,
    badges,
    teamBadges,
    folders,
  });
  const grouped = (rows: string, on: string, position = 0) =>
    `LEFT JOIN (${rows}) AS "__symmetria_grouped_${position}" ON "__symmetria_grouped_${position}"."__symmetria_key" = ${on}`;
  const played = (columns: string, filter = "") =>
    grouped(
      `SELECT "games"."home_id" AS "__symmetria_key", ${columns}\nFROM "games"${filter}\nGROUP BY "games"."home_id"`,
      '"teams"."id"',
    );
  const visitors = '"games"."visitors"';

  // The statement returns every team once: the games are read once.
  expect(
    league
      .teams(
        (team) => ({
          id: team.id,
          games: team.games.count(),
          visitors: team.games.sum.visitors,
          busiest: team.games.maximum.visitors,
        }),
        { orderBy: (team, { selected }) => [selected.games.desc, team.id.asc] },
      )
      .toSQL().sql,
  ).toBe(
    `SELECT "teams"."id" AS "id", COALESCE("__symmetria_grouped_0"."count", 0) AS "games", "__symmetria_grouped_0"."sum" AS "visitors", "__symmetria_grouped_0"."maximum" AS "busiest"\nFROM "teams"\n${played(`COUNT(*) AS "count", SUM(${visitors})::numeric AS "sum", MAX(${visitors}) AS "maximum"`)}\nORDER BY COALESCE("__symmetria_grouped_0"."count", 0) DESC, "teams"."id" ASC`,
  );
  // Aggregates with filters of their own are computed in the same pass,
  // each over its rows: a row outside its filter is NULL to it.
  expect(
    league
      .teams((team) => ({
        full: team.games({ where: (game) => game.visitors.above(100) }).count(),
        empty: team.games({ where: { visitors: 0 } }).sum.visitors,
        all: team.games.count(),
      }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT COALESCE("__symmetria_grouped_0"."count", 0) AS "full", "__symmetria_grouped_0"."sum" AS "empty", COALESCE("__symmetria_grouped_0"."count_2", 0) AS "all"\nFROM "teams"\n${played(`COUNT((CASE (${visitors} > $1) WHEN TRUE THEN 1 END)) AS "count", SUM((CASE (${visitors} = $2) WHEN TRUE THEN ${visitors} END))::numeric AS "sum", COUNT(*) AS "count_2"`)}`,
    parameters: [100, 0],
  });
  // A filter all of them share stays in WHERE.
  expect(
    league
      .teams((team) => ({
        full: team.games({ where: (game) => game.visitors.above(100) }).count(),
        top: team.games({ where: (game) => game.visitors.above(100) }).maximum
          .visitors,
      }))
      .toSQL().sql,
  ).toBe(
    `SELECT COALESCE("__symmetria_grouped_0"."count", 0) AS "full", "__symmetria_grouped_0"."maximum" AS "top"\nFROM "teams"\n${played(`COUNT(*) AS "count", MAX(${visitors}) AS "maximum"`, `\nWHERE ${visitors} > $1`)}`,
  );

  // A declared index on the foreign key and then the score hands a team's
  // highest score to a subquery in one row, and may hand a filtered count
  // its rows alone: those stay subqueries, unless an aggregate beside them
  // reads every player anyway, such as a COUNT of them all or a MAX of a
  // column the index does not continue with.
  const ranked = league.teams((team) => ({
    top: team.players.maximum.score,
    active: team.players({ where: { retired: false } }).count(),
  }));

  expect(ranked.toSQL().sql).toBe(
    'SELECT (SELECT MAX("players"."score") AS "maximum"\nFROM "players"\nWHERE "teams"."id" = "players"."team_id") AS "top", (SELECT COUNT(*) AS "count"\nFROM "players"\nWHERE "teams"."id" = "players"."team_id" AND "players"."retired" = $1) AS "active"\nFROM "teams"',
  );
  expect(
    league
      .teams((team) => ({
        top: team.players.maximum.score,
        newest: team.players.maximum.id,
      }))
      .toSQL().sql,
  ).toBe(
    `SELECT "__symmetria_grouped_0"."maximum" AS "top", "__symmetria_grouped_0"."maximum_1" AS "newest"\nFROM "teams"\n${grouped('SELECT "players"."team_id" AS "__symmetria_key", MAX("players"."score") AS "maximum", MAX("players"."id") AS "maximum_1"\nFROM "players"\nGROUP BY "players"."team_id"', '"teams"."id"')}`,
  );
  expect(
    league
      .teams((team) => ({
        top: team.players.maximum.score,
        active: team.players({ where: { retired: false } }).count(),
        all: team.players.count(),
      }))
      .toSQL().sql,
  ).toBe(
    `SELECT "__symmetria_grouped_0"."maximum" AS "top", COALESCE("__symmetria_grouped_0"."count", 0) AS "active", COALESCE("__symmetria_grouped_0"."count_2", 0) AS "all"\nFROM "teams"\n${grouped('SELECT "players"."team_id" AS "__symmetria_key", MAX("players"."score") AS "maximum", COUNT((CASE ("players"."retired" = $1) WHEN TRUE THEN 1 END)) AS "count", COUNT(*) AS "count_2"\nFROM "players"\nGROUP BY "players"."team_id"', '"teams"."id"')}`,
  );

  // Many-to-many, a self relation, two relations at once, and a to-one
  // path beside them (a LEFT JOIN to one row keeps every team).
  expect(
    league.badges((badge) => ({ teams: badge.teams.count() })).toSQL().sql,
  ).toBe(
    `SELECT COALESCE("__symmetria_grouped_0"."count", 0) AS "teams"\nFROM "badges"\n${grouped('SELECT "team_badges"."badge_id" AS "__symmetria_key", COUNT(*) AS "count"\nFROM "team_badges"\nINNER JOIN "teams" ON "team_badges"."team_id" = "teams"."id"\nGROUP BY "team_badges"."badge_id"', '"badges"."id"')}`,
  );
  expect(
    league.folders((folder) => ({ children: folder.children.count() })).toSQL()
      .sql,
  ).toBe(
    `SELECT COALESCE("__symmetria_grouped_0"."count", 0) AS "children"\nFROM "folders"\n${grouped('SELECT "children"."parent_id" AS "__symmetria_key", COUNT(*) AS "count"\nFROM "folders" AS "children"\nGROUP BY "children"."parent_id"', '"folders"."id"')}`,
  );
  expect(
    league
      .teams((team) => ({
        lead: team.lead.name,
        games: team.games.count(),
        players: team.players.count(),
        played: team.games.exists(),
      }))
      .toSQL().sql,
  ).toBe(
    `SELECT "lead"."name" AS "lead", COALESCE("__symmetria_grouped_0"."count", 0) AS "games", COALESCE("__symmetria_grouped_1"."count", 0) AS "players", EXISTS (SELECT 1 AS "present"\nFROM "games"\nWHERE "teams"."id" = "games"."home_id") AS "played"\nFROM "teams"\nLEFT JOIN "leads" AS "lead" ON "teams"."lead_id" = "lead"."id"\n${played('COUNT(*) AS "count"')}\n${grouped('SELECT "players"."team_id" AS "__symmetria_key", COUNT(*) AS "count"\nFROM "players"\nGROUP BY "players"."team_id"', '"teams"."id"', 1)}`,
  );

  // Not every team once: a filter, a page, a required path that a policy
  // could cut (the option is left out), or a statement around the query.
  const totals = (options: Record<string, unknown> = {}) =>
    league.teams(
      (team) => ({ id: team.id, games: team.games.count() }),
      options as never,
    );
  const perTeam =
    '(SELECT COUNT(*) AS "count"\nFROM "games"\nWHERE "teams"."id" = "games"."home_id") AS "games"';

  expect(totals().toSQL().sql).toContain("GROUP BY");
  expect(totals({ where: { name: "x" } }).toSQL().sql).toContain(perTeam);
  expect(totals({ limit: 3 }).toSQL().sql).toContain(perTeam);
  expect(totals({ offset: 3 }).toSQL().sql).toContain(perTeam);
  expect(
    league
      .players((player) => ({
        team: player.team.name,
        games: player.team.games.count(),
      }))
      .toSQL().sql,
  ).not.toContain("GROUP BY");
  expect(
    totals()
      .cte("busy")((busy) => busy, {
        where: (busy) => busy.games.above(2),
      })
      .toSQL().sql,
  ).toBe(
    `WITH "busy" AS (SELECT "teams"."id" AS "id", ${perTeam}\nFROM "teams")\nSELECT "busy"."id" AS "id", "busy"."games" AS "games"\nFROM "busy"\nWHERE "busy"."games" > $1`,
  );
  expect(
    league
      .leads((lead) => ({
        teams: lead.teams((team) => ({ games: team.games.count() })),
      }))
      .toSQL().sql,
  ).not.toContain("GROUP BY");
  // What a parent decides per row stays with the parent: a limit inside the
  // relation, or a filter that reads the parent.
  expect(
    league
      .teams((team) => ({ games: team.games({ limit: 3 }).count() }))
      .toSQL().sql,
  ).not.toContain("GROUP BY");
  expect(
    league
      .teams((team) => ({
        late: team
          .games({ where: (game) => game.visitors.above(team.id) })
          .count(),
      }))
      .toSQL().sql,
  ).not.toContain("GROUP BY");
  // A scope on the root filters it; a scope on the relation is a filter all
  // its aggregates share.
  expect(
    league
      .$scope({ teams: (team) => team.name.isNot("x") })
      .teams((team) => ({ games: team.games.count() }))
      .toSQL().sql,
  ).not.toContain("GROUP BY");
  expect(
    league
      .$scope({ games: (game) => game.visitors.above(0) })
      .teams((team) => ({
        games: team.games.count(),
        full: team.games({ where: (game) => game.visitors.above(100) }).count(),
      }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT COALESCE("__symmetria_grouped_0"."count", 0) AS "games", COALESCE("__symmetria_grouped_0"."count_1", 0) AS "full"\nFROM "teams"\n${played(`COUNT(*) AS "count", COUNT((CASE (${visitors} > $1) WHEN TRUE THEN 1 END)) AS "count_1"`, `\nWHERE ${visitors} > $2`)}`,
    parameters: [100, 0],
  });

  // What the schema says of row-level security picks the form, never the
  // rows. Left out or `false`, every team is taken to be returned and the
  // games are grouped once. `true` says policies hide teams from the role,
  // a filter the statement does not show: the games are read per team
  // returned, as with a `where`.
  const tables = { leads, teams, players, games, badges, teamBadges, folders };
  const hidden = schema(tables, { rowSecurity: true });
  const visible = schema(tables, { rowSecurity: false });
  /** A read's SQL with the option left out, `true` and `false`. */
  const forms = (
    read: (database: typeof league) => { toSQL: () => { sql: string } },
  ) => [league, hidden, visible].map((database) => read(database).toSQL().sql);
  const both = forms((database) =>
    database.teams((team) => ({
      id: team.id,
      games: team.games.count(),
      visitors: team.games.sum.visitors,
    })),
  );

  expect(both[0]).toBe(
    `SELECT "teams"."id" AS "id", COALESCE("__symmetria_grouped_0"."count", 0) AS "games", "__symmetria_grouped_0"."sum" AS "visitors"\nFROM "teams"\n${played(`COUNT(*) AS "count", SUM(${visitors})::numeric AS "sum"`)}`,
  );
  expect(both[1]).toBe(
    `SELECT "teams"."id" AS "id", "__symmetria_shared_0"."count" AS "games", "__symmetria_shared_0"."sum" AS "visitors"\nFROM "teams"\nLEFT JOIN LATERAL (SELECT COUNT(*) AS "count", SUM(${visitors})::numeric AS "sum"\nFROM "games"\nWHERE "teams"."id" = "games"."home_id") AS "__symmetria_shared_0" ON TRUE`,
  );
  expect(both[2]).toBe(both[0]!);

  // One aggregate, and one beside a path to an optional relation.
  const one = forms((database) =>
    database.teams((team) => ({ id: team.id, games: team.games.count() })),
  );
  const beside = forms((database) =>
    database.teams((team) => ({
      lead: team.lead.name,
      games: team.games.count(),
    })),
  );

  expect(one[0]).toContain("GROUP BY");
  expect(one[1]).toBe(`SELECT "teams"."id" AS "id", ${perTeam}\nFROM "teams"`);
  expect(one[2]).toBe(one[0]!);
  expect(beside[0]).toContain("GROUP BY");
  expect(beside[1]).toBe(
    `SELECT "lead"."name" AS "lead", ${perTeam}\nFROM "teams"\nLEFT JOIN "leads" AS "lead" ON "teams"."lead_id" = "lead"."id"`,
  );
  expect(beside[2]).toBe(beside[0]!);

  // A self relation and a many-to-many relation follow the same rule.
  for (const read of [
    (database: typeof league) =>
      database.folders((folder) => ({ children: folder.children.count() })),
    (database: typeof league) =>
      database.badges((badge) => ({ teams: badge.teams.count() })),
  ]) {
    expect(
      forms(read).map((statement) => statement.includes("GROUP BY")),
    ).toEqual([true, false, true]);
  }

  // `true` is no promise that rows can be read: Kit's check of a schema
  // declared with `false` lists the tables of that one alone.
  expect(visibleTables(visible).sort()).toEqual([
    "badges",
    "folders",
    "games",
    "leads",
    "players",
    "team_badges",
    "teams",
  ]);
  expect(visibleTables(hidden)).toEqual([]);
  expect(visibleTables(league)).toEqual([]);
});

test("get() and find() without a shape bind the key into one compiled statement", async () => {
  const { database, calls } = recording([{ id: 7, name: "Ada", active: true }]);

  await database.users.get(7);
  await database.users.find(8);
  expect(calls.map((call) => call.parameters)).toEqual([[7], [8]]);
  expect(calls[1]!.sql).toBe(calls[0]!.sql);
  // The same statement and errors as the query it shortens.
  await database.users.byId(7).one();
  expect(calls[2]).toEqual(calls[0]!);
  await expect(database.users.get(1.5)).rejects.toThrow(
    await database.users
      .byId(1.5)
      .one()
      .catch((error: Error) => error.message),
  );
  expect(calls).toHaveLength(3);

  // A scoped table keeps its filter, with the value current at the call.
  let tenant = true;
  const scoped = database.$scope({ users: (user) => user.active.is(tenant) });

  await scoped.users.find(7);
  tenant = false;
  await scoped.users.find(7);
  expect(calls.at(-2)!.sql).toContain('"users"."active" = $1');
  expect(calls.at(-2)!.parameters).toEqual([true, 7]);
  expect(calls.at(-1)!.parameters).toEqual([false, 7]);

  // Two rows for one key are an error, none is null or NotFoundError.
  const { database: doubled } = recording([{ id: 1 }, { id: 1 }]);

  await expect(doubled.users.find(1)).rejects.toMatchObject({
    code: "SYMMETRIA_TOO_MANY_ROWS",
  });

  const { database: empty } = recording([]);

  expect(await empty.users.find(1)).toBeNull();
  await expect(empty.users.get(1)).rejects.toMatchObject({
    code: "SYMMETRIA_RECORD_NOT_FOUND",
    table: "users",
  });
});

test("an update operation of another library is refused with the callback that computes the value", async () => {
  const counters = table({
    id: int.auto,
    name: text,
    hits: int.default(0),
    total: bigint.default(0n),
    score: doublePrecision.nullable,
    tags: text.array.default([]),
    extra: jsonb<Record<string, unknown>>().nullable,
    place: customType<{ x: number }>("point", {
      encode: (value) => `(${value.x},0)`,
      decode: (value) => value as { x: number },
    }).nullable,
  });
  const database = schema({ counters }, { executor: async () => [] });
  const loose = (values: unknown) => values as never;
  const refused = (
    method: string,
    column: string,
    shown: string,
    instead: string,
  ) =>
    `symmetria: ${method}(): "counters.${column}" is given the operation object { ${shown} }, which is another library's form: a column takes its new value. ${instead}`;
  const computed = (code: string) =>
    `Compute it from the row in a callback: update(${code})`;

  for (const [values, message] of [
    [
      { hits: { increment: 1 } },
      refused(
        "update",
        "hits",
        "increment: 1",
        computed("({ hits }) => ({ hits: hits.plus(1) })"),
      ),
    ],
    [
      { total: { decrement: 2n } },
      refused(
        "update",
        "total",
        "decrement: 2n",
        computed("({ total }) => ({ total: total.minus(2n) })"),
      ),
    ],
    [
      { score: { multiply: 1.5 } },
      refused(
        "update",
        "score",
        "multiply: 1.5",
        computed("({ score }) => ({ score: score.multiply(1.5) })"),
      ),
    ],
    // A whole-number column divides as PostgreSQL does, dropping the
    // remainder: quotient(), where divide() would give a decimal the
    // column does not take. A float or a decimal divides with divide().
    [
      { hits: { divide: 2 } },
      refused(
        "update",
        "hits",
        "divide: 2",
        computed("({ hits }) => ({ hits: hits.quotient(2) })"),
      ),
    ],
    [
      { total: { divide: 2 } },
      refused(
        "update",
        "total",
        "divide: 2",
        computed("({ total }) => ({ total: total.quotient(2) })"),
      ),
    ],
    [
      { score: { divide: 2 } },
      refused(
        "update",
        "score",
        "divide: 2",
        computed("({ score }) => ({ score: score.divide(2) })"),
      ),
    ],
    [
      { name: { set: "x" } },
      refused(
        "update",
        "name",
        'set: "x"',
        'Write the value itself: update({ name: "x" })',
      ),
    ],
    [
      { tags: { push: "x" } },
      refused(
        "update",
        "tags",
        'push: "x"',
        computed(
          '({ tags }) => ({ tags: sql<string[]>`array_append(${tags}, ${"x"})` })',
        ),
      ),
    ],
    [
      { tags: { set: ["a"] } },
      refused(
        "update",
        "tags",
        "set: […]",
        "Write the value itself: update({ tags: […] })",
      ),
    ],
  ] as const) {
    const write = () =>
      database.counters.update(loose(values)).where(({ id }) => id.is(1));

    // A value error: the write fails when it runs, and names the column.
    expect(() => write().toSQL()).toThrow(message);

    const error = await write().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ValueError);
    expect(error).toMatchObject({
      code: "SYMMETRIA_INVALID_VALUE",
      table: "counters",
      column: Object.keys(values)[0],
      problem: "invalid",
    });
  }

  // In an insert, an upsert's update and a lookup's update.
  expect(() =>
    database.counters
      .insert(loose({ name: "a", hits: { increment: 1 } }))
      .toSQL(),
  ).toThrow(
    refused(
      "insert",
      "hits",
      "increment: 1",
      computed("({ hits }) => ({ hits: hits.plus(1) })"),
    ),
  );
  expect(() =>
    database.counters
      .insert({ name: "a" })
      .onConflict("id")
      .doUpdate(loose({ hits: { increment: 1 } }))
      .toSQL(),
  ).toThrow('"counters.hits" is given the operation object { increment: 1 }');
  expect(() =>
    database.counters
      .byId(1)
      .update(loose({ hits: { increment: 1 } }))
      .toSQL(),
  ).toThrow('"counters.hits" is given the operation object { increment: 1 }');

  // An object that is no operation is the plain value error.
  expect(() =>
    database.counters
      .update(loose({ hits: { increment: 1, by: 2 } }))
      .all()
      .toSQL(),
  ).toThrow(
    'symmetria: "counters.hits" is integer and takes a number, received an object',
  );

  // What the messages say to write, and what stays a value: a JSON column
  // and a customType() take any object, operation names among its keys.
  expect(
    database.counters
      .update(({ hits, total, tags }) => ({
        hits: hits.plus(1),
        total: total.minus(2n),
        tags: sql<string[]>`array_append(${tags}, ${"x"})`,
      }))
      .where(({ id }) => id.is(1))
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "counters" SET "hits" = ("counters"."hits" + $1), "total" = ("counters"."total" - $2), "tags" = array_append("counters"."tags", $3)\nWHERE "counters"."id" = $4`,
    parameters: [1, "2", "x", 1],
  });
  expect(
    database.counters
      .update({
        extra: { increment: 1, set: { a: 1 }, push: [1] },
        place: { x: 1 },
        tags: ["a"],
        name: "n",
      })
      .all()
      .toSQL().parameters,
  ).toEqual(['{"increment":1,"set":{"a":1},"push":[1]}', "(1,0)", ["a"], "n"]);
});

test("call shapes of other libraries say what the method takes here", async () => {
  const { database } = recording();
  const loose = <Value>(value: unknown) => value as Value;
  type Called = (...values: unknown[]) => never;

  // returning() takes names or a callback, not Prisma's select or a list.
  const returning =
    "symmetria: returning() takes column names as arguments, or one callback: write returning(";

  expect(() =>
    loose<Called>(database.users.insert({ name: "a" }).returning)({
      id: true,
      name: true,
    }),
  ).toThrow(
    `${returning}"id", "name"), returning() for the whole row, or returning(({ id }) => ({ id })) for expressions; a plain object is not one of them`,
  );
  expect(() =>
    loose<Called>(database.users.insert({ name: "a" }).returning)(["id"]),
  ).toThrow(
    `${returning}"id"), returning() for the whole row, or returning(({ id }) => ({ id })) for expressions; a list is not one of them`,
  );
  expect(() =>
    loose<Called>(database.users.update({ name: "a" }).all().returning)(null),
  ).toThrow(
    `${returning}"id", "title"), returning() for the whole row, or returning(({ id }) => ({ id })) for expressions; null is not one of them`,
  );
  expect(
    database.users.insert({ name: "a" }).returning("id", "name").toSQL().sql,
  ).toEndWith(`RETURNING "users"."id" AS "id", "users"."name" AS "name"`);

  // .where() of a write takes a callback; the object form is an option.
  expect(() =>
    loose<Called>(database.users.update({ name: "a" }).where)({ id: 1 }),
  ).toThrow(
    "symmetria: update().where() takes a callback: .where(({ id }) => id.is(1)). An object of equalities is the where option: update(values, { where: { id: 1 } })",
  );
  expect(() => loose<Called>(database.users.delete().where)({ id: 1 })).toThrow(
    "symmetria: delete().where() takes a callback: .where(({ id }) => id.is(1)). An object of equalities is the where option: delete({ where: { id: 1 } })",
  );
  expect(database.users.delete({ where: { id: 1 } }).toSQL().sql).toEndWith(
    `WHERE "users"."id" = $1`,
  );

  // update({ where, data }) and insert({ data }) are Prisma's argument
  // objects, and delete({ id }) a filter given as the options.
  expect(() =>
    loose<Called>(database.users.update)({
      where: { id: 1 },
      data: { name: "a" },
    }),
  ).toThrow(
    'symmetria: update() is given "where", which is no column but another library\'s argument: update() takes the new values first and the filter as an option, update({ title: … }, { where: { id: 1 } }), or byId(1).update({ title: … })',
  );
  expect(() =>
    loose<Called>(database.users.insert)({ data: { name: "a" } }),
  ).toThrow(
    'symmetria: insert() is given "data", which is no column but another library\'s argument: insert() takes the row itself, insert({ title: … }), or a list of rows',
  );
  expect(() => loose<Called>(database.users.delete)({ id: 1 })).toThrow(
    'symmetria: unknown delete() option "id"; the option is where: delete({ where: { id: 1 } })',
  );
  expect(() =>
    loose<Called>(database.users.update)({ name: "a" }, { id: 1 }),
  ).toThrow(
    'symmetria: unknown update() option "id"; the option is where: update(values, { where: { id: 1 } })',
  );
  // Columns of those names are columns.
  const stores = schema(
    { stores: table({ id: int.auto, data: text, where: text.nullable }) },
    { executor: async () => [] },
  );

  expect(
    stores.stores.update({ data: "x", where: "y" }).all().toSQL().parameters,
  ).toEqual(["x", "y"]);
  expect(stores.stores.insert({ data: "x" }).toSQL().parameters).toEqual(["x"]);

  // $transaction() takes a callback, not Prisma's list of queries.
  await expect(
    loose<(queries: unknown) => Promise<unknown>>(database.$transaction)([
      database.users.insert({ name: "a" }),
    ]),
  ).rejects.toThrow(
    "symmetria: $transaction() takes a callback, not a list of queries: await db.$transaction(async (tx) => { await tx.posts.insert(…); return tx.posts.count(); }), with every statement run on tx. For several reads in one statement use db.$batch((db) => ({ … }))",
  );
  await expect(
    loose<(queries: unknown) => Promise<unknown>>(database.$transaction)(
      undefined,
    ),
  ).rejects.toThrow("symmetria: $transaction() takes a callback:");
});

test("methods of Prisma, Drizzle and Kysely on a table, a query and the database say what to write", () => {
  const { database } = recording();
  type Methods = Record<string, (...values: unknown[]) => never>;
  const users = database.users as unknown as Methods;
  const query = database.users(({ id }) => ({ id })) as unknown as Methods;
  const db = database as unknown as Methods;
  const foreign = "is another library's API.";

  for (const [name, message] of [
    [
      "findMany",
      `symmetria: db.users.findMany() ${foreign} A read is the table called with what to select and its options: await db.users({ where: { … }, orderBy: { id: "desc" }, limit: 20 }), or db.users(({ id, title }) => ({ id, title }), { where: … }) to choose the fields`,
    ],
    [
      "findFirst",
      `symmetria: db.users.findFirst() ${foreign} Write await db.users({ where: { … } }).first(), which is the first row or null`,
    ],
    [
      "findUnique",
      `symmetria: db.users.findUnique() ${foreign} Write await db.users.find(1), or db.users.find({ email: "…" }) for a unique key: the row or null. db.users.get(…) rejects when there is none, and db.users({ where: { … } }).one() reads one row by any filter`,
    ],
    ["findUniqueOrThrow", "Write await db.users.find(1)"],
    ["findFirstOrThrow", "Write await db.users.find(1)"],
    [
      "create",
      `symmetria: db.users.create() ${foreign} Write await db.users.insert({ … }), with .returning() for the row it wrote`,
    ],
    [
      "createMany",
      `symmetria: db.users.createMany() ${foreign} Write await db.users.insert([{ … }, { … }]), with .returning() for the rows it wrote`,
    ],
    [
      "updateMany",
      `symmetria: db.users.updateMany() ${foreign} Write await db.users.update({ … }, { where: { … } }), or db.users.byId(1).update({ … }) for one row`,
    ],
    [
      "deleteMany",
      `symmetria: db.users.deleteMany() ${foreign} Write await db.users.delete({ where: { … } }), or db.users.byId(1).delete() for one row`,
    ],
    [
      "select",
      'symmetria: db.users.select() does not exist: a query is not chained. The fields are its first argument and where, orderBy, limit, offset, groupBy and having are options in the second: db.users(({ id, title }) => ({ id, title }), { where: ({ id }) => id.above(1), orderBy: { id: "desc" }, limit: 20 })',
    ],
    ["where", "db.users.where() does not exist: a query is not chained"],
    ["orderBy", "db.users.orderBy() does not exist"],
    ["limit", "db.users.limit() does not exist"],
    [
      "executeTakeFirst",
      "symmetria: db.users.executeTakeFirst() does not exist: a query runs when it is awaited, as in await db.users({ where: { … } }), and .first(), .one() and .maybeOne() read one row",
    ],
  ] as const) {
    expect(() => users[name]!({ where: { id: 1 } })).toThrow(message);
  }

  // A query made from the table is named as one, and its lookups too.
  expect(() => query.where!(() => true)).toThrow(
    "symmetria: db.users(…).where() does not exist: a query is not chained. The fields are its first argument and where, orderBy, limit, offset, groupBy and having are options in the second: db.users((",
  );
  expect(() => query.limit!(10)).toThrow("db.users(…).limit() does not exist");
  expect(() =>
    (database.users.byId(1) as unknown as Methods).findFirst!(),
  ).toThrow("db.users(…).findFirst() is another library's API");
  expect(() =>
    (database.users.as("u") as unknown as Methods).findMany!(),
  ).toThrow("db.users(…).findMany() is another library's API");
  // Inside a transaction, a scope and a batch the tables are the same.
  expect(() =>
    (
      database.$scope({ users: ({ id }) => id.above(0) })
        .users as unknown as Methods
    ).findMany!(),
  ).toThrow("db.users.findMany() is another library's API");

  for (const [name, message] of [
    [
      "select",
      'symmetria: db.select() does not exist: each table of the database is a function. Write await db.posts(({ id, title }) => ({ id, title }), { where: { id: 1 } }) for a table "posts"; query.cte("name") makes a WITH query',
    ],
    ["selectFrom", "symmetria: db.selectFrom() does not exist: each table"],
    [
      "insert",
      'symmetria: db.insert() does not exist: a write starts from its table. Write await db.posts.insert({ … }) for a table "posts"',
    ],
    ["insertInto", "Write await db.posts.insert({ … })"],
    [
      "update",
      'symmetria: db.update() does not exist: a write starts from its table. Write await db.posts.update({ … }, { where: { … } }) for a table "posts"',
    ],
    ["updateTable", "Write await db.posts.update({ … }, { where: { … } })"],
    [
      "delete",
      'symmetria: db.delete() does not exist: a write starts from its table. Write await db.posts.delete({ where: { … } }) for a table "posts"',
    ],
    ["deleteFrom", "Write await db.posts.delete({ where: { … } })"],
    [
      "transaction",
      "symmetria: db.transaction() does not exist: write await db.$transaction(async (tx) => { … }) and run every statement on tx",
    ],
    [
      "$queryRaw",
      "symmetria: db.$queryRaw() does not exist: the database has no raw query method. A query takes SQL fragments with the sql tag (db.posts(({ id, title }, { sql }) => ({ id, upper: sql<string>`upper(${title})` }))), and a whole statement of your own runs through the driver: driver.execute({ sql, parameters })",
    ],
    ["raw", "db.raw() does not exist: the database has no raw query"],
    [
      "$connect",
      "symmetria: db.$connect() does not exist: the driver connects when the first query runs",
    ],
    [
      "$disconnect",
      "symmetria: db.$disconnect() does not exist: write await db.$close()",
    ],
  ] as const) {
    expect(() => db[name]!("posts")).toThrow(message);
  }

  // A name that code of others asks any client for is not answered: a
  // shutdown helper tries `end`, `destroy` and `close` in turn, and a
  // wrapper tells a pool from a driver by `query` and `execute`.
  for (const name of [
    "end",
    "close",
    "destroy",
    "dispose",
    "disconnect",
    "connect",
    "quit",
    "stop",
    "shutdown",
    "query",
    "execute",
    "batch",
    "then",
    "subscribe",
    "toJSON",
    "length",
  ]) {
    expect([name, typeof db[name]]).toEqual([name, "undefined"]);
    expect([name, name in database]).toEqual([name, false]);
  }

  // They are inherited, never own: no member list shows them, the handles
  // keep their members and their frozen shape, and the real methods win.
  expect(Object.keys(database).sort()).toEqual([
    "$batch",
    "$close",
    "$createIndexes",
    "$scope",
    "$snapshot",
    "$transaction",
    "memberships",
    "posts",
    "users",
  ]);
  expect(Object.keys(database.users)).toEqual([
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
  ]);
  expect(Object.keys(query)).toEqual([]);

  for (const handle of [database, database.users, query]) {
    for (const name of ["findMany", "select", "where", "create", "insert"]) {
      if (!(handle === database.users && name === "insert")) {
        expect(Object.hasOwn(handle, name)).toBe(false);
      }
    }

    expect(Object.isFrozen(handle)).toBe(true);
    expect(JSON.stringify(handle) ?? "(a function)").toBe(
      handle === database ? "{}" : "(a function)",
    );
  }

  expect(
    Object.getOwnPropertyNames(Object.getPrototypeOf(database.users)),
  ).not.toContain("findMany");
  expect(Object.getPrototypeOf(Object.getPrototypeOf(database))).toBe(
    Object.prototype,
  );
  expect(typeof database.users.insert).toBe("function");
  expect(typeof database.users.delete).toBe("function");
  expect(typeof database.users.count).toBe("function");
  expect(typeof (database.users as unknown as Methods).bind).toBe("function");
  expect(String(database)).toBe("[object Object]");

  // A table named like one of them is the table.
  const named = schema(
    {
      select: table({ id: int.auto, name: text }),
      insert: table({ id: int.auto }),
      transaction: table({ id: int.auto }),
    },
    { executor: async () => [] },
  );

  expect(named.select({ where: { id: 1 } }).toSQL().sql).toEndWith(
    `FROM "select"\nWHERE "select"."id" = $1`,
  );
  expect(named.insert.insert({}).toSQL().sql).toStartWith(
    `INSERT INTO "insert"`,
  );
  expect(named.transaction.byId(1).toSQL().parameters).toEqual([1]);
  expect(() => (named as unknown as Methods).update!()).toThrow(
    "db.update() does not exist",
  );
});

test("a table awaited as it is says what to write, and a query answers no list's questions", async () => {
  const { database, calls } = recording([{ id: 1, name: "Ada", active: true }]);
  const loose = <Value>(value: unknown) => value as Value;
  const awaited = async (value: unknown) => await value;
  const bare = (source: string, key = "id", fields = "id, name") =>
    `symmetria: ${source} is a table, not a query: awaiting it, compiling it or calling it without arguments reads no rows. Write await ${source}({ orderBy: { ${key}: "asc" }, limit: 50 }) or await ${source}({ where: { ${key}: value } }) for whole rows, or await ${source}(({ ${fields} }) => ({ ${fields} })) for chosen fields; ${source}.count() counts them`;

  // `await db.users`: the table is a function to call. It said "select
  // fields in a shape before compiling or executing a query".
  await expect(awaited(database.users)).rejects.toThrow(bare("db.users"));
  await expect(loose<() => Promise<unknown>>(database.users)()).rejects.toThrow(
    bare("db.users"),
  );
  expect(() => loose<{ toSQL: () => unknown }>(database.users).toSQL()).toThrow(
    bare("db.users"),
  );
  await expect(awaited(database.users.as("u"))).rejects.toThrow(
    bare('db.users.as("u")'),
  );
  // The key of the example is the table's own.
  await expect(awaited(database.memberships)).rejects.toThrow(
    bare("db.memberships", "org", "org, member"),
  );
  // A CTE is a source of another query.
  await expect(
    awaited(database.users(({ id, name }) => ({ id, name })).cte("named")),
  ).rejects.toThrow(
    'symmetria: "named" is a source to read from, not a query: awaiting it, compiling it or calling it without arguments reads no rows. Write await source({ orderBy: { id: "asc" }, limit: 50 }) or await source({ where: { id: value } }) for whole rows, or await source(({ id, name }) => ({ id, name })) for chosen fields',
  );

  // A query is no list, and says nothing else about it: code of others
  // asks an object what it can do (`typeof x.map`, `Symbol.iterator in x`)
  // before it calls, and must hear what it heard before.
  const query = database.users({ where: { id: 1 } });

  for (const handle of [query, database.users] as unknown[]) {
    const probed = handle as Record<string | symbol, unknown>;

    for (const name of [
      "map",
      "filter",
      "forEach",
      "reduce",
      "some",
      "every",
      "slice",
      "at",
      "includes",
      "join",
      "toArray",
      "values",
      "set",
      "all",
      "run",
      "size",
      "next",
      "pipe",
      "subscribe",
      "destroy",
      "remove",
    ]) {
      expect([name, typeof probed[name]]).toEqual([name, "undefined"]);
      expect([name, name in probed]).toEqual([name, false]);
    }

    expect(Symbol.iterator in probed).toBe(false);
    expect(Symbol.asyncIterator in probed).toBe(false);
    expect(Array.from(handle as ArrayLike<unknown>)).toEqual([]);
  }

  // The engine's own errors, as before.
  expect(() => {
    for (const row of loose<unknown[]>(query)) {
      void row;
    }
  }).toThrow(TypeError);
  expect(() =>
    loose<{ map: (...values: unknown[]) => unknown }>(query).map(
      (row: unknown) => row,
    ),
  ).toThrow(TypeError);
  expect(() => [...loose<unknown[]>(query)]).toThrow(TypeError);
  // Nothing of it reached the database.
  expect(calls).toHaveLength(0);

  // What it leaves alone: the rows of an awaited query are a list, a table
  // keeps its find(), a query is a promise among promises, and what looks
  // at a query without calling it sees a function as before.
  const rows = await database.users({ where: { id: 1 } });

  expect(rows.map((row) => row.name)).toEqual(["Ada"]);

  for (const row of await database.users({ limit: 1 })) {
    expect(row.id).toBe(1);
  }

  expect(await database.users.find(1)).toEqual({
    id: 1,
    name: "Ada",
    active: true,
  });
  expect(
    await Promise.all([query, database.users(({ id }) => ({ id }))]),
  ).toEqual([[{ id: 1, name: "Ada", active: true }], [{ id: 1 }]]);
  expect(calls).toHaveLength(5);
  expect(Array.isArray(query)).toBe(false);
  expect(Object.keys(query)).toEqual([]);
  expect(typeof Bun.inspect(query)).toBe("string");
  expect(typeof Bun.inspect(database.users)).toBe("string");
  expect([query]).toContain(query);
  expect(query).toBe(query);
  expect(JSON.stringify({ query })).toBe("{}");
});

test("rollback() and commit(), and the conflict methods of other libraries, say what to write", async () => {
  type Methods = Record<string, (...values: unknown[]) => never>;
  const loose = <Value>(value: unknown) => value as Value;
  const statements: string[] = [];
  const outcomes: string[] = [];
  const connection: TransactionDriver = {
    execute: async (query) => {
      statements.push(query.sql);

      return { rows: [], affectedRows: 1 };
    },
    transaction: (callback) => callback(connection),
  };
  const driver: Driver = {
    execute: connection.execute,
    // The driver commits when the callback returns and rolls back when it throws.
    transaction: async (callback) => {
      try {
        const result = await callback(connection);

        outcomes.push("commit");

        return result;
      } catch (error) {
        outcomes.push("rollback");

        throw error;
      }
    },
    close: async () => {},
  };
  const database = schema({ users, posts, memberships }, { driver });
  const none = (name: string, call: string) =>
    `symmetria: ${name}() does not exist: a transaction has no ${call} call. Throw inside the $transaction() callback to roll it back; when the callback returns, its return value commits: await db.$transaction(async (tx) => { await tx.posts.insert({ … }); if (wrong) throw new Error("undo"); return "done"; }). tx.$transaction(…) is a savepoint that rolls back alone`;

  // A transaction rolls back when its callback throws: tx.rollback() is
  // that throw, with the sentence. It was "tx.rollback is not a function".
  await expect(
    database.$transaction(async (tx) => {
      await tx.users.insert({ name: "a" });
      loose<Methods>(tx).rollback!();
    }),
  ).rejects.toThrow(none("rollback", "rollback"));
  expect(outcomes).toEqual(["rollback"]);
  await expect(
    database.$transaction(async (tx) => loose<Methods>(tx).commit!()),
  ).rejects.toThrow(none("commit", "commit"));
  expect(() => loose<Methods>(database).$rollback!()).toThrow(
    none("$rollback", "rollback"),
  );
  expect(() => loose<Methods>(database).$commit!()).toThrow(
    none("$commit", "commit"),
  );
  // The form it names: a throw rolls back, a return commits.
  await expect(
    database.$transaction(async (tx) => {
      await tx.users.insert({ name: "a" });

      throw new Error("undo");
    }),
  ).rejects.toThrow("undo");
  expect(
    await database.$transaction(async (tx) => {
      await tx.users.insert({ name: "a" });

      return "done";
    }),
  ).toBe("done");
  expect(outcomes).toEqual(["rollback", "rollback", "rollback", "commit"]);
  expect(Object.hasOwn(database, "rollback")).toBe(false);

  // Drizzle's one-word conflict methods, and Knex's and Kysely's steps.
  const conflict = (name: string, first: string, second: string) =>
    `symmetria: ${name}() is another library's method. Here the conflict key comes first and what to do second: .onConflict("email").${first}, where "email" stands for the column (or columns, or a unique key's name) that conflicts; .onConflict("email").${second} is the other one, and db.users.upsert(row, { by: "email" }) inserts or overwrites in one call`;
  const insert = () => loose<Methods>(database.users.insert({ name: "a" }));

  statements.length = 0;
  expect(() =>
    insert().onConflictDoUpdate!({ target: "id", set: { name: "b" } }),
  ).toThrow(
    conflict("onConflictDoUpdate", 'doUpdate({ name: "New" })', "doNothing()"),
  );
  expect(() => insert().onConflictDoNothing!()).toThrow(
    conflict("onConflictDoNothing", "doNothing()", 'doUpdate({ name: "New" })'),
  );
  expect(() => insert().onDuplicateKeyUpdate!({ name: "b" })).toThrow(
    "symmetria: onDuplicateKeyUpdate() is another library's method. Here the conflict key comes first",
  );
  // A nested insert is refused the same way.
  expect(() =>
    loose<Methods>(
      database.posts.insert({
        title: "t",
        version: 1,
        author: { create: { name: "a" } },
      }),
    ).onConflictDoNothing!(),
  ).toThrow("symmetria: onConflictDoNothing() is another library's method");

  const target = (given: string) =>
    `symmetria: onConflict() takes the columns of the conflict key, or the name of a unique key, as strings: .onConflict("email").doNothing() or .onConflict("email").doUpdate({ name: "New" }); ${given} is another library's form. upsert(row, { by: "email" }) inserts or overwrites in one call`;

  expect(() => insert().onConflict!((builder: unknown) => builder)).toThrow(
    target("a callback"),
  );
  expect(() => insert().onConflict!({ target: "id" })).toThrow(
    target("an object of options"),
  );

  const after = () =>
    loose<Methods>(database.users.insert({ name: "a" }).onConflict("id"));
  const overwrite =
    'is another library\'s method: write .doUpdate({ name: "New" }) with the values an existing row takes, or .doUpdate("name") to overwrite that column with the row\'s own value';

  expect(() => after().merge!()).toThrow(`symmetria: merge() ${overwrite}`);
  expect(() => after().doUpdateSet!({ name: "b" })).toThrow(
    `symmetria: doUpdateSet() ${overwrite}`,
  );
  expect(() => after().ignore!()).toThrow(
    "symmetria: ignore() is another library's method: write .doNothing()",
  );

  // The steps of a chained write that only another database library has.
  const runs =
    "does not exist: a write runs when it is awaited. await db.posts.insert(row).returning() is the row it wrote; an update or delete without returning() resolves to { affectedRows }";

  expect(() => insert().returningAll!()).toThrow(
    'symmetria: returningAll() does not exist: write returning() for the whole row, returning("id", "title") for columns',
  );
  expect(() => insert().executeTakeFirst!()).toThrow(
    `symmetria: executeTakeFirst() ${runs}`,
  );
  // Names that code of others asks any object for are not answered: a
  // collection's (values, set), a client's (run, all, execute is real),
  // and on an insert with nested rows the steps it does not take.
  const nested = database.posts.insert({
    title: "t",
    version: 1,
    author: { create: { name: "a" } },
  });

  for (const [write, names] of [
    [database.users.insert({ name: "a" }), ["values", "set", "run"]],
    [database.users.delete({ where: { id: 1 } }), ["values", "set", "run"]],
    [nested, ["toSQL", "where", "onConflict", "values", "run", "all"]],
  ] as const) {
    for (const name of names) {
      expect([name, typeof (write as Record<string, unknown>)[name]]).toEqual([
        name,
        "undefined",
      ]);
      expect([name, name in write]).toEqual([name, false]);
    }
  }

  expect(statements).toEqual([]);

  // What it leaves alone: the forms the messages name, a write's own
  // members (all() of an update is one), and what a promise is asked for.
  expect(
    database.users
      .insert({ name: "a" })
      .onConflict("id")
      .doUpdate({ name: "New" })
      .toSQL().sql,
  ).toEndWith('ON CONFLICT ("id") DO UPDATE SET "name" = $2');
  expect(
    database.users
      .insert({ name: "a" })
      .onConflict("id")
      .doUpdate("name")
      .toSQL().sql,
  ).toEndWith('ON CONFLICT ("id") DO UPDATE SET "name" = "excluded"."name"');
  expect(
    database.users.insert({ name: "a" }).onConflict("id").doNothing().toSQL()
      .sql,
  ).toEndWith('ON CONFLICT ("id") DO NOTHING');
  expect(
    database.memberships
      .upsert({ org: "a", member: 1 }, { by: ["org", "member"] })
      .toSQL().sql,
  ).toContain('ON CONFLICT ("org", "member") DO');
  expect(database.users.update({ name: "a" }).all().toSQL().sql).toBe(
    'UPDATE "users" SET "name" = $1',
  );

  const write = database.users.insert({ name: "a" });

  expect(Object.keys(write)).not.toContain("onConflictDoNothing");
  expect(Object.hasOwn(write, "values")).toBe(false);
  expect(Object.isFrozen(write)).toBe(true);
  expect(typeof Bun.inspect(write)).toBe("string");
  expect(await write).toEqual({ affectedRows: 1 });
  expect(await Promise.all([database.users.insert({ name: "b" })])).toEqual([
    { affectedRows: 1 },
  ]);
});

test("a relation given a key, a list or another library's nested write names the key column and the operations", async () => {
  const authors = table({
    id: int.auto,
    email: text.unique,
    name: text,
    articles: many,
    edited: many,
  });
  const topics = table({ id: int.auto, label: text.unique, articles: many });
  const articles = table({
    id: int.auto,
    title: text,
    author: one(authors.articles),
    editor: maybe(authors.edited),
    topics: many(topics.articles),
  });
  const sent: string[] = [];
  // Whether an INSERT answers with the row its RETURNING asks for.
  let answers = true;
  const connection: TransactionDriver = {
    execute: async (query) => {
      sent.push(query.sql.split("\n")[0]!.split(" ").slice(0, 3).join(" "));

      return {
        rows: query.sql.startsWith("SELECT")
          ? [{ id: 1, email: "ada@example.com", name: "Ada", label: "sql" }]
          : query.sql.includes("RETURNING") && answers
            ? [{ row: { id: 1, title: "t", authorId: 1, editorId: null } }]
            : [],
        affectedRows: 1,
      };
    },
    transaction: (callback) => callback(connection),
  };
  const press = schema(
    { authors, topics, articles },
    { driver: { ...connection, close: async () => {} } },
  );
  type Write = (row: object, options?: object) => PromiseLike<unknown>;
  /** The message a write fails with, whether it is refused when made or when run. */
  const refusal = async (write: () => PromiseLike<unknown>) => {
    try {
      await write();
    } catch (error) {
      return (error as Error).message;
    }

    return "nothing";
  };
  const insert = (row: object) =>
    refusal(() => (press.articles.insert as unknown as Write)(row));
  const one_ =
    "A relation takes { connect: key }, { create: row } or { connectOrCreate: row }";
  const given = (table: string, relation: string, rest: string) =>
    `symmetria: invalid nested operation "${table}.${relation}": "${relation}" is a relation, and it was given ${rest}`;

  // Prisma's and Drizzle's habit: the relation's name with a bare key. It
  // said `invalid nested operation "articles.author"` and no more.
  expect(await insert({ title: "t", author: 1 })).toBe(
    given(
      "articles",
      "author",
      `1. Give the key column, authorId: 1, or connect the row, author: { connect: 1 }. ${one_}`,
    ),
  );
  expect(await insert({ title: "t", author: "k" })).toBe(
    given(
      "articles",
      "author",
      `"k". Give the key column, authorId: "k", or connect the row, author: { connect: "k" }. ${one_}`,
    ),
  );
  // A row without its operation.
  expect(
    await insert({ title: "t", author: { email: "a@b.c", name: "A" } }),
  ).toBe(
    given(
      "articles",
      "author",
      `an object with "email", "name", which names no operation. To insert that row write author: { create: { … } }; to link an existing one, author: { connect: key } or authorId: key. ${one_}`,
    ),
  );
  expect(await insert({ title: "t", authorId: 1, editor: null })).toBe(
    given(
      "articles",
      "editor",
      `null. Leave it out for a row without one, or set the key column: editorId: null. ${one_}`,
    ),
  );
  // Lists, of keys and of rows.
  expect(await insert({ title: "t", authorId: 1, topics: [1, 2] })).toBe(
    given(
      "articles",
      "topics",
      `a list. Connect the rows: topics: { connect: [1, 2] }. ${one_}, and lists of them here`,
    ),
  );
  expect(
    await insert({ title: "t", authorId: 1, topics: [{ label: "sql" }] }),
  ).toBe(
    given(
      "articles",
      "topics",
      `a list. Say what to do with the rows: topics: { create: [{ … }] } inserts them, topics: { connectOrCreate: [{ … }] } links the ones that exist by a unique key and inserts the rest. ${one_}, and lists of them here`,
    ),
  );
  // Operations an insert does not have.
  expect(
    await insert({
      title: "t",
      authorId: 1,
      topics: { createMany: { data: [{ label: "sql" }] } },
    }),
  ).toBe(
    given(
      "articles",
      "topics",
      `the operation "createMany", which is another library's: create takes a list of rows: { create: [{ … }, { … }] }. ${one_}, and lists of them here`,
    ),
  );
  expect(
    await insert({ title: "t", authorId: 1, topics: { set: [{ id: 1 }] } }),
  ).toBe(
    given(
      "articles",
      "topics",
      `the operation "set", which is another library's: an insert links rows with { connect: … }. ${one_}, and lists of them here`,
    ),
  );
  // An update and an upsert take the table's own columns.
  expect(
    await refusal(() =>
      (press.articles.update as unknown as Write)(
        { author: 2 },
        { where: { id: 1 } },
      ),
    ),
  ).toBe(
    'symmetria: unknown column "articles.author": "author" is a relation, and an update takes the table\'s own columns. Set its key column: authorId: 2',
  );
  expect(
    await refusal(() =>
      (press.articles.update as unknown as Write)(
        { topics: { connect: [1] } },
        { where: { id: 1 } },
      ),
    ),
  ).toBe(
    'symmetria: unknown column "articles.topics": "topics" is a relation, and an update takes the table\'s own columns. Its rows are written through "topics"',
  );
  expect(
    await refusal(() =>
      (press.articles.upsert as unknown as Write)(
        { id: 1, title: "t", author: 2 },
        { by: "id" },
      ),
    ),
  ).toBe(
    'symmetria: unknown column "articles.author": "author" is a relation, and this write takes the table\'s own columns. Set its key column: authorId: 2',
  );

  // Prisma's connectOrCreate: { where, create }. The row itself is what it
  // takes here, and the message says which key finds it.
  const prisma = (table: string, keys: string, row: string, shown: string) =>
    `symmetria: connectOrCreate on "${table}" is given ${shown}, which is another library's form. Here it takes the row itself: connectOrCreate: ${row}, or a list of such rows for a to-many relation. The row is looked up by the first unique key it fills (the keys of "${table}": ${keys}), linked when a row has that key and inserted when none has`;

  expect(
    await insert({
      title: "t",
      authorId: 1,
      topics: {
        connectOrCreate: [
          { where: { label: "sql" }, create: { label: "sql" } },
        ],
      },
    }),
  ).toBe(
    prisma("topics", "id, label", '{ label: "sql" }', "{ where, create }"),
  );
  expect(
    await insert({
      title: "t",
      author: {
        connectOrCreate: {
          where: { email: "a@b.c" },
          create: { email: "a@b.c", name: "A" },
        },
      },
    }),
  ).toBe(
    prisma(
      "authors",
      "id, email",
      '{ email: "a@b.c", name: "A" }',
      "{ where, create }",
    ),
  );
  // A row that fills none of the keys cannot be looked up.
  expect(
    await insert({ title: "t", author: { connectOrCreate: { name: "A" } } }),
  ).toBe(
    'symmetria: connectOrCreate on "authors" requires a non-null unique key: the row fills none of the keys it could be looked up by (id, email)',
  );
  // None of it sent a statement.
  expect(sent).toEqual([]);

  // What it leaves alone: the forms the messages name, a relation left out
  // and an empty set of operations.
  expect(
    await insert({ title: "t", authorId: 1, topics: {}, editor: undefined }),
  ).toBe("nothing");
  expect(await insert({ title: "t", author: { connect: 1 } })).toBe("nothing");
  expect(
    await insert({
      title: "t",
      author: { connectOrCreate: { email: "ada@example.com", name: "Ada" } },
    }),
  ).toBe("nothing");
  expect(
    await refusal(() =>
      (press.articles.update as unknown as Write)(
        { authorId: 2, editorId: null },
        { where: { id: 1 } },
      ),
    ),
  ).toBe("nothing");
  expect(sent).toEqual([
    'INSERT INTO "articles"',
    'SELECT "authors"."id" AS',
    'INSERT INTO "articles"',
    'SELECT "authors"."id" AS',
    'INSERT INTO "articles"',
    'UPDATE "articles" SET',
  ]);
  // An INSERT that answers with no row is counted in the singular.
  answers = false;
  expect(await insert({ title: "t", authorId: 1, topics: {} })).toBe(
    'symmetria: the INSERT of 1 row into "articles" returned 0, so the rows that depend on it cannot be matched; a trigger or rule that skips or adds rows cannot be combined with a nested insert',
  );
  // An INSERT whose rows nothing needs is not checked. This executor answers
  // 1 for whatever it is sent, as a trigger that skips a row would: two
  // articles of a new author are no failure, and two roots that nothing reads
  // back are counted as the database counts them.
  answers = true;
  expect(
    await (press.authors.insert as unknown as Write)({
      email: "lin@example.com",
      name: "Lin",
      articles: { create: [{ title: "a" }, { title: "b" }] },
    }),
  ).toEqual({ affectedRows: 1 });
  expect(
    await (press.articles.insert as unknown as Write)([
      { title: "a", author: { connect: 1 } },
      { title: "b", author: { connect: 1 } },
    ]),
  ).toEqual({ affectedRows: 1 });
  // A connectOrCreate row with a field that is no column is refused before
  // the lookup, in the words of a plain insert, though the row is there
  // (this executor finds every row).
  sent.length = 0;
  expect(
    await insert({
      title: "t",
      authorId: 1,
      topics: { connectOrCreate: [{ label: "sql", nope: 1 }] },
    }),
  ).toBe(
    await refusal(() =>
      (press.topics.insert as unknown as Write)({ label: "sql", nope: 1 }),
    ),
  );
  expect(sent).toEqual(['INSERT INTO "articles"']);
  // A column the table has not is refused where its row stands, in the
  // words of a plain insert, and nothing is sent for the row, for the rows
  // that wait for its key, or for the connectOrCreate that would write them.
  sent.length = 0;
  expect(
    await insert({
      title: "t",
      nope: 1,
      authorId: 1,
      topics: { create: [{ label: "a" }], connectOrCreate: [{ label: "new" }] },
    }),
  ).toBe(await insert({ title: "t", nope: 1, authorId: 1 }));
  expect(sent).toEqual([]);
  // A table whose column is named like an operation's word is a column.
  const words = schema(
    { rows: table({ id: int.auto, connect: text, create: text.nullable }) },
    { executor: async () => ({ rows: [], affectedRows: 1 }) },
  );

  expect(
    words.rows.insert({ connect: "x", create: "y" }).toSQL().parameters,
  ).toEqual(["x", "y"]);
});
