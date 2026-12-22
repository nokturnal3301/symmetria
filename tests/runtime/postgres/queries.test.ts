import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  junction,
  link,
  schema,
  table,
  self,
  one,
  maybe,
  many,
  index,
  int,
  text,
  bigint,
  bool,
  numeric,
  jsonb,
  timestamptz,
  oneOf,
  customType,
  count,
  sum,
  average,
  minimum,
  maximum,
  exists,
  notExists,
  not,
  sql,
  coalesce,
  createDatabase,
} from "../../../packages/runtime/src";
import { aliasNaming } from "../../../packages/runtime/src/query/compile/aliases";
import {
  postgres,
  searchPathURL,
  testDatabase,
  testStringMode,
} from "../../support/postgres";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("PostgreSQL through Bun SQL", () => {
  const namespace = `symmetria_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const driver = postgres({ url: searchPathURL(namespace), max: 1 });
  let queryCount = 0;
  const model = schema(
    {
      users: {
        id: int.auto,
        name: text.unique,
        balance: numeric(30, 2).default("0"),
        visits: int.default(0),
        active: bool.default(true),
        role: oneOf("admin", "member").default("member"),
      },
      profiles: ({ users }) => ({
        id: int.auto,
        user: users.unique.inverse("profile"),
        bio: text.nullable,
      }),
      posts: ({ users }) => ({
        id: int.auto,
        title: text,
        author: users,
        editor: users.nullable.inverse("edited"),
        views: bigint.default(0n),
        metadata: jsonb<{ tags: string[] }>().nullable,
        createdAt: timestamptz.now,
      }),
      tags: {
        id: int.auto,
        name: text.unique,
      },
      postTags: ({ posts, tags }) => junction({ post: posts, tag: tags }),
      categories: ({ categories }) => ({
        id: int.auto,
        name: text,
        parent: categories.nullable.inverse("children"),
      }),
      wallets: {
        id: int.auto,
        amount: customType<{ cents: bigint }>("bigint", {
          encode: (value) => value.cents.toString(),
          decode: (value) => ({ cents: BigInt(value as string | bigint) }),
        }),
      },
    },
    {
      executor: async (query) => {
        queryCount += 1;

        return driver.execute(query);
      },
    },
  );

  const run = async (statement: string) =>
    driver.execute({ sql: statement, parameters: [] });

  beforeAll(async () => {
    await run(`CREATE SCHEMA "${namespace}"`);

    for (const statement of [
      "CREATE TYPE user_role AS ENUM ('admin', 'member')",
      "CREATE TABLE users (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text UNIQUE NOT NULL, balance numeric(30,2) NOT NULL DEFAULT 0, visits integer NOT NULL DEFAULT 0, active boolean NOT NULL DEFAULT true, role user_role NOT NULL DEFAULT 'member')",
      "CREATE TABLE profiles (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id integer UNIQUE NOT NULL REFERENCES users(id), bio text)",
      "CREATE TABLE posts (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, title text NOT NULL, author_id integer NOT NULL REFERENCES users(id), editor_id integer REFERENCES users(id), views bigint NOT NULL DEFAULT 0, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now())",
      "CREATE TABLE tags (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text UNIQUE NOT NULL)",
      "CREATE TABLE post_tags (post_id integer REFERENCES posts(id), tag_id integer REFERENCES tags(id), PRIMARY KEY (post_id, tag_id))",
      "CREATE TABLE categories (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, parent_id integer REFERENCES categories(id))",
      "CREATE TABLE wallets (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, amount bigint NOT NULL)",
    ]) {
      await run(statement);
    }
  });

  beforeEach(async () => {
    await run(
      "TRUNCATE users, profiles, posts, tags, post_tags, categories, wallets RESTART IDENTITY CASCADE",
    );
    await model.users
      .insert([
        { name: "Ada", role: "admin", balance: "12345678901234567890.12" },
        { name: "Grace" },
        { name: "Nobody" },
      ])
      .execute();
    await model.posts
      .insert([
        {
          title: "SQL first",
          authorId: 3,
          editorId: 2,
          views: 9007199254740993n,
          metadata: { tags: ["sql"] },
          createdAt: new Date("2026-01-01T12:00:00.000Z"),
        },
        { title: "TypeScript", authorId: 1, views: 5n },
      ])
      .execute();
    await model.profiles.insert({ userId: 1, bio: "Engineer" }).execute();
    await model.tags
      .insert([{ name: "sql" }, { name: "typescript" }])
      .execute();
    await model.postTags
      .insert([
        { postId: 1, tagId: 1 },
        { postId: 1, tagId: 2 },
      ])
      .execute();
    queryCount = 0;
  });

  afterAll(async () => {
    try {
      await run(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    } finally {
      await driver.close();
    }
  });

  test("INSERT/SELECT round-trip bigint, decimal, JSON, enum, timestamp and nullable joins", async () => {
    const rows = await model
      .posts(
        (posts, { leftJoin }) => {
          const author = leftJoin(posts.author);
          const editor = leftJoin(posts.editor);

          return {
            title: posts.title,
            views: posts.views,
            metadata: posts.metadata,
            createdAt: posts.createdAt,
            balance: author.balance,
            role: author.role,
            editorName: editor.name,
          };
        },
        { orderBy: (posts, { leftJoin }) => posts.id.ascending },
      )
      .execute();
    expect(rows[0]).toEqual({
      title: "SQL first",
      views: 9007199254740993n,
      metadata: { tags: ["sql"] },
      createdAt: new Date("2026-01-01T12:00:00.000Z"),
      balance: "0.00",
      role: "member",
      editorName: "Grace",
    });
    expect(rows[1]?.editorName).toBeNull();
    expect(rows[1]?.metadata).toBeNull();
    expect(
      await model.wallets
        .insert({ amount: { cents: 9007199254740993n } })
        .returning((wallets) => [wallets.amount])
        .execute(),
    ).toEqual({ amount: { cents: 9007199254740993n } });
  });

  test("terminal JSON and intermediate JSONB preserve nested codecs, empty collections and optional rows", async () => {
    const query = model.users(
      (users) => ({
        id: users.id,
        details: { name: users.name, balance: users.balance },
        profile: users.profile((profile) => ({ bio: profile.bio })),
        posts: users.posts(
          (posts) => ({
            title: posts.title,
            views: posts.views,
            createdAt: posts.createdAt,
            metadata: posts.metadata,
            tags: posts.tags(
              (tags) => ({
                name: tags.name,
              }),
              { orderBy: (tags) => tags.id.ascending },
            ),
          }),
          { orderBy: (posts) => posts.id.ascending },
        ),
      }),
      { orderBy: (users) => users.id.ascending },
    );
    const rows = await query.execute();
    expect(rows[0]?.details.balance).toBe("12345678901234567890.12");
    expect(rows[0]?.profile).toEqual({ bio: "Engineer" });
    expect(rows[0]?.posts[0]?.metadata).toBeNull();
    expect(rows[1]?.posts).toEqual([]);
    expect(rows[1]?.profile).toBeNull();
    expect(rows[2]?.posts[0]).toEqual({
      title: "SQL first",
      views: 9007199254740993n,
      createdAt: new Date("2026-01-01T12:00:00.000Z"),
      metadata: { tags: ["sql"] },
      tags: [{ name: "sql" }, { name: "typescript" }],
    });
    expect(await query.prepare().execute()).toEqual(rows);
    expect(await query({ distinct: true }).execute()).toEqual(rows);
    expect(
      await query({
        groupBy: (users) => [users.id],
        having: (users) => count().above(0),
      }).execute(),
    ).toEqual(rows);
    expect(
      await model.wallets
        .insert({ amount: { cents: 9007199254740993n } })
        .returning((wallets) => ({ details: { amount: wallets.amount } }))
        .execute(),
    ).toEqual({ details: { amount: { cents: 9007199254740993n } } });
  });

  test("derived and CTE JSON projections remain usable by JSONB operators", async () => {
    const selection = model.users((users) => ({
      name: users.name,
      posts: users.posts(
        (posts) => ({
          title: posts.title,
          views: posts.views,
        }),
        { orderBy: (posts) => posts.id.ascending },
      ),
    }));

    for (const source of [selection.as("authors"), selection.cte("authors")]) {
      const query = source(
        (authors) => ({
          name: authors.name,
          posts: authors.posts,
        }),
        { where: (authors) => authors.posts.path(0, "title").is("SQL first") },
      );
      expect(await query.execute()).toEqual([
        {
          name: "Nobody",
          posts: [{ title: "SQL first", views: 9007199254740993n }],
        },
      ]);
    }
  });

  test("UPDATE, DELETE, UPSERT and RETURNING report actual affected rows", async () => {
    expect(
      await model.users
        .update((users) => ({ visits: users.visits.plus(2) }))
        .where((users) => users.name.is("Ada"))
        .execute(),
    ).toEqual({ affectedRows: 1 });
    expect(
      await model.users
        .insert({ name: "Ada" })
        .onConflict("name")
        .doUpdate((users, excluded) => ({
          name: excluded.name,
          visits: users.visits.plus(3),
        }))
        .returning((users) => [users.visits])
        .execute(),
    ).toEqual({ visits: 5 });
    expect(
      await model.users
        .insert({ name: "Ada" })
        .onConflict()
        .doNothing()
        .execute(),
    ).toEqual({ affectedRows: 0 });
    expect(
      await model.posts
        .delete()
        .where((posts) => posts.id.is(2))
        .returning((posts) => [posts.title])
        .execute(),
    ).toEqual([{ title: "TypeScript" }]);
    expect(
      await model.users
        .delete()
        .where((users) => users.name.is("missing"))
        .execute(),
    ).toEqual({ affectedRows: 0 });
    await model.users.insert({ name: "Temporary" }).execute();
    expect(
      await model.users
        .delete()
        .where((users) => users.name.is("Temporary"))
        .execute(),
    ).toEqual({ affectedRows: 1 });
    await expect(
      model.users.insert({ name: "Ada" }).execute(),
    ).rejects.toThrow();
  });

  test("JSON objects, arrays and scalar values round-trip without double encoding", async () => {
    const partialModel = schema(
      { posts: { id: int.auto, metadata: jsonb<unknown>().nullable } },
      { driver },
    );

    for (const metadata of [
      { key: "value" },
      ["one", 2],
      "text",
      42,
      true,
      null,
    ]) {
      const rows = await partialModel.posts
        .update({ metadata })
        .where((posts) => posts.id.is(1))
        .returning((posts) => [posts.metadata])
        .execute();
      expect(rows).toEqual([{ metadata }]);
    }
  });

  test("GROUP BY, HAVING and aggregate decoding match PostgreSQL semantics", async () => {
    await model.posts
      .insert({ title: "Another article", authorId: 1, views: 5n })
      .execute();
    const rows = await model
      .posts(
        (posts, { innerJoin }) => {
          const author = innerJoin(posts.author);

          return {
            name: author.name,
            count: count(),
            sum: sum(posts.views),
            average: average(posts.views),
            minimum: minimum(posts.views),
            maximum: maximum(posts.views),
          };
        },
        {
          groupBy: (posts) => [posts.author.name],
          having: (posts, { innerJoin }) => count().above(1),
        },
      )
      .execute();
    expect(rows).toEqual([
      {
        name: "Ada",
        count: 2,
        sum: "10",
        average: expect.stringMatching(/^5\.0+$/),
        minimum: 5n,
        maximum: 5n,
      },
    ]);
    expect(
      await model
        .posts(
          (posts) => ({
            count: count(),
            sum: sum(posts.views),
          }),
          { where: (posts) => posts.id.in([]) },
        )
        .execute(),
    ).toEqual([{ count: 0, sum: null }]);
  });

  test("explicit and derived joins execute with aliases and independent parameters", async () => {
    const recent = model
      .posts(
        (posts) => ({
          authorId: posts.authorId,
        }),
        { where: (posts) => posts.views.above(10n) },
      )
      .as("recent");
    expect(
      await model
        .users((users, { innerJoin }) => {
          const _recentRow = innerJoin(recent, (recentRow) =>
            users.id.is(recentRow.authorId),
          );

          return {
            greeting: sql<string>`concat(${"Hello "}::text, ${users.name})`.as(
              "greeting",
            ),
          };
        })
        .execute(),
    ).toEqual([{ greeting: "Hello Nobody" }]);
    expect(
      await model
        .posts(
          (posts, { leftJoin }) => {
            const reviewer = leftJoin(model.users.as("reviewer"), (reviewer) =>
              posts.editorId.is(reviewer.id),
            );

            return {
              title: posts.title,
              reviewer: coalesce(reviewer.name, "none").as("reviewer"),
            };
          },
          { orderBy: (posts, { leftJoin }) => posts.id.ascending },
        )
        .execute(),
    ).toEqual([
      { title: "SQL first", reviewer: "Grace" },
      { title: "TypeScript", reviewer: "none" },
    ]);
    expect(
      await model
        .users((users, { crossJoin }) => {
          const tags = crossJoin(model.tags);

          return { name: users.name, tagName: tags.name };
        })
        .execute(),
    ).toHaveLength(6);
  });

  test("correlated EXISTS, scalar subqueries and IN filter real rows", async () => {
    const rows = await model
      .users(
        (users) => ({
          name: users.name,
        }),
        {
          where: (users) => [
            exists(
              model.posts(
                (posts) => ({
                  id: posts.id,
                }),
                {
                  where: (posts) => [
                    posts.authorId.is(users.id),
                    posts.title.ilike("%sql%"),
                  ],
                },
              ),
            ),
            users.id.in(model.posts((posts) => ({ authorId: posts.authorId }))),
          ],
        },
      )
      .execute();
    expect(rows).toEqual([{ name: "Nobody" }]);
    const highest = model
      .posts((posts) => ({ maximum: maximum(posts.views) }))
      .scalar();
    expect(
      await model
        .posts(
          (posts) => ({
            title: posts.title,
          }),
          { where: (posts) => posts.views.is(highest) },
        )
        .execute(),
    ).toEqual([{ title: "SQL first" }]);
    expect(
      await model
        .users(
          (users) => ({
            name: users.name,
          }),
          { where: (users) => users.name.is("'; DROP TABLE users; --") },
        )
        .execute(),
    ).toEqual([]);
  });

  test("a write correlates a subquery over its own table, from the same handle, with the written row", async () => {
    await model.categories.insert({ name: "root" }).execute();
    await model.categories
      .insert([{ name: "leaf", parentId: 1 }, { name: "lone" }])
      .execute();
    const childless = (category: { id: unknown }) =>
      notExists(
        model.categories((child) => ({ id: child.id }), {
          where: (child) => child.parentId.is(category.id as never),
        }),
      );
    const names = async () =>
      (
        await model
          .categories((category) => ({ name: category.name }), {
            orderBy: (category) => category.id.ascending,
          })
          .execute()
      ).map((row) => row.name);

    expect(
      await model.categories
        .update({ name: "parent" })
        .where((category) => not(childless(category)))
        .returning("id")
        .execute(),
    ).toEqual([{ id: 1 }]);
    // Through a path, and in RETURNING.
    expect(
      await model.categories
        .update({ name: "child" })
        .where((category) => category.parent.name.is("parent"))
        .returning((category) => ({
          id: category.id,
          siblings: model
            .categories(() => ({ total: count() }), {
              where: (other) => [
                other.parentId.is(category.parentId),
                other.id.isNot(category.id),
              ],
            })
            .scalar(),
        }))
        .execute(),
    ).toEqual([{ id: 2, siblings: 0 }]);
    expect(await names()).toEqual(["parent", "child", "lone"]);
    expect(
      (
        await model.categories
          .delete()
          .where(childless)
          .returning("id")
          .execute()
      )
        .map((row) => row.id)
        .sort((first, second) => first - second),
    ).toEqual([2, 3]);
    expect(await names()).toEqual(["parent"]);

    // A value of SET: the users of the same role.
    await model.users
      .update((user) => ({
        visits: coalesce(
          model
            .users(() => ({ total: count() }), {
              where: (other) => other.role.is(user.role),
            })
            .scalar(),
          0,
        ),
      }))
      .all()
      .execute();
    expect(
      await model
        .users((user) => ({ name: user.name, visits: user.visits }), {
          orderBy: (user) => user.id.ascending,
        })
        .execute(),
    ).toEqual([
      { name: "Ada", visits: 1 },
      { name: "Grace", visits: 2 },
      { name: "Nobody", visits: 2 },
    ]);

    // An upsert's condition on the conflicting row.
    const visited = (name: string) =>
      model.users
        .insert({ name })
        .onConflict("name")
        .doUpdate(
          { active: false },
          {
            where: (current) =>
              notExists(
                model.users((other) => ({ id: other.id }), {
                  where: (other) => [
                    other.visits.is(current.visits),
                    other.id.isNot(current.id),
                  ],
                }),
              ),
          },
        )
        .returning("name", "active")
        .execute();

    // Grace shares her visits with Nobody; Ada is alone with hers.
    expect(await visited("Grace")).toBeNull();
    expect(await visited("Ada")).toEqual({ name: "Ada", active: false });
  });

  test("findMany loads nested 1:1, 1:M, M:N and optional relations in one statement", async () => {
    const rows = await model
      .users(
        (users) => ({
          id: users.id,
          active: users.active,
          name: users.name,
          balance: users.balance,
          visits: users.visits,
          role: users.role,
          profile: users.profile((profile) => ({
            id: profile.id,
            bio: profile.bio,
            userId: profile.userId,
          })),
          posts: users.posts((posts) => ({
            id: posts.id,
            title: posts.title,
            createdAt: posts.createdAt,
            views: posts.views,
            metadata: posts.metadata,
            authorId: posts.authorId,
            editorId: posts.editorId,
            tags: posts.tags((tags) => ({ id: tags.id, name: tags.name })),
            editor: posts.editor((editor) => ({
              id: editor.id,
              active: editor.active,
              name: editor.name,
              balance: editor.balance,
              visits: editor.visits,
              role: editor.role,
            })),
          })),
        }),
        {
          where: (users) => (({ users }) => users.id.isNot(2))({ users }),
          orderBy: (users) => (({ users }) => users.id.ascending)({ users }),
          limit: 2,
        },
      )
      .execute();
    expect(queryCount).toBe(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.profile?.bio).toBe("Engineer");
    expect(rows[0]?.posts).toHaveLength(1);
    const article = rows[1]?.posts.find((post) => post.title === "SQL first");
    expect(article?.views).toBe(9007199254740993n);
    expect(article?.createdAt).toEqual(new Date("2026-01-01T12:00:00.000Z"));
    expect(article?.editor?.name).toBe("Grace");
    expect(article?.tags.map((tag) => tag.name).sort()).toEqual([
      "sql",
      "typescript",
    ]);
    expect(rows[1]?.profile).toBeNull();
    const empty = await model
      .users(
        (users) => ({
          id: users.id,
          active: users.active,
          name: users.name,
          balance: users.balance,
          visits: users.visits,
          role: users.role,
          posts: users.posts((posts) => ({
            id: posts.id,
            title: posts.title,
            createdAt: posts.createdAt,
            views: posts.views,
            metadata: posts.metadata,
            authorId: posts.authorId,
            editorId: posts.editorId,
          })),
        }),
        {
          where: (users) => (({ users }) => users.name.is("Grace"))({ users }),
        },
      )
      .execute();
    expect(empty[0]?.posts).toEqual([]);
    const reversed = await model
      .tags(
        (tags) => ({
          id: tags.id,
          name: tags.name,
          posts: tags.posts((posts) => ({
            id: posts.id,
            title: posts.title,
            createdAt: posts.createdAt,
            views: posts.views,
            metadata: posts.metadata,
            authorId: posts.authorId,
            editorId: posts.editorId,
            author: posts.author((author) => ({
              id: author.id,
              active: author.active,
              name: author.name,
              balance: author.balance,
              visits: author.visits,
              role: author.role,
            })),
          })),
        }),
        { limit: 1 },
      )
      .execute();
    expect(reversed[0]?.posts[0]?.author?.balance).toBe("0.00");
  });

  test("self references and nested relation joins maintain direction", async () => {
    await model.categories.insert({ name: "root" }).execute();
    await model.categories.insert({ name: "leaf", parentId: 1 }).execute();
    const rows = await model
      .categories(
        (categories) => ({
          id: categories.id,
          name: categories.name,
          parentId: categories.parentId,
          children: categories.children((children) => ({
            id: children.id,
            name: children.name,
            parentId: children.parentId,
            parent: children.parent((parent) => ({
              id: parent.id,
              name: parent.name,
              parentId: parent.parentId,
            })),
          })),
        }),
        {
          where: (categories) =>
            (({ categories }) => categories.parentId.is(null))({
              categories,
            }),
        },
      )
      .execute();
    expect(rows[0]?.children[0]?.parent?.name).toBe("root");
    const joined = await model
      .posts(
        (posts, { innerJoin }) => {
          const author = innerJoin(posts.author);
          const authorProfile = innerJoin(author.profile.as("authorProfile"));

          return { title: posts.title, bio: authorProfile.bio };
        },
        { limit: 1 },
      )
      .execute();
    expect(joined[0]?.bio).toBe("Engineer");
  });

  test("immutable branches, pagination and NULL ordering affect only the derived query", async () => {
    const base = model.posts((posts, { leftJoin }) => {
      const editor = leftJoin(posts.editor);

      return { title: posts.title, editorName: editor.name };
    });
    expect(
      await base({
        orderBy: (posts) => posts.editor.name.ascending.nullsFirst,
        limit: 1,
      }).first(),
    ).toEqual({ title: "TypeScript", editorName: null });
    expect(await base({ limit: 0 }).first()).toBeNull();
    expect(await base.execute()).toHaveLength(2);
    expect(
      await base({
        orderBy: (posts) => posts.id.ascending,
        offset: 1,
      }).execute(),
    ).toEqual([{ title: "TypeScript", editorName: null }]);
  });

  test("raw fragments with comments, conditions and orderings run as written", async () => {
    // A `--` comment ends before the SQL Symmetria writes after the fragment.
    expect(
      await model.posts(
        (posts) => ({
          score: sql.of(int)`${posts.id} * 2 -- double`,
          first: sql<boolean>`${posts.title.is("SQL first")}`,
          rank: sql.of(
            int,
          )`row_number() OVER (ORDER BY ${posts.views.descending}) -- by views`,
        }),
        {
          orderBy: (posts) =>
            sql<number>`${posts.id} -- newest first`.descending,
        },
      ),
    ).toEqual([
      { score: 4, first: false, rank: 2 },
      { score: 2, first: true, rank: 1 },
    ]);
    expect(
      await model.posts.update(
        (posts) => ({
          title: sql<string>`${posts.title} || '!' -- shout`,
          views: sql<bigint>`${posts.views} + 1`,
        }),
        { where: (posts) => sql<boolean>`${posts.id.is(2)} -- the second` },
      ),
    ).toEqual({ affectedRows: 1 });
    expect(
      await model.posts(
        (posts) => ({ title: posts.title, views: posts.views }),
        {
          where: { id: 2 },
        },
      ),
    ).toEqual([{ title: "TypeScript!", views: 6n }]);

    // A scoped write still checks the rows a commented RETURNING writes.
    const visible = model.$scope({ posts: (posts) => posts.authorId.is(1) });
    const outside = visible.posts
      .insert({ title: "outside", authorId: 2 })
      .returning((posts) => ({ note: sql<string>`${posts.title} -- shown` }));

    await expect(outside.execute()).rejects.toMatchObject({
      code: "SYMMETRIA_OUT_OF_SCOPE",
    });
    expect(await model.posts.count()).toBe(2);
  });

  test("nested-object keys with a backslash survive legacy string parsing where supported", async () => {
    const url = new URL(searchPathURL(namespace));

    url.searchParams.set(
      "options",
      `${url.searchParams.get("options")} -c standard_conforming_strings=${await testStringMode(driver)}`,
    );

    const legacy = postgres({ url: url.toString(), max: 1 });
    // Read as an escape, the backslash would end the key's literal early.
    const key = `x\\', (SELECT current_user)::text) AS "o" --`;

    try {
      const bound = createDatabase({ schema: model, driver: legacy });

      expect(
        await bound.users(
          (users) => ({ o: { "a\\": users.name, [key]: users.id } }),
          {
            where: { id: 1 },
          },
        ),
      ).toEqual([{ o: { "a\\": "Ada", [key]: 1 } }]);
    } finally {
      await legacy.close();
    }
  });

  test("result keys longer than 63 bytes or named like an internal alias come back under their names", async () => {
    const long = "利用者の表示名と最初の投稿のタイトルの一覧表"; // 66 bytes
    const other = "利用者の表示名と最初の投稿のタイトルの一覧裏";
    const authors = model.users(
      (users) => ({
        [long]: users.name,
        [other]: users.id,
        posts: users.posts(
          (posts) => ({ [long]: posts.title, __symmetria_row: posts.id }),
          { orderBy: (posts) => posts.id.ascending },
        ),
        profile: users.profile((profile) => ({ [long]: profile.bio })),
      }),
      { orderBy: (users) => users.id.ascending, limit: 1 },
    );
    const expected = {
      [long]: "Ada",
      [other]: 1,
      posts: [{ [long]: "TypeScript", __symmetria_row: 2 }],
      profile: { [long]: "Engineer" },
    };

    expect(await authors).toEqual([expected]);
    expect(
      await model.$batch((batch) => [
        batch.users(
          (users) => ({
            [long]: users.name,
            __symmetria_row: users.id,
          }),
          { orderBy: (users) => users.id.ascending, limit: 1 },
        ),
      ]),
    ).toEqual([[{ [long]: "Ada", __symmetria_row: 1 }]]);

    const titles = model.posts(
      (posts) => ({ id: posts.id, [long]: posts.title }),
      {
        orderBy: (posts) => posts.id.ascending,
      },
    );
    const first = await titles.page({ size: 1 });
    const second = await titles.page({ size: 1, after: first.nextCursor! });

    expect([first.items, second.items]).toEqual([
      [{ id: 1, [long]: "SQL first" }],
      [{ id: 2, [long]: "TypeScript" }],
    ]);
    expect(
      await model.posts
        .update({ views: 7n }, { where: { id: 1 } })
        .returning((posts) => ({ [long]: posts.views })),
    ).toEqual([{ [long]: 7n }]);
    expect(
      await titles.as("titled")((titled) => ({ title: titled[long]! }), {
        orderBy: (titled) => titled.id.ascending,
      }),
    ).toEqual([{ title: "SQL first" }, { title: "TypeScript" }]);
  });
});

/**
 * The same rows whether a JOIN that only proves a related row exists is made
 * for every row, left out, or made after the page is cut; and whether a
 * relation's aggregates are computed per parent or grouped for all of them.
 */
describe.skipIf(!databaseUrl)(
  "joins and relation aggregates the schema lets the statement rearrange",
  () => {
    const orgs = table({ id: int.auto, name: text });
    const members = table({ id: int.auto, name: text, org: orgs });
    const boards = table({ id: int.auto, name: text, owner: members });
    const cards = table({
      id: int.auto,
      title: text,
      board: boards,
      assignee: members.nullable.inverse("assigned"),
      parent: maybe(self.children),
      children: many,
      points: int,
    }).indexes((card) => ({ byPoints: index(card.boardId, card.points) }));
    const notes = table({
      id: int.auto,
      card: cards,
      weight: numeric(6, 2).nullable,
      done: bool,
    });
    const labels = table({ id: int.auto, tag: text });
    const cardLabels = junction({ card: cards, label: labels });
    const tables = {
      orgs,
      members,
      boards,
      cards,
      notes,
      labels,
      cardLabels,
    };
    // The option left out: every JOIN stays, as in every earlier version.
    const declared = schema(tables);
    const promised = schema(tables, { rowSecurity: false });
    type Database = typeof declared;
    type Statement = { toSQL: () => { sql: string } } & PromiseLike<unknown>;

    let isolated: Awaited<ReturnType<typeof testDatabase<typeof declared>>>;
    let closed: Database;
    let open: Database;

    /** The rows of one query from both databases, which must agree. */
    const both = async <Query extends Statement>(
      build: (database: Database) => Query,
    ): Promise<{ rows: Awaited<Query>; closed: string; open: string }> => {
      const [first, second] = [build(closed), build(open)];
      const rows = await first;

      expect(await second).toEqual(rows as never);

      return { rows, closed: first.toSQL().sql, open: second.toSQL().sql };
    };

    beforeAll(async () => {
      isolated = await testDatabase({
        url: databaseUrl!,
        schema: declared,
        prefix: "symmetria_proven_joins",
        max: 2,
      });
      closed = isolated.database;
      open = createDatabase({ schema: promised, driver: isolated.driver });

      await closed.orgs.insert([{ name: "Acme" }, { name: "Globex" }]);
      await closed.members.insert([
        { name: "Ada", orgId: 1 },
        { name: "Bob", orgId: 1 },
        { name: "Cy", orgId: 2 },
        { name: "Dee", orgId: 2 },
      ]);
      await closed.boards.insert([
        { name: "Roadmap", ownerId: 1 },
        { name: "Bugs", ownerId: 3 },
        { name: "Empty", ownerId: 4 },
      ]);
      // 30 cards on the first two boards; every third has no assignee, and
      // cards 11 to 20 are children of the card ten before them.
      await closed.cards.insert(
        Array.from({ length: 30 }, (_, position) => ({
          title: `card ${position + 1}`,
          boardId: (position % 2) + 1,
          assigneeId: position % 3 === 0 ? null : (position % 4) + 1,
          parentId: position >= 10 && position < 20 ? position - 9 : null,
          points: position % 5,
        })),
      );
      // Card n has n % 4 notes; a weight is missing on every fifth note.
      await closed.notes.insert(
        Array.from({ length: 30 }, (_, card) =>
          Array.from({ length: (card + 1) % 4 }, (_, note) => ({
            cardId: card + 1,
            weight: (card + note) % 5 === 0 ? null : `${card + 1}.${note}5`,
            done: (card + note) % 2 === 0,
          })),
        ).flat(),
      );
      await closed.labels.insert(
        ["red", "green", "blue", "unused"].map((tag) => ({ tag })),
      );
      // Label 1 on every card, 2 on every second, 3 on every fifth; cards
      // whose number divides by 7 carry none.
      await closed.cardLabels
        .insert(
          Array.from({ length: 30 }, (_, position) => position + 1)
            .filter((card) => card % 7 !== 0)
            .flatMap((card) =>
              [1, 2, 3]
                .filter(
                  (label) =>
                    label === 1 ||
                    (label === 2 && card % 2 === 0) ||
                    (label === 3 && card % 5 === 0),
                )
                .map((label) => ({ cardId: card, labelId: label })),
            ),
        )
        .execute();
    });

    afterAll(async () => {
      await isolated?.close();
    });

    test("a many-to-many count(), exists(), some() and none() read the link table alone", async () => {
      const far = 'INNER JOIN "cards"';
      const counted = await both((database) =>
        database.labels(
          (label) => ({
            name: label.tag,
            cards: label.cards.count(),
            used: label.cards.exists(),
          }),
          { where: (label) => label.id.atLeast(1), orderBy: { id: "asc" } },
        ),
      );

      expect(counted.rows).toEqual([
        { name: "red", cards: 26, used: true },
        { name: "green", cards: 13, used: true },
        { name: "blue", cards: 6, used: true },
        { name: "unused", cards: 0, used: false },
      ]);
      expect(counted.closed).toContain(far);
      expect(counted.open).not.toContain(far);

      const quantified = await both((database) =>
        database.cards((card) => ({ id: card.id }), {
          where: (card) => [card.labels.none(), card.children.none()],
          orderBy: { id: "asc" },
        }),
      );

      expect(quantified.rows).toEqual([{ id: 14 }, { id: 21 }, { id: 28 }]);
      expect(quantified.open).not.toContain('INNER JOIN "labels"');
      expect(
        (
          await both((database) =>
            database.labels((label) => ({ name: label.tag }), {
              where: (label) => label.cards.some(),
              orderBy: { id: "asc" },
            }),
          )
        ).rows,
      ).toEqual([{ name: "red" }, { name: "green" }, { name: "blue" }]);

      // What reads the far table keeps its JOIN, in both databases.
      const read = await both((database) =>
        database.labels(
          (label) => ({
            name: label.tag,
            points: label.cards.sum.points,
            high: label
              .cards({ where: (card) => card.points.above(2) })
              .count(),
            first: label.cards({ orderBy: { title: "asc" }, limit: 3 }).count(),
          }),
          { where: (label) => label.id.atLeast(1), orderBy: { id: "asc" } },
        ),
      );

      expect(read.rows).toEqual([
        { name: "red", points: "54", high: 11, first: 3 },
        { name: "green", points: "25", high: 5, first: 3 },
        { name: "blue", points: "24", high: 6, first: 3 },
        { name: "unused", points: null, high: 0, first: 0 },
      ]);
      expect(read.open).toBe(read.closed);

      // A $scope() on the far table is a filter: its JOIN stays and filters.
      const scope = (database: Database) =>
        database.$scope({ cards: (card) => card.points.above(2) });
      const scoped = await both((database) =>
        scope(database).labels(
          (label) => ({ name: label.tag, cards: label.cards.count() }),
          {
            where: (label) => label.cards.some(),
            orderBy: { id: "asc" },
          },
        ),
      );

      expect(scoped.rows).toEqual([
        { name: "red", cards: 11 },
        { name: "green", cards: 5 },
        { name: "blue", cards: 6 },
      ]);
      expect(scoped.open).toBe(scoped.closed);
    });

    test("count() and exists() of a list need no JOIN that only its fields read", async () => {
      const list = (database: Database, options: Record<string, unknown>) =>
        database.cards(
          (card) => ({
            id: card.id,
            board: card.board.name,
            owner: card.board.owner.name,
            org: card.board.owner.org.name,
            assignee: card.assignee.name,
          }),
          { orderBy: { id: "asc" }, ...options } as never,
        );
      const sent: string[] = [];
      const recorded = (database: Database) =>
        createDatabase({
          schema: database === open ? promised : declared,
          driver: {
            ...isolated.driver,
            execute: (query) => {
              sent.push(query.sql);

              return isolated.driver.execute(query);
            },
          },
        });
      const counts = async (options: Record<string, unknown>) => {
        const results = [];

        for (const database of [closed, open]) {
          const listed = list(recorded(database), options);

          results.push({
            count: await listed.count(),
            exists: await listed.exists(),
            rows: ((await listed) as unknown[]).length,
            sql: sent.at(-3)!,
          });
        }

        expect(results[1]).toEqual({ ...results[0]!, sql: results[1]!.sql });
        expect(results[0]!.count).toBe(results[0]!.rows);

        return {
          count: results[0]!.count,
          closed: results[0]!.sql,
          open: results[1]!.sql,
        };
      };

      const all = await counts({});

      expect(all.count).toBe(30);
      expect(all.closed.match(/JOIN/g)).toHaveLength(4);
      expect(all.open).toBe('SELECT COUNT(*) AS "count"\nFROM "cards"');

      const filtered = await counts({ where: { points: 3 } });

      expect(filtered.count).toBe(6);
      expect(filtered.open).not.toContain("JOIN");

      // A filter on a joined table keeps that JOIN and the way to it.
      const byOrg = await counts({
        where: (card: {
          board: {
            owner: { org: { name: { is: (name: string) => unknown } } };
          };
        }) => card.board.owner.org.name.is("Globex"),
      });

      expect(byOrg.count).toBe(15);
      expect(byOrg.open.match(/JOIN/g)).toHaveLength(3);

      const unassigned = await counts({
        where: (card: {
          assignee: { name: { is: (name: null) => unknown } };
        }) => card.assignee.name.is(null),
      });

      expect(unassigned.count).toBe(10);
      expect(unassigned.open.match(/JOIN/g)).toHaveLength(1);
      expect((await counts({ limit: 7, offset: 25 })).count).toBe(5);
      expect((await counts({ where: { points: 9 } })).count).toBe(0);
    });

    test("relation aggregates grouped for every parent equal the ones computed per parent", async () => {
      const totals = (database: Database, options: Record<string, unknown>) =>
        database.cards(
          (card) => ({
            id: card.id,
            notes: card.notes.count(),
            weight: card.notes.sum.weight,
            average: card.notes.average.weight,
            heaviest: card.notes.maximum.weight,
            done: card.notes({ where: { done: true } }).count(),
            doneWeight: card.notes({ where: { done: true } }).sum.weight,
            any: card.notes.exists(),
            children: card.children.count(),
            labels: card.labels.count(),
            labelNames: card.labels.maximum.tag,
          }),
          { orderBy: { id: "asc" }, ...options } as never,
        );

      for (const database of [closed, open]) {
        const grouped = totals(database, {});
        // A filter that admits every card: the aggregates stay per card.
        const perCard = totals(database, {
          where: (card: { id: { atLeast: (id: number) => unknown } }) =>
            card.id.atLeast(0),
        });

        expect(grouped.toSQL().sql).toContain("GROUP BY");
        expect(grouped.toSQL().sql).not.toContain("LATERAL");
        expect(perCard.toSQL().sql).not.toContain("GROUP BY");

        const rows = (await grouped) as Record<string, unknown>[];

        expect(rows).toEqual((await perCard) as never);
        expect(rows).toHaveLength(30);
        // Card 4 has no notes, card 7 no labels, card 30 neither children.
        expect(rows[3]).toEqual({
          id: 4,
          notes: 0,
          weight: null,
          average: null,
          heaviest: null,
          done: 0,
          doneWeight: null,
          any: false,
          children: 1,
          labels: 2,
          labelNames: "red",
        });
        expect(rows[6]).toMatchObject({ id: 7, labels: 0, labelNames: null });
        expect(rows[2]).toEqual({
          id: 3,
          notes: 3,
          weight: "9.45",
          average: "3.1500000000000000",
          heaviest: "3.25",
          done: 2,
          doneWeight: "6.30",
          any: true,
          children: 1,
          labels: 1,
          labelNames: "red",
        });
        expect(rows[29]).toMatchObject({ id: 30, children: 0, labels: 3 });
      }

      // Parents without rows, a to-one path beside the aggregates, and an
      // ordering by a grouped count.
      const perBoard = (database: Database, options: Record<string, unknown>) =>
        database.boards(
          (board) => ({
            name: board.name,
            owner: board.owner.name,
            cards: board.cards.count(),
            points: board.cards.sum.points,
            top: board.cards.maximum.points,
            unassigned: board
              .cards({ where: (card) => card.assigneeId.is(null) })
              .count(),
          }),
          {
            orderBy: (
              board: { id: { asc: unknown } },
              { selected }: { selected: { cards: { desc: unknown } } },
            ) => [selected.cards.desc, board.id.asc],
            ...options,
          } as never,
        );
      const expected = [
        {
          name: "Roadmap",
          owner: "Ada",
          cards: 15,
          points: "30",
          top: 4,
          unassigned: 5,
        },
        {
          name: "Bugs",
          owner: "Cy",
          cards: 15,
          points: "30",
          top: 4,
          unassigned: 5,
        },
        {
          name: "Empty",
          owner: "Dee",
          cards: 0,
          points: null,
          top: null,
          unassigned: 0,
        },
      ];

      // A required path is an INNER JOIN a policy could cut, so the boards
      // are known to be all of them only where the option says so.
      expect(perBoard(closed, {}).toSQL().sql).not.toContain("GROUP BY");
      expect(perBoard(open, {}).toSQL().sql).toContain("GROUP BY");
      expect(await perBoard(closed, {})).toEqual(expected as never);
      expect(await perBoard(open, {})).toEqual(expected as never);
      expect(await perBoard(open, { limit: 2 })).toEqual(
        expected.slice(0, 2) as never,
      );
    });

    test("a page cut before its JOINs holds the rows the whole list has at that place", async () => {
      const list = (database: Database, options: Record<string, unknown>) =>
        database.cards(
          (card) => ({
            id: card.id,
            board: card.board.name,
            org: card.board.owner.org.name,
            assignee: card.assignee.name,
            notes: card.notes.count(),
            recent: card.notes((note) => ({ id: note.id }), {
              orderBy: { id: "desc" },
              limit: 2,
            }),
          }),
          options as never,
        );
      const plain = (database: Database, options: Record<string, unknown>) =>
        database.cards(
          (card) => ({ id: card.id, assignee: card.assignee.name }),
          options as never,
        );

      for (const build of [list, plain]) {
        for (const order of [
          { id: "asc" },
          { points: "desc", id: "desc" },
        ] as const) {
          const whole = (await build(closed, { orderBy: order })) as unknown[];

          expect(whole).toHaveLength(30);

          for (const [limit, offset] of [
            [5, 0],
            [5, 10],
            [7, 26],
            [3, 40],
          ] as const) {
            const page = await both((database) =>
              build(database, { orderBy: order, limit, offset }),
            );

            expect(page.rows).toEqual(
              whole.slice(offset, offset + limit) as never,
            );

            // The required paths follow the page only where the option
            // says their rows can be read; the optional one always does.
            if (build === list) {
              expect(page.open).toContain(') AS "cards"\nINNER JOIN "boards"');
              expect(page.closed).toContain(
                'FROM "cards"\nINNER JOIN "boards"',
              );
            } else if (offset) {
              expect(page.closed).toContain(
                ') AS "cards"\nLEFT JOIN "members"',
              );
            }
          }
        }
      }

      // A filter or an ordering on a joined table decides the page: the
      // JOIN comes first, and the rows are the same in both databases.
      const filtered = await both((database) =>
        list(database, {
          where: (card: {
            assignee: { name: { is: (name: string) => unknown } };
          }) => card.assignee.name.is("Bob"),
          orderBy: { id: "asc" },
          limit: 3,
          offset: 2,
        }),
      );

      expect((filtered.rows as { id: number }[]).map((row) => row.id)).toEqual([
        14, 18, 26,
      ]);
      expect(filtered.open).toBe(filtered.closed);
    });

    test("with the option left out, a JOIN still leaves out the row whose related row a policy hides", async () => {
      const role = `symmetria_reader_${crypto.randomUUID().replaceAll("-", "")}`;
      const run = (sql: string) =>
        isolated.driver.execute({ sql, parameters: [] });

      try {
        await run(`CREATE ROLE "${role}"`);
      } catch {
        // The test role may not create roles; nothing to check then.
        return;
      }

      try {
        await run(`GRANT USAGE ON SCHEMA "${isolated.namespace}" TO "${role}"`);
        await run(
          `GRANT SELECT ON ALL TABLES IN SCHEMA "${isolated.namespace}" TO "${role}"`,
        );
        await run('ALTER TABLE "boards" ENABLE ROW LEVEL SECURITY');
        await run(
          `CREATE POLICY "visible" ON "boards" FOR SELECT TO "${role}" USING ("name" <> 'Bugs')`,
        );

        await isolated.driver.transaction(async (transaction) => {
          await transaction.execute({
            sql: `SET LOCAL ROLE "${role}"`,
            parameters: [],
          });

          const reading = (options: { rowSecurity?: boolean }) =>
            schema(tables, {
              ...options,
              executor: (query) => transaction.execute(query),
            });
          const listed = (database: Database) =>
            database.cards(
              (card) => ({ id: card.id, board: card.board.name }),
              { orderBy: { id: "asc" } },
            );
          const strict = reading({});

          // The reader sees one of the two boards with cards. The cards of
          // the other are left out of the list, its count and its pages.
          expect(await listed(strict)).toHaveLength(15);
          expect(await listed(strict).count()).toBe(15);
          expect(await listed(strict)({ limit: 4, offset: 12 })).toEqual([
            { id: 25, board: "Roadmap" },
            { id: 27, board: "Roadmap" },
            { id: 29, board: "Roadmap" },
          ]);
          expect(
            await strict.cards((card) => ({ id: card.id }), {
              where: (card) => card.board.name.isNot(""),
            }),
          ).toHaveLength(15);

          // The promise `rowSecurity: false` is false in this database, and
          // the count shows why it must not be made here: it no longer
          // joins the boards, so it counts cards the list does not return.
          const loose = reading({ rowSecurity: false });

          expect(await listed(loose)).toHaveLength(15);
          expect(await listed(loose).count()).toBe(30);
        });
      } finally {
        await run('DROP POLICY IF EXISTS "visible" ON "boards"');
        await run('ALTER TABLE "boards" DISABLE ROW LEVEL SECURITY');
        await run(`DROP OWNED BY "${role}"`);
        await run(`DROP ROLE "${role}"`);
      }
    });

    test("what the schema says of row-level security picks how relation aggregates are computed, never their rows", async () => {
      const role = `symmetria_reader_${crypto.randomUUID().replaceAll("-", "")}`;
      const run = (sql: string) =>
        isolated.driver.execute({ sql, parameters: [] });

      try {
        await run(`CREATE ROLE "${role}"`);
      } catch {
        // The test role may not create roles; nothing to check then.
        return;
      }

      try {
        await run(`GRANT USAGE ON SCHEMA "${isolated.namespace}" TO "${role}"`);
        await run(
          `GRANT SELECT ON ALL TABLES IN SCHEMA "${isolated.namespace}" TO "${role}"`,
        );
        // The reader sees three cards of thirty, and every note and label.
        await run('ALTER TABLE "cards" ENABLE ROW LEVEL SECURITY');
        await run(
          `CREATE POLICY "few" ON "cards" FOR SELECT TO "${role}" USING ("id" IN (3, 12, 13))`,
        );

        await isolated.driver.transaction(async (transaction) => {
          await transaction.execute({
            sql: `SET LOCAL ROLE "${role}"`,
            parameters: [],
          });

          const sent: string[] = [];
          const reading = (options: { rowSecurity?: boolean }) =>
            schema(tables, {
              ...options,
              executor: (query) => {
                sent.push(query.sql);

                return transaction.execute(query);
              },
            });
          const totals = (database: Database, options = {}) =>
            database.cards(
              (card) => ({
                id: card.id,
                assignee: card.assignee.name,
                notes: card.notes.count(),
                weight: card.notes.sum.weight,
                done: card.notes({ where: { done: true } }).count(),
                children: card.children.count(),
                labels: card.labels.count(),
              }),
              { orderBy: { id: "asc" }, ...options } as never,
            );
          /** The rows of a read and whether its statement grouped the related rows. */
          const read = async (query: PromiseLike<unknown>) => {
            sent.length = 0;

            const rows = await query;

            return { rows, grouped: sent.at(-1)!.includes("GROUP BY") };
          };
          const settings = {
            none: await read(totals(reading({}))),
            hidden: await read(totals(reading({ rowSecurity: true }))),
            visible: await read(totals(reading({ rowSecurity: false }))),
          };
          // The same read with a filter that admits every card: per card,
          // whatever the schema says.
          const filtered = await read(
            totals(reading({}), {
              where: (card: { id: { atLeast: (id: number) => unknown } }) =>
                card.id.atLeast(0),
            }),
          );

          // Card 3 has three notes and card 13 as a child; cards 12 and 13
          // are children of cards the reader cannot see.
          expect(filtered).toEqual({
            rows: [
              {
                id: 3,
                assignee: "Cy",
                notes: 3,
                weight: "9.45",
                done: 2,
                children: 1,
                labels: 1,
              },
              {
                id: 12,
                assignee: "Dee",
                notes: 0,
                weight: null,
                done: 0,
                children: 0,
                labels: 2,
              },
              {
                id: 13,
                assignee: null,
                notes: 1,
                weight: "13.05",
                done: 1,
                children: 0,
                labels: 1,
              },
            ],
            grouped: false,
          });
          // Left out or `false`, the related rows of all thirty cards are
          // grouped; `true` reads those of the three cards returned.
          expect(settings.none).toEqual({ rows: filtered.rows, grouped: true });
          expect(settings.visible).toEqual({
            rows: filtered.rows,
            grouped: true,
          });
          expect(settings.hidden).toEqual({
            rows: filtered.rows,
            grouped: false,
          });
        });
      } finally {
        await run('DROP POLICY IF EXISTS "few" ON "cards"');
        await run('ALTER TABLE "cards" DISABLE ROW LEVEL SECURITY');
        await run(`DROP OWNED BY "${role}"`);
        await run(`DROP ROLE "${role}"`);
      }
    });
  },
);

describe.skipIf(!databaseUrl)("sources under readable names", () => {
  // A schema made to provoke name clashes. Relations are called like tables
  // (`notes`, `author`, `follows`), like each other but for case (`lead` and
  // `Lead`), and with names too long or too odd to be an alias; a table has
  // a column called like the alias of nested rows (`row`), three more get
  // one the schema does not declare, and another has an SQL name of its own.
  const people = table({
    id: int.auto,
    name: text,
    boss: maybe(self.reports),
    reports: many,
    assigned: many,
    reported: many,
    led: many,
    Led: many,
    notes: many,
    watching: many,
    followed: many,
    barred: many,
    spaced: many,
    logs: many,
    aRelationNameThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAName: many,
    aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA: many,
    aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB: many,
  });
  const stickers = table({
    id: int.auto,
    label: text,
    row: int.default(0),
    jobs: many,
  });
  const jobs = table({
    id: int.auto,
    title: text,
    assignee: maybe(people.assigned),
    reporter: one(people.reported),
    lead: maybe(people.led),
    Lead: maybe(people.Led),
    parent: maybe(self.children),
    children: many,
    notes: many,
    stickers: many(stickers.jobs),
    far: maybe(
      people.aRelationNameThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAName,
    ),
    edgeA: maybe(
      people.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA,
    ),
    edgeB: maybe(
      people.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB,
    ),
    "odd name": maybe(people.spaced),
    watchers: many,
    logs: many,
  });
  const follows = link(people.watching, jobs.watchers);
  const notes = table({
    id: int.auto,
    body: text,
    job: one(jobs.notes),
    author: one(people.notes),
    follows: maybe(people.followed),
    excluded: maybe(people.barred),
  });
  const author = table({ id: int.auto, pen: text });
  const logs = table({
    id: int.auto,
    line: text,
    job: one(jobs.logs),
    actor: maybe(people.logs),
  }).named("Audit Log");
  const declared = schema(
    { people, stickers, jobs, follows, notes, author, logs },
    { casing: "preserve" },
  );

  type Kind = "people" | "jobs" | "notes" | "stickers" | "logs";
  // The queries are drawn at random and built from handles of any table.
  type Handle = any;

  const long =
    "aRelationNameThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAName";
  const edge = (last: string) =>
    `aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteX${last}`;
  const shapes: Record<
    Kind,
    {
      readonly columns: readonly string[];
      readonly one: Readonly<Record<string, Kind>>;
      readonly many: Readonly<Record<string, Kind>>;
      readonly values: Readonly<Record<string, readonly unknown[]>>;
    }
  > = {
    people: {
      columns: ["id", "name"],
      one: { boss: "people" },
      many: {
        reports: "people",
        assigned: "jobs",
        reported: "jobs",
        led: "jobs",
        Led: "jobs",
        notes: "notes",
        watching: "jobs",
        followed: "notes",
        barred: "notes",
        spaced: "jobs",
        logs: "logs",
        [long]: "jobs",
        [edge("A")]: "jobs",
        [edge("B")]: "jobs",
      },
      values: { name: ["person 0", "person 1", "person 3"], id: [1, 2, 4] },
    },
    jobs: {
      columns: ["id", "title"],
      one: {
        assignee: "people",
        reporter: "people",
        lead: "people",
        Lead: "people",
        parent: "jobs",
        far: "people",
        edgeA: "people",
        edgeB: "people",
        "odd name": "people",
      },
      many: {
        children: "jobs",
        notes: "notes",
        stickers: "stickers",
        watchers: "people",
        logs: "logs",
      },
      values: { title: ["job 0", "job 1", "job 4"], id: [1, 5, 9] },
    },
    notes: {
      columns: ["id", "body"],
      one: {
        job: "jobs",
        author: "people",
        follows: "people",
        excluded: "people",
      },
      many: {},
      values: { body: ["note 0", "note 3"], id: [3, 10, 20] },
    },
    stickers: {
      columns: ["id", "label", "row"],
      one: {},
      many: { jobs: "jobs" },
      values: { label: ["label 1"], id: [1, 3], row: [10, 20] },
    },
    logs: {
      columns: ["id", "line"],
      one: { job: "jobs", actor: "people" },
      many: {},
      values: { line: ["line 2"], id: [2, 7] },
    },
  };
  // Hand-written SQL that reads tables and names aliases called like the
  // relations around it. `joins` marks the fragment that reads a path.
  const fragments: Record<
    Kind,
    readonly { readonly joins?: true; readonly of: (row: Handle) => unknown }[]
  > = {
    people: [
      {
        of: (row) =>
          sql`(SELECT count(*) FROM jobs assignee WHERE assignee."assigneeId" = ${row.id})`,
      },
      {
        of: (row) =>
          sql`(SELECT count(*) FROM notes WHERE notes."authorId" = ${row.id})`,
      },
      {
        of: (row) =>
          sql`(SELECT max(boss.id) FROM people boss WHERE boss.id = ${row.bossId})`,
      },
    ],
    jobs: [
      {
        of: (row) =>
          sql`(SELECT count(*) FROM notes WHERE notes."jobId" = ${row.id})`,
      },
      {
        of: (row) =>
          sql`(SELECT count(*) FROM jobs children WHERE children."parentId" = ${row.id})`,
      },
      {
        joins: true,
        of: (row) => sql`coalesce(${row.assignee.name}, 'nobody')`,
      },
      {
        of: (row) =>
          sql`(SELECT reporter.name FROM people reporter WHERE reporter.id = ${row.reporterId})`,
      },
      {
        of: (row) =>
          sql`(SELECT count(*) FROM "jobsStickers" WHERE "jobsStickers"."jobsId" = ${row.id})`,
      },
    ],
    notes: [
      {
        of: (row) =>
          sql`(SELECT count(*) FROM notes WHERE notes."jobId" = ${row.jobId} AND notes.id > ${row.id})`,
      },
      {
        of: (row) =>
          sql`(SELECT author.name FROM people author WHERE author.id = ${row.authorId})`,
      },
      {
        of: (row) =>
          sql`(SELECT job.title FROM jobs job WHERE job.id = ${row.jobId})`,
      },
    ],
    stickers: [
      {
        of: (row) =>
          sql`(SELECT count(*) FROM "jobsStickers" jobs WHERE jobs."stickersId" = ${row.id})`,
      },
    ],
    logs: [
      {
        of: (row) =>
          sql`(SELECT job.title FROM jobs job WHERE job.id = ${row.jobId})`,
      },
    ],
  };

  // A query is drawn once, as a tree of choices, and built from the tree
  // under each naming.
  type Filter =
    | { kind: "column"; column: string; value: unknown; not: boolean }
    | { kind: "path"; hops: string[]; column: string; value: unknown }
    | { kind: "some" | "none" | "every"; relation: string; inner?: Filter };
  type Field =
    | { kind: "column"; column: string }
    | { kind: "path"; hops: string[]; column: string }
    | { kind: "object"; relation: string; fields: Fields }
    | {
        kind: "list";
        relation: string;
        fields: Fields;
        where?: Filter;
        limit?: number;
      }
    | { kind: "count" | "exists" | "sum"; relation: string; where?: Filter }
    | { kind: "sql"; index: number };
  type Fields = { name: string; field: Field }[];

  const walk = (row: Handle, hops: readonly string[]): Handle =>
    hops.reduce((at, hop) => at[hop], row);

  const condition = (row: Handle, filter: Filter): Handle => {
    switch (filter.kind) {
      case "column":
        return filter.not
          ? row[filter.column].isNot(filter.value)
          : row[filter.column].is(filter.value);
      case "path":
        return walk(row, filter.hops)[filter.column].is(filter.value);
      default: {
        const { inner } = filter;

        return inner
          ? row[filter.relation][filter.kind]((related: Handle) =>
              condition(related, inner),
            )
          : row[filter.relation][filter.kind]();
      }
    }
  };

  const project = (
    kind: Kind,
    row: Handle,
    fields: Fields,
  ): Record<string, unknown> =>
    Object.fromEntries(
      fields.map(({ name, field }) => {
        switch (field.kind) {
          case "column":
            return [name, row[field.column]];
          case "path":
            return [name, walk(row, field.hops)[field.column]];
          case "object":
            return [
              name,
              row[field.relation]((related: Handle) =>
                project(
                  shapes[kind].one[field.relation]!,
                  related,
                  field.fields,
                ),
              ),
            ];
          case "list": {
            const { where } = field;

            return [
              name,
              row[field.relation](
                (related: Handle) =>
                  project(
                    shapes[kind].many[field.relation]!,
                    related,
                    field.fields,
                  ),
                {
                  orderBy: { id: "asc" },
                  ...(where
                    ? { where: (related: Handle) => condition(related, where) }
                    : {}),
                  ...(field.limit ? { limit: field.limit } : {}),
                },
              ),
            ];
          }
          case "sql":
            return [name, fragments[kind][field.index]!.of(row)];
          default: {
            const { where } = field;
            const relation = where
              ? row[field.relation]({
                  where: (related: Handle) => condition(related, where),
                })
              : row[field.relation];

            return [
              name,
              field.kind === "count"
                ? relation.count()
                : field.kind === "exists"
                  ? relation.exists()
                  : relation.sum.id,
            ];
          }
        }
      }),
    );

  let isolated: Awaited<ReturnType<typeof testDatabase<typeof declared>>>;
  let database: Handle;
  // A fixed seed: the same rows and the same queries on every run.
  let state = 20261222;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;

    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(random() * limit);
  const pick = <Item>(items: readonly Item[]): Item =>
    items[below(items.length)]!;
  const chance = (probability: number) => random() < probability;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: declared,
      prefix: "symmetria_source_names",
      max: 2,
    });
    database = isolated.database;

    const [peopleCount, jobCount, stickerCount] = [6, 14, 5];
    const someone = (missing = 0.3) =>
      chance(missing) ? null : below(peopleCount) + 1;

    await database.people.insert(
      Array.from({ length: peopleCount }, (_, position) => ({
        name: `person ${position % 4}`,
      })),
    );

    for (let id = 2; id <= peopleCount; id += 1) {
      if (chance(0.8)) {
        await database.people.byId(id).update({ bossId: below(id - 1) + 1 });
      }
    }

    await database.stickers.insert(
      Array.from({ length: stickerCount }, (_, position) => ({
        label: `label ${position}`,
        row: position * 10,
      })),
    );
    await database.jobs.insert(
      Array.from({ length: jobCount }, (_, position) => ({
        title: `job ${position % 5}`,
        assigneeId: someone(),
        reporterId: below(peopleCount) + 1,
        leadId: someone(),
        LeadId: someone(),
        farId: someone(),
        edgeAId: someone(),
        edgeBId: someone(),
        "odd nameId": someone(),
      })),
    );

    for (let id = 2; id <= jobCount; id += 1) {
      if (chance(0.6)) {
        await database.jobs.byId(id).update({ parentId: below(id - 1) + 1 });
      }
    }

    await database.notes.insert(
      Array.from({ length: 34 }, (_, position) => ({
        body: `note ${position % 6}`,
        jobId: below(jobCount) + 1,
        authorId: below(peopleCount) + 1,
        followsId: someone(),
        excludedId: someone(0.6),
      })),
    );
    await database.author.insert([{ pen: "quill" }, { pen: "biro" }]);
    await database.logs.insert(
      Array.from({ length: 12 }, (_, position) => ({
        line: `line ${position}`,
        jobId: below(jobCount) + 1,
        actorId: someone(),
      })),
    );

    const links = (total: number, left: number, right: number) => {
      const pairs = new Set<string>();

      while (pairs.size < total) {
        pairs.add(`${below(left) + 1}:${below(right) + 1}`);
      }

      return [...pairs].map((pair) => pair.split(":").map(Number));
    };

    await database.jobsStickers.insert(
      links(20, jobCount, stickerCount).map(([job, sticker]) => ({
        jobsId: job,
        stickersId: sticker,
      })),
    );
    await database.follows.insert(
      links(18, peopleCount, jobCount).map(([person, job]) => ({
        watchersId: person,
        watchingId: job,
      })),
    );

    // Columns the database has and the schema does not declare (a migration
    // that ran before the application was deployed), called like the alias
    // of nested rows.
    for (const name of ["people", "jobs", "notes"]) {
      await isolated.driver.execute({
        sql: `ALTER TABLE "${name}" ADD COLUMN "row" int NOT NULL DEFAULT 7`,
        parameters: [],
      });
    }
  });

  afterAll(async () => {
    aliasNaming.reserved = false;
    await isolated?.close();
  });

  /** The rows of one query built and run under readable and under reserved names, which must agree. */
  const underBoth = async (build: () => PromiseLike<unknown>) => {
    const readable = await build();

    aliasNaming.reserved = true;

    try {
      expect(await build()).toEqual(readable as never);
    } finally {
      aliasNaming.reserved = false;
    }

    return readable as Handle;
  };

  test("nested rows are read whole beside a column called row that the schema does not declare", async () => {
    // PostgreSQL reads an unqualified `"row"` as a column of any table around
    // the nested rows before it reads it as their alias: `people`, `jobs` and
    // `notes` have such a column here. The alias is written `"row".*`.
    const first = { where: { id: 1 }, orderBy: { id: "asc" } };
    const withReporter = () =>
      database.jobs(
        (job: Handle) => ({
          id: job.id,
          reporter: job.reporter((person: Handle) => ({ name: person.name })),
        }),
        { orderBy: { id: "asc" } },
      );
    const named = (value: unknown) =>
      expect(value).toEqual({ name: expect.stringMatching(/^person \d$/) });

    // A list, an object, relations by their names, and one level down.
    const [listed] = await underBoth(() =>
      database.jobs(
        (job: Handle) => ({
          id: job.id,
          notes: job.notes((note: Handle) => ({ id: note.id })),
        }),
        { where: (job: Handle) => job.notes.some(), orderBy: { id: "asc" } },
      ),
    );

    expect(listed.notes[0]).toEqual({ id: expect.any(Number) });
    named((await underBoth(withReporter))[0].reporter);

    const [whole] = await underBoth(() =>
      database.jobs(
        (job: Handle) => ({
          id: job.id,
          reporter: job.reporter,
          notes: job.notes,
        }),
        first,
      ),
    );

    expect(whole.reporter).toMatchObject({ id: expect.any(Number) });
    expect(Array.isArray(whole.notes)).toBe(true);

    const [deep] = await underBoth(() =>
      database.people(
        (person: Handle) => ({
          id: person.id,
          reported: person.reported((job: Handle) => ({
            id: job.id,
            reporter: job.reporter((reporter: Handle) => ({
              name: reporter.name,
            })),
            notes: job.notes((note: Handle) => ({ id: note.id })),
          })),
        }),
        {
          where: (person: Handle) => person.reported.some(),
          orderBy: { id: "asc" },
        },
      ),
    );

    named(deep.reported[0].reporter);

    // In a $batch(), on a page, read as a CTE, and in a grouped query: the
    // last two returned the column's 7 in place of the object, without an error.
    const batched = await underBoth(() =>
      database.$batch((batch: Handle) => ({
        jobs: batch.jobs(
          (job: Handle) => ({
            id: job.id,
            reporter: job.reporter((person: Handle) => ({
              name: person.name,
            })),
          }),
          { orderBy: { id: "asc" } },
        ),
      })),
    );

    named(batched.jobs[0].reporter);
    named(
      (await underBoth(() => withReporter().page({ size: 2 }))).items[0]
        .reporter,
    );

    const [picked] = await underBoth(() => {
      const jobs = withReporter().cte("picked");

      return database.people(
        (person: Handle, { innerJoin }: Handle) => ({
          id: person.id,
          reporter: innerJoin(jobs, (job: Handle) => job.id.is(person.id))
            .reporter,
        }),
        { orderBy: { id: "asc" } },
      );
    });

    named(picked.reporter);

    const [grouped] = await underBoth(() =>
      database.jobs(
        (job: Handle, { count }: Handle) => ({
          id: job.id,
          total: count(),
          reporter: job.reporter((person: Handle) => ({ name: person.name })),
        }),
        {
          groupBy: (job: Handle) => [job.id, job.reporterId],
          orderBy: { id: "asc" },
        },
      ),
    );

    named(grouped.reporter);
  });

  test("nested rows that a sql`` template repeats in a grouped or DISTINCT query are read whole", async () => {
    // A grouped or DISTINCT query writes an expression it has already
    // rendered as the same text, also inside a template whose subquery reads
    // a table with a column `row` (`stickers` declares one).
    const again = (rows: unknown) =>
      sql`(SELECT ${rows} FROM stickers ORDER BY id LIMIT 1)`;
    const [object] = await underBoth(() =>
      database.notes(
        (note: Handle, { count }: Handle) => {
          const author = note.author((person: Handle) => ({
            name: person.name,
          }));

          return { id: note.id, total: count(), author, again: again(author) };
        },
        {
          groupBy: (note: Handle) => [note.id, note.authorId],
          orderBy: { id: "asc" },
        },
      ),
    );

    expect(object.again).toEqual(object.author);
    expect(object.author).toEqual({
      name: expect.stringMatching(/^person \d$/),
    });

    const [list] = await underBoth(() =>
      database.people(
        (person: Handle, { count }: Handle) => {
          const notes = person.notes((note: Handle) => ({ id: note.id }), {
            orderBy: { id: "asc" },
          });

          return { id: person.id, total: count(), notes, again: again(notes) };
        },
        {
          where: (person: Handle) => person.notes.some(),
          groupBy: (person: Handle) => [person.id],
          orderBy: { id: "asc" },
        },
      ),
    );

    expect(list.again).toEqual(list.notes);
    expect(list.notes[0]).toEqual({ id: expect.any(Number) });

    const [distinct] = await underBoth(() =>
      database.notes(
        (note: Handle) => {
          const author = note.author((person: Handle) => ({
            name: person.name,
          }));

          return { id: note.id, author, again: again(author) };
        },
        { distinct: true, orderBy: { id: "asc" } },
      ),
    );

    expect(distinct.again).toEqual(distinct.author);
  });

  test("generated relation queries return the same rows under readable and reserved names", async () => {
    const path = (kind: Kind, longest: number) => {
      const hops: string[] = [];
      let at = kind;

      for (let hop = below(longest) + 1; hop > 0; hop -= 1) {
        const names = Object.keys(shapes[at].one);

        if (!names.length) {
          break;
        }

        const name = pick(names);

        hops.push(name);
        at = shapes[at].one[name]!;
      }

      return { hops, end: at };
    };
    const compared = (kind: Kind, not = false): Filter => {
      const column = pick(Object.keys(shapes[kind].values));

      return {
        kind: "column",
        column,
        value: pick(shapes[kind].values[column]!),
        not,
      };
    };
    const filter = (kind: Kind, depth: number): Filter => {
      const roll = random();
      const lists = Object.keys(shapes[kind].many);

      if (roll < 0.35 || depth > 1) {
        return compared(kind, chance(0.3));
      }

      if (roll < 0.65 && Object.keys(shapes[kind].one).length) {
        const { hops, end } = path(kind, 2);
        const column = pick(Object.keys(shapes[end].values));

        return {
          kind: "path",
          hops,
          column,
          value: pick(shapes[end].values[column]!),
        };
      }

      if (!lists.length) {
        return compared(kind);
      }

      const relation = pick(lists);
      const mode = pick(["some", "none", "every"] as const);

      return {
        kind: mode,
        relation,
        ...(mode === "every" || chance(0.6)
          ? { inner: filter(shapes[kind].many[relation]!, depth + 1) }
          : {}),
      };
    };
    let fieldNumber = 0;
    /** `joins`: whether the fields may read a path, which adds a JOIN. */
    const draw = (kind: Kind, depth: number, joins = true): Fields => {
      const fields: Fields = [
        { name: "id", field: { kind: "column", column: "id" } },
      ];
      const paths = Object.keys(shapes[kind].one);
      const lists = Object.keys(shapes[kind].many);

      for (let left = below(depth ? 3 : 5) + 1; left > 0; left -= 1) {
        // Now and then a field is called like the alias of nested rows.
        const name = chance(0.03) ? "row" : `f${fieldNumber++}`;

        if (fields.some((field) => field.name === name)) {
          continue;
        }

        const roll = random();

        if (roll < 0.15) {
          fields.push({
            name,
            field: { kind: "column", column: pick(shapes[kind].columns) },
          });
        } else if (roll < 0.4 && paths.length && joins) {
          const { hops, end } = path(kind, 3);

          fields.push({
            name,
            field: { kind: "path", hops, column: pick(shapes[end].columns) },
          });
        } else if (roll < 0.5 && paths.length && depth < 3) {
          const relation = pick(paths);

          fields.push({
            name,
            field: {
              kind: "object",
              relation,
              fields: draw(shapes[kind].one[relation]!, depth + 1),
            },
          });
        } else if (roll < 0.72 && lists.length && depth < 3) {
          const relation = pick(lists);
          const target = shapes[kind].many[relation]!;

          fields.push({
            name,
            field: {
              kind: "list",
              relation,
              fields: draw(target, depth + 1),
              ...(chance(0.4) ? { where: filter(target, 1) } : {}),
              ...(chance(0.25) ? { limit: below(3) + 1 } : {}),
            },
          });
        } else if (roll < 0.88 && lists.length) {
          const relation = pick(lists);

          fields.push({
            name,
            field: {
              kind: pick(["count", "count", "exists", "sum"] as const),
              relation,
              ...(chance(0.4)
                ? { where: filter(shapes[kind].many[relation]!, 1) }
                : {}),
            },
          });
        } else {
          const index = below(fragments[kind].length);

          if (joins || !fragments[kind][index]!.joins) {
            fields.push({ name, field: { kind: "sql", index } });
          }
        }
      }

      return fields;
    };
    const textColumn: Record<Kind, string> = {
      people: "name",
      jobs: "title",
      notes: "body",
      stickers: "label",
      logs: "line",
    };
    const generated = /"__symmetria_(path|aggregate|junction)_\d/;
    const differing: string[] = [];
    let readable = 0;
    let reserved = 0;

    for (let index = 0; index < 400; index += 1) {
      const kind = pick([
        "people",
        "jobs",
        "jobs",
        "notes",
        "notes",
        "stickers",
        "logs",
      ] as const);
      const mode = pick([
        "rows",
        "rows",
        "rows",
        "count",
        "page",
        "batch",
        "update",
      ] as const);
      // page() takes a query of the root table without JOIN, LIMIT or OFFSET.
      const paged = mode === "page";
      const fields = draw(kind, 0, !paged);
      const where = chance(0.45) ? filter(kind, paged ? 2 : 0) : undefined;
      const cut =
        !paged && chance(0.3)
          ? {
              limit: below(5) + 1,
              ...(chance(0.5) ? { offset: below(4) } : {}),
            }
          : {};
      const build = (source: Handle = database) =>
        source[kind]((row: Handle) => project(kind, row, fields), {
          orderBy: { id: "asc" },
          ...(where ? { where: (row: Handle) => condition(row, where) } : {}),
          ...cut,
        });
      const run = async (naming: boolean) => {
        aliasNaming.reserved = naming;

        try {
          const query = build();
          const text: string = query.toSQL().sql;

          if (mode === "rows") {
            return { text, result: await query };
          }

          if (mode === "count") {
            return {
              text,
              result: [await query.count(), await query.exists()],
            };
          }

          if (mode === "page") {
            const first = await query.page({ size: 3 });

            // The cursor is the same under both namings, and each takes it.
            return {
              text,
              result: [
                first,
                first.nextCursor
                  ? await build().page({ size: 3, after: first.nextCursor })
                  : null,
              ],
            };
          }

          if (mode === "batch") {
            return {
              text,
              result: await database.$batch((batch: Handle) => ({
                rows: build(batch),
                total: batch[kind].count(),
                again: build(batch),
              })),
            };
          }

          // A write whose filter reads relations, undone again.
          const undone = Symbol("undone");
          let written: { id: number }[] = [];

          await database
            .$transaction(async (transaction: Handle) => {
              const change = { [textColumn[kind]]: "changed" };

              written = where
                ? await transaction[kind]
                    .update(change, {
                      where: (row: Handle) => condition(row, where),
                    })
                    .returning("id")
                : await transaction[kind]
                    .byId(1)
                    .update(change)
                    .returning("id");

              throw undone;
            })
            .catch((error: unknown) => {
              if (error !== undone) {
                throw error;
              }
            });

          return {
            text,
            result: [written.map((row) => row.id).sort(), await query],
          };
        } finally {
          aliasNaming.reserved = false;
        }
      };
      const now = await run(false);
      const before = await run(true);

      expect(before.text).toMatch(/ AS "__symmetria_|FROM "[^"]+" AS "/);

      // Nested rows are read qualified, never as a bare name.
      expect(now.text).not.toMatch(/\("(?:row|__symmetria_row)"\)/);

      if (generated.test(before.text)) {
        if (generated.test(now.text)) {
          reserved += 1;
        } else {
          readable += 1;
        }
      }

      if (!Bun.deepEquals(now.result, before.result, true)) {
        differing.push(`${mode} #${index}:\n${now.text}`);
      }
    }

    expect(differing).toEqual([]);
    // Many statements name every source readably; the rest keep a reserved
    // name where a rule says so (a relation's name too long or too odd).
    expect(readable).toBeGreaterThan(200);
    expect(reserved).toBeGreaterThan(50);
  }, 120_000);
});
