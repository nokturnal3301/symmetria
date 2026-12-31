import { expect, test } from "bun:test";
import {
  junction,
  many,
  maybe,
  schema,
  table,
  int,
  text,
  bigint,
  timestamptz,
  customType,
  sql,
  prepare,
  count,
  lag,
  lead,
  type SelectedColumn,
} from "../../../packages/runtime/src";
import {
  COLUMN_EXPRESSION,
  type ValueNode,
} from "../../../packages/runtime/src/query/expressions";
import { validateNode } from "../../../packages/runtime/src/query/select/scope";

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

test("column scopes remain enumerable, immutable and specific to their alias binding", () => {
  let captured: SelectedColumn | undefined;
  const first = database.users.as("writers")((writers) =>
    (() => {
      expect(Object.isFrozen(writers)).toBe(true);

      expect(Object.keys(writers)).toEqual([
        "id",
        "name",
        "nickname",
        "upperName",
      ]);

      const copied = { ...writers };

      expect(copied.id).toBe(writers.id);

      expect(copied.upperName).toBe(writers.upperName);

      captured = copied.id;

      expect(Reflect.set(writers, "id", copied.name)).toBe(false);

      return {
        id: copied.id,
        name: copied.name,
        nickname: copied.nickname,
        upperName: copied.upperName,
      };
    })(),
  );
  const compiled = first.toSQL();
  expect(compiled.sql).toContain('upper("writers"."name")');
  expect(() =>
    database.users.as("writers")((writers) => ({ value: captured! })),
  ).toThrow(/another query scope/);
  expect(first.toSQL()).toEqual(compiled);
});

test("shape projections preserve exact inference, computed fields and root aliases", () => {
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
  expect(query.toSQL().sql).toStartWith(
    'SELECT "users"."id" AS "id", "users"."name" AS "name", upper("users"."name") AS "upperName"',
  );
  const aliased = database.posts.as("articles")((articles, { join }) => {
    const _author = join(articles.author);

    return { title: articles.title, id: articles.id };
  });
  type Aliased = Assert<
    Equal<
      Awaited<ReturnType<typeof aliased.execute>>,
      { title: string; id: number }[]
    >
  >;
  expect(aliased.toSQL().sql).toStartWith(
    'SELECT "articles"."title" AS "title", "articles"."id" AS "id"',
  );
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
  expect(derived.scalar()).toBeDefined();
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
  expect(related.toSQL().parameters).toEqual([]);
  expect(related.toSQL().sql).toContain("LIMIT 2");
  const tree = schema({
    nodes: ({ nodes }) => ({
      id: int,
      title: text,
      parent: nodes.nullable.inverse("children"),
    }),
  });
  expect(
    tree.nodes
      .as("root")((root, { join }) => {
        const _parent = join(root.parent);

        return { title: root.title };
      })
      .toSQL().sql,
  ).toStartWith('SELECT "root"."title"');
  expect(() => database.users((users) => ({}))).toThrow(/at least one/);
  // @ts-expect-error no unknown column names
  expect(() => database.users((users) => ({ missing: users.missing }))).toThrow(
    /not a column or relation/,
  );
});

test("byId selects the full row and composes with projections, relations and prepared parameters", async () => {
  const connected = schema(
    { users, posts },
    {
      executor: async () => [
        { id: 7, name: "Ada", nickname: null, upperName: "ADA" },
      ],
    },
  );
  const query = connected.users.byId(7);
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof query.one>>,
      { id: number; name: string; nickname: string | null; upperName: string }
    >
  >;
  expect(await query.one()).toEqual({
    id: 7,
    name: "Ada",
    nickname: null,
    upperName: "ADA",
  });
  expect(query.toSQL().parameters).toEqual([7]);
  expect(query((users) => ({ name: users.name })).toSQL().sql).toStartWith(
    'SELECT "users"."name"',
  );
  expect(
    database.posts
      .byId(2)((posts) => ({ author: posts.author.name }))
      .toSQL().sql,
  ).toContain('INNER JOIN "users"');
  const prepared = prepare({ identifier: int }, (parameters) =>
    database.users.byId(parameters.identifier)((users) => ({
      name: users.name,
    })),
  );
  expect(prepared.toSQL({ identifier: 7 }).parameters).toEqual([7]);
  expect(
    database.users((users) => ({ id: users.id })).toSQL().sql,
  ).not.toContain("WHERE");
});

test("byId follows non-id, composite and inferred junction primary keys and encodes custom values", () => {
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
  expect(keyed.countries.byId("FR").toSQL().parameters).toEqual(["fr"]);
  expect(keyed.countries.byId("FR").toSQL().sql).toContain(
    '"countries"."code" = $1',
  );
  const query = keyed.memberships.byId({ tenantId: 2, personId: 4 })(
    (memberships) => ({ role: memberships.role }),
  );
  expect(query.toSQL().parameters).toEqual([2, 4]);
  expect(query.toSQL().sql).toContain(
    '"tenant_id" = $1 AND "memberships"."person_id" = $2',
  );
  expect(
    keyed.postTags.byId({ tagId: 2, postId: 4 }).toSQL().parameters,
  ).toEqual([2, 4]);
  // @ts-expect-error keyless tables cannot use byId
  expect(() => keyed.events.byId(1)).toThrow(/primary key/);
  // @ts-expect-error composite keys need every component
  expect(() => keyed.memberships.byId({ tenantId: 2 })).toThrow(/exactly/);
  expect(() =>
    // @ts-expect-error extra components are rejected
    keyed.memberships.byId({ tenantId: 2, personId: 4, role: "admin" }),
  ).toThrow(/exactly/);
});

test("columns of another query are rejected inside lag(), lead() and tuples when the query is built", () => {
  let foreign: SelectedColumn<bigint> | undefined;
  database.posts((posts) => {
    foreign = posts.views;

    return { id: posts.id };
  });
  // Built, never compiled: the compiler has its own, later check.
  expect(() =>
    database.users((users) => ({
      value: lag(foreign!).over({ orderBy: [users.id.ascending] }),
    })),
  ).toThrow(/"posts\.views" belongs to another query scope$/);
  expect(() =>
    database.users((users) => ({
      value: lead(users.id, 1, foreign as never).over({
        orderBy: [users.id.ascending],
      }),
    })),
  ).toThrow(/"posts\.views" belongs to another query scope$/);

  // Tuples are built internally (composite keys); their members are checked too.
  const column = (
    foreign as never as { [COLUMN_EXPRESSION]: { node: ValueNode } }
  )[COLUMN_EXPRESSION].node;

  expect(() => validateNode({ kind: "tuple", values: [column] }, {})).toThrow(
    /"posts\.views" belongs to another query scope$/,
  );
});

test("a column of another query's relation path is named as the query wrote it", () => {
  const orgs = table({ id: int.auto, name: text });
  const projects = table({ id: int.auto, name: text, org: orgs });
  const tasks = table({ id: int.auto, title: text, project: projects });
  const work = schema({ orgs, projects, tasks });
  type Leaked = SelectedColumn<string> & {
    is(value: string): unknown;
    ascending: unknown;
  };
  const foreign: Record<string, Leaked> = {};

  work.tasks((task) => {
    foreign.path = task.project.name;
    foreign.longer = task.project.org.name;

    return { id: task.id };
  });
  work.projects((project) => ({
    id: project.id,
    tasks: project.tasks((task) => {
      foreign.nested = task.title;
      foreign.nestedPath = task.project.name;

      return { title: task.title };
    }),
  }));
  work.orgs(({ id }) => ({ id }), {
    where: ({ projects }) =>
      projects.some((project) => {
        foreign.quantified = project.name;

        return project.name.is("x");
      }),
  });
  work.tasks.as("job")((job) => {
    foreign.aliased = job.title;
    foreign.aliasedPath = job.project.name;

    return { id: job.id };
  });

  // The plan knows a path by a reserved name (`__symmetria_path_0`), which
  // the message printed; the statement and the query never show it. A path
  // is named from the row its callback received.
  for (const [column, written] of [
    ["path", "project.name"],
    ["longer", "project.org.name"],
    ["nested", "tasks.title"],
    ["nestedPath", "project.name"],
    ["quantified", "projects.name"],
    ["aliased", "job.title"],
    ["aliasedPath", "project.name"],
  ] as const) {
    // When the query is built, and when the compiler meets the column.
    expect(() => work.orgs(() => ({ value: foreign[column]! }))).toThrow(
      `symmetria: column "${written}" belongs to another query scope`,
    );
    expect(() =>
      work
        .orgs(({ id }) => ({ id }), {
          where: () => foreign[column]!.is("x") as never,
        })
        .toSQL(),
    ).toThrow(
      `symmetria: column "${written}" belongs to another query scope; use a distinct alias for correlated queries`,
    );
    expect(() =>
      work.orgs(({ id }) => ({ id }), {
        orderBy: () => foreign[column]!.ascending as never,
      }),
    ).toThrow(`symmetria: column "${written}" belongs to another query scope`);
  }
});

test("a projection field left as a function says what was written and what to write", () => {
  const field = (name: string) => `symmetria: projection field "${name}"`;

  // A relation's method without its call: the relation and the method, not the result key.
  expect(() =>
    database.users((users) => ({
      id: users.id,
      postCount: users.posts.count as never,
    })),
  ).toThrow(
    `${field("postCount")}: posts.count is a function: write posts.count()`,
  );
  expect(() =>
    database.posts((posts) => ({ has: posts.author.exists as never })),
  ).toThrow(
    `${field("has")}: author.exists is a function: write author.exists()`,
  );
  expect(() =>
    database.users((users) => ({ views: users.posts.sum as never })),
  ).toThrow(
    `${field("views")}: posts.sum is a function: write posts.sum.<column>`,
  );
  expect(() =>
    database.users((users) => ({ any: users.posts.some as never })),
  ).toThrow(`${field("any")}: posts.some is a function: write posts.some(…)`);
  // Of a filtered relation and of a relation behind a path, by the method's own name.
  expect(() =>
    database.users((users) => ({
      recent: users.posts({ limit: 2 }).count as never,
    })),
  ).toThrow(
    `${field("recent")}: count is a relation's method, not a value: call it, as in relation.count()`,
  );
  expect(() =>
    database.posts((posts) => ({ others: posts.author.posts.count as never })),
  ).toThrow(
    `${field("others")}: count is a relation's method, not a value: call it, as in relation.count()`,
  );

  // A tool without its call.
  expect(() =>
    database.users((users) => ({ id: users.id, total: count as never })),
  ).toThrow(`${field("total")}: count is a function: write count()`);
  expect(() =>
    database.users((users, { coalesce }) => ({ name: coalesce as never })),
  ).toThrow(`${field("name")}: coalesce is a function: write coalesce(…)`);
  expect(() =>
    database.users((users, { rowNumber }) => ({
      position: rowNumber as never,
    })),
  ).toThrow(
    `${field("position")}: rowNumber is a function: write rowNumber().over(…)`,
  );

  // A column's method without its call.
  expect(() =>
    database.posts((posts) => ({ more: posts.views.plus as never })),
  ).toThrow(
    `${field("more")}: plus is a column's method, not a value: call it on its column, as in column.plus(…)`,
  );
  expect(() =>
    database.users((users) => ({ shout: users.name.toUpperCase as never })),
  ).toThrow(
    `${field("shout")}: toUpperCase is a column's method, not a value: call it on its column, as in column.toUpperCase(…)`,
  );

  // Any other function, also inside a nested object.
  expect(() =>
    database.users((users) => ({
      id: users.id,
      nested: { later: (() => users.id) as never },
    })),
  ).toThrow(
    `${field("later")} is a function, not a value: call it and select what it returns`,
  );

  // A to-many relation read as a path is undefined in JavaScript.
  expect(() =>
    database.users((users) => ({
      id: users.id,
      first: (users.posts as never as { title: never }).title,
    })),
  ).toThrow(
    `${field("first")} is undefined; selected fields must be SQL expressions, objects or selected queries. A to-many relation (posts) is a list and has no column paths, so posts.<column> is undefined: select from it, as in posts((row) => ({ … })), or return it by its name for its rows`,
  );
  // A table without one keeps the plain message, as other values do.
  expect(() =>
    database.posts((posts) => ({ id: posts.id, missing: undefined as never })),
  ).toThrow(
    `${field("missing")} is undefined; selected fields must be SQL expressions, objects or selected queries`,
  );
  // A column in a template string or beside + is refused where it is read
  // (see the JavaScript-operator tests); any other object that became text
  // is named here.
  expect(() =>
    database.users((users) => ({ label: `${users.name}!` as never })),
  ).toThrow(
    'symmetria: "users.name" was used with a JavaScript operator, which builds no SQL',
  );
  expect(() =>
    database.users(() => ({ label: `${{ name: "Ada" }}!` as never })),
  ).toThrow(
    `${field("label")} is the string "[object Object]!": JavaScript's + and template strings do not build SQL, so join text with column.concat(…) and add numbers with column.plus(…); selected fields must be SQL expressions, objects or selected queries`,
  );
  expect(() =>
    database.users((users) => ({ id: users.id, one: 1 as never })),
  ).toThrow(
    `${field("one")} is a number; selected fields must be SQL expressions, objects or selected queries`,
  );

  // Fields that are really empty keep their own message.
  expect(() =>
    database.users((users) => ({ id: users.id, empty: {} as never })),
  ).toThrow("symmetria: a projection requires at least one field");
  expect(() =>
    database.users((users) => ({ id: users.id, empty: [] as never })),
  ).toThrow("symmetria: a projection requires at least one field");
});

test("a relation returned by its name selects the related row, as a shape of its own columns does", () => {
  const sqlOf = (query: {
    toSQL: () => { sql: string; parameters: unknown[] };
  }) => query.toSQL();

  // To-one: an object or null; the row's own columns and computed fields.
  const byName = sqlOf(
    database.posts((post) => ({ title: post.title, author: post.author })),
  );

  expect(byName).toEqual(
    sqlOf(
      database.posts((post) => ({
        title: post.title,
        author: post.author((_, { row }) => row),
      })),
    ),
  );
  expect(byName).toEqual({
    sql: `SELECT "posts"."title" AS "title", (SELECT row_to_json("row".*) FROM (SELECT "author"."id" AS "id", "author"."name" AS "name", "author"."nickname" AS "nickname", upper("author"."name") AS "upperName"\nFROM "users" AS "author"\nWHERE "posts"."author_id" = "author"."id") AS "row") AS "author"\nFROM "posts"`,
    parameters: [],
  });

  // To-many: a list; under another key the key names the field.
  expect(
    sqlOf(database.users((user) => ({ name: user.name, written: user.posts }))),
  ).toEqual(
    sqlOf(
      database.users((user) => ({
        name: user.name,
        written: user.posts((_, { row }) => row),
      })),
    ),
  );
  // A filtered relation keeps its filter, order and limit.
  expect(
    sqlOf(
      database.users((user) => ({
        name: user.name,
        recent: user.posts({
          where: (post) => post.title.startsWith("a"),
          orderBy: (post) => post.id.desc,
          limit: 2,
        }),
      })),
    ),
  ).toEqual(
    sqlOf(
      database.users((user) => ({
        name: user.name,
        recent: user.posts((_, { row }) => row, {
          where: (post) => post.title.startsWith("a"),
          orderBy: (post) => post.id.desc,
          limit: 2,
        }),
      })),
    ),
  );
  // At every level, inside a nested object, next to a path through the same
  // relation, twice, under an alias and through a reusable shape.
  expect(
    sqlOf(
      database.users((user) => ({
        posts: user.posts((post) => ({
          title: post.title,
          author: post.author,
        })),
        group: { posts: user.posts },
      })),
    ),
  ).toEqual(
    sqlOf(
      database.users((user) => ({
        posts: user.posts((post) => ({
          title: post.title,
          author: post.author((_, { row }) => row),
        })),
        group: { posts: user.posts((_, { row }) => row) },
      })),
    ),
  );
  expect(
    sqlOf(
      database.posts((post) => ({
        name: post.author.name,
        author: post.author,
        again: post.author,
        writer: post.author.as("writer"),
      })),
    ),
  ).toEqual(
    sqlOf(
      database.posts((post) => ({
        name: post.author.name,
        author: post.author((_, { row }) => row),
        again: post.author((_, { row }) => row),
        writer: post.author.as("writer")((_, { row }) => row),
      })),
    ),
  );

  const card = database.posts.shape((post) => ({
    title: post.title,
    author: post.author,
  }));

  expect(sqlOf(database.posts(card, { limit: 1 }))).toEqual(
    sqlOf(
      database.posts(
        (post) => ({
          title: post.title,
          author: post.author((_, { row }) => row),
        }),
        { limit: 1 },
      ),
    ),
  );
  expect(
    sqlOf(
      database.posts.as("p")((post) => ({
        title: post.title,
        author: post.author,
      })),
    ).sql,
  ).toContain(`WHERE "p"."author_id" = "author"."id"`);

  // A nested result is no value to order or group by.
  expect(() =>
    database.posts((post) => ({ title: post.title, author: post.author }), {
      orderBy: (_, { selected }) =>
        (selected as never as { author: { asc: never } }).author.asc,
    }),
  ).toThrow(
    'symmetria: selected field "author" is a nested result; orderBy, groupBy and having take scalar fields',
  );
  // RETURNING reads the written row alone, as before.
  expect(() =>
    database.posts
      .update({ title: "t" })
      .where((post) => post.id.is(1))
      .returning(((post: { title: never; author: never }) => ({
        title: post.title,
        author: post.author,
      })) as never),
  ).toThrow(
    'symmetria: "posts.author" is a relation; RETURNING use columns of "posts" only',
  );
  expect(() =>
    database.posts
      .update({ title: "t" })
      .where((post) => post.id.is(1))
      .returning(card as never),
  ).toThrow(
    "symmetria: RETURNING shapes require row-local expressions without relations, aggregates, windows or query options",
  );
});

test("a relation named then does not make its row look like a promise", () => {
  // `pull` writes this relation for a foreign-key column then_id. A row
  // returned whole holds the relation's handle under `then`, a function, as
  // a promise holds its method.
  const steps = table({ id: int.auto, label: text, jobs: many });
  const flows = schema(
    { steps, jobs: table({ id: int.auto, then: maybe(steps.jobs) }) },
    { executor: async () => [] },
  );
  const jobs = `(SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "jobs"."id" AS "id", "jobs"."then_id" AS "thenId"\nFROM "jobs"\nWHERE "steps"."id" = "jobs"."then_id") AS "row") AS "jobs"`;

  expect(flows.steps(({ id, jobs }) => ({ id, jobs })).toSQL().sql).toBe(
    `SELECT "steps"."id" AS "id", ${jobs}\nFROM "steps"`,
  );
  expect(flows.jobs((_, { row }) => ({ ...row })).toSQL().sql).toBe(
    `SELECT "jobs"."id" AS "id", "jobs"."then_id" AS "thenId"\nFROM "jobs"`,
  );
  expect(
    flows.jobs(({ id, then }) => ({ id, label: then.label })).toSQL().sql,
  ).toBe(
    `SELECT "jobs"."id" AS "id", "then"."label" AS "label"\nFROM "jobs"\nLEFT JOIN "steps" AS "then" ON "jobs"."then_id" = "then"."id"`,
  );
  // A callback that is really asynchronous is still refused.
  expect(() =>
    flows.steps((async ({ id }: { id: unknown }) => ({ id })) as never).toSQL(),
  ).toThrow("symmetria: a shape callback must synchronously return an object");
});

test("an aggregate beside a value of each row is refused without a groupBy", async () => {
  const refused = (fields: string, aggregate: string, fix: string) =>
    `symmetria: ${fields} of each row, selected beside the aggregate "${aggregate}" without a groupBy; ${fix}`;

  // The query that PostgreSQL would refuse with 42803, refused where it is
  // compiled or run: until then a later call may still add the groupBy.
  expect(() =>
    database
      .posts((post, { count }) => ({ title: post.title, n: count() }))
      .toSQL(),
  ).toThrow(
    refused(
      'field "title" is a value',
      "n",
      "add groupBy: ({ title }) => [title], or aggregate it too (minimum(), maximum())",
    ),
  );
  expect(() =>
    database
      .posts((post, { sum }) => ({
        title: post.title,
        authorId: post.authorId,
        views: sum(post.views),
      }))
      .toSQL(),
  ).toThrow(
    refused(
      'fields "title" and "authorId" are values',
      "views",
      "add groupBy: ({ title, authorId }) => [title, authorId], or aggregate them too (minimum(), maximum())",
    ),
  );
  // A path, an expression and a renamed column are grouped through the selected fields.
  expect(() =>
    database
      .posts((post, { count, maximum }) => ({
        author: post.author.name,
        shout: post.title.toUpperCase(),
        "first-id": post.id,
        latest: maximum(post.createdAt),
        n: count(),
      }))
      .toSQL(),
  ).toThrow(
    refused(
      'fields "author", "shout" and "first-id" are values',
      "latest",
      'add groupBy: (_, { selected }) => [selected.author, selected.shout, selected["first-id"]], or aggregate them too (minimum(), maximum())',
    ),
  );
  // A nested object names its field.
  expect(() =>
    database
      .posts((post, { count }) => ({
        about: { title: post.title },
        n: count(),
      }))
      .toSQL(),
  ).toThrow(
    refused(
      'field "about" is a value',
      "n",
      "add a groupBy with the columns it reads, or aggregate it too (minimum(), maximum())",
    ),
  );
  // Inside a relation's shape, for the relation's own rows: no later call
  // can group them, so the shape itself is refused.
  expect(() =>
    database.users((user) => ({
      name: user.name,
      posts: user.posts((post, { count }) => ({
        title: post.title,
        n: count(),
      })),
    })),
  ).toThrow(refused('field "title" is a value', "n", "add groupBy"));

  // A groupBy given by a later call is seen: options append across calls.
  const ungrouped = database.posts((post, { count }) => ({
    title: post.title,
    n: count(),
  }));
  const groupedLater = ungrouped({ groupBy: (post) => [post.title] });

  expect(groupedLater.toSQL().sql).toBe(
    `SELECT "posts"."title" AS "title", COUNT(*) AS "n"\nFROM "posts"\nGROUP BY "posts"."title"`,
  );
  // The query it was made from is still refused wherever it is used: every
  // way of running it, a prepared statement, and inside another query.
  const message = refused('field "title" is a value', "n", "add groupBy");

  expect(() => ungrouped.toSQL()).toThrow(message);
  expect(() => ungrouped.prepare()).toThrow(message);
  await expect(Promise.resolve(ungrouped)).rejects.toThrow(message);
  await expect(ungrouped.execute()).rejects.toThrow(message);
  await expect(ungrouped.first()).rejects.toThrow(message);
  await expect(ungrouped.one()).rejects.toThrow(message);
  await expect(ungrouped.maybeOne()).rejects.toThrow(message);
  await expect(
    ungrouped({ orderBy: (post) => post.id.ascending }).page({ size: 2 }),
  ).rejects.toThrow(message);
  expect(() => ungrouped.as("totals")).toThrow(message);
  expect(() => ungrouped.cte("totals")).toThrow(message);
  expect(() =>
    database.users((user) => ({ name: user.name, totals: ungrouped })),
  ).toThrow(message);
  expect(() =>
    database.users((user) => ({ id: user.id }), {
      where: (_, { exists }) => exists(ungrouped),
    }),
  ).toThrow(message);
  // Checked once more, it says the same.
  expect(() => ungrouped.toSQL()).toThrow(message);
  // The shape of aggregate() is all the grouping there will be: PostgreSQL
  // answers for a plain column there.
  await expect(
    database.posts.aggregate((post, { count }) => ({
      title: post.title,
      n: count(),
    })),
  ).rejects.toThrow("configure a query executor");

  // Grouped, the same fields are a query.
  const grouped = `SELECT "posts"."title" AS "title", COUNT(*) AS "n"\nFROM "posts"\nGROUP BY "posts"."title"`;

  expect(
    database
      .posts((post, { count }) => ({ title: post.title, n: count() }), {
        groupBy: (post) => [post.title],
      })
      .toSQL().sql,
  ).toBe(grouped);
  expect(
    database
      .posts({ groupBy: (post) => [post.title] })((post, { count }) => ({
        title: post.title,
        n: count(),
      }))
      .toSQL().sql,
  ).toBe(grouped);

  // Nothing to refuse: aggregates alone, constants, windows, a relation's
  // aggregate (a subquery), and a column of the query around a relation's shape.
  const accepted = [
    () =>
      database.posts((post, { count, sum }) => ({
        n: count(),
        views: sum(post.views),
      })),
    () =>
      database.posts((post, { count, sql }) => ({
        one: sql<number>`1`,
        n: count(),
      })),
    () =>
      database.posts((post, { count }) => ({
        title: post.title,
        n: count().over({ partitionBy: [post.authorId] }),
      })),
    () =>
      database.users((user) => ({
        name: user.name,
        posts: user.posts.count(),
      })),
    () =>
      database.users((user) => ({
        name: user.name,
        totals: user.posts((post, { count }) => ({
          owner: user.name,
          n: count(),
        })),
      })),
    // Hand-written SQL may hold the aggregate, or the column inside one:
    // PostgreSQL decides.
    () =>
      database.posts((post, { count, sql }) => ({
        longest: sql<string>`max(${post.title})`,
        n: count(),
      })),
    () =>
      database.posts((post, { sql }) => ({
        title: post.title,
        n: sql<number>`count(*)`,
      })),
  ];

  for (const build of accepted) {
    expect(build().toSQL().sql).toStartWith("SELECT ");
  }
});
