import { expect, test } from "bun:test";
import { inspect } from "node:util";
import {
  schema,
  table,
  many,
  maybe,
  int,
  bigint,
  numeric,
  text,
  varchar,
  uuid,
  bool,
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
  and,
  or,
  not,
  when,
  prepare,
  sql,
  type InferSource,
  type SelectedColumn,
} from "../../../packages/runtime/src";
import { isTextType } from "../../../packages/runtime/src/query/expressions/arithmetic";
import { expectDataError } from "../../support/data-errors";

/** Whether structuredClone() refuses a handle with its own error: it reads no primitive of it. */
const structuredCloneable = (value: unknown): boolean => {
  try {
    structuredClone(value);
  } catch (error) {
    return error instanceof Error && error.name === "DataCloneError";
  }

  return true;
};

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
    draft: jsonb<{ step: number }>().nullable,
    createdAt: timestamptz,
    seenAt: timestamp(3).nullable,
    born: date,
  },
});

test("dateTrunc() compiles date_trunc with the unit as a checked literal and the zone as a parameter", () => {
  expect(
    model
      .users((user, { dateTrunc, count }) => ({
        month: dateTrunc("month", user.createdAt),
        seen: dateTrunc("day", user.seenAt),
        year: dateTrunc("year", user.born),
        users: count(),
      }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT date_trunc('month', "users"."created_at") AS "month", date_trunc('day', "users"."seen_at") AS "seen", date_trunc('year', "users"."born") AS "year", COUNT(*) AS "users"\nFROM "users"`,
    parameters: [],
  });

  // The same expression in every clause is one SQL text with one parameter.
  const local = (user: { createdAt: SelectedColumn<Date> }) =>
    dateTrunc("week", user.createdAt, { timeZone: "Europe/Berlin" });
  expect(
    model
      .users((user, { count }) => ({ week: local(user), users: count() }), {
        where: (user) => local(user).atLeast(new Date("2024-01-01T00:00:00Z")),
        groupBy: (user) => [local(user)],
        orderBy: (user) => local(user).descending,
      })
      .toSQL(),
  ).toEqual({
    sql: `SELECT date_trunc('week', "users"."created_at", $1::text) AS "week", COUNT(*) AS "users"\nFROM "users"\nWHERE (date_trunc('week', "users"."created_at", $1::text)) >= $2\nGROUP BY date_trunc('week', "users"."created_at", $1::text)\nORDER BY date_trunc('week', "users"."created_at", $1::text) DESC`,
    parameters: ["Europe/Berlin", "2024-01-01T00:00:00.000Z"],
  });

  // Raw SQL of a declared type and prepared parameters truncate as well.
  expect(
    model
      .users(() => ({
        hour: dateTrunc("hour", sql.of(timestamptz)`now()`),
      }))
      .toSQL().sql,
  ).toBe(`SELECT date_trunc('hour', (now())) AS "hour"\nFROM "users"`);
  expect(
    prepare({ zone: text }, (parameters) =>
      model.users((user) => ({
        day: dateTrunc("day", user.createdAt, { timeZone: parameters.zone }),
      })),
    ).toSQL({ zone: "Asia/Tokyo" }),
  ).toEqual({
    sql: `SELECT date_trunc('day', "users"."created_at", $1::text) AS "day"\nFROM "users"`,
    parameters: ["Asia/Tokyo"],
  });
});

test("dateTrunc() rejects unknown units, other types and zones a value has no use for", () => {
  const users = model.users;

  expect(() =>
    users((user) => ({
      value: dateTrunc(
        "month'); DROP TABLE users; --" as never,
        user.createdAt,
      ),
    })),
  ).toThrow(
    "symmetria: dateTrunc() units are microseconds, milliseconds, second, minute, hour, day, week, month, quarter, year, decade, century, millennium",
  );
  // Text shares its JavaScript type with date, so only the SQL type tells.
  expect(() =>
    users((user) => ({ value: dateTrunc("month", user.name) })),
  ).toThrow(
    "symmetria: dateTrunc() needs a timestamptz, timestamp or date value, not text",
  );
  expect(() =>
    users(() => ({ value: dateTrunc("month", sql<Date>`now()`) })),
  ).toThrow(
    /not raw SQL of an unknown type; write it as sql\.of\(timestamptz\)`…`/,
  );
  expect(() =>
    users((user) => ({
      value: dateTrunc("day", user.seenAt, { timeZone: "UTC" }),
    })),
  ).toThrow(
    "symmetria: dateTrunc() takes a timeZone for timestamptz values, not timestamp",
  );
  expect(() =>
    users((user) => ({
      value: dateTrunc("day", user.born, { timeZone: "UTC" }),
    })),
  ).toThrow(/not date/);
  expect(() =>
    users((user) => ({
      value: dateTrunc("day", user.createdAt, { timeZone: "" }),
    })),
  ).toThrow("symmetria: dateTrunc() timeZone must be a zone name");
});

test("set() compiles jsonb_set with its keys written as path() writes them and the value as JSON text", async () => {
  // A document that is JSON null is read as NULL inside jsonb_set(), which
  // fails on a scalar, and comes back as it is, as SQL NULL does.
  expect(
    model.users
      .update(({ settings }) => ({ settings: settings.set("theme", "dark") }))
      .where((user) => user.id.is(1))
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'theme'::text], $1::text::jsonb, true), "users"."settings")\nWHERE "users"."id" = $2`,
    parameters: ['"dark"', 1],
  });

  // Paths, array positions, chained calls, JSON null and objects. A chain
  // reads the document twice, however long it is.
  expect(
    model.users
      .update(({ settings }) => ({
        settings: settings
          .set(["notifications", "email"], true)
          .set(["tags", 0], "first")
          .set("note", null)
          .set("notifications", { email: false, sms: true }),
      }))
      .where((user) => user.id.is(1))
      .returning((user) => ({ settings: user.settings }))
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set((jsonb_set((jsonb_set((jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'notifications'::text, E'email'::text], $1::text::jsonb, true)), ARRAY[E'tags'::text, E'0'::text], $2::text::jsonb, true)), ARRAY[E'note'::text], ('null'::jsonb), true)), ARRAY[E'notifications'::text], $3::text::jsonb, true), "users"."settings")\nWHERE "users"."id" = $4\nRETURNING "users"."settings" AS "settings"`,
    parameters: ["true", '"first"', '{"email":false,"sms":true}', 1],
  });

  // A column or expression is stored as its JSON form; SQL NULL as JSON null.
  expect(
    model.users
      .update(({ settings, name, draft }) => ({
        settings: settings.set("note", name),
        draft: draft.set("step", coalesce(draft.path("step"), 0).plus(1)),
      }))
      .all()
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'note'::text], COALESCE(to_jsonb("users"."name"), 'null'::jsonb), true), "users"."settings"), "draft" = COALESCE(jsonb_set(NULLIF("users"."draft", 'null'::jsonb), ARRAY[E'step'::text], COALESCE(to_jsonb((((((COALESCE(NULLIF(("users"."draft" #> ARRAY[E'step'::text]), 'null'::jsonb), $1::text::jsonb) #>> '{}')))::double precision) + $2::text::double precision)), 'null'::jsonb), true), "users"."draft")`,
    parameters: ["0", 1],
  });

  // A prepared parameter binds JSON text, too.
  const rename = prepare({ id: int, note: text }, (parameters) =>
    model.users
      .update(({ settings }) => ({
        settings: settings.set("note", parameters.note),
      }))
      .where((user) => user.id.is(parameters.id)),
  );
  expect(rename.toSQL({ id: 7, note: 'say "hi"' })).toEqual({
    sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'note'::text], COALESCE($1::text::jsonb, 'null'::jsonb), true), "users"."settings")\nWHERE "users"."id" = $2`,
    parameters: ['"say \\"hi\\""', 7],
  });

  // In a projection the result reads like the column.
  expect(
    model
      .users((user) => ({ preview: user.settings.set("theme", "light") }))
      .toSQL().sql,
  ).toBe(
    `SELECT COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'theme'::text], $1::text::jsonb, true), "users"."settings") AS "preview"\nFROM "users"`,
  );

  // A document made by coalesce() is read twice, too.
  expect(
    model
      .users((user) => ({
        next: coalesce(user.draft, { step: 0 }).set("step", 1),
      }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT COALESCE(jsonb_set(NULLIF(COALESCE(NULLIF("users"."draft", 'null'::jsonb), $1::text::jsonb), 'null'::jsonb), ARRAY[E'step'::text], $2::text::jsonb, true), COALESCE(NULLIF("users"."draft", 'null'::jsonb), $3::text::jsonb)) AS "next"\nFROM "users"`,
    parameters: ['{"step":0}', "1", '{"step":0}'],
  });

  // The cursor 3.7.1 issued for a page that selects a set(): its fingerprint
  // is the SQL of the query's shape, which keeps the bare jsonb_set().
  const paged = schema(
    { users: { id: int, settings: jsonb<Settings>() } },
    {
      executor: async () =>
        [1, 2, 3].map((id) => ({ id, __symmetria_cursor_0: id })),
    },
  );

  expect(
    String(
      (
        await paged
          .users(
            (user) => ({
              id: user.id,
              preview: user.settings.set("theme", "light").set("note", null),
            }),
            { orderBy: (user) => user.id.asc },
          )
          .page({ size: 2 })
      ).nextCursor,
    ),
  ).toBe(
    "eyJ2ZXJzaW9uIjoxLCJxdWVyeSI6IjY4ZDc4MGY0Yzg3ZDVjYjc5MjUzYzA2YWMwOTBjMjI1NzJiZDQ0ODRhYzBjZjVmYTEyOTFkNWZhZTQ1MmZkNjciLCJ2YWx1ZXMiOlsyXX0",
  );
});

test("set() rejects other column types, invalid paths and values without a JSON form", async () => {
  const loose = (column: unknown) =>
    column as { set: (path: unknown, value: unknown) => never };

  expect(() =>
    model.users.update(({ name }) => ({
      settings: loose(name).set("theme", "dark"),
    })),
  ).toThrow(
    "symmetria: set() replaces a key inside a jsonb column or expression",
  );

  for (const path of [[], -1, 1.5, [null], ["tags", "0", {}], new Array(2)]) {
    expect(() =>
      model.users.update(({ settings }) => ({
        settings: loose(settings).set(path, "x"),
      })),
    ).toThrow(
      "symmetria: JSON paths require string keys or nonnegative integer positions",
    );
  }

  let reads = 0;
  const path = Object.defineProperty(["theme"], 0, {
    get: () => (++reads === 1 ? "theme" : "note"),
  });
  const write = model.users
    .update(({ settings }) => ({
      settings: loose(settings).set(path, "dark"),
    }))
    .all();
  // The key is read once, and written as the one that was validated.
  expect(write.toSQL().parameters).toEqual(['"dark"']);
  expect(write.toSQL().sql).toContain("ARRAY[E'theme'::text]");
  expect(reads).toBe(1);

  // A key is escaped as a path() key is: a quote and a backslash are doubled
  // in an escape string. One that no literal holds (longer than 255
  // characters, a NUL, half a surrogate pair) stays bound.
  const keyed = (key: string) =>
    model.users
      .update(({ settings }) => ({ settings: loose(settings).set(key, 1) }))
      .all()
      .toSQL();

  expect(keyed("it's a \\ key")).toEqual({
    sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[E'it''s a \\\\ key'::text], $1::text::jsonb, true), "users"."settings")`,
    parameters: ["1"],
  });
  expect(
    model
      .users(({ settings }) => ({
        value: (settings as unknown as { path: (key: string) => never }).path(
          "it's a \\ key",
        ),
      }))
      .toSQL().sql,
  ).toContain(`ARRAY[E'it''s a \\\\ key'::text]`);

  for (const key of ["k".repeat(256), "nul\0", "half\ud800"]) {
    expect(keyed(key)).toEqual({
      sql: `UPDATE "users" SET "settings" = COALESCE(jsonb_set(NULLIF("users"."settings", 'null'::jsonb), ARRAY[$1::text], $2::text::jsonb, true), "users"."settings")`,
      parameters: [key, "1"],
    });
  }

  // Written into the statement's text, a key inside a comment or quoted
  // text of a sql\`\` template would end it early: refused, as a path() is.
  // (The second one binds no value: its key alone is what is refused.)
  for (const build of [
    () =>
      model.users(({ settings }) => ({
        value: sql<number>`1 /* ${settings.set("theme", "dark")} */`,
      })),
    () =>
      model.users(({ settings, name }) => ({
        value: sql<number>`1 /* ${loose(settings).set("*/ theme", name)} */`,
      })),
  ]) {
    expect(() => build().toSQL()).toThrow(
      "symmetria: a sql`` template interpolates a value inside a comment or quoted text",
    );
  }

  expect(() =>
    model.users.update(({ settings }) => ({
      settings: loose(settings).set("theme", undefined),
    })),
  ).toThrow("symmetria: undefined is not a SQL value");
  // A value JSON cannot hold would bind NULL and erase the column.
  await expectDataError(
    () =>
      model.users
        .update(({ settings }) => ({
          settings: loose(settings).set("theme", () => "dark"),
        }))
        .all(),
    /set\(\) needs a JSON value/,
  );
});

const authors = table({ id: int.auto, name: text, notes: many });
const library = schema({
  authors,
  notes: table({
    id: int.auto,
    title: text,
    body: text.nullable,
    code: varchar(20).nullable,
    tags: varchar(5).array,
    kind: oneOf("memo", "todo").default("memo"),
    key: uuid.v4,
    pinned: bool.default(false),
    hidden: bool.nullable,
    author: maybe(authors.notes),
    meta: jsonb<{ source?: string; done?: boolean }>().default({}),
    dueOn: date.nullable,
    createdAt: timestamptz.now,
    seenAt: timestamp(3).nullable,
    span: interval.nullable,
  }),
});
type NoteOptions = Parameters<typeof library.notes>[1] & object;
const noteWhere = (options: NoteOptions) => {
  const { sql, parameters } = library
    .notes(({ id }) => ({ id }), options)
    .toSQL();

  return { sql: sql.split("\nWHERE ")[1], parameters };
};

test("startsWith(), endsWith() and includes() compile to LIKE with an escaped pattern", () => {
  expect(
    noteWhere({
      where: ({ title, body, code }) => [
        title.startsWith("50%_a\\b"),
        body.endsWith("'x'"),
        code.includes(""),
        title.includes("Ünï%"),
      ],
    }),
  ).toEqual({
    sql: `"notes"."title" LIKE $1 AND "notes"."body" LIKE $2 AND "notes"."code" LIKE $3 AND "notes"."title" LIKE $4`,
    parameters: ["50\\%\\_a\\\\b%", "%'x'", "%%", "%Ünï\\%%"],
  });
  // ILIKE with the same escaping.
  expect(
    noteWhere({
      where: ({ title }) => [
        title.startsWith("a_", { ignoreCase: true }),
        title.endsWith("%", { ignoreCase: true }),
        title.includes("\\", { ignoreCase: false }),
        title.includes("x", {}),
      ],
    }),
  ).toEqual({
    sql: `"notes"."title" ILIKE $1 AND "notes"."title" ILIKE $2 AND "notes"."title" LIKE $3 AND "notes"."title" LIKE $4`,
    parameters: ["a\\_%", "%\\%", "%\\\\%", "%x%"],
  });
  // A JSON string is read as its text, the way like() reads it.
  expect(
    noteWhere({ where: ({ meta }) => meta.path("source").startsWith("git") }),
  ).toEqual({
    sql: `((("notes"."meta" #> ARRAY[E'source'::text]) #>> '{}')) LIKE $1`,
    parameters: ["git%"],
  });
});

test("a column or an expression as the argument is escaped in SQL", () => {
  const escaped = (value: string) =>
    String.raw`replace(replace(replace(${value}, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_')`;

  expect(
    noteWhere({
      where: ({ title, body }) => [
        title.startsWith(body),
        title.endsWith(body.trim()),
        title.includes(body, { ignoreCase: true }),
      ],
    }),
  ).toEqual({
    sql: `"notes"."title" LIKE (${escaped(`"notes"."body"`)} || '%') AND "notes"."title" LIKE ('%' || ${escaped(`btrim("notes"."body")`)}) AND "notes"."title" ILIKE ('%' || ${escaped(`"notes"."body"`)} || '%')`,
    parameters: [],
  });
  // An enum, a uuid and a JSON string are read as their text; a relation path joins.
  expect(
    noteWhere({
      where: ({ title, kind, meta }) => [
        title.endsWith(kind),
        title.includes(meta.path("source")),
      ],
    }).sql,
  ).toBe(
    `"notes"."title" LIKE ('%' || ${escaped(`(("notes"."kind")::text)`)}) AND "notes"."title" LIKE ('%' || ${escaped(`((("notes"."meta" #> ARRAY[E'source'::text]) #>> '{}'))`)} || '%')`,
  );
  expect(
    library
      .notes(({ id }) => ({ id }), {
        where: ({ title, author }) => title.startsWith(author.name),
      })
      .toSQL().sql,
  ).toBe(
    `SELECT "notes"."id" AS "id"\nFROM "notes"\nLEFT JOIN "authors" AS "author" ON "notes"."author_id" = "author"."id"\nWHERE "notes"."title" LIKE (${escaped(`"author"."name"`)} || '%')`,
  );

  // A numeric is a string in JavaScript, like a date; PostgreSQL has
  // replace() and LIKE for text alone, so it is cast, as a number and a
  // boolean are past the types.
  const shop = schema({
    items: table({
      id: int.auto,
      label: text,
      price: numeric(10, 2),
      day: date,
      stock: bigint,
      sold: bool,
    }),
  });
  const cast = (column: string) => `(("items"."${column}")::text)`;

  expect(
    shop
      .items(({ id }) => ({ id }), {
        where: ({ label, price, day, id, stock, sold }) => [
          label.includes(price),
          label.startsWith(day),
          label.endsWith(id as never),
          label.includes(stock as never),
          label.includes(sold as never),
        ],
      })
      .toSQL()
      .sql.split("\nWHERE ")[1],
  ).toBe(
    [
      `"items"."label" LIKE ('%' || ${escaped(cast("price"))} || '%')`,
      `"items"."label" LIKE (${escaped(cast("day"))} || '%')`,
      `"items"."label" LIKE ('%' || ${escaped(cast("id"))})`,
      `"items"."label" LIKE ('%' || ${escaped(cast("stock"))} || '%')`,
      `"items"."label" LIKE ('%' || ${escaped(cast("sold"))} || '%')`,
    ].join(" AND "),
  );
  // concat() is PostgreSQL's ||, which takes a number as it is: its SQL is
  // the one a CHECK or an index built with it already has.
  expect(
    shop
      .items(({ label, price, day }) => ({
        masked: label.replaceAll(price, "#").replaceAll("on", day),
        swapped: label.replaceAll("#", price),
        joined: label.concat(" ", price, day, label),
      }))
      .toSQL().sql,
  ).toBe(
    `SELECT replace(replace("items"."label", ${cast("price")}, $1), $2, ${cast("day")}) AS "masked", replace("items"."label", $3, ${cast("price")}) AS "swapped", ("items"."label" || $4 || "items"."price" || ${cast("day")} || "items"."label") AS "joined"\nFROM "items"`,
  );
});

test("a prepared parameter binds its escaped pattern, once for each use", () => {
  const find = prepare({ q: text, other: text.nullable }, ({ q, other }) =>
    library.notes(({ id }) => ({ id }), {
      where: ({ title, body }) => [
        title.startsWith(q),
        body.includes(q, { ignoreCase: true }),
        body.endsWith(other),
        title.is(q),
      ],
    }),
  );

  expect(find.toSQL({ q: "50%_\\", other: null })).toEqual({
    sql: `SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE "notes"."title" LIKE $1 AND "notes"."body" ILIKE $2 AND "notes"."body" LIKE $3 AND "notes"."title" = $4`,
    parameters: ["50\\%\\_\\\\%", "%50\\%\\_\\\\%", null, "50%_\\"],
  });
  expect(() => find.toSQL({ q: 5 as never, other: null })).toThrow(
    "symmetria: startsWith() takes a string, received number",
  );
  expect(() =>
    prepare({ q: int }, ({ q }) =>
      library.notes(({ id }) => ({ id }), {
        where: ({ title }) => title.startsWith(q as never),
      }),
    ),
  ).toThrow(
    'symmetria: startsWith() takes a text parameter, and parameter "q" is integer; declare it as text in prepare()',
  );
});

/** A column as untyped code sees it: the types refuse these calls. */
type Untyped = Record<
  | "startsWith"
  | "endsWith"
  | "includes"
  | "toLowerCase"
  | "trim"
  | "concat"
  | "replaceAll"
  | "contains",
  (...values: unknown[]) => never
>;
const untyped = (column: unknown) => column as Untyped;

test("the String methods refuse what is not text, and contains() points to includes()", () => {
  const select = (build: (note: Record<string, unknown>) => unknown) => () =>
    library.notes(((note: Record<string, unknown>) => ({
      value: build(note),
    })) as never);

  expect(select(({ kind }) => untyped(kind).startsWith("me"))).toThrow(
    'symmetria: startsWith() is a text method, and "notes.kind" is an enum; for its text write sql.of(text)`${value}::text`.startsWith(…)',
  );
  expect(select(({ key }) => untyped(key).toLowerCase())).toThrow(
    'symmetria: toLowerCase() is a text method, and "notes.key" is uuid',
  );
  expect(select(({ dueOn }) => untyped(dueOn).trim())).toThrow(
    'symmetria: trim() is a text method, and "notes.dueOn" is date',
  );
  expect(select(({ tags }) => untyped(tags).concat("x"))).toThrow(
    'symmetria: concat() is a text method, and "notes.tags" is varchar(5)[]',
  );
  // An array of a text type is a list everywhere a type is asked about.
  for (const sqlType of [
    "text",
    "varchar",
    "varchar(5)",
    "char(3)",
    "citext",
  ]) {
    expect(isTextType(sqlType)).toBe(true);
    expect(isTextType(`${sqlType}[]`)).toBe(false);
  }
  expect(isTextType("character varying(5)[][]")).toBe(false);
  expect(isTextType("textual")).toBe(false);
  expect(select(({ id }) => untyped(id).replaceAll("1", "2"))).toThrow(
    'symmetria: replaceAll() is a text method, and "notes.id" is integer',
  );

  // Arguments.
  expect(select(({ title }) => untyped(title).includes(/x/))).toThrow(
    "symmetria: includes() takes a string, a text column or expression, or a prepared text parameter; a RegExp is not supported",
  );
  expect(select(({ title }) => untyped(title).endsWith(undefined))).toThrow(
    "symmetria: endsWith() takes a string, a text column or expression, or a prepared text parameter",
  );
  expect(select(({ title }) => untyped(title).startsWith("a", 2))).toThrow(
    "symmetria: startsWith() takes { ignoreCase: true } as its second argument; a start position, as in JavaScript, is not supported",
  );
  expect(
    select(({ title }) => untyped(title).includes("a", { ignorecase: true })),
  ).toThrow(
    "symmetria: includes() takes { ignoreCase: true } as its second argument",
  );
  expect(select(({ title }) => untyped(title).concat(null))).toThrow(
    "symmetria: concat() takes strings and text columns or expressions, not null",
  );
  expect(select(({ title }) => untyped(title).replaceAll(/a/g, "b"))).toThrow(
    "symmetria: replaceAll() takes strings and text columns or expressions; a RegExp is not supported",
  );

  // contains() is the array and JSON operator.
  expect(select(({ title }) => untyped(title).contains("x"))).toThrow(
    'symmetria: contains() compares arrays and JSON values (@>), and "notes.title" is text; to find text inside it write includes(), as in title.includes("…")',
  );
  // An array of text and a JSON value keep it.
  expect(
    noteWhere({
      where: ({ tags, meta }) => [
        tags.contains(["a"]),
        meta.contains({ source: "git" }),
      ],
    }).sql,
  ).toBe(
    `"notes"."tags" @> $1::text::varchar[] AND ("notes"."meta" @> $2::text::jsonb OR ("notes"."meta" = 'null'::jsonb AND NULL))`,
  );
});

test("toLowerCase(), toUpperCase(), the trims, concat() and replaceAll() are text expressions in every clause", () => {
  expect(
    library
      .notes(
        ({ title, body, code }) => ({
          lower: title.toLowerCase(),
          upper: body.toUpperCase(),
          trimmed: body.trim(),
          start: body.trimStart(),
          end: body.trimEnd(),
          joined: title.concat(" [", body, "]"),
          same: title.concat(),
          replaced: code.replaceAll("-", "_").replaceAll(title, body),
          chained: body.trim().toLowerCase().concat("!"),
          json: sql.of(text)`'x'`.toUpperCase(),
        }),
        {
          where: ({ title }) => title.toLowerCase().is("a".toLowerCase()),
          orderBy: ({ title, body }) => [
            title.toLowerCase().asc,
            body.trim().desc.nullsLast,
          ],
        },
      )
      .toSQL(),
  ).toEqual({
    sql: `SELECT lower("notes"."title") AS "lower", upper("notes"."body") AS "upper", btrim("notes"."body") AS "trimmed", ltrim("notes"."body") AS "start", rtrim("notes"."body") AS "end", ("notes"."title" || $1 || "notes"."body" || $2) AS "joined", ("notes"."title") AS "same", replace(replace("notes"."code", $3, $4), "notes"."title", "notes"."body") AS "replaced", (lower(btrim("notes"."body")) || $5) AS "chained", upper(('x')) AS "json"\nFROM "notes"\nWHERE lower("notes"."title") = $6\nORDER BY lower("notes"."title") ASC, btrim("notes"."body") DESC NULLS LAST`,
    parameters: [" [", "]", "-", "_", "!", "a"],
  });

  // Grouped and filtered by the same expression, written once.
  expect(
    library
      .notes(
        ({ body }, { count }) => ({
          body: body.trim().toLowerCase(),
          notes: count(),
        }),
        {
          groupBy: (_, { selected }) => [selected.body],
          having: (_, { selected }) => selected.body.startsWith("a"),
        },
      )
      .toSQL(),
  ).toEqual({
    sql: `SELECT lower(btrim("notes"."body")) AS "body", COUNT(*) AS "notes"\nFROM "notes"\nGROUP BY lower(btrim("notes"."body"))\nHAVING lower(btrim("notes"."body")) LIKE $1`,
    parameters: ["a%"],
  });

  // An update assignment, its filter and its RETURNING.
  expect(
    library.notes
      .update(({ title, body }) => ({
        title: title.trim().concat("!"),
        body: body.replaceAll("x", "y"),
      }))
      .where(({ title }) => title.endsWith(" "))
      .returning(({ title }) => ({ title: title.toUpperCase() }))
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "notes" SET "title" = (btrim("notes"."title") || $1), "body" = replace("notes"."body", $2, $3)\nWHERE "notes"."title" LIKE $4\nRETURNING upper("notes"."title") AS "title"`,
    parameters: ["!", "x", "y", "% "],
  });

  // Inside a relation's shape and filter, and inside a sql\`\` template.
  expect(
    library
      .authors(({ name, notes }) => ({
        name: name.toUpperCase(),
        titles: notes(({ title }) => ({ title: title.toLowerCase() }), {
          where: ({ title }) => title.includes("%"),
        }),
        shown: sql<boolean>`${name.trim()} <> '' AND ${name.startsWith("A")}`,
      }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT upper("authors"."name") AS "name", (SELECT COALESCE(json_agg("row".*), '[]'::json) FROM (SELECT lower("notes"."title") AS "title"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id" AND "notes"."title" LIKE $1) AS "row") AS "titles", btrim("authors"."name") <> '' AND ("authors"."name" LIKE $2) AS "shown"\nFROM "authors"`,
    parameters: ["%\\%%", "A%"],
  });
});

test("a write whose filter is a String condition of an empty text is refused, as like('%') is", async () => {
  const refusal =
    /where\(\) leaves no condition: like\(\) or ilike\(\) of a pattern of only %/;

  for (const method of ["startsWith", "endsWith", "includes"] as const) {
    // On a NOT NULL column and on a nullable one, case-sensitive or not.
    expect(() =>
      library.notes.delete({ where: ({ title }) => title[method]("") }).toSQL(),
    ).toThrow(refusal);
    expect(() =>
      library.notes
        .update({ code: null })
        .where(({ body }) => body[method]("", { ignoreCase: true }))
        .toSQL(),
    ).toThrow(refusal);
    // Any other text is a condition.
    expect(
      library.notes.delete({ where: ({ title }) => title[method]("%") }).toSQL()
        .parameters,
    ).toEqual([
      method === "startsWith"
        ? "\\%%"
        : method === "endsWith"
          ? "%\\%"
          : "%\\%%",
    ]);

    // A prepared parameter is checked with the pattern it binds.
    const remove = prepare({ q: text }, ({ q }) =>
      library.notes.delete({ where: ({ body }) => body[method](q) }),
    );

    expect(() => remove.toSQL({ q: "" })).toThrow(refusal);
    expect(remove.toSQL({ q: "_" }).sql).toBe(
      `DELETE FROM "notes"\nWHERE "notes"."body" LIKE $1`,
    );
  }

  // A column as the argument depends on the data.
  expect(
    library.notes
      .delete({ where: ({ title, body }) => title.startsWith(body) })
      .toSQL().sql,
  ).toContain(`WHERE "notes"."title" LIKE (replace(`);
});

/**
 * A `date` column is typed as a plain string, so the types offer an interval
 * to `today()` and to timestamps only; the query builder moves the column too.
 */
const dated = (column: unknown) => column as ReturnType<typeof today>;

test("now() and today() are PostgreSQL's, and an interval moves a date or a timestamp", () => {
  expect(
    library
      .notes(
        ({ id }, tools) => ({
          id,
          at: tools.now(),
          on: tools.today(),
          soon: today().plus("7 days"),
          before: now().minus("1 hour"),
        }),
        {
          where: ({ dueOn, createdAt, seenAt, span }) => [
            dueOn.below(today()),
            createdAt.above(now().minus("7 days")),
            dueOn.atMost(today().plus("1 month")),
            seenAt.plus("90 minutes").atLeast(now()),
            dated(dueOn).minus("1 day").is(today()),
            createdAt.plus(span).below(now()),
          ],
          orderBy: ({ createdAt }) => createdAt.minus("1 day").desc,
        },
      )
      .toSQL(),
  ).toEqual({
    sql: `SELECT "notes"."id" AS "id", now() AS "at", CURRENT_DATE AS "on", (CURRENT_DATE + $1::text::interval)::date AS "soon", (now() - $2::text::interval) AS "before"\nFROM "notes"\nWHERE "notes"."due_on" < CURRENT_DATE AND "notes"."created_at" > (now() - $3::text::interval) AND "notes"."due_on" <= (CURRENT_DATE + $4::text::interval)::date AND ("notes"."seen_at" + $5::text::interval) >= timezone('UTC', now()) AND ("notes"."due_on" - $6::text::interval)::date = CURRENT_DATE AND ("notes"."created_at" + "notes"."span") < now()\nORDER BY ("notes"."created_at" - $7::text::interval) DESC`,
    parameters: [
      "7 days",
      "1 hour",
      "7 days",
      "1 month",
      "90 minutes",
      "1 day",
      "1 day",
    ],
  });

  // Written, also as a default of an insert's value and in RETURNING.
  expect(
    library.notes
      .update({ seenAt: now(), dueOn: today().plus("2 days") })
      .where(({ id }) => id.is(1))
      .returning(({ seenAt }, { now }) => ({ seenAt, at: now() }))
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "notes" SET "seen_at" = timezone('UTC', now()), "due_on" = (CURRENT_DATE + $1::text::interval)::date\nWHERE "notes"."id" = $2\nRETURNING "notes"."seen_at" AS "seenAt", now() AS "at"`,
    parameters: ["2 days", 1],
  });
  expect(
    library.notes
      .insert({ title: "t", tags: [], createdAt: now(), dueOn: today() })
      .toSQL(),
  ).toEqual({
    sql: `INSERT INTO "notes"\n("title", "tags", "due_on", "created_at") VALUES ($1, $2::text::varchar[], CURRENT_DATE, now())`,
    parameters: ["t", []],
  });

  // A prepared interval says its type; one handle serves every query.
  expect(
    prepare({ span: interval }, ({ span }) =>
      library.notes(({ id }) => ({ id }), {
        where: ({ dueOn }) => dueOn.below(today().plus(span)),
      }),
    ).toSQL({ span: "3 days" }),
  ).toEqual({
    sql: `SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE "notes"."due_on" < (CURRENT_DATE + $1::interval)::date`,
    parameters: ["3 days"],
  });
  expect(now()).toBe(now());
  expect(today()).toBe(today());

  // What is not an interval is refused where the query is built.
  expect(() =>
    library.notes(({ createdAt }) => ({ at: createdAt.plus(7 as never) })),
  ).toThrow(
    'symmetria: plus() of a date or timestamp takes an interval as text, such as "7 days" or "1 month"; write "7 days" for days',
  );
  expect(() =>
    library.notes(({ createdAt }) => ({
      at: createdAt.minus(new Date() as never),
    })),
  ).toThrow(
    "symmetria: minus() of a date or timestamp takes an interval as text",
  );
  expect(() =>
    library.notes(({ createdAt, title }) => ({ at: createdAt.plus(title) })),
  ).toThrow(
    'symmetria: plus() of a date or timestamp takes an interval, and "notes.title" is text',
  );
  expect(() =>
    library.notes(({ createdAt }) => ({ at: createdAt.multiply(2 as never) })),
  ).toThrow(
    "symmetria: arithmetic needs a number, bigint or numeric value, not timestamptz",
  );
});

/**
 * `seenAt` is a `timestamp` without time zone, which holds UTC; `createdAt`
 * is a `timestamptz`. PostgreSQL would convert `now()` to the session's time
 * zone beside the first: five hours back under America/New_York. The form
 * is decided where the two sides meet, and only the `now()` inside changes.
 */
test("now() that meets a timestamp without time zone is the UTC time", () => {
  const utc = "timezone('UTC', now())";

  // Compared, on either side, alone and moved by an interval.
  expect(
    noteWhere({
      where: ({ seenAt, span }) => [
        seenAt.below(now()),
        seenAt.above(now().minus("1 hour")),
        seenAt.between(now().minus("1 day"), now()),
        seenAt.in([now(), new Date(0)]),
        seenAt.is(now()),
        seenAt.isNot(now().plus(span)),
        seenAt.plus("1 hour").atMost(now()),
        now().above(seenAt),
        now().minus("1 hour").atLeast(seenAt),
        now().between(seenAt, new Date(0)),
        now().between(seenAt, now().plus("1 day")),
        now().in([seenAt]),
      ],
    }),
  ).toEqual({
    sql: `"notes"."seen_at" < ${utc} AND "notes"."seen_at" > (${utc} - $1::text::interval) AND "notes"."seen_at" BETWEEN (${utc} - $2::text::interval) AND ${utc} AND "notes"."seen_at" IN (${utc}, $3) AND "notes"."seen_at" = ${utc} AND "notes"."seen_at" <> (${utc} + "notes"."span") AND ("notes"."seen_at" + $4::text::interval) <= ${utc} AND ${utc} > "notes"."seen_at" AND (${utc} - $5::text::interval) >= "notes"."seen_at" AND ${utc} BETWEEN "notes"."seen_at" AND $6 AND ${utc} BETWEEN "notes"."seen_at" AND (${utc} + $7::text::interval) AND ${utc} IN ("notes"."seen_at")`,
    parameters: [
      "1 hour",
      "1 day",
      "1970-01-01T00:00:00.000Z",
      "1 hour",
      "1 hour",
      "1970-01-01T00:00:00.000Z",
      "1 day",
    ],
  });
  // Inside dateTrunc() and coalesce() it is the now() that changes, never
  // the whole expression: the day is cut in UTC, as the column's is.
  expect(
    noteWhere({
      where: ({ seenAt }) => [
        dateTrunc("day", seenAt).is(dateTrunc("day", now())),
        dateTrunc("hour", seenAt).is(dateTrunc("hour", now().plus("1 second"))),
        seenAt.atLeast(dateTrunc("month", now()).minus("1 month")),
        coalesce(seenAt, now()).below(new Date(0)),
        coalesce(seenAt, now()).above(now().minus("1 hour")),
        seenAt.below(coalesce(seenAt.plus("1 day"), now())),
        dateTrunc("day", coalesce(seenAt, now())).is(dateTrunc("day", now())),
      ],
    }),
  ).toEqual({
    sql: `(date_trunc('day', "notes"."seen_at")) = (date_trunc('day', ${utc})) AND (date_trunc('hour', "notes"."seen_at")) = (date_trunc('hour', (${utc} + $1::text::interval))) AND "notes"."seen_at" >= ((date_trunc('month', ${utc})) - $2::text::interval) AND COALESCE("notes"."seen_at", ${utc}) < $3 AND COALESCE("notes"."seen_at", ${utc}) > (${utc} - $4::text::interval) AND "notes"."seen_at" < COALESCE(("notes"."seen_at" + $5::text::interval), ${utc}) AND (date_trunc('day', COALESCE("notes"."seen_at", ${utc}))) = (date_trunc('day', ${utc}))`,
    parameters: [
      "1 second",
      "1 month",
      "1970-01-01T00:00:00.000Z",
      "1 hour",
      "1 day",
    ],
  });

  // What meets a timestamptz, or nothing, is sent as it is written: the same
  // coalesce() beside the timestamptz column, a moment beside a moment, an
  // expression with a timestamptz of its own, SQL written by hand, a
  // selected field and an ordering. A day cut in a zone of its own is a
  // moment, a timestamptz: beside the timestamp column it is converted at
  // UTC as a timestamptz column is (see the next test).
  expect(
    noteWhere({
      where: ({ seenAt, createdAt }) => [
        createdAt.below(now()),
        now().minus("1 hour").below(createdAt),
        createdAt.below(coalesce(seenAt, now())),
        coalesce(createdAt, now()).below(now()),
        now().above(now().minus("1 day")),
        dateTrunc("day", createdAt).is(dateTrunc("day", now())),
        seenAt.below(coalesce(createdAt, now())),
        seenAt.atLeast(dateTrunc("day", now(), { timeZone: "Europe/Berlin" })),
        seenAt.below(sql.of(timestamptz)`${now()}`),
        seenAt.below(sql`now()`),
      ],
    }).sql,
  ).toBe(
    `"notes"."created_at" < now() AND (now() - $1::text::interval) < "notes"."created_at" AND "notes"."created_at" < COALESCE("notes"."seen_at", now()) AND COALESCE("notes"."created_at", now()) < now() AND now() > (now() - $2::text::interval) AND (date_trunc('day', "notes"."created_at")) = (date_trunc('day', now())) AND "notes"."seen_at" < COALESCE("notes"."created_at", now()) AND "notes"."seen_at" >= timezone('UTC', (date_trunc('day', now(), $3::text))) AND "notes"."seen_at" < (now()) AND "notes"."seen_at" < (now())`,
  );
  expect(
    library
      .notes(
        ({ seenAt }) => ({
          now: now(),
          seen: coalesce(seenAt, now()),
          day: dateTrunc("day", now()),
        }),
        { orderBy: ({ seenAt }) => coalesce(seenAt, now()).desc },
      )
      .toSQL().sql,
  ).toBe(
    `SELECT now() AS "now", COALESCE("notes"."seen_at", now()) AS "seen", date_trunc('day', now()) AS "day"\nFROM "notes"\nORDER BY COALESCE("notes"."seen_at", now()) DESC`,
  );

  // Written into the timestamp column it is the UTC time; into the
  // timestamptz column the same expression is the statement it always was.
  expect(
    library.notes
      .insert([
        { title: "a", tags: [], seenAt: now(), createdAt: now() },
        { title: "b", tags: [], seenAt: now().plus("1 day") },
      ])
      .toSQL().sql,
  ).toBe(
    `INSERT INTO "notes"\n("title", "tags", "created_at", "seen_at") VALUES ($1, $2::text::varchar[], now(), ${utc}), ($3, $4::text::varchar[], DEFAULT, (${utc} + $5::text::interval))`,
  );
  expect(
    library.notes
      .update(({ seenAt }) => ({
        seenAt: coalesce(seenAt, now()),
        createdAt: coalesce(seenAt, now()),
      }))
      .where(({ id }) => id.is(1))
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = COALESCE("notes"."seen_at", ${utc}), "created_at" = COALESCE("notes"."seen_at", now())\nWHERE "notes"."id" = $1`,
  );
  expect(
    library.notes
      .update(({ createdAt }) => ({
        seenAt: dateTrunc("day", now()),
        createdAt: dateTrunc("day", now()),
        title: sql<string>`${now()}::text`,
      }))
      .where(({ createdAt }) => createdAt.is(createdAt))
      .toSQL()
      .sql.split("\n")[0],
  ).toBe(
    `UPDATE "notes" SET "seen_at" = date_trunc('day', ${utc}), "created_at" = date_trunc('day', now()), "title" = now()::text`,
  );
  // A timestamptz of its own inside: written as it is.
  expect(
    library.notes
      .update(({ createdAt }) => ({ seenAt: coalesce(createdAt, now()) }))
      .all()
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = COALESCE("notes"."created_at", now())`,
  );

  const marks = schema({
    marks: table({
      code: text.primaryKey,
      at: timestamp.nullable,
      made: timestamptz.nullable,
    }),
  }).marks;

  expect(
    marks
      .insert({ code: "a", at: now() })
      .onConflict("code")
      .doUpdate({ at: now().minus("1 minute"), made: now() })
      .toSQL().sql,
  ).toBe(
    `INSERT INTO "marks"\n("code", "at") VALUES ($1, ${utc})\nON CONFLICT ("code") DO UPDATE SET "at" = (${utc} - $2::text::interval), "made" = now()`,
  );
  expect(
    marks.upsert({ code: "a", at: now(), made: now() }, { by: "code" }).toSQL()
      .sql,
  ).toBe(
    `INSERT INTO "marks"\n("code", "at", "made") VALUES ($1, ${utc}, now())\nON CONFLICT ("code") DO UPDATE SET "at" = "excluded"."at", "made" = "excluded"."made"`,
  );

  // now() between a timestamp and a timestamptz is the UTC time for the one
  // and a moment for the other, so each is compared on its own.
  expect(
    noteWhere({
      where: ({ seenAt, createdAt }) => [
        now().between(seenAt, createdAt),
        now().in([seenAt, createdAt]),
        now().notIn([seenAt, createdAt]),
        seenAt.between(createdAt, now()),
      ],
    }).sql,
  ).toBe(
    `(${utc} >= "notes"."seen_at" AND now() <= "notes"."created_at") AND (${utc} = "notes"."seen_at" OR now() = "notes"."created_at") AND (${utc} <> "notes"."seen_at" AND now() <> "notes"."created_at") AND "notes"."seen_at" BETWEEN timezone('UTC', "notes"."created_at") AND ${utc}`,
  );

  // A date column: the types refuse now() there and offer today(); past
  // them it is sent as written, which PostgreSQL compares in the session's
  // time zone.
  expect(
    noteWhere({
      where: ({ dueOn }) => [
        dueOn.below(now() as never),
        now().above(dueOn as never),
        dueOn.below(today()),
      ],
    }).sql,
  ).toBe(
    `"notes"."due_on" < now() AND now() > "notes"."due_on" AND "notes"."due_on" < CURRENT_DATE`,
  );
  expect(
    library.notes
      .update({ dueOn: now() as never })
      .all()
      .toSQL().sql,
  ).toBe(`UPDATE "notes" SET "due_on" = now()`);
});

test("a timestamptz beside a timestamp without time zone is converted at UTC, on whichever side", () => {
  // seenAt is a timestamp, which holds UTC; createdAt is a timestamptz.
  // PostgreSQL would read the timestamp in the session's time zone: under
  // America/New_York one moment stored in both is not equal to itself. The
  // value is converted, and the subject stays as written for its index.
  expect(
    noteWhere({
      where: ({ seenAt, createdAt }) => [
        createdAt.is(seenAt),
        seenAt.below(createdAt),
        seenAt.minus("1 hour").below(createdAt),
        createdAt.atLeast(seenAt.plus("1 day")),
        seenAt.in([createdAt, createdAt.minus("1 day")]),
        createdAt.between(seenAt, seenAt.plus("1 day")),
        createdAt.atLeast(dateTrunc("day", seenAt)),
        seenAt.atLeast(
          dateTrunc("day", createdAt, { timeZone: "Europe/Berlin" }),
        ),
        seenAt.isNot(coalesce(createdAt, createdAt.plus("1 day"))),
      ],
    }).sql,
  ).toBe(
    `"notes"."created_at" = timezone('UTC', "notes"."seen_at") AND "notes"."seen_at" < timezone('UTC', "notes"."created_at") AND ("notes"."seen_at" - $1::text::interval) < timezone('UTC', "notes"."created_at") AND "notes"."created_at" >= timezone('UTC', ("notes"."seen_at" + $2::text::interval)) AND "notes"."seen_at" IN (timezone('UTC', "notes"."created_at"), timezone('UTC', ("notes"."created_at" - $3::text::interval))) AND "notes"."created_at" BETWEEN timezone('UTC', "notes"."seen_at") AND timezone('UTC', ("notes"."seen_at" + $4::text::interval)) AND "notes"."created_at" >= timezone('UTC', (date_trunc('day', "notes"."seen_at"))) AND "notes"."seen_at" >= timezone('UTC', (date_trunc('day', "notes"."created_at", $5::text))) AND "notes"."seen_at" <> timezone('UTC', COALESCE("notes"."created_at", ("notes"."created_at" + $6::text::interval)))`,
  );

  // Two of one type, a bound value (sent as UTC text already), a value of
  // both types, a date and SQL written by hand are sent as they are. So is
  // a day cut from a timestamptz or from a date without a zone of its own:
  // PostgreSQL made that moment in the session's time zone, and reading it
  // at UTC would move it (a day cut from a date and written into a
  // timestamp column was stored hours off).
  expect(
    noteWhere({
      where: ({ seenAt, createdAt, dueOn }) => [
        seenAt.below(seenAt.plus("1 day")),
        createdAt.below(createdAt.plus("1 day")),
        seenAt.below(new Date(0)),
        seenAt.below(coalesce(seenAt, createdAt)),
        createdAt.below(dueOn as never),
        seenAt.below(sql.of(timestamptz)`${createdAt}`),
        sql.of(timestamp)`${seenAt}`.below(createdAt),
        seenAt.atLeast(dateTrunc("day", createdAt)),
        seenAt.atLeast(dateTrunc("day", dueOn)),
        dateTrunc("day", seenAt).is(dateTrunc("day", createdAt)),
        dateTrunc("day", createdAt).is(dateTrunc("day", seenAt)),
      ],
    }).sql,
  ).toBe(
    `"notes"."seen_at" < ("notes"."seen_at" + $1::text::interval) AND "notes"."created_at" < ("notes"."created_at" + $2::text::interval) AND "notes"."seen_at" < $3 AND "notes"."seen_at" < COALESCE("notes"."seen_at", "notes"."created_at") AND "notes"."created_at" < "notes"."due_on" AND "notes"."seen_at" < ("notes"."created_at") AND ("notes"."seen_at") < "notes"."created_at" AND "notes"."seen_at" >= (date_trunc('day', "notes"."created_at")) AND "notes"."seen_at" >= (date_trunc('day', "notes"."due_on")) AND (date_trunc('day', "notes"."seen_at")) = (date_trunc('day', "notes"."created_at")) AND (date_trunc('day', "notes"."created_at")) = (date_trunc('day', "notes"."seen_at"))`,
  );

  // A column of a CTE is what the CTE computes: one made of both types is
  // sent as it is, like the same expression written in place, and a day
  // cut from a timestamp, or in a zone of its own, is still that there.
  const mixed = library
    .notes(({ id, seenAt, createdAt }) => ({
      id,
      either: coalesce(seenAt, createdAt),
      plain: seenAt,
      cut: dateTrunc("day", seenAt),
      zoned: dateTrunc("day", createdAt, { timeZone: "Asia/Tokyo" }),
    }))
    .cte("mixed");

  expect(
    mixed(({ id }) => ({ id }), {
      where: ({ either, plain, cut, zoned }, { innerJoin }) => {
        const note = innerJoin(library.notes, (joined) => joined.id.is(1));

        return [
          note.createdAt.is(either),
          note.createdAt.is(plain),
          note.createdAt.atLeast(cut),
          note.seenAt.atLeast(zoned),
          cut.below(zoned),
        ];
      },
    })
      .toSQL()
      .sql.split("\nWHERE ")[1],
  ).toBe(
    `"notes"."created_at" = "mixed"."either" AND "notes"."created_at" = timezone('UTC', "mixed"."plain") AND "notes"."created_at" >= timezone('UTC', "mixed"."cut") AND "notes"."seen_at" >= timezone('UTC', "mixed"."zoned") AND "mixed"."cut" < timezone('UTC', "mixed"."zoned")`,
  );

  // The one column of a subquery, written into a column of the other type.
  expect(
    library.notes
      .update(() => ({
        seenAt: library
          .notes(
            ({ createdAt }) => ({
              day: dateTrunc("day", createdAt, { timeZone: "Asia/Tokyo" }),
            }),
            { limit: 1 },
          )
          .scalar(),
      }))
      .all()
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = timezone('UTC', (SELECT date_trunc('day', "notes_2"."created_at", $1::text) AS "day"\nFROM "notes" AS "notes_2"\nLIMIT 1))`,
  );

  // Written into a column of the other type, by an update and an upsert.
  expect(
    library.notes
      .update(({ createdAt, seenAt }) => ({
        seenAt: createdAt,
        createdAt: coalesce(seenAt.plus("1 hour"), new Date(0)),
      }))
      .all()
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = timezone('UTC', "notes"."created_at"), "created_at" = timezone('UTC', COALESCE(("notes"."seen_at" + $1::text::interval), $2))`,
  );
  expect(
    library.notes
      .update(({ createdAt, seenAt }) => ({
        seenAt: seenAt.plus("1 hour"),
        createdAt: createdAt.plus("1 hour"),
      }))
      .all()
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = ("notes"."seen_at" + $1::text::interval), "created_at" = ("notes"."created_at" + $2::text::interval)`,
  );
  // A day cut from a date is the session's midnight already: written as it
  // is, where converting it at UTC stored a time hours off.
  expect(
    library.notes
      .update(({ dueOn, createdAt }) => ({
        seenAt: dateTrunc("day", dueOn),
        createdAt: dateTrunc("day", createdAt),
      }))
      .all()
      .toSQL().sql,
  ).toBe(
    `UPDATE "notes" SET "seen_at" = date_trunc('day', "notes"."due_on"), "created_at" = date_trunc('day', "notes"."created_at")`,
  );
});

test("coalesce() takes a value and one fallback, and says so", () => {
  // The types take two. From plain JavaScript a third was dropped without a
  // word: COALESCE(a, b), and NULL where the last fallback belonged.
  const loose = coalesce as (...values: unknown[]) => unknown;

  expect(() =>
    noteWhere({
      where: ({ body, code }) => [
        (loose(body, code, "") as typeof body).is("x"),
      ],
    }),
  ).toThrow(
    "symmetria: coalesce() takes a value and one fallback, coalesce(value, fallback), not 3 arguments; for more, nest them: coalesce(a, coalesce(b, 0))",
  );
  expect(() =>
    noteWhere({ where: ({ body }) => [loose(body)] as never }),
  ).toThrow(
    "coalesce() takes a value and one fallback, coalesce(value, fallback), not 1 arguments",
  );
  expect(
    noteWhere({
      where: ({ body, code }) => [coalesce(body, coalesce(code, "")).is("x")],
    }).sql,
  ).toBe(`COALESCE("notes"."body", COALESCE("notes"."code", $1)) = $2`);
});

test("a boolean column or expression is a condition wherever one is expected", () => {
  const search = "" as string;

  expect(
    noteWhere({
      where: ({ pinned, hidden, meta, title }) => [
        pinned,
        not(hidden),
        and(pinned, or(hidden, title.is("x"))),
        when("x", () => pinned),
        pinned.is(true).and(hidden).or(not(pinned)),
        meta.path("done"),
        coalesce(hidden, false),
        search && pinned,
      ],
    }),
  ).toEqual({
    sql: `"notes"."pinned" = $1 AND NOT ("notes"."hidden" = $2) AND ("notes"."pinned" = $3 AND ("notes"."hidden" = $4 OR "notes"."title" = $5)) AND "notes"."pinned" = $6 AND (("notes"."pinned" = $7 AND "notes"."hidden" = $8) OR NOT ("notes"."pinned" = $9)) AND (("notes"."meta" #> ARRAY[E'done'::text]) = $10::text::jsonb OR (("notes"."meta" #> ARRAY[E'done'::text]) = 'null'::jsonb AND NULL)) AND COALESCE("notes"."hidden", $11) = $12`,
    parameters: [
      true,
      true,
      true,
      true,
      "x",
      true,
      true,
      true,
      true,
      "true",
      false,
      true,
    ],
  });
  // A relation's exists() is a boolean expression too.
  expect(
    library
      .authors(({ id }) => ({ id }), { where: ({ notes }) => notes.exists() })
      .toSQL(),
  ).toEqual({
    sql: `SELECT "authors"."id" AS "id"\nFROM "authors"\nWHERE (EXISTS (SELECT 1 AS "present"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id")) = $1`,
    parameters: [true],
  });
  // The condition a column stands for is the one is(true) builds.
  expect(noteWhere({ where: ({ pinned }) => pinned })).toEqual(
    noteWhere({ where: ({ pinned }) => pinned.is(true) }),
  );
  expect(noteWhere({ where: ({ meta }) => meta.path("done") })).toEqual(
    noteWhere({ where: ({ meta }) => meta.path("done").is(true) }),
  );

  // having, a relation's quantifiers, a JOIN's ON and a prepared parameter.
  expect(
    library
      .authors(({ id }) => ({ id }), {
        where: ({ notes }) => [
          notes.some(({ pinned }) => pinned),
          notes.none(({ hidden }) => [hidden]),
          notes.every(({ pinned }) => not(pinned)),
        ],
        groupBy: ({ id }) => [id],
        having: ({ notes }, { maximum }) => maximum(notes.exists()),
      })
      .toSQL().sql,
  ).toBe(
    `SELECT "authors"."id" AS "id"\nFROM "authors"\nWHERE EXISTS (SELECT 1 AS "present"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id" AND "notes"."pinned" = $1) AND NOT EXISTS (SELECT 1 AS "present"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id" AND "notes"."hidden" = $2) AND NOT EXISTS (SELECT 1 AS "present"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id" AND (NOT ("notes"."pinned" = $3)) IS NOT TRUE)\nGROUP BY "authors"."id"\nHAVING BOOL_OR(EXISTS (SELECT 1 AS "present"\nFROM "notes"\nWHERE "authors"."id" = "notes"."author_id")) = $4`,
  );
  expect(
    library
      .authors(({ name }, { innerJoin }) => {
        const note = innerJoin(
          library.notes.as("note"),
          ({ pinned }) => pinned,
        );

        return { name, title: note.title };
      })
      .toSQL().sql,
  ).toContain(`INNER JOIN "notes" AS "note" ON ("note"."pinned" = $1)`);
  expect(
    prepare({ only: bool }, ({ only }) =>
      library.notes(({ id }) => ({ id }), {
        where: ({ pinned }) => or(not(only), pinned),
      }),
    ).toSQL({ only: false }),
  ).toEqual({
    sql: `SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE (NOT ($1::boolean = $2::boolean) OR "notes"."pinned" = $3)`,
    parameters: [false, true, true],
  });

  // What is not boolean is still no condition, and says what it is.
  expect(() =>
    library.notes(({ id }) => ({ id }), {
      where: ({ title }) => title as never,
    }),
  ).toThrow(
    'symmetria: expected a SQL predicate, such as column.is(value): "notes.title" is text, and only a boolean column or expression is a condition by itself',
  );
  expect(() => not(library.notes as never)).toThrow(
    "symmetria: expected a SQL predicate, such as column.is(value)",
  );
  expect(() =>
    library.notes(({ id }) => ({ id }), {
      where: ({ kind }) => and(kind as never),
    }),
  ).toThrow('"notes.kind" is an enum');
});

test("a write treats a boolean column as the condition is(true)", () => {
  // A real condition, alone or in a list.
  expect(
    library.notes
      .update({ code: null }, { where: ({ pinned }) => pinned })
      .toSQL(),
  ).toEqual({
    sql: `UPDATE "notes" SET "code" = $1\nWHERE "notes"."pinned" = $2`,
    parameters: [null, true],
  });
  expect(
    library.notes
      .delete()
      .where(({ pinned }) => pinned)
      .toSQL(),
  ).toEqual({
    sql: `DELETE FROM "notes"\nWHERE "notes"."pinned" = $1`,
    parameters: [true],
  });
  expect(
    library.notes.delete({ where: ({ hidden }) => [not(hidden)] }).toSQL().sql,
  ).toBe(`DELETE FROM "notes"\nWHERE (NOT ("notes"."hidden" = $1))`);

  // A NOT NULL column with its opposite covers every row, as is(true) with is(false) does.
  const every = /where\(\) leaves no condition/;

  expect(() =>
    library.notes
      .delete({ where: ({ pinned }) => or(pinned, not(pinned)) })
      .toSQL(),
  ).toThrow(every);
  expect(() =>
    library.notes
      .delete({ where: ({ pinned }) => or(pinned.is(true), pinned.is(false)) })
      .toSQL(),
  ).toThrow(every);
  expect(() =>
    library.notes
      .delete({ where: ({ pinned }) => or(pinned, pinned.is(false)) })
      .toSQL(),
  ).toThrow(every);
  // A nullable column leaves its NULL rows out, so the same filter is a condition.
  expect(
    library.notes
      .delete({ where: ({ hidden }) => or(hidden, not(hidden)) })
      .toSQL().sql,
  ).toBe(
    `DELETE FROM "notes"\nWHERE ("notes"."hidden" = $1 OR NOT ("notes"."hidden" = $2))`,
  );

  // An upsert's condition.
  expect(
    library.notes
      .insert({ title: "t", tags: [] })
      .onConflict("id")
      .doUpdate({ title: "u" }, { where: (note) => note.pinned })
      .toSQL().sql,
  ).toContain(`DO UPDATE SET "title" = $3\nWHERE "notes"."pinned" = $4`);

  // A $scope() and a condition relation take one too.
  expect(
    library
      .$scope({ notes: ({ pinned }) => pinned })
      .notes(({ id }) => ({ id }))
      .toSQL(),
  ).toEqual({
    sql: `SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE "notes"."pinned" = $1`,
    parameters: [true],
  });

  const flags = table({ id: int.auto, on: bool, label: text });
  const shelves = table({ id: int.auto, name: text }).relations(
    (_shelf, { to }) => ({ on: to(flags).many((flag) => flag.on) }),
  );

  expect(
    schema({ flags, shelves })
      .shelves(({ name, on }) => ({ name, on: on.count() }))
      .toSQL().sql,
  ).toContain(`WHERE "on"."on" = $1`);
});

test("a JavaScript operator on a column or a condition throws the method to call", () => {
  // The conversions that a log line makes too say how to print a column.
  const printing =
    " To print a column while debugging, pass it alone: console.log(column); %s and + convert it and throw this";
  const refused = (subject: string, methods: string) =>
    `symmetria: ${subject} was used with a JavaScript operator, which builds no SQL (the result would be false or the text "[object Object]"). ${methods}. (=== and ! cannot be caught and build nothing either: write is(value), isNot(value) and not(condition).)${methods.startsWith("For >") ? "" : printing}`;
  const compared =
    "For >, >=, < and <= call above(value), atLeast(value), below(value) and atMost(value); for -, * and / call minus(value), multiply(value) and divide(value)";
  const added =
    "For == call is(value); for + call plus(value) to add numbers and concat(…) to join text";
  const joined =
    "A template string or String() does not join text in SQL: call concat(…), or interpolate the column in a sql`` template";
  type Note = InferSource<typeof library.notes>;
  /** A handle as code without types reads it: a number to compare and add. */
  const js = (handle: unknown) => handle as number;
  const where = (callback: (note: Note) => unknown) => () =>
    library.notes(({ id }) => ({ id }), { where: callback as never });

  // In a read these returned false, the filter was dropped and every row
  // came back.
  expect(where((note) => js(note.id) > 10)).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => js(note.id) >= 10)).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => 10 < js(note.id))).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => js(note.id) - 1)).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => js(note.id) * 2)).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => -js(note.id))).toThrow(
    refused('"notes.id"', compared),
  );
  expect(where((note) => js(note.id) == 1)).toThrow(
    refused('"notes.id"', added),
  );
  expect(where((note) => `${js(note.title) + 1}`)).toThrow(
    refused('"notes.title"', added),
  );
  expect(where((note) => `${note.title}!`)).toThrow(
    refused('"notes.title"', joined),
  );
  expect(where((note) => String(note.title))).toThrow(
    refused('"notes.title"', joined),
  );
  // In a projection, a write's values and filter, and on an expression, a
  // relation's column and a prepared parameter.
  expect(() =>
    library.notes((note) => ({
      total: (js(note.id) + js(note.id)) as never,
    })),
  ).toThrow(refused('"notes.id"', added));
  expect(() =>
    library.notes((note) => ({
      shout: `${note.title.toUpperCase()}!` as never,
    })),
  ).toThrow(refused("this expression", joined));
  expect(where((note) => js(note.author.name) > 1)).toThrow(
    refused('"authors.name"', compared),
  );
  expect(() =>
    library.notes.delete({
      where: ((note: Note) => js(note.id) > 10) as never,
    }),
  ).toThrow(refused('"notes.id"', compared));
  expect(() =>
    library.notes.update(((note: Note) => ({
      title: `${js(note.title) + 1}`,
    })) as never),
  ).toThrow(refused('"notes.title"', added));
  expect(() =>
    prepare({ least: int }, ({ least }) =>
      library.notes(({ id }) => ({ id }), {
        where: (({ id }: Note) => js(id) > js(least)) as never,
      }),
    ),
  ).toThrow(refused('"notes.id"', compared));
  expect(() =>
    prepare({ least: int }, ({ least }) =>
      library.notes(({ id }) => ({ id }), {
        where: (() => js(least) > 1) as never,
      }),
    ),
  ).toThrow(refused('parameter "least"', compared));
  // A raw template is a column as well.
  expect(() => `${sql<string>`now()`}`).toThrow(
    refused("this expression", joined),
  );

  // A condition.
  const condition =
    "symmetria: a condition was used with a JavaScript operator, which builds no SQL. Combine conditions with and(a, b), or(a, b) and not(a), or return a list, which is AND; && and || keep one of the two conditions and drop the other";

  expect(where((note) => js(note.id.is(1)) & js(note.title.is("x")))).toThrow(
    condition,
  );
  expect(where((note) => js(note.id.is(1)) | js(note.title.is("x")))).toThrow(
    condition,
  );
  // A condition read as text is what it says, as an object was before: a
  // log line or a debugger takes it, no operator did. As a filter the text
  // is still no condition.
  library.notes(({ id }) => ({ id }), {
    where: (note) => {
      const first = note.id.is(1);

      expect(String(first)).toBe("[condition id.is(…)]");
      expect(`filter: ${note.title.startsWith("a")}`).toBe(
        "filter: [condition title.like(…)]",
      );
      // Joined with +, as a log line does: a condition has no arithmetic.
      expect("filter: " + (first as unknown as string)).toBe(
        "filter: [condition id.is(…)]",
      );

      return first;
    },
  });
  expect(where((note) => `${note.id.is(1)}`)).toThrow(
    /^symmetria: expected a SQL predicate, such as column\.is\(value\)$/,
  );

  // What reads a handle without an operator keeps working: identity,
  // collections, JSON, inspection and logging.
  library.notes((note) => {
    const { title, id } = note;
    const is = id.is(1);

    expect(title === note.title).toBe(true);
    expect(title == note.title).toBe(true);
    expect(title !== (id as unknown)).toBe(true);
    expect(new Map([[title, 1]]).get(title)).toBe(1);
    expect(new Set([title, title, id]).size).toBe(2);
    expect(new WeakSet([is]).has(is)).toBe(true);
    expect([id, title].includes(title)).toBe(true);
    expect(JSON.stringify({ title, is, order: id.asc })).toBe(
      '{"title":{},"is":{},"order":{}}',
    );
    expect(inspect(title)).toStartWith("ColumnHandle {");
    expect(inspect(is, { depth: 0 })).toStartWith("PredicateHandle {");
    expect(inspect(id.desc, { depth: 0 })).toStartWith("OrderingHandle {");
    expect(inspect({ nested: [title, is] }, { depth: 4 })).toContain(
      "ColumnHandle",
    );
    expect(Object.prototype.toString.call(title)).toBe("[object Object]");
    expect(typeof title).toBe("object");
    expect(Boolean(title) && !!is).toBe(true);
    expect(Object.keys(title)).toEqual([]);
    expect(structuredCloneable(title)).toBe(true);

    return { id };
  });

  const query = library.notes(({ id }) => ({ id }));

  expect(inspect(query)).toContain("SymmetriaQuery");
  expect(inspect(library.notes)).toContain("SymmetriaQuery");
  expect(inspect(library.notes.delete({ where: { id: 1 } }))).toContain(
    "toSQL",
  );
  expect(typeof String(query)).toBe("string");
  expect(JSON.stringify({ query })).toBe("{}");
});

test("the comparison methods of other query builders name the method a column has", () => {
  const refused = (name: string, method: string) =>
    `symmetria: "notes.id" has no ${name}(): a column compares with is, isNot, above, atLeast, below, atMost, between, in, notIn, like, ilike, startsWith, endsWith and includes, and computes with plus, minus, multiply and divide. Write column.${method}`;

  for (const [name, method] of [
    ["eq", "is(value)"],
    ["ne", "isNot(value)"],
    ["neq", "isNot(value)"],
    ["notEquals", "isNot(value)"],
    ["gt", "above(value)"],
    ["gte", "atLeast(value)"],
    ["lt", "below(value)"],
    ["lte", "atMost(value)"],
    ["isNull", "is(null)"],
    ["isNotNull", "isNot(null)"],
    ["inArray", "in([…])"],
    ["notInArray", "notIn([…])"],
    ["sub", "minus(value)"],
    ["subtract", "minus(value)"],
    ["mul", "multiply(value)"],
    ["div", "divide(value)"],
    ["lower", "toLowerCase()"],
    ["upper", "toUpperCase()"],
  ] as const) {
    expect(() =>
      library.notes(({ id }) => ({ id }), {
        where: ((note: { id: Record<string, (value: number) => never> }) =>
          note.id[name]!(1)) as never,
      }),
    ).toThrow(refused(name, method));
  }

  // `equals` and `add` are protocols of others (an equality helper calls
  // a.equals(b), a Set has add and has): a column does not answer to them.
  library.notes((note) => {
    for (const name of ["equals", "add"]) {
      expect([
        name,
        typeof (note.id as unknown as Record<string, unknown>)[name],
      ]).toEqual([name, "undefined"]);
      expect([name, name in note.id]).toEqual([name, false]);
    }

    return { id: note.id };
  });

  // On an expression and a template, too.
  expect(() =>
    library.notes((note) => ({
      value: (
        note.title.toUpperCase() as unknown as { eq: (value: string) => never }
      ).eq("A"),
    })),
  ).toThrow("symmetria: this expression has no eq()");

  // They are inherited, never the handle's own: no member list shows them,
  // and the real methods are untouched.
  library.notes((note) => {
    const handle = note.id as unknown as Record<string, unknown>;

    expect(Object.keys(handle)).toEqual([]);
    expect(Object.hasOwn(handle, "gt")).toBe(false);
    expect(
      Object.getOwnPropertyNames(Object.getPrototypeOf(handle)),
    ).not.toContain("gt");
    expect(JSON.stringify(handle)).toBe("{}");
    expect(typeof handle.above).toBe("function");
    expect(typeof handle.toString).toBe("function");

    return { id: note.id };
  });

  // between() takes its two bounds as two arguments.
  const between =
    (...bounds: unknown[]) =>
    () =>
      library.notes(({ id }) => ({ id }), {
        where: ((note: { id: { between: (...bounds: unknown[]) => never } }) =>
          note.id.between(...bounds)) as never,
      });

  expect(between([1, 5])).toThrow(
    "symmetria: between() takes two bounds, between(lower, upper), not a list: write between(1, 5); for one bound use atLeast(value) or atMost(value)",
  );
  expect(between(1)).toThrow(
    "symmetria: between() takes two bounds, between(lower, upper); for one bound use atLeast(value) or atMost(value)",
  );
  expect(between(1, undefined)).toThrow("between() takes two bounds");
  expect(between(1, 5)().toSQL()).toEqual({
    sql: `SELECT "notes"."id" AS "id"\nFROM "notes"\nWHERE "notes"."id" BETWEEN $1 AND $2`,
    parameters: [1, 5],
  });
});
