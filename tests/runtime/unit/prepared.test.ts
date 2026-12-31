import { expect, test } from "bun:test";
import {
  schema,
  table,
  one,
  many,
  prepare,
  int,
  text,
  bigint,
  numeric,
  smallint,
  jsonb,
  timestamptz,
  timestamp,
  customType,
  bool,
  date,
  doublePrecision,
  inet,
  oneOf,
  real,
  uuid,
  varchar,
  and,
  or,
  not,
  exists,
  notExists,
  sql,
  coalesce,
  dateTrunc,
  interval,
  type CompiledQuery,
  type Parameter,
} from "../../../packages/runtime/src";

type Equal<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Assert<Condition extends true> = Condition;

test("prepared factories run once and retain result inference, codecs and parameter order", async () => {
  let builds = 0;
  const calls: CompiledQuery[] = [];
  const database = schema(
    { records: { id: int, name: text, visits: bigint } },
    {
      executor: async (query) => {
        calls.push(query);

        return [
          { id: query.parameters[0], name: "Ada", visits: "9007199254740993" },
        ];
      },
    },
  );
  const lookup = prepare(
    { id: int, minimum: bigint, size: int },
    (parameters) => {
      builds++;

      return database.records(
        (records) => ({
          id: records.id,
          name: records.name,
          visits: records.visits,
        }),
        {
          where: (records) =>
            and(
              records.id.is(parameters.id),
              records.visits.above(parameters.minimum),
            ),
          limit: parameters.size,
        },
      );
    },
  );
  type Result = Assert<
    Equal<
      Awaited<ReturnType<typeof lookup.execute>>,
      { id: number; name: string; visits: bigint }[]
    >
  >;
  expect(lookup.toSQL({ id: 1, minimum: 3n, size: 10 }).parameters).toEqual([
    1,
    "3",
    10,
  ]);
  expect(await lookup.execute({ id: 2, minimum: 4n, size: 20 })).toEqual([
    { id: 2, name: "Ada", visits: 9007199254740993n },
  ]);
  await lookup.execute({ id: 3, minimum: 5n, size: 30 });
  expect(calls[0]?.sql).toBe(calls[1]?.sql);
  expect(calls[1]?.parameters).toEqual([3, "5", 30]);
  expect(builds).toBe(1);
  expect(() => lookup.toSQL({ id: 1, minimum: 0n, size: -1 })).toThrow(
    /nonnegative/,
  );
  expect(() => lookup.toSQL({ id: 1, minimum: 0n } as never)).toThrow(
    /exactly/,
  );
  expect(() =>
    lookup.toSQL({ id: 1, minimum: 0n, size: 1, extra: 2 } as never),
  ).toThrow(/exactly/);
  expect(() =>
    lookup.toSQL({ id: undefined, minimum: 0n, size: 1 } as never),
  ).toThrow(/undefined/);
  expect(() =>
    lookup.toSQL({ id: null, minimum: 0n, size: 1 } as never),
  ).toThrow(/null/);
});

test("a repeated parameter keeps separate encodings for different columns", () => {
  const prefix = (tag: string) =>
    customType<string>("text", {
      encode: (name) => `${tag}:${name}`,
      decode: String,
    });
  const db = schema({
    users: {
      id: int,
      first: prefix("a"),
      second: prefix("b"),
      words: text.array,
    },
  });
  const change = prepare({ label: text, words: text.array }, (p) =>
    db.users
      .update({ first: p.label, second: p.label, words: p.words })
      .where((row) => row.words.contains(p.words)),
  );
  let calls = 0;
  const words = Object.defineProperty(["one"], 0, {
    get: () => String(++calls),
  });
  expect(change.toSQL({ label: "ok", words }).parameters).toEqual([
    "a:ok",
    "b:ok",
    ["1"],
    ["1"],
  ]);
  expect(calls).toBe(1);
});

test("prepared mutations encode JSON, Dates and custom values without retaining caller objects", async () => {
  const amount = customType<{ cents: bigint }>("bigint", {
    encode: (value) => value.cents.toString(),
    decode: (value) => ({ cents: BigInt(String(value)) }),
  });
  const calls: CompiledQuery[] = [];
  const database = schema(
    {
      records: {
        id: int.auto,
        details: jsonb<{ tags: string[] }>(),
        createdAt: timestamptz,
        amount,
      },
    },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [{ id: 1, amount: "123" }], affectedRows: 1 };
      },
    },
  );
  const insert = prepare(
    { details: jsonb<{ tags: string[] }>(), createdAt: timestamptz, amount },
    (parameters) =>
      database.records
        .insert(parameters)
        .returning((records) => [records.id, records.amount]),
  );
  const values = {
    details: { tags: ["sql"] },
    createdAt: new Date("2026-01-01"),
    amount: { cents: 123n },
  };
  const compiled = insert.toSQL(values);
  expect(compiled.sql).toContain("::text::jsonb");
  expect(compiled.parameters).toEqual([
    '{"tags":["sql"]}',
    "2026-01-01T00:00:00.000Z",
    "123",
  ]);
  values.details.tags.push("bun");
  values.createdAt.setUTCFullYear(2027);
  expect(compiled.parameters[0]).toBe('{"tags":["sql"]}');
  expect(compiled.parameters[1]).toBe("2026-01-01T00:00:00.000Z");
  expect(await insert.execute(values)).toEqual({
    id: 1,
    amount: { cents: 123n },
  });
  const remove = prepare({ id: int }, (parameters) =>
    database.records.delete().where((records) => records.id.is(parameters.id)),
  );
  type Removed = Assert<
    Equal<Awaited<ReturnType<typeof remove.execute>>, { affectedRows: number }>
  >;
  expect(await remove.execute({ id: 1 })).toEqual({ affectedRows: 1 });
});

test("separate declarations of a timestamp or float array share a parameter value", () => {
  const db = schema({
    events: {
      id: int,
      a: timestamptz,
      b: timestamptz,
      xs: doublePrecision.array,
      ys: doublePrecision.array,
    },
  });
  const write = prepare(
    { time: timestamptz, values: doublePrecision.array },
    (p) =>
      db.events.insert({
        id: 1,
        a: p.time,
        b: p.time,
        xs: p.values,
        ys: p.values,
      }),
  );
  let dates = 0;
  let numbers = 0;
  class Stamp extends Date {
    override toISOString() {
      return new Date(1000 * ++dates).toISOString();
    }
  }
  const input = {
    time: new Stamp(0),
    values: Object.defineProperty([0], 0, { get: () => ++numbers }),
  };
  const iso = new Date(1000).toISOString();
  expect(write.toSQL(input).parameters).toEqual([1, iso, iso, [1], [1]]);
  expect([dates, numbers]).toEqual([1, 1]);
});

test("static prepared queries return detached parameters and use their original executor", async () => {
  const database = schema(
    { records: { id: int, name: text } },
    { executor: async () => [{ id: 1 }] },
  );
  const prepared = database
    .records((records) => ({ id: records.id }), {
      where: (records) => records.name.is("Ada"),
    })
    .prepare();
  const compiled = prepared.toSQL();
  compiled.parameters[0] = "modified";
  expect(prepared.toSQL().parameters).toEqual(["Ada"]);
  expect(await prepared.execute()).toEqual([{ id: 1 }]);
});

test("a parameter tested for null on its own is written with its type", () => {
  const database = schema({
    records: { id: int, name: text.nullable, state: oneOf("new", "done") },
  });
  const optional = prepare(
    {
      id: int.nullable,
      name: varchar(5).nullable,
      price: numeric(10, 2).nullable,
      state: oneOf("new", "done").nullable,
      meta: jsonb<unknown>().nullable,
    },
    (p) =>
      database.records((record) => ({ id: record.id }), {
        where: (record) => [
          or(p.id.is(null), record.id.is(p.id)),
          p.name.isNot(null),
          p.price.is(null),
          p.state.is(null),
          p.meta.is(null),
        ],
      }),
  );

  // Alone, `$1 IS NULL` gives PostgreSQL nothing to take the type from. The
  // type is named without its length or scale, an enum is read as text, and
  // jsonb keeps the cast it is bound with (JSON null counts as NULL there).
  expect(
    optional
      .toSQL({ id: null, name: "Ada", price: null, state: null, meta: null })
      .sql.split("\nWHERE ")[1],
  ).toBe(
    `(($1)::integer IS NULL OR (CASE WHEN ($2)::integer IS NULL THEN "records"."id" IS NULL ELSE "records"."id" = $2 END)) AND ($3)::varchar IS NOT NULL AND ($4)::numeric IS NULL AND ($5)::text IS NULL AND (NULLIF($6::text::jsonb, 'null'::jsonb)) IS NULL`,
  );
});

test("a parameter inside an expression is written with its declared type", () => {
  const database = schema({
    records: { id: int, at: timestamptz, day: date, price: numeric(10, 2) },
  });
  const typed = prepare(
    {
      big: bigint,
      id: int,
      at: timestamptz,
      day: date,
      n: int.nullable,
      name: text.nullable,
      span: interval,
      price: numeric(10, 2),
    },
    (p) =>
      database.records(
        (record) => ({
          sum: record.id.plus(p.big),
          next: p.id.plus(1),
          n: coalesce(p.n, 0),
          name: coalesce(p.name, "x"),
          cost: record.price.plus(p.price),
          later: record.at.plus(p.span),
          raw: sql<number>`${p.id} + 1`,
        }),
        {
          where: (record) => [
            record.at.atLeast(dateTrunc("day", p.at)),
            record.at.below(p.at.plus("1 day")),
            record.day.below(p.day.plus("1 month")),
            p.id.in([record.id, 7]),
            p.id.in([1, 2]),
            record.id.is(p.id),
            record.id.in([p.id, 3]),
          ],
        },
      ),
  );
  const { sql: written } = typed.toSQL({
    big: 1n,
    id: 1,
    at: new Date(0),
    day: "2024-01-01",
    n: null,
    name: null,
    span: "1 day",
    price: "1.00",
  });

  // An operand of arithmetic, an argument of a function the library writes,
  // a value of COALESCE and the value searched for in a list with a column:
  // bare, PostgreSQL took the type from the neighbour (a bigint beside an
  // integer column was out of range for integer) or found none (`$1 + $2`,
  // `date_trunc(unknown, unknown)`). The type has no length or scale. Text
  // stays untyped, and so does a hand-written template. A number beside a
  // number as wide (a numeric beside a numeric column) stays bare too: the
  // column's type is the one it has.
  expect(written.split("\nFROM ")[0]).toBe(
    `SELECT ("records"."id" + $1::bigint) AS "sum", ($2::integer + $3) AS "next", COALESCE($4::integer, $5) AS "n", COALESCE($6, $7) AS "name", ("records"."price" + $8) AS "cost", ("records"."at" + $9::interval) AS "later", $10 + 1 AS "raw"`,
  );
  // Beside a column in a comparison the parameter stays bare: the column
  // says what it is, and an index on it is used whatever was declared.
  expect(written.split("\nWHERE ")[1]).toBe(
    `"records"."at" >= (date_trunc('day', $11::timestamptz)) AND "records"."at" < ($12::timestamptz + $13::text::interval) AND "records"."day" < ($14::date + $15::text::interval)::date AND $16::integer IN ("records"."id", $17) AND $18::integer IN ($19::integer, $20::integer) AND "records"."id" = $21 AND "records"."id" IN ($22, $23)`,
  );
});

test("a time parameter that is moved or cut is converted at UTC beside a column of the other time type", () => {
  const database = schema({
    events: { id: int, plain: timestamp, zoned: timestamptz },
  });
  const around = prepare({ at: timestamptz, wall: timestamp }, (p) =>
    database.events((event) => ({ id: event.id }), {
      where: (event) => [
        event.plain.below(p.at.plus("1 hour")),
        event.zoned.below(p.wall.plus("1 hour")),
        event.zoned.atLeast(dateTrunc("day", p.wall)),
        event.plain.atLeast(dateTrunc("day", p.at, { timeZone: "UTC" })),
        // Of its own type, alone beside a column, and a day cut from a
        // timestamptz in the session's zone: as written.
        event.zoned.below(p.at.plus("1 hour")),
        event.plain.below(p.at),
        event.plain.atLeast(dateTrunc("day", p.at)),
      ],
    }),
  );

  expect(
    around
      .toSQL({ at: new Date(0), wall: new Date(0) })
      .sql.split("\nWHERE ")[1],
  ).toBe(
    `"events"."plain" < timezone('UTC', ($1::timestamptz + $2::text::interval)) AND "events"."zoned" < timezone('UTC', ($3::timestamp + $4::text::interval)) AND "events"."zoned" >= timezone('UTC', (date_trunc('day', $5::timestamp))) AND "events"."plain" >= timezone('UTC', (date_trunc('day', $6::timestamptz, $7::text))) AND "events"."zoned" < ($8::timestamptz + $9::text::interval) AND "events"."plain" < $10 AND "events"."plain" >= (date_trunc('day', $11::timestamptz))`,
  );
});

test("a parameter stays bare beside a value of another kind than its declared type", () => {
  const database = schema({
    records: {
      id: int,
      code: text,
      note: text.nullable,
      day: date,
      meta: jsonb<{ n?: number }>(),
    },
  });
  const mixed = prepare(
    {
      ip: inet,
      token: uuid,
      n: numeric(10, 2),
      id: int,
      big: bigint,
      at: timestamptz,
    },
    // Some of these pairs the types refuse; plain JavaScript writes them.
    (p: any) =>
      (database as any).records(
        (record: any) => ({
          swapped: record.code.replaceAll(p.ip, "#"),
          joined: record.code.concat("|", p.ip),
          first: coalesce(p.ip, record.code),
          number: coalesce(record.note, p.n),
          wide: coalesce(record.id, p.big),
        }),
        {
          where: (record: any) => [
            record.code.is(p.ip),
            p.token.in([record.code]),
            p.n.notIn([record.code]),
            p.id.in([record.meta.path("n")]),
            p.at.in([record.day]),
            p.big.in([record.id]),
            p.big.in(database.records((other) => ({ id: other.id })) as never),
            p.token.in(
              database.records((other) => ({ code: other.code })) as never,
            ),
          ],
        },
      ),
  );
  const { sql: written } = mixed.toSQL({
    ip: "10.0.0.1",
    token: "6f9619ff-8b86-d011-b42d-00c04fc964ff",
    n: "1.00",
    id: 1,
    big: 1n,
    at: new Date(0),
  });

  // Beside a text column the parameter is that text, as PostgreSQL reads a
  // bare one: with its own type `replace(text, inet, …)` and
  // `COALESCE(text, numeric)` would not run, and an address compared as
  // text would be spelled `10.0.0.1/32`. Among the values of a COALESCE it
  // keeps its type only beside one of exactly that type: PostgreSQL gives
  // the COALESCE the widest type, which would change what the column itself
  // gives back. Searched for in a list, a number beside a number keeps its
  // own type, so a bigint is not read as the integer column.
  expect(written.split("\nFROM ")[0]).toBe(
    `SELECT replace("records"."code", $1, $2) AS "swapped", ("records"."code" || $3 || $4) AS "joined", COALESCE($5, "records"."code") AS "first", COALESCE("records"."note", $6) AS "number", COALESCE("records"."id", $7) AS "wide"`,
  );
  expect(written.split("\nWHERE ")[1]).toBe(
    `"records"."code" = (($8)::text) AND $9 IN ("records"."code") AND $10 NOT IN ("records"."code") AND $11 IN (("records"."meta" #> ARRAY[E'n'::text])) AND $12 IN ("records"."day") AND $13::bigint IN ("records"."id") AND $14::bigint IN (SELECT "records_2"."id" AS "id"\nFROM "records" AS "records_2") AND (($15)::text) IN (SELECT "records_2"."code" AS "code"\nFROM "records" AS "records_2")`,
  );
});

test("a number parameter in arithmetic has its type only where it is a wider whole number than the other operand", () => {
  const database = schema({
    records: {
      id: int,
      small: smallint,
      big: bigint,
      ratio: doublePrecision,
      price: numeric(10, 2),
    },
  });
  const sums = prepare(
    {
      small: smallint,
      whole: int,
      big: bigint,
      exact: numeric,
      real: doublePrecision,
    },
    (p: any) =>
      (database as any).records((record: any) => ({
        // No wider than the column: bare, and read as the column. Typed,
        // `smallint * $1::smallint` overflowed where a driver that sends an
        // integer did not.
        same: record.small.multiply(p.small),
        long: record.big.plus(p.whole),
        // Wider than the column: typed, or PostgreSQL reads it as the column
        // and a value the declared type holds is out of range.
        wide: record.id.plus(p.big),
        widened: record.small.plus(p.whole),
        // Another kind of number: the cast that makes the two one type says
        // what the parameter is, and a fraction given for a whole number
        // beside a double precision column is still that fraction.
        fraction: record.ratio.plus(p.whole),
        cents: record.price.plus(p.whole),
        decimal: record.id.plus(p.exact),
        float: record.big.plus(p.real),
        // Nothing beside it that says a type: typed.
        alone: p.small.plus(p.whole),
        literal: p.small.multiply(2),
      })),
  );

  expect(
    sums
      .toSQL({ small: 1, whole: 1, big: 1n, exact: "1", real: 1 })
      .sql.split("\nFROM ")[0],
  ).toBe(
    `SELECT ("records"."small" * $1) AS "same", ("records"."big" + $2) AS "long", ("records"."id" + $3::bigint) AS "wide", ("records"."small" + $4::integer) AS "widened", ("records"."ratio" + (($5)::double precision)) AS "fraction", ("records"."price" + (($6)::numeric)) AS "cents", ((("records"."id")::numeric) + $7) AS "decimal", ((("records"."big")::double precision) + $8) AS "float", ($9::smallint + $10::integer) AS "alone", ($11 * $12::text::integer) AS "literal"`,
  );
});

test("a COALESCE of parameters is read beside what it is compared with or written into", () => {
  const database = schema({
    records: {
      id: int.auto,
      code: text,
      note: text.nullable,
      score: doublePrecision,
      seen: timestamptz,
    },
  });
  const filtered = prepare(
    {
      a: int.nullable,
      b: int,
      ip: inet.nullable,
      other: inet,
      at: timestamp.nullable,
      then: timestamp,
    },
    (p: any) =>
      (database as any).records(
        (record: any) => ({
          // By itself it has the declared type.
          alone: coalesce(p.a, p.b),
          // Inside another COALESCE it is one of its values.
          nested: coalesce(record.note, coalesce(p.a, p.b)),
          numbers: coalesce(record.id, coalesce(p.a, p.b)),
        }),
        {
          where: (record: any) => [
            // Beside a text column it is that text, as a bare parameter is.
            record.code.is(coalesce(p.a, p.b)),
            coalesce(p.a, p.b).is(record.code),
            record.code.in([coalesce(p.a, p.b)]),
            record.code.between(coalesce(p.a, p.b), "z"),
            record.code.is(coalesce(p.ip, p.other)),
            // Beside a column of its own type, or another number, typed:
            // bare it would be a text, and `integer <= text` does not run.
            record.id.atMost(coalesce(p.a, p.b)),
            record.score.atLeast(coalesce(p.a, 0)),
            // A timestamp meets a timestamptz at UTC. Bare, COALESCE
            // would give back text, which PostgreSQL cannot compare here.
            record.seen.below(coalesce(p.at, p.then)),
          ],
        },
      ),
  );
  const values = {
    a: null,
    b: 1,
    ip: null,
    other: "10.0.0.1",
    at: null,
    then: new Date(0),
  };
  const { sql: written } = filtered.toSQL(values);

  expect(written.split("\nFROM ")[0]).toBe(
    `SELECT COALESCE($1::integer, $2::integer) AS "alone", COALESCE("records"."note", COALESCE($3, $4)) AS "nested", COALESCE("records"."id", COALESCE($5::integer, $6::integer)) AS "numbers"`,
  );
  expect(written.split("\nWHERE ")[1]).toBe(
    `"records"."code" = COALESCE($7, $8) AND COALESCE($9, $10) = "records"."code" AND "records"."code" IN (COALESCE($11, $12)) AND "records"."code" BETWEEN COALESCE($13, $14) AND $15 AND "records"."code" = ((COALESCE($16, $17))::text) AND "records"."id" <= COALESCE($18::integer, $19::integer) AND "records"."score" >= COALESCE($20::integer, $21) AND "records"."seen" < timezone('UTC', COALESCE($22::timestamp, $23::timestamp))`,
  );

  const write = prepare(
    { ip: inet.nullable, other: inet, a: int.nullable, b: int },
    (p: any) =>
      (database as any).records
        .update({
          // An address written into a text column is the text given, not the
          // type's own spelling of it (`10.0.0.1/32`).
          note: coalesce(p.ip, p.other),
          score: coalesce(p.a, p.b),
        })
        .where((record: any) => record.id.is(p.b)),
  );

  expect(write.toSQL({ ip: null, other: "10.0.0.1", a: null, b: 1 }).sql).toBe(
    `UPDATE "records" SET "note" = COALESCE($1, $2), "score" = COALESCE($3::integer, $4::integer)\nWHERE "records"."id" = $5`,
  );
});

test("a number beside a text parameter in a list stays a number", () => {
  const database = schema({ records: { id: int, count: int } });
  // The types refuse it; plain JavaScript writes it. The parameter is bare
  // and takes its type from the columns of the list, which the literal must
  // keep meeting: as the text "12" Bun.SQL sent it with a text type, and
  // PostgreSQL found two types for one parameter.
  const listed = prepare({ label: text }, (p: any) =>
    (database as any).records((record: any) => ({ id: record.id }), {
      where: (record: any) => p.label.in([record.id, record.count, 12]),
    }),
  );

  expect(listed.toSQL({ label: "5" }).parameters).toEqual(["5", 12]);
});

test("prepared subqueries share parameter numbering and reject escaped scopes", () => {
  const database = schema({ records: { id: int, name: text.nullable } });
  const lookup = prepare({ minimum: int, name: text.nullable }, (parameters) =>
    database.records(
      (records) => ({
        id: records.id,
        label: sql<string | null>`${parameters.name}`.as("label"),
      }),
      {
        where: (records) =>
          records.id.in(
            database.records.as("nested")(
              (nested) => ({
                id: nested.id,
              }),
              { where: (nested) => nested.id.above(parameters.minimum) },
            ),
          ),
      },
    ),
  );
  expect(lookup.toSQL({ minimum: 5, name: null }).parameters).toEqual([
    null,
    5,
  ]);
  let escaped: Parameter<number>;
  prepare({ id: int }, (parameters) => {
    escaped = parameters.id;

    return database.records(
      (records) => ({
        id: records.id,
      }),
      { where: (records) => records.id.is(parameters.id) },
    );
  });
  expect(() =>
    prepare({ id: int }, () =>
      database.records(
        (records) => ({
          id: records.id,
        }),
        { where: (records) => records.id.is(escaped) },
      ),
    ),
  ).toThrow(/another prepare/);
  expect(() =>
    database
      .records(
        (records) => ({
          id: records.id,
        }),
        { where: (records) => records.id.is(escaped) },
      )
      .toSQL(),
  ).toThrow(/bind parameter/);
});

test("a prepared lookup by key refuses a parameter that may be null", () => {
  const database = schema({
    users: { id: int.auto, name: text, email: text.unique.nullable },
  });

  // Bound to null it would compare as IS NULL and reach every NULL key.
  expect(() =>
    prepare({ email: text.nullable }, (p) =>
      database.users.by.email(p.email as never).delete(),
    ),
  ).toThrow('unique key "email" cannot be a nullable parameter (email)');
  expect(() =>
    prepare({ id: int.nullable }, (p) =>
      database.users.byId(p.id as never).update({ name: "x" }),
    ),
  ).toThrow('primary key "id" cannot be a nullable parameter (id)');
  expect(() =>
    prepare({ email: text }, (p) => database.users.by.email(p.email).delete()),
  ).not.toThrow();
});

test("a prepared write refuses the values that make its filter hold for every row", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    {
      users: { id: int.auto, name: text },
      posts: ({ users }) => ({
        id: int.auto,
        author: users,
        tags: text.array,
        editorId: int.nullable,
      }),
    },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  const refusal = "where() leaves no condition";

  // Bound to null, isNot(p) of a NOT NULL column is isNot(null).
  const others = prepare({ author: int.nullable }, (p) =>
    database.posts.delete().where((post) => post.authorId.isNot(p.author)),
  );
  await expect(others({ author: null })).rejects.toThrow(refusal);
  expect(() => others.toSQL({ author: null })).toThrow(refusal);
  expect(await others({ author: 2 })).toEqual({ affectedRows: 0 });

  const distinct = prepare({ author: int.nullable }, (p) =>
    database.posts
      .update({ tags: [] })
      .where((post) => post.authorId.isDistinctFrom(p.author)),
  );
  await expect(distinct({ author: null })).rejects.toThrow(refusal);
  // A NULL column is a condition either way.
  const edited = prepare({ editor: int.nullable }, (p) =>
    database.posts.delete().where((post) => post.editorId.isNot(p.editor)),
  );
  expect(await edited({ editor: null })).toEqual({ affectedRows: 0 });

  // Values every count passes, a LIMIT of 0, an empty list to contain.
  for (const [write, refused, accepted] of [
    [
      prepare({ n: int }, (p) =>
        database.users
          .delete()
          .where((user) => user.posts.count().atLeast(p.n)),
      ),
      { n: 0 },
      { n: 1 },
    ],
    [
      prepare({ n: int }, (p) =>
        database.users.delete().where((user) => user.posts.count().isNot(p.n)),
      ),
      { n: -1 },
      { n: 0 },
    ],
    [
      prepare({ n: int }, (p) =>
        database.users.delete().where((user) =>
          user
            .posts({ where: (post) => post.id.in([]) })
            .count()
            .is(p.n),
        ),
      ),
      { n: 0 },
      { n: 1 },
    ],
    [
      prepare({ n: int }, (p) =>
        database.users.update({ name: "x" }).where((user) =>
          user.id.notIn(
            database.posts((post) => ({ id: post.authorId }), {
              limit: p.n,
            }),
          ),
        ),
      ),
      { n: 0 },
      { n: 1 },
    ],
    [
      prepare({ tags: text.array }, (p) =>
        database.posts.delete().where((post) => post.tags.contains(p.tags)),
      ),
      { tags: [] },
      { tags: ["a"] },
    ],
  ] as const) {
    const run = write as (values: object) => Promise<unknown>;

    await expect(run(refused)).rejects.toThrow(refusal);
    expect(await run(accepted)).toEqual({ affectedRows: 0 });
  }

  // Another condition or all() makes the same values a filter.
  const keyed = prepare({ author: int.nullable }, (p) =>
    database.posts
      .delete()
      .where((post) => post.id.is(1))
      .where((post) => post.authorId.isNot(p.author)),
  );
  const everything = prepare({ author: int.nullable }, (p) =>
    database.posts
      .delete()
      .where((post) => post.authorId.isNot(p.author))
      .all(),
  );
  expect(await keyed({ author: null })).toEqual({ affectedRows: 0 });
  expect(await everything({ author: null })).toEqual({ affectedRows: 0 });
  // Refused values never reach the executor.
  expect(calls.map((call) => call.sql)).toHaveLength(9);
  // An emptied contains() says what it would match, as the literal does.
  const tagged = prepare({ tags: text.array }, (p) =>
    database.posts.delete().where((post) => post.tags.contains(p.tags)),
  );
  await expect(tagged({ tags: [] })).rejects.toThrow(
    "contains() of an empty list or object matches every row that holds a value",
  );
});

test("a prepared write compares parameters by the values they bind: a condition and its opposite in two parameters is refused", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    { items: { id: int.auto, active: bool, status: text, name: text } },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  const refusal = "where() leaves no condition";

  for (const [write, refused, accepted] of [
    [
      prepare({ a: bool, b: bool }, (p) =>
        database.items
          .delete()
          .where((item) => or(item.active.is(p.a), item.active.is(p.b))),
      ),
      { a: true, b: false },
      { a: true, b: true },
    ],
    [
      prepare({ a: text, b: text }, (p) =>
        database.items
          .delete()
          .where((item) => or(item.status.is(p.a), item.status.isNot(p.b))),
      ),
      { a: "open", b: "open" },
      { a: "open", b: "done" },
    ],
    [
      prepare({ a: int, b: int }, (p) =>
        database.items
          .update({ name: "x" })
          .where((item) => or(item.id.below(p.a), item.id.atLeast(p.b))),
      ),
      { a: 3, b: 2 },
      { a: 2, b: 3 },
    ],
    [
      prepare({ a: int, b: int }, (p) =>
        database.items
          .delete()
          .where((item) => not(and(item.id.is(p.a), item.id.isNot(p.b)))),
      ),
      { a: 1, b: 1 },
      { a: 1, b: 2 },
    ],
    // A pattern of only % matches every name.
    [
      prepare({ pattern: text }, (p) =>
        database.items.delete().where((item) => item.name.like(p.pattern)),
      ),
      { pattern: "%" },
      { pattern: "a%" },
    ],
  ] as const) {
    const run = write as (values: object) => Promise<unknown>;

    await expect(run(refused)).rejects.toThrow(refusal);
    expect(await run(accepted)).toEqual({ affectedRows: 0 });
  }

  expect(calls).toHaveLength(5);

  // JSON null bound to a parameter that may not be null is isDistinctFrom(null),
  // and so is SQL NULL bound to one that may; a range the values decide.
  const docs = schema(
    { docs: { id: int.auto, meta: jsonb<unknown>() } },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  ).docs;

  for (const [write, refused, accepted] of [
    [
      prepare({ p: jsonb<unknown>() }, (p) =>
        docs
          .delete()
          .where((doc) => or(doc.meta.isDistinctFrom(p.p), doc.meta.is(null))),
      ),
      { p: null },
      { p: 5 },
    ],
    [
      prepare({ p: jsonb<unknown>().nullable }, (p) =>
        docs
          .delete()
          .where((doc) => or(doc.meta.is(null), doc.meta.isDistinctFrom(p.p))),
      ),
      { p: null },
      { p: 5 },
    ],
    [
      prepare({ p: int }, (p) =>
        docs
          .delete()
          .where((doc) =>
            or(doc.id.below(5), and(doc.id.atLeast(p.p), doc.id.atLeast(4))),
          ),
      ),
      { p: 5 },
      { p: 6 },
    ],
    [
      prepare({ p: int }, (p) =>
        docs
          .delete()
          .where((doc) =>
            or(doc.id.below(3), doc.id.between(3, p.p), doc.id.above(5)),
          ),
      ),
      { p: 5 },
      { p: 4 },
    ],
  ] as const) {
    const run = write as (values: object) => Promise<unknown>;

    await expect(run(refused)).rejects.toThrow(refusal);
    expect(await run(accepted)).toEqual({ affectedRows: 0 });
  }

  const distinct = prepare({ p: jsonb<unknown>() }, (p) =>
    docs.delete().where((doc) => doc.meta.isDistinctFrom(p.p)),
  );

  expect(
    (distinct as unknown as { toSQL: (values: object) => CompiledQuery }).toSQL(
      { p: null },
    ).sql,
  ).toContain(
    `NULLIF("docs"."meta", 'null'::jsonb) IS DISTINCT FROM NULLIF($1::text::jsonb, 'null'::jsonb)`,
  );
  // A column compared with a parameter no other part tests is a condition
  // whatever it binds.
  const keyed = prepare({ id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(item.name.is("x"), item.id.is(p.id))),
  );
  expect(await keyed({ id: 1 })).toEqual({ affectedRows: 0 });
});

test("a prepared write compares two texts as texts and whole numbers with all their digits", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    {
      items: {
        id: int.auto,
        name: text,
        big: bigint,
        price: numeric(10, 2),
      },
    },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  const refusal = "where() leaves no condition";
  const byMode = prepare({ mode: text, id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(p.mode.is("1"), item.id.is(p.id))),
  );
  const notMode = prepare({ mode: text, id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(p.mode.isNot("1"), item.id.is(p.id))),
  );
  const belowMode = prepare({ mode: text, id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(p.mode.below("2"), item.id.is(p.id))),
  );
  const byBig = prepare({ after: bigint, id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(p.after.is(9007199254740992n), item.id.is(p.id))),
  );
  const notBig = prepare({ after: bigint, id: int }, (p) =>
    database.items
      .delete()
      .where((item) =>
        or(p.after.isNot(1234567890123456789n), item.id.is(p.id)),
      ),
  );
  const byPrice = prepare({ price: numeric(10, 2), id: int }, (p) =>
    database.items
      .delete()
      .where((item) => or(p.price.is("5.00"), item.id.is(p.id))),
  );

  // The same text is the same value; texts that only look like one number
  // ("01", "1.0") are other texts, and the filter then depends on the row.
  await expect(byMode({ mode: "1", id: 7 })).rejects.toThrow(refusal);
  await expect(byMode({ mode: "on", id: 7 })).resolves.toBeDefined();
  await expect(byMode({ mode: "01", id: 7 })).resolves.toBeDefined();
  await expect(byMode({ mode: "1.0", id: 7 })).resolves.toBeDefined();
  await expect(notMode({ mode: "1", id: 7 })).resolves.toBeDefined();
  // Two different texts are different values, so isNot() of one holds for
  // every row; their order is the collation's, but for digits of one length.
  await expect(notMode({ mode: "2", id: 7 })).rejects.toThrow(refusal);
  await expect(notMode({ mode: "on", id: 7 })).rejects.toThrow(refusal);
  await expect(belowMode({ mode: "1", id: 7 })).rejects.toThrow(refusal);
  await expect(belowMode({ mode: "10", id: 7 })).resolves.toBeDefined();
  await expect(belowMode({ mode: "a", id: 7 })).resolves.toBeDefined();
  // Whole numbers past 2^53 differ in their last digit.
  await expect(byBig({ after: 9007199254740992n, id: 7 })).rejects.toThrow(
    refusal,
  );
  await expect(
    byBig({ after: 9007199254740993n, id: 7 }),
  ).resolves.toBeDefined();
  await expect(notBig({ after: 1234567890123456790n, id: 7 })).rejects.toThrow(
    refusal,
  );
  await expect(
    notBig({ after: 1234567890123456789n, id: 7 }),
  ).resolves.toBeDefined();
  // A numeric is one number however it is written, with all its digits.
  await expect(byPrice({ price: "5", id: 7 })).rejects.toThrow(refusal);
  await expect(byPrice({ price: "6", id: 7 })).resolves.toBeDefined();
  await expect(
    byPrice({ price: "5.0000000000000000001", id: 7 }),
  ).resolves.toBeDefined();
  expect(calls).toHaveLength(10);
});

test("a prepared write compares two bound values as the statement sends them", async () => {
  const database = schema(
    { items: { id: int.auto, name: text } },
    { executor: async () => ({ rows: [], affectedRows: 0 }) },
  );
  const refusal = "where() leaves no condition";
  type P = Record<string, any>;
  const refused = async (
    parameters: Record<string, unknown>,
    condition: (p: P) => unknown,
    values: Record<string, unknown>,
  ) => {
    const write = prepare({ ...parameters, id: int } as never, (p: P) =>
      database.items
        .delete()
        .where((item) => or(condition(p) as never, item.id.is(p.id))),
    ) as unknown as (values: Record<string, unknown>) => Promise<unknown>;

    try {
      await write({ ...values, id: 7 });

      return false;
    } catch (error) {
      expect(String(error)).toContain(refusal);

      return true;
    }
  };
  const level = oneOf("1", "2", "10");
  // Types named alone, past the types, which ask for a codec.
  const named = customType as (type: string) => ReturnType<typeof customType>;
  const money = named("money");
  const insensitive = named("citext");

  // Sent without a type (an enum, a customType(), citext), two values are
  // compared as the texts they are: another text is another value, also
  // where the type itself would call them one.
  for (const [parameters, condition, values, expected] of [
    [{ v: level }, (p: P) => p.v.isNot("2"), { v: "1" }, true],
    [{ v: level }, (p: P) => p.v.isNot("2"), { v: "2" }, false],
    [{ v: level }, (p: P) => p.v.notIn(["2", "10"]), { v: "1" }, true],
    [{ v: level }, (p: P) => p.v.isDistinctFrom("2"), { v: "10" }, true],
    // The order of two labels is the type's.
    [{ v: level }, (p: P) => p.v.below("2"), { v: "10" }, false],
    [{ v: money }, (p: P) => p.v.isNot("2.00"), { v: "1.00" }, true],
    [{ v: money }, (p: P) => p.v.isNot("1.00"), { v: "1.0" }, true],
    [{ v: money }, (p: P) => p.v.is("1.00"), { v: "1.0" }, false],
    [{ v: insensitive }, (p: P) => p.v.isNot("a"), { v: "A" }, true],
    // A text and a number are sent differently by the two drivers.
    [{ v: money }, (p: P) => p.v.isNot(2 as never), { v: "1.00" }, false],
    // With a parameter that may be null the statement names a built-in
    // type first: a money is then compared as money, where "1.0" is "1.00".
    [
      { v: money, w: money.nullable },
      (p: P) => p.v.isNot(p.w),
      { v: "1.0", w: "1.00" },
      false,
    ],
    [
      { v: level, w: level.nullable },
      (p: P) => p.v.isNot(p.w),
      { v: "1", w: "2" },
      true,
    ],
    // Half a character is sent as a replacement character: two such texts
    // may be one text for PostgreSQL.
    [
      { v: text },
      (p: P) => p.v.isNot("note \ud83e"),
      { v: "note \ud83d" },
      false,
    ],
    [{ v: text }, (p: P) => p.v.isNot("note b"), { v: "note a" }, true],
    // A real holds about seven digits; a double all of them.
    [{ v: real }, (p: P) => p.v.isNot(0.1), { v: 0.10000000001 }, false],
    [{ v: real }, (p: P) => p.v.is(0.1), { v: 0.10000000001 }, true],
    [{ v: real }, (p: P) => p.v.below(16777217), { v: 16777216 }, false],
    [
      { v: doublePrecision },
      (p: P) => p.v.isNot(0.1),
      { v: 0.10000000001 },
      true,
    ],
    // A text cut inside a character is the text PostgreSQL receives: another
    // text than "off", and the same text as one cut inside another character.
    [{ v: text }, (p: P) => p.v.isNot("off"), { v: "note \ud83d" }, true],
    [
      { v: text, w: text },
      (p: P) => p.v.is(p.w),
      { v: "note \ud83d", w: "note \ud83e" },
      true,
    ],
    // Whole numbers are compared as numbers, which the statement now says.
    [{ v: int }, (p: P) => p.v.below(20), { v: 100 }, false],
    [{ v: int }, (p: P) => p.v.below(20), { v: 9 }, true],
    // Two parameters of different types are compared in the type of the
    // first, as the statement writes them: these two are one real and two
    // integers, and a uuid in capitals is the same uuid, which a text is not.
    [
      { v: int, w: real },
      (p: P) => p.v.is(p.w),
      { v: 16777217, w: 16777216 },
      false,
    ],
    [
      { v: int, w: real },
      (p: P) => p.v.isNot(p.w),
      { v: 16777217, w: 16777216 },
      true,
    ],
    [
      { v: doublePrecision, w: real },
      (p: P) => p.v.is(p.w),
      { v: 0.3, w: 0.30000001 },
      false,
    ],
    [
      { v: uuid, w: text },
      (p: P) => p.v.notIn([p.w]),
      {
        v: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        w: "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
      },
      false,
    ],
    // A value takes the cast of the parameter it is compared with: a real
    // written with the left side's jsonb cast is compared as jsonb, where
    // these two differ, and an integer with a real's cast as a real.
    [
      { v: jsonb(), w: real },
      (p: P) => not(p.v.isNot(p.w)),
      { v: 0.1, w: 0.10000000001 },
      false,
    ],
    [{ v: real, w: int }, (p: P) => p.v.is(p.w), { v: 5, w: 5 }, true],
    [
      { v: real, w: numeric(10, 2) },
      (p: P) => p.v.isNot(p.w),
      { v: 5, w: "6" },
      true,
    ],
    // A text beside a jsonb parameter is sent by each driver in its own way.
    [{ v: text, w: jsonb() }, (p: P) => p.v.is(p.w), { v: "5", w: 5 }, false],
    // A double exactly between two reals: PostgreSQL rounds the text it is
    // sent, which goes the other way.
    [
      { v: real, w: real },
      (p: P) => p.v.is(p.w),
      { v: 1.0000000596046448, w: 1 },
      false,
    ],
    // A text and a number that may be null, which the statement compares as
    // texts: "05" is not "5".
    [
      { v: text, w: int.nullable },
      (p: P) => p.v.is(p.w),
      { v: "05", w: 5 },
      false,
    ],
    // A name keeps 63 bytes.
    [
      { v: named("name"), w: named("name").nullable },
      (p: P) => p.v.isNot(p.w),
      { v: `${"x".repeat(63)}a`, w: `${"x".repeat(63)}b` },
      false,
    ],
  ] as const) {
    expect([
      String(condition),
      values,
      await refused(parameters, condition, values),
    ]).toEqual([String(condition), values, expected]);
  }
});

test("a prepared write compares parameters inside subqueries, relation quantifiers and groups by the values they bind", async () => {
  const calls: CompiledQuery[] = [];
  const database = schema(
    {
      users: { id: int.auto, name: text },
      posts: ({ users }) => ({
        id: int.auto,
        author: users,
        views: int.nullable,
      }),
    },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  const refusal = "where() leaves no condition";
  const viewed = (views: never) =>
    database.posts((post) => ({ id: post.id }), {
      where: (post) => post.views.is(views),
    });
  // Each write, as a function of two values: the same filter written with
  // equal values holds for every row (a condition and its opposite), with
  // others it does not. Before, the prepared write rewrote every row.
  const writes: ((
    a: never,
    b: never,
  ) => {
    toSQL: () => CompiledQuery;
  })[] = [
    (a, b) =>
      database.users.update({ name: "x" }).where((user) =>
        or(
          user.posts.some((post) => post.views.is(a)),
          user.posts.none((post) => post.views.is(b)),
        ),
      ),
    (a, b) =>
      database.users.delete().where((user) =>
        or(
          user.posts.some((post) => post.views.is(a)),
          not(user.posts.some((post) => post.views.is(b))),
        ),
      ),
    (a, b) =>
      database.users
        .delete()
        .where(() => or(exists(viewed(a)), notExists(viewed(b)))),
    // Below a not(), and beside other conditions.
    (a, b) =>
      database.users.delete().where((user) =>
        not(
          and(
            user.name.isNot("x"),
            user.posts.none((post) => post.views.is(a)),
            user.posts.some((post) => post.views.is(b)),
          ),
        ),
      ),
    (a, b) =>
      database.users
        .delete()
        .where((user) =>
          or(user.posts.count().is(a), user.posts.count().isNot(b)),
        ),
    (a, b) =>
      database.users
        .delete()
        .where((user) =>
          or(
            and(user.id.is(a), user.name.is("x")),
            not(and(user.id.is(b), user.name.is("x"))),
          ),
        ),
  ];

  for (const write of writes) {
    const prepared = prepare(
      { a: int, b: int },
      (p) => write(p.a as never, p.b as never) as never,
    ) as unknown as (values: object) => Promise<unknown>;

    expect(() => write(1 as never, 1 as never).toSQL()).toThrow(refusal);
    await expect(prepared({ a: 1, b: 1 })).rejects.toThrow(refusal);
    expect(() => write(1 as never, 2 as never).toSQL()).not.toThrow();
    expect(await prepared({ a: 1, b: 2 })).toEqual({ affectedRows: 0 });
  }

  // Nullable parameters bound to null compare as is(null) written out.
  const nullable = prepare({ a: int.nullable, b: int.nullable }, (p) =>
    database.users.delete().where((user) =>
      or(
        user.posts.some((post) => post.views.isNot(p.a)),
        user.posts.none((post) => post.views.isNot(p.b)),
      ),
    ),
  );

  await expect(nullable({ a: null, b: null })).rejects.toThrow(refusal);
  expect(await nullable({ a: null, b: 2 })).toEqual({ affectedRows: 0 });
  // A group beside its own not(): bound to null, posts.editorId.isNot(p.a)
  // is isNot(null), never NULL, so the pair holds for every row.
  const paired = prepare({ a: int.nullable }, (p) =>
    database.posts.delete().where((post) => {
      const pair = and(post.views.isNot(p.a), post.id.is(1));

      return or(pair, not(pair));
    }),
  );

  expect(() =>
    database.posts
      .delete()
      .where((post) => {
        const pair = and(post.views.isNot(null), post.id.is(1));

        return or(pair, not(pair));
      })
      .toSQL(),
  ).toThrow(refusal);
  await expect(paired({ a: null })).rejects.toThrow(refusal);
  expect(await paired({ a: 2 })).toEqual({ affectedRows: 0 });
  expect(calls).toHaveLength(writes.length + 2);
});

test("a prepared write whose filter no values can make hold for every row costs no check, with nullable parameters too", async () => {
  const database = schema(
    {
      items: { id: int.auto, age: int.nullable },
      posts: ({ items }) => ({
        id: int.auto,
        item: items,
        views: int.nullable,
      }),
    },
    { executor: async () => ({ rows: [], affectedRows: 0 }) },
  );
  const count = 50;
  const names = Array.from({ length: 2 * count }, (_, k) => `p${k}`);
  // The same filter with nullable parameters and with NOT NULL ones: no
  // values make it hold for every row (bound to null, age.isNot(q) is
  // age.isNot(null), still a condition). The nullable one was checked at
  // each execution, about 10 times its cost in 3.5.0.
  const write = (nullable: boolean) =>
    prepare(
      Object.fromEntries(
        names.map((name) => [name, nullable ? int.nullable : int]),
      ) as Record<string, typeof int>,
      (p) =>
        database.items
          .delete()
          .where((item) =>
            or(
              ...Array.from({ length: count }, (_, k) =>
                and(
                  item.id.is(p[`p${2 * k}`]!),
                  item.age.isNot(p[`p${2 * k + 1}`]!),
                ),
              ),
            ),
          ),
    ) as unknown as { toSQL: (values: object) => unknown };
  const nullable = write(true);
  const present = write(false);
  // Every other age parameter bound to null where it may be.
  const values = (run: number, nulls: boolean) =>
    Object.fromEntries(
      names.map((name, k) => [
        name,
        nulls && k % 2 && (k + run) % 4 === 1 ? null : k + run,
      ]),
    );
  const timed = (query: typeof nullable, run: object) => {
    const started = performance.now();

    query.toSQL(run);

    return performance.now() - started;
  };
  const times: [number[], number[]] = [[], []];

  for (let run = 0; run < 300; run += 1) {
    times[0].push(timed(nullable, values(run, true)));
    times[1].push(timed(present, values(run, false)));
  }

  const [checked, unchecked] = times.map(
    (list) => list.sort((first, second) => first - second)[150]!,
  );

  expect(checked!).toBeLessThan(unchecked! * 3);

  // One nullable parameter in an or(), and in a quantifier.
  const refusal = "where() leaves no condition";
  const either = prepare({ a: int, b: int.nullable }, (p) =>
    database.items
      .delete()
      .where((item) => or(item.id.is(p.a), item.age.is(p.b))),
  );
  const viewed = prepare({ b: int.nullable }, (p) =>
    database.items
      .delete()
      .where((item) => item.posts.some((post) => post.views.isNot(p.b))),
  );

  expect(await either({ a: 1, b: null })).toEqual({ affectedRows: 0 });
  expect(await viewed({ b: null })).toEqual({ affectedRows: 0 });
  // Values still decide where they can: id.isNot(null) of a NOT NULL column.
  const decided = prepare({ a: int, b: int.nullable }, (p) =>
    database.items
      .delete()
      .where((item) => or(item.age.is(p.a), item.id.isNot(p.b))),
  );

  await expect(decided({ a: 1, b: null })).rejects.toThrow(refusal);
  expect(await decided({ a: 1, b: 2 })).toEqual({ affectedRows: 0 });
});

test("a prepared write checks a group used in two places at each, and a deep filter no values can make hold for every row costs no check", async () => {
  const database = schema(
    { items: { id: int.auto, at: int, name: text } },
    { executor: async () => ({ rows: [], affectedRows: 0 }) },
  );
  const refusal = "where() leaves no condition";
  // One group object in two places: not(or(pair, pair)) holds for every row
  // where the pair is a condition and its opposite (p bound to 2).
  const shared = prepare({ p: int }, (p) =>
    database.items.delete().where((item) => {
      const pair = and(item.id.isNot(2), item.id.is(p.p));

      return not(or(pair, pair));
    }),
  );

  await expect(shared({ p: 2 })).rejects.toThrow(refusal);
  expect(await shared({ p: 3 })).toEqual({ affectedRows: 0 });

  // Windows of `at` and a chain of 100 not()s, each comparison with its own
  // parameter: no values make them hold for every row. Each execution cost
  // about 0.3 ms and 20 ms in 3.6.0 candidates before this, 0.01 ms in 3.5.0.
  const count = 100;
  const names = Array.from({ length: 2 * count }, (_, k) => `p${k}`);
  const definitions = Object.fromEntries(
    names.map((name) => [name, int]),
  ) as Record<string, typeof int>;
  const values = Object.fromEntries(names.map((name, k) => [name, k * 10]));
  const windows = prepare(definitions, (p) =>
    database.items
      .delete()
      .where((item) =>
        or(
          ...Array.from({ length: count }, (_, k) =>
            and(
              item.at.above(p[`p${2 * k}`]!),
              item.at.below(p[`p${2 * k + 1}`]!),
            ),
          ),
        ),
      ),
  );
  const chain = prepare(definitions, (p) =>
    database.items.delete().where((item) => {
      let where = item.id.is(p.p0!);

      for (let k = 1; k <= count; k += 1) {
        where =
          k % 2
            ? not(or(item.id.below(p[`p${k}`]!), where))
            : not(and(item.id.above(p[`p${k}`]!), where));
      }

      return where;
    }),
  );
  const started = performance.now();

  for (let run = 0; run < 100; run += 1) {
    for (const write of [windows, chain]) {
      (write as unknown as { toSQL: (values: object) => unknown }).toSQL(
        values,
      );
    }
  }

  expect(performance.now() - started).toBeLessThan(500);

  // With a range the values decide below the not()s, they are checked.
  const decided = prepare({ a: int, b: int }, (p) =>
    database.items
      .delete()
      .where((item) =>
        not(
          and(
            item.name.is("x"),
            not(or(item.id.below(p.a), item.id.atLeast(p.b))),
          ),
        ),
      ),
  );

  await expect(decided({ a: 3, b: 2 })).rejects.toThrow(refusal);
  expect(await decided({ a: 2, b: 3 })).toEqual({ affectedRows: 0 });
});

test("a prepared JSON parameter that may hold null binds JSON null", async () => {
  const calls: CompiledQuery[] = [];
  const body = jsonb<{ a: number } | null>();
  const database = schema(
    { docs: { id: int, body } },
    {
      executor: async (query) => {
        calls.push(query);

        return [];
      },
    },
  );
  const find = prepare({ body }, (p) =>
    database.docs((doc) => ({ id: doc.id }), {
      where: (doc) => doc.body.is(p.body),
    }),
  );

  await find({ body: null });
  expect(calls[0]!.sql).toContain('"docs"."body" = $1::text::jsonb');
  expect(calls[0]!.parameters).toEqual(["null"]);
  // A parameter of another type still refuses null.
  const named = prepare({ id: int }, (p) =>
    database.docs((doc) => ({ id: doc.id }), {
      where: (doc) => doc.id.is(p.id),
    }),
  );

  await expect(named({ id: null as never })).rejects.toThrow(
    'parameter "id" cannot be null',
  );
});

test("a numeric or bigint parameter inside a nested result is a value of its type before it is text", () => {
  const amount = customType<string>("amount", { base: "numeric(30,10)" });
  const owners = table({ id: int.auto, items: many });
  const items = table({ id: int.auto, owner: one(owners.items) });
  const database = schema({ owners, items });
  const echo = prepare(
    {
      price: numeric,
      scaled: numeric(10, 2),
      maybe: numeric.nullable,
      views: bigint,
      amount,
      prices: numeric.array,
      counts: bigint.array,
      name: text,
      at: timestamptz,
      size: int,
    },
    (p) =>
      database.owners((owner) => ({
        price: p.price,
        views: p.views,
        nested: {
          price: p.price,
          scaled: p.scaled,
          maybe: p.maybe,
          views: p.views,
          amount: p.amount,
          prices: p.prices,
          counts: p.counts,
          name: p.name,
          at: p.at,
          size: p.size,
        },
        items: owner.items(() => ({ price: p.price, views: p.views })),
      })),
  );
  const { sql } = echo.toSQL({
    price: "1e3",
    scaled: "1",
    maybe: null,
    views: 1n,
    amount: "1",
    prices: ["1"],
    counts: [1n],
    name: "a",
    at: new Date(0),
    size: 1,
  });

  expect(sql).toStartWith(
    'SELECT ($1)::numeric AS "price", ($2)::bigint AS "views", ',
  );
  // `($3)::text` alone would make the parameter text: "1e3" would come back
  // as "1e3" where the top level reads "1000", and a bigint out of range
  // would come back instead of failing.
  expect(sql).toContain(
    "json_build_object('price', (($3)::numeric)::text, 'scaled', (($4)::numeric)::text, 'maybe', (($5)::numeric)::text, 'views', (($6)::bigint)::text, 'amount', (($7)::amount)::text, ",
  );
  // An array is cast to its type where it is bound; other types as before.
  expect(sql).toContain(
    "'prices', ($8::text::numeric[])::text[], 'counts', ($9::text::bigint[])::text[], 'name', ($10)::text, 'at', ($11)::timestamptz, 'size', ($12)::integer) AS \"nested\"",
  );
  expect(sql).toContain(
    'FROM (SELECT (($13)::numeric)::text AS "price", (($14)::bigint)::text AS "views"',
  );
});

test("in() of a prepared parameter, a column or a number says it takes a list or a subquery", () => {
  const database = schema({ users: { id: int, name: text } });
  // It said "a subquery requires selected fields".
  const message =
    /in\(\) takes an array of values or a single-column subquery, not a column, expression or prepared parameter; a prepared query's list has a fixed length/;

  expect(() =>
    prepare({ ids: int.array }, (parameters) =>
      database.users((user) => ({ id: user.id }), {
        where: (user) => user.id.in(parameters.ids as never),
      }),
    ),
  ).toThrow(message);
  expect(() =>
    database.users((user) => ({ id: user.id }), {
      where: (user) => user.id.notIn(user.id as never),
    }),
  ).toThrow(/^symmetria: notIn\(\) takes an array of values/);
  // A value alone is a list that was not written as one.
  expect(() =>
    database.users((user) => ({ id: user.id }), {
      where: (user) => user.id.in(5 as never),
    }),
  ).toThrow(
    "symmetria: in() takes one list: write in([5]), not in(5); for one value is(5) says the same",
  );

  // One parameter per item binds as a list of that length.
  const listed = prepare({ first: int, second: int }, (parameters) =>
    database.users((user) => ({ id: user.id }), {
      where: (user) => user.id.in([parameters.first, parameters.second]),
    }),
  );
  expect(listed.toSQL({ first: 1, second: 2 })).toMatchObject({
    sql: expect.stringContaining('"users"."id" IN ($1, $2)'),
    parameters: [1, 2],
  });
});

test("a prepared parameter, a column or an expression inside a list or a JSON value is refused, not bound as {}", async () => {
  const calls: CompiledQuery[] = [];
  const authors = table({ id: int.auto, name: text, docs: many });
  const docs = table({
    id: int,
    labels: text.array,
    counts: int.array.nullable,
    meta: jsonb<{ theme?: unknown }>().nullable,
    author: one(authors.docs),
  });
  const database = schema(
    { authors, docs },
    {
      executor: async (query) => {
        calls.push(query);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  // The types refuse every spelling below: this is what JavaScript, or a
  // value typed `any`, writes.
  type Untyped = any;
  const untyped: Untyped = database;
  const refused =
    /^symmetria: a prepared parameter, a column or an expression cannot sit inside a list or a JSON value, which is bound whole as one parameter \(it would be written as \{\}\); pass the whole list or object as one parameter instead: prepare\(\{ labels: text\.array, meta: jsonb\(\) \}, …\)$/;
  const names = untyped.authors((author: Untyped) => ({ name: author.name }));
  const reading = (build: (p: Untyped, doc: Untyped) => unknown) =>
    prepare({ label: text, count: int }, (p) =>
      untyped.docs((doc: Untyped) => ({ id: doc.id }), {
        where: (doc: Untyped) => build(p, doc),
      }),
    );

  // In a filter: lists, JSON objects and lists at any depth.
  for (const build of [
    (p, doc) => doc.labels.overlaps([p.label]),
    (p, doc) => doc.labels.contains([p.label, "b"]),
    (p, doc) => doc.labels.is([p.label]),
    (p, doc) => doc.labels.in([[p.label]]),
    (p, doc) => doc.counts.contains([p.count]),
    (p, doc) => doc.meta.contains({ theme: p.label }),
    (p, doc) => doc.meta.is({ theme: p.label }),
    (p, doc) => doc.meta.contains({ theme: { a: [1, { b: p.label }] } }),
    (p, doc) => doc.meta.set("theme", { now: p.label }).is({ theme: 1 }),
    // A column, an expression, a condition and an ordering are no values either.
    (_, doc) => doc.meta.contains({ theme: doc.labels }),
    (_, doc) => doc.labels.contains([doc.id]),
    (_, doc) => doc.meta.contains({ theme: sql`lower('A')` }),
    (_, doc) => doc.meta.contains({ theme: doc.id.is(1) }),
    (_, doc) => doc.meta.contains({ theme: doc.id.desc }),
    (p) => sql<boolean>`meta @> ${{ theme: p.label }}`,
    // Nor is a query or a table, which JSON leaves out of an object and
    // writes as null in a list.
    (_, doc) => doc.labels.contains([names]),
    (_, doc) => doc.meta.contains({ authors: names }),
    (_, doc) => doc.meta.contains({ authors: untyped.authors }),
    (_, doc) => doc.meta.contains({ a: [1, { authors: [untyped.authors] }] }),
  ] satisfies Parameters<typeof reading>[0][]) {
    expect(() => reading(build)).toThrow(refused);
  }

  expect(() =>
    prepare({ label: text }, (p) =>
      untyped.docs({ where: { labels: [p.label] } }),
    ),
  ).toThrow(refused);

  // In the values of a write, and in those of a nested insert.
  for (const write of [
    (label: unknown) => untyped.docs.byId(2).update({ labels: [label, "x"] }),
    (label: unknown) => untyped.docs.byId(2).update({ meta: { theme: label } }),
    (label: unknown) =>
      untyped.docs.byId(2).update({ meta: { theme: [[{ a: label }]] } }),
    (label: unknown) =>
      untyped.docs.insert({ id: 4, authorId: 1, labels: [label] }),
    (label: unknown) =>
      untyped.docs.insert([
        { id: 5, authorId: 1, labels: [] },
        { id: 6, authorId: 1, labels: [], meta: { theme: label } },
      ]),
    (label: unknown) =>
      untyped.docs.upsert(
        { id: 4, authorId: 1, labels: [label] },
        { by: "id" },
      ),
    (label: unknown) =>
      untyped.docs.upsert(
        { id: 4, authorId: 1, labels: [], meta: { theme: label } },
        { by: "id" },
      ),
  ]) {
    expect(() =>
      prepare({ label: text }, (parameters) => write(parameters.label)),
    ).toThrow(refused);
  }

  expect(() =>
    untyped.docs.byId(2).update((doc: Untyped) => ({ labels: [doc.id] })),
  ).toThrow(refused);
  expect(() =>
    untyped.docs.byId(2).update({ meta: { authors: names } }),
  ).toThrow(refused);
  expect(() =>
    untyped.docs.insert({ id: 4, authorId: 1, labels: [untyped.authors] }),
  ).toThrow(refused);
  // A nested insert takes no parameters; an expression in a list of its
  // rows is the same mistake.
  await expect(
    (async () =>
      untyped.authors.insert({
        name: "Ada",
        docs: { create: [{ id: 7, labels: [sql`lower('A')`] }] },
      }))(),
  ).rejects.toThrow(refused);
  expect(calls).toHaveLength(0);

  // The whole list or object is one parameter, and an in() list of
  // expressions binds one value each.
  const whole = prepare(
    { labels: text.array, meta: jsonb<{ theme?: unknown }>() },
    (parameters) =>
      database.docs((doc) => ({ id: doc.id }), {
        where: (doc) =>
          doc.labels
            .overlaps(parameters.labels)
            .and(doc.meta.contains(parameters.meta)),
      }),
  );

  expect(
    whole.toSQL({ labels: ["a"], meta: { theme: "dark" } }).parameters,
  ).toEqual([["a"], '{"theme":"dark"}']);
  expect(
    prepare({ first: int }, (parameters) =>
      database.docs((doc) => ({ id: doc.id }), {
        where: (doc) =>
          doc.id.in([parameters.first, doc.id, sql<number>`1 + 1`]),
      }),
    ).toSQL({ first: 1 }).sql,
  ).toContain('"docs"."id" IN ($1, "docs"."id", (1 + 1))');
  // Plain values pass as before: empty objects and lists, a value used twice.
  const shared = { tags: [] as string[] };

  expect(
    database.docs
      .insert({
        id: 9,
        authorId: 1,
        labels: ["a"],
        meta: {
          theme: { empty: {}, list: [{}, [], null], shared, again: shared },
        },
      })
      .toSQL().parameters,
  ).toEqual([
    9,
    ["a"],
    '{"theme":{"empty":{},"list":[{},[],null],"shared":{"tags":[]},"again":{"tags":[]}}}',
    1,
  ]);
});

test("the search for a parameter inside a value opens what is written and nothing else", async () => {
  const sent: unknown[][] = [];
  const reads = { inherited: 0, own: 0 };
  const point = customType<{ x: number; y: number }>("text", {
    encode: (value) => `${value.x},${value.y}`,
    decode: (value) => {
      const [x, y] = String(value).split(",").map(Number);

      return { x: x!, y: y! };
    },
  });
  const database = schema(
    {
      docs: table({
        id: int,
        meta: jsonb<unknown>().nullable,
        place: point.nullable,
      }),
    },
    {
      executor: async (query) => {
        sent.push(query.parameters);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  type Untyped = any;
  const untyped: Untyped = database;
  const lazy = (name: string) => ({
    enumerable: true,
    get() {
      reads.inherited += 1;

      throw new Error(`${name} is not loaded`);
    },
  });

  // An entity that writes itself, with a field that fails until it is loaded.
  class Order {
    id = 7;

    toJSON() {
      return { id: this.id };
    }
  }

  class Place {
    x = 1;
    y = 2;
  }

  Object.defineProperty(Order.prototype, "customer", lazy("customer"));
  Object.defineProperty(Place.prototype, "region", lazy("region"));

  // A value with a toJSON() is what that returns: it is not opened.
  await untyped.docs.byId(1).update({ meta: { order: new Order() } });
  expect(sent.at(-1)).toEqual(['{"order":{"id":7}}', 1]);
  await untyped.docs.byId(1).update({ meta: [new Order()] });
  expect(sent.at(-1)).toEqual(['[{"id":7}]', 1]);
  await untyped.docs(() => ({ value: sql`${{ order: new Order() }}::jsonb` }));
  expect(sent.at(-1)).toEqual([{ order: { id: 7 } }]);
  // A customType() value is what its encode writes.
  await untyped.docs((doc: Untyped) => ({ id: doc.id }), {
    where: (doc: Untyped) => doc.place.in([new Place()]),
  });
  expect(sent.at(-1)).toEqual(["1,2"]);
  expect(reads.inherited).toBe(0);

  // An accessor of a class instance runs once, for the codec that writes
  // its value, and never for the search.
  class Draft {
    title = "t";
  }

  const draft = Object.defineProperty(new Draft(), "words", {
    enumerable: true,
    get() {
      reads.own += 1;

      return 3;
    },
  });

  await untyped.docs.byId(1).update({ meta: { draft } });
  expect(sent.at(-1)).toEqual(['{"draft":{"title":"t","words":3}}', 1]);
  expect(reads.own).toBe(1);

  // What the search cannot read is bound as it was written.
  const guarded = new Proxy(
    { ok: 1 },
    {
      getPrototypeOf() {
        throw new Error("no prototype to read");
      },
    },
  );

  await untyped.docs.byId(1).update({ meta: { in: guarded } });
  expect(sent.at(-1)).toEqual(['{"in":{"ok":1}}', 1]);

  // Such a part ends only its own search: a parameter beside it, before or
  // after, is still found, whichever trap of the proxy throws.
  const refused = "cannot sit inside a list or a JSON value";
  const hidden = new Proxy(
    { ok: 1 },
    {
      has() {
        throw new Error("nothing to ask");
      },
      getPrototypeOf() {
        return Date.prototype;
      },
    },
  );

  for (const unread of [guarded, hidden]) {
    for (const build of [
      (theme: unknown) => ({ cache: unread, theme }),
      (theme: unknown) => ({ theme: [1, { deep: [unread, { theme }] }] }),
      (theme: unknown) => [unread, [unread], { theme }],
    ]) {
      expect(() =>
        prepare({ theme: text }, (parameters) =>
          untyped.docs.byId(1).update({ meta: build(parameters.theme) }),
        ),
      ).toThrow(refused);
    }
  }

  // Nor does the depth of a value end the search: a parameter at the bottom
  // of 30,000 levels, and one beside them.
  const nested = (bottom: unknown, list: boolean) => {
    let value = bottom;

    for (let level = 0; level < 30_000; level += 1) {
      value = list ? [value] : { value };
    }

    return value;
  };

  // (Writing 30,000 levels as JSON is slow in itself: two values are enough.)
  for (const build of [
    (theme: unknown) => nested({ theme }, false),
    (theme: unknown) => ({ tree: nested(1, true), theme }),
  ]) {
    expect(() =>
      prepare({ theme: text }, (parameters) =>
        untyped.docs.byId(1).update({ meta: build(parameters.theme) }),
      ),
    ).toThrow(refused);
  }

  // A value without an end: its getter answers plainly when the value is
  // written as JSON, and with a new object of the same kind at every later
  // read. The search gives up on it, and the value is bound as it was
  // written.
  let looks = 0;
  const endless = (list: readonly number[]): object => ({
    id: 1,
    list,
    get next() {
      looks += 1;

      return looks === 1 ? 0 : endless(list);
    },
  });

  expect(
    untyped.docs
      .byId(1)
      .update({ meta: endless([]) })
      .toSQL().parameters[0],
  ).toBe('{"id":1,"list":[],"next":0}');
  expect(looks).toBeGreaterThan(1);

  // Nor does a long list in each of its objects make the search long: what
  // it may read is counted in items, not in objects.
  const started = performance.now();

  looks = 0;
  untyped.docs
    .byId(1)
    .update({ meta: endless(Array.from({ length: 100_000 }, () => 1)) })
    .toSQL();
  expect(looks).toBeLessThan(100);
  expect(performance.now() - started).toBeLessThan(5000);
});

test("the search for a parameter inside a value looks at each list and object once", async () => {
  const sent: unknown[][] = [];
  const database = schema(
    { docs: table({ id: int, meta: jsonb<unknown>().nullable }) },
    {
      executor: async (query) => {
        sent.push(query.parameters);

        return { rows: [], affectedRows: 0 };
      },
    },
  );
  type Untyped = any;
  const untyped: Untyped = database;

  // Objects that list each other: every path through them is 10! long.
  const peers = (writesItself: boolean) => {
    const nodes = Array.from({ length: 11 }, (_, id) => ({
      id,
      peers: [] as unknown[],
      ...(writesItself
        ? {
            toJSON() {
              return { id };
            },
          }
        : {}),
    }));

    for (const node of nodes) {
      node.peers = nodes.filter((other) => other !== node);
    }

    return nodes;
  };
  const started = performance.now();

  await untyped.docs.byId(1).update({ meta: { user: peers(true)[0] } });
  expect(sent.at(-1)).toEqual(['{"user":{"id":0}}', 1]);
  // A JSON value that holds itself is the codec's to refuse, as before.
  await expect(
    untyped.docs
      .byId(1)
      .update({ meta: { user: peers(false)[0] } })
      .execute(),
  ).rejects.toThrow(/cyclic|circular/i);
  // Bound with no codec they are searched, each once, and a parameter
  // among them is found.
  await untyped.docs(() => ({ value: sql`${{ user: peers(false)[0] }}` }));
  expect(
    (sent.at(-1) as { user: { peers: unknown[] } }[])[0]!.user.peers,
  ).toHaveLength(10);
  expect(() =>
    prepare({ label: text }, (parameters) => {
      const nodes = peers(false);

      nodes[7]!.peers.push({ label: parameters.label });

      return untyped.docs(() => ({ value: sql`${{ user: nodes[0] }}` }));
    }),
  ).toThrow("cannot sit inside a list or a JSON value");
  expect(performance.now() - started).toBeLessThan(500);
});

test("a parameter compared with a literal or with another parameter is compared in its type, not as text", () => {
  const database = schema({ items: { id: int, label: text } });
  // One helper for every type: the columns differ, the filter line is read.
  const filter = (parameters: any, values: any, condition: any) => {
    const compiled = prepare(parameters, (p) =>
      database.items((item) => ({ id: item.id }), {
        where: (item) => condition(p, item),
      }),
    ).toSQL(values);

    return [compiled.sql.split("\n").at(-1), compiled.parameters];
  };
  type P = any;
  // A type known by its name alone, as plain JavaScript declares it.
  const named = customType as (type: string) => ReturnType<typeof customType>;

  // With no column beside them PostgreSQL would compare the two as text:
  // 100 below 20, 1.0 unlike 1.00, a uuid unlike itself in capitals.
  expect(filter({ n: int }, { n: 100 }, (p: P) => p.n.below(20))).toEqual([
    "WHERE $1::integer < $2::integer",
    [100, 20],
  ]);
  expect(
    filter({ n: int, m: int }, { n: 9, m: 10 }, (p: P) => p.n.atLeast(p.m)),
  ).toEqual(["WHERE $1::integer >= $2::integer", [9, 10]]);
  // The type is written without a length or scale, which would round.
  expect(
    filter({ price: numeric(10, 2) }, { price: "1.0" }, (p: P) =>
      p.price.is("1.00"),
    ),
  ).toEqual(["WHERE $1::numeric = $2::numeric", ["1.0", "1.00"]]);
  expect(
    filter({ big: bigint }, { big: 9007199254740993n }, (p: P) =>
      p.big.isNot(9007199254740992n),
    ),
  ).toEqual([
    "WHERE $1::bigint <> $2::bigint",
    ["9007199254740993", "9007199254740992"],
  ]);
  expect(
    filter(
      { id: uuid },
      { id: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11" },
      (p: P) => p.id.isDistinctFrom("A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11"),
    )[0],
  ).toBe("WHERE $1::uuid IS DISTINCT FROM $2::uuid");

  for (const [column, type, value] of [
    [doublePrecision, "double precision", 1.5],
    [bool, "boolean", true],
    [date, "date", "2026-01-01"],
    [timestamptz, "timestamptz", new Date(0)],
    [named("timestamptz(3)"), "timestamptz", "2026-01-01"],
    [named("int8"), "bigint", "1"],
    [inet, "inet", "10.0.0.2"],
  ] as const) {
    expect(
      filter({ a: column }, { a: value }, (p: P) => p.a.is(value))[0],
    ).toBe(`WHERE $1::${type} = $2::${type}`);
  }

  // Lists and ranges, with every value.
  expect(filter({ n: int }, { n: 1 }, (p: P) => p.n.in([1, 2]))[0]).toBe(
    "WHERE $1::integer IN ($2::integer, $3::integer)",
  );
  expect(
    filter({ n: int, m: int }, { n: 1, m: 3 }, (p: P) =>
      p.n.notIn([p.m, 2]),
    )[0],
  ).toBe("WHERE $1::integer NOT IN ($2::integer, $3::integer)");
  expect(filter({ n: int }, { n: 5 }, (p: P) => p.n.between(1, 9))[0]).toBe(
    "WHERE $1::integer BETWEEN $2::integer AND $3::integer",
  );
  // A list above 1,000 values is one array, which takes its type from the
  // value it is compared with.
  const addresses = Array.from({ length: 1001 }, (_, i) => `10.0.${i >> 8}.1`);

  expect(
    filter({ a: inet }, { a: "10.0.0.1" }, (p: P) => p.a.in(addresses))[0],
  ).toBe("WHERE $1::inet = ANY($2)");
  // A parameter that may be null: its null check reads the same parameter.
  expect(
    filter({ n: int, m: int.nullable }, { n: 1, m: null }, (p: P) =>
      p.n.isNot(p.m),
    ),
  ).toEqual([
    "WHERE (CASE WHEN ($2)::integer IS NULL THEN NOT ($1::integer IS NULL) ELSE $1::integer <> $2::integer END)",
    [1, null],
  ]);
  // A text is not typed in the comparison, and its null check stands before
  // it: a parameter of its own there, or the same one bare, had no type for
  // PostgreSQL to find.
  expect(
    filter({ t: text, u: text.nullable }, { t: "a", u: null }, (p: P) =>
      p.t.isNot(p.u),
    ),
  ).toEqual([
    "WHERE (CASE WHEN ($2)::text IS NULL THEN NOT (($1)::text IS NULL) ELSE $1 <> $2 END)",
    ["a", null],
  ]);
  // A type that is not named: the comparison comes first and types both.
  expect(
    filter(
      { s: oneOf("1", "2"), u: oneOf("1", "2").nullable },
      { s: "1", u: null },
      (p: P) => p.s.is(p.u),
    ),
  ).toEqual([
    "WHERE (($1 = $2 AND $2 IS NOT NULL) OR ($2 IS NULL AND $1 IS NULL))",
    ["1", null],
  ]);
  // Wherever the comparison stands.
  expect(
    filter({ n: int, id: int }, { n: 100, id: 1 }, (p: P, item: P) =>
      or(not(p.n.below(20)), item.id.is(p.id)),
    )[0],
  ).toBe('WHERE (NOT ($1::integer < $2::integer) OR "items"."id" = $3)');

  // A value bound with a cast of its own keeps it.
  expect(filter({ r: real }, { r: 1.5 }, (p: P) => p.r.is(2))[0]).toBe(
    "WHERE $1::text::real = $2::text::real",
  );
  // Texts, enums and a customType() stay as they were: a length would
  // change the answer, and their names cannot be cast to safely.
  for (const [column, value] of [
    [text, "100"],
    [varchar(3), "abc"],
    [oneOf("1", "2"), "1"],
    [named("money"), "1.00"],
    [named("citext"), "a"],
    [customType("amount", { base: "numeric(30,10)" }), "1"],
  ] as const) {
    expect(
      filter({ a: column }, { a: value }, (p: P) => p.a.isNot(value))[0],
    ).toBe("WHERE $1 <> $2");
  }

  expect(filter({ t: text }, { t: "abc" }, (p: P) => p.t.like("a%"))[0]).toBe(
    "WHERE $1 LIKE $2",
  );
  // With a column or an expression on either side PostgreSQL takes the type
  // from it, as before.
  expect(
    filter({ n: int }, { n: 1 }, (p: P, item: P) => item.id.atMost(p.n))[0],
  ).toBe('WHERE "items"."id" <= $1');
  expect(
    filter({ n: int }, { n: 1 }, (p: P, item: P) => item.id.in([p.n, 2]))[0],
  ).toBe('WHERE "items"."id" IN ($1, $2)');
  expect(
    filter({ n: int }, { n: 1 }, (p: P, item: P) =>
      p.n.above(item.id.plus(1)),
    )[0],
  ).toBe('WHERE $1 > ("items"."id" + $2)');
});
