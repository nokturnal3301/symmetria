import {
  schema,
  table,
  int,
  text,
  bool,
  bigint,
  prepare,
  type QueryOptions,
  type QueryColumn,
} from "../../../packages/runtime/src";

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

const users = table({ id: int.auto, name: text, email: text.unique });
const posts = table({
  id: int.auto,
  author: users,
  title: text,
  views: bigint.default(0n),
  published: bool.default(false),
});
const db = schema({ users, posts });
const authors = db.users(
  ({ name, posts }) => ({
    name,
    posts: posts(({ title, views }) => ({ title, views }), {
      where: ({ published }) => published.is(true),
      orderBy: ({ id }) => id.descending,
      limit: 3,
    }),
  }),
  { orderBy: ({ id }) => id.ascending, limit: 20 },
);
type Authors = Expect<
  Equal<
    Awaited<typeof authors>,
    { name: string; posts: { title: string; views: bigint }[] }[]
  >
>;
const card = db.posts.shape(({ title, views }) => ({ title, views }));
const shaped = db.posts(card, {
  where: ({ views }) => views.above(0n),
  limit: 3,
});
type Shaped = Expect<
  Equal<Awaited<typeof shaped>, { title: string; views: bigint }[]>
>;
const nestedShape = db.users(({ posts }) => ({
  posts: posts(card, { limit: 3 }),
}));
type Nested = Expect<
  Equal<
    Awaited<typeof nestedShape>,
    { posts: { title: string; views: bigint }[] }[]
  >
>;
const prepared = prepare({ size: int, name: text }, (p) =>
  db.users(({ name }) => ({ name }), {
    where: ({ name }) => name.is(p.name),
    limit: p.size,
  }),
);
const derived = shaped.cte("popular")(({ title }) => ({ title }), {
  orderBy: ({ views }) => views.descending,
});
type Derived = Expect<Equal<Awaited<typeof derived>, { title: string }[]>>;
db.posts(({ title }) => ({ title }), {
  where: undefined,
  limit: undefined,
  having: () => undefined,
});
const options: QueryOptions<{ id: QueryColumn<number, "id"> }, {}> = {
  orderBy: ({ id }) => id.ascending,
};
db.users(({ name }) => ({ name }), options);
db.users(({ posts }) => {
  const filtered = posts(() => ({}), {
    where: ({ published }) => published.is(true),
  });
  filtered.some();
  const limited = posts(() => ({}), { limit: 3 });
  // @ts-expect-error quantifiers cannot follow relation pagination
  limited.some();
  // @ts-expect-error relation options reject unknown keys
  posts(({ title }) => ({ title }), { wat: 1 });

  return { total: limited.count() };
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error unknown option name
  $limit: 3,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error source columns are typed
  orderBy: ({ missing }) => missing.descending,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error ordering requires a direction
  orderBy: ({ id }) => id,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error limits are numeric
  limit: "3",
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error option callbacks are synchronous
  where: async ({ id }) => id.is(1),
});

// JavaScript operators on columns build no SQL. The types refuse the ones
// they can tell from a condition; `a && b` between two conditions has the
// type of `b`, and is refused when the query is built.
const search = "" as string | undefined;
const draftsOnly = false as boolean;
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error === compares two JavaScript values: id.is(1)
  where: ({ id }) => id === 1,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error !== too: id.isNot(1)
  where: ({ id }) => id !== 1,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error > is no operator of a column: views.above(10n)
  where: ({ views }) => views > 10n,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error ! of a column is the boolean false: not(published)
  where: ({ published }) => !published,
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error a boolean is no condition, inside a list either
  where: ({ id }) => [id === 1],
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error a condition && a boolean is a boolean
  where: ({ id }) => id.is(1) && draftsOnly,
});
// @ts-expect-error + is no operator of a column: views.plus(views)
db.posts(({ views }) => ({ total: views + views }));
// @ts-expect-error a template string is a string, not a field: title.concat("!")
db.posts(({ title }) => ({ shout: `${title}!` }));
db.posts.delete({
  // @ts-expect-error === in a write's filter
  where: ({ id }) => id === 1,
});
db.posts.update({ title: "t" }).where(
  // @ts-expect-error ! in a write's filter
  ({ published }) => !published,
);
db.$scope({
  // @ts-expect-error > in a scope
  posts: ({ views }) => views > 10n,
});
// What stays valid: a skipped entry of a list, a condition or nothing, and
// a boolean column, which is a condition by itself.
db.posts(({ title }) => ({ title }), {
  where: ({ title, published, id }) => [
    search && title.ilike(search),
    draftsOnly && published.is(false),
    search ? id.above(1) : undefined,
    null,
    false,
  ],
});
db.posts(({ title }) => ({ title }), {
  where: ({ title }) => (search ? title.ilike(search) : undefined),
});
db.posts(({ title }) => ({ title }), { where: ({ published }) => published });
db.posts.delete({ where: ({ published, id }) => [published, id.above(1)] });

// The forms of other libraries that are refused when the query is built
// are type errors first.
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error ! of a condition is the boolean false: not(id.is(1)) or id.isNot(1)
  where: ({ id }) => !id.is(1),
});
db.posts.delete({
  // @ts-expect-error ! of a condition in a write's filter
  where: ({ id }) => !id.is(1),
});
db.posts(({ title }) => ({ title }), {
  // In a list `!condition` has the type of a condition that was switched
  // off (false), so only the run time can refuse it; it does.
  where: ({ id, title }) => [draftsOnly && id.is(1), title.is("x")],
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error in() takes one list: id.in([1, 2])
  where: ({ id }) => id.in(1, 2),
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error a value alone is no list: id.in([1]) or id.is(1)
  where: ({ id }) => id.notIn(1),
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error a relation's column is sorted in a callback: ({ author }) => author.name.ascending
  orderBy: { author: { name: "asc" } },
});
db.posts(({ title }) => ({ title }), {
  // @ts-expect-error a column's name alone is no ordering: { title: "asc" }
  orderBy: "title",
});
db.users(({ name }) => ({ name }), {
  where: ({ id: user }, { exists }) =>
    // @ts-expect-error a subquery needs selected fields: db.posts(({ id }) => ({ id }), { where })
    exists(db.posts({ where: ({ authorId }) => authorId.is(user) })),
});
db.users(({ name }) => ({ name }), {
  // @ts-expect-error a table is no subquery
  where: (_, { notExists }) => notExists(db.posts),
});
{
  // @ts-expect-error a table awaited as it is has no rows: await db.posts({ … })
  (await db.posts).map((post) => post.title);
  // @ts-expect-error a query is not its rows before it is awaited
  db.posts({ where: { id: 1 } }).map((post) => post.title);
  // @ts-expect-error nor a list to iterate
  for (const post of db.posts({ where: { id: 1 } })) void post;
}
// What stays valid: the forms those messages name.
db.posts(({ title }) => ({ title }), {
  where: ({ id, published }, { not }) => [
    not(id.is(1)),
    id.isNot(1),
    not(published),
  ],
  orderBy: ({ author }) => author.name.ascending,
});
db.posts(({ title }) => ({ title }), {
  where: ({ id }) => [id.in([1, 2]), id.notIn([3])],
  orderBy: [{ title: "asc" }, { id: "desc" }],
});
db.users(({ name }) => ({ name }), {
  where: ({ id: user }, { exists, notExists }) => [
    exists(
      db.posts(({ id }) => ({ id }), {
        where: ({ authorId }) => authorId.is(user),
      }),
    ),
    notExists(db.posts.as("other")(({ id }) => ({ id }))),
  ],
});
{
  const rows = await db.posts({ where: { id: 1 } });
  const titles: string[] = rows.map((post) => post.title);

  for (const post of await db.posts({ limit: 1 })) void [post.title, titles];
}

export type QueryOptionsContracts =
  | Authors
  | Shaped
  | Nested
  | Derived
  | typeof prepared;
