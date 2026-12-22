import { expect, test } from "bun:test";
import { inspect } from "node:util";
import {
  schema,
  table,
  oneOf,
  uuid,
  varchar,
  smallint,
  real,
  doublePrecision,
  date,
  time,
  interval,
  bytea,
  inet,
  int,
  text,
  timestamp,
  timestamptz,
  numeric,
  prepare,
  customType,
  jsonb,
  bigint,
  bool,
  sql,
  now,
  today,
} from "../../../packages/runtime/src";
import { codecFor } from "../../../packages/runtime/src/query/codecs";
import { ValueError } from "../../../packages/runtime/src/errors";
import { postgresArrayLiteral } from "../../../packages/runtime/src/query/compile/postgres/values";
import {
  createSchemaSQL,
  diffSchemas,
  migrationSnapshot,
  normalizeSqlType,
  parseMigrationSnapshot,
} from "../../../packages/kit/src";
import { expectDataError } from "../../support/data-errors";
import { quoteLiteral } from "../../../packages/kit/src/migrations/snapshot";

test("the builders declare their PostgreSQL types and modifiers", () => {
  expect(
    [smallint, real, doublePrecision, date, time, interval, bytea, inet].map(
      (column) => column.definition.sqlType,
    ),
  ).toEqual([
    "smallint",
    "real",
    "double precision",
    "date",
    "time",
    "interval",
    "bytea",
    "inet",
  ]);
  expect(smallint.auto.definition.default).toEqual({
    kind: "sql",
    sql: "identity",
  });
  expect(inet.array.definition.sqlType).toBe("inet[]");
  expect(bytea.nullable.definition.notNull).toBe(false);
  // Plain JavaScript may declare a custom type without options; its values
  // go to the driver as a column of that SQL type sends them.
  const period = (customType as (sqlType: string) => typeof int)("int4range");
  const spans = schema({ spans: { id: int, period } });
  expect(spans.$snapshot()).toBeDefined();
  expect(period.definition.sqlType).toBe("int4range");
  expect(
    (customType as unknown as (sqlType: string, options: null) => typeof int)(
      "ltree",
      null,
    ).definition.sqlType,
  ).toBe("ltree");
  expect(
    spans.spans.insert({ id: 1, period: "[1,5)" as never }).toSQL().parameters,
  ).toEqual([1, "[1,5)"]);
});

test("codecs normalize driver, JSON and text forms", () => {
  const decode = (sqlType: string, value: unknown) =>
    codecFor(sqlType)!.decode(value);

  expect(decode("real", "NaN")).toBeNaN();
  expect(decode("double precision", "-Infinity")).toBe(-Infinity);
  expect(decode("smallint", 7)).toBe(7);
  expect(decode("smallint", "7")).toBe(7);
  // Bun parses dates as UTC midnight, node-postgres as local midnight; both read back as text.
  expect(decode("date", new Date("2024-01-31T00:00:00Z"))).toBe("2024-01-31");
  expect(decode("date", new Date(2024, 0, 31))).toBe("2024-01-31");
  expect(decode("date", "2024-01-31")).toBe("2024-01-31");
  expect(
    codecFor("date")!.encode(new Date("2024-01-31T00:00:00Z") as never),
  ).toBe("2024-01-31");
  expect(decode("interval", { toPostgres: () => "1 day 02:00:00" })).toBe(
    "1 day 02:00:00",
  );
  expect(decode("interval", "1 day")).toBe("1 day");
  expect(decode("bytea", "\\xdead")).toEqual(new Uint8Array([0xde, 0xad]));
  expect(decode("bytea", Buffer.from([1, 2]))).toEqual(new Uint8Array([1, 2]));
  expect(() => codecFor("bytea")!.encode("nope" as never)).toThrow(
    /accept Uint8Array/,
  );
  expect(codecFor("time")).toBeUndefined();
  expect(codecFor("inet")).toBeUndefined();
  expect(codecFor("bytea[]")!.decode(["\\x01"])).toEqual([new Uint8Array([1])]);
});

test("binary values render as hex in array literals and defaults", () => {
  expect(postgresArrayLiteral([new Uint8Array([0xde, 0xad]), null])).toBe(
    '{"\\\\xdead",NULL}',
  );
  // An escape string: `'\x00ff'` reads otherwise with standard_conforming_strings off.
  expect(quoteLiteral(new Uint8Array([0, 255]))).toBe("E'\\\\x00ff'::bytea");

  const files = table({
    id: int.auto,
    name: text,
    content: bytea.default(new Uint8Array([1, 2])),
    since: date.default("2024-01-01"),
    ttl: interval.default("1 day"),
    address: inet.nullable,
    ratio: real.default(0.5),
  });
  const ddl = createSchemaSQL(schema({ files }).$snapshot())
    .map((statement) =>
      typeof statement === "string"
        ? statement
        : (statement as { sql: string }).sql,
    )
    .join("\n");

  expect(ddl).toContain(`"content" bytea DEFAULT E'\\\\x0102'::bytea NOT NULL`);
  expect(ddl).toContain(`"since" date DEFAULT E'2024-01-01' NOT NULL`);
  expect(ddl).toContain(`"ttl" interval DEFAULT E'1 day' NOT NULL`);
  expect(ddl).toContain(`"address" inet,`);
  expect(ddl).toContain(`"ratio" real DEFAULT 0.5 NOT NULL`);

  // A snapshot saved with the earlier '\x0102'::bytea needs no migration.
  const snapshot = migrationSnapshot(schema({ files }).$snapshot());
  const saved = parseMigrationSnapshot(
    JSON.parse(
      JSON.stringify(snapshot).replace(
        JSON.stringify("E'\\\\x0102'::bytea").slice(1, -1),
        JSON.stringify("'\\x0102'::bytea").slice(1, -1),
      ),
    ),
  );

  expect(
    saved.tables[0]!.columns.find((column) => column.name === "content")
      ?.default,
  ).toBe("'\\x0102'::bytea");
  expect(diffSchemas(saved, snapshot)).toMatchObject({ up: [], down: [] });
});

test("a null default of a non-nullable JSON column is JSON null, as a written null is", () => {
  const notes = table({
    id: int.auto,
    settings: jsonb<{ theme: string } | null>().default(null),
    draft: jsonb<{ theme: string }>().nullable.default(null),
    label: text.nullable.default(null),
  });
  const model = schema({ notes });
  const defaults = Object.fromEntries(
    model
      .$snapshot()
      .tables[0]!.columns.map((column) => [column.name, column.default]),
  );
  const ddl = createSchemaSQL(model.$snapshot())
    .map((statement) => statement.sql)
    .join("\n");

  // In a snapshot a null value is SQL NULL, so JSON null is written as SQL.
  expect(defaults.settings).toEqual({ kind: "sql", sql: "E'null'::jsonb" });
  expect(defaults.draft).toEqual({ kind: "value", value: null });
  expect(defaults.label).toEqual({ kind: "value", value: null });
  expect(ddl).toContain(`"settings" jsonb DEFAULT E'null'::jsonb NOT NULL`);
  expect(ddl).toContain(`"draft" jsonb DEFAULT NULL,`);
  expect(model.notes.insert({}).toSQL().sql).toEndWith("DEFAULT VALUES");

  // A snapshot saved while the default was DEFAULT NULL gets the declared one.
  const snapshot = migrationSnapshot(model.$snapshot());
  const saved = structuredClone(snapshot);

  saved.tables[0]!.columns.find(
    (column) => column.name === "settings",
  )!.default = "NULL";
  expect(diffSchemas(saved, snapshot).up).toEqual([
    `ALTER TABLE "notes" ALTER COLUMN "settings" SET DEFAULT E'null'::jsonb`,
  ]);

  // Declared before `.nullable`, the null is the nullable column's SQL NULL.
  expect(
    schema({
      notes: table({ id: int.auto, settings: jsonb().default(null).nullable }),
    }).$snapshot().tables[0]!.columns[1]!.default,
  ).toEqual({ kind: "value", value: null });

  // A jsonb(schema) checks the null as it checks a written one.
  const strict = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate: (value: unknown) =>
        value === null
          ? { issues: [{ message: "an object is expected" }] }
          : { value },
    },
  };

  expect(() =>
    schema({
      notes: table({
        id: int.auto,
        settings: jsonb(strict).default(null as never),
      }),
    }),
  ).toThrow(
    'symmetria: the default of "notes.settings" is not a value the column takes (invalid jsonb value: an object is expected)',
  );
});

test("a value default is checked as a write of the same value is", () => {
  const declare = (column: unknown) => () =>
    schema({ rows: table({ id: int.auto, value: column as typeof text }) });
  const refused = (reason: string) =>
    `symmetria: the default of "rows.value" is not a value the column takes (${reason}`;

  // Past the types: what a write refuses is refused when the schema is built.
  for (const [column, reason] of [
    [text.default((() => "x") as never), "a function cannot be bound"],
    [text.default(Symbol("x") as never), "a symbol cannot be bound"],
    [
      text.default(new Date(0) as never),
      "the column is text and takes a string, received an object",
    ],
    [
      text.default(null as never),
      "the column is not nullable, so its default cannot be null",
    ],
    [
      int.default(1.5),
      "integer values are integers from -2147483648 to 2147483647, received 1.5",
    ],
    [int.default(2 ** 31), "integer values are integers"],
    [smallint.default(40000), "smallint values are integers"],
    [bigint.default(1.5 as never), "bigint columns accept bigint values"],
    [
      bool.default("yes" as never),
      'boolean values are true or false, received "yes"',
    ],
    [numeric.default("abc" as never), "numeric values are decimal text"],
    [date.default(5 as never), "date values are text"],
    [
      timestamptz.default(new Date(Number.NaN)),
      "timestamptz values must be valid Dates",
    ],
    [bytea.default("abc" as never), "bytea columns accept Uint8Array values"],
    [jsonb().default(Number.NaN), "a json or jsonb value cannot hold NaN"],
    [jsonb().default((() => 1) as never), "a function cannot be bound"],
    [int.array.default([1.5]), "integer values are integers"],
    [int.array.default([1, null as never]), "integer[] columns cannot store"],
  ] as const) {
    expect(declare(column)).toThrow(refused(reason));
  }

  // What a write takes stays a default, as it was declared.
  const kept = schema({
    rows: table({
      id: int.auto,
      count: int.default("5" as never),
      big: bigint.default(5 as never),
      price: numeric.default("NaN"),
      born: date.default("2024-02-29"),
      at: timestamptz.default(new Date("2024-06-30T18:15:00.000Z")),
      later: timestamptz.default("2024-06-30T18:15:00Z" as never),
      content: bytea.default(Buffer.from([1, 2])),
      meta: jsonb().default({ list: [1, null] }),
      tags: text.array.default(["a"]),
      label: text.nullable.default(null),
      // Declared before `.nullable`: the column that results is nullable.
      note: text.default(null as never).nullable,
      made: timestamptz.default(sql`now()`),
    }),
  })
    .$snapshot()
    .tables[0]!.columns.map((column) => [column.name, column.default]);

  expect(Object.fromEntries(kept)).toEqual({
    id: { kind: "sql", sql: "identity" },
    count: { kind: "value", value: "5" },
    big: { kind: "value", value: 5 },
    price: { kind: "value", value: "NaN" },
    born: { kind: "value", value: "2024-02-29" },
    at: { kind: "value", value: new Date("2024-06-30T18:15:00.000Z") },
    later: { kind: "value", value: "2024-06-30T18:15:00Z" },
    content: { kind: "value", value: Buffer.from([1, 2]) },
    meta: { kind: "value", value: { list: [1, null] } },
    tags: { kind: "value", value: ["a"] },
    label: { kind: "value", value: null },
    note: { kind: "value", value: null },
    made: { kind: "sql", sql: "now()" },
  });
});

test("type normalization treats time precision and aliases alike", () => {
  expect(normalizeSqlType("time")).toBe("time without time zone");
  expect(normalizeSqlType("time(3)")).toBe("time without time zone(3)");
  expect(normalizeSqlType("time(3) without time zone")).toBe(
    "time without time zone(3)",
  );
  expect(normalizeSqlType("timetz")).toBe("time with time zone");
  expect(normalizeSqlType("timestamp(3) with time zone")).toBe(
    "timestamp with time zone(3)",
  );
  expect(normalizeSqlType("double precision")).toBe("double precision");
  expect(normalizeSqlType("float8[]")).toBe("double precision[]");
});

test("timestamp builders take a precision and read zone-less values as UTC", () => {
  expect(timestamp.definition.sqlType).toBe("timestamp");
  expect(timestamp(3).definition.sqlType).toBe("timestamp(3)");
  expect(timestamptz(6).now.definition).toMatchObject({
    sqlType: "timestamptz(6)",
    default: { kind: "sql", sql: "now()" },
  });
  expect(() => timestamp(7)).toThrow(/between 0 and 6/);

  const codec = codecFor("timestamp(3)")!;
  const instant = new Date("2024-01-31T12:00:00.123Z");

  // Text from node-postgres, JSON from nested results, and a Bun Date all agree.
  expect(codec.decode("2024-01-31 12:00:00.123")).toEqual(instant);
  expect(codec.decode("2024-01-31T12:00:00.123")).toEqual(instant);
  expect(codec.decode(instant)).toBe(instant);
  expect(codec.encode(instant as never)).toBe("2024-01-31T12:00:00.123Z");
  expect(() => codec.decode("infinity")).toThrow(/cannot represent/);
  // node-postgres would print a Date in local time with a whole-minute offset.
  expect(codecFor("timestamptz(3)")!.encode(instant as never)).toBe(
    "2024-01-31T12:00:00.123Z",
  );
  expect(normalizeSqlType("timestamp(3)")).toBe(
    normalizeSqlType("timestamp(3) without time zone"),
  );
});

test("timestamps reject invalid Dates and keep BC years, large years and offsets with seconds", () => {
  const local = codecFor("timestamp")!;
  const zoned = codecFor("timestamptz")!;
  const caesar = new Date("-000043-03-15T12:00:00.000Z");
  const future = new Date("+010000-01-01T00:00:00.000Z");

  for (const codec of [local, zoned]) {
    expect(() => codec.encode(new Date("not a date") as never)).toThrow(
      /must be valid Dates/,
    );
    expect(codec.encode(caesar as never)).toBe("0044-03-15T12:00:00.000Z BC");
    expect(codec.encode(future as never)).toBe("10000-01-01T00:00:00.000Z");
  }

  // PostgreSQL's text (node-postgres) and JSON forms of the same instants.
  expect(local.decode("0044-03-15 12:00:00 BC")).toEqual(caesar);
  expect(local.decode("0044-03-15T12:00:00 BC")).toEqual(caesar);
  expect(local.decode("0001-01-01 00:00:00 BC")).toEqual(
    new Date("0000-01-01T00:00:00.000Z"),
  );
  expect(local.decode("10000-01-01T00:00:00")).toEqual(future);
  expect(local.decode("2024-01-31 12:00:00.123456")).toEqual(
    new Date("2024-01-31T12:00:00.123Z"),
  );
  expect(zoned.decode("0044-03-15T12:00:00+00:00 BC")).toEqual(caesar);
  // Kyiv's local mean time before 1924 was 2:02:04 ahead of UTC.
  expect(zoned.decode("1920-06-01 14:02:04+02:02:04")).toEqual(
    new Date("1920-06-01T12:00:00.000Z"),
  );
  expect(zoned.decode("1971-06-01T11:15:30-00:44:30")).toEqual(
    new Date("1971-06-01T12:00:00.000Z"),
  );
  expect(zoned.decode("2024-01-31 12:00:00.5+05:30")).toEqual(
    new Date("2024-01-31T06:30:00.500Z"),
  );
});

test("dates print PostgreSQL's forms for every driver value", () => {
  const codec = codecFor("date")!;

  // Bun reads dates as UTC midnight Dates and infinity as ±Infinity.
  expect(codec.decode(new Date("0999-05-05T00:00:00.000Z"))).toBe("0999-05-05");
  expect(codec.decode(new Date("-000043-03-15T00:00:00.000Z"))).toBe(
    "0044-03-15 BC",
  );
  expect(codec.decode(new Date("0000-12-31T00:00:00.000Z"))).toBe(
    "0001-12-31 BC",
  );
  expect(codec.decode(Infinity)).toBe("infinity");
  expect(codec.decode(-Infinity)).toBe("-infinity");
  expect(codec.decode("0044-03-15 BC")).toBe("0044-03-15 BC");
  expect(codec.encode(new Date("-000043-03-15T00:00:00.000Z") as never)).toBe(
    "0044-03-15 BC",
  );
});

test("real values read as PostgreSQL prints them, the shortest decimal of the float", () => {
  const codec = codecFor("real")!;

  // Bun's binary protocol hands over the exact float; node-postgres its text.
  expect(codec.decode(Math.fround(0.1))).toBe(0.1);
  expect(codec.decode(0.1)).toBe(0.1);
  expect(codec.decode(Math.fround(16777217))).toBe(16777216);
  expect(codec.decode(Math.fround(3.4028234663852886e38))).toBe(3.4028235e38);
  expect(codec.decode(Math.fround(1e-45))).toBe(1e-45);
  // Ties go to the even digit, as in PostgreSQL's float output.
  expect(codec.decode(1367415.25)).toBe(1367415.2);
  expect(codec.decode(329221.125)).toBe(329221.12);
  expect(codec.decode(0.5)).toBe(0.5);
  expect(Object.is(codec.decode(-0), -0)).toBe(true);
  expect(codec.decode("NaN")).toBeNaN();
  expect(codec.decode(-Infinity)).toBe(-Infinity);
  expect(codecFor("real[]")!.decode(Float32Array.of(0.1, 2.5))).toEqual([
    0.1, 2.5,
  ]);
  expect(codecFor("double precision")!.decode(Math.fround(0.1))).toBe(
    Math.fround(0.1),
  );
});

test("integer columns reject fractional and out-of-range numbers on every driver", async () => {
  const integer = codecFor("integer")!;
  const small = codecFor("smallint")!;

  expect(integer.encode(-2147483648 as never)).toBe(-2147483648);
  expect(integer.encode(2147483647 as never)).toBe(2147483647);
  expect(small.encode(-32768 as never)).toBe(-32768);

  for (const value of [6.5, 2 ** 31, -(2 ** 31) - 1, Number.NaN, Infinity]) {
    expect(() => integer.encode(value as never)).toThrow(
      /integer values are integers from -2147483648 to 2147483647/,
    );
  }

  expect(() => small.encode(70000 as never)).toThrow(
    /smallint values are integers from -32768 to 32767, received 70000/,
  );
  expect(() => integer.encode((2n ** 31n) as never)).toThrow(/integer values/);

  // Out-of-range values fail the query when it runs, reads and writes alike.
  const model = schema({ rows: { id: int.auto, n: int, s: smallint } });
  await expectDataError(
    () =>
      model.rows((rows) => ({ id: rows.id }), {
        where: (rows) => rows.n.above(6.5),
      }),
    /integer values/,
  );
  await expectDataError(
    () => model.rows.insert({ n: 1, s: 70000 }),
    /smallint values/,
  );
  await expectDataError(
    () =>
      model.rows((rows) => ({ id: rows.id }), {
        where: (rows) => rows.n.in([1, 2 ** 31]),
      }),
    /integer values/,
  );
  expect(() =>
    model.rows((rows) => ({ id: rows.id }), {
      where: (rows) => rows.n.above(6),
    }),
  ).not.toThrow();
});

test("numeric columns reject text that is not a number before it reaches PostgreSQL", async () => {
  const decimal = codecFor("numeric(12,2)")!;

  // What PostgreSQL 14 and later read as numeric, surrounding whitespace included.
  for (const value of [
    "1",
    "+1",
    "-1.5",
    ".5",
    "5.",
    "1e5",
    "1E-3",
    "1.e2",
    " 12 ",
    "\t1\n",
    "NaN",
    "nan",
    "Infinity",
    "+Infinity",
    "-Infinity",
    "inf",
    "-INF",
  ]) {
    expect(decimal.encode(value as never)).toBe(value);
  }

  for (const value of [
    "",
    "  ",
    "abc",
    "1 2",
    "1,5",
    "1e",
    "1e+",
    "e5",
    ".",
    "+",
    "--1",
    "+NaN",
    "-NaN",
    "Infinit",
    "infinityx",
    "1\u00a0",
    "١",
    // PostgreSQL 16 reads these; 14 and 15 do not.
    "0x1F",
    "1_000",
  ]) {
    expect(() => decimal.encode(value as never)).toThrow(
      `symmetria: numeric values are decimal text such as "12.50", received ${JSON.stringify(value)}`,
    );
  }

  // Past the types: a number is sent as its exact text, which a driver that
  // binds floats would round; anything else is not a number.
  expect(decimal.encode(12.5 as never)).toBe("12.5");
  expect(decimal.encode((0.1 + 0.2) as never)).toBe("0.30000000000000004");
  expect(decimal.encode(12n as never)).toBe("12");
  expect(() => decimal.encode(true as never)).toThrow(/received boolean/);
  expect(() => codecFor("numeric[]")!.encode(["1", "x"] as never)).toThrow(
    /received "x"/,
  );

  const model = schema({
    rows: { id: int.auto, price: numeric(12, 2), tax: numeric.nullable },
  });
  const invalid = /numeric values are decimal text such as "12.50", received/;

  await expectDataError(() => model.rows.insert({ price: "abc" }), invalid);
  await expectDataError(
    () => model.rows.insert([{ price: "1" }, { price: "1", tax: "12,5" }]),
    /received "12,5"/,
  );
  await expectDataError(
    () => model.rows.update({ price: "" }).where((row) => row.id.is(1)),
    invalid,
  );
  await expectDataError(
    () =>
      model.rows((row) => ({ id: row.id }), {
        where: (row) => row.price.above("ten"),
      }),
    /received "ten"/,
  );
  await expectDataError(
    () =>
      model.rows((row) => ({ id: row.id }), {
        where: (row) => row.price.in(["1", "1.0.0"]),
      }),
    /received "1.0.0"/,
  );
  await expectDataError(
    () => model.rows((row) => ({ total: row.price.multiply("x") })),
    /received "x"/,
  );
  expect(() =>
    model
      .rows((row) => ({ total: row.price.multiply("1.2") }), {
        where: (row) => row.price.above(" 10 "),
      })
      .toSQL(),
  ).not.toThrow();

  // A prepared parameter is checked when it is bound.
  const cheaper = prepare({ limit: numeric }, (parameters) =>
    model.rows((row) => ({ id: row.id }), {
      where: (row) => row.price.below(parameters.limit),
    }),
  );
  expect(() => cheaper.toSQL({ limit: "abc" })).toThrow(/received "abc"/);
  expect(cheaper.toSQL({ limit: "9.99" }).parameters).toEqual(["9.99"]);
});

test("arrays accept Bun's typed arrays and reject NULL elements their type cannot hold", () => {
  expect(codecFor("integer[]")!.decode(Int32Array.of(1, -2))).toEqual([1, -2]);
  expect(codecFor("smallint[]")!.decode(Int16Array.of(3))).toEqual([3]);
  expect(codecFor("bigint[]")!.decode(BigInt64Array.of(5n))).toEqual([5n]);
  expect(() =>
    codecFor("integer[]")!.decode(new DataView(new ArrayBuffer(4))),
  ).toThrow(/expected an array value/);

  for (const sqlType of ["integer[]", "text[]", "bytea[]", "bigint[]"]) {
    expect(() => codecFor(sqlType)!.decode([null])).toThrow(
      /contains a NULL element/,
    );
    expect(() => codecFor(sqlType)!.encode([null] as never)).toThrow(
      /cannot store NULL elements/,
    );
    expect(() => codecFor(sqlType)!.encode(new Array(2) as never)).toThrow(
      /cannot store NULL elements/,
    );
  }

  // JSON null is a value of a jsonb element.
  expect(codecFor("jsonb[]")!.decode([null, { a: 1 }])).toEqual([
    null,
    { a: 1 },
  ]);
  expect(int.array.nullable.definition.sqlType).toBe("integer[]");
});

test("an array the driver leaves as PostgreSQL's text reads as an array", () => {
  // An enum array on both drivers, a range or tsvector array on node-postgres.
  const texts = codecFor("text[]")!;

  expect(texts.decode('{happy,"a b","with \\"quote\\""}')).toEqual([
    "happy",
    "a b",
    'with "quote"',
  ]);
  // Quoted, NULL is a word; bare, it is a NULL element.
  expect(texts.decode('{"NULL",""}')).toEqual(["NULL", ""]);
  expect(() => texts.decode("{a,NULL}")).toThrow(/contains a NULL element/);
  expect(texts.decode("{}")).toEqual([]);
  expect(() => texts.decode("{{1,2},{3,4}}")).toThrow(
    "multidimensional arrays are not supported",
  );
});

test("integer -0 is sent as 0, and Bun's out-of-range dates fail to read", () => {
  // Bun sends -0 as a double, which would run integer arithmetic as floats.
  expect(Object.is(codecFor("integer")!.encode(-0 as never), 0)).toBe(true);
  expect(Object.is(codecFor("smallint")!.encode(-0 as never), 0)).toBe(true);
  // Bun makes a date a JavaScript Date, which ends at 275760-09-13.
  expect(() => codecFor("date")!.decode(new Date(Number.NaN))).toThrow(
    "a date beyond 275760-09-13 (or before 271821-04-20 BC) cannot be read through Bun.SQL",
  );
  expect(codecFor("date")!.decode("300000-01-01")).toBe("300000-01-01");
});

test("a plain object or a list is no value of a scalar column, in a filter, a write, a key or a parameter", async () => {
  const point = customType<{ x: number; y: number }>("point", {
    encode: (value) => `(${value.x},${value.y})`,
    decode: (value) => value as { x: number; y: number },
  });
  const rows = table({
    id: int.auto,
    label: text.unique,
    code: varchar(8).nullable,
    count: int.default(0),
    small: smallint.nullable,
    views: bigint.default(0n),
    ratio: real.nullable,
    price: numeric(10, 2).nullable,
    done: bool.default(false),
    kind: oneOf("a", "b").default("a"),
    key: uuid.nullable,
    day: date.nullable,
    at: timestamptz.nullable,
    span: interval.nullable,
    host: inet.nullable,
    blob: bytea.nullable,
    tags: text.array.default([]),
    meta: jsonb<unknown>().nullable,
    place: point.nullable,
    area: customType<unknown>("geometry", { base: "geometry" }).nullable,
    amount: customType<string>("money_amount", { base: "numeric(12,2)" })
      .nullable,
  });
  const database = schema({ rows }, { executor: async () => [] });
  type Loose = Record<string, Record<string, (...values: unknown[]) => never>>;
  const filter = (where: (row: Loose) => unknown) => () =>
    database.rows(({ id }) => ({ id }), { where: where as never });
  const refused = (
    column: string,
    type: string,
    takes: string,
    what = "object",
  ) =>
    new RegExp(
      `^symmetria: "rows\\.${column}" is ${type.replace(/[()]/g, "\\$&")} and takes ${takes.replace(/[()]/g, "\\$&")}, received an ${what}$`,
    );
  const columns = [
    ["label", "text", "a string"],
    ["code", "varchar(8)", "a string"],
    ["count", "integer", "a number"],
    ["small", "smallint", "a number"],
    ["views", "bigint", "a bigint or an integer"],
    ["ratio", "real", "a number"],
    ["price", "numeric(10,2)", 'decimal text such as "12.50"'],
    ["done", "boolean", "true or false"],
    ["kind", "an enum", "one of its labels"],
    ["key", "uuid", "a string"],
    ["day", "date", 'text such as "2024-01-31" or a Date'],
    ["at", "timestamptz", "a Date or text"],
    ["span", "interval", "a string"],
    ["host", "inet", "a string"],
    ["blob", "bytea", "a Uint8Array"],
    // A customType() over a base type writes values as that type does.
    ["amount", "money_amount", 'decimal text such as "12.50"'],
  ] as const;

  for (const [column, type, takes] of columns) {
    // A filter: the object would be sent as its JSON text, or as
    // "[object Object]", and match no row.
    await expectDataError(
      filter((row) => row[column]!.is!({ gt: 1, other: 2 })),
      refused(column, type, takes),
      "SYMMETRIA_INVALID_VALUE",
    );
    await expectDataError(
      filter((row) => row[column]!.in!([{ a: 1 }])),
      refused(column, type, takes),
    );
    await expectDataError(
      filter((row) => row[column]!.isNot!([1, 2])),
      refused(column, type, takes, "array"),
    );
    // A write.
    await expectDataError(
      () => database.rows.insert({ label: "x", [column]: { a: 1 } } as never),
      refused(column, type, takes),
      "SYMMETRIA_INVALID_VALUE",
    );
    await expectDataError(
      () =>
        database.rows
          .update({ [column]: ["a"] } as never)
          .where(({ id }) => id.is(1)),
      refused(column, type, takes, "array"),
    );
  }

  // The error says which column, and that the value is what is wrong.
  const error = await database.rows
    .insert({ label: "x", count: { a: 1 } } as never)
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(ValueError);
  expect(error).toMatchObject({
    table: "rows",
    column: "count",
    problem: "invalid",
  });
  expect(
    await database
      .rows({ where: ({ kind }) => kind.is({} as never) })
      .execute()
      .catch((caught: unknown) => caught),
  ).toMatchObject({ table: "rows", column: "kind", problem: "invalid" });

  // Ranges and the other comparisons.
  await expectDataError(
    filter((row) => row.count!.between!({}, 5)),
    refused("count", "integer", "a number"),
  );
  await expectDataError(
    filter((row) => row.count!.above!([1])),
    refused("count", "integer", "a number", "array"),
  );
  await expectDataError(
    filter((row) => row.label!.like!({ pattern: "%" })),
    refused("label", "text", "a string"),
  );

  // A key, by get(), find(), byId() and by.<name>().
  for (const lookup of [
    () => database.rows.get({ id: { contains: "x" } } as never),
    () => database.rows.find({ id: { gt: 1 } } as never),
    () => database.rows.byId({ a: 1 } as never).first(),
  ]) {
    expect(await lookup().catch((caught: unknown) => caught)).toMatchObject({
      message:
        'symmetria: primary key "id" is integer and takes a number, received an object',
      code: "SYMMETRIA_INVALID_VALUE",
      table: "rows",
      column: "id",
    });
  }
  await expect(
    database.rows.find({ label: { contains: "x" } } as never),
  ).rejects.toThrow(
    'symmetria: unique key "label" is text and takes a string, received an object',
  );
  await expect(
    database.rows.by.label({ equals: "x" } as never).maybeOne(),
  ).rejects.toThrow(
    'symmetria: unique key "label" is text and takes a string, received an object',
  );

  // A prepared parameter, when it is bound.
  const byLabel = prepare({ label: text, least: int }, (parameters) =>
    database.rows(({ id }) => ({ id }), {
      where: ({ label, count }) => [
        label.is(parameters.label),
        count.atLeast(parameters.least),
      ],
    }),
  );

  expect(() => byLabel.toSQL({ label: { a: 1 } as never, least: 1 })).toThrow(
    'symmetria: parameter "label" is text and takes a string, received an object',
  );
  expect(() => byLabel.toSQL({ label: "x", least: [1] as never })).toThrow(
    'symmetria: parameter "least" is integer and takes a number, received an array',
  );
  expect(byLabel.toSQL({ label: "x", least: 1 }).parameters).toEqual(["x", 1]);

  // A default, when the schema is built.
  expect(() =>
    schema({ rows: table({ id: int.auto, n: int.default({} as never) }) }),
  ).toThrow(
    'symmetria: the default of "rows.n" is not a value the column takes (the column is integer and takes a number, received an object)',
  );

  // What every column still takes: its own values, a Date, bytes, a column,
  // an expression, a subquery and a parameter.
  const moment = new Date("2026-01-02T03:04:05Z");
  const written = database.rows
    .insert({
      label: "x",
      code: "c",
      count: 1,
      small: 2,
      views: 3n,
      ratio: 1.5,
      price: "9.99",
      done: true,
      kind: "b",
      key: "018f3f6e-7b6a-7c3e-8f0a-0123456789ab",
      day: moment as never,
      at: moment,
      span: "1 day",
      host: "10.0.0.1",
      blob: new Uint8Array([1, 2]),
      tags: ["a", "b"],
      meta: { gt: 1, set: [1], increment: 2 },
      place: { x: 1, y: 2 },
      area: { type: "Point", coordinates: [1, 2] },
      amount: "5.00",
    })
    .toSQL();

  expect(written.parameters).toEqual([
    "x",
    "c",
    1,
    2,
    "3",
    1.5,
    "9.99",
    true,
    "b",
    "018f3f6e-7b6a-7c3e-8f0a-0123456789ab",
    "2026-01-02",
    "2026-01-02T03:04:05.000Z",
    "1 day",
    "10.0.0.1",
    new Uint8Array([1, 2]),
    ["a", "b"],
    '{"gt":1,"set":[1],"increment":2}',
    "(1,2)",
    { type: "Point", coordinates: [1, 2] },
    "5.00",
  ]);
  expect(
    database
      .rows(({ id }) => ({ id }), {
        where: ({ at, day, blob, tags, meta, place, area, count, views }) => [
          at.is(moment),
          day.is(moment as never),
          blob.is(Buffer.from([1])),
          tags.is(["a"]),
          tags.contains(["a"]),
          meta.is({ in: [1] }),
          meta.is([1, 2]),
          meta.contains({ a: { b: 1 } }),
          place.is({ x: 1, y: 2 }),
          area.is({ type: "Point" } as never),
          count.is(views as never),
          count.in([1, 2]),
          count.in(database.rows(({ count }) => ({ count }))),
        ],
      })
      .toSQL().parameters,
  ).toEqual([
    "2026-01-02T03:04:05.000Z",
    "2026-01-02",
    new Uint8Array([1]),
    ["a"],
    ["a"],
    '{"in":[1]}',
    "[1,2]",
    '{"a":{"b":1}}',
    "(1,2)",
    { type: "Point" },
    1,
    2,
  ]);
});

test("schema forms of other libraries are refused with the spelling a table has here", () => {
  const loose = <Value>(value: unknown) => value as Value;
  type Called = (...values: unknown[]) => never;

  // oneOf(["a", "b"]) declared one label that was a list.
  expect(() => loose<Called>(oneOf)(["draft", "published"])).toThrow(
    'symmetria: oneOf() takes its labels as arguments, not as a list: write oneOf("draft", "published")',
  );
  expect(() => loose<Called>(oneOf)("status", ["draft", "published"])).toThrow(
    'symmetria: oneOf() takes its labels as arguments, not as a list: write oneOf("draft", "published"); the PostgreSQL type is named with oneOf("draft", "published").typeName("status")',
  );
  expect(oneOf("draft", "published").definition.enumerationValues).toEqual([
    "draft",
    "published",
  ]);

  // A string default is a value, never SQL.
  const sqlText = (given: string, type: string, write: string) =>
    `symmetria: default(${JSON.stringify(given)}) declares the text ${JSON.stringify(given)} as the default value, and a ${type} column takes no such text: a string is a value, not SQL. Write ${write} for a SQL expression`;

  expect(() => timestamptz.default("now()" as never)).toThrow(
    sqlText("now()", "timestamptz", "timestamptz.now, or default(sql`now()`)"),
  );
  expect(() => timestamptz.default("CURRENT_TIMESTAMP" as never)).toThrow(
    sqlText(
      "CURRENT_TIMESTAMP",
      "timestamptz",
      "timestamptz.now, or default(sql`CURRENT_TIMESTAMP`)",
    ),
  );
  expect(() => timestamp(3).nullable.default(" NOW( ) " as never)).toThrow(
    sqlText(
      " NOW( ) ",
      "timestamp(3)",
      "timestamp(3).now, or default(sql`NOW( )`)",
    ),
  );
  expect(() => date.default("CURRENT_DATE")).toThrow(
    sqlText("CURRENT_DATE", "date", "default(sql`CURRENT_DATE`)"),
  );
  expect(() => uuid.default("gen_random_uuid()")).toThrow(
    sqlText(
      "gen_random_uuid()",
      "uuid",
      "uuid.v4, or default(sql`gen_random_uuid()`)",
    ),
  );
  expect(() => int.default("nextval('s')" as never)).toThrow(
    sqlText("nextval('s')", "integer", "default(sql`nextval('s')`)"),
  );
  // now() and today() are expressions of a query; a default is a value or SQL.
  const expression = (write: string) =>
    `symmetria: default() takes a value, and it is given an expression of a query, such as now() or today(). Write ${write}`;

  expect(() => timestamptz.default(now() as never)).toThrow(
    expression(
      "timestamptz.now for DEFAULT now(), or default(sql`…`) for another SQL expression",
    ),
  );
  expect(() =>
    timestamp(3).nullable.default(now().plus("1 day") as never),
  ).toThrow(
    expression(
      "timestamp(3).now for DEFAULT now(), or default(sql`…`) for another SQL expression",
    ),
  );
  expect(() => date.default(today() as never)).toThrow(
    expression(
      "default(sql`CURRENT_DATE`) for the current date, or default(sql`…`) for another SQL expression",
    ),
  );
  expect(() => text.default(now() as never)).toThrow(
    expression("default(sql`…`) for a SQL expression"),
  );
  expect(date.default(sql`CURRENT_DATE`).definition.default).toEqual({
    kind: "sql",
    sql: "CURRENT_DATE",
  });

  // A value of the column, text that only looks like SQL in a text column,
  // a label, a document, and SQL written as SQL.
  for (const column of [
    timestamptz.default(new Date(0)),
    timestamptz.default("2026-01-01T00:00:00Z" as never),
    timestamptz.default("now" as never),
    timestamptz.default("infinity" as never),
    date.default("2026-01-01"),
    date.default("today"),
    interval.default("1 day"),
    numeric(6, 2).default("0.00"),
    text.default("now()"),
    text.default("CURRENT_TIMESTAMP"),
    varchar(40).default("lower(x)"),
    oneOf("now()", "later").default("now()"),
    jsonb<string>().default("now()"),
    text.array.default(["now()"]),
    customType<string>("stamp", {
      encode: (value) => value,
      decode: String,
    }).default("now()"),
    timestamptz.default(sql`now()`),
    uuid.default(sql`gen_random_uuid()`),
    timestamptz.now,
  ]) {
    expect(column.kind).toBe("column");
  }
  expect(timestamptz.default(sql`now()`).definition.default).toEqual({
    kind: "sql",
    sql: "now()",
  });

  // table("users", { … }) is Drizzle's signature.
  expect(() => loose<Called>(table)("users", { id: int.auto })).toThrow(
    'symmetria: table() takes the columns alone: table({ id: int.auto, … }), not table("users", { … }). A table is named by its key in schema({ users }); .named("users") sets another SQL name, and indexes are declared with .indexes(…)',
  );
  // What is refused is that first argument, never a number of arguments:
  // map() passes an index and the list after each definition.
  expect(
    [
      { id: int.auto, name: text },
      { id: int.auto, label: text },
    ].map(table),
  ).toHaveLength(2);
  expect(
    Object.keys(
      schema(
        Object.fromEntries(
          Object.entries({ first: { id: int.auto }, second: { id: int.auto } })
            .map(([name, columns]) => [name, columns] as const)
            .map(([name, columns], ...rest) => [
              name,
              loose<Called>(table)(columns, ...rest),
            ]),
        ) as never,
      ).$snapshot().tables,
    ),
  ).toHaveLength(2);
  expect(() => loose<Called>(table)()).toThrow(
    "table() takes the columns alone",
  );
  expect(() => loose<Called>(table)([int.auto])).toThrow(
    "table() takes the columns alone",
  );
  expect(
    schema({ users: table({ id: int.auto }).named("app_users") }).$snapshot()
      .tables[0]?.sqlName,
  ).toBe("app_users");

  // A column and its modifiers are properties, not calls.
  const called = (spelling: string, name = "") =>
    `symmetria: ${spelling} is a column, not a function: write ${spelling} without the parentheses. A column and its modifiers are properties (int.auto, text.unique, int.primaryKey, text.nullable, text.array); only default(value), named("sql_name"), collate(…), numeric(10, 2), varchar(255) and timestamptz(3) take arguments. A column is NOT NULL unless it ends in .nullable${name}`;

  expect(() => loose<Called>(int)()).toThrow(called("int"));
  expect(() => loose<Called>(text)()).toThrow(called("text"));
  expect(() => loose<Called>(bool)()).toThrow(called("bool"));
  expect(() => loose<Called>(doublePrecision)()).toThrow(
    called("doublePrecision"),
  );
  expect(() => loose<Called>(int.primaryKey)()).toThrow(
    called("int.primaryKey"),
  );
  expect(() => loose<Called>(int.auto)()).toThrow(called("int.auto"));
  expect(() => loose<Called>(text.unique.nullable)()).toThrow(
    called("text.unique.nullable"),
  );
  expect(() => loose<Called>(text.array)()).toThrow(called("text.array"));
  expect(() => loose<Called>(timestamptz.now)()).toThrow(
    called("timestamptz.now"),
  );
  expect(() => loose<Called>(bool.default(true))()).toThrow(
    called("bool.default(…)"),
  );
  expect(() => loose<Called>(numeric(10, 2).nullable)()).toThrow(
    called("numeric(10,2).nullable"),
  );
  expect(() => loose<Called>(oneOf("a", "b"))()).toThrow(called("oneOf(…)"));
  // Drizzle names the column in the call.
  expect(() => loose<Called>(text)("full_name")).toThrow(
    called(
      "text",
      ', and its SQL name comes from its key in table({ … }) (camelCase becomes snake_case): .named("full_name") sets another',
    ),
  );
  expect(() => loose<Called>(varchar)("name", { length: 255 })).toThrow(
    'symmetria: varchar("name", …) is another library\'s form: write varchar(255), or varchar without a limit. A column\'s SQL name comes from its key in table({ … }) (camelCase becomes snake_case); .named("name") sets another',
  );
  expect(() => loose<Called>(varchar)({ length: 255 })).toThrow(
    "symmetria: varchar({ … }) is another library's form: write varchar(255), or varchar without a limit",
  );
  expect(() => loose<Called>(numeric)({ precision: 10, scale: 2 })).toThrow(
    "symmetria: numeric({ … }) is another library's form: write numeric(10, 2) for a precision and scale, or numeric alone",
  );
  expect(() => loose<Called>(timestamptz)("created_at")).toThrow(
    'symmetria: timestamptz("created_at") is another library\'s form: write timestamptz, or timestamptz(3) for a precision. A column\'s SQL name comes from its key in table({ … }) (camelCase becomes snake_case); .named("created_at") sets another',
  );
  // The call forms the builders do have.
  expect(timestamptz(3).definition.sqlType).toBe("timestamptz(3)");
  expect(
    loose<() => typeof timestamptz>(timestamptz)().definition.sqlType,
  ).toBe("timestamptz");
  expect(varchar(255).definition.sqlType).toBe("varchar(255)");
  expect(numeric(10, 2).definition.sqlType).toBe("numeric(10,2)");
  expect(loose<() => typeof numeric>(numeric)().definition.sqlType).toBe(
    "numeric",
  );

  // Modifiers other libraries have, called or left uncalled in a table.
  const modifier = (name: string, instead: string) =>
    `symmetria: ${name}() is another library's column modifier: ${instead}`;
  type Modified = Record<string, Called>;

  expect(() => loose<Modified>(text).notNull!()).toThrow(
    modifier(
      "notNull",
      "a column is NOT NULL already, so remove it; .nullable is the opposite",
    ),
  );
  expect(() => loose<Modified>(text.unique).notNull!()).toThrow(
    "notNull() is another library's column modifier",
  );
  // `optional` and `nullish` are what a validation schema answers to: code
  // that asks a value whether it is one must hear "no" from a column.
  expect(typeof loose<Modified>(text).optional).toBe("undefined");
  expect("nullish" in text).toBe(false);
  expect(() => loose<Modified>(timestamptz).defaultNow!()).toThrow(
    modifier("defaultNow", "write timestamptz.now for DEFAULT now()"),
  );
  expect(() => loose<Modified>(int).autoincrement!()).toThrow(
    modifier(
      "autoincrement",
      "write int.auto (or bigint.auto) for an identity column",
    ),
  );
  expect(() => loose<Modified>(uuid).defaultRandom!()).toThrow(
    modifier("defaultRandom", "write uuid.v4 for DEFAULT gen_random_uuid()"),
  );
  expect(() => loose<Modified>(int).references!(() => int)).toThrow(
    modifier(
      "references",
      "a foreign key is declared by naming the table, author: one(users.posts) or author: users, which creates authorId",
    ),
  );
  expect(() =>
    schema({
      users: table({
        id: int.auto,
        name: loose<Modified>(text).notNull as never,
      }),
    }),
  ).toThrow("notNull() is another library's column modifier");

  // Columns are what they were: their members are their own, a call
  // signature is in no type, and tables take the callable builders as before.
  expect(Object.keys(text)).toEqual(["kind", "definition", "brand"]);
  expect(Object.keys(text.nullable)).toEqual(["kind", "definition", "brand"]);
  expect(Object.hasOwn(text, "notNull")).toBe(false);
  expect(Object.isFrozen(text.nullable)).toBe(true);
  expect(text.nullable.definition).toEqual({
    sqlType: "text",
    notNull: false,
    unique: false,
    primaryKey: false,
  });
  expect(inspect(int.primaryKey)).toStartWith("[Function: int.primaryKey] {");
  // @ts-expect-error a column has no call signature
  expect(() => int()).toThrow("int is a column, not a function");
  expect(
    createSchemaSQL(
      schema({
        events: table({
          id: int.auto,
          name: text,
          note: text.nullable,
          at: timestamptz,
          score: numeric,
          code: varchar,
        }),
      }).$snapshot(),
    )
      .map((statement) => statement.sql)
      .join("\n"),
  ).toContain(
    '"id" integer GENERATED ALWAYS AS IDENTITY NOT NULL,\n  "name" text NOT NULL,\n  "note" text,\n  "at" timestamptz NOT NULL,\n  "score" numeric NOT NULL,\n  "code" varchar NOT NULL,',
  );
});
