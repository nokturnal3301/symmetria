// Compile-only API contracts: bun run test:types.
import {
  junction,
  schema,
  table,
  int,
  text,
  bigint,
  timestamptz,
  customType,
  sql,
  prepare,
  type Decimal,
} from "../../../packages/runtime/src";

type Equal<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Assert<Condition extends true> = Condition;

const users = table({
  id: int.auto,
  name: text,
  nickname: text.nullable,
}).computed((users) => ({ upperName: sql<string>`upper(${users.name})` }));
const posts = table({
  id: int.auto,
  author: users,
  title: text,
  createdAt: timestamptz,
  views: bigint,
});
const database = schema({ users, posts });
{
  const query = database.users((users) => ({
    id: users.id,
    name: users.name,
    upperName: users.upperName,
  }));
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof query.execute>>,
      { id: number; name: string; upperName: string }[]
    >
  >;
  const aliased = database.posts.as("articles")((articles, { join }) => {
    const author = join(articles.author);

    return { title: articles.title, id: articles.id };
  });
  type Aliased = Assert<
    Equal<
      Awaited<ReturnType<typeof aliased.execute>>,
      { title: string; id: number }[]
    >
  >;
  const narrowed = database.users((users, { whereNotNull }) => {
    const nickname = whereNotNull(users.nickname);

    return { nickname };
  });
  type Narrowed = Assert<
    Equal<Awaited<ReturnType<typeof narrowed.execute>>, { nickname: string }[]>
  >;
  const derived = query.as("people")((people) => ({
    upperName: people.upperName,
  }));
  type Derived = Assert<
    Equal<Awaited<ReturnType<typeof derived.execute>>, { upperName: string }[]>
  >;
  const related = database.users((users) => ({
    posts: users.posts(
      (posts) => ({
        title: posts.title,
        views: posts.views,
      }),
      { orderBy: (posts) => posts.id.descending, limit: 2 },
    ),
  }));
  type Related = Assert<
    Equal<
      Awaited<ReturnType<typeof related.execute>>,
      { posts: { title: string; views: bigint }[] }[]
    >
  >;
  const tree = schema({
    nodes: ({ nodes }) => ({
      id: int,
      title: text,
      parent: nodes.nullable.inverse("children"),
    }),
  });
  const selfJoin = tree.nodes.as("root")((root, { join }) => {
    const parent = join(root.parent);

    return { title: root.title };
  });
  type SelfJoin = Assert<
    Equal<Awaited<ReturnType<typeof selfJoin.execute>>, { title: string }[]>
  >;
  // A controls-only query reads the table's own columns.
  database.users({ where: (users) => users.id.above(0) }).execute();
  // @ts-expect-error no unknown column names
  database.users((users) => ({ missing: users.missing }));

  {
    database.posts((posts, { join }) => {
      const author = join(posts.author);

      // @ts-expect-error columns belong to their source, not a joined table
      return { name: posts.name };
    });
    database.users((users) => ({
      // @ts-expect-error related selection checks target column names
      posts: users.posts((posts) => ({ missing: posts.missing })),
    }));
  }
}

// A relation returned by its name is the related row: an object or null for a
// to-one relation, a list for a to-many one, as its own-columns shape is.
{
  type User = {
    id: number;
    name: string;
    nickname: string | null;
    upperName: string;
  };
  type Post = {
    id: number;
    authorId: number;
    title: string;
    createdAt: Date;
    views: bigint;
  };
  const named = database.posts((post) => ({
    title: post.title,
    author: post.author,
  }));
  type Named = Assert<
    Equal<Awaited<typeof named>, { title: string; author: User | null }[]>
  >;
  const explicit = database.posts((post) => ({
    title: post.title,
    author: post.author((_, { row }) => row),
  }));
  type Explicit = Assert<
    Equal<Awaited<typeof named>, Awaited<typeof explicit>>
  >;
  const lists = database.users(({ name, posts }) => ({
    name,
    posts,
    recent: posts({ where: ({ id }) => id.above(1), limit: 2 }),
    nested: posts(({ title, author }) => ({ title, author })),
    group: { posts },
  }));
  type Lists = Assert<
    Equal<
      Awaited<typeof lists>,
      {
        name: string;
        posts: Post[];
        recent: Post[];
        nested: { title: string; author: User | null }[];
        group: { posts: Post[] };
      }[]
    >
  >;
  const card = database.posts.shape(({ title, author }, { row }) => ({
    ...row,
    title,
    author,
  }));
  const viaShape = database.posts(card, { limit: 1 });
  type ViaShape = Assert<
    Equal<Awaited<typeof viaShape>, (Post & { author: User | null })[]>
  >;
  const one = database.users.get(1, ({ posts }) => ({ posts }));
  type One = Assert<Equal<Awaited<typeof one>, { posts: Post[] }>>;

  // A nested result is no field to order or group by.
  database.posts(({ title, author }) => ({ title, author }), {
    // @ts-expect-error a relation's row is not a scalar field
    orderBy: (_, { selected }) => selected.author.asc,
  });
  // A source is not a field list: JavaScript copies its columns only.
  // @ts-expect-error the source itself would promise every relation
  database.posts((post) => post);
  // @ts-expect-error a spread of the source as well; the row tool holds the columns
  database.posts((post) => ({ ...post }));
  database.users(({ posts }) => ({
    // @ts-expect-error inside a relation too
    posts: posts((post) => post),
  }));
  // @ts-expect-error and in a reusable shape
  database.posts.shape((post) => post);
  // A table without relations has nothing more to promise.
  const plain = schema({ notes: { id: int.auto, title: text } });
  const whole = plain.notes((note) => note);
  type Whole = Assert<
    Equal<Awaited<typeof whole>, { id: number; title: string }[]>
  >;
  // RETURNING reads the written row alone.
  database.posts
    .update({ title: "t" })
    .all()
    // @ts-expect-error a write returns no relation
    .returning((post) => ({ title: post.title, author: post.author }));
}

// A function left uncalled is refused in a sentence: on its field by
// TypeScript 7, on the call by TypeScript 5, so each call is one line here.
{
  // @ts-expect-error a relation's method needs its call: posts.count()
  database.users(({ posts }) => ({ total: posts.count }));
  // @ts-expect-error a tool needs its call: count()
  database.users((_, { count }) => ({ total: count }));
  // @ts-expect-error a column's method needs its call
  database.users(({ name }) => ({ shout: name.toUpperCase }));
  // @ts-expect-error an aggregate needs its column: posts.sum.views
  database.users(({ posts }) => ({ views: posts.sum }));
  // @ts-expect-error a callback is no field
  database.users(({ name }) => ({ later: () => name }));
  database.users(({ name, posts }) => ({
    name,
    // @ts-expect-error a to-many relation has no column paths
    first: posts.title,
  }));
  // Called, each of them is a field.
  const called = database.users(({ name, posts }, { count }) => ({
    name: name.toUpperCase(),
    total: posts.count(),
    views: posts.sum.views,
    rows: count().over(),
  }));
  type Called = Assert<
    Equal<
      Awaited<typeof called>,
      { name: string; total: number; views: Decimal | null; rows: number }[]
    >
  >;
}

{
  const query = database.users.byId(7);
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof query.one>>,
      { id: number; name: string; nickname: string | null; upperName: string }
    >
  >;
  const prepared = prepare({ identifier: int }, (parameters) =>
    database.users.byId(parameters.identifier)((users) => ({
      name: users.name,
    })),
  );
  type PreparedLookup = Assert<
    Equal<Awaited<ReturnType<typeof prepared.execute>>, { name: string }[]>
  >;

  {
    // @ts-expect-error primary key is numeric
    database.users.byId("7");
    // @ts-expect-error primary keys cannot be null
    database.users.byId(null);
  }
}

{
  const identifier = customType<string>("text", {
    encode: (value) => value.toLowerCase(),
    decode: (value) => String(value).toUpperCase(),
  });
  const keyed = schema({
    countries: { code: identifier.primaryKey, label: text },
    memberships: table({ tenantId: int, personId: int, role: text }).primaryKey(
      (membership) => [membership.tenantId, membership.personId],
    ),
    tags: { id: int },
    posts: { id: int },
    postTags: ({ tags, posts }) => junction({ tag: tags, post: posts }),
    events: { description: text },
  });
  keyed.countries.byId("FR");
  const query = keyed.memberships.byId({ tenantId: 2, personId: 4 })(
    (memberships) => ({ role: memberships.role }),
  );
  type CompositeLookup = Assert<
    Equal<Awaited<ReturnType<typeof query.execute>>, { role: string }[]>
  >;
  keyed.postTags.byId({ tagId: 2, postId: 4 });
  // @ts-expect-error keyless tables cannot use byId
  keyed.events.byId(1);
  // @ts-expect-error composite keys need every component
  keyed.memberships.byId({ tenantId: 2 });
  // @ts-expect-error extra components are rejected
  keyed.memberships.byId({ tenantId: 2, personId: 4, role: "admin" });

  {
    // @ts-expect-error named text primary key
    keyed.countries.byId(1);
    // @ts-expect-error composite key component types are checked
    keyed.memberships.byId({ tenantId: "2", personId: 4 });
  }
}
