import { expect, test } from "bun:test";
import {
  junction,
  schema,
  table,
  index,
  operatorClass,
  int,
  smallint,
  text,
  bigint,
  numeric,
  real,
  doublePrecision,
  date,
  time,
  interval,
  timestamp,
  timestamptz,
  oneOf,
  customType,
  dateTrunc,
  prepare,
  rowNumber,
  over,
  count,
  sql,
  type Page,
  type PageCursor,
  type PageOptions,
} from "../../../packages/runtime/src";
import { compileShape } from "../../../packages/runtime/src/query/compile";
import { QUERY_PLAN } from "../../../packages/runtime/src/query/plan/types";

const users = table({ id: int.auto, email: text.unique, name: text });
const posts = table({
  id: int.auto,
  title: text,
  author: users.index,
  views: bigint.default(0n),
  createdAt: timestamptz.now,
});
const tags = table({ id: int.auto, label: text });
const postTags = junction({ post: posts, tag: tags });
const database = schema({ users, posts, tags, postTags });

test("paginated roots with nested collections restrict their rows before correlated subqueries", () => {
  const compiled = database
    .users(
      (user) => ({
        id: user.id,
        posts: user.posts(
          (post) => ({
            title: post.title,
            tags: post.tags((tag) => ({ label: tag.label })),
          }),
          {
            orderBy: (post) => [post.createdAt.descending, post.id.descending],
            limit: 3,
          },
        ),
      }),
      {
        where: (user) => user.id.above(10),
        orderBy: (user) => user.id.ascending,
        limit: 50,
        offset: 1900,
      },
    )
    .toSQL();

  expect(compiled.parameters).toEqual([10]);
  expect(compiled.sql).toStartWith('SELECT "users"."id" AS "id", (SELECT');
  // The page hands on the one column the rest of the statement reads.
  expect(compiled.sql).toEndWith(
    [
      'FROM (SELECT "users"."id" AS "id"',
      'FROM "users"',
      'WHERE "users"."id" > $1',
      'ORDER BY "users"."id" ASC',
      "LIMIT 50",
      'OFFSET 1900) AS "users"',
      'ORDER BY "users"."id" ASC',
    ].join("\n"),
  );
  // The nested collection is paginated the same way, inside the JSON
  // subquery: its tags are found by its id, its title is returned and the
  // order is repeated outside the page; its author is read inside it only.
  expect(compiled.sql).toContain(
    [
      'FROM (SELECT "posts"."id" AS "id", "posts"."title" AS "title", "posts"."created_at" AS "created_at"',
      'FROM "posts"',
      'WHERE "users"."id" = "posts"."author_id"',
    ].join("\n"),
  );
  expect(compiled.sql).toContain(
    'LIMIT 3) AS "posts"\nORDER BY "posts"."created_at" DESC, "posts"."id" DESC',
  );
});

test("a page taken first hands on the columns the rest of the statement reads", () => {
  const authors = table({
    id: int.auto,
    name: text,
    email: text,
    secret: text.named("Secret Key"),
  });
  const books = table({
    id: int.auto,
    title: text,
    author: authors,
    editor: authors.nullable.inverse("edited"),
  });
  const chapters = table({ id: int.auto, book: books, heading: text });
  const library = schema({ authors, books, chapters });
  /** The column list of the page of authors. */
  const carried = (query: { toSQL: () => { sql: string } }) =>
    /FROM \(SELECT (.*)\nFROM "authors"/.exec(query.toSQL().sql)?.[1];
  /** Two authors with their books; each book also returns `field`, read from its author. */
  const listed = (
    field: (author: { id: unknown; email: unknown }) => unknown,
    options: Record<string, unknown> = {},
  ) =>
    library.authors(
      (author) => ({
        name: author.name,
        books: author.books((book) => ({
          field: field(author) as typeof book.id,
          id: book.id,
        })),
      }),
      { orderBy: { id: "asc" }, limit: 2, ...options } as never,
    );
  const id = '"authors"."id" AS "id"';
  const name = '"authors"."name" AS "name"';
  const email = '"authors"."email" AS "email"';
  const secret = '"authors"."Secret Key" AS "Secret Key"';
  const all = [id, name, email, secret].join(", ");

  // A field returned, the key the nested rows are found by, and a column a
  // nested query reads from its parent.
  expect(carried(listed((author) => author.id))).toBe(`${id}, ${name}`);
  expect(carried(listed((author) => author.email))).toBe(
    `${id}, ${name}, ${email}`,
  );
  // The ORDER BY is repeated outside the page; a filter is not.
  expect(
    carried(
      listed((author) => author.id, {
        where: { email: "ada@x.io" },
        orderBy: { secret: "desc" },
      }),
    ),
  ).toBe(`${id}, ${name}, ${secret}`);

  // Hand-written SQL reads a column without a reference Symmetria wrote: a
  // name it holds is carried, however PostgreSQL would fold it.
  expect(carried(listed(() => sql<string>`email`))).toBe(
    `${id}, ${name}, ${email}`,
  );
  expect(carried(listed(() => sql<string>`upper(EMAIL)`))).toBe(
    `${id}, ${name}, ${email}`,
  );
  expect(carried(listed(() => sql<string>`"Secret Key"`))).toBe(
    `${id}, ${name}, ${secret}`,
  );
  expect(carried(listed(() => sql<string>`coalesce(${sql`email`}, '')`))).toBe(
    `${id}, ${name}, ${email}`,
  );
  // SQL that names the page's source could read its whole row, and a name
  // spelled in Unicode escapes cannot be searched for: every column, as
  // before.
  expect(carried(listed(() => sql<string>`"authors"."email"`))).toBe(all);
  expect(carried(listed(() => sql<string>`to_jsonb(authors)`))).toBe(all);
  expect(carried(listed(() => sql<string>`U&"\\0065mail"`))).toBe(all);
  // Hand-written SQL inside the page reads the table itself.
  expect(
    carried(
      listed((author) => author.id, {
        where: () => sql<boolean>`"authors"."email" <> ''`,
      }),
    ),
  ).toBe(`${id}, ${name}`);

  // An ordering by a selected expression makes the statement write equal
  // expressions once: the email's is rendered for the filter, inside the
  // page, and repeated in the ORDER BY after it, which reads the email.
  expect(
    library
      .authors(
        (author) => ({
          shout: author.name.toUpperCase(),
          books: author.books((book) => ({ id: book.id })),
        }),
        {
          where: (author) => author.email.toLowerCase().is("ada@x.io"),
          orderBy: (author, { selected }) => [
            selected.shout.ascending,
            author.email.toLowerCase().ascending,
          ],
          limit: 2,
        },
      )
      .toSQL().sql,
  ).toEndWith(
    [
      `FROM (SELECT ${id}, ${name}, ${email}`,
      'FROM "authors"',
      'WHERE lower("authors"."email") = $1',
      'ORDER BY upper("authors"."name") ASC, lower("authors"."email") ASC',
      'LIMIT 2) AS "authors"',
      'ORDER BY upper("authors"."name") ASC, lower("authors"."email") ASC',
    ].join("\n"),
  );

  // The JOINs after a page are made on its keys.
  expect(
    library
      .books((book) => ({ title: book.title, editor: book.editor.name }), {
        orderBy: { id: "asc" },
        limit: 2,
        offset: 4,
      })
      .toSQL().sql,
  ).toBe(
    [
      'SELECT "books"."title" AS "title", "editor"."name" AS "editor"',
      'FROM (SELECT "books"."id" AS "id", "books"."title" AS "title", "books"."editor_id" AS "editor_id"',
      'FROM "books"',
      'ORDER BY "books"."id" ASC',
      "LIMIT 2",
      'OFFSET 4) AS "books"',
      'LEFT JOIN "authors" AS "editor" ON "books"."editor_id" = "editor"."id"',
      'ORDER BY "books"."id" ASC',
    ].join("\n"),
  );

  // A statement that reads no column of the page still reads its rows.
  expect(
    library
      .books(
        () => ({ authors: library.authors((author) => ({ id: author.id })) }),
        { limit: 2 },
      )
      .toSQL().sql,
  ).toEndWith('FROM (SELECT 1\nFROM "books"\nLIMIT 2) AS "books"');

  // The shape that identifies a query to its page cursors carries every
  // column of a nested page, as every version rendered it.
  const paged = library.authors(
    (author) => ({
      id: author.id,
      books: author.books(
        (book) => ({ id: book.id, chapters: book.chapters.count() }),
        { orderBy: { id: "asc" }, limit: 2 },
      ),
    }),
    { orderBy: { id: "asc" } },
  );

  expect(compileShape(paged[QUERY_PLAN]).sql).toContain(
    'FROM (SELECT "__symmetria_aggregate_0"."id" AS "id", "__symmetria_aggregate_0"."title" AS "title", "__symmetria_aggregate_0"."author_id" AS "author_id", "__symmetria_aggregate_0"."editor_id" AS "editor_id"\nFROM "books" AS "__symmetria_aggregate_0"',
  );
  expect(paged.toSQL().sql).toContain(
    'FROM (SELECT "books"."id" AS "id"\nFROM "books"',
  );
});

test("prepared counts keep one placeholder per parameter in the rewritten layout", () => {
  const paged = prepare({ after: int, size: int }, (parameters) =>
    database.users(
      (user) => ({
        id: user.id,
        total: user.posts.count(),
      }),
      {
        where: (user) => user.id.above(parameters.after),
        orderBy: (user) => user.id.ascending,
        limit: parameters.size,
      },
    ),
  );
  const compiled = paged.toSQL({ after: 5, size: 20 });

  expect(compiled.parameters).toEqual([5, 20]);
  expect(compiled.sql).toContain(
    'WHERE "users"."id" > $1\nORDER BY "users"."id" ASC\nLIMIT $2) AS "users"',
  );
});

test("the rewrite is skipped when a page cannot be isolated from the full input", () => {
  const sqlOf = (query: { toSQL: () => { sql: string } }) => query.toSQL().sql;

  // No correlated subquery in the projection: plain pagination stays as it was.
  expect(
    sqlOf(
      database.users(
        (user) => ({
          id: user.id,
        }),
        { orderBy: (user) => user.id.ascending, limit: 5 },
      ),
    ),
  ).toBe(
    'SELECT "users"."id" AS "id"\nFROM "users"\nORDER BY "users"."id" ASC\nLIMIT 5',
  );
  // Ordering by a correlated aggregate needs every row scored first.
  expect(
    sqlOf(
      database.users(
        (user) => ({
          id: user.id,
          total: user.posts.count(),
        }),
        { orderBy: (user) => user.posts.count().descending, limit: 5 },
      ),
    ),
  ).not.toContain("FROM (SELECT");
  // Windows see the complete input.
  expect(
    sqlOf(
      database.users(
        (user) => ({
          id: user.id,
          position: over(rowNumber(), { orderBy: user.id.ascending }),
          total: user.posts.count(),
        }),
        { limit: 5 },
      ),
    ),
  ).not.toContain("FROM (SELECT");
  // Bare aggregates summarize the whole input.
  expect(
    sqlOf(
      database.users(
        (user) => ({
          total: count(),
          posts: user.posts.count(),
        }),
        { limit: 1 },
      ),
    ),
  ).not.toContain("FROM (SELECT");
  // DISTINCT, row locks and JOINs keep the original layout.
  expect(
    sqlOf(
      database.users(
        (user) => ({
          id: user.id,
          total: user.posts.count(),
        }),
        { distinct: true, limit: 5 },
      ),
    ),
  ).not.toContain("FROM (SELECT");
  expect(
    sqlOf(
      database.users(
        (user) => ({
          id: user.id,
          total: user.posts.count(),
        }),
        { forUpdate: true, limit: 5 },
      ),
    ),
  ).not.toContain("FROM (SELECT");
  expect(
    sqlOf(
      database.posts(
        (post) => ({
          id: post.id,
          author: post.author.name,
          tags: post.tags((tag) => ({ label: tag.label })),
        }),
        { limit: 5 },
      ),
    ),
  ).not.toContain('FROM (SELECT "posts"');
});

test("opaque projections and orderings keep their original evaluation scope", () => {
  for (const expression of [
    sql<bigint>`count(*) OVER ()`,
    sql<bigint>`count(*)`,
    sql<number>`random()`,
  ]) {
    const projected = database.users(
      (user) => ({
        value: { nested: expression },
        posts: user.posts.count(),
      }),
      { limit: 1 },
    );
    expect(projected.toSQL().sql).not.toContain('FROM (SELECT "users"');

    const ordered = database.users(
      (user) => ({
        posts: user.posts.count(),
      }),
      { orderBy: (user) => expression.descending, limit: 1 },
    );
    expect(ordered.toSQL().sql).not.toContain('FROM (SELECT "users"');
    expect(ordered.toSQL().sql.match(/ORDER BY/g)).toHaveLength(1);
  }
});

test("raw SQL in a nested query only blocks pagination within that scope", () => {
  const compiled = database
    .users(
      (user) => ({
        id: user.id,
        posts: user.posts(
          (post) => ({
            total: sql<bigint>`count(*) OVER ()`,
            tags: post.tags((tag) => ({ label: tag.label })),
          }),
          { limit: 1 },
        ),
      }),
      { limit: 1 },
    )
    .toSQL();

  expect(compiled.sql).toContain('FROM (SELECT "users"');
  expect(compiled.sql).not.toContain('FROM (SELECT "__symmetria_aggregate_0"');
});

test("a page cursor identifies the query, not the $scope() values in force", async () => {
  let tenants = [1];
  const statements: { sql: string; parameters: readonly unknown[] }[] = [];
  const local = schema(
    { documents: { id: int.auto, tenantId: int, title: text } },
    {
      executor: async (statement) => {
        statements.push(statement);

        // The hidden column carries the ordering key a cursor is made of.
        return [
          { id: 1, __symmetria_cursor_0: "1" },
          { id: 2, __symmetria_cursor_0: "2" },
        ];
      },
    },
  );
  const scoped = local.$scope({
    documents: (document) => document.tenantId.in(tenants),
  });
  const build = (minimum = 0) =>
    scoped.documents((document) => ({ id: document.id }), {
      where: (document) => document.id.above(minimum),
      orderBy: (document) => document.id.ascending,
    });
  const reused = build();
  const { nextCursor } = await reused.page({ size: 1 });

  expect(nextCursor).not.toBeNull();

  // Another tenant, and a filter that now renders different SQL.
  tenants = [2, 3];
  await reused.page({ size: 1, after: nextCursor });
  await build().page({ size: 1, after: nextCursor });

  // Both ran under the current scope, after the cursor.
  for (const statement of statements.slice(-2)) {
    expect(statement.sql).toContain('"documents"."tenant_id" IN ($1, $2)');
    expect(statement.parameters).toEqual([2, 3, 0, "1"]);
  }

  // The same cursor on an unscoped or differently filtered query is refused.
  await expect(build(5).page({ size: 1, after: nextCursor })).rejects.toThrow(
    /another query/,
  );
  await expect(
    local
      .documents((document) => ({ id: document.id }), {
        where: (document) => document.id.above(0),
        orderBy: (document) => document.id.ascending,
      })
      .page({ size: 1, after: nextCursor }),
  ).rejects.toThrow(/another query/);
});

test("a page ordered by an array column accepts its own cursor", async () => {
  const local = schema(
    {
      items: {
        id: int.auto,
        amounts: numeric(10, 2).array,
        days: date.array,
      },
    },
    {
      executor: async () => [
        {
          id: 1,
          __symmetria_cursor_0: "{1.50,2.00}",
          __symmetria_cursor_1: "1",
        },
        { id: 2, __symmetria_cursor_0: "{3.00}", __symmetria_cursor_1: "2" },
      ],
    },
  );
  const list = local.items((item) => ({ id: item.id }), {
    orderBy: (item) => [item.amounts.asc, item.id.asc],
  });
  const { nextCursor } = await list.page({ size: 1 });

  // The array's text form is its cursor value; the type check is PostgreSQL's.
  expect(await list.page({ size: 1, after: nextCursor })).toMatchObject({
    items: [{ id: 1 }],
  });
});

test("a page with a row lock reads the table itself, whatever its projection holds", async () => {
  const statements: string[] = [];
  const local = schema(
    { jobs: { id: int.auto, name: text, createdAt: timestamptz.now } },
    {
      executor: async (statement) => {
        statements.push(statement.sql);

        return [];
      },
    },
  );
  const locks = [
    [true, "FOR UPDATE"],
    [{ of: ["jobs"] }, 'FOR UPDATE OF "jobs"'],
    [{ skipLocked: true }, "FOR UPDATE SKIP LOCKED"],
    [{ noWait: true }, "FOR UPDATE NOWAIT"],
  ] as const;

  for (const [forUpdate, clause] of locks) {
    await local
      .jobs((job) => ({ id: job.id, day: dateTrunc("day", job.createdAt) }), {
        orderBy: (job) => job.id.asc,
        forUpdate,
      })
      .page({ size: 2 });
    await local
      .jobs((job) => ({ id: job.id, upper: sql<string>`upper(${job.name})` }), {
        orderBy: (job) => job.id.asc,
        forUpdate,
      })
      .page({ size: 2 });
    await local
      .jobs(
        (job) => ({
          id: job.id,
          position: rowNumber().over({ orderBy: job.id.asc }),
        }),
        { orderBy: (job) => job.id.asc, forUpdate },
      )
      .page({ size: 2 });

    // One lock, on the query that reads the page and the row after it.
    for (const statement of statements.splice(0)) {
      expect(statement).not.toContain("__symmetria_page");
      expect(statement).toContain('FROM "jobs"\nORDER BY');
      expect(statement).toEndWith(`LIMIT 3\n${clause}`);
      expect(statement.match(/FOR UPDATE/g)).toHaveLength(1);
    }
  }

  // Without a lock the same projection is still read through a derived
  // table, where raw SQL may return several rows or hold a window.
  await local
    .jobs((job) => ({ id: job.id, upper: sql<string>`upper(${job.name})` }), {
      orderBy: (job) => job.id.asc,
    })
    .page({ size: 2 });
  expect(statements[0]).toContain('AS "__symmetria_page"');
  expect(statements[0]).not.toContain("FOR UPDATE");
});

test("a cursor value no type of its ordering column's family could hold is refused before any SQL is sent", async () => {
  // A value is held to the widest type of the family, since the database's
  // column may already be wider than the one this process declares.
  const cases = [
    {
      column: smallint,
      accepted: ["-32768", "32767", "0", "32768", "-9223372036854775808"],
      refused: ["9223372036854775808", "+1", "1.0", "1e2", ""],
    },
    {
      column: int,
      accepted: ["-2147483648", "2147483647", "2147483648", "99999999999"],
      refused: ["9223372036854775808", "-9223372036854775809"],
    },
    {
      column: bigint,
      accepted: ["-9223372036854775808", "9223372036854775807"],
      refused: ["9223372036854775808", "-9223372036854775809"],
    },
    {
      column: numeric,
      accepted: [
        "NaN",
        "Infinity",
        "-Infinity",
        "-0.000",
        // As many digits as a numeric holds on each side of the point.
        `${"9".repeat(131072)}.${"9".repeat(16383)}`,
        "1e131071",
        "1e-16383",
        "0e999999",
      ],
      refused: [
        "1e400000",
        "1e131072",
        "1e-16384",
        `1${"0".repeat(131072)}`,
        `0.${"0".repeat(16383)}1`,
        "1e1000000",
        "0x10",
      ],
    },
    {
      column: real,
      accepted: [
        "NaN",
        "-Infinity",
        "-0",
        "3.4028235e+38",
        "1e-45",
        "0e-99",
        // Beyond a real, within a double precision.
        "1e39",
        "7e-46",
      ],
      refused: ["1e309", "2e-324", "1e400000"],
    },
    {
      column: doublePrecision,
      accepted: ["1.7976931348623157e+308", "5e-324", "1e+15", "0.0001", "-0"],
      refused: ["1e309", "1.7976931348623159e+308", "2e-324", "1e-400000"],
    },
    {
      column: date,
      accepted: [
        "infinity",
        "-infinity",
        "2024-02-29",
        "2000-02-29",
        "0001-01-01",
        // 1 BC, 5 BC and 401 BC are leap years.
        "0001-02-29 BC",
        "0005-02-29 BC",
        "0401-02-29 BC",
        "4714-11-24 BC",
        "10000-01-01",
        "5874897-12-31",
      ],
      refused: [
        "2024-02-31",
        "2023-02-29",
        "1900-02-29",
        "0002-02-29 BC",
        "0101-02-29 BC",
        "0000-01-01",
        "2024-13-01",
        "2024-00-10",
        "2024-01-00",
        "2024-04-31",
        "2024-1-1",
        "today",
      ],
    },
    {
      column: timestamp,
      accepted: [
        "infinity",
        "2024-02-29 12:34:56.789",
        "0001-12-31 23:59:59.999999 BC",
        "4714-11-24 00:00:00 BC",
        "294276-12-31 23:59:59.999999",
        // PostgreSQL reads a leap second and the end of the day.
        "2024-01-01 23:59:60",
        "2024-01-01 24:00:00",
      ],
      refused: [
        "2024-02-31 00:00:00",
        "0000-01-01 00:00:00",
        "2024-01-01 23:59:60.5",
        "2024-01-01 24:00:00.000001",
        "2024-01-01 25:00:00",
        "2024-01-01 00:60:00",
        "2024-01-01 00:00:00+99",
        "now",
      ],
    },
    {
      column: timestamptz(3),
      accepted: [
        "-infinity",
        "2024-02-29 12:34:56.789+00",
        "2024-02-29 18:04:56.789+05:30",
        // An offset with seconds, as zones had before standard time.
        "1799-12-31 19:03:58-04:56:02",
        "2024-01-01 00:00:00+15:59:59",
        "0044-03-15 12:00:00+00 BC",
        // The first and the last moment, as zones far from UTC print them.
        "4714-11-23 12:00:00-12 BC",
        "294277-01-01 13:59:59.999999+14",
      ],
      refused: [
        "2024-02-31 00:00:00+00",
        "0000-01-01 00:00:00+00",
        "2024-01-01 00:00:00+99",
        "2024-01-01 00:00:00+16",
        "2024-01-01 00:00:00+05:60",
        "2024-01-01 00:00:00+053015",
      ],
    },
    {
      column: time,
      accepted: ["00:00:00", "23:59:59.999999", "24:00:00", "23:59:60"],
      refused: ["25:99", "24:00:00.000001", "23:60:00", "10:00", "garbage"],
    },
    {
      column: customType<string>("time with time zone", {
        encode: (value) => value,
        decode: String,
      }),
      accepted: ["12:34:56.7-04:56:02", "24:00:00+15:59:59", "01:02:03+00"],
      refused: ["12:34:56+16", "12:34:56+05:60", "25:00:00+00"],
    },
    {
      column: interval,
      accepted: [
        "00:00:00",
        "1 year 2 mons -3 days +04:05:06.789",
        "-00:00:00.5",
        "178956970 years 7 mons 2147483647 days 2562047788:00:54.775807",
        "-178956970 years -8 mons -2147483648 days -2562047788:00:54.775807",
        "infinity",
        // The same values under the other three IntervalStyle settings.
        "@ 1 year 2 mons -3 days 4 hours 5 mins 6.789 secs",
        "@ 178956970 years 8 mons 2147483648 days ago",
        "@ 0",
        "P1Y2M-3DT4H5M6.789S",
        "PT-0.5S",
        "PT0S",
        "1-2",
        "-3 4:05:06",
        "+1-2 -3 +4:05:06.789",
        "0",
      ],
      refused: [
        "garbage",
        "",
        "@",
        "P",
        "1",
        "1 week",
        "12 mons",
        "00:60:00",
        "178956970 years 8 mons",
        "2147483648 days",
        "2562047788:00:54.775808",
        "P99999999999Y",
        "@ 2147483649 days ago",
      ],
    },
    {
      // Labels are left to PostgreSQL: the database may hold one the schema
      // of this process does not list yet.
      column: oneOf("draft", "published"),
      accepted: ["draft", "published", "archived"],
      refused: ["a\u0000b"],
    },
    {
      column: text,
      accepted: ["", "a\u{1F600}b", "0000-00-00"],
      refused: ["a\u0000b"],
    },
  ];

  for (const { column, accepted, refused } of cases) {
    let sent = 0;
    const local = schema(
      { rows: { id: int.auto, value: column } },
      {
        executor: async () => {
          sent++;

          return [
            {
              id: 1,
              __symmetria_cursor_0: accepted[0],
              __symmetria_cursor_1: "1",
            },
            {
              id: 2,
              __symmetria_cursor_0: accepted[0],
              __symmetria_cursor_1: "2",
            },
          ];
        },
      },
    );
    const list = local.rows((row) => ({ id: row.id }), {
      orderBy: (row) => [row.value.asc, row.id.asc],
    });
    const { nextCursor } = await list.page({ size: 1 });
    const issued = JSON.parse(Buffer.from(nextCursor!, "base64url").toString());
    const cursor = (value: string) =>
      Buffer.from(JSON.stringify({ ...issued, values: [value, "1"] })).toString(
        "base64url",
      ) as NonNullable<typeof nextCursor>;

    for (const value of accepted) {
      expect(
        await list.page({ size: 1, after: cursor(value) }).then(
          () => value,
          (error) => `${value}: ${error.message}`,
        ),
      ).toBe(value);
    }

    const before = sent;

    for (const value of refused) {
      expect(
        await list.page({ size: 1, after: cursor(value) }).then(
          () => `${value}: accepted`,
          (error) => error.message,
        ),
      ).toBe("symmetria: invalid page cursor or cursor from another query");
    }

    expect(sent).toBe(before);
  }
});

test("a cursor value of an ORDER BY expression is held to the widest type of its family", async () => {
  let sent = 0;
  const local = schema(
    { rows: { id: int.auto, small: smallint, seenAt: timestamptz } },
    {
      executor: async () => {
        sent++;

        return [
          { id: 1, __symmetria_cursor_0: "1", __symmetria_cursor_1: "1" },
          { id: 2, __symmetria_cursor_0: "1", __symmetria_cursor_1: "2" },
        ];
      },
    },
  );
  // The declared type is the caller's word for the SQL: the product of an
  // integer column may well be a bigint.
  const scaled = local.rows((row) => ({ id: row.id }), {
    orderBy: (row) => [
      sql.of(int)`${row.small} * 1000000000000`.asc,
      row.id.asc,
    ],
  });
  const truncated = local.rows((row) => ({ id: row.id }), {
    orderBy: (row) => [dateTrunc("day", row.seenAt).asc, row.id.asc],
  });

  for (const [list, accepted, refused] of [
    [
      scaled,
      ["32767000000000000", "-9223372036854775808"],
      ["9223372036854775808", "1.5"],
    ],
    [
      truncated,
      ["2024-02-29 00:00:00+00", "294277-01-01 00:00:00+14"],
      ["2024-02-31 00:00:00+00", "2024-02-29 00:00:00+99"],
    ],
  ] as const) {
    const { nextCursor } = await list.page({ size: 1 });
    const issued = JSON.parse(Buffer.from(nextCursor!, "base64url").toString());
    const cursor = (value: string) =>
      Buffer.from(JSON.stringify({ ...issued, values: [value, "1"] })).toString(
        "base64url",
      ) as NonNullable<typeof nextCursor>;

    for (const value of accepted) {
      await list.page({ size: 1, after: cursor(value) });
    }

    const before = sent;

    for (const value of refused) {
      await expect(
        list.page({ size: 1, after: cursor(value) }),
      ).rejects.toThrow(/invalid page cursor/);
    }

    expect(sent).toBe(before);
  }
});

test("exists() in a paginated projection keeps the root rows paged first", () => {
  const { sql } = database
    .users(
      (user) => ({
        name: user.name,
        posts: user.posts.count(),
        has: user.posts.exists(),
      }),
      { orderBy: (user) => user.id.asc, limit: 3 },
    )
    .toSQL();

  // The subqueries run for the page's rows, not for every user.
  expect(sql).toContain('FROM (SELECT "users"."id" AS "id"');
  expect(sql).toContain("EXISTS (SELECT");
});

/** An executor that records each statement and answers with `rows`. */
const recording = () => {
  const sent: { sql: string; parameters: unknown[] }[] = [];
  const answer: { rows: Record<string, unknown>[] } = { rows: [] };
  const executor = async (statement: {
    sql: string;
    parameters: unknown[];
  }) => {
    sent.push(statement);

    return answer.rows;
  };

  return { sent, answer, executor };
};

/** The columns of the tickets that the page tests read. */
const ticket = () => ({
  id: int.auto,
  priority: int,
  dueOn: date.nullable,
  title: text,
});

/** Tickets with a declared index for each ordering the tests page by. */
const ticketPages = () => {
  const { sent, answer, executor } = recording();
  const local = schema(
    {
      tickets: table(ticket()).indexes(({ id, priority, dueOn, title }) => ({
        queue: index(priority.descending, id),
        due: index(dueOn.descending.nullsLast, id.descending),
        sorted: index(priority, dueOn, title.descending, id.descending),
      })),
    },
    { executor },
  );

  return { local, sent, answer };
};

type Paged<Row> = {
  page: (options: PageOptions<Row>) => Promise<Page<Row>>;
};

/** A cursor of `list` with these values: the query's own, as if issued for another row. */
const cursorOf = async <Row>(
  list: Paged<Row>,
  answer: { rows: Record<string, unknown>[] },
  values: (string | null)[],
): Promise<PageCursor<Row>> => {
  const row = (id: number) => ({
    id,
    ...Object.fromEntries(
      // Two rows with one cursor would be refused as a tie.
      values.map((_, position) => [
        `__symmetria_cursor_${position}`,
        String(id),
      ]),
    ),
  });

  answer.rows = [row(1), row(2)];
  const { nextCursor } = await list.page({ size: 1 });
  answer.rows = [];

  return Buffer.from(
    JSON.stringify({
      ...JSON.parse(Buffer.from(nextCursor!, "base64url").toString()),
      values,
    }),
  ).toString("base64url") as PageCursor<Row>;
};

test("a page after a cursor reads one branch for each way a row follows it", async () => {
  const { local, sent, answer } = ticketPages();
  const queue = local.tickets(
    (ticket) => ({ id: ticket.id, title: ticket.title }),
    {
      where: (ticket) => ticket.id.above(0),
      orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
    },
  );
  // The cursor 4.2.2 issued for this query on a row of priority 3 and id 10.
  const issued =
    "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjczMzY3MDBjZjM4NmYyYjI2ODVhNjY4OTA0NmEyZjU0MjVjNGEyYjZkMzZmMGIwNTlhODg2MTY3NjdjYmY0NDEiLCJ2YWx1ZXMiOlsiMyIsIjEwIl19";

  answer.rows = [4, 7, 10, 1].map((id) => ({
    id,
    title: `ticket ${id}`,
    __symmetria_cursor_0: id === 1 ? "2" : "3",
    __symmetria_cursor_1: String(id),
  }));
  expect(String((await queue.page({ size: 3 })).nextCursor)).toBe(issued);
  // The first page has no cursor to start from: one SELECT, as before.
  expect(sent.pop()!.sql).toBe(
    [
      'SELECT "tickets"."id" AS "id", "tickets"."title" AS "title", "tickets"."priority"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"',
      'FROM "tickets"',
      'WHERE "tickets"."id" > $1',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      "LIMIT 4",
    ].join("\n"),
  );

  // Mixed directions: the rows of a lower priority, and the rest of the
  // cursor's priority. Each branch carries the query's filter, is read in the
  // page's order and cut at its size, and returns the columns the page reads
  // (not the date); the projection reads the merged rows.
  const columns =
    '"tickets"."id" AS "id", "tickets"."priority" AS "priority", "tickets"."title" AS "title"';

  answer.rows = [];
  await queue.page({
    size: 2,
    after: issued as PageCursor<{ id: number; title: string }>,
  });
  expect(sent.pop()).toEqual({
    sql: [
      'SELECT "tickets"."id" AS "id", "tickets"."title" AS "title", "tickets"."priority"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"',
      `FROM ((SELECT ${columns}`,
      'FROM "tickets"',
      'WHERE "tickets"."id" > $1 AND "tickets"."priority" < $2',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      "LIMIT 3)",
      "UNION ALL",
      `(SELECT ${columns}`,
      'FROM "tickets"',
      'WHERE "tickets"."id" > $3 AND "tickets"."priority" = $4 AND "tickets"."id" > $5',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      'LIMIT 3)) AS "tickets"',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      "LIMIT 3",
    ].join("\n"),
    parameters: [0, "3", 0, "3", "10"],
  });

  // Backward, the branches run the reversed order.
  await queue.page({
    size: 2,
    before: await cursorOf(queue, answer, ["2", "1"]),
  });
  expect(sent.pop()!.sql).toContain(
    [
      'WHERE "tickets"."id" > $1 AND "tickets"."priority" > $2',
      'ORDER BY "tickets"."priority" ASC NULLS LAST, "tickets"."id" DESC NULLS FIRST',
      "LIMIT 3)",
      "UNION ALL",
      `(SELECT ${columns}`,
      'FROM "tickets"',
      'WHERE "tickets"."id" > $3 AND "tickets"."priority" = $4 AND "tickets"."id" < $5',
    ].join("\n"),
  );

  const branches = async <Row>(
    list: Paged<Row>,
    values: (string | null)[],
    direction: "after" | "before" = "after",
  ) => {
    const cursor = await cursorOf(list, answer, values);

    await list.page(
      direction === "after"
        ? { size: 2, after: cursor }
        : { size: 2, before: cursor },
    );

    const { sql: text, parameters } = sent.pop()!;

    return {
      where: [...text.matchAll(/^WHERE (.*)$/gm)].map((match) => match[1]),
      branches: text.split("UNION ALL").length,
      parameters,
    };
  };
  const byDate = local.tickets((ticket) => ({ id: ticket.id }), {
    orderBy: (ticket) => [
      ticket.dueOn.descending.nullsLast,
      ticket.id.descending,
    ],
  });

  // A key that may be NULL is compared by itself: the earlier dates, the
  // rows without a date, which follow every date where NULLs sort last, and
  // the rest of the cursor's date.
  expect(await branches(byDate, ["2026-03-01", "1"])).toEqual({
    where: [
      '"tickets"."due_on" < $1',
      '"tickets"."due_on" IS NULL',
      '"tickets"."due_on" = $2 AND "tickets"."id" < $3',
    ],
    branches: 3,
    parameters: ["2026-03-01", "2026-03-01", "1"],
  });
  // From a row without a date only such rows follow: one range, one SELECT.
  expect(await branches(byDate, [null, "9"])).toEqual({
    where: ['"tickets"."due_on" IS NULL AND "tickets"."id" < $1'],
    branches: 1,
    parameters: ["9"],
  });
  // Backward from it, NULLs sort first: every row with a date precedes it.
  expect(await branches(byDate, [null, "6"], "before")).toEqual({
    where: [
      '"tickets"."due_on" IS NOT NULL',
      '"tickets"."due_on" IS NULL AND "tickets"."id" > $1',
    ],
    branches: 2,
    parameters: ["6"],
  });
  // Backward from a date, the rows without one are behind the cursor.
  expect(await branches(byDate, ["2026-02-10", "7"], "before")).toEqual({
    where: [
      '"tickets"."due_on" > $1',
      '"tickets"."due_on" = $2 AND "tickets"."id" > $3',
    ],
    branches: 2,
    parameters: ["2026-02-10", "2026-02-10", "7"],
  });

  // NOT NULL keys sorted one way stay the single row comparison they were.
  const newest = local.tickets((ticket) => ({ id: ticket.id }), {
    orderBy: (ticket) => [ticket.priority.descending, ticket.id.descending],
  });

  await newest.page({
    size: 2,
    after: await cursorOf(newest, answer, ["3", "4"]),
  });
  expect(sent.pop()).toEqual({
    sql: [
      'SELECT "tickets"."id" AS "id", "tickets"."priority"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"',
      'FROM "tickets"',
      'WHERE ("tickets"."priority", "tickets"."id") < ($1, $2)',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" DESC',
      "LIMIT 3",
    ].join("\n"),
    parameters: ["3", "4"],
  });

  // A run of NOT NULL keys sorted one way is one row comparison behind the
  // equal keys before it; a nullable key stays out of it.
  expect(
    await branches(
      local.tickets((ticket) => ({ id: ticket.id }), {
        orderBy: (ticket) => [
          ticket.priority.ascending,
          ticket.dueOn.ascending,
          ticket.title.descending,
          ticket.id.descending,
        ],
      }),
      ["3", "2026-01-01", "x", "4"],
    ),
  ).toEqual({
    where: [
      '"tickets"."priority" > $1',
      '"tickets"."priority" = $2 AND "tickets"."due_on" > $3',
      '"tickets"."priority" = $4 AND "tickets"."due_on" IS NULL',
      '"tickets"."priority" = $5 AND "tickets"."due_on" = $6 AND ("tickets"."title", "tickets"."id") < ($7, $8)',
    ],
    branches: 4,
    parameters: ["3", "3", "2026-01-01", "3", "3", "2026-01-01", "x", "4"],
  });
});

test("a page is read as branches only where a declared index serves its ORDER BY", async () => {
  /** "branches" or "one SELECT": how the page after a cursor was sent. */
  const sentAs = async <Row>(
    { sent, answer }: Pick<ReturnType<typeof recording>, "sent" | "answer">,
    list: Paged<Row>,
    values: (string | null)[] = ["3", "10"],
  ) => {
    await list.page({
      size: 2,
      after: await cursorOf(list, answer, values),
    });

    const { sql: text } = sent.pop()!;

    return text.includes("UNION ALL") ? "branches" : text;
  };

  // No index declared for the order: one SELECT, with a bound on the first
  // key, as 4.2.2 sent it without the bound.
  {
    const record = recording();
    const { tickets } = schema({ tickets: table(ticket()) }, record);

    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).toBe(
      [
        'SELECT "tickets"."id" AS "id", "tickets"."priority"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"',
        'FROM "tickets"',
        'WHERE "tickets"."priority" <= $1 AND ("tickets"."priority" < $2 OR ("tickets"."priority" = $3 AND "tickets"."id" > $4))',
        'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
        "LIMIT 3",
      ].join("\n"),
    );
    // The primary key serves an order that starts with it: the keys after
    // it order nothing.
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [ticket.id.ascending, ticket.dueOn.descending],
        }),
        ["10", "2026-01-01"],
      ),
    ).toBe("branches");
  }

  // An index on the ORDER BY keys, in their directions or all reversed.
  {
    const record = recording();
    const { tickets } = schema(
      {
        tickets: table(ticket()).indexes(({ id, priority }) => ({
          queue: index(priority.descending, id),
        })),
      },
      record,
    );

    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).toBe("branches");
    // The same index read backward.
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.ascending,
            ticket.id.descending,
          ],
        }),
      ),
    ).toBe("branches");
    // NULLs in another position: PostgreSQL would not read the index for it.
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending.nullsLast,
            ticket.id.ascending,
          ],
        }),
      ),
    ).not.toBe("branches");
    // A key the index does not hold, and an expression.
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.title.ascending,
            ticket.id.ascending,
          ],
        }),
        ["3", "x", "10"],
      ),
    ).not.toBe("branches");
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.plus(1).descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).not.toBe("branches");
  }

  // Indexes that do not return the rows in the order: one without the key
  // that breaks ties, one over some rows only, one in a named operator class.
  {
    const short = recording();
    const partial = recording();
    const classed = recording();
    const lists = [
      [
        short,
        schema(
          {
            tickets: table(ticket()).indexes(({ priority }) => ({
              queue: index(priority.descending),
            })),
          },
          short,
        ).tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ],
      [
        partial,
        schema(
          {
            tickets: table(ticket()).indexes(({ id, priority }) => ({
              queue: index(priority.descending, id).where(priority.above(0)),
            })),
          },
          partial,
        ).tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ],
      [
        classed,
        schema(
          {
            tickets: table(ticket()).indexes(({ id, priority }) => ({
              queue: index(operatorClass(priority, "int4_ops"), id.descending),
            })),
          },
          classed,
        ).tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ],
    ] as const;

    for (const [record, list] of lists) {
      expect(await sentAs(record, list)).not.toBe("branches");
    }
  }

  // Columns the filters hold to one value come before the keys in the index.
  {
    const record = recording();
    let pinned = true;
    const local = schema(
      {
        tickets: table(ticket()).indexes(({ id, priority, title }) => ({
          queue: index(title, priority.descending, id),
        })),
      },
      record,
    );
    const { tickets } = local;

    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).not.toBe("branches");
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          where: (ticket) => ticket.title.is("urgent"),
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).toBe("branches");
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          where: { title: "urgent" },
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).toBe("branches");
    // A range and an alternative hold the column to no single value.
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          where: (ticket) => ticket.title.above("urgent"),
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).not.toBe("branches");
    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          where: (ticket) =>
            ticket.title.is("urgent").or(ticket.title.is("late")),
          orderBy: (ticket) => [
            ticket.priority.descending,
            ticket.id.ascending,
          ],
        }),
      ),
    ).not.toBe("branches");

    // A $scope() filter counts by what its callback answers when the page
    // runs, not when the query was built.
    const list = local
      .$scope({
        tickets: (ticket) =>
          pinned ? ticket.title.is("urgent") : ticket.title.above("urgent"),
      })
      .tickets((ticket) => ({ id: ticket.id }), {
        orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
      });

    expect(await sentAs(record, list)).toBe("branches");
    pinned = false;
    expect(await sentAs(record, list)).not.toBe("branches");
    pinned = true;
    expect(await sentAs(record, list)).toBe("branches");
  }

  // A unique column is an index of its own.
  {
    const record = recording();
    const { tickets } = schema(
      { tickets: table({ ...ticket(), slug: text.unique }) },
      record,
    );

    expect(
      await sentAs(
        record,
        tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [ticket.slug.descending, ticket.dueOn.ascending],
        }),
        ["s", "2026-01-01"],
      ),
    ).toBe("branches");
  }
});

test("a key the filter holds to the cursor's value tells no row after the cursor apart", async () => {
  /** The statement of the page after (or before) a cursor with these values. */
  const sentAfter = async <Row>(
    { sent, answer }: Pick<ReturnType<typeof recording>, "sent" | "answer">,
    list: Paged<Row>,
    values: (string | null)[],
    direction: "after" | "before" = "after",
  ) => {
    await list.page({
      size: 2,
      [direction]: await cursorOf(list, answer, values),
    });

    return sent.pop()!;
  };
  const fields =
    'SELECT "tickets"."id" AS "id", "tickets"."title"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"\nFROM "tickets"\n';
  const record = recording();
  const { tickets } = schema({ tickets: table(ticket()) }, record);
  const urgent = tickets((ticket) => ({ id: ticket.id }), {
    where: { title: "urgent" },
    orderBy: (ticket) => [ticket.title.descending, ticket.id.ascending],
  });

  // Every row of the list has the cursor's title: the rows after the cursor
  // are the ones with a greater id. An alternative for the title would ask
  // `"title" = $1 AND "title" < $2`, which no row answers and PostgreSQL
  // reads the whole table to find out.
  expect(await sentAfter(record, urgent, ["urgent", "10"])).toEqual({
    sql: `${fields}WHERE "tickets"."title" = $1 AND "tickets"."id" > $2\nORDER BY "tickets"."title" DESC, "tickets"."id" ASC\nLIMIT 3`,
    parameters: ["urgent", "10"],
  });
  expect(await sentAfter(record, urgent, ["urgent", "10"], "before")).toEqual({
    sql: `${fields}WHERE "tickets"."title" = $1 AND "tickets"."id" < $2\nORDER BY "tickets"."title" ASC NULLS LAST, "tickets"."id" DESC NULLS FIRST\nLIMIT 3`,
    parameters: ["urgent", "10"],
  });
  // The cursor still holds every key, as the ones 4.2.2 issued do.
  record.answer.rows = [1, 2, 3].map((id) => ({
    id,
    __symmetria_cursor_0: "urgent",
    __symmetria_cursor_1: String(id),
  }));
  expect(
    JSON.parse(
      Buffer.from(
        (await urgent.page({ size: 2 })).nextCursor!,
        "base64url",
      ).toString(),
    ).values,
  ).toEqual(["urgent", "2"]);
  // A cursor with another title was issued under another filter value: its
  // page is read with every key, as before.
  expect(await sentAfter(record, urgent, ["late", "10"])).toEqual({
    sql: `${fields}WHERE "tickets"."title" = $1 AND "tickets"."title" <= $2 AND ("tickets"."title" < $3 OR ("tickets"."title" = $4 AND "tickets"."id" > $5))\nORDER BY "tickets"."title" DESC, "tickets"."id" ASC\nLIMIT 3`,
    parameters: ["urgent", "late", "late", "late", "10"],
  });

  const after = async <Row>(list: Paged<Row>, values: (string | null)[]) =>
    (await sentAfter(record, list, values)).sql.split("\n")[2];
  const byPriority = (where: unknown) =>
    tickets((ticket) => ({ id: ticket.id }), {
      where: where as never,
      orderBy: (ticket) => [ticket.priority.ascending, ticket.id.descending],
    });
  const every =
    'AND "tickets"."priority" >= $2 AND ("tickets"."priority" > $3 OR ("tickets"."priority" = $4 AND "tickets"."id" < $5))';

  // A number and IS NULL hold a column to one value too.
  expect(await after(byPriority({ priority: 3 }), ["3", "10"])).toBe(
    'WHERE "tickets"."priority" = $1 AND "tickets"."id" < $2',
  );
  expect(await after(byPriority({ priority: 3 }), ["4", "10"])).toBe(
    `WHERE "tickets"."priority" = $1 ${every}`,
  );
  expect(
    await after(
      tickets((ticket) => ({ id: ticket.id }), {
        where: (ticket) => [ticket.dueOn.is(null), ticket.id.above(0)],
        orderBy: (ticket) => [ticket.dueOn.ascending, ticket.id.ascending],
      }),
      [null, "10"],
    ),
  ).toBe(
    'WHERE "tickets"."due_on" IS NULL AND "tickets"."id" > $1 AND "tickets"."id" > $2',
  );
  // A list, even of one value, a range, an alternative and a negation hold
  // it to no one value, and neither does a value inside one of those.
  for (const where of [
    (ticket: { priority: { in: (values: number[]) => unknown } }) =>
      ticket.priority.in([3]),
    (ticket: { priority: { atLeast: (value: number) => unknown } }) =>
      ticket.priority.atLeast(3),
  ]) {
    expect(await after(byPriority(where), ["3", "10"])).toContain(
      '"tickets"."priority" > $',
    );
  }

  expect(
    await after(
      tickets((ticket) => ({ id: ticket.id }), {
        where: (ticket, { or, not }) => [
          or(ticket.priority.is(3), ticket.title.is("urgent")),
          not(ticket.priority.is(4)),
        ],
        orderBy: (ticket) => [ticket.priority.ascending, ticket.id.descending],
      }),
      ["3", "10"],
    ),
  ).toContain('"tickets"."priority" > $');

  // A $scope() filter counts by what its callback answers when the page runs.
  let held = 3;
  const scoped = schema({ tickets: table(ticket()) }, record)
    .$scope({ tickets: (ticket) => ticket.priority.is(held) })
    .tickets((ticket) => ({ id: ticket.id }), {
      orderBy: (ticket) => [ticket.priority.ascending, ticket.id.descending],
    });

  expect(await after(scoped, ["3", "10"])).toBe(
    'WHERE "tickets"."priority" = $1 AND "tickets"."id" < $2',
  );
  held = 4;
  expect(await after(scoped, ["3", "10"])).toBe(
    `WHERE "tickets"."priority" = $1 ${every}`,
  );

  // The one row of a list whose keys are all held is told from the cursor's
  // by them.
  expect(
    await after(
      tickets((ticket) => ({ id: ticket.id }), {
        where: { id: 10 },
        orderBy: { id: "asc" },
      }),
      ["10"],
    ),
  ).toBe('WHERE "tickets"."id" = $1 AND "tickets"."id" > $2');

  // A float is compared by its number (a cursor writes it in exponent form)
  // and a numeric by its value, whatever scale it is written in.
  const measured = schema(
    {
      measures: table({
        id: int.auto,
        ratio: doublePrecision,
        amount: numeric(10, 2),
      }),
    },
    record,
  ).measures;
  const byRatio = measured((measure) => ({ id: measure.id }), {
    where: { ratio: 0.5 },
    orderBy: (measure) => [measure.ratio.ascending, measure.id.ascending],
  });
  const byAmount = measured((measure) => ({ id: measure.id }), {
    where: { amount: "1.5" },
    orderBy: (measure) => [measure.amount.ascending, measure.id.ascending],
  });

  expect(await after(byRatio, ["5.0000000000000000e-01", "10"])).toBe(
    'WHERE "measures"."ratio" = $1 AND "measures"."id" > $2',
  );
  expect(await after(byRatio, ["2.5000000000000000e-01", "10"])).toBe(
    'WHERE "measures"."ratio" = $1 AND ("measures"."ratio", "measures"."id") > ($2, $3)',
  );
  expect(await after(byAmount, ["1.50", "10"])).toBe(
    'WHERE "measures"."amount" = $1 AND "measures"."id" > $2',
  );
  expect(await after(byAmount, ["1.51", "10"])).toBe(
    'WHERE "measures"."amount" = $1 AND ("measures"."amount", "measures"."id") > ($2, $3)',
  );

  // The keys that are left are read as branches where a declared index
  // serves them once the held column is set aside, each branch with the
  // filter and no condition of its own on the held key.
  const indexed = schema(
    {
      tickets: table(ticket()).indexes(({ id, priority, title }) => ({
        queue: index(title, priority.descending, id),
      })),
    },
    record,
  ).tickets((ticket) => ({ id: ticket.id }), {
    where: { title: "urgent" },
    orderBy: (ticket) => [
      ticket.title.ascending,
      ticket.priority.descending,
      ticket.id.ascending,
    ],
  });
  const branches = await sentAfter(record, indexed, ["urgent", "3", "10"]);

  expect(
    branches.sql.split("\n").filter((line) => line.startsWith("WHERE")),
  ).toEqual([
    'WHERE "tickets"."title" = $1 AND "tickets"."priority" < $2',
    'WHERE "tickets"."title" = $3 AND "tickets"."priority" = $4 AND "tickets"."id" > $5',
  ]);
  expect(branches.parameters).toEqual(["urgent", "3", "urgent", "3", "10"]);
  // With another title in the cursor the index has to serve the title too,
  // which it does: every key is asked, of the index.
  expect(
    (await sentAfter(record, indexed, ["late", "3", "10"])).sql
      .split("\n")
      .filter((line) => line.startsWith("WHERE")),
  ).toEqual([
    'WHERE "tickets"."title" = $1 AND "tickets"."title" > $2',
    'WHERE "tickets"."title" = $3 AND "tickets"."title" = $4 AND "tickets"."priority" < $5',
    'WHERE "tickets"."title" = $6 AND "tickets"."title" = $7 AND "tickets"."priority" = $8 AND "tickets"."id" > $9',
  ]);
});

test("the branches of a page select the columns the page reads, and no others", async () => {
  const record = recording();
  const { sent, answer } = record;
  const tickets = table({ ...ticket(), secret: text }).indexes(
    ({ id, priority }) => ({ queue: index(priority.descending, id) }),
  );
  const notes = table({ id: int.auto, body: text, ticket: tickets });
  const local = schema({ tickets, notes }, record);
  const after = async <Row>(list: Paged<Row>) => {
    await list.page({
      size: 2,
      after: await cursorOf(list, answer, ["3", "10"]),
    });

    return sent.pop()!.sql;
  };
  const lists = (text: string) =>
    [...text.matchAll(/^(?:FROM \(|)\(SELECT (.*)$/gm)].map(
      (match) => match[1],
    );

  // The title is selected, the priority and the id order the page, and the
  // id finds the notes; the filter is applied inside each branch. Neither
  // the date nor the secret is named anywhere.
  const read = await after(
    local.tickets(
      (ticket) => ({
        title: ticket.title,
        notes: ticket.notes((note) => ({ body: note.body })),
      }),
      {
        where: (ticket) => ticket.priority.above(0),
        orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
      },
    ),
  );
  const columns =
    '"tickets"."id" AS "id", "tickets"."priority" AS "priority", "tickets"."title" AS "title"';

  expect(lists(read)).toEqual([columns, columns]);
  expect(read).not.toContain('"due_on"');
  expect(read).not.toContain('"secret"');
  // The projection reads the merged branches directly.
  expect(read).toStartWith(
    'SELECT "tickets"."title" AS "title", (SELECT COALESCE(json_agg(',
  );
  expect(read).toEndWith(
    [
      'WHERE "tickets"."priority" > $3 AND "tickets"."priority" = $4 AND "tickets"."id" > $5',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      'LIMIT 3)) AS "tickets"',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      "LIMIT 3",
    ].join("\n"),
  );

  // Hand-written SQL may read anything of the ticket in its scope: a column
  // by its bare name in any spelling, the row, a column the schema does not
  // declare, a system column. The branches are a derived table with the
  // columns listed above and no others, so a page whose query holds a
  // sql`` template anywhere stays one SELECT, as 4.2.2 read it.
  const ordered = {
    orderBy: (ticket: {
      priority: { descending: unknown };
      id: { ascending: unknown };
    }) => [ticket.priority.descending, ticket.id.ascending],
  } as never;
  /** The page of tickets whose notes also return this hand-written SQL. */
  const written = (text: string) =>
    after(
      local.tickets(
        (ticket) => ({
          notes: ticket.notes((note) => ({
            body: note.body,
            more: sql(Object.assign([text], { raw: [text] }) as never),
          })),
        }),
        ordered,
      ),
    );

  for (const text of [
    "secret",
    "SECRET",
    "to_json(tickets)::text",
    'U&"\\0073ecret"',
    "legacy_flag",
    "xmin::text",
    "1",
  ]) {
    expect([text, (await written(text)).includes("UNION ALL")]).toEqual([
      text,
      false,
    ]);
  }

  // In a filter as well, where a computed field is hand-written SQL too.
  const loud = schema(
    {
      tickets: tickets.computed((ticket) => ({
        loud: sql<string>`upper(${ticket.title})`,
      })),
    },
    record,
  );

  for (const [where, branches] of [
    [
      (ticket: { id: { above: (id: number) => unknown } }) =>
        ticket.id.above(0),
      true,
    ],
    [() => sql<boolean>`secret <> ''`, false],
    [
      (ticket: { loud: { is: (text: string) => unknown } }) =>
        ticket.loud.is("X"),
      false,
    ],
  ] as const) {
    expect(
      (
        await after(
          loud.tickets((ticket) => ({ id: ticket.id }), {
            where,
            ...(ordered as object),
          } as never),
        )
      ).includes("UNION ALL"),
    ).toBe(branches);
  }

  // A `$scope()` filter counts by what its callback answers when the page
  // runs, on the page's own table and on a nested one.
  let byHand = false;
  const scoped = local.$scope({
    notes: (note) => (byHand ? sql<boolean>`secret <> ''` : note.id.above(0)),
    tickets: (ticket) => (byHand ? sql<boolean>`true` : ticket.id.above(0)),
  });
  const keys = '"tickets"."id" AS "id", "tickets"."priority" AS "priority"';

  for (const list of [
    scoped.tickets(
      (ticket) => ({ notes: ticket.notes((note) => ({ body: note.body })) }),
      ordered,
    ),
    scoped.tickets((ticket) => ({ id: ticket.id }), ordered),
  ] as Paged<unknown>[]) {
    byHand = false;
    expect(lists(await after(list))).toEqual([keys, keys]);
    byHand = true;
    expect(await after(list)).not.toContain("UNION ALL");
    byHand = false;
    expect(lists(await after(list))).toEqual([keys, keys]);
  }
});

test("a page that cannot be read as branches bounds the first key of its one SELECT", async () => {
  const { local, sent, answer } = ticketPages();
  const after = async <Row>(list: Paged<Row>, values: (string | null)[]) => {
    await list.page({
      size: 2,
      after: await cursorOf(list, answer, values),
    });

    return sent.pop()!;
  };

  // A row lock takes the rows of the page from the table itself.
  const locked = await after(
    local.tickets((ticket) => ({ id: ticket.id }), {
      orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
      forUpdate: true,
    }),
    ["3", "10"],
  );

  expect(locked).toEqual({
    sql: [
      'SELECT "tickets"."id" AS "id", "tickets"."priority"::text AS "__symmetria_cursor_0", "tickets"."id"::text AS "__symmetria_cursor_1"',
      'FROM "tickets"',
      'WHERE "tickets"."priority" <= $1 AND ("tickets"."priority" < $2 OR ("tickets"."priority" = $3 AND "tickets"."id" > $4))',
      'ORDER BY "tickets"."priority" DESC, "tickets"."id" ASC',
      "LIMIT 3",
      "FOR UPDATE",
    ].join("\n"),
    parameters: ["3", "3", "3", "10"],
  });

  // NULL rows follow every date, so the dates have no bound to offer.
  expect(
    (
      await after(
        local.tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.dueOn.descending.nullsLast,
            ticket.id.ascending,
          ],
          forUpdate: true,
        }),
        ["2026-03-01", "1"],
      )
    ).sql,
  ).toContain(
    'WHERE ("tickets"."due_on" < $1 OR "tickets"."due_on" IS NULL OR ("tickets"."due_on" = $2 AND "tickets"."id" > $3))\n',
  );
  // From a row without a date, only such rows follow.
  expect(
    (
      await after(
        local.tickets((ticket) => ({ id: ticket.id }), {
          orderBy: (ticket) => [
            ticket.dueOn.descending.nullsLast,
            ticket.priority.ascending,
            ticket.id.descending,
          ],
          forUpdate: true,
        }),
        [null, "1", "5"],
      )
    ).sql,
  ).toContain(
    'WHERE "tickets"."due_on" IS NULL AND (("tickets"."due_on" IS NULL AND "tickets"."priority" > $1) OR ("tickets"."due_on" IS NULL AND "tickets"."priority" = $2 AND "tickets"."id" < $3))\n',
  );

  // Raw SQL in the projection is computed once, in a derived table.
  const derived = await after(
    local.tickets(
      (ticket) => ({
        id: ticket.id,
        twice: sql<number>`${ticket.priority} * 2`,
      }),
      {
        orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
      },
    ),
    ["3", "10"],
  );

  expect(derived.sql).not.toContain("UNION ALL");
  expect(derived.sql).toContain(
    'AS "__symmetria_page"\nWHERE "__symmetria_page"."__symmetria_order_0" <= $1 AND ("__symmetria_page"."__symmetria_order_0" < $2 OR ("__symmetria_page"."__symmetria_order_0" = $3 AND "__symmetria_page"."__symmetria_order_1" > $4))\n',
  );

  // A CTE read by every branch would be computed in full.
  const urgent = local
    .tickets((ticket) => ({ id: ticket.id }), {
      where: (ticket) => ticket.priority.above(1),
    })
    .cte("urgent");
  const filtered = await after(
    local.tickets((ticket) => ({ id: ticket.id }), {
      where: (ticket) => ticket.id.in(urgent((row) => ({ id: row.id }))),
      orderBy: (ticket) => [ticket.priority.descending, ticket.id.ascending],
    }),
    ["3", "10"],
  );

  expect(filtered.sql).not.toContain("UNION ALL");
  expect(filtered.sql).toContain(
    'FROM "urgent") AND "tickets"."priority" <= $2 AND ("tickets"."priority" < $3 OR ("tickets"."priority" = $4 AND "tickets"."id" > $5))\n',
  );
  expect(filtered.parameters).toEqual([1, "3", "3", "3", "10"]);
});

test("page() returns the selected fields alone, under keys of any length", async () => {
  const { local, sent, answer } = ticketPages();
  const long =
    "aResultKeyThatIsFarTooLongToBeAnSqlAliasBecauseItRunsWellPastSixtyThreeBytes";
  const list = local.tickets(
    (ticket) => ({
      id: ticket.id,
      [long]: ticket.title,
      // A field named like a hidden cursor column moves the column aside.
      __symmetria_cursor_0: ticket.priority,
    }),
    {
      orderBy: (ticket) => [ticket.dueOn.descending, ticket.id.ascending],
    },
  );

  await list.page({ size: 2 });

  // The long key travels under a shorter alias; the cursor columns are
  // named like no selected field.
  const [, alias] = /"title" AS "(aResultKey[^"]+)"/.exec(sent.pop()!.sql)!;

  expect(Buffer.byteLength(long)).toBeGreaterThan(63);
  expect(Buffer.byteLength(alias!)).toBeLessThanOrEqual(63);
  answer.rows = [1, 2, 3].map((id) => ({
    id,
    [alias!]: `ticket ${id}`,
    __symmetria_cursor_0: id * 10,
    __symmetria_cursor_0_: id === 3 ? null : "2026-01-01",
    __symmetria_cursor_1: String(id),
  }));

  const page = await list.page({ size: 2 });

  expect(sent.pop()!.sql).toContain(
    '(to_json("tickets"."due_on")#>>\'{}\') AS "__symmetria_cursor_0_", "tickets"."id"::text AS "__symmetria_cursor_1"',
  );
  expect(page.items).toEqual([
    { id: 1, [long]: "ticket 1", __symmetria_cursor_0: 10 },
    { id: 2, [long]: "ticket 2", __symmetria_cursor_0: 20 },
  ]);
  expect(page.items.map((item) => Object.keys(item))).toEqual([
    ["id", long, "__symmetria_cursor_0"],
    ["id", long, "__symmetria_cursor_0"],
  ]);
  // The rows the driver returned are not changed.
  expect(Object.keys(answer.rows[0]!)).toHaveLength(5);
  expect(
    JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString()).values,
  ).toEqual(["2026-01-01", "2"]);
  expect(page.previousCursor).toBeNull();
});

test("a page is cut before the JOINs that neither choose nor order its rows", () => {
  const members = table({ id: int.auto, name: text });
  const boards = table({ id: int.auto, name: text, owner: members });
  const cards = table({
    id: int.auto,
    title: text,
    board: boards,
    assignee: members.nullable.inverse("assigned"),
  });
  const notes = table({ id: int.auto, card: cards, body: text });
  const tables = { members, boards, cards, notes };
  const closed = schema(tables);
  const open = schema(tables, { rowSecurity: false });
  // The columns the option callbacks below read, as far as they read them.
  type Card = {
    id: { asc: unknown };
    title: { isNot: (value: string) => unknown };
    assignee: { name: { is: (value: string) => unknown; asc: unknown } };
  };
  // The page hands on the columns the rest of the statement reads: the key,
  // which is returned, counted by and ordered by, and the keys of the JOINs
  // that follow. The title is read by no one outside the page.
  const page = (rows: string, keys = ["assignee_id"]) =>
    `FROM (SELECT ${["id", ...keys].map((name) => `"cards"."${name}" AS "${name}"`).join(", ")}\nFROM "cards"\n${rows}) AS "cards"`;
  const noteCount =
    '(SELECT COUNT(*) AS "count"\nFROM "notes"\nWHERE "cards"."id" = "notes"."card_id") AS "notes"';
  const assigned = (
    database: typeof closed,
    options: Record<string, unknown>,
  ) =>
    database
      .cards(
        (card) => ({
          id: card.id,
          assignee: card.assignee.name,
          notes: card.notes.count(),
        }),
        options as never,
      )
      .toSQL();
  const assignee =
    'LEFT JOIN "members" AS "assignee" ON "cards"."assignee_id" = "assignee"."id"';

  // An optional path is a LEFT JOIN to at most one row: it keeps every card
  // once, whoever may read the member, so only the five cards of the page
  // are joined and counted. The option plays no part.
  for (const database of [closed, open]) {
    expect(
      assigned(database, {
        where: (card: Card) => card.title.isNot(""),
        orderBy: { id: "desc" },
        limit: 5,
        offset: 20,
      }),
    ).toEqual({
      sql: `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee", ${noteCount}\n${page('WHERE "cards"."title" <> $1\nORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20')}\n${assignee}\nORDER BY "cards"."id" DESC`,
      parameters: [""],
    });
    // A filter or an ordering that reads the member needs the JOIN first.
    expect(
      assigned(database, {
        where: (card: Card) => card.assignee.name.is("Ada"),
        orderBy: { id: "desc" },
        limit: 5,
        offset: 20,
      }).sql,
    ).toBe(
      `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee", ${noteCount}\nFROM "cards"\n${assignee}\nWHERE "assignee"."name" = $1\nORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20`,
    );
    expect(
      assigned(database, {
        orderBy: (card: Card) => [card.assignee.name.asc, card.id.asc],
        limit: 5,
        offset: 20,
      }).sql,
    ).toEndWith(
      `FROM "cards"\n${assignee}\nORDER BY "assignee"."name" ASC, "cards"."id" ASC\nLIMIT 5\nOFFSET 20`,
    );
  }

  // A required path is an INNER JOIN, which leaves a card out when a
  // row-level security policy hides its board: with the option left out it
  // decides which cards make the page, as before.
  const boarded = (database: typeof closed, offset = 20) =>
    database
      .cards(
        (card) => ({
          id: card.id,
          board: card.board.name,
          owner: card.board.owner.name,
          assignee: card.assignee.name,
          notes: card.notes.count(),
        }),
        { orderBy: { id: "desc" }, limit: 5, offset },
      )
      .toSQL().sql;
  const fields = `SELECT "cards"."id" AS "id", "board"."name" AS "board", "board_owner"."name" AS "owner", "assignee"."name" AS "assignee", ${noteCount}`;
  const paths =
    'INNER JOIN "boards" AS "board" ON "cards"."board_id" = "board"."id"\nINNER JOIN "members" AS "board_owner" ON "board"."owner_id" = "board_owner"."id"\nLEFT JOIN "members" AS "assignee" ON "cards"."assignee_id" = "assignee"."id"';

  expect(boarded(closed)).toBe(
    `${fields}\nFROM "cards"\n${paths}\nORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20`,
  );
  expect(boarded(open)).toBe(
    `${fields}\n${page('ORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20', ["board_id", "assignee_id"])}\n${paths}\nORDER BY "cards"."id" DESC`,
  );

  // Without a subquery among the fields, the JOINs alone are worth the cut
  // when an OFFSET skips rows: PostgreSQL would join those as well.
  const named = (options: Record<string, unknown>) =>
    closed
      .cards(
        (card) => ({ id: card.id, assignee: card.assignee.name }),
        options as never,
      )
      .toSQL().sql;
  const uncut = `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee"\nFROM "cards"\n${assignee}\nORDER BY "cards"."id" DESC`;

  expect(named({ orderBy: { id: "desc" }, limit: 5, offset: 20 })).toBe(
    `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee"\n${page('ORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20')}\n${assignee}\nORDER BY "cards"."id" DESC`,
  );
  expect(named({ orderBy: { id: "desc" }, limit: 5 })).toBe(
    `${uncut}\nLIMIT 5`,
  );
  expect(named({ orderBy: { id: "desc" }, limit: 5, offset: 0 })).toBe(
    `${uncut}\nLIMIT 5\nOFFSET 0`,
  );
  // A row lock names the rows of the statement's own tables.
  expect(
    named({ orderBy: { id: "desc" }, limit: 5, offset: 20, forUpdate: true }),
  ).toBe(`${uncut}\nLIMIT 5\nOFFSET 20\nFOR UPDATE OF "cards"`);
  expect(
    prepare({ size: int, skip: int }, (parameters) =>
      closed.cards((card) => ({ id: card.id, assignee: card.assignee.name }), {
        orderBy: { id: "desc" },
        limit: parameters.size,
        offset: parameters.skip,
      }),
    ).toSQL({ size: 5, skip: 20 }),
  ).toEqual({
    sql: `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee"\n${page('ORDER BY "cards"."id" DESC\nLIMIT $1\nOFFSET $2')}\n${assignee}\nORDER BY "cards"."id" DESC`,
    parameters: [5, 20],
  });

  // A $scope() on a required path's table makes it a LEFT JOIN with the
  // filter in ON, which still keeps every card once; the INNER JOIN beside
  // it follows the page only when the option allows.
  const scoped = (database: typeof closed) =>
    database
      .$scope({ members: (member) => member.name.isNot("x") })
      .cards(
        (card) => ({
          id: card.id,
          board: card.board.name,
          assignee: card.assignee.name,
        }),
        { orderBy: { id: "desc" }, limit: 5, offset: 20 },
      )
      .toSQL().sql;
  const scopedPaths =
    'INNER JOIN "boards" AS "board" ON "cards"."board_id" = "board"."id"\nLEFT JOIN "members" AS "assignee" ON ("cards"."assignee_id" = "assignee"."id" AND "assignee"."name" <> $1)';

  expect(scoped(closed)).toEndWith(
    `FROM "cards"\n${scopedPaths}\nORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20`,
  );
  expect(scoped(open)).toEndWith(
    `${page('ORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20', ["board_id", "assignee_id"])}\n${scopedPaths}\nORDER BY "cards"."id" DESC`,
  );

  // The shape that identifies a query to its page cursors keeps the JOINs
  // inside and the reserved source names, as every version rendered it.
  const shaped = open.cards(
    (card) => ({
      id: card.id,
      board: card.board.name,
      assignee: card.assignee.name,
      notes: card.notes.count(),
    }),
    { orderBy: { id: "desc" }, limit: 5, offset: 20 },
  );

  expect(compileShape(shaped[QUERY_PLAN]).sql).toBe(
    `SELECT "cards"."id" AS "id", "__symmetria_path_0"."name" AS "board", "__symmetria_path_1"."name" AS "assignee", (SELECT COUNT(*) AS "count"\nFROM "notes" AS "__symmetria_aggregate_0"\nWHERE "cards"."id" = "__symmetria_aggregate_0"."card_id") AS "notes"\nFROM "cards" AS "cards"\nINNER JOIN "boards" AS "__symmetria_path_0" ON "cards"."board_id" = "__symmetria_path_0"."id"\nLEFT JOIN "members" AS "__symmetria_path_1" ON "cards"."assignee_id" = "__symmetria_path_1"."id"\nORDER BY "cards"."id" DESC\nLIMIT 5\nOFFSET 20`,
  );
});

test("a statement with hand-written SQL keeps every source where 4.2.2 wrote it", async () => {
  const sent: string[] = [];
  const executor = async (statement: { sql: string }) => {
    sent.push(statement.sql);

    return [{ count: 1 }];
  };
  const members = table({ id: int.auto, name: text, rank: int });
  const boards = table({ id: int.auto, name: text, owner: members });
  const cards = table({
    id: int.auto,
    title: text,
    rank: int,
    board: boards,
    assignee: members.nullable.inverse("assigned"),
  }).computed((card) => ({ loud: sql<string>`upper(${card.title})` }));
  const notes = table({ id: int.auto, card: cards, body: text });
  const labels = table({ id: int.auto, tag: text });
  const cardLabels = junction({ card: cards, label: labels });
  const tables = { members, boards, cards, notes, labels, cardLabels };
  const closed = schema(tables, { executor });
  const open = schema(tables, { rowSecurity: false, executor });
  const page = { orderBy: { id: "asc" }, limit: 3, offset: 2 } as const;
  const assignee =
    'LEFT JOIN "members" AS "assignee" ON "cards"."assignee_id" = "assignee"."id"';
  const assigned = (where: unknown) =>
    closed
      .cards((card) => ({ id: card.id, assignee: card.assignee.name }), {
        where,
        ...page,
      } as never)
      .toSQL().sql;
  /** The statement with the JOIN inside the page, as 4.2.2 wrote it. */
  const inside = (filter: string) =>
    `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee"\nFROM "cards"\n${assignee}\nWHERE ${filter}\nORDER BY "cards"."id" ASC\nLIMIT 3\nOFFSET 2`;

  type Card = {
    rank: { above: (value: number) => unknown };
    loud: { is: (value: string) => unknown };
  };

  // A filter of the library's own means the card's rank: the page is cut
  // first and joined afterwards.
  expect(assigned((card: Card) => card.rank.above(1))).toBe(
    `SELECT "cards"."id" AS "id", "assignee"."name" AS "assignee"\nFROM (SELECT "cards"."id" AS "id", "cards"."assignee_id" AS "assignee_id"\nFROM "cards"\nWHERE "cards"."rank" > $1\nORDER BY "cards"."id" ASC\nLIMIT 3\nOFFSET 2) AS "cards"\n${assignee}\nORDER BY "cards"."id" ASC`,
  );
  // Written by hand, `rank` may mean the member's (PostgreSQL calls it
  // ambiguous here, as it did): inside a page cut first it would be the
  // card's, or a name the page does not know. The JOIN stays inside.
  expect(assigned(() => sql<boolean>`rank > 1`)).toBe(
    inside("(rank > 1) = (TRUE)"),
  );
  // A computed field is hand-written SQL wherever it is read.
  expect(assigned((card: Card) => card.loud.is("X"))).toBe(
    inside('(upper("cards"."title")) = $1'),
  );
  // So is a template anywhere else in the statement, such as a field of a
  // nested list: nothing reads its text to tell what it could name.
  const nested = (byHand: boolean) =>
    closed
      .cards(
        (card) => ({
          id: card.id,
          assignee: card.assignee.name,
          notes: card.notes((note) => ({
            body: byHand ? sql<string>`upper(${note.body})` : note.body,
          })),
        }),
        { orderBy: { id: "asc" }, limit: 3 },
      )
      .toSQL().sql;

  expect(nested(false)).toContain(`LIMIT 3) AS "cards"\n${assignee}`);
  expect(nested(true)).toEndWith(
    `FROM "cards"\n${assignee}\nORDER BY "cards"."id" ASC\nLIMIT 3`,
  );
  // Without a JOIN the page is cut as 4.2.2 cut it, the filter inside.
  expect(
    closed
      .cards((card) => ({ id: card.id, notes: card.notes.count() }), {
        where: () => sql<boolean>`rank > 1`,
        orderBy: { id: "asc" },
        limit: 3,
      })
      .toSQL().sql,
  ).toEndWith(
    'FROM (SELECT "cards"."id" AS "id"\nFROM "cards"\nWHERE (rank > 1) = (TRUE)\nORDER BY "cards"."id" ASC\nLIMIT 3) AS "cards"\nORDER BY "cards"."id" ASC',
  );

  // A `$scope()` filter counts by what its callback answers when the
  // statement runs, for a query built while it answered otherwise.
  let byHand = false;
  const scoped = closed
    .$scope({
      cards: (card) => (byHand ? sql<boolean>`rank > 1` : card.rank.above(1)),
    })
    .cards((card) => ({ id: card.id, assignee: card.assignee.name }), page);

  expect(scoped.toSQL().sql).toContain(`OFFSET 2) AS "cards"\n${assignee}`);
  byHand = true;
  expect(scoped.toSQL().sql).toBe(inside("(rank > 1) = (TRUE)"));
  byHand = false;
  expect(scoped.toSQL().sql).toContain(`OFFSET 2) AS "cards"\n${assignee}`);

  // Where the schema says no policy hides rows, a JOIN that nothing reads is
  // left out, and a many-to-many filter reads the link table alone. SQL
  // written by hand may read either by a bare name: both JOINs stay.
  const board =
    'INNER JOIN "boards" AS "board" ON "cards"."board_id" = "board"."id"';
  const boarded = (where?: unknown) =>
    open.cards(
      (card) => ({ id: card.id, board: card.board.name }),
      (where ? { where } : {}) as never,
    );

  await boarded().count();
  expect(sent.pop()).toBe('SELECT COUNT(*) AS "count"\nFROM "cards"');
  await boarded(() => sql<boolean>`name <> 'x'`).count();
  expect(sent.pop()).toBe(
    `SELECT COUNT(*) AS "count"\nFROM "cards"\n${board}\nWHERE (name <> 'x') = (TRUE)`,
  );

  const labelled = (filter?: () => unknown) =>
    open
      .cards((card) => ({ id: card.id }), {
        where: (card) => card.labels.some(filter as never),
      })
      .toSQL().sql;

  expect(labelled()).toEndWith(
    'FROM "card_labels"\nWHERE "cards"."id" = "card_labels"."card_id")',
  );
  expect(labelled(() => sql<boolean>`tag = 'red'`)).toEndWith(
    `FROM "card_labels"\nINNER JOIN "labels" ON "card_labels"."label_id" = "labels"."id"\nWHERE "cards"."id" = "card_labels"."card_id" AND (tag = 'red') = (TRUE))`,
  );

  // Grouped for every board, the cards' totals are one more source of the
  // statement, with a column called `count`: beside hand-written SQL they
  // stay a subquery per board.
  expect(
    closed
      .boards((board) => ({ id: board.id, cards: board.cards.count() }))
      .toSQL().sql,
  ).toContain('GROUP BY "cards"."board_id"');
  expect(
    closed
      .boards((board) => ({
        id: board.id,
        shout: sql<string>`upper(${board.name})`,
        cards: board.cards.count(),
      }))
      .toSQL().sql,
  ).toBe(
    'SELECT "boards"."id" AS "id", upper("boards"."name") AS "shout", (SELECT COUNT(*) AS "count"\nFROM "cards"\nWHERE "boards"."id" = "cards"."board_id") AS "cards"\nFROM "boards"',
  );
});
