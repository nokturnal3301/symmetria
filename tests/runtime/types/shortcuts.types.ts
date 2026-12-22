// Compile-only API contracts: bun run test:types.
import {
  schema,
  table,
  int,
  bigint,
  text,
  bool,
  index,
  sum,
  count,
  maximum,
  sql,
  one,
  many,
  jsonb,
  defaultValue,
  type Decimal,
  type InferInsert,
  type InferUpdate,
} from "../../../packages/runtime/src";

type AreEqual<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Expect<Condition extends true> = Condition;

const users = table({ id: int.auto, name: text, active: bool.default(true) });
const posts = table({
  id: int.auto,
  title: text,
  author: users,
  views: bigint.default(0n),
});
const logs = table({ line: text });
const model = schema({ users, posts, logs });

{
  const caught = await model
    .users((user) => ({ id: user.id }))
    .catch(() => "failed" as const);
  type Caught = Expect<AreEqual<typeof caught, { id: number }[] | "failed">>;
  const written = await model.users
    .insert({ name: "Ada" })
    .returning((user) => [user.id])
    .catch(() => null);
  type Written = Expect<AreEqual<typeof written, { id: number } | null>>;
  const settled = await model.users
    .delete()
    .all()
    .finally(() => {});
  type Settled = Expect<AreEqual<typeof settled, { affectedRows: number }>>;
  const nested = await model.posts
    .insert({ title: "x", author: { create: { name: "Ada" } } })
    .catch(() => undefined);
  type Nested = Expect<
    AreEqual<typeof nested, { affectedRows: number } | undefined>
  >;
}

{
  const user = await model.users.get(1);
  type User = Expect<
    AreEqual<typeof user, { id: number; name: string; active: boolean }>
  >;
  const maybe = await model.users.find(1);
  type Maybe = Expect<
    AreEqual<typeof maybe, { id: number; name: string; active: boolean } | null>
  >;
  const card = await model.posts.find(1, (post) => ({
    title: post.title,
    author: post.author.name,
  }));
  type Card = Expect<
    AreEqual<typeof card, { title: string; author: string } | null>
  >;
  // @ts-expect-error the key is a number
  model.users.get("1");
  // @ts-expect-error a table without a primary key has no get()
  model.logs.get(1);
}

{
  const accounts = table({
    id: int.auto,
    email: text.unique,
    tenant: text,
    handle: text,
  }).indexes((account) => ({
    identity: index(account.tenant, account.handle).unique,
  }));
  const lines = table({ line: text.unique });
  const keyed = schema({ accounts, lines });

  const account = await keyed.accounts.get({ email: "ada@x.test" });
  type Account = Expect<
    AreEqual<
      typeof account,
      { id: number; email: string; tenant: string; handle: string }
    >
  >;
  const card = await keyed.accounts.find(
    { tenant: "team", handle: "ada" },
    (found) => ({ id: found.id }),
  );
  type Card = Expect<AreEqual<typeof card, { id: number } | null>>;
  await keyed.accounts.find({ id: 1 });
  // A table without a primary key is read by its unique column.
  const line = await keyed.lines.find({ line: "started" });
  type Line = Expect<AreEqual<typeof line, { line: string } | null>>;
  // @ts-expect-error the email is text
  keyed.accounts.get({ email: 1 });
  // @ts-expect-error half of a composite key
  keyed.accounts.get({ tenant: "team" });
  // @ts-expect-error not a key
  keyed.accounts.get({ handle: "ada" });
  // @ts-expect-error without a primary key there is no bare value
  keyed.lines.get("started");
  // A unique index on a descending column is a key like any other.
  const ordered = table({ id: int.auto, tenant: text, slug: text }).indexes(
    (row) => ({
      slug: index(row.slug.desc).unique,
      mixed: index(row.tenant, sql<string>`lower(${row.slug})`.desc).unique,
    }),
  );
  const orderedKeys = schema({ ordered });
  const bySlug = await orderedKeys.ordered.find({ slug: "a" });
  type BySlug = Expect<
    AreEqual<typeof bySlug, { id: number; tenant: string; slug: string } | null>
  >;
  // @ts-expect-error an index with an expression key is no key of columns
  orderedKeys.ordered.find({ tenant: "t" });
  // A unique index declared in the schema options is a key of its table.
  const wide = schema(
    {
      handles: table({ id: int.auto, tenant: text, cover: text, low: text }),
      others: table({ id: int.auto, tenant: text }),
    },
    {
      indexes: ({ handles }) => ({
        handles_wide: index(handles.tenant, handles.cover).unique,
        handles_low: index(handles.low),
      }),
    },
  );
  const byCover = await wide.handles.find({ tenant: "t", cover: "c" });
  type ByCover = Expect<
    AreEqual<
      typeof byCover,
      { id: number; tenant: string; cover: string; low: string } | null
    >
  >;
  wide.handles.by.handles_wide({ tenant: "t", cover: "c" });
  // @ts-expect-error not unique
  wide.handles.find({ low: "x" });
  // @ts-expect-error the index belongs to another table
  wide.others.find({ tenant: "t", cover: "c" });
  // @ts-expect-error two keys at once name none
  keyed.accounts.get({ id: 1, email: "ada@x.test" });
  // @ts-expect-error a column beside the key
  keyed.accounts.get({ tenant: "team", handle: "ada", email: "ada@x.test" });
}

{
  const running = await model.posts((post) => ({
    views: sum(post.views).over({ orderBy: post.id.asc }),
    seen: count().over({ partitionBy: [post.authorId] }),
    top: maximum(post.views).over(),
    plain: sum(post.views),
  }));
  type Running = Expect<
    AreEqual<
      typeof running,
      {
        views: Decimal | null;
        seen: number;
        top: bigint | null;
        plain: Decimal | null;
      }[]
    >
  >;
  model.posts((post) => ({ id: post.id }), {
    orderBy: (post) => [{ id: "descending", title: "ascending" }, post.id.desc],
  });
}

{
  const totals = await model.posts.aggregate((post, { count, sum }) => ({
    posts: count(),
    views: sum(post.views),
  }));
  type Totals = Expect<
    AreEqual<typeof totals, { posts: number; views: Decimal | null }>
  >;
}

{
  const filtered = await model.posts({ where: { title: "x", authorId: 1 } });
  type Filtered = Expect<
    AreEqual<
      typeof filtered,
      { id: number; title: string; authorId: number; views: bigint }[]
    >
  >;
  const first = await model
    .users({ limit: 1 })({ where: { id: 1 } })
    .first();
  type First = Expect<
    AreEqual<typeof first, { id: number; name: string; active: boolean } | null>
  >;
  const ranked = model
    .posts((post) => ({
      id: post.id,
      views: post.views,
      author: { name: post.author.name },
    }))
    .cte("ranked");
  const top = await ranked({ where: (post) => post.views.above(1n) });
  type Top = Expect<
    AreEqual<
      typeof top,
      { id: number; views: bigint; author: { name: string } }[]
    >
  >;
  // @ts-expect-error a bare CTE is not a query
  ranked.execute();
  model.posts((post) => ({ id: post.id }), {
    where: { views: 1n, title: undefined },
    orderBy: { id: "desc", title: "asc" },
  });
  model.users((user) => ({ id: user.id }), {
    where: (user) => [
      user.posts.some((post) => [post.views.above(1n), undefined]),
      user.posts.none((post) => [post.title.is("x")]),
      user.posts.every((post) => [post.views.above(1n)]),
    ],
  });
  model.posts((post) => ({ id: post.id }), {
    // @ts-expect-error no such column
    where: { titel: "x" },
  });
  model.posts((post) => ({ id: post.id }), {
    // @ts-expect-error the title is text
    where: { title: 1 },
  });
  model.posts((post) => ({ id: post.id }), {
    // @ts-expect-error a relation is not a column
    where: { author: 1 },
  });
  model.posts((post) => ({ id: post.id }), {
    // @ts-expect-error a direction is "asc" or "desc"
    orderBy: { id: "up" },
  });
  model.users((user) => ({ name: user.name, written: user.posts.count() }), {
    orderBy: [{ written: "desc" }, { id: "asc" }],
    having: (_user, { selected }) => selected.written.above(1),
  });
  model.users((user) => ({ name: user.name }), {
    orderBy: (user, { selected }) => [
      selected.name.ascending,
      user.id.descending,
    ],
  });
  model.users((user) => ({ name: user.name }), {
    // @ts-expect-error where has no selected fields
    where: (user, { selected }) => selected.name.is("x"),
  });
  // @ts-expect-error a bare table does not execute
  model.users.execute();
}

{
  // Every object inherits `constructor`, `toString` and the other members of
  // Object.prototype. Columns, relations and JSON keys with those names leave
  // the object forms as they are for objects that do not name them.
  const teams = table({ id: int.auto, name: text, toString: many });
  const results = table({
    id: int.auto,
    constructor: text,
    valueOf: one(teams.toString),
    points: int,
    hasOwnProperty: text.nullable,
    toLocaleString: text.default("en"),
    isPrototypeOf: int.nullable,
    propertyIsEnumerable: bool.default(false),
    meta: jsonb<{ driver: string; constructor: string }>().nullable,
  });
  const racing = schema({ teams, results });

  racing.results({ where: { points: 25 } });
  racing.results({ where: () => ({ points: 25 }) });
  racing.results({ where: { constructor: "Ferrari", hasOwnProperty: null } });
  racing.results({ orderBy: { id: "asc" } });
  racing.results({ orderBy: [{ constructor: "desc" }, { id: "asc" }] });
  racing.results.update({ points: 18 }, { where: { id: 1 } });
  racing.results.update({ constructor: "McLaren", toLocaleString: "de" }).all();
  racing.results.update({ toLocaleString: defaultValue }).all();
  racing.results.byId(1).update({ points: 18 });
  racing.results.find({ id: 1 });
  racing.results.get({ id: 1 });
  racing.results.delete({ where: { points: 0 } });
  racing.teams((team) => ({
    wins: team.toString({ where: { points: 25 } }).count(),
  }));
  racing
    .results((result) => ({ id: result.id, constructor: result.constructor }))
    .cte("named")({ orderBy: { id: "asc" } });
  // Inserts leave out the optional ones, flat and nested.
  racing.results.insert({ constructor: "Ferrari", valueOfId: 1, points: 25 });
  racing.results.insert({
    constructor: "Ferrari",
    valueOfId: 1,
    points: 25,
    toLocaleString: defaultValue,
    isPrototypeOf: undefined,
  });
  racing.results.insert({
    constructor: "Ferrari",
    valueOf: { connect: 1 },
    points: 25,
    hasOwnProperty: "x",
  });
  racing.results
    .insert({ constructor: "Ferrari", valueOfId: 1, points: 25 })
    .onConflict("id")
    .doUpdate({ points: 26 });
  racing.results.upsert(
    { constructor: "Ferrari", valueOfId: 1, points: 25 },
    { by: "id" },
  );
  racing.teams.insert({ name: "Ferrari" });
  racing.teams.insert({
    name: "Ferrari",
    toString: { create: [{ constructor: "Ferrari", points: 25 }] },
  });
  const typed: InferInsert<typeof racing.results> = {
    constructor: "Ferrari",
    valueOfId: 1,
    points: 25,
  };
  const patch: InferUpdate<typeof racing.results> = { points: 1 };
  void typed;
  void patch;
  racing.results({ where: (result) => result.meta.contains({ driver: "x" }) });

  // What the object forms refuse stays refused for such a table. Each call is
  // on one line: TypeScript 5 and 6 report an unknown key of an options-only
  // call on the table's name, TypeScript 7 on the key.
  // @ts-expect-error no such column
  racing.results({ where: { point: 25 } });
  racing.results({
    // @ts-expect-error the points are a number
    where: { points: "25" },
  });
  racing.results({
    // @ts-expect-error the constructor is text
    where: { constructor: 5 },
  });
  // @ts-expect-error a relation is not a column
  racing.results({ where: { valueOf: 1 } });
  racing.results({
    // @ts-expect-error a direction is "asc" or "desc"
    orderBy: { constructor: "up" },
  });
  // @ts-expect-error the constructor is text
  racing.results.update({ constructor: 5 }).all();
  // @ts-expect-error no such column
  racing.results.update({ point: 1 }).all();
  // @ts-expect-error a required column has no default
  racing.results.update({ constructor: defaultValue }).all();
  // @ts-expect-error a column beside the key
  racing.results.find({ id: 1, points: 25 });
  // @ts-expect-error also one named like an inherited member
  racing.results.find({ id: 1, constructor: "Ferrari" });
  // @ts-expect-error the required constructor is missing
  racing.results.insert({ valueOfId: 1, points: 25 });
  racing.results.insert({
    constructor: "Ferrari",
    valueOfId: 1,
    points: 25,
    // @ts-expect-error an optional column keeps its type
    hasOwnProperty: 5,
  });
  racing.teams.insert({
    name: "Ferrari",
    // @ts-expect-error a nested row needs its required columns too
    toString: { create: [{ points: 25 }] },
  });
  // @ts-expect-error a relation takes connect, create or connectOrCreate
  racing.results.insert({ constructor: "Ferrari", valueOf: 1, points: 25 });
  racing.results({
    // @ts-expect-error the JSON key is text
    where: (result) => result.meta.contains({ constructor: 5 }),
  });
}

{
  // Forms of other libraries on a write: type errors first, and messages
  // with the form to write when they run.
  const authors = table({
    id: int.auto,
    email: text.unique,
    name: text,
    posts: many,
  });
  const tags = table({ id: int.auto, label: text.unique, posts: many });
  const articles = table({
    id: int.auto,
    title: text,
    author: one(authors.posts),
    tags: many(tags.posts),
  });
  const press = schema({ authors, tags, articles });

  // @ts-expect-error a relation takes no bare key: authorId: 1 or author: { connect: 1 }
  press.articles.insert({ title: "t", author: 1 });
  press.articles.insert({
    title: "t",
    authorId: 1,
    // @ts-expect-error nor a list of keys: tags: { connect: [1, 2] }
    tags: [1, 2],
  });
  press.articles.insert({
    title: "t",
    author: {
      connectOrCreate: {
        // @ts-expect-error connectOrCreate takes the row itself, not { where, create }
        where: { email: "a@b.c" },
        create: { email: "a@b.c", name: "A" },
      },
    },
  });
  press.articles.insert({
    title: "t",
    authorId: 1,
    tags: {
      // @ts-expect-error in a list either
      connectOrCreate: [{ where: { label: "sql" }, create: { label: "sql" } }],
    },
  });
  // @ts-expect-error an update takes the table's own columns: authorId: 2
  press.articles.update({ author: 2 }, { where: { id: 1 } });
  // @ts-expect-error Drizzle's spelling: .onConflict("email").doNothing()
  press.authors.insert({ email: "a@b.c", name: "A" }).onConflictDoNothing();
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    // @ts-expect-error Drizzle's spelling: .onConflict("email").doUpdate({ name: "New" })
    .onConflictDoUpdate({ target: "email", set: { name: "New" } });
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    // @ts-expect-error Kysely's callback: the conflict key is a string
    .onConflict((conflict: unknown) => conflict);
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    .onConflict("email")
    // @ts-expect-error Knex's merge(): .doUpdate({ name: "New" })
    .merge();
  await press.$transaction(async (tx) => {
    // @ts-expect-error a transaction rolls back when its callback throws
    await tx.rollback();
    // @ts-expect-error and commits when it returns
    await tx.commit();
  });

  // The forms the messages name.
  press.articles.insert({ title: "t", authorId: 1 });
  press.articles.insert({ title: "t", author: { connect: 1 } });
  press.articles.insert({
    title: "t",
    author: { connectOrCreate: { email: "a@b.c", name: "A" } },
    tags: { connectOrCreate: [{ label: "sql" }], connect: [1, 2] },
  });
  press.articles.update({ authorId: 2 }, { where: { id: 1 } });
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    .onConflict("email")
    .doNothing();
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    .onConflict("email")
    .doUpdate({ name: "New" });
  press.authors
    .insert({ email: "a@b.c", name: "A" })
    .onConflict("email")
    .doUpdate("name");
  press.authors.upsert({ email: "a@b.c", name: "A" }, { by: "email" });
  const done: string = await press.$transaction(async (tx) => {
    await tx.authors.insert({ email: "a@b.c", name: "A" });

    if (Math.random() > 2) {
      throw new Error("undo");
    }

    return "done";
  });
  void done;
}

{
  const whole = await model.posts((post, { row }) => ({
    ...row,
    author: post.author.name,
  }));
  type Whole = Expect<
    AreEqual<
      typeof whole,
      {
        id: number;
        title: string;
        authorId: number;
        views: bigint;
        author: string;
      }[]
    >
  >;
  const nested = await model.users((user) => ({
    posts: user.posts((_post, { row }) => ({ ...row })),
  }));
  type Nested = Expect<
    AreEqual<
      typeof nested,
      {
        posts: { id: number; title: string; authorId: number; views: bigint }[];
      }[]
    >
  >;
}

model.posts((post) => ({ id: post.id }), {
  where: (post) =>
    post.views.above(1).and(post.title.is("a").or(post.id.is(2))),
});

{
  model.posts.update({ title: "x" }, { where: { id: 1 } });
  model.posts.update(
    { title: "x" },
    { where: (post) => post.author.name.is("Ada") },
  );
  model.posts.delete({ where: (post) => [post.id.is(1), post.views.above(2)] });
  model.posts.byId(1).delete({ where: { title: "x" } });
  // @ts-expect-error no such column
  model.posts.delete({ where: { titel: "x" } });
  // @ts-expect-error where is the only option
  model.posts.delete({ limit: 1 });

  const upserted = await model.users
    .upsert({ name: "Ada" }, { by: "id", update: ["name"] })
    .returning("id", "name");
  type Upserted = Expect<
    AreEqual<typeof upserted, { id: number; name: string }>
  >;
  const many = await model.users.upsert([{ name: "Ada" }], { by: ["id"] });
  type Many = Expect<AreEqual<typeof many, { affectedRows: number }>>;
  // @ts-expect-error the key is required
  model.users.upsert({ name: "Ada" }, {});
  // @ts-expect-error not a column
  model.users.upsert({ name: "Ada" }, { by: "nmae" });

  const whole = await model.users.byId(1).update({ name: "B" }).returning();
  type Whole = Expect<
    AreEqual<typeof whole, { id: number; name: string; active: boolean }[]>
  >;
  const nested = await model.posts
    .insert({ title: "x", author: { create: { name: "Ada" } } })
    .returning("id");
  type NestedId = Expect<AreEqual<typeof nested, { id: number }>>;
  // @ts-expect-error not a column
  model.users.delete().all().returning("nmae");
}

{
  const [user, titles, total] = await model.$batch((db) => [
    db.users.get(1),
    db.posts((post) => ({ title: post.title })),
    db.posts.count(),
  ]);
  type User = Expect<
    AreEqual<typeof user, { id: number; name: string; active: boolean }>
  >;
  type Titles = Expect<AreEqual<typeof titles, { title: string }[]>>;
  type Total = Expect<AreEqual<typeof total, number>>;

  const page = await model.$batch((db) => ({
    author: db.users.find(1, (found) => ({ name: found.name })),
    drafts: db.posts({ where: { title: "x" } }).exists(),
  }));
  type Page = Expect<
    AreEqual<typeof page, { author: { name: string } | null; drafts: boolean }>
  >;

  await model.$transaction((transaction) =>
    transaction.$batch((db) => [db.users.count()]),
  );

  // The batch's handle offers reads; writes and transactions are refused,
  // and it still fits a helper that takes the database.
  const firstUser = (db: typeof model) => db.users.find(1);
  await model.$batch((db) => [
    firstUser(db),
    db.users.byId(1),
    db.$scope({ users: (user) => user.active.is(true) }).users.count(),
    // @ts-expect-error a write is not a read
    db.users.insert({ name: "Ada" }),
    // @ts-expect-error a write is not a read
    db.users.delete().all(),
    // @ts-expect-error a transaction is not a read
    db.$transaction(async () => 1),
  ]);
}
