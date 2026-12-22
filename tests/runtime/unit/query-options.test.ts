import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import {
  schema,
  int,
  text,
  bool,
  bigint,
  jsonb,
  oneOf,
  timestamptz,
  customType,
  prepare,
  and,
  or,
  not,
  when,
  exists,
  sql,
  type Ordering,
  type InferSource,
} from "../../../packages/runtime/src";

const db = schema({
  users: { id: int, name: text },
  posts: ({ users }) => ({
    id: int,
    author: users,
    title: text,
    views: bigint,
    published: bool,
  }),
});

test("separate options retain nested limits, source fields and prepared parameter order", () => {
  const modern = prepare({ title: text, size: int }, (p) =>
    db.users(
      ({ name, posts }) => ({
        name,
        posts: posts(({ title, views }) => ({ title, views }), {
          where: ({ title, published }, { and }) =>
            and(title.is(p.title), published.is(true)),
          orderBy: ({ id }) => id.descending,
          limit: p.size,
        }),
      }),
      {
        where: ({ id }) => id.above(1),
        orderBy: ({ id }) => id.ascending,
        limit: 20,
      },
    ),
  );
  const existing = prepare({ title: text, size: int }, (p) =>
    db.users(
      (user) => ({
        name: user.name,
        posts: user.posts(
          (post, { and }) => ({
            title: post.title,
            views: post.views,
          }),
          {
            where: (post, { and }) =>
              and(post.title.is(p.title), post.published.is(true)),
            orderBy: (post, { and }) => post.id.descending,
            limit: p.size,
          },
        ),
      }),
      {
        where: (user) => user.id.above(1),
        orderBy: (user) => user.id.ascending,
        limit: 20,
      },
    ),
  );
  expect(modern.toSQL({ title: "typed", size: 3 })).toEqual(
    existing.toSQL({ title: "typed", size: 3 }),
  );
});

test("reusable shapes, aliases and CTEs accept options without losing selections", () => {
  const card = db.posts.shape(({ title, views }) => ({ title, views }));
  const base = db.posts.as("article")(card, {
    where: ({ views }) => views.above(0n),
  });
  const before = base.toSQL();
  const branch = base(() => ({}), {
    orderBy: ({ id }) => id.descending,
    limit: 3,
  });
  expect(branch.toSQL().sql).toContain('ORDER BY "article"."id" DESC\nLIMIT 3');
  expect(base.toSQL()).toEqual(before);
  const derived = branch.cte("popular")(({ title }) => ({ title }), {
    orderBy: ({ views }) => views.descending,
  });
  expect(derived.toSQL().sql).toContain('ORDER BY "popular"."views" DESC');
  expect(
    db.users(({ posts }) => ({ posts: posts(card, { limit: 2 }) })).toSQL().sql,
  ).toContain("LIMIT 2");
});

test("options of a later call append conditions and ordering; limits and DISTINCT replace", () => {
  const query = db.posts(({ title }) => ({ title }), {
    where: ({ views }) => views.above(0n),
    orderBy: ({ id }) => id.ascending,
    limit: 20,
    distinct: true,
  })({
    where: ({ published }) => published.is(true),
    orderBy: ({ title }) => title.descending,
    limit: () => 3,
    distinct: false,
  });
  const expected = db.posts(({ title }) => ({ title }), {
    where: ({ views, published }) => [views.above(0n), published.is(true)],
    orderBy: ({ id, title }) => [id.ascending, title.descending],
    limit: 3,
  });
  expect(query.toSQL()).toEqual(expected.toSQL());
  expect(() =>
    db.posts(({ title }) => ({ title }), { forShare: true, forUpdate: true }),
  ).toThrow(/choose either/);
});

test("option callbacks share relation bindings and local JOIN tools with the projection", () => {
  let descending: Ordering;
  const query = db.posts(
    ({ title, author }) => ({ title, author: author.name }),
    {
      where: ({ author }, { join }) => join(author).name.is("Ada"),
      orderBy: ({ author }) => (descending = author.name.descending),
    },
  );
  expect(query.toSQL().sql).toContain("JOIN");
  expect(query.toSQL().parameters).toEqual(["Ada"]);
  expect(descending!).toBeDefined();

  let leaked: () => unknown = () => {};

  db.posts(({ title }) => ({ title }), {
    where: ({ author }, { join }) => {
      leaked = () => join(author);

      return author.id.is(1);
    },
  });
  expect(leaked).toThrow(/inside their shape callback/);
});

test("grouping, having, distinct and locks use the existing PostgreSQL plan", () => {
  const grouped = db
    .posts(
      ({ authorId, views }, { sum }) => ({ authorId, total: sum(views) }),
      {
        groupBy: ({ authorId }) => [authorId],
        having: ({ views }, { sum }) => sum(views).above("10"),
        orderBy: ({ authorId }) => authorId.ascending,
        distinct: true,
        offset: 2,
      },
    )
    .toSQL();
  expect(grouped.sql).toContain("SELECT DISTINCT");
  expect(grouped.sql).toContain('GROUP BY "posts"."author_id"');
  expect(grouped.sql).toContain("HAVING");
  expect(grouped.sql).toEndWith("OFFSET 2");
  expect(
    db
      .posts(({ title }) => ({ title }), { forUpdate: { skipLocked: true } })
      .toSQL().sql,
  ).toEndWith("FOR UPDATE SKIP LOCKED");
});

test("invalid options fail before execution and optional controls can be omitted", () => {
  const select = ({ title }: InferSource<typeof db.posts>) => ({ title });

  expect(() => db.posts(select, { unknown: 1 } as never)).toThrow(
    /unknown query option/,
  );
  expect(() => db.posts(select, null as never)).toThrow(
    /options must be an object/,
  );
  expect(() => db.posts(select, { forUpdate: true, forShare: true })).toThrow(
    /choose either/,
  );
  expect(() => db.posts(select, { limit: -1 })).toThrow();
  expect(
    db.posts(select, { where: undefined, limit: undefined }).toSQL(),
  ).toEqual(db.posts(select).toSQL());

  // An ordering is a column with a direction or { field: "asc" }: a bare
  // name, a number or a column alone says so; the first three were a
  // TypeError of JavaScript.
  for (const orderBy of [
    "title",
    ["title"],
    5,
    true,
    () => "title",
    ({ title }: { title: unknown }) => title,
  ]) {
    expect(() => db.posts(select, { orderBy: orderBy as never })).toThrow(
      "symmetria: orderBy() expects ascending or descending expressions",
    );
    expect(() => db.posts(select)({ orderBy: orderBy as never })).toThrow(
      "symmetria: orderBy() expects ascending or descending expressions",
    );
  }

  // A CTE or an alias without its name was one, too.
  for (const named of [
    () => db.posts(select).cte(undefined as never),
    () =>
      db.posts(select).recursive(undefined as never, (self) => self as never),
    () => db.posts(select).as(undefined as never),
    () => db.posts.as(undefined as never),
  ]) {
    expect(named).toThrow(
      "symmetria: the name of a CTE, an alias, a table or a column must be a string, received undefined",
    );
  }

  expect(() => db.posts(select).cte(5 as never)).toThrow("received number");
  expect(() => db.posts.as(null as never)).toThrow("received null");
  expect(() => db.posts(select).cte(["recent"] as never)).toThrow(
    "received object",
  );

  // A String object is the string it holds, as it was before the check; the
  // types take a string only.
  const loose: any = db;
  const titled = ({ title }: { title: unknown }) => ({ title });
  const named = (name: string | String) => [
    loose.posts(select).cte(name)(titled, { limit: 1 }).toSQL(),
    loose.posts(select).as(name)(titled).toSQL(),
    loose.posts.as(name)(titled).toSQL(),
  ];

  expect(named(new String("article"))).toEqual(named("article"));
  expect(named(new String("article"))[2].sql).toBe(
    'SELECT "article"."title" AS "title"\nFROM "posts" AS "article"',
  );
  // Also one made in another realm, which is no instance of this String.
  const foreign = runInContext('new String("article")', createContext({}));

  expect(foreign instanceof String).toBe(false);
  expect(named(foreign)).toEqual(named("article"));

  // And one of a class with a tag or a text of its own: it is named by what
  // it prints, as it was.
  class Tagged extends String {
    get [Symbol.toStringTag]() {
      return "TableName";
    }
  }
  class Shouting extends String {
    override toString() {
      return "shouted";
    }
  }

  expect(named(new Tagged("article"))).toEqual(named("article"));
  expect(named(new Shouting("article"))).toEqual(named("shouted"));

  // Anything else that is no string gets the message, never a TypeError of
  // its own making: an object that only inherits from String, one that
  // calls itself a String, a proxy that refuses to be asked.
  for (const other of [
    Object.create(String.prototype),
    { [Symbol.toStringTag]: "String" },
    new Proxy(
      {},
      {
        get() {
          throw new Error("not for reading");
        },
      },
    ),
  ]) {
    expect(() => loose.posts(select).cte(other)).toThrow(
      "symmetria: the name of a CTE, an alias, a table or a column must be a string, received object",
    );
    expect(() => loose.posts.as(other)).toThrow(
      "symmetria: the name of a CTE, an alias, a table or a column must be a string, received object",
    );
  }
});

// Forms other libraries taught, which would run and answer wrongly.
const library = schema({
  authors: { id: int, name: text, active: bool },
  notes: ({ authors }) => ({
    id: int,
    author: authors,
    title: text,
    views: bigint,
    pinned: bool,
    kind: oneOf("memo", "todo"),
    tags: text.array,
    meta: jsonb<Record<string, unknown>>().nullable,
    at: customType<{ x: number; y: number }>("point", {
      encode: (value) => `(${value.x},${value.y})`,
      decode: (value) => value as { x: number; y: number },
    }).nullable,
    area: customType<Record<string, unknown>>("geometry", {
      base: "geometry",
    }).nullable,
    createdAt: timestamptz,
  }),
});
const whereSql = (where: unknown) => {
  const { sql, parameters } = (
    library.notes as unknown as (
      shape: (note: { id: never }) => object,
      options: object,
    ) => { toSQL: () => { sql: string; parameters: unknown[] } }
  )(({ id }) => ({ id }), { where }).toSQL();

  return { sql: sql.split("\nWHERE ")[1], parameters };
};

test("an operator object in the object form of where is refused with the callback to write", () => {
  const refused = (key: string, shown: string, callback: string) =>
    `symmetria: where: "${key}" is given the operator object { ${shown} }, which is another library's form: the object form of where only compares for equality (${key} = value). Write the condition in a callback: where: ${callback}`;

  // One error for every column type, with the method the operator is here.
  for (const [where, message] of [
    [
      { title: { contains: "x" } },
      refused("title", 'contains: "x"', '({ title }) => title.includes("x")'),
    ],
    [
      { title: { startsWith: "a", mode: "insensitive" } },
      refused(
        "title",
        'startsWith: "a", mode: "insensitive"',
        '({ title }) => title.startsWith("a", { ignoreCase: true })',
      ),
    ],
    [
      { title: { endsWith: "z" } },
      refused("title", 'endsWith: "z"', '({ title }) => title.endsWith("z")'),
    ],
    [
      { title: { equals: "x", mode: "insensitive" } },
      `${refused("title", 'equals: "x", mode: "insensitive"', '({ title }) => title.is("x")')} (mode: "insensitive" is { ignoreCase: true } on includes(), startsWith() and endsWith(); for equality compare title.toLowerCase())`,
    ],
    [
      { title: { not: "x" } },
      refused("title", 'not: "x"', '({ title }) => title.isNot("x")'),
    ],
    [
      { views: { gt: 10 } },
      refused("views", "gt: 10", "({ views }) => views.above(10)"),
    ],
    [
      { views: { gte: 1n, lt: 10 } },
      refused(
        "views",
        "gte: 1n, lt: 10",
        "({ views }) => [views.atLeast(1n), views.below(10)]",
      ),
    ],
    [{ id: { lte: 5 } }, refused("id", "lte: 5", "({ id }) => id.atMost(5)")],
    [
      { id: { in: [1, 2] } },
      refused("id", "in: […]", "({ id }) => id.in([…])"),
    ],
    [
      { id: { notIn: [1, 2] } },
      refused("id", "notIn: […]", "({ id }) => id.notIn([…])"),
    ],
    [
      { pinned: { equals: true } },
      refused("pinned", "equals: true", "({ pinned }) => pinned.is(true)"),
    ],
    [
      { kind: { in: ["memo"] } },
      refused("kind", "in: […]", "({ kind }) => kind.in([…])"),
    ],
    [
      { createdAt: { lt: new Date(0) } },
      refused("createdAt", "lt: …", "({ createdAt }) => createdAt.below(…)"),
    ],
    [
      { tags: { has: "x" } },
      refused("tags", 'has: "x"', '({ tags }) => tags.has("x")'),
    ],
    [
      { tags: { hasSome: ["x"] } },
      refused("tags", "hasSome: […]", "({ tags }) => tags.overlaps([…])"),
    ],
    // Mongo's spelling.
    [
      { views: { $gte: 1, $lt: 9 } },
      refused(
        "views",
        "$gte: 1, $lt: 9",
        "({ views }) => [views.atLeast(1), views.below(9)]",
      ),
    ],
    [
      { title: { $ne: "x" } },
      refused("title", '$ne: "x"', '({ title }) => title.isNot("x")'),
    ],
    [{ id: { $in: [1] } }, refused("id", "$in: […]", "({ id }) => id.in([…])")],
  ] as const) {
    expect(() => whereSql(where)).toThrow(message);
  }

  // The same object in a write's filter and through a relation.
  expect(() =>
    library.notes.delete({ where: { views: { gt: 10 } } as never }),
  ).toThrow(refused("views", "gt: 10", "({ views }) => views.above(10)"));
  expect(() =>
    library.notes.update({ title: "t" }, {
      where: { id: { equals: 1 } },
    } as never),
  ).toThrow(refused("id", "equals: 1", "({ id }) => id.is(1)"));
  expect(() =>
    library.authors(({ id, notes }) => ({
      id,
      notes: notes(({ id }) => ({ id }), {
        where: { title: { contains: "x" } } as never,
      }),
    })),
  ).toThrow(
    refused("title", 'contains: "x"', '({ title }) => title.includes("x")'),
  );

  // A jsonb column is compared with the object it is given, whatever its
  // keys are called: a document may hold "gte", "contains" or "equals".
  const equalsJson = (value: unknown) => ({
    sql: `("notes"."meta" = $1::text::jsonb OR ("notes"."meta" = 'null'::jsonb AND NULL))`,
    parameters: [JSON.stringify(value)],
  });

  for (const document of [
    { theme: "dark" },
    // Keys that are operators of other libraries are keys of a document.
    { gte: 1, lte: 5 },
    { gt: 1 },
    { contains: "x" },
    { equals: 1 },
    { startsWith: "a" },
    { path: ["a", "b"], equals: 1 },
    { mode: "dark" },
    { path: "/home" },
    { not: true },
    { in: [1, 2] },
    { has: "x", like: "y", search: "z", between: [1, 2] },
    // One key that is no operator makes the object a document.
    { gt: 1, color: "red" },
    {},
    [1, 2],
  ]) {
    expect(whereSql({ meta: document })).toEqual(equalsJson(document));
  }

  // On purpose: the callback compares with any object.
  expect(
    whereSql(({ meta }: { meta: { is: (value: unknown) => unknown } }) =>
      meta.is({ contains: "x" }),
    ),
  ).toEqual(equalsJson({ contains: "x" }));

  // A customType() with an encode of its own decides what its values are,
  // and a type the library does not know takes what the driver sends.
  expect(whereSql({ at: { x: 1, y: 2 } })).toEqual({
    sql: `"notes"."at" = $1`,
    parameters: ["(1,2)"],
  });
  expect(whereSql({ at: { gt: 1 } }).sql).toBe(`"notes"."at" = $1`);
  expect(whereSql({ area: { gt: 1 } })).toEqual({
    sql: `"notes"."area" = $1`,
    parameters: [{ gt: 1 }],
  });

  // Values of other columns are untouched: a list for an array column, a
  // Date, null, undefined.
  expect(whereSql({ tags: ["a"], createdAt: new Date(0), title: "t" })).toEqual(
    {
      sql: `"notes"."tags" = $1::text::text[] AND "notes"."created_at" = $2 AND "notes"."title" = $3`,
      parameters: [["a"], "1970-01-01T00:00:00.000Z", "t"],
    },
  );
  expect(whereSql({ meta: null, title: undefined }).sql).toBe(
    `(NULLIF("notes"."meta", 'null'::jsonb)) IS NULL`,
  );
});

test("the keys other libraries combine conditions with name or(), and() and not()", () => {
  for (const key of ["OR", "AND", "NOT", "$or", "$and", "$not", "$nor"]) {
    expect(() => whereSql({ [key]: [{ id: 1 }, { title: "x" }] })).toThrow(
      `symmetria: where: "${key}" is not a column: the object form of where compares columns for equality and has no OR, AND or NOT. Combine conditions in a callback with or(), and() and not(): where: ({ id, title }, { or }) => or(id.is(1), title.is("x")); a list of conditions is AND`,
    );
  }

  expect(() =>
    library.notes.delete({ where: { OR: [{ id: 1 }] } as never }),
  ).toThrow('where: "OR" is not a column');

  // A column of that name is a column.
  const flags = schema({ rows: { id: int, OR: bool, $and: text } });

  expect(flags.rows({ where: { OR: true, $and: "x" } }).toSQL().sql).toEndWith(
    `WHERE "rows"."or" = $1 AND "rows"."$and" = $2`,
  );
});

test("an option of another library names the option it is here", () => {
  const options =
    "; the options are where, orderBy, limit, offset, groupBy, having, distinct, forUpdate, forShare";
  const query = (given: object) => () =>
    (library.notes as unknown as (options: object) => unknown)(given);

  expect(query({ take: 10 })).toThrow(
    `symmetria: unknown query option "take": write limit${options}`,
  );
  expect(query({ skip: 10 })).toThrow(
    `symmetria: unknown query option "skip": write offset${options}`,
  );
  expect(query({ select: { title: true } })).toThrow(
    `symmetria: unknown query option "select": the fields are chosen by the projection, the first argument: db.posts(({ title, author }) => ({ title, author: author.name }), { where: … })${options}`,
  );
  expect(query({ include: { author: true } })).toThrow(
    'symmetria: unknown query option "include": a relation is selected in the projection, the first argument',
  );
  expect(query({ limti: 1 })).toThrow(
    `symmetria: unknown query option "limti"${options}`,
  );
});

test("a condition a filter callback built and did not return is refused", () => {
  const dropped = (where: string, condition: string) =>
    `symmetria: ${where}: the condition ${condition} was built in the callback and is not part of what it returned, so it would filter nothing. JavaScript's && and || keep one of two conditions and drop the other: combine conditions with and(a, b) and or(a, b), or return a list, which is AND, as in ({ id, title }) => [id.is(1), title.is("x")]`;
  const search = "" as string | undefined;
  type Note = InferSource<typeof library.notes>;
  const noted = (where: (note: Note) => unknown) => () =>
    whereSql(where as never);

  // `a && b` is `b` alone: the query would filter by the title only.
  expect(noted((note) => note.id.is(1) && note.title.is("x"))).toThrow(
    dropped("where", "id.is(…)"),
  );
  expect(noted((note) => [note.id.above(1) && note.title.is("x")])).toThrow(
    dropped("where", "id.above(…)"),
  );
  // and() on the left, as a tool and as a member, and a chain over lines.
  expect(
    noted(
      ((note: Note, tools: { and: typeof and }) =>
        tools.and(note.id.is(1), note.pinned.is(true)) &&
        note.title.is("x")) as never,
    ),
  ).toThrow(dropped("where", "and(…)"));
  expect(
    noted(
      (note) => note.id.is(1).and(note.pinned.is(true)) && note.title.is("x"),
    ),
  ).toThrow(dropped("where", "and(…)"));
  expect(
    noted(
      (note) => and(note.id.is(1), note.pinned.is(true)) && note.title.is("x"),
    ),
  ).toThrow(dropped("where", "and(…)"));
  expect(
    noted(
      (note) =>
        // biome-ignore format: the chain is broken on purpose
        note.id
          .is(1) && note.title.is("x"),
    ),
  ).toThrow(dropped("where", "id.is(…)"));
  expect(noted(({ id, title }) => id.is(1) && title.is("x"))).toThrow(
    dropped("where", "id.is(…)"),
  );
  expect(
    noted(function (note) {
      const { id, title } = note;

      return id.is(1) && title.is("x");
    }),
  ).toThrow(dropped("where", "id.is(…)"));
  // A callback in braces that forgot its `return`.
  expect(
    noted((note) => {
      note.id.in([1, 2]);
    }),
  ).toThrow(
    "symmetria: where: the condition id.in(…) was built in the callback, and the callback returns nothing, so it would filter nothing. A callback in braces needs return, ({ id }) => { return id.is(1); }, or no braces: ({ id }) => id.is(1)",
  );
  expect(
    noted((note) => {
      note.id.is(1);
      note.title.is("x");
    }),
  ).toThrow(
    "symmetria: where: the conditions id.is(…) and title.is(…) were built in the callback, and the callback returns nothing, so they would filter nothing",
  );
  // Several, each named.
  expect(
    noted((note) => {
      note.views.between(1n, 5n);
      note.meta.is(null);

      return note.pinned.is(true) && note.title.isNot("x");
    }),
  ).toThrow(
    "symmetria: where: the conditions views.between(…), meta.is(null) and pinned.is(…) were built in the callback and are not part of what it returned, so they would filter nothing",
  );

  // Every callback that returns conditions is checked.
  expect(() =>
    library.notes(({ kind }, { count }) => ({ kind, n: count() }), {
      groupBy: ({ kind }) => [kind],
      having: ({ kind }) => kind.is("memo") && kind.isNot("todo"),
    }),
  ).toThrow(dropped("having", "kind.is(…)"));
  expect(() =>
    library.authors(({ id }) => ({ id }), {
      where: ({ notes }) =>
        notes.some((note) => note.views.above(1n) && note.pinned.is(true)),
    }),
  ).toThrow(dropped("notes.some()", "views.above(…)"));
  expect(() =>
    library.authors(({ id }) => ({ id }), {
      where: ({ notes }) =>
        notes.every((note) => note.views.above(1n) && note.pinned.is(true)),
    }),
  ).toThrow(dropped("notes.every()", "views.above(…)"));
  expect(() =>
    library.notes((note, { innerJoin }) => {
      const author = innerJoin(
        library.authors.as("writer"),
        (writer) => writer.id.is(note.authorId) && writer.active.is(true),
      );

      return { id: note.id, name: author.name };
    }),
  ).toThrow(dropped("the ON callback of a join", "id.is(…)"));
  expect(() =>
    library.notes.delete({
      where: (note) => note.id.is(1) && note.title.is("x"),
    }),
  ).toThrow(dropped("delete() where", "id.is(…)"));
  expect(() =>
    library.notes
      .update({ title: "t" })
      .where((note) => note.id.is(1) && note.title.is("x")),
  ).toThrow(dropped("update() where", "id.is(…)"));
  expect(() =>
    library.authors
      .insert({ id: 1, name: "a", active: true })
      .onConflict("id" as never)
      .doUpdate(
        { name: "b" },
        { where: (author) => author.active.is(true) && author.name.is("a") },
      ),
  ).toThrow(dropped("doUpdate() where", "active.is(…)"));
  expect(() =>
    library.$scope({
      notes: (note) => note.authorId.is(1) && note.pinned.is(false),
    }),
  ).toThrow(dropped('$scope() of "notes"', "authorId.is(…)"));

  // What it leaves alone: every condition that was built is part of the
  // result, of another condition, of a relation's filter or of a template.
  for (const where of [
    (note: Note) => [
      search && note.title.ilike(search),
      note.id.is(1),
      undefined,
      null,
      false,
    ],
    (note: Note) => when(search, (text) => note.title.ilike(text)),
    (note: Note) =>
      and(note.id.is(1), or(note.title.is("x"), not(note.pinned.is(true)))),
    (note: Note) =>
      note.id.is(1).and(note.title.is("x")).or(note.views.above(1n)),
    (note: Note) => sql<boolean>`(${note.id.is(1)}) IS NOT FALSE`,
    (note: Note) => {
      // Built first, used or replaced by a condition that holds it.
      let condition = note.pinned.is(false);

      if (search !== "none") {
        condition = and(condition, note.id.above(1));
      }

      return condition;
    },
    (note: Note) => {
      // One condition used twice.
      const mine = note.authorId.is(1);

      return or(mine, and(mine, note.pinned.is(true)));
    },
    (note: Note) => {
      // A condition of this row inside the filter of a subquery.
      const pinned = note.pinned.is(true);

      return exists(
        library.authors(({ id }) => ({ id }), {
          where: (author) => [author.id.is(note.authorId), pinned],
        }),
      );
    },
    // A boolean column and a template are conditions that nothing builds.
    (note: Note) => note.pinned,
    () => undefined,
    () => [],
  ]) {
    expect(typeof whereSql(where).parameters).toBe("object");
  }

  // A condition that was built and is not returned is no mistake by
  // itself: a callback may build two and return one. Unless its own text
  // has an && with a condition on the left, a ! before a condition, or
  // braces without return, the returned condition is sent, as it always
  // was.
  const admin = true as boolean;
  const written = (source: string) =>
    new Function("admin", "and", `return (${source});`)(admin, and) as (
      note: Note,
    ) => unknown;

  for (const [where, sent] of [
    [
      // A ternary over conditions built beforehand.
      (note: Note) => {
        const titled = note.title.is("a");
        const mine = note.authorId.is(1);

        return admin ? titled : and(titled, mine);
      },
      '"notes"."title" = $1',
    ],
    [
      // An early return.
      (note: Note) => {
        const seen = note.views.above(1n);

        if (admin) {
          return note.title.is("a");
        }

        return seen;
      },
      '"notes"."title" = $1',
    ],
    [
      // A variable that takes another condition.
      (note: Note) => {
        let condition = note.title.is("a");

        if (admin) {
          condition = note.authorId.is(2);
        }

        return condition;
      },
      '"notes"."author_id" = $1',
    ],
    [
      // One filter picked from a map, and one from a list.
      (note: Note) => {
        const filters = {
          titled: note.title.is("a"),
          mine: note.authorId.is(1),
        };

        return filters.titled;
      },
      '"notes"."title" = $1',
    ],
    [
      (note: Note) => [note.authorId.is(1), note.authorId.is(2)][1],
      '"notes"."author_id" = $1',
    ],
    [
      // A condition built for a log line, and one replaced in a try.
      (note: Note) => {
        const logged = note.title.is("a");

        void String(logged);

        return note.views.above(1n);
      },
      '"notes"."views" > $1',
    ],
    [
      (note: Note) => {
        let condition = note.title.is("a");

        try {
          condition = note.views.above(1n);
        } finally {
          void condition;
        }

        return condition;
      },
      '"notes"."views" > $1',
    ],
    [
      // && between plain values, in a string and in a comment.
      (note: Note) => {
        const titled = note.title.is("a");
        const seen = note.views.above(1n);

        void "titled && seen";
        /* note.id.is(1) && note.title.is("x") */
        return admin && search !== "none" ? titled : seen;
      },
      '"notes"."title" = $1',
    ],
    [
      // ! of a plain value beside a condition built beforehand.
      (note: Note) => {
        const mine = note.authorId.is(1);

        return !admin ? mine : undefined;
      },
      undefined,
    ],
    [
      // Braces, and a return on the branch that was not taken.
      (note: Note) => {
        const titled = note.title.is("a");

        if (!admin) {
          return titled;
        }
      },
      undefined,
    ],
    // What a minifier makes of `if (admin) condition = other` and of a
    // list of switched conditions: its && has no condition on the left.
    [
      written(
        'e=>{let c=e.title.is("a");return admin&&(c=e.authorId.is(2)),c}',
      ),
      '"notes"."author_id" = $1',
    ],
    [
      written('e=>[admin&&e.title.is("a"),!admin&&e.pinned.is(!0)]'),
      '"notes"."title" = $1',
    ],
    // Only a call that can be nothing but a condition counts as one: a
    // variable does not (`a && b` of two variables sends `b`, as before),
    // nor a method an ordinary value has too, nor a name an inner function
    // over plain values happens to share.
    [
      written('e=>{const a=e.id.is(1);const b=e.title.is("a");return a&&b}'),
      '"notes"."title" = $1',
    ],
    [
      written(
        'e=>{let scope;if(admin)scope=e.authorId.is(1);const shown=e.title.is("a");const both=scope&&and(scope,shown);return admin?shown:both}',
      ),
      '"notes"."title" = $1',
    ],
    [
      written(
        'e=>{let scope;if(admin)scope=e.authorId.is(1);const shown=e.title.is("a");const other=e.id.above(0);return scope&&shown?and(scope,shown):other}',
      ),
      '("notes"."author_id" = $1 AND "notes"."title" = $2)',
    ],
    [
      written(
        'e=>{const parts=[];let shown=e.title.is("a");if(admin)shown=null;shown&&parts.push(shown);parts.push(e.id.above(0));return parts}',
      ),
      '"notes"."id" > $1',
    ],
    [
      written(
        'e=>{const on=[{enabled:()=>true,name:"x"}].filter(e=>e.enabled()&&e.name);const mine=e.authorId.is(1);const drafts=e.title.is("a");return on.length?drafts:mine}',
      ),
      '"notes"."title" = $1',
    ],
    [
      written(
        'e=>{const long=["sql","bun"].filter(e=>e.trim()&&e.startsWith("s"));const named=e.title.in(long);const all=e.id.above(0);return long.length?named:all}',
      ),
      '"notes"."title" IN ($1)',
    ],
    [
      (note: Note) => note.title.startsWith("a") && note.id.is(1),
      '"notes"."id" = $1',
    ],
    [
      // A bound function has no text to read: nothing is refused.
      ((note: Note) => {
        note.id.is(1);

        return note.title.is("a");
      }).bind(null),
      '"notes"."title" = $1',
    ],
  ] as const) {
    expect(whereSql(where).sql).toBe(sent as string);
  }

  // The same in a write, where the returned condition decides the rows.
  expect(
    library.notes
      .delete({
        where: (note) => {
          const titled = note.title.is("a");
          const mine = note.authorId.is(1);

          return admin ? titled : and(titled, mine);
        },
      })
      .toSQL().sql,
  ).toEndWith('WHERE "notes"."title" = $1');
  expect(
    library.notes
      .update({ title: "t" })
      .where((note) => {
        let condition = note.title.is("a");

        if (admin) {
          condition = note.authorId.is(2);
        }

        return condition;
      })
      .toSQL().sql,
  ).toEndWith('WHERE "notes"."author_id" = $2');
  // The text is evidence only where it names the lost condition itself: a
  // call of that column's key and that method. An object of the
  // application has an is() of its own (a role helper, Express's
  // req.is("json")), and so has an inner function over plain values.
  const user = {
    roles: ["editor"],
    is(role: string) {
      return this.roles.includes(role);
    },
  };
  const request = { is: (kind: string) => kind === "json" };
  const seen = { is: (value: number) => value === 2 };
  const stats = { new: 4, total: 8, count: 0 };
  const application = (source: string) =>
    new Function("user", "req", "seen", "stats", "and", `return (${source});`)(
      user,
      request,
      seen,
      stats,
      and,
    ) as (note: Note) => unknown;

  for (const [where, sent] of [
    [
      // A role helper under &&, beside a condition one branch leaves out.
      'p=>{const own=p.authorId.is(7);const pub=p.pinned.is(true);if(user.is("admin")&&!stats.count)return undefined;return user.is("editor")?pub:and(own,pub)}',
      '"notes"."pinned" = $1',
    ],
    [
      // The same helper under !.
      'p=>{const own=p.authorId.is(7);const pub=p.pinned.is(true);if(!user.is("editor"))return and(own,pub);return pub}',
      '"notes"."pinned" = $1',
    ],
    [
      // The documented flag && condition, with req.is("json") as the flag
      // and a filter picked from a map.
      'p=>{const filters={mine:p.authorId.is(7),drafts:p.title.is("a")};return[filters.mine,req.is("json")&&p.id.above(0)]}',
      '"notes"."author_id" = $1 AND "notes"."id" > $2',
    ],
    [
      // An inner function over plain numbers.
      "p=>{const fresh=[1,2,3].filter(x=>!seen.is(x));const byId=p.id.in(fresh);const all=p.id.above(0);return fresh.length>5?all:byId}",
      '"notes"."id" IN ($1, $2)',
    ],
    [
      // What a minifier makes of `if (user.is("editor")) list.push(own)`.
      'p=>{const own=p.authorId.is(7),pub=p.pinned.is(true),list=[pub];return user.is("author")&&list.push(own),list}',
      '"notes"."pinned" = $1',
    ],
    [
      // A column renamed in a destructuring, as a minifier does: no
      // evidence, and the second condition is sent, as before.
      '({id:i,title:t})=>i.above(1)&&t.is("x")',
      '"notes"."title" = $1',
    ],
    [
      // A division the reader must not take for a regular expression:
      // after it a string would be read as code.
      'p=>{let n=stats.count;const half=n++ / 2 + "a/b";const a=p.title.is("p.title.is(1) && y");const b=p.title.is(half);return stats.total?a:b}',
      '"notes"."title" = $1',
    ],
    [
      'p=>{const share=stats.new / stats.total + "/";const a=p.title.is("!p.title.is(1) ");const b=p.title.is(share);return stats.total?a:b}',
      '"notes"."title" = $1',
    ],
  ] as const) {
    expect([where, whereSql(application(where)).sql]).toEqual([where, sent]);
  }

  // Where the reader cannot tell a division from a regular expression
  // (after a block's brace) it reads nothing at all: no evidence.
  expect(
    whereSql(
      application(
        'p=>{if(stats.total){}\n/x/.test("y");return p.id.is(1)&&p.title.is("x")}',
      ),
    ).sql,
  ).toBe('"notes"."title" = $1');
  // A condition on a selected field, an aggregate, an expression, a
  // relation or a subquery has no column key to name: it is not followed.
  expect(
    library
      .notes(({ kind }, { count }) => ({ kind, n: count() }), {
        groupBy: ({ kind }) => [kind],
        having: (_, { selected }) => selected.n.above(1) && selected.n.below(9),
      })
      .toSQL().sql,
  ).toContain("HAVING");

  // The mistakes are found in minified text and in what a compiler for
  // old browsers makes of a destructured parameter, which keeps the keys.
  expect(noted(written('e=>e.id.is(1)&&e.title.is("x")'))).toThrow(
    dropped("where", "id.is(…)"),
  );
  // The lost condition's own call, with the application's is() beside it.
  expect(
    noted(application('p=>user.is("editor")&&p.id.is(1)&&p.title.is("x")')),
  ).toThrow(dropped("where", "id.is(…)"));
  // A path of a relation is named by its last step, a JSON path by its
  // column.
  expect(
    noted((note) => note.author.name.is("Ada") && note.title.is("x")),
  ).toThrow(dropped("where", "name.is(…)"));
  expect(
    noted(
      (note) =>
        (
          note.meta as unknown as {
            path(key: string): { is(value: number): unknown };
          }
        )
          .path("a")
          .is(1) && note.title.is("x"),
    ),
  ).toThrow("symmetria: where: the condition meta.path(…).is(…) was built");
  expect(
    noted(
      written(
        'function(_ref){var id=_ref.id,title=_ref.title;return id.is(1)&&title.is("x")}',
      ),
    ),
  ).toThrow(dropped("where", "id.is(…)"));

  // A projection, an orderBy and a computed value build no filter: a
  // condition left there belongs to no callback.
  expect(
    library
      .notes(
        (note) => {
          note.id.is(1);

          return {
            id: note.id,
            flagged: sql<boolean>`${note.pinned.is(true)}`,
          };
        },
        {
          where: (note) => note.id.above(0),
          orderBy: (note) => {
            note.id.is(2);

            return note.id.asc;
          },
        },
      )
      .toSQL().parameters,
  ).toEqual([true, 0]);
  // A filter inside a filter collects its own conditions.
  expect(
    library
      .authors(({ id }) => ({ id }), {
        where: ({ notes, active }) => [
          active.is(true),
          notes.some((note) => [note.views.above(1n), note.pinned.is(true)]),
          notes.none(),
        ],
      })
      .toSQL().parameters,
  ).toEqual([true, "1", true]);
  // A write's callbacks other than its filter.
  expect(
    library.notes
      .update((note) => {
        note.id.is(1);

        return { views: note.views.plus(1n) };
      })
      .where((note) => note.id.is(1))
      .returning((note) => {
        note.id.is(2);

        return { id: note.id };
      })
      .toSQL().parameters,
  ).toEqual(["1", 1]);
});

test("a negation written with ! names not() and the opposite comparison", () => {
  type Note = InferSource<typeof library.notes>;
  const noted = (where: (note: Note) => unknown) => () =>
    whereSql(where as never);
  const negated = (where: string, condition: string, opposite?: string) =>
    `symmetria: ${where}: the condition ${condition} was built in the callback and is not part of what it returned, so it would filter nothing. !condition is JavaScript: it is the boolean false, which a filter reads as "no condition here" (what flag && condition gives when the flag is off), never SQL's NOT. Write not(${condition})${opposite ? `, or the opposite comparison, ${opposite}` : ""}; to leave a condition out on purpose write flag && condition or when(value, () => condition)`;

  // `!condition` is `false`, which a filter reads as "nothing to filter
  // by": the query would return every row. It said the && sentence.
  expect(noted((note) => !note.id.is(1))).toThrow(
    negated("where", "id.is(…)", "id.isNot(…)"),
  );
  // In a list too, where false is what a switched-off condition leaves,
  // inside and() and in parentheses.
  expect(noted((note) => [!note.id.is(1), note.title.is("x")])).toThrow(
    negated("where", "id.is(…)", "id.isNot(…)"),
  );
  expect(
    noted((note) => and(!note.id.is(1) as never, note.title.is("x"))),
  ).toThrow(negated("where", "id.is(…)", "id.isNot(…)"));
  expect(
    noted(
      (note) =>
        // biome-ignore format: the parentheses are the case
        !(note.id.is(1)),
    ),
  ).toThrow(negated("where", "id.is(…)", "id.isNot(…)"));
  // Each comparison has its opposite; a condition without one has not().
  for (const [where, condition, opposite] of [
    [(note: Note) => !note.id.isNot(1), "id.isNot(…)", "id.is(…)"],
    [
      (note: Note) => !note.views.above(1n),
      "views.above(…)",
      "views.atMost(…)",
    ],
    [
      (note: Note) => !note.views.atLeast(1n),
      "views.atLeast(…)",
      "views.below(…)",
    ],
    [
      (note: Note) => !note.views.below(1n),
      "views.below(…)",
      "views.atLeast(…)",
    ],
    [
      (note: Note) => !note.views.atMost(1n),
      "views.atMost(…)",
      "views.above(…)",
    ],
    [(note: Note) => !note.id.in([1, 2]), "id.in(…)", "id.notIn(…)"],
    [(note: Note) => !note.id.notIn([1, 2]), "id.notIn(…)", "id.in(…)"],
    [(note: Note) => !note.meta.is(null), "meta.is(null)", "meta.isNot(null)"],
    [
      (note: Note) => !note.meta.isNot(null),
      "meta.isNot(null)",
      "meta.is(null)",
    ],
    [(note: Note) => !note.title.like("a%"), "title.like(…)", undefined],
    [
      (note: Note) => !note.views.between(1n, 5n),
      "views.between(…)",
      undefined,
    ],
    [
      (note: Note) => !and(note.id.is(1), note.title.is("x")),
      "and(…)",
      undefined,
    ],
  ] as const) {
    expect(noted(where)).toThrow(negated("where", condition, opposite));
  }

  // The ! names the condition it stands before, among several lost ones.
  expect(
    noted((note) => {
      note.views.above(1n);

      return !note.id.is(1);
    }),
  ).toThrow(
    'symmetria: where: the conditions views.above(…) and id.is(…) were built in the callback and are not part of what it returned, so they would filter nothing. !condition is JavaScript: it is the boolean false, which a filter reads as "no condition here" (what flag && condition gives when the flag is off), never SQL\'s NOT. Write not(id.is(…)), or the opposite comparison, id.isNot(…);',
  );
  // A subquery and a relation have no column key to name: not followed.
  expect(() =>
    library.authors(({ id }) => ({ id }), {
      where: ({ notes }, { exists }) =>
        [
          !exists(
            library.notes(({ id }) => ({ id }), {
              where: (note) => note.id.in([1]),
            }),
          ),
          !notes.some(),
        ] as never,
    }),
  ).not.toThrow();
  // Every callback that returns conditions says it.
  expect(() =>
    library.notes.delete({ where: (note) => !note.id.is(1) as never }),
  ).toThrow(negated("delete() where", "id.is(…)", "id.isNot(…)"));
  expect(() =>
    library.notes
      .update({ title: "t" })
      .where((note) => !note.id.is(1) as never),
  ).toThrow(negated("update() where", "id.is(…)", "id.isNot(…)"));
  expect(() =>
    library.authors(({ id }) => ({ id }), {
      where: ({ notes }) =>
        notes.some((note) => !note.pinned.is(true) as never),
    }),
  ).toThrow(negated("notes.some()", "pinned.is(…)", "pinned.isNot(…)"));
  expect(() =>
    library.$scope({ notes: (note) => !note.authorId.is(1) as never }),
  ).toThrow(
    negated('$scope() of "notes"', "authorId.is(…)", "authorId.isNot(…)"),
  );
  expect(() =>
    library.notes(({ kind }, { count }) => ({ kind, n: count() }), {
      groupBy: ({ kind }) => [kind],
      having: ({ kind }) => !kind.is("memo") as never,
    }),
  ).toThrow(negated("having", "kind.is(…)", "kind.isNot(…)"));

  // A boolean where a condition is expected says what a boolean is: `true`
  // is refused, and so is a boolean given to not(), and() and or().
  const boolean = (value: boolean) =>
    `symmetria: expected a SQL predicate, such as column.is(value): received ${value}. A JavaScript boolean builds no SQL: ===, !== and ! compare and negate in JavaScript, so write column.is(value), column.isNot(value) and not(condition). In a list of conditions false is skipped ("no condition here", which flag && condition gives when the flag is off) and true is refused; to apply a condition only when a value is present write when(value, () => condition) or value && condition`;

  expect(noted(() => true)).toThrow(boolean(true));
  expect(noted((note) => [note.id.is(1), true])).toThrow(boolean(true));
  expect(noted((note) => not(!note.pinned as never))).toThrow(boolean(false));
  expect(noted(() => not(true as never))).toThrow(boolean(true));
  // Anything else that is no condition keeps the short sentence.
  expect(noted(() => 5)).toThrow(
    /^symmetria: expected a SQL predicate, such as column\.is\(value\)$/,
  );

  // What it leaves alone: the forms the message names, and false where it
  // stands for a condition that was switched off.
  const off = false as boolean;
  const search = "" as string | undefined;
  // A callback given as its exact text: a transpiler may fold a variable
  // that is used once into the expression.
  const spelled = (source: string) =>
    new Function("terms", `return (${source});`)(["sql"]) as (
      note: Note,
    ) => unknown;

  expect(whereSql((note: Note) => not(note.id.is(1))).sql).toBe(
    'NOT ("notes"."id" = $1)',
  );
  expect(whereSql((note: Note) => note.id.isNot(1)).sql).toBe(
    '"notes"."id" <> $1',
  );
  expect(whereSql((note: Note) => not(note.pinned)).sql).toBe(
    'NOT ("notes"."pinned" = $1)',
  );

  for (const where of [
    () => false,
    (note: Note) => off && note.id.is(1),
    (note: Note) => search && note.title.ilike(search),
    (note: Note) => [off && note.id.is(1), search && note.title.is("x"), false],
    (note: Note) => when(search, (text) => note.title.ilike(text)),
    // `!` of a plain value, as a switch.
    (note: Note) => [!off && note.id.is(1)],
    (note: Note) => (!search ? note.pinned.is(true) : undefined),
    // Only what the text makes certain is refused. A method that a string,
    // an array or a Set has too is not: `!title.startsWith("a")` on a
    // column reads like `!term.startsWith("-")` on a string, and a relation's
    // some() like an array's. A variable is not followed either: one that
    // holds an optional condition is tested for presence like any value.
    (note: Note) => !note.title.startsWith("a"),
    (note: Note) => !note.tags.has("x"),
    spelled("e=>{const first=e.id.is(1);return !first}"),
    spelled(
      'e=>{let scope;if(terms.length)scope=e.authorId.is(1);const shown=e.pinned.is(true);if(!scope)return shown;return terms.every(e=>!e.startsWith("-"))?scope:shown}',
    ),
    // `!` of a plain value beside a condition that one branch leaves out,
    // and of a call that builds no condition.
    (note: Note) => {
      const pinned = note.pinned.is(true);

      return !off ? pinned : false;
    },
    (note: Note) => {
      const pinned = note.pinned.is(true);

      if (![1, 2].includes(3)) {
        return undefined;
      }

      return pinned;
    },
  ]) {
    expect(typeof whereSql(where).parameters).toBe("object");
  }

  expect(whereSql(() => false).sql).toBeUndefined();
  expect(
    whereSql((note: Note) => [off && note.id.is(1), note.title.is("x")]).sql,
  ).toBe('"notes"."title" = $1');
  expect(whereSql((note: Note) => [!off && note.id.is(1)]).sql).toBe(
    '"notes"."id" = $1',
  );
});

test("an ordering without a direction, or nested as another library nests it, names the form", () => {
  const expected =
    "symmetria: orderBy() expects ascending or descending expressions";
  const ordered = (orderBy: unknown) => () =>
    (library.notes as unknown as (options: object) => { toSQL(): unknown })({
      orderBy,
    }).toSQL();
  type Note = InferSource<typeof library.notes>;

  // A column alone: SQL would sort it ascending, and other builders take
  // it; here an ordering always says its direction.
  expect(ordered(({ id }: Note) => id)).toThrow(
    `${expected}: "notes.id" has no direction. Write id.ascending or id.descending (.asc and .desc are the same), or the object form, orderBy: { id: "asc" }`,
  );
  expect(ordered(({ id, title }: Note) => [id.descending, title])).toThrow(
    `${expected}: "notes.title" has no direction. Write title.ascending or title.descending (.asc and .desc are the same), or the object form, orderBy: { title: "asc" }`,
  );
  expect(ordered(({ author }: Note) => author.name)).toThrow(
    `${expected}: "authors.name" has no direction. Write name.ascending or name.descending (.asc and .desc are the same), or the object form, orderBy: { name: "asc" }`,
  );
  expect(ordered(({ title }: Note) => title.toLowerCase())).toThrow(
    `${expected}: this expression has no direction. Write expression.ascending or expression.descending (.asc and .desc are the same)`,
  );
  // A column's name as a string.
  expect(ordered("title")).toThrow(
    `${expected}: "title" is a string. Write orderBy: { title: "asc" }, or a callback, orderBy: ({ title }) => title.ascending`,
  );
  expect(ordered(["title"])).toThrow(`${expected}: "title" is a string`);
  expect(ordered(5)).toThrow(
    `${expected}, such as orderBy: ({ id }) => id.descending or orderBy: { id: "desc" }`,
  );

  // Prisma's nested object: a relation's column, a count, sort with nulls.
  const nested = (key: string, given: string, callback: string) =>
    `symmetria: orderBy: "${key}" is given ${given}, which is another library's form: the object form of orderBy takes a direction for a column or a selected field, { id: "desc" }. Sort by a relation's column in a callback: orderBy: ${callback}`;

  expect(ordered({ author: { name: "asc" } })).toThrow(
    nested("author", '{"name":"asc"}', "({ author }) => author.name.ascending"),
  );
  expect(ordered({ author: { name: "desc" } })).toThrow(
    "({ author }) => author.name.descending",
  );
  expect(() =>
    (library.authors as unknown as (options: object) => unknown)({
      orderBy: { notes: { _count: "desc" } },
    }),
  ).toThrow(
    nested(
      "notes",
      '{"_count":"desc"}',
      "({ notes }) => notes.count().descending",
    ),
  );
  expect(ordered({ title: { sort: "asc", nulls: "last" } })).toThrow(
    nested(
      "title",
      '{"sort":"asc","nulls":"last"}',
      "({ title }) => title.ascending.nullsLast",
    ),
  );
  // A relation given a direction keeps its own sentence, now with the callback.
  expect(ordered({ author: "asc" })).toThrow(
    'symmetria: orderBy: "author" is a relation; the object form takes columns, use a callback for relation paths: orderBy: ({ author }) => author.<column>.ascending',
  );

  // What it leaves alone: the forms the messages name.
  const sorted = (orderBy: unknown) =>
    (
      library.notes as unknown as (options: object) => {
        toSQL(): { sql: string };
      }
    )({ orderBy })
      .toSQL()
      .sql.split("\nORDER BY ")[1];

  expect(sorted(({ id }: Note) => id.ascending)).toBe('"notes"."id" ASC');
  expect(sorted(({ id }: Note) => id.asc)).toBe('"notes"."id" ASC');
  expect(sorted(({ id }: Note) => id.desc)).toBe('"notes"."id" DESC');
  expect(sorted({ id: "asc" })).toBe('"notes"."id" ASC');
  expect(sorted([{ id: "desc" }, { title: "asc" }])).toBe(
    '"notes"."id" DESC, "notes"."title" ASC',
  );
  expect(sorted(({ author }: Note) => author.name.ascending)).toBe(
    '"author"."name" ASC',
  );
  expect(sorted(({ title }: Note) => title.ascending.nullsLast)).toBe(
    '"notes"."title" ASC NULLS LAST',
  );
  expect(
    (
      library.authors as unknown as (options: object) => {
        toSQL(): { sql: string };
      }
    )({
      orderBy: ({ notes }: InferSource<typeof library.authors>) =>
        notes.count().descending,
    })
      .toSQL()
      .sql.includes("ORDER BY"),
  ).toBe(true);
  expect(sorted(undefined)).toBeUndefined();
});

test("in() and notIn() given their values as arguments name the list", () => {
  type Note = InferSource<typeof library.notes>;
  const noted = (where: (note: Note) => unknown) => () =>
    whereSql(where as never);
  type Variadic = {
    in: (...values: unknown[]) => never;
    notIn: (...values: unknown[]) => never;
  };
  const loose = (column: unknown) => column as Variadic;
  const other = (method: string) =>
    `A single-column subquery is the other thing ${method}() takes`;

  // SQL's IN (1, 2), and the variadic form of other builders: the second
  // value was dropped without a word, and the first was "not a number".
  expect(noted(({ id }) => loose(id).in(1, 2))).toThrow(
    `symmetria: in() takes one list: write in([1, 2]), not in(1, 2). ${other("in")}`,
  );
  expect(noted(({ title }) => loose(title).notIn("a", "b"))).toThrow(
    `symmetria: notIn() takes one list: write notIn(["a", "b"]), not notIn("a", "b"). ${other("notIn")}`,
  );
  expect(noted(({ views }) => loose(views).in(1n, 2n, 3n))).toThrow(
    "symmetria: in() takes one list: write in([1n, 2n, 3n]), not in(1n, 2n, 3n)",
  );
  // One value alone is a list of one, or is().
  expect(noted(({ id }) => loose(id).in(5))).toThrow(
    `symmetria: in() takes one list: write in([5]), not in(5); for one value is(5) says the same. ${other("in")}`,
  );
  expect(noted(({ title }) => loose(title).notIn("a"))).toThrow(
    'symmetria: notIn() takes one list: write notIn(["a"]), not notIn("a"); for one value isNot("a") says the same',
  );
  // What follows the values is none of them.
  expect(noted(({ id }) => loose(id).in(1, 2, undefined))).toThrow(
    "symmetria: in() takes one list: write in([1, 2]), not in(1, 2).",
  );

  // What it leaves alone: a list, an empty list, a subquery, and the
  // messages in() had for what is neither.
  expect(whereSql(({ id }: Note) => id.in([1, 2])).sql).toBe(
    '"notes"."id" IN ($1, $2)',
  );
  expect(whereSql(({ id }: Note) => id.notIn([1, 2])).sql).toBe(
    '"notes"."id" NOT IN ($1, $2)',
  );
  expect(whereSql(({ id }: Note) => id.in([])).sql).toBe("FALSE");
  // A list is the list, whatever comes after it: map() passes an index and
  // the array, and it was never an error.
  expect(
    whereSql(({ id }: Note) =>
      or(
        ...[[1, 2], [3]].map(id.in as unknown as (list: number[]) => never, id),
      ),
    ).parameters,
  ).toEqual([1, 2, 3]);
  expect(whereSql(({ id }: Note) => loose(id).in([1, 2], 3)).sql).toBe(
    '"notes"."id" IN ($1, $2)',
  );
  expect(
    whereSql(({ tags }: Note) => tags.in([["a"], ["b"]])).parameters,
  ).toEqual([["a"], ["b"]]);
  expect(
    whereSql(({ authorId }: Note) =>
      authorId.in(library.authors(({ id }) => ({ id }))),
    ).sql,
  ).toBe(
    '"notes"."author_id" IN (SELECT "authors"."id" AS "id"\nFROM "authors")',
  );
  expect(noted(({ id }) => loose(id).in(undefined))).toThrow(
    /^symmetria: in\(\) takes an array of values or a single-column subquery/,
  );
  expect(noted(({ id }) => loose(id).in(id))).toThrow(
    "in() takes an array of values or a single-column subquery, not a column, expression or prepared parameter",
  );
});

test("exists() of a query without fields says which fields to select", () => {
  type Author = InferSource<typeof library.authors>;
  const filtered = (where: (author: Author) => unknown) => () =>
    (library.authors as unknown as (options: object) => { toSQL(): unknown })({
      where,
    }).toSQL();
  const fields =
    "symmetria: a subquery requires selected fields: write db.notes(({ id }) => ({ id }), { where: … }), not db.notes({ where: … }); one field for in() and scalar()";

  // The type error was the whole schema; at run time it said "a subquery
  // requires selected fields" and no more.
  expect(
    filtered((author) =>
      exists(
        library.notes({
          where: (note) => note.authorId.is(author.id),
        }) as never,
      ),
    ),
  ).toThrow(fields);
  expect(filtered(() => exists(library.notes as never))).toThrow(fields);
  expect(
    filtered((author) =>
      author.id.in(library.notes({ where: { pinned: true } }) as never),
    ),
  ).toThrow(fields);
  // What is no query at all was a TypeError of JavaScript.
  for (const value of [5, "notes", null, undefined, {}, () => 1]) {
    expect(filtered(() => exists(value as never))).toThrow(
      "symmetria: a subquery requires selected fields: write db.posts(({ id }) => ({ id }), { where: … }), not db.posts({ where: … })",
    );
  }

  // The form it names.
  expect(
    library
      .authors(({ id }) => ({ id }), {
        where: (author) =>
          exists(
            library.notes(({ id }) => ({ id }), {
              where: (note) => note.authorId.is(author.id),
            }),
          ),
      })
      .toSQL().sql,
  ).toEndWith(
    'WHERE EXISTS (SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE "notes"."author_id" = "authors"."id")',
  );
});

/**
 * What the repository's compiler says about a module, each error with the
 * lines that explain it. The file is written below `.build/`, inside the
 * repository, where the compiler finds its type packages.
 */
const compilerErrors = async (source: string): Promise<string[]> => {
  const directory = resolve(`.build/query-options-typecheck-${randomUUID()}`);

  await mkdir(directory, { recursive: true });

  try {
    await writeFile(join(directory, "module.ts"), source);
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: { noEmit: true },
        include: ["module.ts"],
        exclude: [],
      }),
    );

    const child = Bun.spawn(
      [resolve("node_modules/.bin/tsc"), "-p", directory, "--pretty", "false"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [output, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    // An error starts at a line that names the file; its explanation is indented.
    return `${output}${errors}`
      .trim()
      .split(/\n(?=\S)/)
      .filter(Boolean);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("the compiler names a mistake inside the options of a call without fields", async () => {
  // TypeScript 7 explains a call that no signature takes by the last
  // signature that takes that many arguments. While that was the fields
  // callback, a wrong key or value inside `where` was reported as "'where'
  // does not exist" in the callback's type, and the key was not named.
  const source = `
import { schema, table, one, many, int, text, oneOf } from ${JSON.stringify(resolve("packages/runtime/src/index.ts"))};

const shops = table({ id: int.auto, name: text, products: many, orders: many });
const products = table({ id: int.auto, shop: one(shops.products), title: text, items: many });
const orders = table({
  id: int.auto,
  shop: one(shops.orders),
  status: oneOf("cart", "paid").default("cart"),
  items: many,
});
const items = table({ id: int.auto, order: one(orders.items), product: one(products.items), quantity: int });
const db = schema({ shops, products, orders, items });

/* 1 */ db.products({ where: { shopID: 3 } });
/* 2 */ db.orders({ where: { status: "payed" } });
/* 3 */ db.products({ where: { shopId: "3" } });
/* 4 */ db.products({ where: { shopID: 3 } }).count();
/* 5 */ db.orders(({ id, items }) => ({ id, items: items({ where: { quantty: 1 } }) }));
/* 6 */ db.orders(({ id, items }) => ({ id, sold: items({ where: { quantty: 1 } }).count() }));
/* 7 */ db.products(({ id }) => ({ id, total: 5 }));
/* 8 */ db.products(({ id }) => ({ id }), { where: { shopID: 3 } });

// Valid calls of every form still type-check, and helper types read the pair.
db.products({ where: { shopId: 3 } }).count();
db.orders(({ id, items }) => ({ id, sold: items({ where: { quantity: 1 } }).count() }));
db.products(({ id, title }) => ({ id, title }), { where: { shopId: 3 }, limit: 1 });
const options: Parameters<typeof db.products>[1] = { limit: 1 };
db.products(({ id }) => ({ id }), options);
`;
  const errors = await compilerErrors(source);
  /** The errors reported on the line of the module marked with this number. */
  const of = (mark: number) => {
    const line =
      source.split("\n").findIndex((text) => text.startsWith(`/* ${mark} */`)) +
      1;

    return errors.filter(
      (error) => /^[^(]*\((\d+),/.exec(error)?.[1] === String(line),
    );
  };
  const [name, label, value, counted, nested, nestedCount, fields, both] = [
    1, 2, 3, 4, 5, 6, 7, 8,
  ].map(of);

  expect(errors).toHaveLength(8);
  expect(name).toHaveLength(1);
  expect(name![0]).toContain("'shopID' does not exist");
  expect(label![0]).toContain('"payed"');
  expect(value![0]).toContain("Types of property 'shopId' are incompatible");
  // One error, not a second one about count() on a failed call.
  expect(counted).toHaveLength(1);
  expect(counted![0]).toContain("'shopID' does not exist");
  expect(nested![0]).toContain("'quantty' does not exist");
  expect(nestedCount).toHaveLength(1);
  expect(nestedCount![0]).toContain("'quantty' does not exist");
  // A mistake inside the fields callback still names its field.
  expect(fields![0]).toContain("total");
  expect(both![0]).toContain("'shopID' does not exist");

  for (const error of [name, label, value, counted, nested, nestedCount]) {
    expect(error![0]).not.toContain("'where' does not exist");
  }
}, 30_000);
