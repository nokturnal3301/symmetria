import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  schema,
  table,
  many,
  maybe,
  int,
  numeric,
  text,
  varchar,
  oneOf,
  interval,
  jsonb,
  date,
  timestamp,
  timestamptz,
  dateTrunc,
  coalesce,
  now,
  today,
  prepare,
  CheckViolation,
} from "../../../packages/runtime/src";
import { testDatabase, transactionPooling } from "../../support/postgres";

type Settings = {
  theme: "dark" | "light";
  notifications: { email: boolean; sms?: boolean };
  tags: string[];
  note: string | null;
};

const model = schema({
  users: {
    id: int.auto,
    name: text,
    settings: jsonb<Settings>(),
    draft: jsonb<{ step: number; label?: string }>().nullable,
    createdAt: timestamptz,
    seenAt: timestamp(3).nullable,
    born: date,
  },
});

const settings: Settings = {
  theme: "light",
  notifications: { email: false },
  tags: ["a", "b"],
  note: null,
};

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("dateTrunc() and set() on PostgreSQL", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
  let database: typeof isolated.database;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: model,
      prefix: "symmetria_helpers",
      max: 1,
    });
    database = isolated.database;
    // Truncation of timestamptz and date follows the session's time zone.
    await isolated.driver.execute({
      sql: "SET TIME ZONE 'America/New_York'",
      parameters: [],
    });
    await database.users.insert([
      {
        name: "Ada",
        settings,
        draft: { step: 1 },
        // 23:30 on January 31st in New York, already February in UTC and Tokyo.
        createdAt: new Date("2024-02-01T04:30:00.000Z"),
        seenAt: new Date("2024-03-15T13:45:10.123Z"),
        born: "1990-06-15",
      },
      {
        name: "Bob",
        settings,
        draft: null,
        createdAt: new Date("2024-02-10T12:00:00.000Z"),
        seenAt: null,
        born: "1985-12-31",
      },
      {
        name: "Cy",
        settings,
        draft: { step: 5 },
        createdAt: new Date("2024-02-20T12:00:00.000Z"),
        seenAt: new Date("2024-03-15T23:59:59.999Z"),
        born: "1990-01-01",
      },
    ]);
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("timestamps keep their type, a date becomes a timestamptz, zones move the boundary", async () => {
    expect(
      await database.users(
        (user) => ({
          name: user.name,
          session: dateTrunc("month", user.createdAt),
          tokyo: dateTrunc("month", user.createdAt, { timeZone: "Asia/Tokyo" }),
          seen: dateTrunc("hour", user.seenAt),
          year: dateTrunc("year", user.born),
        }),
        { orderBy: (user) => user.id.ascending, limit: 2 },
      ),
    ).toEqual([
      {
        name: "Ada",
        // Midnight of January 1st in New York; of February 1st in Tokyo.
        session: new Date("2024-01-01T05:00:00.000Z"),
        tokyo: new Date("2024-01-31T15:00:00.000Z"),
        // A timestamp without time zone is read as UTC, like its column.
        seen: new Date("2024-03-15T13:00:00.000Z"),
        // A date is truncated as the timestamptz of its midnight in the session's zone.
        year: new Date("1990-01-01T05:00:00.000Z"),
      },
      {
        name: "Bob",
        session: new Date("2024-02-01T05:00:00.000Z"),
        tokyo: new Date("2024-01-31T15:00:00.000Z"),
        seen: null,
        year: new Date("1985-01-01T05:00:00.000Z"),
      },
    ]);
  });

  test("the same bucket groups, filters and orders", async () => {
    const zone = { timeZone: "Asia/Tokyo" };
    const perMonth = database.users(
      (user, { dateTrunc, count }) => ({
        month: dateTrunc("month", user.createdAt, zone),
        users: count(),
      }),
      {
        where: (user, { dateTrunc }) =>
          dateTrunc("year", user.born).atLeast(
            new Date("1990-01-01T05:00:00Z"),
          ),
        groupBy: (user, { dateTrunc }) => [
          dateTrunc("month", user.createdAt, zone),
        ],
        orderBy: (user, { dateTrunc }) =>
          dateTrunc("month", user.createdAt, zone).descending,
      },
    );

    expect(await perMonth).toEqual([
      { month: new Date("2024-01-31T15:00:00.000Z"), users: 2 },
    ]);
    expect(
      await database.users(
        (user, { count }) => ({
          month: dateTrunc("month", user.createdAt),
          users: count(),
        }),
        {
          groupBy: (user) => [dateTrunc("month", user.createdAt)],
          orderBy: (user) => dateTrunc("month", user.createdAt).ascending,
        },
      ),
    ).toEqual([
      { month: new Date("2024-01-01T05:00:00.000Z"), users: 1 },
      { month: new Date("2024-02-01T05:00:00.000Z"), users: 2 },
    ]);

    const daily = prepare({ zone: text }, (parameters) =>
      database.users(
        (user) => ({
          day: dateTrunc("day", user.createdAt, { timeZone: parameters.zone }),
        }),
        { where: (user) => user.id.is(1) },
      ),
    );
    expect(await daily.execute({ zone: "UTC" })).toEqual([
      { day: new Date("2024-02-01T00:00:00.000Z") },
    ]);
    expect(await daily.execute({ zone: "America/New_York" })).toEqual([
      { day: new Date("2024-01-31T05:00:00.000Z") },
    ]);
    // An unknown zone is PostgreSQL's error, not a silent UTC.
    await expect(daily.execute({ zone: "Mars/Olympus" })).rejects.toThrow(
      /time zone "Mars\/Olympus" not recognized/,
    );
  });

  test("set() replaces one key and leaves the rest, on both drivers alike", async () => {
    const [ada] = await database.users
      .update(({ settings }) => ({ settings: settings.set("theme", "dark") }))
      .where((user) => user.id.is(1))
      .returning((user) => ({ settings: user.settings }));
    // An object, not a JSON string of the text: the value was bound as JSON.
    expect(ada).toEqual({ settings: { ...settings, theme: "dark" } });

    const [chained] = await database.users
      .update(({ settings, name }) => ({
        settings: settings
          .set(["notifications", "email"], true)
          .set(["notifications", "sms"], false)
          .set(["tags", 0], name)
          .set("note", 'say "hi" \\ {}'),
      }))
      .where((user) => user.id.is(1))
      .returning((user) => ({ settings: user.settings }));
    expect(chained).toEqual({
      settings: {
        theme: "dark",
        notifications: { email: true, sms: false },
        tags: ["Ada", "b"],
        note: 'say "hi" \\ {}',
      },
    });

    // JSON null is a value; the key stays.
    await database.users
      .update(({ settings }) => ({
        settings: settings.set("note", null).set("tags", []),
      }))
      .where((user) => user.id.is(1));
    expect(
      await database.users(
        (user) => ({
          settings: user.settings,
          typeOfNote: user.settings.path("note"),
        }),
        { where: (user) => user.settings.path("theme").is("dark") },
      ),
    ).toEqual([
      {
        settings: {
          theme: "dark",
          notifications: { email: true, sms: false },
          tags: [],
          note: null,
        },
        typeOfNote: null,
      },
    ]);
    // The other rows were not touched.
    expect(
      await database.users((user) => ({ id: user.id }), {
        where: (user) => user.settings.path("theme").is("light"),
        orderBy: (user) => user.id.ascending,
      }),
    ).toEqual([{ id: 2 }, { id: 3 }]);
  });

  test("a NULL column stays NULL, a missing parent leaves the JSON unchanged, expressions compute", async () => {
    const rows = await database.users
      .update(({ draft }) => ({
        draft: draft
          .set("step", coalesce(draft.path("step"), 0).plus(10))
          .set("label", "next"),
      }))
      .all()
      .returning((user) => ({ id: user.id, draft: user.draft }));
    expect(rows.sort((left, right) => left.id - right.id)).toEqual([
      { id: 1, draft: { step: 11, label: "next" } },
      // jsonb_set() of NULL is NULL: there is no JSON to set a key in.
      { id: 2, draft: null },
      { id: 3, draft: { step: 15, label: "next" } },
    ]);

    // coalesce() gives a NULL column a JSON value to set the key in.
    const [bob] = await database.users
      .update(({ draft }) => ({
        draft: coalesce(draft, { step: 0 }).set("step", 1),
      }))
      .where((user) => user.id.is(2))
      .returning((user) => ({ draft: user.draft }));
    expect(bob).toEqual({ draft: { step: 1 } });

    // Only the last key of a path is created.
    await database.users
      .update(({ settings }) => ({ settings: settings.set(["tags", 5], "z") }))
      .where((user) => user.id.is(2));
    const loose = database.users.update(({ settings }) => ({
      settings: (
        settings as unknown as {
          set: (path: string[], value: boolean) => typeof settings;
        }
      ).set(["missing", "deep"], true),
    }));
    await loose.where((user) => user.id.is(2));
    expect(
      await database.users((user) => ({ settings: user.settings }), {
        where: (user) => user.id.is(2),
      }),
    ).toEqual([{ settings: { ...settings, tags: ["a", "b", "z"] } }]);

    const rename = prepare({ id: int, note: text }, (parameters) =>
      database.users
        .update(({ settings }) => ({
          settings: settings.set("note", parameters.note),
        }))
        .where((user) => user.id.is(parameters.id))
        .returning((user) => ({ note: user.settings.path("note") })),
    );
    expect(await rename.execute({ id: 3, note: "prepared" })).toEqual([
      { note: "prepared" },
    ]);
  });

  test("a document that is JSON null stays JSON null, as a NULL column stays NULL; another scalar fails", async () => {
    // JSON null reaches a nullable column from SQL, and is what JS null is
    // stored as in a NOT NULL one.
    await isolated.driver.execute({
      sql: `INSERT INTO users (name, settings, draft, created_at, born) VALUES ('Null', 'null', 'null', now(), '2000-01-01')`,
      parameters: [],
    });
    const kinds = async () => {
      const result = await isolated.driver.execute({
        sql: `SELECT name, jsonb_typeof(settings) AS settings, jsonb_typeof(draft) AS draft FROM users WHERE name IN ('Bob', 'Null') ORDER BY name`,
        parameters: [],
      });

      return Array.isArray(result) ? result : result.rows;
    };
    const before = await kinds();

    expect(before).toEqual([
      { name: "Bob", settings: "object", draft: "object" },
      { name: "Null", settings: "null", draft: "null" },
    ]);

    try {
      // It failed with PostgreSQL's "cannot set path in scalar".
      expect(
        await database.users(
          (user) => ({
            draft: user.draft.set("step", 2),
            chained: user.draft.set("step", 2).set("label", "x"),
            settings: user.settings.set("theme", "dark"),
            step: user.draft.set("step", 2).path("step"),
          }),
          { where: { name: "Null" } },
        ),
        // The NOT NULL column's type has no null: SQL wrote this one.
      ).toEqual([
        { draft: null, chained: null, settings: null as never, step: null },
      ]);
      expect(
        await database.users((user) => ({ name: user.name }), {
          where: (user) => user.draft.set("step", 2).is(null),
        }),
      ).toEqual([{ name: "Null" }]);

      // An UPDATE of every such row changes the objects and keeps the nulls.
      const written = await database.users
        .update(({ draft, settings }) => ({
          draft: draft.set("step", 7).set("label", "seven"),
          settings: settings.set("theme", "dark"),
        }))
        .where((user) => user.name.in(["Bob", "Null"]))
        .returning((user) => ({ name: user.name, draft: user.draft }));

      expect(written.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { name: "Bob", draft: { step: 7, label: "seven" } },
        { name: "Null", draft: null },
      ]);
      expect(await kinds()).toEqual(before);

      const stepped = prepare({ step: int }, (parameters) =>
        database.users
          .update(({ draft }) => ({
            draft: draft.set("step", parameters.step),
          }))
          .where((user) => user.name.is("Null"))
          .returning((user) => ({ draft: user.draft })),
      );

      expect(await stepped.execute({ step: 8 })).toEqual([{ draft: null }]);
      expect(await kinds()).toEqual(before);

      // A JSON string or number is no place for a key, and still says so.
      await isolated.driver.execute({
        sql: `INSERT INTO users (name, settings, draft, created_at, born) VALUES ('Text', '"text"', '5', now(), '2000-01-01')`,
        parameters: [],
      });
      await expect(
        database
          .users((user) => ({ draft: user.draft.set("step", 2) }), {
            where: { name: "Text" },
          })
          .execute(),
      ).rejects.toThrow("cannot set path in scalar");
      await expect(
        database.users
          .update(({ settings }) => ({
            settings: settings.set("theme", "dark"),
          }))
          .where((user) => user.name.is("Text"))
          .execute(),
      ).rejects.toThrow("cannot set path in scalar");
    } finally {
      await isolated.driver.execute({
        sql: `DELETE FROM users WHERE name IN ('Null', 'Text')`,
        parameters: [],
      });
    }
  });
});

const authors = table({
  id: int.auto,
  name: text,
  notes: many,
});
const notesModel = schema({
  authors,
  notes: table({
    id: int.auto,
    title: text,
    body: text.nullable,
    code: varchar(20).nullable,
    kind: oneOf("memo", "todo").default("memo"),
    author: maybe(authors.notes),
    dueOn: date.nullable,
    price: numeric(10, 2).nullable,
    createdAt: timestamptz.now,
    seenAt: timestamp.nullable,
  }),
});

// Text with every character LIKE reads specially, quotes, mixed case, NULL and non-ASCII.
const NOTES = [
  { title: "100% sure", body: "a_b", code: "A-1" },
  { title: "100x sure", body: "axb", code: "a-2" },
  { title: "back\\slash", body: "C:\\temp\\%x_", code: null },
  { title: `it's "quoted"`, body: null, code: null },
  { title: "MiXeD Case", body: "  padded  ", code: null },
  { title: "Ünïcödé Straße", body: "ÉCOLE", code: null },
  { title: "", body: "", code: null },
  { title: "50%_off sale", body: "50%_off", code: null },
  { title: "50xyoff sale", body: "50%_off", code: null },
  { title: "a\\b\\c", body: "a\\b", code: null },
] as const;

/** Rows of a raw statement, from either driver. */
const rawRows = <Row>(result: unknown): Row[] =>
  (Array.isArray(result) ? result : (result as { rows: Row[] }).rows) as Row[];

/**
 * A `date` column is typed as a plain string, so the types offer an interval
 * to `today()` and to timestamps only; the query builder moves the column too.
 */
const dated = (column: unknown) => column as ReturnType<typeof today>;

describe.skipIf(!databaseUrl)(
  "String methods, now() and today() on PostgreSQL",
  () => {
    let isolated: Awaited<ReturnType<typeof testDatabase<typeof notesModel>>>;
    let database: typeof isolated.database;

    beforeAll(async () => {
      isolated = await testDatabase({
        url: databaseUrl!,
        schema: notesModel,
        prefix: "symmetria_text",
        max: 1,
      });
      database = isolated.database;
      const ada = await database.authors
        .insert({ name: "Ada" })
        .returning("id");
      await database.notes.insert(
        NOTES.map((note, position) => ({
          ...note,
          authorId: position < 2 ? ada.id : null,
        })),
      );
    });

    afterAll(async () => {
      await isolated?.close();
    });

    const titles = async (
      where: Parameters<typeof database.notes>[1] & object,
    ): Promise<string[]> =>
      (
        await database.notes(({ title }) => ({ title }), {
          ...where,
          orderBy: ({ id }) => id.asc,
        })
      ).map(({ title }) => title);

    test("startsWith(), endsWith() and includes() match their argument literally", async () => {
      // `%` and `_` are characters, not wildcards.
      expect(
        await titles({ where: ({ title }) => title.startsWith("100%") }),
      ).toEqual(["100% sure"]);
      expect(
        await titles({ where: ({ body }) => body.includes("a_b") }),
      ).toEqual(["100% sure"]);
      expect(await titles({ where: ({ body }) => body.endsWith("_") })).toEqual(
        ["back\\slash"],
      );
      // The backslash is LIKE's escape character and stands for itself.
      expect(
        await titles({ where: ({ title }) => title.includes("\\") }),
      ).toEqual(["back\\slash", "a\\b\\c"]);
      expect(
        await titles({ where: ({ title }) => title.endsWith("k\\slash") }),
      ).toEqual(["back\\slash"]);
      expect(
        await titles({ where: ({ body }) => body.startsWith("C:\\temp\\%") }),
      ).toEqual(["back\\slash"]);
      // Quotes are bound, never written into the SQL.
      expect(
        await titles({ where: ({ title }) => title.includes("'") }),
      ).toEqual([`it's "quoted"`]);
      expect(
        await titles({ where: ({ title }) => title.endsWith(`"quoted"`) }),
      ).toEqual([`it's "quoted"`]);
      // Non-ASCII text matches as written.
      expect(
        await titles({ where: ({ title }) => title.includes("ödé Str") }),
      ).toEqual(["Ünïcödé Straße"]);
      expect(
        await titles({ where: ({ title }) => title.endsWith("ße") }),
      ).toEqual(["Ünïcödé Straße"]);
    });

    test("matching is case-sensitive unless ignoreCase is given", async () => {
      expect(
        await titles({ where: ({ title }) => title.startsWith("mixed") }),
      ).toEqual([]);
      expect(
        await titles({
          where: ({ title }) => title.startsWith("mixed", { ignoreCase: true }),
        }),
      ).toEqual(["MiXeD Case"]);
      expect(
        await titles({
          where: ({ title }) => title.includes("D c", { ignoreCase: true }),
        }),
      ).toEqual(["MiXeD Case"]);
      expect(
        await titles({
          where: ({ title }) => title.endsWith("CASE", { ignoreCase: true }),
        }),
      ).toEqual(["MiXeD Case"]);
      // The escaping holds for ILIKE too.
      expect(
        await titles({
          where: ({ title }) => title.startsWith("100%", { ignoreCase: true }),
        }),
      ).toEqual(["100% sure"]);
      // A varchar column is text as well.
      expect(
        await titles({
          where: ({ code }) => code.startsWith("a-", { ignoreCase: true }),
        }),
      ).toEqual(["100% sure", "100x sure"]);
      expect(
        await titles({ where: ({ code }) => code.startsWith("a-") }),
      ).toEqual(["100x sure"]);
    });

    test("a NULL text matches nothing, also under not(), and an empty text is in every text", async () => {
      // Two bodies hold an x; the row whose body is NULL is in neither answer.
      const withX = await titles({ where: ({ body }) => body.includes("x") });
      const withoutX = await titles({
        where: ({ body }, { not }) => not(body.includes("x")),
      });

      expect(withX).toEqual(["100x sure", "back\\slash"]);
      expect(withoutX).not.toContain(`it's "quoted"`);
      expect(withX.length + withoutX.length).toBe(NOTES.length - 1);
      // As in JavaScript, every string starts with, ends with and includes "".
      expect(
        (await titles({ where: ({ title }) => title.startsWith("") })).length,
      ).toBe(NOTES.length);
      expect(
        (await titles({ where: ({ body }) => body.includes("") })).length,
      ).toBe(NOTES.length - 1);
    });

    test("a column or an expression as the argument is matched literally too", async () => {
      // "50xyoff sale" would match the pattern 50%_off% if the body were a pattern.
      expect(
        await titles({ where: ({ title, body }) => title.startsWith(body) }),
      ).toEqual(["", "50%_off sale", "a\\b\\c"]);
      expect(
        await titles({
          where: ({ title, body }) => title.includes(body.toUpperCase()),
        }),
      ).toEqual([""]);
      expect(
        await titles({
          where: ({ title, body }) =>
            title.toUpperCase().includes(body.toUpperCase()),
        }),
      ).toEqual(["", "50%_off sale", "a\\b\\c"]);
      expect(
        await titles({ where: ({ title, body }) => body.endsWith(title) }),
      ).toEqual([""]);
      // An enum reads as its text when it is the argument.
      expect(
        await titles({
          where: ({ title, kind }, { sql }) =>
            sql.of(text)`${title} || 'memo'`.endsWith(kind),
        }),
      ).toHaveLength(NOTES.length);
      // Through a relation, in the filter of a relation, and from the other side.
      expect(
        await titles({
          where: ({ title, author }) => title.startsWith(author.name),
        }),
      ).toEqual([]);
      expect(
        await database.authors(({ name, notes }) => ({
          name,
          sure: notes(({ title }) => ({ title }), {
            where: ({ title }) => title.endsWith(" sure"),
            orderBy: ({ id }) => id.asc,
          }),
          percent: notes.count(),
          any: notes({ where: ({ title }) => title.includes("%") }).count(),
        })),
      ).toEqual([
        {
          name: "Ada",
          sure: [{ title: "100% sure" }, { title: "100x sure" }],
          percent: 2,
          any: 1,
        },
      ]);
      expect(
        await database.authors(({ name }) => ({ name }), {
          where: ({ notes }) =>
            notes.some(({ title }) => title.startsWith("100%")),
        }),
      ).toEqual([{ name: "Ada" }]);
    });

    test("a prepared parameter is escaped when it is bound", async () => {
      const starting = prepare({ prefix: text }, ({ prefix }) =>
        database.notes(({ title }) => ({ title }), {
          where: ({ title }) => title.startsWith(prefix),
          orderBy: ({ id }) => id.asc,
        }),
      );
      const holding = prepare({ part: text.nullable }, ({ part }) =>
        database.notes(({ title }) => ({ title }), {
          where: ({ title, body }) => [
            title.includes(part, { ignoreCase: true }),
            body.isNot(part),
          ],
          orderBy: ({ id }) => id.asc,
        }),
      );

      expect(await starting({ prefix: "100%" })).toEqual([
        { title: "100% sure" },
      ]);
      expect(await starting({ prefix: "50%_" })).toEqual([
        { title: "50%_off sale" },
      ]);
      expect(await starting({ prefix: "a\\b" })).toEqual([
        { title: "a\\b\\c" },
      ]);
      expect(await starting({ prefix: "" })).toHaveLength(NOTES.length);
      // One parameter used as a pattern and as a value binds both forms.
      expect(await holding({ part: "MIXED" })).toEqual([
        { title: "MiXeD Case" },
      ]);
      expect(holding.toSQL({ part: "50%" }).parameters).toContain("%50\\%%");
      expect(holding.toSQL({ part: "50%" }).parameters).toContain("50%");
      // A NULL pattern matches nothing.
      expect(await holding({ part: null })).toEqual([]);
      await expect(starting({ prefix: 5 as never })).rejects.toThrow(
        "startsWith() takes a string, received number",
      );
    });

    test("toLowerCase(), toUpperCase(), the trims, concat() and replaceAll() return text", async () => {
      const [mixed] = await database.notes(
        ({ title, body, code }) => ({
          lower: title.toLowerCase(),
          upper: title.toUpperCase(),
          trimmed: body.trim(),
          start: body.trimStart(),
          end: body.trimEnd(),
          joined: title.concat(" [", body.trim(), "]"),
          // A NULL part makes the whole NULL, as SQL concatenates.
          nulled: title.concat("-", code),
          kept: title.concat("-", coalesce(code, "none")),
          replaced: title.replaceAll("e", "3").replaceAll("MiX", "m%x_"),
          chained: body.trim().toUpperCase().concat("!").replaceAll("D!", "d?"),
        }),
        { where: ({ title }) => title.is("MiXeD Case") },
      );

      expect(mixed).toEqual({
        lower: "mixed case",
        upper: "MIXED CASE",
        trimmed: "padded",
        start: "padded  ",
        end: "  padded",
        joined: "MiXeD Case [padded]",
        nulled: null,
        kept: "MiXeD Case-none",
        replaced: "m%x_3D Cas3",
        chained: "PADDEd?",
      });

      // PostgreSQL's case mapping depends on the locale: C folds only
      // ASCII, and ICU can expand ß to SS.
      const expected = rawRows<{ lower: string; upper: string }>(
        await isolated.driver.execute({
          sql: "SELECT lower($1::text) AS lower, upper($1::text) AS upper",
          parameters: ["Ünïcödé Straße"],
        }),
      );
      expect(
        await database.notes(
          ({ title }) => ({
            lower: title.toLowerCase(),
            upper: title.toUpperCase(),
          }),
          { where: ({ title }) => title.startsWith("Ü") },
        ),
      ).toEqual(expected);

      // NULL text stays NULL through every method.
      expect(
        await database.notes(
          ({ body }) => ({
            lower: body.toLowerCase(),
            trimmed: body.trim(),
            replaced: body.replaceAll("a", "b"),
            joined: body.concat("x"),
          }),
          { where: ({ body }) => body.is(null) },
        ),
      ).toEqual([{ lower: null, trimmed: null, replaced: null, joined: null }]);

      // replaceAll() reads both arguments literally, and takes expressions.
      expect(
        await database.notes(
          ({ title, body }) => ({
            swapped: title.replaceAll(body, "<body>"),
            dollar: body.replaceAll("_", "$&$1"),
          }),
          { where: ({ title }) => title.is("50%_off sale") },
        ),
      ).toEqual([{ swapped: "<body> sale", dollar: "50%$&$1off" }]);
    });

    test("text expressions filter, order, group and write", async () => {
      // A comparison and an ordering of the changed text.
      expect(
        await titles({
          where: ({ title }) =>
            title.toLowerCase().is("MIXED CASE".toLowerCase()),
        }),
      ).toEqual(["MiXeD Case"]);
      expect(
        (
          await database.notes(({ code }) => ({ code }), {
            where: ({ code }) => code.isNot(null),
            orderBy: ({ code }) => [code.toLowerCase().desc],
          })
        ).map(({ code }) => code),
      ).toEqual(["a-2", "A-1"]);
      // Grouped by an expression and filtered by its aggregate.
      expect(
        await database.notes(
          ({ body }, { count }) => ({
            body: body.trim().toLowerCase(),
            notes: count(),
          }),
          {
            groupBy: (_, { selected }) => [selected.body],
            having: (_, { count }) => count().above(1),
          },
        ),
      ).toEqual([{ body: "50%_off", notes: 2 }]);

      // An update assignment and its RETURNING, then back.
      expect(
        await database.notes
          .update(({ title, body }) => ({
            title: title.toUpperCase().concat("!"),
            body: body.replaceAll("x", "%"),
          }))
          .where(({ title }) => title.startsWith("100x"))
          .returning(({ title, body }) => ({
            title,
            body,
            shout: body.concat("?").toUpperCase(),
          })),
      ).toEqual([{ title: "100X SURE!", body: "a%b", shout: "A%B?" }]);
      await database.notes
        .update({ title: "100x sure", body: "axb" })
        .where(({ title }) => title.is("100X SURE!"));

      // Inside a sql`` template a text expression and a String condition are SQL.
      expect(
        await database.notes(
          ({ title }, { sql }) => ({
            length: sql.of(int)`char_length(${title.trim().concat("..")})`,
            percent: sql<boolean>`${title.includes("%")}`,
          }),
          {
            where: ({ title }) => title.startsWith("100"),
            orderBy: ({ id }) => id.asc,
          },
        ),
      ).toEqual([
        { length: 11, percent: true },
        { length: 11, percent: false },
      ]);
    });

    test("an empty text in a write's filter is refused like like('%')", async () => {
      const refusal =
        /delete\(\) where\(\) leaves no condition: like\(\) or ilike\(\) of a pattern of only %/;

      // On a NOT NULL column and on a nullable one, for each of the three.
      await expect(
        database.notes
          .delete({ where: ({ title }) => title.startsWith("") })
          .execute(),
      ).rejects.toThrow(refusal);
      await expect(
        database.notes
          .delete({ where: ({ title }) => title.includes("") })
          .execute(),
      ).rejects.toThrow(refusal);
      await expect(
        database.notes
          .delete({
            where: ({ body }) => body.endsWith("", { ignoreCase: true }),
          })
          .execute(),
      ).rejects.toThrow(refusal);
      expect(() =>
        database.notes
          .update({ code: "x" })
          .where(({ body }) => body.includes(""))
          .toSQL(),
      ).toThrow(/update\(\) where\(\) leaves no condition/);

      // A prepared parameter bound to "" is refused when it runs.
      const remove = prepare({ prefix: text }, ({ prefix }) =>
        database.notes.delete({
          where: ({ title }) => title.startsWith(prefix),
        }),
      );
      const removeHolding = prepare({ part: text }, ({ part }) =>
        database.notes.delete({ where: ({ body }) => body.includes(part) }),
      );

      await expect(remove({ prefix: "" })).rejects.toThrow(refusal);
      await expect(removeHolding({ part: "" })).rejects.toThrow(refusal);
      expect(await database.notes.count()).toBe(NOTES.length);
      // A text that is not empty is a condition: nothing starts with this one.
      expect(await remove({ prefix: "%" })).toEqual({ affectedRows: 0 });
      expect(await removeHolding({ part: "no such text" })).toEqual({
        affectedRows: 0,
      });
      // A column as the argument depends on the data, so it is a condition:
      // three titles start with their own body, and their code is NULL already.
      expect(
        await database.notes
          .update({ code: null })
          .where(({ title, body }) => title.startsWith(body)),
      ).toEqual({ affectedRows: 3 });
    });

    test("a numeric, a date and an enum column as the argument are read as their text", async () => {
      const { id } = await database.notes
        .insert({
          title: "costs 12.50 on 2026-01-12 (todo)",
          price: "12.50",
          dueOn: "2026-01-12",
          kind: "todo",
        })
        .returning("id");

      try {
        const found = ["costs 12.50 on 2026-01-12 (todo)"];

        expect(
          await titles({ where: ({ title, price }) => title.includes(price) }),
        ).toEqual(found);
        expect(
          await titles({
            where: ({ title, price }) => title.startsWith(price),
          }),
        ).toEqual([]);
        expect(
          await titles({ where: ({ title, dueOn }) => title.includes(dueOn) }),
        ).toEqual(found);
        expect(
          await titles({ where: ({ title, kind }) => title.includes(kind) }),
        ).toEqual(found);

        expect(
          await database.notes(
            ({ title, price, dueOn }) => ({
              masked: title.replaceAll(price, "#").replaceAll(dueOn, "a day"),
              joined: title.concat(" = ", price),
            }),
            { where: { id } },
          ),
        ).toEqual([
          {
            masked: "costs # on a day (todo)",
            joined: "costs 12.50 on 2026-01-12 (todo) = 12.50",
          },
        ]);
      } finally {
        await database.notes.delete({ where: { id } });
      }
    });

    test("now() and today() compare, select and write, and an interval moves them", async () => {
      await isolated.driver.execute({
        sql: `UPDATE notes SET due_on = CURRENT_DATE - 1, created_at = now() - interval '10 days' WHERE title = '100% sure'`,
        parameters: [],
      });
      await isolated.driver.execute({
        sql: `UPDATE notes SET due_on = CURRENT_DATE + 3 WHERE title = '100x sure'`,
        parameters: [],
      });
      await isolated.driver.execute({
        sql: `UPDATE notes SET due_on = CURRENT_DATE WHERE title = 'MiXeD Case'`,
        parameters: [],
      });

      // Due before today; due today or within a week; created in the last 7 days.
      expect(
        await titles({ where: ({ dueOn }, { today }) => dueOn.below(today()) }),
      ).toEqual(["100% sure"]);
      expect(
        await titles({
          where: ({ dueOn }) => dueOn.between(today(), today().plus("7 days")),
        }),
      ).toEqual(["100x sure", "MiXeD Case"]);
      expect(
        await titles({
          where: ({ dueOn }) => dueOn.above(today().plus("1 week")),
        }),
      ).toEqual([]);
      expect(
        (
          await titles({
            where: ({ createdAt }) => createdAt.above(now().minus("7 days")),
          })
        ).length,
      ).toBe(NOTES.length - 1);
      expect(
        await titles({
          where: ({ createdAt }) => createdAt.plus("8 days").below(now()),
        }),
      ).toEqual(["100% sure"]);
      expect(
        await titles({
          where: ({ dueOn }) => dated(dueOn).minus("3 days").is(today()),
        }),
      ).toEqual(["100x sure"]);

      // Selected: a Date and a date text; a date plus an interval stays a date.
      const [server] = rawRows<{
        at: Date;
        on: string;
        next: string;
        later: string;
      }>(
        await isolated.driver.execute({
          sql: `SELECT now() AS at, CURRENT_DATE::text AS "on", (CURRENT_DATE + interval '1 month')::date::text AS next, (CURRENT_DATE + interval '36 hours')::date::text AS later`,
          parameters: [],
        }),
      );
      const [selected] = await database.notes(
        (_, { now, today }) => ({
          at: now(),
          on: today(),
          next: today().plus("1 month"),
          later: today().plus("36 hours"),
          earlier: now().minus("1 hour"),
        }),
        { limit: 1 },
      );

      expect(selected!.on).toBe(server!.on);
      expect(selected!.next).toBe(server!.next);
      // The time of day is dropped: 36 hours after a date is the next day.
      expect(selected!.later).toBe(server!.later);
      expect(selected!.at).toBeInstanceOf(Date);
      expect(
        Math.abs(selected!.at.getTime() - new Date(server!.at).getTime()),
      ).toBeLessThan(60_000);
      expect(selected!.at.getTime() - selected!.earlier.getTime()).toBe(
        3_600_000,
      );

      // Written, and moved by a prepared interval.
      const [written] = await database.notes
        .update({ seenAt: now(), dueOn: today().plus("2 days") })
        .where(({ title }) => title.is("MiXeD Case"))
        .returning(({ seenAt, dueOn }) => ({ seenAt, dueOn }));
      const [expected] = rawRows<{ due: string }>(
        await isolated.driver.execute({
          sql: `SELECT (CURRENT_DATE + 2)::text AS due`,
          parameters: [],
        }),
      );

      expect(written!.dueOn).toBe(expected!.due);
      expect(written!.seenAt).toBeInstanceOf(Date);

      const within = prepare({ span: interval }, ({ span }) =>
        database.notes(({ title }) => ({ title }), {
          where: ({ dueOn }) => dueOn.between(today(), today().plus(span)),
          orderBy: ({ id }) => id.asc,
        }),
      );

      expect(await within({ span: "1 day" })).toEqual([]);
      expect(await within({ span: "3 days" })).toEqual([
        { title: "100x sure" },
        { title: "MiXeD Case" },
      ]);
    });
  },
);

const owners = table({ id: int.auto, name: text, events: many });
const zonedModel = schema({
  owners,
  events: table({
    id: int.auto,
    label: text,
    owner: maybe(owners.events),
    at: timestamp.nullable,
    atZ: timestamptz.nullable,
  }),
  marks: table({ code: text.primaryKey, at: timestamp.nullable }),
  stamps: table({ id: int.auto, at: timestamp }).checks(({ at }) => ({
    notAhead: at.atMost(now().plus("1 minute")),
  })),
});

/**
 * A `timestamp` column holds UTC, as a bound `Date` is written. PostgreSQL
 * converts `now()` to a `timestamp` in the session's time zone, so beside
 * such a column the library sends the time in UTC. Each connection of these
 * tests starts in a zone hours away from UTC; the server's own is untouched.
 */
for (const zone of ["America/New_York", "Asia/Tokyo"]) {
  // A start-up option belongs to a session, which transaction pooling has none of.
  describe.skipIf(!databaseUrl || transactionPooling)(
    `now() beside a timestamp column under TimeZone=${zone}`,
    () => {
      let isolated: Awaited<ReturnType<typeof testDatabase<typeof zonedModel>>>;
      let database: typeof isolated.database;
      const HOUR = 3_600_000;
      // The two clocks, the server's and this process's, may differ a little.
      const near = (value: Date | null | undefined, expected = Date.now()) => {
        expect(value).toBeInstanceOf(Date);
        expect(Math.abs(value!.getTime() - expected)).toBeLessThan(300_000);
      };

      beforeAll(async () => {
        const url = new URL(databaseUrl!);
        const given = url.searchParams.get("options");

        url.searchParams.set(
          "options",
          `${given ? `${given} ` : ""}-c TimeZone=${zone}`,
        );
        isolated = await testDatabase({
          url: url.toString(),
          schema: zonedModel,
          prefix: "symmetria_zoned",
          max: 1,
        });
        database = isolated.database;
      });

      afterAll(async () => {
        await isolated?.close();
      });

      const labels = async (
        where: Parameters<typeof database.events>[1] & object,
      ): Promise<string[]> =>
        (
          await database.events(({ label }) => ({ label }), {
            ...where,
            orderBy: ({ id }) => id.asc,
          })
        ).map(({ label }) => label);

      test("the session is in that zone", async () => {
        expect(
          rawRows<{ TimeZone: string }>(
            await isolated.driver.execute({
              sql: "SHOW TimeZone",
              parameters: [],
            }),
          ),
        ).toEqual([{ TimeZone: zone }]);
      });

      test("written by insert, update, upsert, onConflict and a nested insert, now() is the moment a bound Date is", async () => {
        await database.events.insert([
          { label: "date", at: new Date(), atZ: new Date() },
          { label: "now", at: now(), atZ: now() },
          { label: "later", at: now().plus("2 hours") },
          { label: "update" },
          { label: "fallback" },
        ]);
        await database.events.update(
          { at: now(), atZ: now() },
          { where: { label: "update" } },
        );
        await database.events
          .update(({ at }) => ({ at: coalesce(at, now()) }))
          .where(({ label }) => label.is("fallback"));
        // The types give the rows of a nested insert plain values; an
        // expression passed anyway is written as in any insert.
        await database.owners.insert({
          name: "parent",
          events: {
            create: [
              { label: "nested", at: now() as never, atZ: now() as never },
            ],
          },
        });
        await database.events.insert({
          label: "child",
          at: now() as never,
          owner: { create: { name: "created" } },
        });

        const rows = await database.events({ orderBy: { id: "asc" } });

        expect(rows.map(({ label }) => label)).toEqual([
          "date",
          "now",
          "later",
          "update",
          "fallback",
          "nested",
          "child",
        ]);

        for (const { label, at, atZ } of rows) {
          near(at, Date.now() + (label === "later" ? 2 * HOUR : 0));

          if (atZ) {
            near(atZ);
          }
        }

        // What is stored is the UTC time of day, as for the bound Date.
        const stored = rawRows<{ label: string; hour: string }>(
          await isolated.driver.execute({
            sql: `SELECT label, to_char(at, 'YYYY-MM-DD"T"HH24') AS hour FROM events WHERE label IN ('date', 'now') ORDER BY id`,
            parameters: [],
          }),
        );

        expect(stored[1]!.hour).toBe(stored[0]!.hour);

        // An upsert inserts and then updates; so does onConflict().doUpdate().
        for (const _ of [1, 2]) {
          await database.marks.upsert(
            { code: "upsert", at: now() },
            { by: "code" },
          );
          await database.marks
            .insert({ code: "conflict", at: new Date(0) })
            .onConflict("code")
            .doUpdate({ at: now().minus("1 hour") });
        }

        const marks = await database.marks({ orderBy: { code: "asc" } });

        near(marks[0]!.at, Date.now() - HOUR);
        near(marks[1]!.at);
      });

      test("compared with now(), a timestamp column returns the rows a bound Date returns", async () => {
        await database.events.delete().all();
        await database.events.insert([
          { label: "a minute ago", at: new Date(Date.now() - 60_000) },
          { label: "in two hours", at: new Date(Date.now() + 2 * HOUR) },
          { label: "three hours ago", at: new Date(Date.now() - 3 * HOUR) },
          { label: "never" },
        ]);
        await database.events.update({ atZ: now() }).all();

        const past = ["a minute ago", "three hours ago"];

        expect(await labels({ where: ({ at }) => at.below(now()) })).toEqual(
          past,
        );
        expect(
          await labels({ where: ({ at }) => at.below(new Date()) }),
        ).toEqual(past);
        expect(await labels({ where: ({ at }) => now().above(at) })).toEqual(
          past,
        );
        expect(
          await labels({ where: ({ at }) => at.above(now().minus("1 hour")) }),
        ).toEqual(["a minute ago", "in two hours"]);
        expect(
          await labels({
            where: ({ at }) => at.above(new Date(Date.now() - HOUR)),
          }),
        ).toEqual(["a minute ago", "in two hours"]);
        expect(
          await labels({
            where: ({ at }) => at.between(now().minus("2 hours"), now()),
          }),
        ).toEqual(["a minute ago"]);
        expect(
          await labels({
            where: ({ at }) => now().between(at, at.plus("1 day")),
          }),
        ).toEqual(past);
        expect(
          await labels({
            where: ({ at }) =>
              now()
                .minus("2 hours")
                .between(at, new Date(Date.now() + HOUR)),
          }),
        ).toEqual(["three hours ago"]);
        // A timestamp column moved by an interval, on the other side.
        expect(
          await labels({ where: ({ at }) => at.plus("1 hour").below(now()) }),
        ).toEqual(["three hours ago"]);
        expect(
          await labels({
            where: ({ at }) => at.plus("3 hours").in([now(), now().plus("1h")]),
          }),
        ).toEqual([]);
        expect(
          await labels({
            where: ({ at }) => at.notIn([now(), now().plus("1 hour")]),
          }),
        ).toEqual(["a minute ago", "in two hours", "three hours ago"]);
        // As the column's fallback, with now() on the other side as well.
        expect(
          await labels({
            where: ({ at }) =>
              coalesce(at, now()).atMost(now().plus("1 minute")),
          }),
        ).toEqual([...past, "never"]);
        expect(
          await labels({
            where: ({ at }) => at.atLeast(dateTrunc("hour", now()).minus("3h")),
          }),
        ).toContain("a minute ago");
        // A timestamptz column is a moment already.
        expect(
          await labels({ where: ({ atZ }) => atZ.atMost(now()) }),
        ).toHaveLength(4);
        expect(
          await labels({
            where: ({ atZ }) => atZ.below(now().minus("1 hour")),
          }),
        ).toEqual([]);

        const [selected] = await database.events(
          ({ at }) => ({ at: coalesce(at, now()), moment: now() }),
          { where: { label: "never" } },
        );

        near(selected!.at);
        near(selected!.moment);
      });

      test("a timestamp agrees with the transaction clock projected by a subquery or CTE", async () => {
        await database.events.delete().all();
        await database.$transaction(async (tx) => {
          // Insert the server's exact instant, including its microseconds.
          await tx.events.insert({ label: "clock", at: now() });
          const clock = tx.events(() => ({ instant: now() }));
          const shifted = tx.events(() => ({
            instant: now().plus("0 seconds"),
          }));
          expect(
            await tx
              .events({
                where: ({ at }) => [
                  at.in(clock),
                  at.in(shifted),
                  at.is(clock.scalar()),
                ],
              })
              .count(),
          ).toBe(1);
          const projected = tx
            .events(({ at }) => ({ at, instant: now() }))
            .cte("clock");
          expect(
            await projected({
              where: ({ at, instant }) => at.is(instant),
            }).count(),
          ).toBe(1);
          expect(
            await tx.events.delete({ where: ({ at }) => at.notIn(clock) }),
          ).toEqual({ affectedRows: 0 });
        });
      });

      test("a day, a month and an hour cut from now() are cut in UTC, as the column's are", async () => {
        await database.events.delete().all();
        // Inside a transaction now() stands still, so the rows can be told
        // from it exactly: ten of them, a minute apart, the last one now.
        await database.$transaction(async (tx) => {
          const clock = await tx.owners
            .insert({ name: "clock" })
            .returning(() => ({ moment: now() }));
          const moment = clock.moment.getTime();
          const minutes = Array.from(
            { length: 10 },
            (_, index) => moment - index * 60_000,
          );
          const within = (start: (at: Date) => number): number =>
            minutes.filter(
              (at) => start(new Date(at)) === start(new Date(moment)),
            ).length;
          const days = within((at) => Math.floor(at.getTime() / (24 * HOUR)));

          await tx.events.insert(
            minutes.map((at, index) => ({
              label: `n${index}`,
              at: new Date(at),
            })),
          );

          expect(
            await tx
              .events({
                where: ({ at }) =>
                  dateTrunc("day", at).is(dateTrunc("day", now())),
              })
              .count(),
          ).toBe(days);
          expect(
            await tx
              .events({
                where: ({ at }) => at.atLeast(dateTrunc("day", now())),
              })
              .count(),
          ).toBe(days);
          expect(
            await tx
              .events({
                where: ({ at }) =>
                  dateTrunc("month", at).is(dateTrunc("month", now())),
              })
              .count(),
          ).toBe(within((at) => at.getUTCFullYear() * 12 + at.getUTCMonth()));
          expect(
            await tx
              .events({
                where: ({ at }) =>
                  dateTrunc("hour", at).is(dateTrunc("hour", now())),
              })
              .count(),
          ).toBe(within((at) => Math.floor(at.getTime() / HOUR)));
          expect(
            await tx
              .events({
                where: ({ at }) =>
                  dateTrunc("hour", now().minus("5 minutes")).is(
                    dateTrunc("hour", at.minus("5 minutes")),
                  ),
              })
              .count(),
          ).toBe(within((at) => Math.floor((at.getTime() - 300_000) / HOUR)));
        });
      });

      test("coalesce(timestampColumn, now()) is the UTC time beside a timestamp and a moment beside a timestamptz", async () => {
        await database.events.delete().all();
        await database.events.insert([
          // Still running, due in two hours; done three hours ago; done just now.
          { label: "running", atZ: new Date(Date.now() + 2 * HOUR) },
          { label: "done", at: new Date(Date.now() - 3 * HOUR) },
          { label: "fresh", at: new Date(Date.now() - 60_000) },
        ]);

        // Beside the timestamp column and its own now(): done within the
        // last hour, or not done yet.
        expect(
          await labels({
            where: ({ at }) => coalesce(at, now()).above(now().minus("1 hour")),
          }),
        ).toEqual(["running", "fresh"]);
        expect(
          await labels({
            where: ({ at }) => at.plus("2 hours").below(coalesce(at, now())),
          }),
        ).toEqual([]);
        // Beside the timestamptz column the statement is the one it always
        // was: where the timestamp is NULL it is now() itself.
        expect(
          await labels({
            where: ({ at, atZ, label }) => [
              label.is("running"),
              atZ.below(coalesce(at, now())),
            ],
          }),
        ).toEqual([]);

        const [closed] = await database.events
          .update(({ at }) => ({ atZ: coalesce(at, now()) }))
          .where(({ label }) => label.is("running"))
          .returning(({ atZ }) => ({ atZ }));

        near(closed!.atZ);
      });

      test("now() between a timestamp and a timestamptz column compares each as it is", async () => {
        await database.events.delete().all();
        await database.events.insert([
          {
            label: "open",
            at: new Date(Date.now() - HOUR),
            atZ: new Date(Date.now() + HOUR),
          },
          {
            label: "not yet",
            at: new Date(Date.now() + HOUR),
            atZ: new Date(Date.now() + 2 * HOUR),
          },
          {
            label: "closed",
            at: new Date(Date.now() - 2 * HOUR),
            atZ: new Date(Date.now() - HOUR),
          },
        ]);

        expect(
          await labels({ where: ({ at, atZ }) => now().between(at, atZ) }),
        ).toEqual(["open"]);
        expect(
          await labels({
            where: ({ at, atZ }) => now().plus("90 minutes").between(at, atZ),
          }),
        ).toEqual(["not yet"]);
        expect(
          await labels({ where: ({ at, atZ }) => now().in([at, atZ]) }),
        ).toEqual([]);
        expect(
          await labels({ where: ({ at, atZ }) => now().notIn([at, atZ]) }),
        ).toEqual(["open", "not yet", "closed"]);
      });

      test("a timestamptz column beside a timestamp column is the same moment, compared and copied", async () => {
        await database.events.delete().all();
        const moment = new Date("2024-03-10T12:00:00.000Z");

        await database.events.insert([
          { label: "same", at: moment, atZ: moment },
          {
            label: "zoned later",
            at: moment,
            atZ: new Date(moment.getTime() + HOUR / 2),
          },
          {
            label: "zoned earlier",
            at: moment,
            atZ: new Date(moment.getTime() - HOUR / 2),
          },
        ]);

        // PostgreSQL on its own reads the timestamp in the session's zone,
        // hours away: no row would be the same moment, and every or no row
        // would be earlier.
        expect(await labels({ where: ({ at, atZ }) => atZ.is(at) })).toEqual([
          "same",
        ]);
        expect(await labels({ where: ({ at, atZ }) => at.is(atZ) })).toEqual([
          "same",
        ]);
        expect(await labels({ where: ({ at, atZ }) => at.below(atZ) })).toEqual(
          ["zoned later"],
        );
        expect(
          await labels({
            where: ({ at, atZ }) => atZ.below(at.minus("10 minutes")),
          }),
        ).toEqual(["zoned earlier"]);
        expect(
          await labels({
            where: ({ at, atZ }) =>
              at.between(atZ.minus("1 minute"), atZ.plus("31 minutes")),
          }),
        ).toEqual(["same", "zoned earlier"]);
        expect(
          await labels({
            where: ({ at, atZ }) => atZ.in([at, at.plus("30 minutes")]),
          }),
        ).toEqual(["same", "zoned later"]);

        // Copied into the column of the other type, the moment stays.
        await database.events
          .update(({ atZ }) => ({ at: atZ }))
          .where(({ label }) => label.is("zoned later"));
        await database.events
          .update(({ at }) => ({ atZ: at }))
          .where(({ label }) => label.is("zoned earlier"));
        expect(
          (await database.events({ orderBy: { id: "asc" } })).map(
            ({ label, at, atZ }) => [
              label,
              at?.toISOString(),
              atZ?.toISOString(),
            ],
          ),
        ).toEqual([
          ["same", "2024-03-10T12:00:00.000Z", "2024-03-10T12:00:00.000Z"],
          [
            "zoned later",
            "2024-03-10T12:30:00.000Z",
            "2024-03-10T12:30:00.000Z",
          ],
          [
            "zoned earlier",
            "2024-03-10T12:00:00.000Z",
            "2024-03-10T12:00:00.000Z",
          ],
        ]);
      });

      test("a CHECK that compares a timestamp column with now() holds for a bound Date", async () => {
        await database.stamps.insert([{ at: new Date() }, { at: now() }]);
        await expect(
          database.stamps.insert({ at: new Date(Date.now() + HOUR) }).execute(),
        ).rejects.toBeInstanceOf(CheckViolation);
        await expect(
          database.stamps.insert({ at: now().plus("1 hour") }).execute(),
        ).rejects.toBeInstanceOf(CheckViolation);
        expect(await database.stamps.count()).toBe(2);
      });
    },
  );
}
