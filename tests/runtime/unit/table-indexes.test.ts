import { expect, test } from "bun:test";
import {
  junction,
  link,
  schema,
  table,
  one,
  maybe,
  many,
  self,
  index,
  operatorClass,
  int,
  text,
  uuid,
  bool,
  bigint,
  jsonb,
  customType,
  timestamptz,
  sql,
  createIndexesSQL,
  type QueryColumn,
  type TableSnapshot,
} from "../../../packages/runtime/src";
import { diffSchemas, emptySnapshot } from "../../../packages/kit/src";

const model = schema({
  users: table({ id: uuid.v4, email: text }).indexes((users) => ({
    lowerEmail: index(sql<string>`lower(${users.email})`).unique,
  })),
  posts: ({ users }) =>
    table({
      id: int.auto,
      title: text,
      author: users,
      published: bool.default(false),
      createdAt: timestamptz.now,
    }).indexes((posts) => ({
      byAuthorDate: index(posts.authorId, posts.createdAt.descending).include(
        posts.title,
      ),
      feed: index(posts.createdAt.descending).where(posts.published.is(true)),
    })),
});

type AreEqual<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Expect<Condition extends true> = Condition;
type PostRow = Expect<
  AreEqual<
    typeof model.posts.$row,
    {
      id: number;
      title: string;
      authorId: string;
      published: boolean;
      createdAt: Date;
    }
  >
>;
type PostInsert = Expect<
  AreEqual<
    typeof model.posts.$insert,
    {
      id?: undefined;
      title: string;
      authorId: string;
      published?: boolean | undefined;
      createdAt?: Date | undefined;
    }
  >
>;
const query = model.posts((posts, { leftJoin }) => {
  const author = leftJoin(posts.author);

  return { title: posts.title, email: author.email };
});
type SelectedRow = Expect<
  AreEqual<
    Awaited<ReturnType<typeof query.execute>>,
    { title: string; email: string | null }[]
  >
>;

test("table-local indexes use resolved columns and table-prefixed names", () => {
  expect(
    model
      .$createIndexes()
      .toSQL()
      .map((query) => query.sql),
  ).toEqual([
    'CREATE INDEX "posts_by_author_date_idx" ON "posts" USING btree ("author_id", "created_at" DESC) INCLUDE ("title")',
    'CREATE INDEX "posts_feed_idx" ON "posts" USING btree ("created_at" DESC) WHERE "published" = TRUE',
    'CREATE UNIQUE INDEX "users_lower_email_idx" ON "users" USING btree ((lower("email")))',
  ]);
  expect(
    model
      .$snapshot()
      .tables.find((table) => table.name === "posts")
      ?.columns.map((column) => column.name),
  ).not.toContain("indexes");
  expect(query.toSQL().sql).toContain('LEFT JOIN "users" AS "author"');
  const plan = diffSchemas(emptySnapshot(), model.$snapshot());
  expect(plan.up).toContain(model.$createIndexes().toSQL()[0]!.sql);
  expect(plan.down).toContain('DROP TABLE "posts"');
  const withoutIndexes = model.$snapshot();

  for (const table of withoutIndexes.tables) {
    table.indexes = [];
  }

  // The saved SQL says that dropping an index no longer declared loses no data.
  expect(diffSchemas(model.$snapshot(), withoutIndexes).up).toContain(
    '-- symmetria: caution: index "posts_by_author_date_idx" is no longer declared; dropping it loses no data, but queries that used it can get slower.\nDROP INDEX "posts_by_author_date_idx"',
  );
});

test("table builders and index chains are reusable, immutable and deferred", () => {
  let evaluations = 0;
  const columns = { id: int.auto, value: text };
  const base = table(columns);
  const indexed = base.indexes((records) => {
    evaluations++;

    return { byValue: index(records.value) };
  });
  const extended = indexed.indexes((records) => ({
    byIdentity: index(records.id),
  }));
  expect(evaluations).toBe(0);
  columns.value = text.unique;
  expect(schema({ records: base }).$createIndexes().toSQL()).toEqual([]);
  const first = schema({ records: indexed });
  expect(evaluations).toBe(1);
  expect(
    first
      .$snapshot()
      .tables[0]?.columns.find((column) => column.name === "value")?.unique,
  ).toBe(false);
  expect(schema({ records: indexed }).$snapshot()).toEqual(first.$snapshot());
  expect(schema({ records: extended }).$createIndexes().toSQL()).toHaveLength(
    2,
  );
  const reused = schema({ first: indexed, second: indexed });
  expect(
    reused
      .$snapshot()
      .tables.flatMap((table) => table.indexes?.map((index) => index.sqlName)),
  ).toEqual(["first_by_value_idx", "second_by_value_idx"]);
  const snapshot = first.$snapshot();
  snapshot.tables[0]!.indexes = [];
  expect(first.$createIndexes().toSQL()).toHaveLength(1);
});

test("index callbacks run after cyclic, self and junction references are resolved", () => {
  const cyclic = schema({
    users: ({ teams }) =>
      table({ id: uuid.v4, team: teams.nullable.inverse("members") }).indexes(
        (users) => ({ byTeam: index(users.teamId) }),
      ),
    teams: ({ users }) =>
      table({ id: int.auto, owner: users.inverse("ownedTeams") }).indexes(
        (teams) => ({ byOwner: index(teams.ownerId) }),
      ),
    categories: ({ categories }) =>
      table({
        id: int.auto,
        parent: categories.nullable.inverse("children"),
      }).indexes((categories) => ({
        byParent: index(categories.parentId).where(
          categories.parentId.isNot(null),
        ),
      })),
    memberships: ({ users, teams }) =>
      junction({ user: users, team: teams }).indexes((memberships) => ({
        byTeam: index(memberships.teamId, memberships.userId),
      })),
  });
  type TeamIdentifier = Expect<
    AreEqual<typeof cyclic.users.$row.teamId, number | null>
  >;
  type OwnerIdentifier = Expect<
    AreEqual<typeof cyclic.teams.$row.ownerId, string>
  >;
  type JunctionRow = Expect<
    AreEqual<typeof cyclic.memberships.$row, { userId: string; teamId: number }>
  >;
  expect(
    cyclic
      .$createIndexes()
      .toSQL()
      .map((query) => query.sql),
  ).toContain(
    'CREATE INDEX "memberships_by_team_idx" ON "memberships" USING btree ("team_id", "user_id")',
  );
  expect(
    cyclic.$snapshot().tables.find((table) => table.name === "memberships")
      ?.junction,
  ).toBe(true);
  expect(
    cyclic
      .users((users, { leftJoin }) => {
        const teams = leftJoin(users.teams);

        return { id: teams.id };
      })
      .toSQL().sql,
  ).toContain('JOIN "memberships"');
});

test("local and schema-level indexes share name validation and ownership rules", () => {
  const records = table({ id: int, value: text }).indexes((records) => ({
    byValue: index(records.value),
  }));
  expect(() =>
    schema({
      records: records.indexes((records) => ({ byValue: index(records.id) })),
    }),
  ).toThrow(/duplicate SQL index/);
  expect(() =>
    schema(
      { records },
      { indexes: ({ records }) => ({ recordsByValueIdx: index(records.id) }) },
    ),
  ).toThrow(/duplicate SQL index/);
  expect(() =>
    schema({
      records: table({ id: int }).indexes((records) => ({
        byId: index(records.id),
        by_id: index(records.id),
      })),
    }),
  ).toThrow(/duplicate SQL index/);
  expect(() => schema({ records, recordsByValueIdx: { id: int } })).toThrow(
    /duplicate SQL index/,
  );
  expect(
    schema(
      { records },
      { indexes: ({ records }) => ({ extraIndex: index(records.id) }) },
    )
      .$createIndexes()
      .toSQL(),
  ).toHaveLength(2);
  let captured: QueryColumn<number, "id">;
  const source = table({ id: int }).indexes((columns) => {
    captured = columns.id;

    return {};
  });
  const invalid = table({ id: int }).indexes(() => ({
    external: index(captured),
  }));
  expect(() => schema({ source, invalid })).toThrow(/columns must come from/);
});

test("a column named indexes is available in callbacks and query rows", () => {
  const local = schema({
    records: table({ id: int, indexes: text }).indexes((records) => ({
      byIndexes: index(records.indexes),
    })),
  });
  type RowMatches = Expect<
    AreEqual<typeof local.records.$row, { id: number; indexes: string }>
  >;
  expect(local.$createIndexes().toSQL()[0]?.sql).toBe(
    'CREATE INDEX "records_by_indexes_idx" ON "records" USING btree ("indexes")',
  );
  expect(
    local.records((records) => ({ indexes: records.indexes })).toSQL().sql,
  ).toContain('"indexes" AS "indexes"');
});

test("local index expressions use scalar and referenced custom codecs", () => {
  const identifier = customType<{ value: string }>("text", {
    encode: (value) => value.value.toUpperCase(),
    decode: (value) => ({ value: String(value) }),
  });
  const local = schema({
    users: table({ id: identifier }).indexes((users) => ({
      matching: index(users.id).where(users.id.is({ value: "hello" })),
    })),
    posts: ({ users }) =>
      table({ id: int, author: users, metadata: jsonb<unknown>() }).indexes(
        (posts) => ({
          matching: index(posts.authorId).where(
            posts.authorId.is({ value: "hello" }),
          ),
          metadata: index(posts.metadata).using("gin"),
        }),
      ),
  });
  expect(
    local
      .$createIndexes()
      .toSQL()
      .map((query) => query.sql),
  ).toEqual([
    'CREATE INDEX "posts_matching_idx" ON "posts" USING btree ("author_id") WHERE "author_id" = E\'HELLO\'',
    'CREATE INDEX "posts_metadata_idx" ON "posts" USING gin ("metadata")',
    'CREATE INDEX "users_matching_idx" ON "users" USING btree ("id") WHERE "id" = E\'HELLO\'',
  ]);
});

test("standalone tables also retain their local indexes and codecs", () => {
  const identifier = customType<{ value: string }>("text", {
    encode: (value) => value.value.toUpperCase(),
    decode: (value) => ({ value: String(value) }),
  });
  const users = table({ id: identifier });
  const posts = table({ id: int, author: users }).indexes((posts) => ({
    byAuthor: index(posts.authorId).where(
      posts.authorId.is({ value: "hello" }),
    ),
  }));
  expect(createIndexesSQL(schema({ users, posts }).$snapshot())[0]?.sql).toBe(
    'CREATE INDEX "posts_by_author_idx" ON "posts" USING btree ("author_id") WHERE "author_id" = E\'HELLO\'',
  );
});

/** `name (keys)` of every index of a table, in snapshot order. */
const indexesOf = (
  model: { $snapshot: () => { tables: readonly TableSnapshot[] } },
  table: string,
): string[] =>
  (
    model.$snapshot().tables.find((entry) => entry.name === table)!.indexes ??
    []
  ).map(
    (entry) =>
      `${entry.sqlName} ${entry.method === "btree" ? "" : `${entry.method} `}(${entry.keys.join(", ")})${entry.where === undefined ? "" : ` WHERE ${entry.where}`}`,
  );

test("a reference gets no index of its own when a declared index leads with its column", () => {
  const users = table({ id: int.auto, email: text.unique, posts: many });
  const columns = {
    id: int.auto,
    author: one(users.posts),
    title: text,
    published: bool.default(false),
    views: bigint.default(0n),
  };

  // Without a declared index the reference is indexed by itself, as before.
  expect(indexesOf(schema({ users, posts: table(columns) }), "posts")).toEqual([
    'posts_author_id_idx ("author_id")',
  ]);
  // The README example: the declared index serves every lookup by author.
  expect(
    indexesOf(
      schema({
        users,
        posts: table(columns).indexes(({ authorId, published, id }) => ({
          latest: index(authorId, published, id.descending),
        })),
      }),
      "posts",
    ),
  ).toEqual(['posts_latest_idx ("author_id", "published", "id" DESC)']);

  // Either direction of the leading key, INCLUDE and UNIQUE serve them too.
  for (const declared of [
    (posts: any) => index(posts.authorId.descending, posts.id),
    (posts: any) => index(posts.authorId.ascending.nullsFirst),
    (posts: any) => index(posts.authorId).include(posts.title),
    (posts: any) => index(posts.authorId, posts.title).unique,
    (posts: any) => index(posts.authorId).with({ fillfactor: 80 }),
  ]) {
    expect(
      indexesOf(
        schema({
          users,
          posts: table(columns).indexes((posts) => ({ own: declared(posts) })),
        }),
        "posts",
      ).map((entry) => entry.split(" ")[0]),
    ).toEqual(["posts_own_idx"]);
  }

  // An index of the schema options counts as one declared on the table.
  expect(
    indexesOf(
      schema(
        { users, posts: table(columns) },
        {
          indexes: ({ posts }) => ({
            posts_by_author: index(posts.authorId, posts.views),
          }),
        },
      ),
      "posts",
    ),
  ).toEqual(['posts_by_author ("author_id", "views")']);
});

test("an index that does not serve every lookup by the reference leaves its own index in place", () => {
  const users = table({ id: uuid.v7, posts: many });
  const columns = {
    id: int.auto,
    author: one(users.posts),
    title: text,
    deleted: bool.default(false),
  };
  const kept = (declared: (posts: any) => any) =>
    indexesOf(
      schema({
        users,
        posts: table(columns).indexes((posts) => ({ own: declared(posts) })),
      }),
      "posts",
    );
  const own = 'posts_author_id_idx ("author_id")';

  // Partial: it holds only some rows.
  expect(
    kept((posts) =>
      index(posts.authorId, posts.title).where(posts.deleted.is(false)),
    ),
  ).toEqual([
    own,
    'posts_own_idx ("author_id", "title") WHERE "deleted" = FALSE',
  ]);
  // An expression over the column, a cast or a collation among them.
  expect(
    kept((posts) => index(sql<string>`(${posts.authorId}::text)`, posts.title)),
  ).toEqual([own, 'posts_own_idx ((("author_id"::text)), "title")']);
  expect(
    kept((posts) => index(sql<string>`${posts.title} COLLATE "C"`)),
  ).toEqual([own, 'posts_own_idx (("title" COLLATE "C"))']);
  // A named operator class, even the type's default one.
  expect(
    kept((posts) => index(operatorClass(posts.authorId, "uuid_ops"))),
  ).toEqual([own, 'posts_own_idx ("author_id")']);
  // Another method.
  expect(kept((posts) => index(posts.authorId).using("hash"))).toEqual([
    own,
    'posts_own_idx hash ("author_id")',
  ]);
  // The column further down the key list.
  expect(kept((posts) => index(posts.title, posts.authorId))).toEqual([
    own,
    'posts_own_idx ("title", "author_id")',
  ]);
});

test("a declared index on the reference alone is kept, also under the automatic name", () => {
  const users = table({ id: int.auto, posts: many });
  const columns = { id: int.auto, author: one(users.posts), title: text };
  const both = schema({
    users,
    posts: table(columns).indexes(({ authorId, title }) => ({
      // The way to keep the one-column index next to a wider one.
      authorId: index(authorId),
      byTitle: index(authorId, title),
    })),
  });

  expect(indexesOf(both, "posts")).toEqual([
    'posts_author_id_idx ("author_id")',
    'posts_by_title_idx ("author_id", "title")',
  ]);
  // Declared alone it takes the place, and the name, of the automatic one.
  expect(
    indexesOf(
      schema({
        users,
        posts: table(columns).indexes(({ authorId }) => ({
          authorId: index(authorId),
        })),
      }),
      "posts",
    ),
  ).toEqual(['posts_author_id_idx ("author_id")']);
  // .noIndex with a declared index is what it was.
  expect(
    indexesOf(
      schema({
        users,
        posts: table({
          ...columns,
          author: one(users.posts).noIndex,
        }).indexes(({ authorId }) => ({ authorId: index(authorId) })),
      }),
      "posts",
    ),
  ).toEqual(['posts_author_id_idx ("author_id")']);
  // A name is still taken once: an index that does not replace the automatic
  // one cannot have its name, and two declared indexes cannot share one.
  expect(() =>
    schema({
      users,
      posts: table(columns).indexes(({ title }) => ({
        authorId: index(title),
      })),
    }),
  ).toThrow('symmetria: duplicate SQL index name "posts_author_id_idx"');
  expect(() =>
    schema({
      users,
      posts: table(columns).indexes(({ authorId, title }) => ({
        authorId: index(authorId, title),
        author_id: index(authorId),
      })),
    }),
  ).toThrow('symmetria: duplicate SQL index name "posts_author_id_idx"');
  expect(() =>
    schema(
      { users, posts: table(columns) },
      {
        indexes: ({ users }) => ({ posts_author_id_idx: index(users.id) }),
      },
    ),
  ).toThrow('symmetria: duplicate SQL index name "posts_author_id_idx"');
});

test("primary keys, unique references, self references and column indexes follow the same rule", () => {
  const orgs = table({ id: int.auto, items: many, settings: one });
  const model = schema({
    orgs,
    // A composite primary key that starts with the reference serves its lookups.
    items: table({
      org: one(orgs.items),
      sku: text,
      label: text.index,
    }).primaryKey((items) => [items.orgId, items.sku]),
    // One that only contains it does not.
    stock: ({ orgs }) =>
      table({ sku: text, org: orgs.index, amount: int }).primaryKey((stock) => [
        stock.sku,
        stock.orgId,
      ]),
    // A unique reference has its constraint's index, as before.
    settings: table({ id: int.auto, org: one(orgs.settings).unique }),
    // A self reference is a reference like any other.
    nodes: table({
      id: int.auto,
      parent: maybe(self.children),
      children: many,
      title: text,
    }).indexes(({ parentId, title }) => ({ tree: index(parentId, title) })),
    // A column declared with .index keeps the index it asks for.
    notes: table({ id: int.auto, topic: text.index, body: text }).indexes(
      ({ topic, body }) => ({ byTopic: index(topic, body) }),
    ),
  });

  expect(indexesOf(model, "items")).toEqual(['items_label_idx ("label")']);
  expect(indexesOf(model, "stock")).toEqual(['stock_org_id_idx ("org_id")']);
  expect(indexesOf(model, "settings")).toEqual([]);
  expect(indexesOf(model, "nodes")).toEqual([
    'nodes_tree_idx ("parent_id", "title")',
  ]);
  expect(indexesOf(model, "notes")).toEqual([
    'notes_topic_idx ("topic")',
    'notes_by_topic_idx ("topic", "body")',
  ]);
});

test("the rule reads SQL names: preserve casing, named tables and named columns", () => {
  const preserved = schema(
    {
      users: table({ id: int.auto }).named("app_users"),
      posts: ({ users }) =>
        table({
          id: int.auto,
          author: one(users),
          editor: one(users.column("EditedBy").inverse("edited")),
          reviewer: one(users.inverse("reviewed")),
          createdAt: timestamptz.now,
        })
          .named("Posts")
          .indexes(({ authorId, editorId, createdAt }) => ({
            byAuthor: index(authorId, createdAt.descending),
            byEditor: index(editorId),
          })),
    },
    { casing: "preserve" },
  );

  expect(indexesOf(preserved, "posts")).toEqual([
    'Posts_reviewerId_idx ("reviewerId")',
    'Posts_byAuthor_idx ("authorId", "createdAt" DESC)',
    'Posts_byEditor_idx ("EditedBy")',
  ]);
});

test("a junction's second key is indexed together with the first", () => {
  const labels = table({ id: int.auto, name: text, tasks: many });
  const tasks = table({ id: int.auto, labels: many(labels.tasks) });
  const orgs = table({ id: int.auto, members: many });
  const people = table({
    id: int.auto,
    orgs: many,
    followers: many,
    following: many,
  });
  const model = schema({
    labels,
    tasks,
    orgs,
    people,
    // Extra columns stay out of the index.
    memberships: link(orgs.members, people.orgs, {
      joinedAt: timestamptz.now,
    }),
    // Both keys point at one table.
    follows: link(people.followers, people.following),
  });

  expect(indexesOf(model, "tasksLabels")).toEqual([
    'tasks_labels_labels_id_tasks_id_idx ("labels_id", "tasks_id")',
  ]);
  expect(indexesOf(model, "memberships")).toEqual([
    'memberships_members_id_orgs_id_idx ("members_id", "orgs_id")',
  ]);
  expect(indexesOf(model, "follows")).toEqual([
    'follows_followers_id_following_id_idx ("followers_id", "following_id")',
  ]);
  expect(
    model
      .$createIndexes()
      .toSQL()
      .map((query) => query.sql),
  ).toContain(
    'CREATE INDEX "tasks_labels_labels_id_tasks_id_idx" ON "tasks_labels" USING btree ("labels_id", "tasks_id")',
  );

  // A junction that many() declares has no table to hang .indexes() on: the
  // one-column index of an earlier release is kept through the schema's
  // own indexes, under its name.
  expect(
    indexesOf(
      schema(
        { labels, tasks },
        {
          indexes: ({ tasksLabels }) => ({
            tasks_labels_labels_id_idx: index(tasksLabels.labelsId),
          }),
        },
      ),
      "tasksLabels",
    ),
  ).toEqual(['tasks_labels_labels_id_idx ("labels_id")']);

  const declared = (
    indexes: (link: any) => Record<string, ReturnType<typeof index>>,
    casing?: "preserve",
  ) =>
    indexesOf(
      schema(
        {
          posts: { id: int.auto },
          tags: { id: int.auto },
          postTags: ({ posts, tags }) =>
            junction({
              post: posts,
              tag: tags.column("Tag"),
              addedAt: timestamptz.now,
            })
              .named("PostTags")
              .indexes(indexes),
        },
        casing ? { casing } : {},
      ),
      "postTags",
    );

  // Named after both SQL column names, under either casing.
  expect(declared(() => ({}))).toEqual([
    'PostTags_Tag_post_id_idx ("Tag", "post_id")',
  ]);
  expect(declared(() => ({}), "preserve")).toEqual([
    'PostTags_Tag_postId_idx ("Tag", "postId")',
  ]);
  // A declared index that leads with the second key stands for it, as
  // before: the one-column index an earlier release created can be kept so.
  expect(declared((link) => ({ tagId: index(link.tagId) }))).toEqual([
    'PostTags_tag_id_idx ("Tag")',
  ]);
  // An index on another column changes nothing.
  expect(declared((link) => ({ recent: index(link.addedAt) }))).toEqual([
    'PostTags_recent_idx ("added_at")',
    'PostTags_Tag_post_id_idx ("Tag", "post_id")',
  ]);
});

test("only an index that serves every lookup by a junction's second key stands for its own index", () => {
  const indexes = (
    declared: (link: any) => any,
    second: (tags: any) => any = (tags) => tags,
  ) =>
    indexesOf(
      schema({
        posts: { id: int.auto },
        tags: { id: int.auto },
        postTags: ({ posts, tags }) =>
          junction({
            post: posts,
            tag: second(tags),
            addedAt: timestamptz.now,
          }).indexes((link) => ({ own: declared(link) })),
      }),
      "postTags",
    );
  const reverse = 'post_tags_tag_id_post_id_idx ("tag_id", "post_id")';

  // The rule every reference follows: a btree over every row that leads
  // with the column itself, in either direction, unique or not.
  expect(indexes((link) => index(link.tagId.descending))).toEqual([
    'post_tags_own_idx ("tag_id" DESC)',
  ]);
  expect(indexes((link) => index(link.tagId, link.addedAt).unique)).toEqual([
    'post_tags_own_idx ("tag_id", "added_at")',
  ]);
  // A partial index, an expression, another method and a named operator
  // class do not serve every lookup, so the junction keeps its own index.
  expect(
    indexes((link) => index(link.tagId).where(link.postId.above(5))),
  ).toEqual(['post_tags_own_idx ("tag_id") WHERE "post_id" > 5', reverse]);
  expect(indexes((link) => index(sql<number>`(${link.tagId} + 1)`))).toEqual([
    'post_tags_own_idx ((("tag_id" + 1)))',
    reverse,
  ]);
  expect(indexes((link) => index(link.tagId).using("hash"))).toEqual([
    'post_tags_own_idx hash ("tag_id")',
    reverse,
  ]);
  expect(
    indexes((link) => index(operatorClass(link.tagId, "int4_ops"))),
  ).toEqual(['post_tags_own_idx ("tag_id")', reverse]);
  // A unique second key has its constraint's index, like a unique reference.
  expect(
    indexes(
      (link) => index(link.addedAt),
      (tags) => tags.unique,
    ),
  ).toEqual(['post_tags_own_idx ("added_at")']);
  // And with .index on the second key the answer is the same.
  expect(
    indexes(
      (link) => index(link.tagId).using("hash"),
      (tags) => tags.index,
    ),
  ).toEqual([reverse, 'post_tags_own_idx hash ("tag_id")']);
  expect(
    indexes(
      (link) => index(link.tagId, link.addedAt),
      (tags) => tags.index,
    ),
  ).toEqual(['post_tags_own_idx ("tag_id", "added_at")']);
});

test("derived names of junction indexes over 63 bytes end in a hash", () => {
  const long = "a".repeat(28);
  const model = schema({
    left: { id: int.auto },
    right: { id: int.auto },
    [long]: ({ left, right }: any) =>
      junction({ [`${long}Left`]: left, [`${long}Right`]: right }),
  } as never) as { $snapshot: () => any };
  const [only] = model.$snapshot().tables.find((entry: any) => entry.junction)
    .indexes as { sqlName: string; keys: string[] }[];

  expect(Buffer.byteLength(only!.sqlName)).toBeLessThanOrEqual(63);
  expect(only!.sqlName).toMatch(/^a{28}_a{21}_[0-9a-f]{12}$/);
  expect(only!.keys).toHaveLength(2);
});
