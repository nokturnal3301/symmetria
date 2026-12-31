import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createDatabase,
  schema,
  table,
  customType,
  int,
  bool,
  count,
  sum,
  average,
  lag,
  lead,
  bigint,
  real,
  doublePrecision,
  numeric,
  prepare,
  uuid,
  DuplicateConflictKeyError,
  oneOf,
  text,
  timestamp,
  timestamptz,
  date,
  varchar,
  inet,
  interval,
  jsonb,
  not,
  or,
  sql,
  coalesce,
  dateTrunc,
} from "../../../packages/runtime/src";
import { postgres as pg } from "../../../packages/runtime/src/entries/pg";
import { testDatabase as isolatedDatabase } from "../../../packages/kit/src/testing";
import { postgres, testDatabase } from "../../support/postgres";
import { hasExtension } from "../../support/extensions";

const things = table({
  id: int.auto,
  code: varchar(5),
  price: numeric(10, 2),
  state: oneOf("draft", "published").default("draft"),
  codes: varchar(5).array.default([]),
  note: text.nullable,
});
const code = customType<string>("char(5)", {
  encode: (value: string) => value,
  decode: (value: unknown) => String(value),
});
const prices = table({ amount: numeric(10, 2).primaryKey, note: text });
const tokens = table({ id: uuid.primaryKey, code, note: text.nullable });
const stage = oneOf("draft", "published");
const entries = table({
  id: int.auto,
  stage: stage.nullable,
  meta: jsonb<{ size?: number | null }>(),
});
const hosts = table({ id: int.auto, address: inet.unique, label: text });
const spans = table({ id: int.auto, length: interval.unique, label: text });
const instants = table({ at: timestamptz.primaryKey, label: text });
const model = schema({
  things,
  prices,
  tokens,
  entries,
  hosts,
  spans,
  instants,
});

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "bound values are never cut or rounded to a column's length or scale",
  () => {
    let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
    let database: typeof isolated.database;

    beforeAll(async () => {
      isolated = await testDatabase({
        url: databaseUrl!,
        schema: model,
        prefix: "symmetria_casts",
        max: 1,
      });
      database = isolated.database;
      await database.things.insert({ code: "abcde", price: "1.01" });
    });

    afterAll(async () => {
      await isolated?.close();
    });

    const filler = Array.from({ length: 1001 }, (_, i) => `zz${i}`);
    test("upsert distinguishes year 99 from 1999", async () => {
      const rows = ["0099", "1999"].map((year) => ({
        at: new Date(`${year}-04-03T00:00:00Z`),
        label: year,
      }));
      expect(
        (await database.instants.upsert(rows, { by: "at" })).affectedRows,
      ).toBe(2);
      expect(
        await database.instants((r) => ({ at: r.at, label: r.label }), {
          orderBy: (r) => r.at.asc,
        }),
      ).toEqual(rows);
    });
    const prices = Array.from({ length: 1001 }, (_, i) => `${1000 + i}.5`);
    const ids = (where: Parameters<typeof database.things>[1]) =>
      database.things((thing) => ({ id: thing.id }), where);

    test("a list above 1,000 values matches the same rows as a short one", async () => {
      // 'abcdefgh' cut to varchar(5) would be 'abcde'; 1.014 rounded to two
      // places would be 1.01.
      expect(
        await ids({ where: (thing) => thing.code.in(["abcdefgh"]) }),
      ).toEqual([]);
      expect(
        await ids({ where: (thing) => thing.code.in(["abcdefgh", ...filler]) }),
      ).toEqual([]);
      expect(
        await ids({ where: (thing) => thing.price.in(["1.014", ...prices]) }),
      ).toEqual([]);
      expect(
        await ids({
          where: (thing) => thing.code.notIn(["abcdefgh", ...filler]),
        }),
      ).toEqual([{ id: 1 }]);
      expect(
        await ids({
          where: (thing) => thing.price.notIn(["1.014", ...prices]),
        }),
      ).toEqual([{ id: 1 }]);
      // The exact values still match.
      expect(
        await ids({ where: (thing) => thing.code.in(["abcde", ...filler]) }),
      ).toEqual([{ id: 1 }]);
      expect(
        await ids({ where: (thing) => thing.price.in(["1.01", ...prices]) }),
      ).toEqual([{ id: 1 }]);

      const removal = database.things
        .delete()
        .where((thing) => thing.code.in(["abcdefgh", ...filler]));

      expect(removal.toSQL().sql).toContain("::varchar[]");
      expect(await removal).toEqual({ affectedRows: 0 });
    });

    test("a list above 65,535 values of any typed column is one array parameter", async () => {
      const many = Array.from({ length: 70_000 }, () => "published" as const);

      // An enum, whose type name the statement need not name.
      for (const query of [
        ids({ where: (thing) => thing.state.in([...many, "draft"]) }),
        ids({ where: (thing) => thing.state.notIn(many) }),
      ]) {
        expect(query.toSQL().parameters).toHaveLength(1);
        expect(await query).toEqual([{ id: 1 }]);
      }

      // What cannot be one array fails before it is sent, and says why.
      await expect(
        Promise.resolve(
          ids({
            where: (thing, { sql }) =>
              thing.id.in(
                Array.from({ length: 70_000 }, (_, i) => sql<number>`${i}`),
              ),
          }),
        ),
      ).rejects.toThrow("PostgreSQL takes at most 65,535");
    });

    test("match() returns its literal branches whole", async () => {
      expect(
        await database.things((thing) => ({
          label: thing.state.match({
            draft: "Draft (unpublished)",
            published: thing.code,
          }),
          amount: thing.state.match({ draft: "1.005", published: thing.price }),
        })),
      ).toEqual([{ label: "Draft (unpublished)", amount: "1.005" }]);
    });

    test("an array element longer than the column's limit is refused, not cut", async () => {
      await expect(
        database.things
          .insert({ code: "x", price: "1", codes: ["toolong"] })
          .execute(),
      ).rejects.toThrow(/too long/);
      expect(
        await database.things
          .byId(1)
          .update({ codes: ["abcde"] })
          .returning((thing) => [thing.codes]),
      ).toEqual([{ codes: ["abcde"] }]);
    });

    test("a char(n) value keeps its characters", async () => {
      const id = "00000000-0000-4000-8000-000000000001";

      await database.tokens.insert({ id, code: "abcde" });

      // Plain `char` would be char(1).
      const echo = prepare({ value: code }, (parameters) =>
        database.tokens(() => ({ echo: parameters.value }), { limit: 1 }),
      );

      expect(await echo({ value: "abcde" })).toEqual([{ echo: "abcde" }]);
      expect(
        await database.tokens((token) => ({ id: token.id }), {
          where: (token) => token.code.is("abcde"),
        }),
      ).toEqual([{ id }]);
      // A literal next to a char(n) branch.
      const stated = schema({
        labels: table({
          id: int.auto,
          code,
          state: oneOf("a", "b").default("a"),
        }),
      });
      const labels = await testDatabase({
        url: databaseUrl!,
        schema: stated,
        prefix: "symmetria_char",
        max: 1,
      });

      try {
        await labels.database.labels.insert({ code: "abcde" });
        expect(
          await labels.database.labels((label) => ({
            text: label.state.match({ a: "long label", b: label.code }),
          })),
        ).toEqual([{ text: "long label" }]);
      } finally {
        await labels.close();
      }
    });

    test("an upsert sees two spellings of one key as the same key", async () => {
      const upsert = (rows: { amount: string; note: string }[]) =>
        database.prices.upsert(rows, { by: "amount" }).execute();

      // One number to PostgreSQL: with trailing zeros, a sign, an exponent,
      // or more digits than the column keeps.
      for (const [first, second] of [
        ["1", "1.0"],
        ["1", "+1.00"],
        ["100", "1e2"],
        ["0", "-0.0"],
        ["2.50", "2.5"],
        ["3.001", "3.004"],
        ["4.005", "4.01"],
      ] as const) {
        await expect(
          upsert([
            { amount: first, note: "a" },
            { amount: second, note: "b" },
          ]),
        ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
      }

      // 5.014 is stored as 5.01, 5.015 as 5.02.
      expect(
        await upsert([
          { amount: "5.01", note: "a" },
          { amount: "5.014", note: "b" },
          { amount: "5.015", note: "c" },
        ]).catch((error: unknown) => error),
      ).toBeInstanceOf(DuplicateConflictKeyError);
      // Different numbers still go through.
      expect(
        await upsert([
          { amount: "6.01", note: "a" },
          { amount: "6.02", note: "b" },
          { amount: "-6.01", note: "c" },
        ]),
      ).toEqual({ affectedRows: 3 });

      // Split over several statements, the later row would win silently.
      const many = Array.from({ length: 33_000 }, (_, position) => ({
        amount: String(position + 10),
        note: "x",
      }));
      many[32_999] = { amount: "10.0", note: "last" };
      await expect(upsert(many)).rejects.toBeInstanceOf(
        DuplicateConflictKeyError,
      );
      expect(await database.prices.find("10")).toBeNull();

      // A UUID is one value in any letter case, and char(n) ignores its padding.
      const id = "AAAAAAAA-0000-4000-8000-000000000002";

      await expect(
        database.tokens
          .upsert(
            [
              { id, code: "x" },
              { id: id.toLowerCase(), code: "y" },
            ],
            { by: "id" },
          )
          .execute(),
      ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
    });

    test("an upsert value that is a subquery of two rows is PostgreSQL's error, not a duplicate key", async () => {
      // Both are SQLSTATE 21000.
      const twoRows = sql.of(
        text,
      )`(SELECT v FROM (VALUES ('a'), ('b')) AS t(v))`;
      const failure = await database.hosts
        .upsert({ address: "10.9.9.9", label: twoRows }, { by: "address" })
        .execute()
        .catch((error: unknown) => error);

      expect(failure).not.toBeInstanceOf(DuplicateConflictKeyError);
      expect(String(failure)).toContain("more than one row");
    });

    test("upsert keys of inet and interval equal in another spelling are one key, also when split", async () => {
      await expect(
        database.hosts
          .upsert(
            [
              { address: "10.0.0.1", label: "first" },
              { address: "10.0.0.1/32", label: "last" },
            ],
            { by: "address" },
          )
          .execute(),
      ).rejects.toBeInstanceOf(DuplicateConflictKeyError);

      // Above 65,535 parameters the upsert is several statements, where the
      // later row would overwrite the earlier one without an error.
      const rows = (first: string, last: string) =>
        Array.from({ length: 22_000 }, (_, index) => ({
          length:
            index === 0 ? first : index === 21_999 ? last : `${index + 2} days`,
          label: index === 21_999 ? "last" : "first",
        }));

      await expect(
        database.spans
          .upsert(rows("1 day", "24:00:00"), { by: "length" })
          .execute(),
      ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
      expect(await database.spans.count()).toBe(0);
      expect(
        (
          await database.spans.upsert(rows("1 day", "25:00:00"), {
            by: "length",
          })
        ).affectedRows,
      ).toBe(22_000);
    });

    test("a nullable parameter compares like the literal it is bound to", async () => {
      await database.entries.insert([
        { stage: "draft", meta: {} },
        { stage: "published", meta: { size: null } },
        { stage: null, meta: { size: 3 } },
      ]);
      const ids = async (rows: PromiseLike<{ id: number }[]>) =>
        (await rows).map((row) => row.id).sort();
      const other = prepare({ stage: stage.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => entry.stage.isNot(p.stage),
        }),
      );
      const negated = prepare({ stage: stage.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => not(entry.stage.is(p.stage)),
        }),
      );
      const sized = prepare({ size: int.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => entry.meta.path("size").is(p.size as never),
        }),
      );

      // An enum: the NULL row is neither "draft" nor something else, as in SQL.
      expect(await ids(other({ stage: "draft" }))).toEqual([2]);
      expect(await ids(negated({ stage: "draft" }))).toEqual([2]);
      expect(await ids(other({ stage: null }))).toEqual([1, 2]);
      // Bound to null, not() turns the null check around: TRUE or FALSE for
      // every row, never NULL.
      const kept = prepare({ stage: stage.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => not(entry.stage.isNot(p.stage)),
        }),
      );
      expect(await ids(negated({ stage: null }))).toEqual([1, 2]);
      expect(await ids(kept({ stage: null }))).toEqual([3]);
      expect(await ids(kept({ stage: "draft" }))).toEqual([1]);
      expect(
        await ids(
          database.entries((entry) => ({ id: entry.id }), {
            where: (entry) => entry.stage.isNot("draft"),
          }),
        ),
      ).toEqual([2]);
      // A JSON path: null counts JSON null and a missing key, as is(null) does.
      expect(await ids(sized({ size: null }))).toEqual(
        await ids(
          database.entries((entry) => ({ id: entry.id }), {
            where: (entry) => entry.meta.path("size").is(null),
          }),
        ),
      );
      expect(await ids(sized({ size: null }))).toEqual([1, 2]);
      expect(await ids(sized({ size: 3 }))).toEqual([3]);
    });

    test("a parameter tested for null on its own has a type: the optional filter of a prepared query", async () => {
      const inserted = await database.entries
        .insert([
          { stage: "draft", meta: {} },
          { stage: null, meta: {} },
        ])
        .returning("id");
      const mine = inserted.map((row) => row.id);
      const ids = async (rows: PromiseLike<{ id: number }[]>) =>
        (await rows).map((row) => row.id).sort((a, b) => a - b);
      // `$1 IS NULL` alone had no type, and PostgreSQL refused the statement
      // ("could not determine data type of parameter $1").
      const byId = prepare({ id: int.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => [
            entry.id.in(mine),
            or(p.id.is(null), entry.id.is(p.id)),
          ],
        }),
      );
      // An enum cannot be named in a cast: its null check reads it as text.
      const byStage = prepare({ stage: stage.nullable }, (p) =>
        database.entries((entry) => ({ id: entry.id }), {
          where: (entry) => [
            entry.id.in(mine),
            or(p.stage.is(null), entry.stage.is(p.stage)),
          ],
        }),
      );
      const given = prepare(
        {
          note: text.nullable,
          at: timestamptz.nullable,
          price: numeric(10, 2).nullable,
          token: uuid.nullable,
          code: code.nullable,
        },
        (p) =>
          database.entries((entry) => ({ id: entry.id }), {
            where: (entry) => [
              entry.id.in(mine),
              p.note.isNot(null),
              p.at.is(null),
              p.price.isNot(null),
              p.token.is(null),
              p.code.isNot(null),
            ],
          }),
      );

      expect(await ids(byId({ id: mine[0]! }))).toEqual([mine[0]!]);
      expect(await ids(byId({ id: null }))).toEqual(mine);
      expect(await ids(byStage({ stage: "draft" }))).toEqual([mine[0]!]);
      expect(await ids(byStage({ stage: null }))).toEqual(mine);
      expect(
        await ids(
          given({
            note: "x",
            at: null,
            price: "1.50",
            token: null,
            code: "abc",
          }),
        ),
      ).toEqual(mine);
      expect(
        await ids(
          given({
            note: null,
            at: null,
            price: "1.50",
            token: null,
            code: "abc",
          }),
        ),
      ).toEqual([]);
    });

    test("aggregate and window arguments keep the type of a prepared parameter", async () => {
      const stats = prepare({ n: int.nullable, value: int }, (p) =>
        database.things(
          () => ({
            present: count(p.n),
            total: sum(p.value),
            mean: average(p.value),
          }),
          { where: { code: "abcde" } },
        ),
      );
      const [row] = await stats({ n: null, value: 5 });
      expect(row?.present).toBe(0);
      expect(row?.total).toBe("5");
      expect(Number(row?.mean)).toBe(5);

      const flags = prepare({ flag: bool }, (p) =>
        database.things(
          (r) => ({
            before: lag(p.flag, 1, false).over({ orderBy: r.id.ascending }),
            after: lead(p.flag, 1, true).over({ orderBy: r.id.ascending }),
            current: lag(p.flag, 0).over({ orderBy: r.id.ascending }),
          }),
          { where: { code: "abcde" } },
        ),
      );
      expect(await flags({ flag: false })).toEqual([
        { before: false, after: true, current: false },
      ]);
    });

    test("a parameter inside an expression is read as the type it was declared with", async () => {
      const [{ id: first }] = (await database.things(({ id }) => ({ id }), {
        orderBy: { id: "asc" },
        limit: 1,
      })) as [{ id: number }];
      // Bare, PostgreSQL took the type from the neighbour: a bigint beside
      // an integer column was "out of range for type integer", and a
      // parameter beside a literal was "operator is not unique: unknown +
      // unknown" on node-postgres.
      const sums = prepare({ big: bigint, id: int, n: int.nullable }, (p) =>
        database.things(
          (thing) => ({
            sum: thing.id.plus(p.big),
            next: p.id.plus(1),
            back: p.big.minus(1n),
            n: coalesce(p.n, 5),
          }),
          { where: (thing) => thing.id.is(p.id) },
        ),
      );

      expect(
        await sums({ big: 9007199254740993n, id: first, n: null }),
      ).toEqual([
        {
          sum: 9007199254740993n + BigInt(first),
          next: first + 1,
          back: 9007199254740992n,
          n: 5,
        },
      ]);
      expect(await sums({ big: 1n, id: first, n: 7 })).toEqual([
        { sum: 1n + BigInt(first), next: first + 1, back: 0n, n: 7 },
      ]);

      // date_trunc(unknown, unknown) "is not unique"; `$1 + interval` was an
      // interval, which no timestamp is below.
      const at = new Date("2024-03-10T12:00:00Z");

      await database.instants.upsert({ at, label: "typed" }, { by: "at" });

      const around = prepare({ at: timestamptz, day: date }, (p) =>
        database.instants(
          ({ label }) => ({ label, month: p.day.plus("1 month") }),
          {
            where: (instant) => [
              instant.label.is("typed"),
              instant.at.atLeast(dateTrunc("day", p.at)),
              instant.at.below(p.at.plus("1 day")),
            ],
          },
        ),
      );

      expect(await around({ at, day: "2024-03-10" })).toEqual([
        { label: "typed", month: "2024-04-10" },
      ]);
      expect(
        await around({
          at: new Date("2024-03-08T12:00:00Z"),
          day: "2024-03-10",
        }),
      ).toEqual([]);

      // Searched for in a list that holds a column, the parameter had one
      // type from the column and another from the value beside it.
      const listed = prepare({ id: int }, (p) =>
        database.things(({ id }) => ({ id }), {
          where: (thing) => [thing.id.is(first), p.id.in([thing.id, -7])],
        }),
      );

      expect(await listed({ id: first })).toEqual([{ id: first }]);
      expect(await listed({ id: -7 })).toEqual([{ id: first }]);
      expect(await listed({ id: -8 })).toEqual([]);
    });

    test("a parameter declared with another type than the text beside it is read as that text", async () => {
      // A text column that holds an address as it was typed. A parameter
      // declared as an address, a number or a moment and used with it is
      // that text: written with its own type, PostgreSQL would refuse
      // `replace(text, inet, …)` and `COALESCE(text, numeric)`, and would
      // spell the address `10.9.8.7/32`, which the column does not hold.
      const label = "10.9.8.7";

      await database.hosts.upsert(
        { address: "10.9.8.7", label },
        { by: "address" },
      );

      const asText = prepare(
        { ip: inet, n: numeric(10, 2), at: timestamptz },
        (p) =>
          database.hosts(
            (host) => ({
              swapped: host.label.replaceAll(p.ip, "#"),
              joined: host.label.concat("|", p.ip),
              first: coalesce(p.ip, host.label),
              number: coalesce(host.label, p.n),
              // @ts-expect-error a Date is no fallback for a string: plain JavaScript writes it
              moment: coalesce(host.label, p.at),
            }),
            {
              where: (host) => [
                host.label.is(label),
                host.label.is(p.ip),
                p.ip.in([host.label]),
                // @ts-expect-error a decimal is not searched for among strings: plain JavaScript does it
                p.n.notIn([host.label]),
              ],
            },
          ),
      );

      expect(await asText({ ip: label, n: "7.00", at: new Date(0) })).toEqual([
        {
          swapped: "#",
          joined: `${label}|${label}`,
          first: label,
          number: label,
          moment: label,
        },
      ]);
    });

    test("a COALESCE of parameters is read as what it is compared with or written into, and leaves a column's values as they are", async () => {
      const label = "10.9.8.6";

      await database.hosts.upsert(
        { address: "10.9.8.6", label },
        { by: "address" },
      );

      // Beside the text column the parameters are that text, whatever they
      // declare: with their own type PostgreSQL spelled the address
      // `10.9.8.6/32`, which the column does not hold. The types refuse
      // these pairs; plain JavaScript writes them.
      const found = prepare({ ip: inet.nullable, other: inet }, (p: any) =>
        (database as any).hosts((host: any) => ({ label: host.label }), {
          where: (host: any) => [
            host.label.is(coalesce(p.ip, p.other)),
            host.label.in([coalesce(p.ip, p.other)]),
            host.label.in(
              database.hosts(() => ({ v: coalesce(p.ip, p.other) }), {
                limit: 1,
              }) as never,
            ),
          ],
        }),
      );

      expect(await found({ ip: null, other: label })).toEqual([{ label }]);

      // Written into the text column, the address is the text given.
      const write = prepare({ ip: inet.nullable, other: inet }, (p: any) =>
        (database as any).hosts
          .update({ label: coalesce(p.ip, p.other) })
          .where((host: any) => host.address.is("10.9.8.6"))
          .returning((host: any) => ({ label: host.label })),
      );

      expect(await write({ ip: null, other: label })).toEqual([{ label }]);

      // Among the values of a COALESCE a parameter has its type only beside
      // one of exactly that type: as a double precision beside a numeric
      // column it made the whole COALESCE a double precision, and the
      // column's own value came back rounded to one (1.01 as 1.01, but
      // 5.00 as 5 and twenty digits as seventeen).
      await database.prices.upsert(
        { amount: "5.00", note: "kept" },
        { by: "amount" },
      );

      const kept = prepare({ real: doublePrecision }, (p: any) =>
        (database as any).prices(
          (price: any) => ({ amount: coalesce(price.amount, p.real) }),
          { where: (price: any) => price.note.is("kept") },
        ),
      );

      expect(await kept({ real: 0.5 })).toEqual([{ amount: "5.00" }]);
    });

    test("a parameter compared with a literal or with another parameter is compared as its type, not as text", async () => {
      // With no column beside them the two values had no type, and
      // PostgreSQL compared them as text: 100 below 20, 1.0 unlike 1.00.
      // One helper for every type: the columns differ, the answer is read.
      const holds = (parameters: any, values: any, condition: any) =>
        prepare(parameters, (p) =>
          database.things((thing) => ({ id: thing.id }), {
            where: () => condition(p),
          }),
        ).exists(values);
      type P = any;

      for (const [parameters, values, condition, expected] of [
        [{ n: int }, { n: 100 }, (p: P) => p.n.below(20), false],
        [{ n: int }, { n: 9 }, (p: P) => p.n.below(10), true],
        [
          { n: int, m: int },
          { n: 9, m: 10 },
          (p: P) => p.n.atLeast(p.m),
          false,
        ],
        [{ n: int }, { n: -1 }, (p: P) => p.n.atMost(1), true],
        [{ n: int }, { n: 100 }, (p: P) => p.n.between(20, 200), true],
        [{ n: int }, { n: 100 }, (p: P) => p.n.in([20, 100.0]), true],
        [
          { n: bigint },
          { n: 9007199254740993n },
          (p: P) => p.n.above(9007199254740992n),
          true,
        ],
        [{ n: bigint }, { n: 100n }, (p: P) => p.n.below(20n), false],
        [{ n: numeric(10, 2) }, { n: "1.0" }, (p: P) => p.n.is("1.00"), true],
        [
          { n: numeric(10, 2) },
          { n: "1e3" },
          (p: P) => p.n.isNot("1000"),
          false,
        ],
        [{ n: numeric(10, 2) }, { n: "100" }, (p: P) => p.n.below("20"), false],
        // The scale of the declared type is not applied to the values.
        [
          { n: numeric(10, 2) },
          { n: "1.001" },
          (p: P) => p.n.is("1.002"),
          false,
        ],
        [
          { n: numeric(10, 2) },
          { n: "1.0" },
          (p: P) => p.n.notIn(["1.00"]),
          false,
        ],
        [{ n: doublePrecision }, { n: 100 }, (p: P) => p.n.below(20), false],
        [{ n: real }, { n: 100 }, (p: P) => p.n.below(20), false],
        [
          { id: uuid },
          { id: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11" },
          (p: P) => p.id.is("A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11"),
          true,
        ],
        [
          { a: inet },
          { a: "10.0.0.2" },
          (p: P) => p.a.below("10.0.0.10"),
          true,
        ],
        [
          { a: interval },
          { a: "2 days" },
          (p: P) => p.a.below("10 days"),
          true,
        ],
        [{ a: interval }, { a: "1 day" }, (p: P) => p.a.is("24 hours"), true],
        [
          { at: timestamptz },
          { at: new Date("2026-01-01T00:00:00Z") },
          (p: P) => p.at.isDistinctFrom(new Date("2026-01-01T00:00:00Z")),
          false,
        ],
        // A parameter that may be null, bound to a value and to null.
        [
          { n: int, m: int.nullable },
          { n: 5, m: 5 },
          (p: P) => p.n.is(p.m),
          true,
        ],
        [
          { n: int, m: int.nullable },
          { n: 5, m: null },
          (p: P) => p.n.is(p.m),
          false,
        ],
        [
          { n: int, m: int.nullable },
          { n: 5, m: null },
          (p: P) => p.n.isNot(p.m),
          true,
        ],
        // A text or an enum compared with one that may be null used to
        // fail with "could not determine data type of parameter".
        [
          { t: text, u: text.nullable },
          { t: "a", u: "a" },
          (p: P) => p.t.is(p.u),
          true,
        ],
        [
          { t: text, u: text.nullable },
          { t: "a", u: null },
          (p: P) => p.t.is(p.u),
          false,
        ],
        [
          { t: text, u: text.nullable },
          { t: "a", u: null },
          (p: P) => p.t.isNot(p.u),
          true,
        ],
        [
          { t: varchar(5), u: varchar(5).nullable },
          { t: "abc", u: "abd" },
          (p: P) => p.t.isNot(p.u),
          true,
        ],
        [
          { s: stage, u: stage.nullable },
          { s: "draft", u: null },
          (p: P) => p.s.isNot(p.u),
          true,
        ],
        [
          { s: stage, u: stage.nullable },
          { s: "draft", u: "draft" },
          (p: P) => p.s.isNot(p.u),
          false,
        ],
        // Under not() and beside another condition.
        [{ n: int }, { n: 100 }, (p: P) => not(p.n.below(20)), true],
        // Texts are compared as texts, as before.
        [{ t: text }, { t: "100" }, (p: P) => p.t.below("20"), true],
        [{ t: varchar(5) }, { t: "abc" }, (p: P) => p.t.is("abc"), true],
      ] as const) {
        expect(await holds(parameters, values, condition)).toBe(expected);
      }

      // The write the wrong answer made dangerous: 100 is not below 20, so
      // no row is changed.
      const write = prepare({ n: int, id: int }, (p) =>
        database.things
          .update({ note: "changed" })
          .where((thing) => or(p.n.below(20), thing.id.is(p.id))),
      );

      expect(await write({ n: 100, id: -1 })).toEqual({ affectedRows: 0 });
      expect(
        await database.things({ where: { note: "changed" } }).count(),
      ).toBe(0);
    });

    test("a prepared numeric or bigint parameter reads the same inside a nested result as at the top level", async () => {
      const echo = prepare({ price: numeric }, (p) =>
        database.things(() => ({
          top: p.price,
          nested: { price: p.price },
        })),
      );

      // Text PostgreSQL reads as a number, in other spellings than it prints.
      for (const [price, read] of [
        ["1e3", "1000"],
        [" 2.50 ", "2.50"],
        ["-0", "0"],
        ["inf", "Infinity"],
        ["+7", "7"],
        [".5", "0.5"],
        ["1E-3", "0.001"],
        ["NaN", "NaN"],
        ["12345678901234567890.123456789", "12345678901234567890.123456789"],
      ] as const) {
        expect(await echo({ price: price as never })).toEqual([
          { top: read, nested: { price: read } } as never,
        ]);
      }

      const optional = prepare({ price: numeric.nullable }, (p) =>
        database.things(() => ({ nested: { price: p.price } })),
      );

      expect(await optional({ price: null })).toEqual([
        { nested: { price: null } },
      ]);
      expect(await optional({ price: "1e3" as never })).toEqual([
        { nested: { price: "1000" } } as never,
      ]);

      // A bigint beyond the type's range is PostgreSQL's error at both levels.
      const counted = prepare({ views: bigint }, (p) =>
        database.things(() => ({ nested: { views: p.views } })),
      );

      expect(await counted({ views: 9007199254740993n })).toEqual([
        { nested: { views: 9007199254740993n } },
      ]);
      await expect(counted({ views: 2n ** 70n })).rejects.toThrow(
        "out of range for type bigint",
      );
    });

    test("in() and notIn() refuse a null in the list", () => {
      expect(() =>
        ids({ where: (thing) => thing.note.notIn(["a", null as never]) }),
      ).toThrow(
        "symmetria: notIn() lists cannot contain null; combine the list with isNot(null)",
      );
      expect(() =>
        ids({ where: (thing) => thing.note.in([null as never]) }),
      ).toThrow(
        "symmetria: in() lists cannot contain null; combine the list with is(null)",
      );
    });
  },
);

const moments = schema({
  moments: table({
    id: int.auto,
    zoned: timestamptz,
    local: timestamp,
    day: date,
  }),
});

describe.skipIf(!databaseUrl)(
  "node-postgres reads dates whatever DateStyle the server sets",
  () => {
    test("a session that starts with DateStyle SQL, DMY reads ISO values", async () => {
      // The style a database or role setting would impose on new connections.
      const isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: moments,
        prefix: "symmetria_datestyle",
        driver: ({ url, max }) => {
          const styled = new URL(url);
          styled.searchParams.set(
            "options",
            `${styled.searchParams.get("options") ?? ""} -c DateStyle=SQL,DMY`.trim(),
          );

          return pg({ url: styled.toString(), max });
        },
      });

      try {
        const at = new Date("2024-03-05T10:20:30.000Z");
        const written = { zoned: at, local: at, day: "2024-03-05" };
        const query = isolated.database.moments(
          ({ zoned, local, day }) => ({ zoned, local, day }),
          { orderBy: ({ zoned, id }) => [zoned.ascending, id.ascending] },
        );

        await isolated.database.moments.insert([written, written]);
        expect(await query).toEqual([written, written]);

        const first = await query.page({ size: 1 });
        const second = await query.page({ size: 1, after: first.nextCursor! });

        expect(second.items).toEqual([written]);
      } finally {
        await isolated.close();
      }
    });
  },
);

describe.skipIf(!databaseUrl)(
  "an upsert split into several statements compares keys as the unique index does",
  () => {
    test("keys equal under the column's nondeterministic collation are one key", async () => {
      const columns = {
        id: int,
        sku: text.unique,
        stage,
        qty: int,
      };
      const isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: schema({ items: table(columns) }),
        prefix: "symmetria_collated_keys",
        driver: postgres,
      });

      try {
        const run = (statement: string) =>
          isolated.driver.execute({ sql: statement, parameters: [] });
        await run(
          `CREATE COLLATION "${isolated.namespace}".case_blind (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
        );
        await run(
          `ALTER TABLE items ALTER COLUMN sku TYPE text COLLATE "${isolated.namespace}".case_blind`,
        );
        const database = createDatabase({
          schema: schema({
            items: table({
              ...columns,
              sku: text.collate("case_blind").unique,
            }),
          }),
          driver: isolated.driver,
        });
        // 20,000 rows of 4 values: two statements, the enum keeps VALUES.
        const rows = Array.from({ length: 20_000 }, (_, index) => ({
          id: index + 1,
          sku: `sku-${index}`,
          stage: "draft" as const,
          qty: 0,
        }));
        rows[0] = { ...rows[0]!, sku: "Alpha", qty: 1 };
        rows[19_999] = { ...rows[19_999]!, sku: "ALPHA", qty: 2 };

        for (const size of [2, 20_000]) {
          await expect(
            database.items
              .upsert(size === 2 ? [rows[0]!, rows[19_999]!] : rows, {
                by: "sku",
              })
              .execute(),
          ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
        }

        expect(await database.items.count()).toBe(0);
        rows[19_999] = { ...rows[19_999]!, sku: "Beta" };
        expect(
          (await database.items.upsert(rows, { by: "sku" })).affectedRows,
        ).toBe(20_000);
      } finally {
        await isolated.close();
      }
    });

    test("an array key is sent in PostgreSQL's array form", async () => {
      const isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: schema({
          marks: table({
            id: int,
            tags: text.array.unique,
            at: timestamptz.array.unique.nullable,
            amounts: numeric(10, 2).array.unique.nullable,
            note: text,
          }),
        }),
        prefix: "symmetria_array_keys",
        driver: postgres,
      });

      try {
        const { marks } = isolated.database;
        // 17,000 rows of 5 values: arrays keep VALUES, so several statements.
        const rows = Array.from({ length: 17_000 }, (_, index) => ({
          id: index,
          tags: [`a${index}`, 'b,"c"\\', "{d}"],
          at: [new Date(Date.UTC(2000, 0, 1, 0, 0, index))],
          amounts: [`${index}.5`, "1"],
          note: "x",
        }));

        for (const by of ["tags", "at", "amounts"] as const) {
          expect((await marks.upsert(rows, { by })).affectedRows).toBe(17_000);
        }

        expect(await marks.find(5)).toEqual({
          id: 5,
          tags: ["a5", 'b,"c"\\', "{d}"],
          at: [new Date("2000-01-01T00:00:05.000Z")],
          amounts: ["5.50", "1.00"],
          note: "x",
        });
        // One key to PostgreSQL in another spelling, rows apart.
        await marks.delete().all();
        rows[16_999] = { ...rows[16_999]!, amounts: ["0.50", "1.0"] };
        await expect(
          marks.upsert(rows, { by: "amounts" }).execute(),
        ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
        expect(await marks.count()).toBe(0);
      } finally {
        await isolated.close();
      }
    });

    test("an array key of floats holds NaN and the infinities apart", async () => {
      const isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: schema({
          doubles: table({
            id: int.auto,
            bounds: doublePrecision.array.unique,
            note: text,
          }),
          reals: table({
            id: int.auto,
            bounds: real.array.unique,
            note: text,
          }),
          levels: table({
            id: int.auto,
            bounds: doublePrecision.unique,
            note: text,
          }),
          docs: table({
            id: int.auto,
            bounds: jsonb<{ from: number[] }>().unique,
            note: text,
          }),
        }),
        prefix: "symmetria_float_keys",
        driver: postgres,
      });

      try {
        const { doubles, reals, levels, docs } = isolated.database;
        const upsert = (
          target: typeof doubles | typeof reals,
          first: number[],
          second: number[],
        ) =>
          target
            .upsert(
              [
                { bounds: first, note: "first" },
                { bounds: second, note: "second" },
              ],
              { by: "bounds" },
            )
            .execute();

        for (const target of [doubles, reals]) {
          // JSON writes all three as null, which made one key of them.
          for (const [first, second] of [
            [
              [-Infinity, 0],
              [Infinity, 0],
            ],
            [[Number.NaN], [Infinity]],
            [[Number.NaN, 0], [-Infinity]],
            [
              [Number.NaN, 1],
              [1, Number.NaN],
            ],
            [[Infinity, 1], [1]],
          ] as const) {
            expect(await upsert(target, [...first], [...second])).toEqual({
              affectedRows: 2,
            });
          }

          expect(await target.count()).toBe(10);
          // What PostgreSQL holds equal is still one key: NaN is NaN there,
          // and -0 is 0.
          for (const [first, second] of [
            [
              [Number.NaN, 2],
              [Number.NaN, 2],
            ],
            [
              [Infinity, 2],
              [Infinity, 2],
            ],
            [[-Infinity], [-Infinity]],
            [
              [-0, 2],
              [0, 2],
            ],
          ] as const) {
            await expect(
              upsert(target, [...first], [...second]),
            ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
          }

          expect(await target.count()).toBe(10);
        }

        // A float key that is no array, and a float inside a jsonb key.
        expect(
          await levels.upsert(
            [
              { bounds: Number.NaN, note: "a" },
              { bounds: Infinity, note: "b" },
              { bounds: -Infinity, note: "c" },
            ],
            { by: "bounds" },
          ),
        ).toEqual({ affectedRows: 3 });
        await expect(
          levels
            .upsert(
              [
                { bounds: -0, note: "a" },
                { bounds: 0, note: "b" },
              ],
              { by: "bounds" },
            )
            .execute(),
        ).rejects.toBeInstanceOf(DuplicateConflictKeyError);
        expect(
          await docs.upsert(
            [
              { bounds: { from: [1.5] }, note: "a" },
              { bounds: { from: [2.5] }, note: "b" },
            ],
            { by: "bounds" },
          ),
        ).toEqual({ affectedRows: 2 });
        // JSON has no NaN: the value is refused, not written as null.
        await expect(
          docs
            .upsert(
              [
                { bounds: { from: [Number.NaN] }, note: "a" },
                { bounds: { from: [Infinity] }, note: "b" },
              ],
              { by: "bounds" },
            )
            .execute(),
        ).rejects.toThrow("a json or jsonb value cannot hold NaN or Infinity");
      } finally {
        await isolated.close();
      }
    });
  },
);

describe.skipIf(!databaseUrl)(
  "a compared value keeps its precision for every modifier and domain",
  () => {
    const as = (sqlType: string) =>
      customType<string>(sqlType, {
        encode: (value) => value,
        decode: (value) => String(value),
      });
    const amount = customType<string>("amount", { base: "numeric(30,10)" });
    const code = customType<string>("code5", { base: "varchar(5)" });
    const events = table({
      id: int.auto,
      ats: timestamptz(0).array,
      local: timestamp(0).array,
      bits: as("bit(3)").array,
      spans: as("interval day").array,
      amount: amount.nullable,
      // The same domains declared without their base.
      plain: as("amount").nullable,
      code: code.nullable,
      plainCode: as("code5").nullable,
      positive: as("positive").nullable,
    });
    const model = schema({ events });
    const connect = (driver: ReturnType<typeof postgres>) =>
      createDatabase({ schema: model, driver });
    let isolated: Awaited<ReturnType<typeof isolatedDatabase>>;
    let database: ReturnType<typeof connect>;

    beforeAll(async () => {
      isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: schema({ placeholder: table({ id: int.auto }) }),
        prefix: "symmetria_modifiers",
        driver: postgres,
        max: 1,
      });

      for (const statement of [
        "CREATE DOMAIN amount AS numeric(30,10)",
        "CREATE DOMAIN code5 AS varchar(5)",
        "CREATE DOMAIN positive AS integer CHECK (VALUE > 0)",
        `CREATE TABLE events (
          id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          ats timestamptz(0)[] NOT NULL, local timestamp(0)[] NOT NULL,
          bits bit(3)[] NOT NULL, spans interval day[] NOT NULL,
          amount amount, plain amount, code code5, plain_code code5,
          positive positive)`,
      ]) {
        await isolated.driver.execute({ sql: statement, parameters: [] });
      }

      database = connect(isolated.driver);
      const noon = new Date("2020-01-01T12:00:00Z");

      await database.events.insert({
        ats: [noon],
        local: [noon],
        bits: ["101"],
        spans: ["1 day"],
        amount: "1.5",
        plain: "1.5",
        code: "abcde",
        plainCode: "abcde",
        positive: "3",
      });
    });

    afterAll(async () => {
      await isolated?.close();
    });

    const ids = async (rows: PromiseLike<{ id: number }[]>) =>
      (await rows).map((row) => row.id);
    // Rows a write would touch, rolled back.
    const touched = async (
      write: (
        transaction: Parameters<Parameters<typeof database.$transaction>[0]>[0],
      ) => PromiseLike<{ id: number }[]>,
    ) => {
      let found: number[] = [];

      await database
        .$transaction(async (transaction) => {
          found = await ids(write(transaction));
          throw new Error("rolled back");
        })
        .catch((error: Error) => {
          if (error.message !== "rolled back") {
            throw error;
          }
        });

      return found;
    };

    test("an array of timestamps, bit strings or intervals is searched with the values asked", async () => {
      // 12:00:00.400 would round to the stored 12:00:00, '10111' cut to '101',
      // '1 day 02:00' to '1 day'.
      const asked = new Date("2020-01-01T12:00:00.400Z");
      const select = (where: Parameters<typeof database.events>[1]) =>
        ids(database.events((event) => ({ id: event.id }), where));

      for (const operator of ["contains", "overlaps"] as const) {
        expect(
          await select({ where: (event) => event.ats[operator]([asked]) }),
        ).toEqual([]);
        expect(
          await select({ where: (event) => event.local[operator]([asked]) }),
        ).toEqual([]);
        expect(
          await select({ where: (event) => event.bits[operator](["10111"]) }),
        ).toEqual([]);
        expect(
          await select({
            where: (event) => event.spans[operator](["1 day 02:00"]),
          }),
        ).toEqual([]);
        expect(
          await touched((transaction) =>
            transaction.events
              .delete({ where: (event) => event.ats[operator]([asked]) })
              .returning((event) => ({ id: event.id })),
          ),
        ).toEqual([]);
      }

      expect(
        await touched((transaction) =>
          transaction.events
            .update({ spans: [] }, { where: (event) => event.ats.is([asked]) })
            .returning((event) => ({ id: event.id })),
        ),
      ).toEqual([]);
      const contains = prepare({ at: timestamptz(0).array }, (parameters) =>
        database.events((event) => ({ id: event.id }), {
          where: (event) => event.ats.contains(parameters.at),
        }),
      );
      expect(await ids(contains({ at: [asked] }))).toEqual([]);
      expect(
        await ids(contains({ at: [new Date("2020-01-01T12:00:00Z")] })),
      ).toEqual([1]);
      // The values written still take the column's precision.
      expect(
        await touched(async (transaction) => {
          await transaction.events
            .byId(1)
            .update({ ats: [asked], bits: ["111"] });

          return transaction.events((event) => ({ id: event.id }), {
            where: (event) =>
              event.ats.contains([new Date("2020-01-01T12:00:00Z")]),
          });
        }),
      ).toEqual([1]);
    });

    test("a nullable parameter compared with a domain is not rounded, cut or checked by the domain", async () => {
      const find = <
        Column extends "amount" | "plain" | "code" | "plainCode" | "positive",
      >(
        column: Column,
        definition: Parameters<typeof prepare>[0][string],
      ) =>
        prepare({ value: definition }, (parameters) =>
          database.events((event) => ({ id: event.id }), {
            where: (event) => event[column].is(parameters.value as never),
          }),
        );
      const other = <Column extends "amount" | "plain">(column: Column) =>
        prepare({ value: amount.nullable }, (parameters) =>
          database.events((event) => ({ id: event.id }), {
            where: (event) => event[column].isNot(parameters.value),
          }),
        );

      for (const column of ["amount", "plain"] as const) {
        const query = find(column, amount.nullable);

        expect(await ids(query({ value: "1.50000000001" }))).toEqual([]);
        expect(await ids(query({ value: "1.5" }))).toEqual([1]);
        expect(await ids(query({ value: null }))).toEqual([]);
        expect(await ids(other(column)({ value: "1.50000000001" }))).toEqual([
          1,
        ]);
        expect(
          await touched((transaction) =>
            prepare({ value: amount.nullable }, (parameters) =>
              transaction.events
                .delete()
                .where((event) => event[column].is(parameters.value))
                .returning((event) => ({ id: event.id })),
            )({ value: "1.50000000001" }),
          ),
        ).toEqual([]);
      }

      for (const column of ["code", "plainCode"] as const) {
        const query = find(column, code.nullable);

        expect(await ids(query({ value: "abcdefgh" }))).toEqual([]);
        expect(await ids(query({ value: "abcde" }))).toEqual([1]);
      }

      // -5 would fail the domain's CHECK; it is a value no row holds.
      const positive = find("positive", as("positive").nullable);

      expect(await ids(positive({ value: "-5" }))).toEqual([]);
      expect(await ids(positive({ value: "3" }))).toEqual([1]);
      expect(await ids(positive({ value: null }))).toEqual([]);
      // A list long enough to bind as one array reads the base type as well.
      expect(
        await ids(
          database.events((event) => ({ id: event.id }), {
            where: (event) =>
              event.plain.in(
                Array.from({ length: 1001 }, (_, i) => `1.5000000000${i + 1}`),
              ),
          }),
        ),
      ).toEqual([]);
    });
  },
);

const withCitext = await hasExtension(databaseUrl, "citext");

describe.skipIf(!databaseUrl)(
  "a nullable parameter takes its type from a column that is not PostgreSQL's own",
  () => {
    // A type declared with a `base` is still compared as itself: an enum
    // has no `=` with text, and citext compared with text is case-sensitive.
    const isolate = async (statements: string[]) => {
      const isolated = await isolatedDatabase({
        url: databaseUrl!,
        schema: schema({ placeholder: table({ id: int.auto }) }),
        prefix: "symmetria_typed_parameters",
        driver: postgres,
        searchPath: ["public"],
        max: 1,
      });

      for (const statement of statements) {
        await isolated.driver.execute({ sql: statement, parameters: [] });
      }

      return isolated;
    };
    const ids = async (rows: PromiseLike<{ id: number }[]>) =>
      (await rows).map((row) => row.id).sort();

    test("an enum declared with a text base", async () => {
      const mood = customType<string>("mood", { base: "text" });
      const people = table({ id: int.auto, mood: mood.nullable });
      const isolated = await isolate([
        "CREATE TYPE mood AS ENUM ('sad', 'ok')",
        "CREATE TABLE people (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, mood mood)",
        "INSERT INTO people (mood) VALUES ('ok'), (NULL)",
      ]);
      const database = createDatabase({
        schema: schema({ people }),
        driver: isolated.driver,
      });

      try {
        const same = prepare({ value: mood.nullable }, (parameters) =>
          database.people((person) => ({ id: person.id }), {
            where: (person) => person.mood.is(parameters.value),
          }),
        );
        const other = prepare({ value: mood.nullable }, (parameters) =>
          database.people((person) => ({ id: person.id }), {
            where: (person) => person.mood.isNot(parameters.value),
          }),
        );

        expect(await ids(same({ value: "ok" }))).toEqual([1]);
        expect(await ids(same({ value: "sad" }))).toEqual([]);
        expect(await ids(same({ value: null }))).toEqual([2]);
        expect(await ids(other({ value: "sad" }))).toEqual([1]);
        expect(await ids(other({ value: null }))).toEqual([1]);
      } finally {
        await isolated.close();
      }
    });

    test.skipIf(!withCitext)("citext declared with a text base", async () => {
      const name = customType<string>("citext", { base: "text" });
      const people = table({ id: int.auto, name: name.nullable });
      const isolated = await isolate([
        "CREATE TABLE people (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name citext)",
        "INSERT INTO people (name) VALUES ('Hello'), (NULL)",
      ]);
      const database = createDatabase({
        schema: schema({ people }),
        driver: isolated.driver,
      });

      try {
        const select = (where: Parameters<typeof database.people>[1]) =>
          ids(database.people((person) => ({ id: person.id }), where));
        const same = prepare({ value: name.nullable }, (parameters) =>
          database.people((person) => ({ id: person.id }), {
            where: (person) => person.name.is(parameters.value),
          }),
        );
        const other = prepare({ value: name.nullable }, (parameters) =>
          database.people((person) => ({ id: person.id }), {
            where: (person) => person.name.isNot(parameters.value),
          }),
        );

        expect(
          await select({ where: (person) => person.name.is("HELLO") }),
        ).toEqual([1]);
        expect(await ids(same({ value: "HELLO" }))).toEqual([1]);
        expect(await ids(same({ value: null }))).toEqual([2]);
        expect(await ids(other({ value: "HELLO" }))).toEqual([]);
        expect(await ids(other({ value: "Bye" }))).toEqual([1]);
      } finally {
        await isolated.close();
      }
    });
  },
);
