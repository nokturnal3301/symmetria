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
  schema,
  table,
  index,
  createDatabase,
  int,
  smallint,
  text,
  bigint,
  numeric,
  real,
  doublePrecision,
  bool,
  uuid,
  jsonb,
  date,
  time,
  interval,
  timestamp,
  timestamptz,
  oneOf,
  sql,
  dateTrunc,
  prepare,
  customType,
  type Page,
  type PageCursor,
  type PageOptions,
} from "../../../packages/runtime/src";
import {
  postgres,
  searchPathURL,
  testDatabase,
  transactionPooling,
} from "../../support/postgres";
import { createSchemaSQL } from "../../../packages/kit/src";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "modular schema and query conveniences on PostgreSQL",
  () => {
    const namespace = `symmetria_magic_${crypto.randomUUID().replaceAll("-", "")}`;
    const driver = postgres({ url: searchPathURL(namespace), max: 1 });
    const authors = table({
      id: int.auto,
      email: text.unique,
      firstName: text,
      lastName: text,
      visits: bigint.default(9007199254740993n),
    }).computed((authors) => ({
      fullName: sql<string>`concat_ws(' ', ${authors.firstName}, ${authors.lastName})`,
    }));
    const posts = table({
      id: int.auto,
      title: text,
      author: authors.nullable.index,
      state: oneOf("draft", "published").default("draft"),
      createdAt: timestamptz.nullable,
      metadata: jsonb<{
        settings?: { theme: string };
        tags: string[];
      }>().default({ tags: [] }),
    });
    const tags = table({ id: int.auto, label: text });
    const postTags = junction({ post: posts, tag: tags });
    const appSchema = schema({ authors, posts, tags, postTags });
    const database = createDatabase({ schema: appSchema, driver });

    const run = (statement: string) =>
      driver.execute({ sql: statement, parameters: [] });

    beforeAll(async () => {
      await run(`CREATE SCHEMA "${namespace}"`);

      for (const query of createSchemaSQL(appSchema.$snapshot())) {
        await driver.execute(query);
      }
    });
    beforeEach(async () => {
      await run(
        "TRUNCATE authors, posts, tags, post_tags RESTART IDENTITY CASCADE",
      );
      await database.authors
        .insert([
          { email: "ada", firstName: "Ada", lastName: "Lovelace" },
          { email: "grace", firstName: "Grace", lastName: "Hopper" },
        ])
        .execute();
      await database.posts
        .insert([
          {
            title: "First",
            authorId: 1,
            state: "published",
            createdAt: new Date("2026-01-01"),
            metadata: { settings: { theme: "dark" }, tags: ["sql"] },
          },
          {
            title: "Second",
            authorId: 1,
            state: "draft",
            createdAt: new Date("2026-01-01"),
          },
          {
            title: "Third",
            authorId: 2,
            state: "published",
            createdAt: new Date("2026-02-01"),
          },
          { title: "Fourth", authorId: null },
          { title: "Fifth", authorId: null },
        ])
        .execute();
      await database.tags.insert({ label: "postgres" }).execute();
      await database.postTags.insert({ postId: 1, tagId: 1 }).execute();
    });
    afterAll(async () => {
      try {
        await run(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      } finally {
        await database.$close();
      }
    });

    test("raw windows see all parents before pagination with nested collections", async () => {
      const rows = await database.authors(
        (author) => ({
          id: author.id,
          total: sql<bigint>`count(*) OVER ()`,
          position: sql<bigint>`row_number() OVER (ORDER BY ${author.id})`,
          posts: author.posts(
            (post) => ({
              id: post.id,
            }),
            { orderBy: (post) => post.id.ascending },
          ),
        }),
        { orderBy: (author) => author.id.ascending, limit: 1, offset: 1 },
      );
      expect(rows).toEqual([
        { id: 2, total: 2n, position: 2n, posts: [{ id: 3 }] },
      ]);
    });

    test("raw aggregates summarize the full input alongside scalar subqueries", async () => {
      const posts = database
        .posts(
          (post) => ({
            id: post.id,
          }),
          { orderBy: (post) => post.id.ascending, limit: 1 },
        )
        .scalar();
      expect(
        await database.authors(
          (author) => ({
            total: sql<bigint>`sum(${author.id})`,
            post: posts,
          }),
          { limit: 1 },
        ),
      ).toEqual([{ total: 3n, post: 1 }]);
    });

    test("raw windows retain nested pagination semantics", async () => {
      const rows = await database.authors(
        (author) => ({
          id: author.id,
          posts: author.posts(
            (post) => ({
              id: post.id,
              total: sql<number>`(count(*) OVER ())::int`,
              tags: post.tags((tag) => ({ label: tag.label })),
            }),
            { orderBy: (post) => post.id.ascending, limit: 1 },
          ),
        }),
        { orderBy: (author) => author.id.ascending, limit: 1 },
      );
      expect(rows).toEqual([
        { id: 1, posts: [{ id: 1, total: 2, tags: [{ label: "postgres" }] }] },
      ]);
    });

    test("callback JOINs, computed fields, nested projections and derived tables preserve types and values", async () => {
      const query = database.posts(
        (posts, { leftJoin }) => {
          const author = leftJoin(posts.author);

          return {
            title: posts.title,
            author: { name: author.fullName, visits: author.visits },
          };
        },
        { where: (posts, { leftJoin }) => posts.id.is(1) },
      );
      expect(await query.one()).toEqual({
        title: "First",
        author: { name: "Ada Lovelace", visits: 9007199254740993n },
      });
      const derived = query.as("article");
      expect(
        await derived((article) => ({ author: article.author })).one(),
      ).toEqual({
        author: { name: "Ada Lovelace", visits: 9007199254740993n },
      });
      expect(
        await database
          .posts((posts, { innerJoin }) => {
            const tags = innerJoin(posts.tags);

            return { label: tags.label };
          })
          .one(),
      ).toEqual({ label: "postgres" });
      expect(
        await database
          .posts(
            (posts) => ({
              id: posts.id,
              state: posts.state,
              title: posts.title,
              createdAt: posts.createdAt,
              metadata: posts.metadata,
              authorId: posts.authorId,
              author: posts.author((author) => ({
                id: author.id,
                visits: author.visits,
                email: author.email,
                firstName: author.firstName,
                lastName: author.lastName,
                fullName: author.fullName,
              })),
            }),
            { where: (posts) => (({ posts }) => posts.id.is(1))({ posts }) },
          )
          .execute(),
      ).toMatchObject([
        { author: { fullName: "Ada Lovelace", visits: 9007199254740993n } },
      ]);
    });

    test("relation counts and existence work for forward, reverse and junction relations", async () => {
      const rows = await database
        .authors(
          (authors) => ({
            name: authors.fullName,
            published: authors
              .posts({ where: (posts) => posts.state.is.published })
              .count(),
            drafts: authors
              .posts({ where: (posts) => posts.state.is.draft })
              .exists(),
          }),
          { orderBy: (authors) => authors.id.ascending },
        )
        .execute();
      expect(rows).toEqual([
        { name: "Ada Lovelace", published: 1, drafts: true },
        { name: "Grace Hopper", published: 1, drafts: false },
      ]);
      expect(
        await database
          .posts(
            (posts) => ({
              id: posts.id,
              tags: posts.tags.count(),
              author: posts.author.exists(),
            }),
            {
              where: (posts) => posts.id.in([1, 4]),
              orderBy: (posts) => posts.id.ascending,
            },
          )
          .execute(),
      ).toEqual([
        { id: 1, tags: 1, author: true },
        { id: 4, tags: 0, author: false },
      ]);
    });

    test("smart joins retain unmatched forward, reverse and many-to-many rows", async () => {
      const forward = await database
        .posts(
          (posts, { join }) => {
            const author = join(posts.author);

            return {
              id: posts.id,
              author: author.firstName,
            };
          },
          { orderBy: (posts, { join }) => posts.id.ascending },
        )
        .execute();
      expect(forward).toHaveLength(5);
      expect(forward.at(-1)).toEqual({ id: 5, author: null });
      await database.authors
        .insert({ email: "new", firstName: "New", lastName: "Author" })
        .execute();
      expect(
        await database
          .authors(
            (authors, { join }) => {
              const posts = join(authors.posts);

              return {
                author: authors.firstName,
                title: posts.title,
              };
            },
            { where: (authors, { join }) => authors.email.is("new") },
          )
          .one(),
      ).toEqual({ author: "New", title: null });
      expect(
        await database
          .posts((posts, { join }) => {
            const tags = join(posts.tags);

            return { id: posts.id, tag: tags.label };
          })
          .execute(),
      ).toHaveLength(5);
    });

    test("JSON paths, conditional null narrowing and prepared object selections execute correctly", async () => {
      const lookup = prepare({ theme: text }, (parameters) =>
        database.posts(
          (posts) => ({
            id: posts.id,
            theme: posts.metadata.path("settings", "theme"),
          }),
          {
            where: (posts) =>
              posts.metadata.path("settings", "theme").is(parameters.theme),
          },
        ),
      );
      expect(await lookup.execute({ theme: "dark" })).toEqual([
        { id: 1, theme: "dark" },
      ]);
      expect(
        await database
          .posts(
            (posts) => ({
              id: posts.id,
            }),
            { where: (posts) => posts.metadata.path("tags").contains(["sql"]) },
          )
          .execute(),
      ).toEqual([{ id: 1 }]);
      expect(
        await database
          .posts(
            (posts) => ({
              theme: posts.metadata.path("settings", "theme").as("theme"),
            }),
            { where: (posts) => posts.id.is(2) },
          )
          .one(),
      ).toEqual({ theme: null });
      const dates = await database
        .posts((posts, { whereNotNull }) => {
          const required0 = whereNotNull(posts.createdAt);

          return { createdAt: required0 };
        })
        .execute();
      expect(dates).toHaveLength(3);
      expect(dates.every((row) => row.createdAt instanceof Date)).toBe(true);
    });

    test("page() keeps its size and cursor before and during execution", async () => {
      const query = database.posts((r) => ({ id: r.id }), {
        orderBy: (r) => r.id.asc,
      });
      const options: PageOptions<{ id: number }> = { size: 2 };
      const first = query.page(options);
      options.size = 4;
      const page = await first;
      expect(page.items).toEqual([{ id: 1 }, { id: 2 }]);

      options.size = 1;
      options.after = page.nextCursor;
      const pending = query.page(options).then((value) => value);
      options.size = 5;
      options.after = null;
      const second = await pending;
      expect(second.items).toEqual([{ id: 3 }]);
      expect(second.nextCursor).not.toBeNull();
      expect(
        (await query.page({ size: 2, before: second.previousCursor })).items,
      ).toEqual(page.items);
    });

    test("overlapping pages().next() calls advance one cursor per iterator", async () => {
      const query = database.posts((r) => ({ id: r.id }), {
        orderBy: (r) => r.id.asc,
      });
      const options = { size: 2 };
      const pages = query.pages(options);
      options.size = 3;
      const iterator = pages[Symbol.asyncIterator]();
      const results = await Promise.all(
        Array.from({ length: 4 }, () => iterator.next()),
      );
      expect(results.map((r) => (r.done ? null : r.value.items))).toEqual([
        [{ id: 1 }, { id: 2 }],
        [{ id: 3 }, { id: 4 }],
        [{ id: 5 }],
        null,
      ]);
      expect(await pages[Symbol.asyncIterator]().next()).toEqual(results[0]!);
    });

    test("keyset pages handle duplicate sort values, both directions, NULL order and hidden keys", async () => {
      for (const direction of ["ascending", "descending"] as const) {
        for (const nulls of ["nullsFirst", "nullsLast"] as const) {
          const query = database.posts(
            (posts) => ({
              title: posts.title,
            }),
            {
              orderBy: (posts) => [
                posts.createdAt[direction][nulls],
                posts.id.descending,
              ],
            },
          );
          const expected = await query.execute();
          const items: { title: string }[] = [];
          let cursor: PageCursor<{ title: string }> | null = null;
          let pages = 0;
          do {
            const page = await query.page({ size: 2, after: cursor });
            items.push(...page.items);
            cursor = page.nextCursor;
            expect(++pages).toBeLessThan(5);
          } while (cursor);
          expect(items).toEqual(expected);
          expect(pages).toBe(3);
        }
      }

      const query = database.posts(
        (posts) => ({
          id: posts.id,
        }),
        { orderBy: (posts) => posts.id.ascending },
      );
      const first = await query.page({ size: 2 });
      expect(first.items).toEqual([{ id: 1 }, { id: 2 }]);
      await expect(
        query({ where: (posts) => posts.id.above(1) }).page({
          size: 2,
          after: first.nextCursor,
        }),
      ).rejects.toThrow(/another query/);
      await expect(
        database
          .posts(
            (posts) => ({
              id: posts.id,
            }),
            { orderBy: (posts) => posts.createdAt.ascending },
          )
          .page({ size: 2 }),
      ).rejects.toThrow(/complete primary key/);
      await expect(query.page({ size: 0 })).rejects.toThrow(
        /positive safe integer/,
      );
      await expect(
        query.page({ size: 2, after: "broken" as PageCursor<{ id: number }> }),
      ).rejects.toThrow(/invalid page cursor/);
      await run(
        "UPDATE posts SET created_at = '2026-01-01 00:00:00.000001+00' WHERE id = 1",
      );
      await run(
        "UPDATE posts SET created_at = '2026-01-01 00:00:00.000002+00' WHERE id = 2",
      );
      const precise = database.posts(
        (posts) => ({
          id: posts.id,
        }),
        { orderBy: (posts) => [posts.createdAt.ascending, posts.id.ascending] },
      );
      const preciseFirst = await precise.page({ size: 1 });
      const preciseSecond = await precise.page({
        size: 1,
        after: preciseFirst.nextCursor,
      });
      expect(preciseFirst.items).toEqual([{ id: 1 }]);
      expect(preciseSecond.items).toEqual([{ id: 2 }]);
    });

    test("cursors distinguish filters on NaN and signed infinities", async () => {
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ samples: { id: int.auto, value: doublePrecision } }),
      });
      try {
        const samples = fixture.database.samples;
        const values = [NaN, Infinity, -Infinity];
        await samples.insert(
          [...values, ...values].map((value) => ({ value })),
        );
        const query = (value: number) =>
          samples((r) => ({ id: r.id }), {
            where: (r) => r.value.is(value),
            orderBy: (r) => r.id.asc,
          });
        for (const [i, value] of values.entries()) {
          const { nextCursor } = await query(value).page({ size: 1 });
          expect(
            (await query(value).page({ size: 1, after: nextCursor })).items,
          ).toEqual([{ id: i + 4 }]);
          for (const other of values.filter((v) => !Object.is(v, value))) {
            await expect(
              query(other).page({ size: 1, after: nextCursor }),
            ).rejects.toThrow(/another query/);
          }
        }
      } finally {
        await fixture.close();
      }
    });

    test("cursors round-trip long text and preserve array bounds used to break ties", async () => {
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({
          entries: { id: int.auto, label: text, nums: int.array },
        }),
      });
      try {
        await fixture.driver.execute({
          sql: `INSERT INTO entries (label, nums) VALUES
            (repeat('z', 50000), '{1,2}'),
            (repeat('a', 50000), '[0:1]={1,2}')`,
          parameters: [],
        });
        for (const key of ["label", "nums"] as const) {
          const query = fixture.database.entries((r) => ({ id: r.id }), {
            orderBy: (r) => [r[key].ascending, r.id.ascending],
          });
          const first = await query.page({ size: 1 });
          expect(first.items).toEqual([{ id: 2 }]);
          const second = await query.page({ size: 1, after: first.nextCursor });
          expect(second.items).toEqual([{ id: 1 }]);
          expect(second.nextCursor).toBeNull();
          expect(
            (await query.page({ size: 1, before: second.previousCursor }))
              .items,
          ).toEqual(first.items);
        }
      } finally {
        await fixture.close();
      }
    });

    test("a page with a row lock locks its rows and the row read ahead, whatever the projection holds", async () => {
      const jobs = table({
        id: int.auto,
        name: text,
        createdAt: timestamptz.now,
      }).computed((job) => ({ upper: sql<string>`upper(${job.name})` }));
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ jobs }),
      });
      try {
        const db = fixture.database;
        type Session = Pick<typeof db, "jobs">;
        const ids = Array.from({ length: 12 }, (_, index) => index + 1);
        await db.jobs.insert(ids.map((id) => ({ name: `job ${id}` })));
        // From another connection: the rows it can no longer lock.
        const locked = async () => {
          const free = await db.jobs((job) => ({ id: job.id }), {
            forUpdate: { skipLocked: true },
          });
          return ids.filter((id) => !free.some((row) => row.id === id));
        };
        const check = async <Row extends { id: number }>(
          read: (session: Session) => {
            page: (options: PageOptions<Row>) => Promise<Page<Row>>;
          },
        ) => {
          // Three pages of two rows, each in a transaction of its own.
          const first = await db.$transaction((tx) =>
            read(tx).page({ size: 2 }),
          );
          const second = await db.$transaction(async (tx) => {
            const page = await read(tx).page({
              size: 2,
              after: first.nextCursor,
            });
            expect(await locked()).toEqual([3, 4, 5]);
            return page;
          });
          const third = await db.$transaction((tx) =>
            read(tx).page({ size: 2, after: second.nextCursor }),
          );
          expect(second.items.map((row) => row.id)).toEqual([3, 4]);
          // Backward from job 5: jobs 4 and 3, and job 2 read ahead.
          await db.$transaction(async (tx) => {
            const page = await read(tx).page({
              size: 2,
              before: third.previousCursor,
            });
            expect(page.items.map((row) => row.id)).toEqual([3, 4]);
            expect(await locked()).toEqual([2, 3, 4]);
          });
          expect(await locked()).toEqual([]);
        };

        for (const forUpdate of [true, { of: ["jobs"] }] as const) {
          await check((session) =>
            session.jobs((job) => ({ id: job.id, name: job.name }), {
              orderBy: (job) => job.id.asc,
              forUpdate,
            }),
          );
          await check((session) =>
            session.jobs(
              (job) => ({ id: job.id, day: dateTrunc("day", job.createdAt) }),
              { orderBy: (job) => job.id.asc, forUpdate },
            ),
          );
          await check((session) =>
            session.jobs(
              (job) => ({
                id: job.id,
                upper: sql<string>`upper(${job.name})`,
              }),
              { orderBy: (job) => job.id.asc, forUpdate },
            ),
          );
          await check((session) =>
            session.jobs((job) => ({ id: job.id, upper: job.upper }), {
              orderBy: (job) => job.id.asc,
              forUpdate,
            }),
          );
          // The whole row holds the computed field.
          await check((session) =>
            session.jobs({ orderBy: (job) => job.id.asc, forUpdate }),
          );
          // A window function cannot be locked: PostgreSQL says so itself.
          await expect(
            db.$transaction((tx) =>
              tx
                .jobs(
                  (job, { rowNumber }) => ({
                    id: job.id,
                    position: rowNumber().over({ orderBy: job.id.asc }),
                  }),
                  { orderBy: (job) => job.id.asc, forUpdate },
                )
                .page({ size: 2 }),
            ),
          ).rejects.toThrow(/FOR UPDATE is not allowed with window functions/);
        }

        await check((session) =>
          session.jobs(
            (job) => ({ id: job.id, day: dateTrunc("day", job.createdAt) }),
            { orderBy: (job) => job.id.asc, forShare: true },
          ),
        );
      } finally {
        await fixture.close();
      }
    });

    test("pages of any ordering are the sorted read, forward and backward, as branches where an index serves the order", async () => {
      // SYMMETRIA_PAGE_SEED picks other rows and orderings; a failure names
      // the seed and the ordering it stopped at.
      const seed = Number(process.env.SYMMETRIA_PAGE_SEED ?? 20261222);
      let state = seed >>> 0;
      const random = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = state;
        mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
      };
      const below = (count: number) => Math.floor(random() * count);
      const pick = <Value>(values: readonly Value[]): Value =>
        values[below(values.length)]!;
      const orNull = <Value>(value: Value): Value | null =>
        random() < 0.3 ? null : value;
      const shuffled = <Value>(values: readonly Value[]): Value[] => {
        const result = [...values];
        for (let last = result.length - 1; last > 0; last--) {
          const other = below(last + 1);
          [result[last], result[other]] = [result[other]!, result[last]!];
        }
        return result;
      };

      // Few distinct values in every key, so each has duplicates, and NULLs
      // in the keys that take them. The same rows twice: `ranked` declares
      // the indexes some orderings below are read from, `loose` declares
      // none beyond its keys.
      const columns = () => ({
        id: int.auto,
        code: text.unique,
        grade: int,
        weight: smallint.nullable,
        label: text.nullable,
        due: date.nullable,
        active: bool,
        score: doublePrecision.nullable,
      });
      const ranked = table(columns()).indexes(
        ({ id, grade, weight, label, due, active }) => ({
          byGrade: index(grade.descending, id),
          byWeight: index(weight.descending.nullsLast, id.descending),
          byDue: index(active, due.ascending.nullsFirst, label.descending, id),
        }),
      );
      const loose = table(columns());
      const pairs = table({
        left: int,
        right: text,
        rank: int.nullable,
      }).primaryKey((pair) => [pair.left, pair.right]);
      const model = schema({ ranked, loose, pairs });
      const fixture = await testDatabase({ url: databaseUrl!, schema: model });
      const insert = (statement: string, parameters: unknown[] = []) =>
        fixture.driver.execute({ sql: statement, parameters });
      // Every statement the pages send, to tell how each was read.
      const sent: string[] = [];
      const db = createDatabase({
        schema: model,
        driver: {
          ...fixture.driver,
          execute: (query) => {
            sent.push(query.sql);

            return fixture.driver.execute(query);
          },
        },
      });
      /** The statements sent since the last call: how many as branches, how many as one SELECT with alternatives. */
      const forms = () => {
        const statements = sent.splice(0);

        return {
          branches: statements.filter((text) => text.includes("UNION ALL"))
            .length,
          alternatives: statements.filter(
            (text) => !text.includes("UNION ALL") && text.includes(" OR "),
          ).length,
        };
      };

      try {
        for (let id = 1; id <= 48; id++) {
          await insert(
            "INSERT INTO ranked (code, grade, weight, label, due, active, score) VALUES ($1, $2, $3, $4, $5, $6, $7)",
            [
              `c${String((id * 37) % 100).padStart(2, "0")}`,
              pick([1, 2, 3]),
              orNull(pick([10, 20, 30])),
              orNull(pick(["a", "B", "b", ""])),
              orNull(pick(["2025-12-31", "2026-01-01", "2026-02-01"])),
              random() < 0.5,
              orNull(pick(["0.5", "-2.25", "NaN", "Infinity"])),
            ],
          );
        }

        await insert(
          "INSERT INTO loose OVERRIDING SYSTEM VALUE SELECT * FROM ranked",
        );

        for (let left = 1; left <= 6; left++) {
          for (const right of ["w", "x", "y", "z"]) {
            await insert("INSERT INTO pairs VALUES ($1, $2, $3)", [
              left,
              right,
              orNull(pick([1, 2])),
            ]);
          }
        }

        type Direction = "ascending" | "descending";
        type Nulls = "nullsFirst" | "nullsLast" | undefined;
        type Key<Name extends string> = {
          name: Name;
          direction: Direction;
          nulls: Nulls;
        };
        type Column =
          | "grade"
          | "weight"
          | "label"
          | "due"
          | "active"
          | "score"
          | "code"
          | "id";
        const key = <Name extends string>(name: Name): Key<Name> => ({
          name,
          direction: pick(["ascending", "descending"]),
          nulls: pick([undefined, undefined, "nullsFirst", "nullsLast"]),
        });
        type Paged<Row> = {
          execute: () => Promise<Row[]>;
          page: (options: PageOptions<Row>) => Promise<Page<Row>>;
        };
        /** The ORDER BY list: it always holds the unique key. */
        const listed = <Value>(values: Value[]) =>
          values as [Value, ...Value[]];

        // Every page going forward, then from the last page back to the first.
        const walk = async <Row>(
          query: Paged<Row>,
          size: number,
          described: string,
        ) => {
          try {
            const expected = await query.execute();
            const forward: Page<Row>[] = [];
            let after: PageCursor<Row> | null = null;

            do {
              const page: Page<Row> = await query.page({ size, after });
              forward.push(page);
              after = page.nextCursor;
              expect(forward.length).toBeLessThanOrEqual(expected.length + 1);
            } while (after !== null);

            expect(forward.flatMap((page) => page.items)).toEqual(expected);
            expect(forward.map((page) => page.items.length)).toEqual(
              forward.map((_, index) =>
                Math.min(size, expected.length - index * size),
              ),
            );
            expect(forward[0]!.previousCursor).toBeNull();

            for (let index = forward.length - 1; index > 0; index--) {
              expect(
                await query.page({
                  size,
                  before: forward[index]!.previousCursor,
                }),
              ).toEqual(forward[index - 1]!);
            }

            return forward.length;
          } catch (error) {
            throw new Error(
              `seed ${seed}, page size ${size}, ${described}: ${error instanceof Error ? error.message : error}`,
              { cause: error },
            );
          }
        };
        let pages = 0;

        // An order a declared index of `ranked` returns, as declared or all
        // reversed, the second after the column its filter holds to one
        // value: every page with more than one way to follow its cursor is
        // read as branches, forward and backward.
        const mirrored = (keys: Key<Column>[]): Key<Column>[] =>
          keys.map(({ name, direction, nulls }) => ({
            name,
            direction: direction === "ascending" ? "descending" : "ascending",
            // An unsaid position is the default one, which turns with the direction.
            nulls:
              nulls && (nulls === "nullsFirst" ? "nullsLast" : "nullsFirst"),
          }));
        const served: { active?: true; keys: Key<Column>[] }[] = [
          {
            keys: [
              { name: "grade", direction: "descending", nulls: undefined },
              { name: "id", direction: "ascending", nulls: undefined },
            ],
          },
          {
            keys: [
              { name: "weight", direction: "descending", nulls: "nullsLast" },
              { name: "id", direction: "descending", nulls: undefined },
            ],
          },
          {
            active: true,
            keys: [
              { name: "due", direction: "ascending", nulls: "nullsFirst" },
              { name: "label", direction: "descending", nulls: undefined },
              { name: "id", direction: "ascending", nulls: undefined },
            ],
          },
        ];

        sent.length = 0;

        for (const { active, keys: declared } of served) {
          for (const keys of [declared, mirrored(declared)]) {
            pages += await walk(
              db.ranked((row) => ({ id: row.id, label: row.label }), {
                ...(active ? { where: { active: true } } : {}),
                orderBy: (row) =>
                  listed(
                    keys.map(({ name, direction, nulls }) => {
                      const ordering = row[name][direction];

                      return nulls ? ordering[nulls] : ordering;
                    }),
                  ),
              }),
              1 + below(8),
              `an index serves ORDER BY ${JSON.stringify(keys)}`,
            );

            const { branches, alternatives } = forms();

            expect({ keys, branches: branches > 0, alternatives }).toEqual({
              keys,
              branches: true,
              alternatives: 0,
            });
          }
        }

        // The same table without those indexes, the unique key last: no
        // index returns the order, and every page is one SELECT.
        for (let trial = 0; trial < 14; trial++) {
          const keys: Key<Column>[] = [
            ...shuffled([
              "grade",
              "weight",
              "label",
              "due",
              "active",
              "score",
            ] as const)
              .slice(0, 1 + below(3))
              .map(key),
            key(random() < 0.25 ? "code" : "id"),
          ];
          const filtered = random() < 0.3;

          pages += await walk(
            db.loose((row) => ({ id: row.id, due: row.due }), {
              // A range holds no key to one value.
              ...(filtered ? { where: (row) => row.grade.above(1) } : {}),
              orderBy: (row) =>
                listed(
                  keys.map(({ name, direction, nulls }) => {
                    const ordering = row[name][direction];

                    return nulls ? ordering[nulls] : ordering;
                  }),
                ),
            }),
            1 + below(8),
            `no index serves ORDER BY ${JSON.stringify(keys)}`,
          );
          expect({ keys, ...forms() }).toMatchObject({ keys, branches: 0 });
        }

        // Any order: one to three keys with duplicates, columns and
        // expressions over them, and the unique key that breaks their ties
        // anywhere among them; read as it is, with a row lock, and through a
        // derived table (raw SQL in the projection).
        for (let trial = 0; trial < 24; trial++) {
          const size = 1 + below(8);
          const keys: Key<Column | "filled" | "shifted">[] = shuffled([
            "grade",
            "weight",
            "label",
            "due",
            "active",
            "score",
            "filled",
            "shifted",
          ] as const)
            .slice(0, below(4))
            .map(key);
          keys.splice(
            random() < 0.25 ? below(keys.length + 1) : keys.length,
            0,
            key(random() < 0.25 ? "code" : "id"),
          );
          const mode = pick(["plain", "plain", "plain", "locked", "raw"]);
          const filtered = random() < 0.3;

          pages += await walk(
            db.ranked(
              (row) => ({
                id: row.id,
                label: row.label,
                due: row.due,
                ...(mode === "raw"
                  ? { twice: sql<number>`${row.grade} * 2` }
                  : {}),
              }),
              {
                ...(filtered ? { where: (row) => row.grade.above(1) } : {}),
                ...(mode === "locked" ? { forUpdate: true } : {}),
                orderBy: (row, { coalesce }) =>
                  listed(
                    keys.map(({ name, direction, nulls }) => {
                      const ordering = (
                        name === "filled"
                          ? coalesce(row.weight, 0)
                          : name === "shifted"
                            ? row.weight.plus(row.grade)
                            : row[name]
                      )[direction];

                      return nulls ? ordering[nulls] : ordering;
                    }),
                  ),
              },
            ),
            size,
            `${mode}${filtered ? ", filtered" : ""}, ORDER BY ${JSON.stringify(keys)}`,
          );

          // A row lock and a derived table are never read as branches.
          const { branches } = forms();

          if (mode !== "plain") {
            expect({ mode, keys, branches }).toEqual({
              mode,
              keys,
              branches: 0,
            });
          }
        }

        // A composite primary key, its columns in any order and direction.
        for (let trial = 0; trial < 8; trial++) {
          const keys = shuffled([
            ...(random() < 0.6 ? (["rank"] as const) : []),
            "left",
            "right",
          ] as const).map(key);

          pages += await walk(
            db.pairs(
              (pair) => ({
                left: pair.left,
                right: pair.right,
                rank: pair.rank,
              }),
              {
                orderBy: (pair) =>
                  listed(
                    keys.map(({ name, direction, nulls }) => {
                      const ordering = pair[name][direction];

                      return nulls ? ordering[nulls] : ordering;
                    }),
                  ),
              },
            ),
            1 + below(6),
            `ORDER BY ${JSON.stringify(keys)}`,
          );
        }

        expect(pages).toBeGreaterThan(300);
      } finally {
        await fixture.close();
      }
    }, 120_000);

    test("a cursor that 4.2.2 issued continues its query", async () => {
      // An index for each order, so the pages after a cursor are read as
      // branches: 4.2.2 sent one SELECT for them.
      const tickets = table({
        id: int.auto,
        priority: int,
        dueOn: date.nullable,
        title: text,
      }).indexes(({ id, priority, dueOn }) => ({
        queue: index(priority.descending, id),
        due: index(dueOn.descending.nullsLast, id.descending),
      }));
      const model = schema({ tickets });
      const fixture = await testDatabase({ url: databaseUrl!, schema: model });
      const sent: string[] = [];
      const db = createDatabase({
        schema: model,
        driver: {
          ...fixture.driver,
          execute: (query) => {
            sent.push(query.sql);

            return fixture.driver.execute(query);
          },
        },
      });

      try {
        await fixture.driver.execute({
          sql: `INSERT INTO tickets (priority, due_on, title) VALUES
            (2, '2026-03-01', 'a'), (1, NULL, 'b'), (2, '2026-01-15', 'c'), (3, NULL, 'd'), (1, '2026-03-01', 'e'),
            (2, NULL, 'f'), (3, '2026-02-10', 'g'), (1, '2026-01-15', 'h'), (2, NULL, 'i'), (3, '2026-03-01', 'j')`,
          parameters: [],
        });
        // The ids 4.2.2 read in the query's order and the cursors it issued
        // on these rows: of the third and the seventh row as `nextCursor`, of
        // the fourth and the eighth as `previousCursor`. Their values are the
        // row's ordering keys, a NULL among them where the row has none.
        const check = async <Row extends { id: number }>(
          query: {
            execute: () => Promise<Row[]>;
            page: (options: PageOptions<Row>) => Promise<Page<Row>>;
          },
          issued: {
            ids: number[];
            third: string;
            fourth: string;
            seventh: string;
            eighth: string;
            /** Whether some page after a cursor has more than one way to follow it. */
            branches: boolean;
          },
        ) => {
          const cursor = (text: string) => text as PageCursor<Row>;
          const ids = (rows: Row[]) => rows.map((row) => row.id);

          sent.length = 0;

          expect(ids(await query.execute())).toEqual(issued.ids);

          const next = await query.page({
            size: 3,
            after: cursor(issued.third),
          });
          expect(ids(next.items)).toEqual(issued.ids.slice(3, 6));
          expect(String(next.previousCursor)).toBe(issued.fourth);

          const previous = await query.page({
            size: 3,
            before: cursor(issued.fourth),
          });
          expect(ids(previous.items)).toEqual(issued.ids.slice(0, 3));
          expect(String(previous.nextCursor)).toBe(issued.third);
          expect(previous.previousCursor).toBeNull();

          const last = await query.page({
            size: 7,
            after: cursor(issued.seventh),
          });
          expect(ids(last.items)).toEqual(issued.ids.slice(7));
          expect(String(last.previousCursor)).toBe(issued.eighth);
          expect(last.nextCursor).toBeNull();

          const first = await query.page({
            size: 7,
            before: cursor(issued.eighth),
          });
          expect(ids(first.items)).toEqual(issued.ids.slice(0, 7));
          expect(String(first.nextCursor)).toBe(issued.seventh);

          // The cursors issued now are the same text.
          expect(String((await query.page({ size: 3 })).nextCursor)).toBe(
            issued.third,
          );
          expect(sent.some((text) => text.includes("UNION ALL"))).toBe(
            issued.branches,
          );
          expect(sent.some((text) => text.includes(" OR "))).toBe(false);
        };

        // Mixed directions, with a filter: read as branches now.
        await check(
          db.tickets((ticket) => ({ id: ticket.id, title: ticket.title }), {
            where: (ticket) => ticket.id.above(0),
            orderBy: (ticket) => [
              ticket.priority.descending,
              ticket.id.ascending,
            ],
          }),
          {
            ids: [4, 7, 10, 1, 3, 6, 9, 2, 5, 8],
            third:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjczMzY3MDBjZjM4NmYyYjI2ODVhNjY4OTA0NmEyZjU0MjVjNGEyYjZkMzZmMGIwNTlhODg2MTY3NjdjYmY0NDEiLCJ2YWx1ZXMiOlsiMyIsIjEwIl19",
            fourth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjczMzY3MDBjZjM4NmYyYjI2ODVhNjY4OTA0NmEyZjU0MjVjNGEyYjZkMzZmMGIwNTlhODg2MTY3NjdjYmY0NDEiLCJ2YWx1ZXMiOlsiMiIsIjEiXX0",
            seventh:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjczMzY3MDBjZjM4NmYyYjI2ODVhNjY4OTA0NmEyZjU0MjVjNGEyYjZkMzZmMGIwNTlhODg2MTY3NjdjYmY0NDEiLCJ2YWx1ZXMiOlsiMiIsIjkiXX0",
            eighth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjczMzY3MDBjZjM4NmYyYjI2ODVhNjY4OTA0NmEyZjU0MjVjNGEyYjZkMzZmMGIwNTlhODg2MTY3NjdjYmY0NDEiLCJ2YWx1ZXMiOlsiMSIsIjIiXX0",
            branches: true,
          },
        );
        // A key with NULLs last: the seventh and eighth rows have no date.
        await check(
          db.tickets((ticket) => ({ id: ticket.id }), {
            orderBy: (ticket) => [
              ticket.dueOn.descending.nullsLast,
              ticket.id.descending,
            ],
          }),
          {
            ids: [10, 5, 1, 7, 8, 3, 9, 6, 4, 2],
            third:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjA0ZGM1ZTQyN2JmMGYzZDA4NDBjMDY4NzA0OTc0N2EyYWU1MmU3ODRiYTUzYjhlMjNkNTM1OTc3MGIyNzJjYzQiLCJ2YWx1ZXMiOlsiMjAyNi0wMy0wMSIsIjEiXX0",
            fourth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjA0ZGM1ZTQyN2JmMGYzZDA4NDBjMDY4NzA0OTc0N2EyYWU1MmU3ODRiYTUzYjhlMjNkNTM1OTc3MGIyNzJjYzQiLCJ2YWx1ZXMiOlsiMjAyNi0wMi0xMCIsIjciXX0",
            seventh:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjA0ZGM1ZTQyN2JmMGYzZDA4NDBjMDY4NzA0OTc0N2EyYWU1MmU3ODRiYTUzYjhlMjNkNTM1OTc3MGIyNzJjYzQiLCJ2YWx1ZXMiOltudWxsLCI5Il19",
            eighth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjA0ZGM1ZTQyN2JmMGYzZDA4NDBjMDY4NzA0OTc0N2EyYWU1MmU3ODRiYTUzYjhlMjNkNTM1OTc3MGIyNzJjYzQiLCJ2YWx1ZXMiOltudWxsLCI2Il19",
            branches: true,
          },
        );
        // NULLs first: the third and fourth rows have no date.
        await check(
          db.tickets((ticket) => ({ id: ticket.id }), {
            orderBy: (ticket) => [
              ticket.dueOn.ascending.nullsFirst,
              ticket.id.ascending,
            ],
          }),
          {
            ids: [2, 4, 6, 9, 3, 8, 7, 1, 5, 10],
            third:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6ImJlOWJlYzZkNzkxYWMxOGJjZWM5Y2I3YjdmY2FlNDc0NzIzMjFjYTZiZDQ4OWM5YmZjNmVjOTI4MDU5MGZmOTMiLCJ2YWx1ZXMiOltudWxsLCI2Il19",
            fourth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6ImJlOWJlYzZkNzkxYWMxOGJjZWM5Y2I3YjdmY2FlNDc0NzIzMjFjYTZiZDQ4OWM5YmZjNmVjOTI4MDU5MGZmOTMiLCJ2YWx1ZXMiOltudWxsLCI5Il19",
            seventh:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6ImJlOWJlYzZkNzkxYWMxOGJjZWM5Y2I3YjdmY2FlNDc0NzIzMjFjYTZiZDQ4OWM5YmZjNmVjOTI4MDU5MGZmOTMiLCJ2YWx1ZXMiOlsiMjAyNi0wMi0xMCIsIjciXX0",
            eighth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6ImJlOWJlYzZkNzkxYWMxOGJjZWM5Y2I3YjdmY2FlNDc0NzIzMjFjYTZiZDQ4OWM5YmZjNmVjOTI4MDU5MGZmOTMiLCJ2YWx1ZXMiOlsiMjAyNi0wMy0wMSIsIjEiXX0",
            branches: true,
          },
        );
        // One direction, NOT NULL keys: one row comparison, as before.
        await check(
          db.tickets((ticket) => ({ id: ticket.id }), {
            orderBy: (ticket) => [
              ticket.priority.descending,
              ticket.id.descending,
            ],
          }),
          {
            ids: [10, 7, 4, 9, 6, 3, 1, 8, 5, 2],
            third:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjhhNTRmZTMwNzNmMTVlZjIxYjViYzM3MWNiYzUxZTExZjY4MDFlMGU1YzQ4Y2RhZDhiOGIwZWEwZGM1OGRmZmMiLCJ2YWx1ZXMiOlsiMyIsIjQiXX0",
            fourth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjhhNTRmZTMwNzNmMTVlZjIxYjViYzM3MWNiYzUxZTExZjY4MDFlMGU1YzQ4Y2RhZDhiOGIwZWEwZGM1OGRmZmMiLCJ2YWx1ZXMiOlsiMiIsIjkiXX0",
            seventh:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjhhNTRmZTMwNzNmMTVlZjIxYjViYzM3MWNiYzUxZTExZjY4MDFlMGU1YzQ4Y2RhZDhiOGIwZWEwZGM1OGRmZmMiLCJ2YWx1ZXMiOlsiMiIsIjEiXX0",
            eighth:
              "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjhhNTRmZTMwNzNmMTVlZjIxYjViYzM3MWNiYzUxZTExZjY4MDFlMGU1YzQ4Y2RhZDhiOGIwZWEwZGM1OGRmZmMiLCJ2YWx1ZXMiOlsiMSIsIjgiXX0",
            branches: false,
          },
        );
      } finally {
        await fixture.close();
      }
    });

    test("a page after a cursor keeps nested rows, $scope() filters, batches and CTE filters", async () => {
      const teams = table({ id: int.auto, name: text });
      const people = table({
        id: int.auto,
        name: text,
        team: teams,
        level: int,
        seenAt: timestamptz.nullable,
      }).indexes(({ id, level, seenAt }) => ({
        ranked: index(level.descending, seenAt, id),
      }));
      const notes = table({ id: int.auto, body: text, person: people });
      const model = schema({ teams, people, notes });
      const fixture = await testDatabase({ url: databaseUrl!, schema: model });
      const sent: string[] = [];
      const db = createDatabase({
        schema: model,
        driver: {
          ...fixture.driver,
          execute: (query) => {
            sent.push(query.sql);

            return fixture.driver.execute(query);
          },
        },
      });
      /** How many of the statements sent since the last call were read as branches. */
      const branched = () =>
        sent.splice(0).filter((text) => text.includes("UNION ALL")).length;

      try {
        await db.teams.insert([{ name: "core" }, { name: "edge" }]);
        await db.people.insert(
          Array.from({ length: 9 }, (_, index) => ({
            name: `person ${index + 1}`,
            teamId: (index % 2) + 1,
            level: index % 3,
            seenAt:
              index % 4 === 0
                ? null
                : new Date(Date.UTC(2026, 0, 1 + (index % 2))),
          })),
        );
        await db.notes.insert(
          Array.from({ length: 12 }, (_, index) => ({
            body: `note ${index + 1}`,
            personId: (index % 5) + 1,
          })),
        );
        // Mixed directions and a key with NULLs last, in the order of the
        // declared index: every page after the first is read as branches,
        // and the projection from their rows.
        const list = (session: Pick<typeof db, "people">) =>
          session.people(
            (person) => ({
              name: person.name,
              level: person.level,
              team: person.team((team) => ({ name: team.name })),
              written: person.notes.count(),
              notes: person.notes(
                (note) => ({ body: note.body, team: note.person.team.name }),
                { orderBy: (note) => note.id.descending, limit: 2 },
              ),
            }),
            {
              orderBy: (person) => [
                person.level.descending,
                person.seenAt.ascending.nullsLast,
                person.id.ascending,
              ],
            },
          );
        const paged = async (session: Pick<typeof db, "people">) => {
          const items = [];

          for await (const page of list(session).pages({ size: 2 })) {
            items.push(...page.items);
          }

          return items;
        };
        const expected = await list(db).execute();

        expect(expected).toHaveLength(9);
        expect(expected.slice(0, 2)).toEqual([
          {
            name: "person 3",
            level: 2,
            team: { name: "core" },
            written: 2,
            notes: [
              { body: "note 8", team: "core" },
              { body: "note 3", team: "core" },
            ],
          },
          {
            name: "person 6",
            level: 2,
            team: { name: "edge" },
            written: 0,
            notes: [],
          },
        ]);
        sent.length = 0;
        expect(await paged(db)).toEqual(expected);
        // Five pages, four of them after a cursor.
        expect(branched()).toBe(4);

        // The filter of a scope applies in every branch, with its current value.
        let level = 0;
        const scoped = db.$scope({
          people: (person) => person.level.above(level),
        });

        expect(await paged(scoped)).toEqual(
          expected.filter((row) => row.level > 0),
        );
        level = 1;
        expect(await paged(scoped)).toEqual(
          expected.filter((row) => row.level > 1),
        );

        // In a batch the page is a subquery of the batch's one statement.
        const first = await list(db).page({ size: 2 });
        const [second, total] = await db.$batch((batch) => [
          list(batch).page({ size: 2, after: first.nextCursor }),
          batch.people.count(),
        ]);

        expect(second.items).toEqual(expected.slice(2, 4));
        expect(total).toBe(9);
        // The first page alone, then the batch, whose page is read as branches.
        expect(
          sent.slice(-2).map((text) => text.includes("UNION ALL")),
        ).toEqual([false, true]);
        expect(
          (await list(db).page({ size: 2, before: second.previousCursor }))
            .items,
        ).toEqual(first.items);

        // A filter that reads a CTE keeps the page one SELECT.
        const senior = db
          .people((person) => ({ id: person.id }), {
            where: (person) => person.level.above(0),
          })
          .cte("senior");
        const seniors = db.people((person) => ({ name: person.name }), {
          where: (person) => person.id.in(senior((row) => ({ id: row.id }))),
          orderBy: (person) => [person.level.descending, person.id.ascending],
        });
        const read = [];

        sent.length = 0;

        for await (const page of seniors.pages({ size: 2 })) {
          read.push(...page.items);
        }

        expect(branched()).toBe(0);
        expect(read).toEqual(await seniors.execute());
        expect(read).toHaveLength(6);
      } finally {
        await fixture.close();
      }
    });

    test("a page read as branches names only the columns the query reads", async () => {
      const documents = table({
        id: int.auto,
        rank: int,
        title: text,
        secret: text,
      }).indexes(({ id, rank }) => ({ ranked: index(rank.descending, id) }));
      const remarks = table({ id: int.auto, body: text, document: documents });
      const tables = { documents, remarks };
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema(tables),
      });
      const role = `symmetria_reader_${crypto.randomUUID().replaceAll("-", "")}`;
      const run = (statement: string) =>
        fixture.driver.execute({ sql: statement, parameters: [] });
      let created = false;

      try {
        try {
          await run(`CREATE ROLE "${role}"`);
          created = true;
        } catch {
          // The test role may not create roles; nothing to check then.
          return;
        }

        await fixture.database.documents.insert(
          Array.from({ length: 9 }, (_, index) => ({
            rank: index % 3,
            title: `document ${index + 1}`,
            secret: "hidden",
          })),
        );
        await fixture.database.remarks.insert([
          { body: "first", documentId: 1 },
          { body: "second", documentId: 5 },
        ]);
        // The reader may read every column of a document but its secret.
        await run(`GRANT USAGE ON SCHEMA "${fixture.namespace}" TO "${role}"`);
        await run(`GRANT SELECT (id, rank, title) ON documents TO "${role}"`);
        await run(`GRANT SELECT ON remarks TO "${role}"`);

        await fixture.driver.transaction(async (transaction) => {
          await transaction.execute({
            sql: `SET LOCAL ROLE "${role}"`,
            parameters: [],
          });
          await expect(
            transaction.transaction((inner) =>
              inner.execute({
                sql: "SELECT secret FROM documents",
                parameters: [],
              }),
            ),
          ).rejects.toThrow(/permission denied/);

          const sent: string[] = [];
          const reader = schema(tables, {
            executor: (query) => {
              sent.push(query.sql);

              return transaction.execute(query);
            },
          });
          // Mixed directions in the order of the declared index: the pages
          // after the first are read as branches, which name the columns
          // the page reads (the id also finds the remarks) and not the secret.
          const list = reader.documents(
            (document) => ({
              title: document.title,
              remarks: document.remarks((remark) => ({ body: remark.body })),
            }),
            {
              orderBy: (document) => [
                document.rank.descending,
                document.id.ascending,
              ],
            },
          );
          const expected = await list.execute();
          const items = [];
          let previous = null;

          sent.length = 0;

          for await (const page of list.pages({ size: 2 })) {
            items.push(...page.items);
            previous = page.previousCursor;
          }

          expect(items).toEqual(expected);
          expect(items).toHaveLength(9);
          expect(items[0]).toEqual({
            title: "document 3",
            remarks: [],
          });
          expect(
            sent.filter((text) => text.includes("UNION ALL")),
          ).toHaveLength(4);
          expect(sent.join("\n")).not.toContain("secret");
          // Backward from the last page as well.
          expect(
            (await list.page({ size: 2, before: previous })).items,
          ).toEqual(expected.slice(6, 8));
        });
      } finally {
        if (created) {
          await run(`DROP OWNED BY "${role}"`);
          await run(`DROP ROLE "${role}"`);
        }

        await fixture.close();
      }
    });

    test("a page cut in a subquery names only the columns the query reads", async () => {
      const members = table({
        id: int.auto,
        name: text,
        passwordHash: text,
      });
      const documents = table({
        id: int.auto,
        title: text,
        notes: text.nullable,
        secret: text,
        owner: members,
        reviewer: members.nullable.inverse("reviewed"),
      });
      const remarks = table({ id: int.auto, body: text, document: documents });
      const tables = { members, documents, remarks };
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema(tables),
      });
      const role = `symmetria_reader_${crypto.randomUUID().replaceAll("-", "")}`;
      const run = (statement: string) =>
        fixture.driver.execute({ sql: statement, parameters: [] });
      let created = false;

      try {
        try {
          await run(`CREATE ROLE "${role}"`);
          created = true;
        } catch {
          // The test role may not create roles; nothing to check then.
          return;
        }

        await fixture.database.members.insert(
          ["Ada", "Lin", "Kay"].map((name) => ({
            name,
            passwordHash: "hidden",
          })),
        );
        await fixture.database.documents.insert(
          Array.from({ length: 9 }, (_, index) => ({
            title: `document ${index + 1}`,
            notes: index % 2 ? `note ${index + 1}` : null,
            secret: "hidden",
            ownerId: 1 + (index % 3),
            reviewerId: index % 4 ? 1 + (index % 2) : null,
          })),
        );
        await fixture.database.remarks.insert(
          Array.from({ length: 12 }, (_, index) => ({
            body: `remark ${index + 1}`,
            documentId: 1 + (index % 5),
          })),
        );
        // The reader may read a document but its secret, and a member but
        // the password hash.
        await run(`GRANT USAGE ON SCHEMA "${fixture.namespace}" TO "${role}"`);
        await run(
          `GRANT SELECT (id, title, notes, owner_id, reviewer_id) ON documents TO "${role}"`,
        );
        await run(`GRANT SELECT (id, name) ON members TO "${role}"`);
        await run(`GRANT SELECT ON remarks TO "${role}"`);

        await fixture.driver.transaction(async (transaction) => {
          await transaction.execute({
            sql: `SET LOCAL ROLE "${role}"`,
            parameters: [],
          });

          for (const column of [
            "secret FROM documents",
            "password_hash FROM members",
          ]) {
            await expect(
              transaction.transaction((inner) =>
                inner.execute({ sql: `SELECT ${column}`, parameters: [] }),
              ),
            ).rejects.toThrow(/permission denied/);
          }

          const sent: string[] = [];
          const options = {
            executor: (query: Parameters<typeof transaction.execute>[0]) => {
              sent.push(query.sql);

              return transaction.execute(query);
            },
          };
          const reader = schema(tables, options);
          const open = schema(tables, { ...options, rowSecurity: false });
          /** How many of the statements sent cut their page in a subquery. */
          const cuts = () =>
            sent.splice(0).filter((text) => text.includes("\nFROM (SELECT "))
              .length;

          // An OFFSET with a field of an optional relation: the page is cut
          // first and hands on the columns the rest of the statement reads.
          expect(
            await reader.documents(
              ({ id, title, reviewer }) => ({
                id,
                title,
                reviewer: reviewer.name,
              }),
              { orderBy: { id: "asc" }, limit: 3, offset: 5 },
            ),
          ).toEqual([
            { id: 6, title: "document 6", reviewer: "Lin" },
            { id: 7, title: "document 7", reviewer: "Ada" },
            { id: 8, title: "document 8", reviewer: "Lin" },
          ]);
          expect(cuts()).toBe(1);
          // A required relation's page is cut first where the schema says
          // no policy hides rows.
          expect(
            await open.documents(
              ({ id, owner }) => ({ id, owner: owner.name }),
              { orderBy: { id: "desc" }, limit: 2, offset: 1 },
            ),
          ).toEqual([
            { id: 8, owner: "Lin" },
            { id: 7, owner: "Ada" },
          ]);
          expect(cuts()).toBe(1);
          // A LIMIT with nested rows, a count and a relation field, and
          // nested rows that are a page of their own.
          expect(
            await reader.documents(
              ({ id, reviewer, remarks }) => ({
                id,
                reviewer: reviewer.name,
                remarks: remarks.count(),
                latest: remarks(({ body }) => ({ body }), {
                  orderBy: { id: "desc" },
                  limit: 1,
                }),
              }),
              { where: { ownerId: 2 }, orderBy: { id: "asc" }, limit: 2 },
            ),
          ).toEqual([
            {
              id: 2,
              reviewer: "Lin",
              remarks: 3,
              latest: [{ body: "remark 12" }],
            },
            {
              id: 5,
              reviewer: null,
              remarks: 2,
              latest: [{ body: "remark 10" }],
            },
          ]);
          expect(cuts()).toBe(1);
          expect(
            await reader.members(
              ({ id, name, documents }) => ({
                id,
                name,
                documents: documents(
                  ({ id, remarks }) => ({ id, remarks: remarks.count() }),
                  { orderBy: { id: "desc" }, limit: 2 },
                ),
              }),
              { orderBy: { id: "asc" }, limit: 2 },
            ),
          ).toEqual([
            {
              id: 1,
              name: "Ada",
              documents: [
                { id: 7, remarks: 0 },
                { id: 4, remarks: 2 },
              ],
            },
            {
              id: 2,
              name: "Lin",
              documents: [
                { id: 8, remarks: 0 },
                { id: 5, remarks: 2 },
              ],
            },
          ]);
          expect(cuts()).toBe(1);
          // Hand-written SQL in a nested query reads a column of the page by
          // its name alone: the page hands that column on as well.
          expect(
            await reader.documents(
              ({ id, remarks }) => ({
                id,
                remarks: remarks(
                  ({ body }) => ({ body, about: sql<string | null>`notes` }),
                  { orderBy: { id: "asc" } },
                ),
              }),
              { orderBy: { id: "asc" }, limit: 1, offset: 1 },
            ),
          ).toEqual([
            {
              id: 2,
              remarks: [
                { body: "remark 2", about: "note 2" },
                { body: "remark 7", about: "note 2" },
                { body: "remark 12", about: "note 2" },
              ],
            },
          ]);
          expect(cuts()).toBe(1);
          // A page of which the rest reads no column is still its rows.
          expect(
            await reader.remarks(
              () => ({
                members: reader.members(({ id }) => ({ id }), {
                  orderBy: { id: "asc" },
                }),
              }),
              { limit: 2 },
            ),
          ).toEqual(
            Array.from({ length: 2 }, () => ({
              members: [{ id: 1 }, { id: 2 }, { id: 3 }],
            })),
          );
          expect(cuts()).toBe(1);
        });
      } finally {
        if (created) {
          await run(`DROP OWNED BY "${role}"`);
          await run(`DROP ROLE "${role}"`);
        }

        await fixture.close();
      }
    });

    test("pages of a list filtered to one value of a key it is ordered by are the sorted read", async () => {
      const items = table({
        id: int.auto,
        team: int,
        kind: text.nullable,
        rank: int.nullable,
        amount: numeric(8, 2),
        ratio: doublePrecision,
      }).indexes(({ id, team, kind, rank }) => ({
        kinds: index(kind, rank, id),
        teams: index(team, rank.descending.nullsLast, id),
      }));
      const sent: string[] = [];
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({ items }),
      });
      const model = schema(
        { items },
        {
          executor: (query) => {
            sent.push(query.sql);

            return fixture.driver.execute(query);
          },
        },
      );
      let team = 2;
      const scoped = model.$scope({ items: (item) => item.team.is(team) });

      try {
        await fixture.driver.execute({
          sql: "INSERT INTO items (team, kind, rank, amount, ratio) SELECT 1 + i % 3, (ARRAY['a', 'b', NULL])[1 + i % 3], NULLIF(i % 4, 0), (ARRAY[1.5, 2, 0.25])[1 + i % 3], (ARRAY[0.5, '-0'::float8, 0.1])[1 + i % 3] FROM generate_series(1, 60) i",
          parameters: [],
        });

        type Row = { id: number };
        type List = PromiseLike<Row[]> & {
          page: (options: PageOptions<Row>) => Promise<Page<Row>>;
        };
        const listed = (
          database: typeof model,
          options: Parameters<typeof model.items>[1],
        ) => database.items(({ id }) => ({ id }), options as never) as List;
        // Each list's filter holds a key of its order to one value: a text,
        // NULL, a number, a numeric written in another scale than the
        // column prints, a float (and -0, which 0 equals), two keys at once
        // and every key.
        const lists: Record<string, List> = {
          text: listed(model, {
            where: { kind: "a" },
            orderBy: ({ kind, id }) => [kind.descending, id.ascending],
          }),
          absent: listed(model, {
            where: ({ kind }) => kind.is(null),
            orderBy: ({ kind, rank, id }) => [
              kind.ascending.nullsFirst,
              rank.descending,
              id.ascending,
            ],
          }),
          branches: listed(model, {
            where: { team: 2 },
            orderBy: ({ team, rank, id }) => [
              team.ascending,
              rank.descending.nullsLast,
              id.ascending,
            ],
          }),
          numeric: listed(model, {
            where: { amount: "1.5" },
            orderBy: ({ amount, id }) => [amount.ascending, id.descending],
          }),
          float: listed(model, {
            where: { ratio: 0.5 },
            orderBy: ({ ratio, id }) => [ratio.descending, id.ascending],
          }),
          zero: listed(model, {
            where: { ratio: 0 },
            orderBy: ({ ratio, id }) => [ratio.ascending, id.descending],
          }),
          two: listed(model, {
            where: { team: 2, kind: "b" },
            orderBy: ({ kind, rank, team, id }) => [
              kind.ascending,
              rank.ascending.nullsFirst,
              team.descending,
              id.descending,
            ],
          }),
          every: listed(model, {
            where: { id: 7 },
            orderBy: { id: "asc" },
          }),
          scoped: listed(scoped, {
            orderBy: ({ team, id }) => [team.ascending, id.descending],
          }),
        };

        for (const [name, list] of Object.entries(lists)) {
          const expected = await list;

          expect([name, expected.length > 0]).toEqual([name, true]);

          for (const size of [1, 3, 20]) {
            const pages: Page<Row>[] = [];
            let cursor: PageCursor<Row> | null = null;

            sent.length = 0;

            do {
              const page: Page<Row> = await list.page({ size, after: cursor });

              // Every page is the slice of the sorted read at its offset.
              expect([name, size, page.items]).toEqual([
                name,
                size,
                expected.slice(pages.length * size, (pages.length + 1) * size),
              ]);
              pages.push(page);
              cursor = page.nextCursor;
            } while (cursor);

            expect([name, size, pages.length]).toEqual([
              name,
              size,
              Math.ceil(expected.length / size),
            ]);

            let end = (pages.length - 1) * size;

            cursor = pages.at(-1)!.previousCursor;

            while (cursor) {
              const page: Page<Row> = await list.page({ size, before: cursor });

              expect([name, size, page.items]).toEqual([
                name,
                size,
                expected.slice(Math.max(0, end - size), end),
              ]);
              end -= size;
              cursor = page.previousCursor;
            }

            expect([name, size, Math.max(0, end)]).toEqual([name, size, 0]);

            // No page asks a held key to be its value and beyond it, which
            // no row is: `"kind" = $1 AND "kind" < $2`.
            if (name !== "every") {
              expect(sent.join("\n")).not.toMatch(
                /"items"\."(kind|team|amount|ratio)" (?:[<>]=?|IS NOT NULL)/,
              );
            }

            // Two lists have more than one key left and a declared index
            // that serves those: their later pages are read as branches.
            expect([
              name,
              sent.some((text) => text.includes("UNION ALL")),
            ]).toEqual([name, ["branches", "two"].includes(name) && size < 20]);
          }
        }

        // A cursor issued under one $scope() value and used under another
        // was issued for another filter value: its page is read with every
        // key, as 4.2.2 read it. After a row of team 2 come all the rows of
        // team 3 and none of team 1; before it, the other way round.
        const list = lists.scoped!;
        const from = (await list.page({ size: 4 })).nextCursor;
        const ofTeam = async (value: number) => {
          team = value;

          return await list;
        };
        const third = await ofTeam(3);

        expect(third).toHaveLength(20);
        expect((await list.page({ size: 4, after: from })).items).toEqual(
          third.slice(0, 4),
        );
        expect((await list.page({ size: 4, before: from })).items).toEqual([]);

        const first = await ofTeam(1);

        expect((await list.page({ size: 4, before: from })).items).toEqual(
          first.slice(-4),
        );
        expect((await list.page({ size: 4, after: from })).items).toEqual([]);
      } finally {
        await fixture.close();
      }
    });

    test("hand-written SQL reads what it names, whichever form a statement without it would take", async () => {
      // Names shared between tables: `rank` is a member's, `row` a task's
      // and a label's, `count` a project's and a grouped total's.
      const members = table({ id: int.auto, name: text, rank: int });
      const projects = table({ id: int.auto, code: text, count: int });
      const labels = table({ id: int.auto, tag: text, row: int });
      const tasks = table({
        id: int.auto,
        title: text,
        row: int,
        project: projects,
        assignee: members.nullable.inverse("tasks"),
        reviewer: members.nullable.inverse("reviews"),
      }).indexes(({ assigneeId, id }) => ({
        byAssignee: index(assigneeId, id),
      }));
      const remarks = table({ id: int.auto, body: text, task: tasks });
      const taskLabels = junction({ task: tasks, label: labels });
      const papers = table({
        id: int.auto,
        title: text,
        body: jsonb({
          "~standard": {
            version: 1,
            vendor: "symmetria-test",
            validate: (value: unknown) => ({ value }),
          },
        } as never).nullable,
      });
      const footnotes = table({ id: int.auto, text: text, paper: papers });
      const tables = {
        members,
        projects,
        labels,
        tasks,
        remarks,
        taskLabels,
        papers,
        footnotes,
      };
      const sent: string[] = [];
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema(tables),
      });
      const reading = (options: { rowSecurity?: boolean } = {}) =>
        schema(tables, {
          ...options,
          executor: (query) => {
            sent.push(query.sql);

            return fixture.driver.execute(query);
          },
        });
      const closed = reading();
      const open = reading({ rowSecurity: false });
      /** The rows of a statement written by hand, to compare with. */
      const rows = async (text: string, parameters: unknown[] = []) => {
        const result = await fixture.driver.execute({ sql: text, parameters });

        return (Array.isArray(result) ? result : result.rows) as Record<
          string,
          unknown
        >[];
      };

      try {
        for (const statement of [
          "INSERT INTO members (name, rank) SELECT 'm' || i, i % 3 FROM generate_series(1, 6) i",
          "INSERT INTO projects (code, count) SELECT (ARRAY['open', 'done', 'x'])[i], i * 10 FROM generate_series(1, 3) i",
          "INSERT INTO labels (tag, row) SELECT 'l' || i, i FROM generate_series(1, 4) i",
          "INSERT INTO tasks (title, row, project_id, assignee_id, reviewer_id) SELECT 't' || i, i % 5, 1 + i % 3, NULLIF(i % 7, 0), NULLIF((i * 5) % 7, 0) FROM generate_series(1, 24) i",
          "INSERT INTO remarks (body, task_id) SELECT 'r' || i, 1 + i % 24 FROM generate_series(1, 40) i",
          "INSERT INTO task_labels (task_id, label_id) SELECT i, 1 + i % 4 FROM generate_series(1, 24) i WHERE i % 3 <> 0",
          "INSERT INTO papers (title, body) SELECT 'p' || i, CASE i % 3 WHEN 0 THEN NULL WHEN 1 THEN 'null'::jsonb ELSE jsonb_build_object('n', i) END FROM generate_series(1, 9) i",
          "INSERT INTO footnotes (text, paper_id) SELECT 'f' || i, 1 + i % 9 FROM generate_series(1, 20) i",
        ]) {
          await rows(statement);
        }

        for (const database of [closed, open]) {
          // A page with a field of an optional relation: a statement
          // without hand-written SQL cuts the page before the JOIN. Here
          // the filter means the member's rank, which only the JOIN brings.
          const ranked = await rows(
            "SELECT t.id, m.name AS who FROM tasks t LEFT JOIN members m ON m.id = t.assignee_id WHERE m.rank > 1 ORDER BY t.id",
          );

          expect(ranked.length).toBeGreaterThan(5);
          expect(
            await database.tasks(
              ({ id, assignee }) => ({ id, who: assignee.name }),
              {
                where: () => sql<boolean>`rank > 1`,
                orderBy: { id: "asc" },
                limit: 3,
                offset: 2,
              },
            ),
          ).toEqual(ranked.slice(2, 5) as never);
          expect(
            (
              await database.tasks(
                ({ id, assignee, remarks }) => ({
                  id,
                  who: assignee.name,
                  remarks: remarks.count(),
                }),
                {
                  where: () => sql<boolean>`rank > 1`,
                  orderBy: { id: "asc" },
                  limit: 3,
                },
              )
            ).map(({ id, who }) => ({ id, who })),
          ).toEqual(ranked.slice(0, 3) as never);

          // The same in a nested list: `rank` is the reviewer's there, not
          // that of the member the list belongs to.
          const reviewed = await rows(
            "SELECT t.id FROM tasks t LEFT JOIN members r ON r.id = t.reviewer_id WHERE t.assignee_id = 3 AND r.rank = 1 ORDER BY t.id LIMIT 2 OFFSET 1",
          );

          expect(reviewed.length).toBeGreaterThan(0);
          expect(
            await database.members(
              ({ id, tasks }) => ({
                id,
                tasks: tasks(
                  ({ id, reviewer }) => ({ id, reviewer: reviewer.name }),
                  {
                    where: () => sql<boolean>`rank = 1`,
                    orderBy: { id: "asc" },
                    limit: 2,
                    offset: 1,
                  },
                ),
              }),
              { where: { id: 3 } },
            ),
          ).toEqual([
            {
              id: 3,
              tasks: reviewed.map(({ id }) => ({ id, reviewer: "m1" })),
            },
          ] as never);

          // A JOIN that only hand-written SQL reads: the project of a
          // counted list, and the labels of a many-to-many filter, whose
          // `row` is not the task's.
          expect(
            await database
              .tasks(({ id, project }) => ({ id, project: project.code }), {
                where: () => sql<boolean>`code <> 'open'`,
              })
              .count(),
          ).toBe(
            Number(
              (
                await rows(
                  "SELECT count(*) AS n FROM tasks t JOIN projects p ON p.id = t.project_id WHERE p.code <> 'open'",
                )
              )[0]!.n,
            ),
          );
          expect(
            await database.tasks(({ id }) => ({ id }), {
              where: ({ labels }) =>
                labels.some(() => sql<boolean>`row % 2 = 0`),
              orderBy: { id: "asc" },
            }),
          ).toEqual(
            (await rows(
              "SELECT t.id FROM tasks t WHERE EXISTS (SELECT 1 FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = t.id AND l.row % 2 = 0) ORDER BY t.id",
            )) as never,
          );

          // Totals grouped for every project would be a source with a
          // column `count` of its own beside the project's.
          expect(
            await database.projects(
              ({ id, tasks }) => ({
                id,
                doubled: sql<number>`count * 2`,
                tasks: tasks.count(),
              }),
              { orderBy: { id: "asc" } },
            ),
          ).toEqual([
            { id: 1, doubled: 20, tasks: 8 },
            { id: 2, doubled: 40, tasks: 8 },
            { id: 3, doubled: 60, tasks: 8 },
          ]);
        }

        // A cursor page of a query with hand-written SQL is one SELECT, as
        // 4.2.2 read it. Read as branches, the tasks would be a derived
        // table with the columns the page's nodes read, and the SQL may
        // name any other: a column in any spelling, the whole row, a column
        // added to the table by hand that the schema does not declare, a
        // system column. The same list without the SQL is read as branches
        // on its second and third page.
        await rows(
          "ALTER TABLE tasks ADD COLUMN legacy text NOT NULL DEFAULT 'old'",
        );

        const versions = new Map(
          (await rows("SELECT id, xmin::text AS version FROM tasks")).map(
            ({ id, version }) => [id, version],
          ),
        );
        // A CTE's rows have no system columns of their own: `xmin` in a
        // list read from one is the task's.
        const listed = closed
          .remarks(({ id, taskId }) => ({ id, taskId }))
          .cte("listed");
        const walked = async <Row>(
          label: string,
          branches: boolean,
          list: PromiseLike<Row[]> & {
            page: (options: PageOptions<Row>) => Promise<Page<Row>>;
          },
        ) => {
          const expected = await list;
          const first = await list.page({ size: 5 });

          sent.length = 0;

          const second = await list.page({ size: 5, after: first.nextCursor });
          const third = await list.page({ size: 5, after: second.nextCursor });

          expect([label, second.items, third.items]).toEqual([
            label,
            expected.slice(5, 10),
            expected.slice(10, 15),
          ]);
          expect([
            label,
            ...sent.map((text) => text.includes("UNION ALL")),
          ]).toEqual([label, branches, branches]);

          return expected;
        };
        const byAssignee = {
          orderBy: ({
            assigneeId,
            id,
          }: {
            assigneeId: { ascending: unknown };
            id: { ascending: unknown };
          }) => [assigneeId.ascending, id.ascending],
        } as never;
        const remarked = (text: string) =>
          closed.tasks(
            ({ id, remarks }) => ({
              id,
              remarks: remarks(
                ({ id }) => ({
                  id,
                  value: sql<string>(
                    Object.assign([text], { raw: [text] }) as never,
                  ),
                }),
                { orderBy: { id: "asc" }, limit: 1 },
              ),
            }),
            byAssignee,
          );

        await walked(
          "no hand-written SQL",
          true,
          closed.tasks(
            ({ id, remarks }) => ({
              id,
              remarks: remarks(({ id }) => ({ id }), {
                orderBy: { id: "asc" },
                limit: 1,
              }),
            }),
            byAssignee,
          ),
        );

        for (const [text, value] of [
          ["TITLE", (id: number) => `t${id}`],
          ['U&"\\0074itle"', (id: number) => `t${id}`],
          ["to_jsonb(TASKS) ->> 'title'", (id: number) => `t${id}`],
          ["legacy", () => "old"],
        ] as const) {
          for (const task of await walked(text, false, remarked(text))) {
            expect([text, task.remarks[0]!.value]).toEqual([
              text,
              value(task.id),
            ]);
          }
        }

        for (const task of await walked(
          "xmin",
          false,
          closed.tasks(
            ({ id }) => ({
              id,
              notes: listed(
                ({ id: note }) => ({
                  id: note,
                  version: sql<string>`xmin::text`,
                }),
                {
                  where: ({ taskId }) => taskId.is(id),
                  orderBy: { id: "asc" },
                  limit: 1,
                },
              ),
            }),
            byAssignee,
          ),
        )) {
          expect(task.notes[0]!.version).toBe(versions.get(task.id) as string);
        }

        // An object with validated JSON read through a CTE: the page hands
        // on the stored value its decoder reads beside the object, which
        // 4.2.2 left out.
        const base = closed
          .papers(({ id, title, body }) => ({ id, info: { title, body } }))
          .cte("base");
        const noted = (options: Record<string, unknown>) =>
          base(
            ({ id, info }) => ({
              id,
              info,
              notes: closed.footnotes(({ id: note }) => ({ id: note }), {
                where: ({ paperId }) => paperId.is(id),
                orderBy: { id: "asc" },
              }),
            }),
            { orderBy: { id: "asc" }, ...options } as never,
          );
        const every = await noted({});

        expect(every).toHaveLength(9);
        expect(every.slice(0, 3).map(({ info }) => info)).toEqual([
          { title: "p1", body: null },
          { title: "p2", body: { n: 2 } },
          { title: "p3", body: null },
        ] as never);
        expect(await noted({ limit: 4, offset: 1 })).toEqual(every.slice(1, 5));
      } finally {
        await fixture.close();
      }
    });

    test.skipIf(transactionPooling)(
      "pages walk both ways over the edge values of every ordering type",
      async () => {
        const edges = table({
          id: int.auto,
          small: smallint,
          whole: int,
          big: bigint,
          exact: numeric,
          single: real,
          double: doublePrecision,
          day: date,
          moment: timestamp,
          instant: timestamptz,
          clock: time,
          zoned: customType<string>("timetz", {
            encode: (value) => value,
            decode: String,
          }),
          span: interval,
          state: oneOf("draft", "published", "archived"),
          label: text,
          flag: bool,
          key: uuid,
        });
        // One connection, so the session settings below hold for every page.
        const fixture = await testDatabase({
          url: databaseUrl!,
          schema: schema({ edges }),
          max: 1,
        });
        const run = (statement: string) =>
          fixture.driver.execute({ sql: statement, parameters: [] });
        try {
          // The widest intervals PostgreSQL 14 still reads: later versions
          // take hours up to 2562047788.
          await run(`INSERT INTO edges
            (small, whole, big, exact, single, double, day, moment, instant, clock, zoned, span, state, label, flag, key)
            VALUES
            (-32768, -2147483648, -9223372036854775808, 'NaN', 'NaN', 'NaN', '-infinity', '-infinity', '-infinity',
              '00:00:00', '00:00:00+15:59:59', '-178956970 years -8 mons -2147483648 days -2147483647:59:59.999999',
              'draft', '', false, '00000000-0000-0000-0000-000000000000'),
            (32767, 2147483647, 9223372036854775807, '1e400', 'Infinity', 'Infinity', 'infinity', 'infinity', 'infinity',
              '24:00:00', '24:00:00-15:59:59', '178956970 years 7 mons 2147483647 days 2147483647:59:59.999999',
              'archived', 'ééé', true, 'ffffffff-ffff-ffff-ffff-ffffffffffff'),
            (0, 0, 0, '-1e400', '-Infinity', '-Infinity', '4714-11-24 BC', '4714-11-24 00:00:00 BC', '4714-11-24 00:00:00+00 BC',
              '23:59:59.999999', '23:59:59.999999+05:30', '00:00:00',
              'published', 'a', true, '00000000-0000-0000-0000-000000000001'),
            (-1, -1, -1, '1e-400', '3.4028235e38', '1.7976931348623157e308', '5874897-12-31', '294276-12-31 23:59:59.999999', '294276-12-31 23:59:59.999999+00',
              '12:34:56.7', '12:34:56.7-04:56:02', '1 year 2 mons -3 days +04:05:06.789',
              'draft', 'b', false, '00000000-0000-0000-0000-000000000002'),
            (1, 1, 1, '-0.50', '1e-45', '4.9e-324', '0001-02-29 BC', '0001-12-31 23:59:59.999999 BC', '0001-01-01 00:00:00+00',
              '00:00:00.000001', '00:00:00.000001+00', '-1 mon +1 day -00:00:00.000001',
              'published', 'c', true, '00000000-0000-0000-0000-000000000003'),
            (2, 2, 2, '123456789012345678901234567890.123456789', '-0', '-0', '10000-01-01', '10000-01-01 00:00:00', '1800-01-01 00:00:00+00',
              '23:59:60', '23:59:60+00', '-00:00:00.5',
              'archived', 'd', false, '00000000-0000-0000-0000-000000000004'),
            (3, 3, 3, '0', '16777216', '1e15', '2024-02-29', '2024-02-29 12:34:56.789', '0044-03-15 12:00:00+00 BC',
              '01:02:03', '01:02:03-12', '11 mons 59 days 59:59:59.999999',
              'draft', 'e', true, '00000000-0000-0000-0000-000000000005')`);
          const keys = [
            "small",
            "whole",
            "big",
            "exact",
            "single",
            "double",
            "day",
            "moment",
            "instant",
            "clock",
            "zoned",
            "span",
            "state",
            "label",
            "flag",
            "key",
          ] as const;

          // Session display settings must not round a cursor or make the
          // database's own timestamp unreadable on the next page.
          await run("SET DateStyle TO 'SQL, DMY'");
          await run("SET extra_float_digits TO -3");
          // Zones on both sides of UTC (one with an offset in seconds for old
          // dates) and each form PostgreSQL prints an interval in.
          for (const [zone, style] of [
            ["America/New_York", "postgres"],
            ["Pacific/Kiritimati", "postgres_verbose"],
            ["Etc/GMT+12", "sql_standard"],
            ["Asia/Manila", "iso_8601"],
          ]) {
            await run(`SET TimeZone TO '${zone}'`);
            await run(`SET IntervalStyle TO ${style}`);

            for (const key of keys) {
              const query = fixture.database.edges((row) => ({ id: row.id }), {
                orderBy: (row) => [row[key].asc, row.id.asc],
              });
              const expected = await query;
              const forward: { id: number }[] = [];
              let page = await query.page({ size: 2 });
              forward.push(...page.items);

              while (page.nextCursor) {
                page = await query.page({ size: 2, after: page.nextCursor });
                forward.push(...page.items);
              }

              expect(forward).toEqual(expected);

              const backward = [...page.items];

              while (page.previousCursor) {
                page = await query.page({
                  size: 2,
                  before: page.previousCursor,
                });
                backward.unshift(...page.items);
              }

              expect(backward).toEqual(expected);
            }

            // The settings were in force up to the last page.
            const session = await run(
              "SELECT current_setting('TimeZone') AS zone, current_setting('IntervalStyle') AS style",
            );
            expect(Array.isArray(session) ? session : session.rows).toEqual([
              { zone, style },
            ]);
          }
        } finally {
          await fixture.close();
        }
      },
    );

    test.skipIf(transactionPooling)(
      "a negative interval keeps the sign of its hours across page connections",
      async () => {
        const fixture = await testDatabase({
          url: databaseUrl!,
          schema: schema({
            events: { id: int, span: interval, spans: interval.array },
          }),
          max: 1,
        });
        const run = (sql: string) =>
          fixture.driver.execute({ sql, parameters: [] });
        try {
          await run(`INSERT INTO events SELECT i, span, ARRAY[span] FROM
            (SELECT i, interval '-3 days -3 hours' + i * interval '1 hour' AS span
             FROM generate_series(1, 4) i) t`);
          for (const key of ["span", "spans"] as const) {
            const query = fixture.database.events((r) => ({ id: r.id }), {
              orderBy: (r) => [r[key].asc, r.id.asc],
            });
            await run("SET IntervalStyle = 'sql_standard'");
            const first = await query.page({ size: 1 });
            await run("SET IntervalStyle = 'postgres'");
            const second = await query.page({
              size: 1,
              after: first.nextCursor,
            });
            expect(second.items).toEqual([{ id: 2 }]);
            await run("SET IntervalStyle = 'sql_standard'");
            expect(
              (await query.page({ size: 1, before: second.previousCursor }))
                .items,
            ).toEqual(first.items);
          }
        } finally {
          await fixture.close();
        }
      },
    );

    test.skipIf(transactionPooling)(
      "an ordering expression cannot impersonate a primary key or shadow it",
      async () => {
        const events = table({
          __symmetria_expression_0: int.primaryKey,
          n: int,
          amount: real,
        });
        const fixture = await testDatabase({
          url: databaseUrl!,
          schema: schema({ events }),
          max: 1,
        });
        try {
          await fixture.driver.execute({
            sql: `INSERT INTO events SELECT i, 1, (i%13+1)::real / 3 FROM generate_series(1,37) i`,
            parameters: [],
          });
          await fixture.driver.execute({
            sql: "SET extra_float_digits TO -3",
            parameters: [],
          });
          const { events } = fixture.database;
          await expect(
            events({ orderBy: (r) => r.n.plus(1).asc }).page({ size: 3 }),
          ).rejects.toThrow("complete primary key");
          const query = events(
            (row) => ({ id: row.__symmetria_expression_0 }),
            {
              orderBy: (r) => [
                r.n.plus(1).asc,
                r.amount.asc,
                r.__symmetria_expression_0.asc,
              ],
            },
          );
          const expected = await query;
          const read: { id: number }[] = [];
          for await (const page of query.pages({ size: 4 })) {
            read.push(...page.items);
            expect(read.length).toBeLessThanOrEqual(expected.length);
          }
          expect(read).toEqual(expected);
        } finally {
          await fixture.close();
        }
      },
    );

    test("a cursor whose values PostgreSQL could not read is an invalid cursor, and a data error stays a database error", async () => {
      const fixture = await testDatabase({
        url: databaseUrl!,
        schema: schema({
          entries: {
            id: int.auto,
            small: smallint.default(1),
            big: bigint.default(1n),
            price: numeric(5, 2).default("1.00"),
            ratio: real.default(1),
            score: doublePrecision.default(1),
            day: date.default("2024-01-01"),
            moment: timestamp.now,
            instant: timestamptz.now,
            clock: time.default("10:00:00"),
            span: interval.default("1 day"),
            state: oneOf("draft", "published").default("draft"),
            label: text.default("x"),
          },
        }),
      });
      try {
        const entries = fixture.database.entries;
        await entries.insert(
          Array.from({ length: 4 }, (_, index) => ({
            label: `entry ${index}`,
          })),
        );
        const forged = [
          ["id", "9999999999999999999"],
          ["small", "9223372036854775808"],
          ["big", "9999999999999999999"],
          ["price", "1e400000"],
          ["ratio", "1e309"],
          ["score", "1e309"],
          ["day", "2024-02-31"],
          ["day", "0000-01-01"],
          ["instant", "2024-01-01 00:00:00+99"],
          ["instant", "2023-02-29 00:00:00+00"],
          ["clock", "25:99"],
          ["span", "garbage"],
          ["span", "2147483648 days"],
          ["label", "a\u0000b"],
        ] as const;

        for (const [key, value] of forged) {
          const query = entries((row) => ({ id: row.id }), {
            orderBy: (row) =>
              key === "id" ? [row.id.asc] : [row[key].asc, row.id.asc],
          });
          const { nextCursor } = await query.page({ size: 2 });
          const issued = JSON.parse(
            Buffer.from(nextCursor!, "base64url").toString(),
          );
          const cursor = Buffer.from(
            JSON.stringify({
              ...issued,
              values: key === "id" ? [value] : [value, "1"],
            }),
          ).toString("base64url") as NonNullable<typeof nextCursor>;

          expect(
            await query.page({ size: 2, after: cursor }).then(
              () => `${key} ${value}: accepted`,
              (error) => `${key}: ${error.message}`,
            ),
          ).toBe(
            `${key}: symmetria: invalid page cursor or cursor from another query`,
          );
          // The cursor the query issued itself still continues it.
          expect(
            (await query.page({ size: 2, after: nextCursor })).items,
          ).toEqual([{ id: 3 }, { id: 4 }]);
        }

        // A value PostgreSQL cannot read in a later row is not the cursor's fault.
        const numbered = entries(
          (row) => ({ id: row.id, number: sql.of(int)`${row.label}::integer` }),
          { orderBy: (row) => row.id.asc },
        );
        await entries.update({ label: "7" }).all();
        const { nextCursor } = await numbered.page({ size: 2 });
        await entries.update(
          { label: "seven" },
          { where: (row) => row.id.is(4) },
        );
        await expect(
          numbered.page({ size: 2, after: nextCursor }),
        ).rejects.toThrow(/invalid input syntax for type integer/);

        // A column the database already holds wider than this schema declares
        // (a migration applied before the new code runs) pages as before.
        await fixture.driver.execute({
          sql: "ALTER TABLE entries ALTER COLUMN small TYPE bigint, ALTER COLUMN ratio TYPE double precision",
          parameters: [],
        });
        await fixture.driver.execute({
          sql: "UPDATE entries SET small = 3000000000 + id, ratio = 1e300 * id",
          parameters: [],
        });

        for (const key of ["small", "ratio"] as const) {
          const widened = entries((row) => ({ id: row.id }), {
            orderBy: (row) => [row[key].asc, row.id.asc],
          });
          const first = await widened.page({ size: 2 });
          const rest = await widened.page({ size: 5, after: first.nextCursor });
          const back = await widened.page({
            size: 5,
            before: rest.nextCursor ?? rest.previousCursor,
          });

          expect([...first.items, ...rest.items]).toEqual([
            { id: 1 },
            { id: 2 },
            { id: 3 },
            { id: 4 },
          ]);
          expect(back.items.length).toBeGreaterThan(0);
        }

        // A label the database got from a newer migration than this schema
        // is a value like any other: the page ordered by it keeps its cursor.
        await fixture.driver.execute({
          sql: "ALTER TYPE entries_state_enum ADD VALUE 'archived'",
          parameters: [],
        });
        await fixture.driver.execute({
          sql: "UPDATE entries SET state = 'archived' WHERE id IN (2, 3)",
          parameters: [],
        });
        const byState = entries((row) => ({ id: row.id }), {
          orderBy: (row) => [row.state.desc, row.id.asc],
        });
        const first = await byState.page({ size: 1 });
        const second = await byState.page({ size: 5, after: first.nextCursor });

        expect([...first.items, ...second.items]).toEqual([
          { id: 2 },
          { id: 3 },
          { id: 1 },
          { id: 4 },
        ]);
      } finally {
        await fixture.close();
      }
    });

    test("short upserts return computed projections, one/maybeOne enforce cardinality, rebinding retains transactions", async () => {
      expect(
        await database.authors
          .insert({ email: "ada", firstName: "Augusta", lastName: "King" })
          .onConflict("email")
          .doUpdate("firstName", "lastName")
          .returning((authors) => ({ name: authors.fullName }))
          .execute(),
      ).toEqual({ name: "Augusta King" });
      const missing = database.posts(
        (posts) => ({
          id: posts.id,
        }),
        { where: (posts) => posts.id.is(100) },
      );
      expect(await missing.maybeOne()).toBeNull();
      await expect(missing.one()).rejects.toThrow(/exactly one/);
      await expect(
        database.posts((posts) => ({ id: posts.id })).maybeOne(),
      ).rejects.toThrow(/at most one/);
      const prepared = await database.$transaction(async (transaction) => {
        await transaction.$transaction(async (nested) => {
          expect(
            await nested
              .posts(
                (posts, { innerJoin }) => {
                  const author = innerJoin(posts.author);

                  return { fullName: author.fullName };
                },
                { where: (posts, { innerJoin }) => posts.id.is(1) },
              )
              .one(),
          ).toEqual({ fullName: "Augusta King" });
        });

        return transaction
          .authors((authors) => ({ fullName: authors.fullName }))
          .prepare();
      });
      await expect(prepared.execute()).rejects.toThrow(/context is closed/);
    });

    test("automatic paths and nested collections execute as one query with per-parent limits", async () => {
      const query = database.authors(
        (authors) => ({
          name: authors.fullName,
          recent: authors.posts(
            (posts) => ({
              title: posts.title,
              visits: posts.author.visits,
              createdAt: posts.createdAt,
              author: posts.author.fullName,
              tags: posts.tags((tags) => ({ label: tags.label })),
            }),
            { orderBy: (posts) => posts.id.descending, limit: 1 },
          ),
          tagged: authors.posts(
            (posts) => ({
              title: posts.title,
            }),
            {
              where: (posts) =>
                posts.tags.some((tags) => tags.label.is("postgres")),
            },
          ),
        }),
        { orderBy: (authors) => authors.id.ascending },
      );
      expect(await query.execute()).toEqual([
        {
          name: "Ada Lovelace",
          recent: [
            {
              title: "Second",
              visits: 9007199254740993n,
              createdAt: new Date("2026-01-01"),
              author: "Ada Lovelace",
              tags: [],
            },
          ],
          tagged: [{ title: "First" }],
        },
        {
          name: "Grace Hopper",
          recent: [
            {
              title: "Third",
              visits: 9007199254740993n,
              createdAt: new Date("2026-02-01"),
              author: "Grace Hopper",
              tags: [],
            },
          ],
          tagged: [],
        },
      ]);
      expect(
        await database
          .posts(
            (posts) => ({
              tags: posts.tags((tags) => ({
                label: tags.label,
                posts: tags.posts((posts) => ({
                  title: posts.title,
                  author: posts.author.firstName,
                })),
              })),
            }),
            { where: (posts) => posts.id.is(1) },
          )
          .one(),
      ).toEqual({
        tags: [
          { label: "postgres", posts: [{ title: "First", author: "Ada" }] },
        ],
      });
      expect(
        await database
          .posts(
            (posts) => ({
              author: posts.author((author) => ({
                firstName: author.firstName,
              })),
              visits: posts.author.visits,
              tags: posts.tags((tags) => ({ label: tags.label })),
            }),
            { where: (posts) => posts.id.is(4) },
          )
          .one(),
      ).toEqual({ author: null, visits: null, tags: [] });
    });

    test("some/none/every implement empty-set and nullable-predicate semantics", async () => {
      await database.authors
        .insert({ email: "nobody", firstName: "Nobody", lastName: "Here" })
        .execute();
      await database.posts.insert({ title: "Undated", authorId: 1 }).execute();
      const projection = database.authors(
        (authors) => ({
          firstName: authors.firstName,
        }),
        { orderBy: (authors) => authors.id.ascending },
      );
      expect(
        await projection({
          where: (authors) =>
            authors.posts.some((posts) => posts.state.is.draft),
        }).execute(),
      ).toEqual([{ firstName: "Ada" }]);
      expect(
        await projection({
          where: (authors) =>
            authors.posts.none((posts) => posts.state.is.published),
        }).execute(),
      ).toEqual([{ firstName: "Nobody" }]);
      expect(
        await projection({
          where: (authors) =>
            authors.posts.every((posts) =>
              posts.createdAt.above(new Date("2025-01-01")),
            ),
        }).execute(),
      ).toEqual([{ firstName: "Grace" }, { firstName: "Nobody" }]);
      expect(
        await projection({
          where: (authors) =>
            authors.posts.some((posts) =>
              posts.tags.some((tags) =>
                tags.posts.every((posts) => posts.state.is.published),
              ),
            ),
        }).execute(),
      ).toEqual([{ firstName: "Ada" }]);
    });

    test("prepared collection limits, offsets, counts and outer correlations retain their meaning", async () => {
      const query = prepare({ size: int }, (parameters) =>
        database.authors(
          (authors) => ({
            name: authors.firstName,
            posts: authors.posts(
              (posts) => ({
                title: posts.title,
                other: posts.author.posts(
                  (other) => ({
                    title: other.title,
                  }),
                  { where: (other) => other.id.isNot(posts.id) },
                ),
              }),
              {
                where: (posts) => posts.authorId.is(authors.id),
                orderBy: (posts) => posts.id.ascending,
                offset: 1,
                limit: parameters.size,
              },
            ),
            count: authors
              .posts({
                orderBy: (posts) => posts.id.ascending,
                offset: 1,
                limit: parameters.size,
              })
              .count(),
            empty: authors.posts({ limit: 0 }).exists(),
          }),
          { orderBy: (authors) => authors.id.ascending },
        ),
      );
      expect(await query.execute({ size: 1 })).toEqual([
        {
          name: "Ada",
          posts: [{ title: "Second", other: [{ title: "First" }] }],
          count: 1,
          empty: false,
        },
        { name: "Grace", posts: [], count: 0, empty: false },
      ]);
      expect(
        await database.posts
          .as("articles")(
            (articles) => ({
              name: articles.author.firstName,
              related: articles.author.posts(
                (posts) => ({
                  title: posts.title,
                }),
                {
                  where: (posts) =>
                    posts.author.firstName.is(articles.author.firstName),
                },
              ),
            }),
            { where: (articles) => articles.id.is(1) },
          )
          .one(),
      ).toEqual({
        name: "Ada",
        related: [{ title: "First" }, { title: "Second" }],
      });
      // The inner path is resolved before the outer path, including across shape calls.
      expect(
        await database
          .posts(
            (posts) => ({
              tags: posts.tags(
                (tags) => ({
                  label: tags.label,
                }),
                {
                  where: (tags) =>
                    tags.posts.some((related) =>
                      related.author.firstName.is(posts.author.firstName),
                    ),
                },
              ),
            }),
            {
              where: (posts) => [
                posts.id.is(1),
                posts.author.lastName.is("Lovelace"),
              ],
            },
          )
          .one(),
      ).toEqual({ tags: [{ label: "postgres" }] });
      expect(
        await database.posts
          .as("__symmetria_junction_0")(
            (__symmetria_junction_0) => ({
              tags: __symmetria_junction_0.tags((tags) => ({
                posts: tags.posts(
                  (posts) => ({
                    title: posts.title,
                  }),
                  { where: (posts) => posts.id.is(__symmetria_junction_0.id) },
                ),
              })),
            }),
            {
              where: (__symmetria_junction_0) =>
                __symmetria_junction_0.id.is(1),
            },
          )
          .one(),
      ).toEqual({ tags: [{ posts: [{ title: "First" }] }] });
    });

    test("custom bigint and numeric codecs stay lossless in nested and derived projections", async () => {
      const storageInteger = customType<string>("bigint", {
        encode: (value) => value.slice(2),
        decode: (value) => `v:${String(value)}`,
      });
      const decimal = customType<string>("numeric(30,10)", {
        encode: (value) => value,
        decode: (value) => String(value),
      });
      const model = schema({
        meters: { id: int },
        readings: ({ meters }) => ({
          id: int,
          meter: meters,
          counter: storageInteger,
          amount: decimal,
        }),
      });

      for (const statement of createSchemaSQL(model.$snapshot())) {
        await driver.execute(statement);
      }

      const connected = createDatabase({ schema: model, driver });
      await connected.meters.insert({ id: 1 }).execute();
      await connected.readings
        .insert({
          id: 1,
          meterId: 1,
          counter: "v:9007199254740993",
          amount: "12345678901234567890.1234567890",
        })
        .execute();
      const expected = {
        counter: "v:9007199254740993",
        amount: "12345678901234567890.1234567890",
      };
      expect(
        await connected
          .meters((meters) => ({
            readings: meters.readings((readings) => ({
              values: { counter: readings.counter, amount: readings.amount },
            })),
          }))
          .one(),
      ).toEqual({ readings: [{ values: expected }] });
      const derived = connected
        .readings((readings) => ({
          counter: readings.counter,
          amount: readings.amount,
        }))
        .as("values");
      expect(
        await derived((values) => ({
          values: { counter: values.counter, amount: values.amount },
        })).one(),
      ).toEqual({ values: expected });
    });

    test("short selections and byId execute with codecs, relation projections and composite keys", async () => {
      expect(
        await database.authors
          .byId(1)((authors) => ({
            fullName: authors.fullName,
            visits: authors.visits,
          }))
          .one(),
      ).toEqual({ fullName: "Ada Lovelace", visits: 9007199254740993n });
      expect(
        await database.posts
          .byId(1)((posts) => ({
            title: posts.title,
            tags: posts.tags((tags) => ({ label: tags.label })),
          }))
          .one(),
      ).toEqual({ title: "First", tags: [{ label: "postgres" }] });
      expect(await database.authors.byId(999).maybeOne()).toBeNull();
      const prepared = prepare({ identifier: int }, (parameters) =>
        database.posts.byId(parameters.identifier)((posts) => ({
          title: posts.title,
        })),
      );
      expect(await prepared.execute({ identifier: 2 })).toEqual([
        { title: "Second" },
      ]);
      expect(
        await database.postTags.byId({ postId: 1, tagId: 1 }).one(),
      ).toEqual({ postId: 1, tagId: 1 });
    });

    test("query inspection uses real PostgreSQL plans and respects transaction lifetime", async () => {
      const query = database.authors.byId(1)((authors) => ({
        name: authors.fullName,
        posts: authors.posts(
          (posts) => ({
            title: posts.title,
            createdAt: posts.createdAt,
          }),
          { orderBy: (posts) => posts.id.ascending, limit: 1 },
        ),
      }));
      const compiled = query.toSQL();
      const report = await query.inspect({
        interactive: false,
        execute: true,
        explain: true,
      });
      expect(report.sql).toBe(compiled.sql);
      expect(report.parameters).toEqual(compiled.parameters);
      expect(report.results?.rows).toEqual([
        {
          name: "Ada Lovelace",
          posts: [{ title: "First", createdAt: new Date("2026-01-01") }],
        },
      ]);
      expect(report.explanation?.plan[0]).toHaveProperty("Plan");
      expect(report.explanation?.analyzed).toBe(false);
      const analyzed = await query.inspect({
        interactive: false,
        explain: "analyze",
      });
      expect(analyzed.explanation?.plan[0]).toHaveProperty("Execution Time");
      expect(analyzed.explanation?.analyzed).toBe(true);
      expect(query.toSQL()).toEqual(compiled);
      let expired!: () => Promise<unknown>;
      await database.$transaction(async (transaction) => {
        const current = transaction.authors.byId(1)((authors) => ({
          firstName: authors.firstName,
        }));
        expect(
          (await current.inspect({ interactive: false, execute: true })).results
            ?.rows,
        ).toEqual([{ firstName: "Ada" }]);
        expired = () => current.inspect({ interactive: false, explain: true });
      });
      await expect(expired()).rejects.toThrow(/context is closed/);
    });

    test("self relations and reverse one-to-one paths preserve absent rows", async () => {
      const model = schema({
        treeNodes: ({ treeNodes }) => ({
          id: int,
          title: text,
          parent: treeNodes.nullable.inverse("children"),
        }),
        nodeDetails: ({ treeNodes }) => ({
          id: int,
          node: treeNodes.unique,
          description: text,
        }),
      });

      for (const statement of createSchemaSQL(model.$snapshot())) {
        await driver.execute(statement);
      }

      const connected = createDatabase({ schema: model, driver });
      await connected.treeNodes
        .insert([
          { id: 1, title: "Root", parentId: null },
          { id: 2, title: "Child", parentId: 1 },
          { id: 3, title: "Leaf", parentId: 2 },
        ])
        .execute();
      await connected.nodeDetails
        .insert({ id: 1, nodeId: 1, description: "Root details" })
        .execute();
      expect(
        await connected
          .treeNodes(
            (treeNodes) => ({
              title: treeNodes.title,
              ancestor: treeNodes.parent.parent.title,
              description: treeNodes.nodeDetails.description,
              children: treeNodes.children((children) => ({
                title: children.title,
                parent: children.parent.title,
              })),
            }),
            { orderBy: (treeNodes) => treeNodes.id.ascending },
          )
          .execute(),
      ).toEqual([
        {
          title: "Root",
          ancestor: null,
          description: "Root details",
          children: [{ title: "Child", parent: "Root" }],
        },
        {
          title: "Child",
          ancestor: null,
          description: null,
          children: [{ title: "Leaf", parent: "Child" }],
        },
        { title: "Leaf", ancestor: "Root", description: null, children: [] },
      ]);
    });
  },
);
