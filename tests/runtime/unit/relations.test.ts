import { expect, test } from "bun:test";
import {
  junction,
  link,
  schema,
  table,
  self,
  one,
  maybe,
  many,
  int,
  text,
  bool,
  bigint,
  timestamptz,
  sql,
  prepare,
  type SelectedColumn,
} from "../../../packages/runtime/src";
import { compileShape } from "../../../packages/runtime/src/query/compile";
import {
  aliasNaming,
  ReadableNames,
} from "../../../packages/runtime/src/query/compile/aliases";
import { QUERY_PLAN } from "../../../packages/runtime/src/query/plan/types";

type Equal<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Assert<Condition extends true> = Condition;

const countries = table({ code: text.primaryKey, label: text });
const users = table({
  id: int.auto,
  name: text,
  country: countries.nullable,
}).computed((users) => ({ upperName: sql<string>`upper(${users.name})` }));
const posts = table({
  id: int.auto,
  title: text,
  author: users,
  editor: users.nullable.inverse("edited"),
  published: bool,
  visits: bigint,
  createdAt: timestamptz,
});
const profiles = table({ id: int.auto, user: users.unique, bio: text });
const tags = table({ id: int.auto, label: text });
const postTags = junction({ post: posts, tag: tags });
const model = schema({ countries, users, posts, profiles, tags, postTags });

test("automatic paths infer nullable ancestry and deduplicate joins across query clauses", () => {
  const query = model.posts(
    (posts) => ({
      title: posts.title,
      author: posts.author.name,
      upper: posts.author.upperName,
      country: posts.author.country.label,
      editor: posts.editor.name,
      editorCountry: posts.editor.country.label,
    }),
    {
      where: (posts) => posts.author.name.is("Ada"),
      orderBy: (posts) => posts.author.name.ascending,
    },
  );
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof query.execute>>,
      {
        title: string;
        author: string;
        upper: string;
        country: string | null;
        editor: string | null;
        editorCountry: string | null;
      }[]
    >
  >;
  const compiled = query.toSQL();
  expect(compiled.sql.match(/INNER JOIN/g)).toHaveLength(1);
  expect(compiled.sql.match(/LEFT JOIN/g)).toHaveLength(3);
  expect(compiled.sql).toContain('"country_id" = "author_country"."code"');
  expect(compiled.sql).toContain('upper("author"."name")');
  expect(compiled.parameters).toEqual(["Ada"]);
  expect(
    model.posts((posts) => ({ title: posts.title })).toSQL().sql,
  ).not.toContain("JOIN");
  const explicit = model.posts((posts, { join }) => {
    const author = join(posts.author);

    return {
      first: posts.author.name,
      second: author.name,
    };
  });
  expect(explicit.toSQL().sql.match(/JOIN/g)).toHaveLength(1);
  expect(
    model
      .posts((posts, { join }) => {
        const country = join(posts.author.country);

        return { label: country.label };
      })
      .toSQL()
      .sql.match(/JOIN/g),
  ).toHaveLength(2);
});

test("filtered fields share a LEFT JOIN without changing the ordinary path", () => {
  const query = prepare({ name: text }, ({ name }) =>
    model.posts(
      (post) => {
        const writer = post.author({ where: { name } });
        return {
          name: writer.name,
          upper: writer.upperName,
          author: post.author.name,
        };
      },
      { where: { published: true } },
    ),
  );
  const compiled = query.toSQL({ name: "Ada" });
  expect(compiled.sql.match(/LEFT JOIN/g)).toHaveLength(1);
  expect(compiled.sql.match(/INNER JOIN/g)).toHaveLength(1);
  expect(compiled.sql).toMatch(
    /LEFT JOIN "users".* ON .*"author_id".* AND .*"name" = \$1/,
  );
  expect(compiled.sql).toContain('WHERE "posts"."published" = $2');
  expect(compiled.parameters).toEqual(["Ada", true]);
  expect(query.toSQL({ name: "Lin" }).parameters).toEqual(["Lin", true]);
});

test("a relation filter alone stays lazy and does not add a join to nested reads", () => {
  const query = model.posts(({ editor }) => {
    const match = editor({ where: { name: "Ada" } });
    return { card: match(({ name }) => ({ name })), present: match.exists() };
  });
  expect(query.toSQL().sql).not.toContain("JOIN");
  expect(query.toSQL().parameters).toEqual(["Ada", "Ada"]);
});

test("nested collections preserve shape, codecs, per-parent limit and independent siblings", async () => {
  const database = schema(
    { countries, users, posts, profiles, tags, postTags },
    {
      executor: async () => [
        {
          name: "Ada",
          recent: [
            {
              title: "One",
              visits: "9007199254740993",
              createdAt: "2026-01-01T00:00:00.000Z",
              author: "Ada",
              tags: [{ label: "sql" }],
            },
          ],
          all: [],
        },
      ],
    },
  );
  const query = database.users((users) => ({
    name: users.name,
    recent: users.posts(
      (posts) => ({
        title: posts.title,
        visits: posts.visits,
        createdAt: posts.createdAt,
        author: posts.author.name,
        tags: posts.tags((tags) => ({ label: tags.label })),
      }),
      {
        where: (posts) => posts.published.is(true),
        orderBy: (posts) => posts.id.descending,
        limit: 3,
      },
    ),
    all: users.posts((posts) => ({ id: posts.id })),
  }));
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof query.execute>>,
      {
        name: string;
        recent: {
          title: string;
          visits: bigint;
          createdAt: Date;
          author: string;
          tags: { label: string }[];
        }[];
        all: { id: number }[];
      }[]
    >
  >;
  const compiled = query.toSQL();
  expect(compiled.sql).toContain("json_agg");
  expect(compiled.sql).toContain("ORDER BY");
  expect(compiled.parameters).toEqual([true]);
  expect(await query.one()).toEqual({
    name: "Ada",
    recent: [
      {
        title: "One",
        visits: 9007199254740993n,
        createdAt: new Date("2026-01-01"),
        author: "Ada",
        tags: [{ label: "sql" }],
      },
    ],
    all: [],
  });
});

test("reverse one paths, self references and method-name columns are accessible", () => {
  const reverse = model.users((users) => ({
    bio: users.profiles.bio,
  }));
  type Reverse = Assert<
    Equal<Awaited<ReturnType<typeof reverse.execute>>, { bio: string | null }[]>
  >;
  expect(reverse.toSQL().sql).toContain('LEFT JOIN "profiles"');
  const tree = schema({
    nodes: ({ nodes }) => ({
      id: int.auto,
      name: text,
      parent: nodes.nullable.inverse("children"),
    }),
  });
  const query = tree.nodes((nodes) => ({
    grandparent: nodes.parent.parent.name,
    children: nodes.children((children) => ({
      name: children.name,
      grandchildren: children.children((children) => ({ name: children.name })),
    })),
  }));
  type Tree = Assert<
    Equal<
      Awaited<ReturnType<typeof query.execute>>,
      {
        grandparent: string | null;
        children: { name: string; grandchildren: { name: string }[] }[];
      }[]
    >
  >;
  expect(query.toSQL().sql).toContain('FROM "nodes" AS "children_2"');
  const reserved = schema({
    owners: { id: int, count: int },
    items: ({ owners }) => ({ id: int, owner: owners }),
  });
  expect(
    reserved
      .items((items) => ({
        owner: items.owner((owner) => ({ count: owner.count })),
      }))
      .toSQL().sql,
  ).toContain('"count"');
});

test("quantifiers use EXISTS and every treats SQL NULL as a counterexample", () => {
  const query = model.users(
    (users) => ({
      id: users.id,
    }),
    {
      where: (users) => [
        users.posts.some((posts) =>
          posts.tags.none((tags) => tags.label.is("hidden")),
        ),
        users.posts.every((posts) => posts.editor.name.is("Ada")),
      ],
    },
  );
  expect(query.toSQL().sql).toContain("NOT EXISTS");
  expect(query.toSQL().sql).toContain("IS NOT TRUE");
  expect(query.toSQL().parameters).toEqual(["hidden", "Ada"]);
  const paged = model.users((users) => ({
    count: users.posts({ limit: 2, offset: 1 }).count(),
    present: users.posts({ limit: 0 }).exists(),
  }));
  expect(paged.toSQL().sql).toContain('AS "__symmetria_count"');
  expect(paged.toSQL().parameters).toEqual([]);
  expect(paged.toSQL().sql).toContain("LIMIT 2\nOFFSET 1");
  expect(paged.toSQL().sql).toContain("LIMIT 0");
});

test("prepared relation projections keep parameters and query ownership", () => {
  const query = prepare({ name: text, size: int }, (parameters) =>
    model.users((users) => ({
      posts: users.posts(
        (posts) => ({
          title: posts.title,
        }),
        {
          where: (posts) => posts.author.name.is(parameters.name),
          limit: parameters.size,
        },
      ),
    })),
  );
  expect(query.toSQL({ name: "Ada", size: 2 }).parameters).toEqual(["Ada", 2]);
  expect(() => query.toSQL({ name: "Ada", size: -1 })).toThrow(/nonnegative/);
  let foreign!: SelectedColumn;
  model.posts((posts) =>
    (() => {
      foreign = posts.author.name;

      return { foreign: foreign };
    })(),
  );
  expect(() => model.posts((posts) => ({ foreign: foreign }))).toThrow(
    /another query scope/,
  );
  const branch = model.posts({ where: (posts) => posts.author.id.above(0) });
  const expanded = branch((posts) => ({ label: posts.author.country.label }));
  expect(expanded.toSQL().sql.match(/JOIN/g)).toHaveLength(2);
  expect(
    branch((posts) => ({ title: posts.title }))
      .toSQL()
      .sql.match(/JOIN/g),
  ).toHaveLength(1);
});

test("a many-to-many count(), exists(), some() and none() read the link table alone when rowSecurity is false", () => {
  const tables = { countries, users, posts, profiles, tags, postTags };
  const open = schema(tables, { rowSecurity: false });
  const linked = (database: typeof model) =>
    database
      .tags(
        (tag) => ({
          id: tag.id,
          posts: tag.posts.count(),
          used: tag.posts.exists(),
        }),
        {
          where: (tag) => [
            tag.label.is("x"),
            tag.posts.some(),
            tag.posts.none(),
          ],
        },
      )
      .toSQL().sql;
  const links = 'FROM "post_tags"\nWHERE "tags"."id" = "post_tags"."tag_id")';
  const joined =
    'FROM "post_tags"\nINNER JOIN "posts" ON "post_tags"."post_id" = "posts"."id"\nWHERE "tags"."id" = "post_tags"."tag_id")';
  const statement = (rows: string) =>
    `SELECT "tags"."id" AS "id", (SELECT COUNT(*) AS "count"\n${rows} AS "posts", EXISTS (SELECT 1 AS "present"\n${rows} AS "used"\nFROM "tags"\nWHERE "tags"."label" = $1 AND EXISTS (SELECT 1 AS "present"\n${rows} AND NOT EXISTS (SELECT 1 AS "present"\n${rows}`;

  // The option left out: a policy may hide a post, so the JOIN that finds it stays.
  expect(linked(model)).toBe(statement(joined));
  expect(linked(schema(tables, { rowSecurity: true }))).toBe(statement(joined));
  // The link's required foreign key proves the post is there.
  expect(linked(open)).toBe(statement(links));

  const counted = (database: typeof model, options?: Record<string, unknown>) =>
    database.tags(
      (tag) => ({
        id: tag.id,
        posts: (options ? tag.posts(options as never) : tag.posts).count(),
      }),
      { where: { id: 1 } },
    );
  const far = 'INNER JOIN "posts"';

  // Whatever reads the far table keeps it: a filter, an ordering under a
  // limit, an aggregate of its columns, a predicate of some().
  expect(counted(open, { where: { published: true } }).toSQL().sql).toContain(
    far,
  );
  expect(
    counted(open, { orderBy: { title: "asc" }, limit: 2 }).toSQL().sql,
  ).toContain(far);
  expect(counted(open, { limit: 2 }).toSQL().sql).not.toContain(far);
  expect(
    open
      .tags((tag) => ({ visits: tag.posts.sum.visits }), { where: { id: 1 } })
      .toSQL().sql,
  ).toContain(far);
  expect(
    open
      .tags((tag) => ({ id: tag.id }), {
        where: (tag) => tag.posts.some((post) => post.published.is(true)),
      })
      .toSQL().sql,
  ).toContain(far);

  // A $scope() on the far table is a filter the library can see: the JOIN
  // stays whatever the option says.
  const scoped = open.$scope({ posts: (post) => post.published.is(true) });

  expect(counted(scoped).toSQL()).toEqual({
    sql: 'SELECT "tags"."id" AS "id", (SELECT COUNT(*) AS "count"\nFROM "post_tags"\nINNER JOIN "posts" ON ("post_tags"."post_id" = "posts"."id" AND "posts"."published" = $1)\nWHERE "tags"."id" = "post_tags"."tag_id") AS "posts"\nFROM "tags"\nWHERE "tags"."id" = $2',
    parameters: [true, 1],
  });
  expect(() => schema(tables, { rowSecurity: "off" as never })).toThrow(
    "symmetria: rowSecurity must be true or false",
  );
});

// A schema made to provoke name clashes: relations named like tables, like
// each other but for case, and too long or too odd to be an SQL alias.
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
  aRelationNameThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAName: many,
  aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA: many,
  aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB: many,
});
const stickers = table({ id: int.auto, label: text, jobs: many });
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
  cells: many,
});
// A table with a column called like the alias of nested rows.
const cells = table({
  id: int.auto,
  row: int.default(0),
  job: one(jobs.cells),
});
// A junction table called like a relation of another table.
const follows = link(people.watching, jobs.watchers);
const notes = table({
  id: int.auto,
  body: text,
  job: one(jobs.notes),
  author: one(people.notes),
  follows: maybe(people.followed),
  excluded: maybe(people.barred),
});
// A table called like a relation of another table.
const author = table({ id: int.auto, pen: text });
const named = schema(
  { people, stickers, jobs, cells, follows, notes, author },
  { casing: "preserve" },
);
const listed = (note: { id: SelectedColumn<number> }) => ({ id: note.id });

test("a statement calls the sources Symmetria names by their relations", () => {
  // A path by its relations, the rows of a relation by its name, a junction
  // by its table, nested rows `row`; a table read under its own name has no
  // alias. The same relation read twice is two sources: the second is numbered.
  expect(
    named
      .jobs((job) => ({
        title: job.title,
        assignee: job.assignee.name,
        boss: job.assignee.boss.name,
        grandparent: job.parent.parent.title,
        stickers: job.stickers((sticker) => ({ label: sticker.label })),
        open: job.children((child) => ({ id: child.id }), {
          where: (child) => child.title.is("open"),
        }),
        done: job.children(
          (child) => ({ id: child.id, by: child.reporter.name }),
          { where: (child) => child.title.is("done") },
        ),
      }))
      .toSQL().sql,
  ).toBe(
    [
      `SELECT "jobs"."title" AS "title", "assignee"."name" AS "assignee", "assignee_boss"."name" AS "boss", "parent_parent"."title" AS "grandparent", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "stickers"."label" AS "label"`,
      'FROM "jobsStickers"',
      'INNER JOIN "stickers" ON "jobsStickers"."stickersId" = "stickers"."id"',
      `WHERE "jobs"."id" = "jobsStickers"."jobsId") AS "row") AS "stickers", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "children"."id" AS "id"`,
      'FROM "jobs" AS "children"',
      `WHERE "jobs"."id" = "children"."parentId" AND "children"."title" = $1) AS "row") AS "open", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "children_2"."id" AS "id", "reporter"."name" AS "by"`,
      'FROM "jobs" AS "children_2"',
      'INNER JOIN "people" AS "reporter" ON "children_2"."reporterId" = "reporter"."id"',
      'WHERE "jobs"."id" = "children_2"."parentId" AND "children_2"."title" = $2) AS "row") AS "done"',
      'FROM "jobs"',
      'LEFT JOIN "people" AS "assignee" ON "jobs"."assigneeId" = "assignee"."id"',
      'LEFT JOIN "people" AS "assignee_boss" ON "assignee"."bossId" = "assignee_boss"."id"',
      'LEFT JOIN "jobs" AS "parent" ON "jobs"."parentId" = "parent"."id"',
      'LEFT JOIN "jobs" AS "parent_parent" ON "parent"."parentId" = "parent_parent"."id"',
    ].join("\n"),
  );

  // One source read in two places of a statement keeps its name in both, as
  // it kept its reserved name.
  expect(
    named
      .people((person) => ({ id: person.id, notes: person.notes.count() }), {
        where: (person) => person.notes.some((note) => note.body.is("x")),
      })
      .toSQL().sql,
  ).toBe(
    [
      'SELECT "people"."id" AS "id", (SELECT COUNT(*) AS "count"',
      'FROM "notes"',
      'WHERE "people"."id" = "notes"."authorId") AS "notes"',
      'FROM "people"',
      'WHERE EXISTS (SELECT 1 AS "present"',
      'FROM "notes"',
      'WHERE "people"."id" = "notes"."authorId" AND "notes"."body" = $1)',
    ].join("\n"),
  );
});

test("a readable name is no other source, table or CTE of the statement", () => {
  // `notes` is the statement's own table, `author` and `follows` are other
  // tables of the schema, and `excluded` is the row an upsert proposes: the
  // sources that would be called so are numbered, or keep the reserved name.
  // The junction is read under its own table's name.
  expect(
    named
      .notes((note) => ({
        id: note.id,
        author: note.author.name,
        siblings: note.job.notes.count(),
        follows: note.follows.name,
        watching: note.author.watching((job) => ({ id: job.id })),
        barred: note.excluded.name,
      }))
      .toSQL().sql,
  ).toBe(
    [
      'SELECT "notes"."id" AS "id", "author_2"."name" AS "author", (SELECT COUNT(*) AS "count"',
      'FROM "notes" AS "notes_2"',
      `WHERE "job"."id" = "notes_2"."jobId") AS "siblings", "follows_2"."name" AS "follows", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "watching"."id" AS "id"`,
      'FROM "follows"',
      'INNER JOIN "jobs" AS "watching" ON "follows"."watchingId" = "watching"."id"',
      'WHERE "author_2"."id" = "follows"."watchersId") AS "row") AS "watching", "__symmetria_path_3"."name" AS "barred"',
      'FROM "notes"',
      'INNER JOIN "people" AS "author_2" ON "notes"."authorId" = "author_2"."id"',
      'INNER JOIN "jobs" AS "job" ON "notes"."jobId" = "job"."id"',
      'LEFT JOIN "people" AS "follows_2" ON "notes"."followsId" = "follows_2"."id"',
      'LEFT JOIN "people" AS "__symmetria_path_3" ON "notes"."excludedId" = "__symmetria_path_3"."id"',
    ].join("\n"),
  );

  // An alias and a CTE name the caller chose stay theirs.
  expect(
    named
      .jobs((job, { leftJoin }) => {
        const assignee = leftJoin(named.people.as("assignee"), (person) =>
          person.id.is(job.reporterId),
        );
        const lead = leftJoin(
          named
            .people((person) => ({ id: person.id, name: person.name }))
            .cte("lead"),
          (person) => person.id.is(job.reporterId),
        );

        return {
          id: job.id,
          chosen: assignee.name,
          listed: lead.name,
          assignee: job.assignee.name,
          lead: job.lead.name,
        };
      })
      .toSQL().sql,
  ).toBe(
    [
      'WITH "lead" AS (SELECT "people"."id" AS "id", "people"."name" AS "name"',
      'FROM "people")',
      'SELECT "jobs"."id" AS "id", "assignee"."name" AS "chosen", "lead"."name" AS "listed", "assignee_2"."name" AS "assignee", "lead_2"."name" AS "lead"',
      'FROM "jobs"',
      'LEFT JOIN "people" AS "assignee" ON ("assignee"."id" = "jobs"."reporterId")',
      'LEFT JOIN "lead" ON ("lead"."id" = "jobs"."reporterId")',
      'LEFT JOIN "people" AS "assignee_2" ON "jobs"."assigneeId" = "assignee_2"."id"',
      'LEFT JOIN "people" AS "lead_2" ON "jobs"."leadId" = "lead_2"."id"',
    ].join("\n"),
  );

  // PostgreSQL keeps 63 bytes of a name: a longer relation name is no alias
  // (two such names could become one), and a numbered name is cut to fit, so
  // two names that share their first bytes still get different numbers. A
  // name that is not letters, digits and `_` is no alias either; names that
  // differ only in case are different names, as every alias is quoted.
  const text_ = named
    .people((person) => ({
      id: person.id,
      far: person.aRelationNameThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAName(
        (job) => ({
          lead: job.lead.name,
          Lead: job.Lead.name,
          odd: job["odd name"].name,
        }),
      ),
      a: person.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA(
        (job) => ({ id: job.id }),
      ),
      a2: person.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA(
        (job) => ({ id: job.id }),
        { where: { title: "x" } },
      ),
      b: person.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB(
        (job) => ({ id: job.id }),
      ),
      b2: person.aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB(
        (job) => ({ id: job.id }),
        { where: { title: "x" } },
      ),
    }))
    .toSQL().sql;
  const aliases = [...text_.matchAll(/FROM "jobs" AS "([^"]+)"/g)].map(
    (match) => match[1]!,
  );

  expect(aliases).toEqual([
    "__symmetria_aggregate_0",
    "aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXA",
    "aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByte_2",
    "aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByteXB",
    "aRelationNameOfExactlySixtyThreeBytesThatDiffersInItsLastByte_3",
  ]);
  expect(aliases.every((alias) => Buffer.byteLength(alias) <= 63)).toBe(true);
  expect(text_).toContain(
    [
      'LEFT JOIN "people" AS "lead" ON "__symmetria_aggregate_0"."leadId" = "lead"."id"',
      'LEFT JOIN "people" AS "Lead" ON "__symmetria_aggregate_0"."LeadId" = "Lead"."id"',
      'LEFT JOIN "people" AS "__symmetria_path_1_2" ON "__symmetria_aggregate_0"."odd nameId" = "__symmetria_path_1_2"."id"',
    ].join("\n"),
  );
});

test("a relation read many times in one statement is numbered on, each number tried once", () => {
  // Sixty lists of one relation, as a large `$batch()` has them: `notes`,
  // `notes_2` … `notes_60`, none left with a reserved name, and the name of
  // another table (`author`, `follows`) passed over once, not for each source.
  const text_ = named
    .people((person) => ({
      id: person.id,
      ...Object.fromEntries(
        Array.from({ length: 60 }, (_, position) => [
          `list${position}`,
          person.notes((note) => ({
            id: note.id,
            author: note.author.name,
            follows: note.follows.name,
          })),
        ]),
      ),
    }))
    .toSQL().sql;
  const aliases = (table_: string) =>
    [
      ...text_.matchAll(
        new RegExp(`"${table_}"(?: AS "([^"]+)")?(?:\\n| ON )`, "g"),
      ),
    ].map((match) => match[1] ?? table_);

  expect(text_).not.toContain("__symmetria_");
  expect(aliases("notes")).toEqual([
    "notes",
    ...Array.from({ length: 59 }, (_, position) => `notes_${position + 2}`),
  ]);
  expect(new Set(aliases("people")).size).toBe(120);
  expect(aliases("people").slice(0, 4)).toEqual([
    "author_2",
    "follows_2",
    "author_3",
    "follows_3",
  ]);
});

test("hand-written SQL keeps reading its own tables beside readable names", () => {
  // The template reads `notes` in a subquery of its own, correlated with the
  // nested note. Were that source called `notes` too, the condition would
  // compare the template's table with itself: a name the template contains
  // is taken, so the source is numbered and the condition still reads it.
  expect(
    named
      .jobs((job) => ({
        id: job.id,
        assignee: job.assignee.name,
        notes: job.notes((note) => ({
          later: sql<number>`(SELECT count(*) FROM notes WHERE notes."jobId" = ${note.jobId} AND notes.id > ${note.id})`,
          author: note.author.name,
        })),
      }))
      .toSQL().sql,
  ).toBe(
    [
      `SELECT "jobs"."id" AS "id", "assignee"."name" AS "assignee", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT (SELECT count(*) FROM notes WHERE notes."jobId" = "notes_2"."jobId" AND notes.id > "notes_2"."id") AS "later", "author_2"."name" AS "author"`,
      'FROM "notes" AS "notes_2"',
      'INNER JOIN "people" AS "author_2" ON "notes_2"."authorId" = "author_2"."id"',
      'WHERE "jobs"."id" = "notes_2"."jobId") AS "row") AS "notes"',
      'FROM "jobs"',
      'LEFT JOIN "people" AS "assignee" ON "jobs"."assigneeId" = "assignee"."id"',
    ].join("\n"),
  );

  // A template that spells a reserved name out still reads that source.
  expect(
    named
      .jobs((job) => ({
        assignee: job.assignee.name,
        lead: job.lead.name,
        same: sql<number>`"__symmetria_path_0"."id"`,
      }))
      .toSQL().sql,
  ).toBe(
    [
      'SELECT "__symmetria_path_0"."name" AS "assignee", "lead"."name" AS "lead", "__symmetria_path_0"."id" AS "same"',
      'FROM "jobs"',
      'LEFT JOIN "people" AS "__symmetria_path_0" ON "jobs"."assigneeId" = "__symmetria_path_0"."id"',
      'LEFT JOIN "people" AS "lead" ON "jobs"."leadId" = "lead"."id"',
    ].join("\n"),
  );

  // A name put together from two templates is still that name.
  expect(
    named
      .jobs((job) => ({
        assignee: job.assignee.name,
        lead: job.lead.name,
        count: sql<number>`(SELECT count(*) FROM people AS "assi${sql`gnee`}")`,
      }))
      .toSQL().sql,
  ).toContain('LEFT JOIN "people" AS "assignee_2" ON');

  // U&"…" can spell any name without containing it: no name is safe beside it.
  expect(
    named
      .jobs((job) => ({
        assignee: job.assignee.name,
        title: sql<string>`U&"\\0074itle"`,
      }))
      .toSQL().sql,
  ).toContain('LEFT JOIN "people" AS "__symmetria_path_0" ON');
});

test('nested rows are read as "row".*, which no column called row can stand for', () => {
  // PostgreSQL reads an unqualified name as a column first, of the rows
  // themselves and of every query around them, also a column the schema
  // does not declare. Qualified, the name is a source and nothing else, the
  // nearest one first: the rows themselves.
  const rows = (query: { toSQL(): { sql: string } }) =>
    /(?:json_agg|jsonb_agg|row_to_json|to_jsonb)\(([^()]+)\)/.exec(
      query.toSQL().sql,
    )![1];

  for (const query of [
    named.people((person) => ({ id: person.id, notes: person.notes(listed) })),
    // A selected field of that name, around the rows and among them.
    named.people((person) => ({
      row: person.id,
      notes: person.notes((note) => ({ row: note.id })),
    })),
    // A table with a column of that name, around the rows and further in.
    named.cells((cell) => ({
      id: cell.id,
      job: cell.job((job) => ({ title: job.title })),
    })),
    named.jobs((job) => ({
      id: job.id,
      notes: job.notes(listed),
      cells: job.cells.count(),
    })),
    // A template around the rows, whose subquery may read any table.
    named.people((person) => ({
      notes: sql<unknown>`(SELECT ${person.notes(listed)} FROM cells LIMIT 1)`,
    })),
  ]) {
    expect(rows(query)).toBe('"row".*');
  }

  // A key too long for an SQL name is read field by field, qualified too.
  const long =
    "aResultKeyThatIsLongerThanTheSixtyThreeBytesPostgresKeepsOfAnyName";

  expect(
    named
      .people((person) => ({
        notes: person.notes((note) => ({ [long]: note.id, row: note.body })),
      }))
      .toSQL().sql,
  ).toMatch(
    /^SELECT \(SELECT COALESCE\(json_agg\(json_build_object\(E?'aResultKey[^']+', "row"\."aResultKey[^"]+", E?'row', "row"\."row"\)\), '\[\]'::json\) FROM \(SELECT "notes"\."id" AS "aResultKey[^"]+", "notes"\."body" AS "row"\nFROM "notes"\nWHERE "people"\."id" = "notes"\."authorId"\) AS "row"\) AS "notes"\nFROM "people"$/,
  );

  // Under reserved names the rows are read as every version read them.
  aliasNaming.reserved = true;

  try {
    expect(
      rows(
        named.people((person) => ({
          id: person.id,
          notes: person.notes(listed),
        })),
      ),
    ).toBe('"__symmetria_row"');
    expect(
      rows(
        named.people((person) => ({
          notes: person.notes((note) => ({ __symmetria_row: note.id })),
        })),
      ),
    ).toBe('"__symmetria_row_"');
  } finally {
    aliasNaming.reserved = false;
  }
});

test("a page cursor's shape keeps the names earlier versions wrote", () => {
  const paged = () =>
    named.jobs(
      (job) => ({
        id: job.id,
        assignee: job.assignee.name,
        notes: job.notes(listed),
      }),
      { orderBy: { id: "asc" } },
    );
  const reserved = [
    `SELECT "jobs"."id" AS "id", "__symmetria_path_0"."name" AS "assignee", (SELECT COALESCE(json_agg("__symmetria_row"), '[]'::json) FROM (SELECT "__symmetria_aggregate_0"."id" AS "id"`,
    'FROM "notes" AS "__symmetria_aggregate_0"',
    'WHERE "jobs"."id" = "__symmetria_aggregate_0"."jobId") AS "__symmetria_row") AS "notes"',
    'FROM "jobs" AS "jobs"',
    'LEFT JOIN "people" AS "__symmetria_path_0" ON "jobs"."assigneeId" = "__symmetria_path_0"."id"',
    'ORDER BY "jobs"."id" ASC',
  ].join("\n");

  expect(paged().toSQL().sql).toBe(
    [
      `SELECT "jobs"."id" AS "id", "assignee"."name" AS "assignee", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT "notes"."id" AS "id"`,
      'FROM "notes"',
      'WHERE "jobs"."id" = "notes"."jobId") AS "row") AS "notes"',
      'FROM "jobs"',
      'LEFT JOIN "people" AS "assignee" ON "jobs"."assigneeId" = "assignee"."id"',
      'ORDER BY "jobs"."id" ASC',
    ].join("\n"),
  );
  // The shape is a page cursor's fingerprint: it is the text every version
  // wrote, whatever a statement shows now.
  expect(compileShape(paged()[QUERY_PLAN]).sql).toBe(reserved);

  // The switch tests compare a query's rows under both namings with.
  aliasNaming.reserved = true;

  try {
    expect(paged().toSQL().sql).toBe(reserved);
  } finally {
    aliasNaming.reserved = false;
  }
});

test("readable names are checked again against the statement as rendered", () => {
  // The names are given on the aliases and templates the plan holds. What
  // was rendered is the final word: anything in it that a readable name
  // could mean sends the statement back to reserved names.
  const [assignee, lead] = named
    .jobs((job) => ({ assignee: job.assignee.name, lead: job.lead.name }))
    [QUERY_PLAN].joins.map((join) => join.binding);
  const given = () => {
    const names = ReadableNames.of(["jobs"], new Map(), undefined);

    expect(names.name(assignee!)).toBe("assignee");
    expect(names.name(assignee!)).toBe("assignee");
    names.declare("assignee", assignee!);
    names.declare(
      "jobs",
      named.jobs((job) => ({ id: job.id }))[QUERY_PLAN].root,
    );

    return names;
  };

  expect(given().holds()).toBe(true);

  // A template the plan did not show, which names the source in any case.
  const written = given();

  written.wrote({
    kind: "raw",
    template: true,
    parts: [
      "(SELECT count(*) FROM Assi",
      { kind: "raw", template: true, parts: ["gnee)"] },
    ],
  });
  expect(written.holds()).toBe(false);

  // A template that spells out the reserved name of a renamed source.
  const spelled = given();

  spelled.wrote({
    kind: "raw",
    template: true,
    parts: ['"__symmetria_path_0"."id"'],
  });
  expect(spelled.holds()).toBe(false);

  // Another source rendered under a readable name.
  const shared = given();

  shared.declare("assignee", lead!);
  expect(shared.holds()).toBe(false);

  // A source written before the SELECT that names it.
  const early = given();

  expect(early.outside(lead!)).toBe("__symmetria_path_1");
  expect(early.holds()).toBe(false);

  // What the plan does hold steers the names instead: a taken name is
  // numbered, and a source keeps the reserved name a template spells out.
  const taken = ReadableNames.of(
    ["jobs", "assignee"],
    new Map([["lead", true]]),
    ['SELECT "__SYMMETRIA_PATH_1" FROM assignee_2'],
  );

  expect(taken.name(assignee!)).toBe("assignee_3");
  expect(taken.name(lead!)).toBeUndefined();
  expect(taken.holds()).toBe(true);
});
