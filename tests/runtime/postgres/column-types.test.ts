import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  schema,
  table,
  sql,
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
  one,
  many,
  customType,
  createDatabase,
  prepare,
  jsonb,
  coalesce,
  type Decimal,
} from "../../../packages/runtime/src";
import { testDatabase } from "../../support/postgres";

const owners = table({ id: int.auto, name: text });
const samples = table({
  id: smallint.auto,
  owner: owners,
  weight: real,
  ratio: doublePrecision.nullable,
  born: date,
  dates: date.array,
  at: time,
  ttl: interval,
  payload: bytea,
  chunks: bytea.array.nullable,
  address: inet.nullable,
  hosts: inet.array.default([]),
  ranks: smallint.array,
});
const preferences = table({
  id: int.auto,
  settings: jsonb<{ theme: string } | null>().default(null),
  draft: jsonb<{ theme: string }>().nullable.default(null),
});
const model = schema({ owners, samples, preferences });

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "validated documents keep JSON null distinct from missing values",
  async () => {
    const document = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: (input: unknown) => ({
          value: typeof input === "string" ? `"${input}"` : String(input),
        }),
        types: undefined as unknown as {
          input: unknown;
          output: string | null;
        },
      },
    };
    const isolated = await testDatabase({
      url: databaseUrl!,
      schema: schema({
        notes: {
          id: int,
          doc: jsonb(document),
          draft: jsonb(document).nullable,
          items: jsonb(document).array,
        },
      }),
      prefix: "symmetria_json_null",
    });
    const db = isolated.database;
    try {
      const shape = db.notes.shape((r) => ({
        doc: r.doc,
        draft: r.draft,
        first: r.items.path(0),
        missing: r.items.path(1),
      }));
      const expected = {
        doc: "null",
        draft: null,
        first: "null",
        missing: null,
      };
      expect(
        await db.notes
          .insert({ id: 1, doc: null, draft: null, items: [null] })
          .returning(shape),
      ).toEqual(expected);
      expect(await db.notes(shape).one()).toEqual(expected);
      expect(
        await db
          .notes(shape)
          .cte("kept")((r) => ({ ...r }))
          .one(),
      ).toEqual(expected);
      expect(await db.$batch((db) => [db.notes(shape).one()])).toEqual([
        expected,
      ]);
      // Older writes can have a SQL NULL element alongside a JSON null.
      // Reading the whole array must agree with reading the two positions.
      await isolated.driver.execute({
        sql: `UPDATE notes SET items = ARRAY['null'::jsonb, NULL, '"null"'::jsonb]`,
        parameters: [],
      });
      const values = db.notes.shape((r) => ({
        items: r.items,
        first: r.items.path(0),
        second: r.items.path(1),
      }));
      const mixed = {
        items: ["null", null, '"null"'],
        first: "null",
        second: null,
      };
      expect(await db.notes(values).one()).toEqual(mixed);
      expect(await db.$batch((b) => [b.notes(values).one()])).toEqual([mixed]);
      expect(await db.notes(values, { distinct: true }).one()).toEqual(mixed);
      const boxed = db.notes.shape((r) => ({
        id: r.id,
        __symmetria_json_3: r.id,
        box: {
          doc: r.doc,
          draft: r.draft,
          items: r.items,
          first: r.items.path(0),
          second: r.items.path(1),
        },
      }));
      const boxes = db.notes(boxed);
      const nested = { doc: "null", draft: null, ...mixed };
      for (const source of [
        boxes.as("carried"),
        boxes.cte("carried", { materialized: true }),
      ]) {
        expect(
          await source((r) => ({
            box: r.box,
            first: r.box.path("items", 0),
            second: r.box.path("items", 1),
            missing: r.box.path("items", 3),
            alias: r.__symmetria_json_3,
            raw: sql.of(jsonb<unknown>())`${r.box}`,
          })).one(),
        ).toEqual({
          box: nested,
          first: "null",
          second: null,
          missing: null,
          alias: 1,
          raw: {
            doc: null,
            draft: null,
            items: [null, null, "null"],
            first: null,
            second: null,
          },
        });
      }
      expect(
        await db
          .notes((r, { leftJoin }) => {
            const other = leftJoin(boxes.cte("absent"), (s) =>
              s.id.is(r.id.plus(1)),
            );
            return { box: other.box };
          })
          .one(),
      ).toEqual({ box: null });
      expect((await boxes.one()).box).toEqual(nested);
      expect((await db.notes(boxed, { distinct: true }).one()).box).toEqual(
        nested,
      );
      expect(
        (await db.notes(boxed, { groupBy: (r) => [r.id] }).one()).box,
      ).toEqual(nested);
      const update = prepare({ doc: jsonb(document) }, (p) =>
        db.notes
          .byId(1)
          .update({ doc: p.doc, draft: p.doc })
          .returning("doc", "draft"),
      );
      let calls = 0;
      expect(await update({ doc: { toJSON: () => String(++calls) } })).toEqual([
        { doc: '"1"', draft: '"1"' },
      ]);
      expect(calls).toBe(1);
      // DISTINCT and its ORDER BY still compare the original jsonb values.
      await isolated.driver.execute({
        sql: `INSERT INTO notes (id, doc, items) VALUES (2, '1.00', '{}'), (3, '1', '{}'), (4, 'null', '{}')`,
        parameters: [],
      });
      expect(
        await db.notes((r) => ({ doc: r.doc }), {
          distinct: true,
          orderBy: (r) => r.doc.asc,
        }),
      ).toEqual([{ doc: "null" }, { doc: '"1"' }, { doc: "1" }]);
      const unique = db.notes((r) => ({ box: { doc: r.doc } }), {
        distinct: true,
      });
      expect(await unique.count()).toBe(3);
      expect(await unique).toHaveLength(3);
      await isolated.driver.execute({
        sql: `UPDATE notes SET draft = 'null' WHERE id = 4`,
        parameters: [],
      });
      const drafts = db.notes((r) => ({ box: { draft: r.draft } }), {
        distinct: true,
      });
      expect(await drafts.count()).toBe(3);
      expect(await drafts).toEqual(
        expect.arrayContaining([
          { box: { draft: null } },
          { box: { draft: "null" } },
          { box: { draft: '"1"' } },
        ]),
      );
    } finally {
      await isolated.close();
    }
  },
);

describe.skipIf(!databaseUrl)("first-class column types on PostgreSQL", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
  let database: typeof isolated.database;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: model,
      prefix: "symmetria_types",
      max: 1,
    });
    database = isolated.database;
    await database.owners.insert({ name: "Ada" });
  });

  afterAll(async () => {
    await isolated?.close();
  });

  const row = {
    ownerId: 1,
    weight: 1.5,
    ratio: null,
    born: "2024-01-31",
    dates: ["2024-01-01", "2024-12-31"],
    at: "12:30:00",
    ttl: "1 day 02:00:00",
    payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    chunks: [new Uint8Array([1]), new Uint8Array([2, 3])],
    address: "10.0.0.1",
    hosts: ["::1", "192.168.0.0/24"],
    ranks: [1, 2, 3],
  };

  test("values round-trip through writes, reads, RETURNING and nested JSON", async () => {
    const inserted = await database.samples
      .insert(row)
      .returning((sample) => ({ ...sample }));

    expect(inserted).toEqual({ id: 1, ...row });
    expect(typeof inserted.id).toBe("number");

    const read = await database.samples
      .byId(1)((sample) => ({
        born: sample.born,
        at: sample.at,
        ttl: sample.ttl,
        payload: sample.payload,
        weight: sample.weight,
        dates: sample.dates,
        chunks: sample.chunks,
        hosts: sample.hosts,
        ranks: sample.ranks,
      }))
      .one();
    expect(read).toEqual({
      born: row.born,
      at: row.at,
      ttl: row.ttl,
      payload: row.payload,
      weight: row.weight,
      dates: row.dates,
      chunks: row.chunks,
      hosts: row.hosts,
      ranks: row.ranks,
    });

    // Nested JSON delivers PostgreSQL's text forms; the codecs decode them too.
    const nested = await database.owners((owner) => ({
      samples: owner.samples((sample) => ({
        born: sample.born,
        ttl: sample.ttl,
        payload: sample.payload,
        weight: sample.weight,
        ranks: sample.ranks,
      })),
    }));
    expect(nested).toEqual([
      {
        samples: [
          {
            born: row.born,
            ttl: row.ttl,
            payload: row.payload,
            weight: row.weight,
            ranks: row.ranks,
          },
        ],
      },
    ]);
  });

  test("floats keep NaN and infinities, filters bind native values", async () => {
    await database.samples.insert({
      ...row,
      weight: Number.NaN,
      ratio: Number.POSITIVE_INFINITY,
      born: "2023-06-15",
      payload: new Uint8Array([0x00]),
      address: "::1",
      chunks: null,
    });
    const floats = await database.samples(
      (sample) => ({ weight: sample.weight, ratio: sample.ratio }),
      {
        where: (sample) => sample.id.is(2),
      },
    );
    expect(floats[0]!.weight).toBeNaN();
    expect(floats[0]!.ratio).toBe(Number.POSITIVE_INFINITY);

    expect(
      await database.samples((sample) => ({ id: sample.id }), {
        where: (sample) => sample.payload.is(new Uint8Array([0x00])),
      }),
    ).toEqual([{ id: 2 }]);
    expect(
      await database.samples((sample) => ({ id: sample.id }), {
        where: (sample) => sample.address.is("::1"),
      }),
    ).toEqual([{ id: 2 }]);
    expect(
      await database.samples((sample) => ({ id: sample.id }), {
        where: (sample) => sample.born.below("2024-01-01"),
      }),
    ).toEqual([{ id: 2 }]);
    expect(
      await database.samples(
        (sample) => ({
          year: sql<number>`extract(year from ${sample.born})::int`,
        }),
        {
          where: (sample) => sample.id.is(1),
        },
      ),
    ).toEqual([{ year: 2024 }]);
  });

  test("a null default of a non-nullable JSON column stores JSON null, as a written null does", async () => {
    await database.preferences.insert([{}, { settings: null, draft: null }]);

    const stored = await isolated.driver.execute({
      sql: "SELECT settings::text AS settings, draft IS NULL AS draft FROM preferences ORDER BY id",
      parameters: [],
    });

    expect(Array.isArray(stored) ? stored : stored.rows).toEqual([
      { settings: "null", draft: true },
      { settings: "null", draft: true },
    ]);
    expect(
      await database.preferences({ where: { settings: null } }).count(),
    ).toBe(2);
  });

  test("keyset pages order by date columns in both directions", async () => {
    const feed = database.samples(
      (sample) => ({ id: sample.id, born: sample.born }),
      {
        orderBy: (sample) => [sample.born.descending, sample.id.ascending],
      },
    );
    const first = await feed.page({ size: 1 });
    const second = await feed.page({ size: 1, after: first.nextCursor });
    const back = await feed.page({ size: 1, before: second.previousCursor });

    expect(first.items).toEqual([{ id: 1, born: "2024-01-31" }]);
    expect(second.items).toEqual([{ id: 2, born: "2023-06-15" }]);
    expect(back.items).toEqual(first.items);
  });
});

describe.skipIf(!databaseUrl)("customType() spellings and base types", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase>>;
  const execute = (sqlText: string) =>
    isolated.driver.execute({ sql: sqlText, parameters: [] });

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: schema({ placeholder: table({ id: int.auto }) }),
      prefix: "symmetria_custom",
      max: 1,
    });

    for (const statement of [
      "CREATE DOMAIN amount AS numeric(30,10)",
      "CREATE DOMAIN big_id AS bigint",
      "CREATE DOMAIN moment AS timestamptz",
      "CREATE DOMAIN day AS date",
      "CREATE DOMAIN flag AS boolean",
      "CREATE DOMAIN doc AS jsonb",
      "CREATE TABLE owners (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)",
      `CREATE TABLE entries (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        owner_id integer NOT NULL REFERENCES owners,
        int8 int8 NOT NULL, upper_bigint BIGINT NOT NULL, decimal decimal(30,10) NOT NULL,
        int8s int8[] NOT NULL, bool bool NOT NULL, upper_uuid UUID NOT NULL,
        amount amount NOT NULL, big big_id NOT NULL, at moment NOT NULL, day day NOT NULL,
        flag flag NOT NULL, amounts amount[] NOT NULL, flags flag[] NOT NULL,
        docs doc[] NOT NULL, dec_value dec(30,10) NOT NULL,
        int8_array _int8 NOT NULL)`,
    ]) {
      await execute(statement);
    }
  });

  afterAll(async () => {
    await isolated?.close();
  });

  const asBigint = (sqlType: string) =>
    customType<bigint>(sqlType, {
      encode: (value) => value.toString(),
      decode: (value) => BigInt(String(value)),
    });
  const asText = (sqlType: string) =>
    customType<string>(sqlType, {
      encode: (value) => value,
      decode: (value) => String(value),
    });
  const same = <Value>(sqlType: string) =>
    customType<Value>(sqlType, {
      encode: (value) => value,
      decode: (value) => value as Value,
    });

  const owners = table({ id: int.auto, name: text, entries: many });
  const entries = table({
    id: int.auto,
    owner: one(owners.entries),
    int8: asBigint("int8"),
    upperBigint: asBigint("BIGINT"),
    decimal: asText("decimal(30,10)"),
    int8s: customType<bigint[]>("int8[]", {
      encode: (value) => value.map(String),
      decode: (value) =>
        (value as unknown[]).map((item) => BigInt(String(item))),
    }),
    bool: same<boolean>("bool"),
    upperUuid: same<string>("UUID"),
    amount: customType<Decimal>("amount", { base: "numeric(30,10)" }),
    big: customType<bigint>("big_id", { base: "bigint" }),
    at: customType<Date>("moment", { base: "timestamptz" }),
    day: customType<string>("day", { base: "date" }),
    flag: customType<boolean>("flag", { base: "boolean" }),
    amounts: customType<Decimal>("amount", { base: "numeric(30,10)" }).array,
    // A domain's array has a type of its own, which both drivers read as text.
    flags: customType<boolean>("flag", { base: "boolean" }).array,
    docs: customType<unknown>("doc", { base: "jsonb" }).array,
    // SQL's DEC, and int8[] by the name of its array type.
    decValue: asText("dec(30,10)"),
    int8Array: customType<bigint[]>("_int8", {
      encode: (value) => value.map(String),
      decode: (value) =>
        (value as unknown[]).map((item) => BigInt(String(item))),
    }),
  });
  const values = {
    int8: 9007199254740993n,
    upperBigint: 9007199254740993n,
    decimal: "1234567890.0123456789",
    int8s: [9007199254740993n],
    bool: true,
    upperUuid: "11111111-1111-4111-8111-111111111111",
    amount: "1234567890.0123456789" as Decimal,
    big: 9007199254740993n,
    at: new Date("2026-01-02T03:04:05.678Z"),
    day: "2026-01-02",
    flag: true,
    amounts: ["9007199254740993.0000000001" as Decimal],
    flags: [true, false],
    docs: [{ k: [1, true] }, "text", null] as unknown[],
    decValue: "12345678901234567890.1234567891",
    int8Array: [9007199254740993n],
  };

  test("values keep their precision and type at the top level, nested, in $batch, DISTINCT and RETURNING", async () => {
    const database = createDatabase({
      schema: schema({ owners, entries }),
      driver: isolated.driver,
    });
    await database.owners.insert({ name: "Ada" });
    const {
      id: _id,
      ownerId: _owner,
      ...returned
    } = await database.entries.insert({ ownerId: 1, ...values }).returning();
    const shape = database.entries.shape((entry) => ({
      int8: entry.int8,
      upperBigint: entry.upperBigint,
      decimal: entry.decimal,
      int8s: entry.int8s,
      bool: entry.bool,
      upperUuid: entry.upperUuid,
      amount: entry.amount,
      big: entry.big,
      at: entry.at,
      day: entry.day,
      flag: entry.flag,
      amounts: entry.amounts,
      flags: entry.flags,
      docs: entry.docs,
      decValue: entry.decValue,
      int8Array: entry.int8Array,
    }));
    const top = (await database.entries(shape))[0]!;
    const nested = (
      await database.owners((owner) => ({ entries: owner.entries(shape) }))
    )[0]!.entries[0]!;
    const [batched] = await database.$batch((db) => [
      db.entries(shape).first(),
    ]);
    const distinct = (
      await database.entries(
        (entry) => ({
          row: {
            int8: entry.int8,
            decimal: entry.decimal,
            amount: entry.amount,
            at: entry.at,
            decValue: entry.decValue,
            int8Array: entry.int8Array,
          },
        }),
        { distinct: true },
      )
    )[0]!.row;

    expect(top).toEqual(values);
    expect(returned).toEqual(values);
    expect(nested).toEqual(values);
    expect(batched).toEqual(values);
    // What a read returns writes back unchanged.
    await database.entries
      .byId(1)
      .update({ amounts: top.amounts, flags: top.flags, docs: top.docs });
    expect((await database.entries(shape))[0]).toEqual(values);
    expect(distinct).toEqual({
      int8: values.int8,
      decimal: values.decimal,
      amount: values.amount,
      at: values.at,
      decValue: values.decValue,
      int8Array: values.int8Array,
    });
  });

  test("aggregates, arithmetic and filters follow the type, not its spelling", async () => {
    const database = createDatabase({
      schema: schema({ owners, entries }),
      driver: isolated.driver,
    });
    const extremes = await database.entries.aggregate(
      (entry, { minimum, maximum }) => ({
        bool: maximum(entry.bool),
        uuid: minimum(entry.upperUuid),
        flag: minimum(entry.flag),
        amount: maximum(entry.amount),
        at: maximum(entry.at),
      }),
    );

    expect(extremes).toEqual({
      bool: true,
      uuid: values.upperUuid,
      flag: true,
      amount: values.amount,
      at: values.at,
    });
    expect(
      await database.entries((entry) => ({ next: entry.big.plus(1n) }), {
        where: (entry) => entry.big.is(9007199254740993n),
      }),
    ).toEqual([{ next: 9007199254740994n }]);
    expect(
      await database.owners((owner) => ({
        entries: owner.entries((entry) => ({ id: entry.id }), {
          where: (entry) => entry.amount.above("1234567890.0123456788"),
        }),
      })),
    ).toEqual([{ entries: [{ id: 1 }] }]);
  });
});

describe.skipIf(!databaseUrl)("arrays of jsonb(schema)", () => {
  type Stored = { at: string; count: string };
  type Read = { at: Date; count: bigint };
  // Stores text, reads a Date and a bigint, as a transforming schema does.
  const event = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate: (
        value: unknown,
      ): { value: Read } | { issues: { message: string }[] } => {
        const input = value as Partial<Stored> | null;

        return typeof input?.at === "string" && typeof input.count === "string"
          ? { value: { at: new Date(input.at), count: BigInt(input.count) } }
          : { issues: [{ message: "not a stored event" }] };
      },
      types: undefined as
        | { readonly input: Stored; readonly output: Read }
        | undefined,
    },
  };
  const books = table({ id: int.auto, logs: many });
  const logs = table({
    id: int.auto,
    book: one(books.logs),
    history: jsonb(event).array,
    drafts: jsonb(event).array.nullable,
  });
  const eventModel = schema({ books, logs });
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof eventModel>>>;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: eventModel,
      prefix: "symmetria_events",
      max: 1,
    });
  });

  afterAll(async () => {
    await isolated?.close();
  });

  test("an element by its index reads through the schema, a path inside it the stored JSON", async () => {
    const { database } = isolated;
    const first = { at: "2026-01-01T00:00:00Z", count: "7" };
    const second = { at: "2026-02-01T00:00:00Z", count: "8" };
    const read = (stored: Stored): Read => ({
      at: new Date(stored.at),
      count: BigInt(stored.count),
    });

    await database.books.insert({
      logs: { create: [{ history: [first, second], drafts: null }] },
    });

    const [top] = await database.logs((log) => ({
      item: log.history.path(0),
      at: log.history.path(0, "at"),
      inside: log.history.path(1).path("count"),
      beyond: log.history.path(9),
      draft: log.drafts.path(0),
      fallback: coalesce(log.drafts.path(0), second),
    }));
    // The types say the same: a Date is read off the element without a cast.
    const year: number | undefined = top!.item?.at.getUTCFullYear();

    expect(top).toEqual({
      item: read(first),
      at: first.at,
      inside: "8",
      beyond: null,
      draft: null,
      fallback: read(second),
    });
    expect(year).toBe(2026);

    // Through a CTE, its nested object and a collection's rows alike.
    const kept = database
      .logs((log) => ({
        id: log.id,
        history: log.history,
        item: log.history.path(1),
        box: { history: log.history },
      }))
      .cte("kept");

    expect(
      await kept((row) => ({
        item: row.history.path(0),
        at: row.history.path(0, "at"),
        kept: row.item,
        boxed: row.box.path("history", 1),
        boxedAt: row.box.path("history", 1, "at"),
      })),
    ).toEqual([
      {
        item: read(first),
        at: first.at,
        kept: read(second),
        boxed: read(second),
        boxedAt: second.at,
      },
    ]);
    expect(
      await database.books((book) => {
        const rows = book.logs((log) => ({ history: log.history }));

        return {
          item: rows.path(0, "history", 0),
          at: rows.path(0, "history", 0, "at"),
        };
      }),
    ).toEqual([{ item: read(first), at: first.at }]);
    // The element compares as it is stored.
    expect(
      await database.logs((log) => ({ id: log.id }), {
        where: (log) => log.history.path(1).is(second),
      }),
    ).toEqual([{ id: 1 }]);
    await expect(
      database.logs
        .byId(1)
        .update({ history: [null as never] })
        .execute(),
    ).rejects.toThrow("not a stored event");
    await isolated.driver.execute({
      sql: `UPDATE logs SET history = ARRAY['null'::jsonb] WHERE id = 1`,
      parameters: [],
    });
    await expect(database.logs.get(1)).rejects.toThrow("not a stored event");
    await expect(
      database.logs((r) => ({ item: r.history.path(0) })).one(),
    ).rejects.toThrow("not a stored event");
  });
});
