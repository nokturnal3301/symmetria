import { expect, test } from "bun:test";
import {
  junction,
  schema,
  table,
  one,
  many,
  int,
  text,
  uuid,
  bigint,
  jsonb,
  timestamptz,
  timestamp,
  oneOf,
  index,
  customType,
  operatorClass,
  bool,
  sql,
  not,
  varchar,
  numeric,
  interval,
  date,
  time,
  inet,
  bytea,
  smallint,
  real,
  doublePrecision,
  type Column,
} from "../../../packages/runtime/src";
import { vector, halfvec } from "../../../packages/runtime/src/entries/vector";
import {
  migrationSnapshot,
  parseMigrationSnapshot,
  snapshotHash,
  emptySnapshot,
  diffSchemas,
  createSchemaSQL,
  lintMigration,
  lintMigrationSQL,
  formatLintFindings,
  normalizeSqlType,
  type RenameHints,
} from "../../../packages/kit/src";
import {
  formatMigrationSQL,
  parseMigrationSQL,
  splitMigrationSQL,
} from "../../../packages/kit/src/migrations/sql";
import {
  expressionKey,
  readExpression,
} from "../../../packages/kit/src/migrations/expressions";
import { objectName } from "../../../packages/kit/src/migrations/snapshot";
import {
  leadingColumn,
  servedBy,
} from "../../../packages/kit/src/migrations/index-cover";
import { leadingColumn as runtimeLeadingColumn } from "../../../packages/runtime/src/schema/indexes";

test("migration snapshots normalize physical names, defaults and ordering without losing bigint or Date", () => {
  const model = schema({
    records: {
      id: int.auto,
      value: bigint.default(9007199254740993n),
      createdAt: timestamptz.default(new Date("2026-01-01T00:00:00Z")),
      details: jsonb<{ second: number; first: string }>().default({
        second: 2,
        first: "hello'\\world",
      }),
    },
  });
  const snapshot = migrationSnapshot(model.$snapshot());
  expect(
    snapshot.tables[0]?.columns.find((column) => column.name === "value")
      ?.default,
  ).toBe("9007199254740993");
  expect(
    snapshot.tables[0]?.columns.find((column) => column.name === "created_at")
      ?.default,
  ).toContain("2026-01-01T00:00:00.000Z");
  expect(
    snapshot.tables[0]?.columns.find((column) => column.name === "details")
      ?.default,
  ).toContain('{"first":');
  expect(parseMigrationSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(
    snapshot,
  );
  const reordered = model.$snapshot();
  reordered.tables[0]!.columns.reverse();
  expect(snapshotHash(migrationSnapshot(reordered))).toBe(
    snapshotHash(snapshot),
  );
  expect(diffSchemas(model.$snapshot(), reordered).up).toEqual([]);
  expect(() => parseMigrationSnapshot({ ...snapshot, version: 2 })).toThrow(
    /version 1/,
  );
});

test("a Date as the default of a date column is its day in UTC, on every machine", () => {
  // A customType() with a codec of its own gets its default as declared.
  const received: unknown[] = [];
  const kept = customType<Date[]>("date[]", {
    encode: (days) => {
      received.push(...days);

      return `{${days.map((day) => day.toISOString().slice(0, 10)).join(",")}}`;
    },
    decode: (value) => value as Date[],
  });
  const noon = new Date("2024-02-29T12:00:00Z");

  expect(
    migrationSnapshot(
      schema({
        records: { id: int.auto, days: kept.default([noon]) },
      }).$snapshot(),
    ).tables[0]?.columns.find((column) => column.name === "days")?.default,
  ).toBe("E'{2024-02-29}'");
  expect(received.every((day) => day instanceof Date)).toBe(true);

  // Also one over a base, whose encode hands the base's codec the days.
  const based = customType<Date[]>("date[]", {
    base: "date[]",
    encode: (days) => days.map((day) => day.toISOString().slice(0, 10)),
    decode: (value) => value as Date[],
  });

  expect(
    migrationSnapshot(
      schema({
        records: { id: int.auto, days: based.default([noon]) },
      }).$snapshot(),
    ).tables[0]?.columns.find((column) => column.name === "days")?.default,
  ).toBe(`E'{"2024-02-29"}'::date[]`);

  // Past the types, which take text for a date. An instant late in the day
  // is another day east of UTC, and was the day before in a session west of
  // it while the default was cast through timestamptz. Each machine is a
  // process of its own: the test runner's zone is UTC, where the local day
  // is the UTC day, and stays untouched.
  const script = `
    import { schema, int, date } from ${JSON.stringify(`${import.meta.dir}/../../../packages/runtime/src/index.ts`)};
    import { migrationSnapshot } from ${JSON.stringify(`${import.meta.dir}/../../../packages/kit/src/index.ts`)};

    const defaults = (instant) => {
      const value = new Date(instant);
      const columns = migrationSnapshot(
        schema({
          records: {
            id: int.auto,
            on: date.default(value),
            days: date.array.default([value]),
          },
        }).$snapshot(),
      ).tables[0].columns;

      return ["on", "days"].map(
        (name) => columns.find((column) => column.name === name).default,
      );
    };

    console.log(JSON.stringify(JSON.parse(process.argv.at(-1)).map(defaults)));
  `;
  const instants = [
    "2024-02-29T00:00:00Z",
    "2024-02-29T00:30:00Z",
    "2024-02-29T23:30:00Z",
    // Year 0 of a Date is 1 BC, and years past 9999 keep all their digits.
    "0000-06-15T12:00:00Z",
    "-000043-03-15T00:30:00Z",
    "+010000-01-01T00:30:00Z",
  ];

  for (const machine of ["Pacific/Auckland", "America/Los_Angeles", "UTC"]) {
    const child = Bun.spawnSync(
      [process.execPath, "-e", script, JSON.stringify(instants)],
      { env: { ...process.env, TZ: machine } },
    );

    expect([machine, JSON.parse(child.stdout.toString())]).toEqual([
      machine,
      [
        ["E'2024-02-29'::date", `E'{"2024-02-29"}'::date[]`],
        ["E'2024-02-29'::date", `E'{"2024-02-29"}'::date[]`],
        ["E'2024-02-29'::date", `E'{"2024-02-29"}'::date[]`],
        ["E'0001-06-15 BC'::date", `E'{"0001-06-15 BC"}'::date[]`],
        ["E'0044-03-15 BC'::date", `E'{"0044-03-15 BC"}'::date[]`],
        ["E'10000-01-01'::date", `E'{"10000-01-01"}'::date[]`],
      ],
    ]);
  }
});

test("custom default codecs produce storage defaults in migration snapshots", () => {
  const amount = customType<{ cents: bigint }>("bigint", {
    encode: (value) => value.cents.toString(),
    decode: (value) => ({ cents: BigInt(value as string) }),
  });
  const model = schema({
    wallets: { id: int.auto, balance: amount.default({ cents: 123n }) },
  });
  expect(
    migrationSnapshot(model.$snapshot()).tables[0]?.columns.find(
      (column) => column.name === "balance",
    )?.default,
  ).toBe("E'123'");
  const optional = customType<string | null>("text", {
    encode: (value) => value ?? "sentinel",
    decode: (value) => value as string | null,
  });
  const nullableModel = schema({
    records: { id: int.auto, label: optional.nullable.default(null) },
  });
  expect(
    migrationSnapshot(nullableModel.$snapshot()).tables[0]?.columns.find(
      (column) => column.name === "label",
    )?.default,
  ).toBe("NULL");
});

test("JSON defaults follow JSON serialization semantics and enum ownership is unambiguous", () => {
  const model = schema({
    records: {
      id: int,
      details: jsonb<unknown>().default({
        date: new Date("2026-01-01T00:00:00Z"),
        absent: undefined,
      }),
    },
  });
  expect(
    migrationSnapshot(model.$snapshot()).tables[0]?.columns.find(
      (column) => column.name === "details",
    )?.default,
  ).toBe(`E'{"date":"2026-01-01T00:00:00.000Z"}'::jsonb`);
  for (const amount of [NaN, Infinity, -Infinity]) {
    expect(() =>
      createSchemaSQL(
        schema({
          records: { id: int, details: jsonb().default({ amount }) },
        }).$snapshot(),
      ),
    ).toThrow(/NaN or Infinity/);
  }
  const conflicting = schema({
    firstSecond: { id: int, status: oneOf("a") },
    first: { id: int, secondStatus: oneOf("a") },
  });
  expect(() => migrationSnapshot(conflicting.$snapshot())).toThrow(
    /duplicate enum name/,
  );
});

test("array and Standard Schema JSON defaults become typed literals", () => {
  const settings = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value: unknown) => ({ value }),
    },
  } as const;
  const model = schema({
    records: {
      id: int,
      tags: text.array.default([]),
      labels: text.array.default(['a "b"', "c\\d", "e'f"]),
      counters: bigint.array.default([9007199254740993n]),
      seen: timestamptz.array.default([new Date("2026-01-01T00:00:00Z")]),
      settings: jsonb(settings).default({ theme: "dark" }),
      documents: jsonb<unknown>().array.default([null, [1, 2]]),
    },
  });
  const defaults = Object.fromEntries(
    migrationSnapshot(model.$snapshot()).tables[0]!.columns.map((column) => [
      column.name,
      column.default,
    ]),
  );
  expect(defaults).toMatchObject({
    tags: "E'{}'::text[]",
    labels: String.raw`E'{"a \\"b\\"","c\\\\d","e''f"}'::text[]`,
    counters: `E'{"9007199254740993"}'::bigint[]`,
    seen: `E'{"2026-01-01T00:00:00.000Z"}'::timestamptz[]`,
    settings: `E'{"theme":"dark"}'::jsonb`,
    documents: `E'{"null","[1,2]"}'::jsonb[]`,
  });
  expect(() =>
    schema({
      grid: { id: int, cells: int.array.default([[1]] as never) },
    }),
  ).toThrow(/default of "grid.cells".*multidimensional arrays/);
  // The kit still checks snapshots created before schema validation.
  const old = schema({ grid: { id: int, cells: int.array } }).$snapshot();
  old.tables[0]!.columns[1]!.default = { kind: "value", value: [[1]] };
  expect(() => migrationSnapshot(old)).toThrow(
    /unsupported default for "grid.cells"/,
  );
});

test("a float array default keeps the sign of zero, and a snapshot saved without it gets it once", () => {
  const model = schema({
    records: {
      id: int.auto,
      single: real.array.default([-0, 1.5, 0]),
      wide: doublePrecision.array.default([-0]),
      whole: int.array.default([-0, 1]),
    },
  }).$snapshot();
  const now = migrationSnapshot(model);

  expect(now.tables[0]!.columns.map((column) => column.default)).toEqual([
    undefined,
    `E'{"-0","1.5","0"}'::real[]`,
    `E'{"-0"}'::double precision[]`,
    // An integer has one zero.
    `E'{"0","1"}'::integer[]`,
  ]);

  // Earlier versions wrote "0" for -0: the database holds +0 until one
  // SET DEFAULT, and generating again changes nothing.
  const saved = structuredClone(now);

  for (const column of saved.tables[0]!.columns) {
    if (column.default !== undefined) {
      column.default = column.default.replaceAll('"-0"', '"0"');
    }
  }

  const plan = diffSchemas(saved, model);

  expect(plan.up).toEqual([
    `ALTER TABLE "records" ALTER COLUMN "single" SET DEFAULT E'{"-0","1.5","0"}'::real[]`,
    `ALTER TABLE "records" ALTER COLUMN "wide" SET DEFAULT E'{"-0"}'::double precision[]`,
  ]);
  expect(diffSchemas(structuredClone(plan.after), model).up).toEqual([]);
});

test("DDL creates enum types and tables before foreign keys, including cyclic references", () => {
  const model = schema({
    users: ({ teams }) => ({
      id: uuid.v4,
      status: oneOf("active", "disabled").default("active"),
      team: teams.nullable,
    }),
    teams: ({ users }) => ({ id: int.auto, owner: users }),
  });
  const statements = createSchemaSQL(model.$snapshot()).map(
    (query) => query.sql,
  );
  expect(statements[0]).toBe(
    "CREATE TYPE \"users_status_enum\" AS ENUM (E'active', E'disabled')",
  );
  expect(
    statements.find((sql) => sql.startsWith('CREATE TABLE "teams"')),
  ).toContain("GENERATED ALWAYS AS IDENTITY");
  expect(
    statements.findIndex((sql) =>
      sql.includes('ADD CONSTRAINT "teams_owner_id_fkey"'),
    ),
  ).toBeGreaterThan(
    statements.findIndex((sql) => sql.startsWith('CREATE TABLE "users"')),
  );
  // Dropping a type no column uses loses no data, and the saved SQL says so.
  expect(diffSchemas(model.$snapshot(), emptySnapshot()).up.at(-1)).toBe(
    '-- symmetria: caution: type "users_status_enum" is no longer used; dropping it loses no data.\nDROP TYPE "users_status_enum"',
  );
});

test("explicit renames preserve tables and columns and rename dependent constraints", () => {
  const before = schema({
    users: { id: int.auto, name: text.unique },
    posts: ({ users }) => ({ id: int.auto, author: users }),
  });
  const after = schema({
    members: { id: int.auto, displayName: text.unique },
    posts: ({ members }) => ({ id: int.auto, author: members }),
  });
  const plan = diffSchemas(before.$snapshot(), after.$snapshot(), {
    renames: {
      tables: { users: "members" },
      columns: { members: { name: "display_name" } },
    },
  });
  expect(plan.up).toContain('ALTER TABLE "users" RENAME TO "members"');
  expect(plan.up).toContain(
    'ALTER TABLE "members" RENAME COLUMN "name" TO "display_name"',
  );
  expect(plan.up.some((sql) => sql.startsWith("DROP TABLE"))).toBe(false);
  expect(plan.down).toContain('ALTER TABLE "members" RENAME TO "users"');
  expect(plan.down).toContain(
    'ALTER TABLE "users" RENAME COLUMN "display_name" TO "name"',
  );
  // Keys, unique constraints and foreign keys follow the rename instead of being rebuilt.
  expect(
    plan.up.filter((sql) => /DROP CONSTRAINT|ADD CONSTRAINT/.test(sql)),
  ).toEqual([]);
  expect(plan.up).toContain(
    'ALTER TABLE "members" RENAME CONSTRAINT "users_pkey" TO "members_pkey"',
  );
  expect(plan.up).toContain(
    'ALTER TABLE "members" RENAME CONSTRAINT "users_name_key" TO "members_display_name_key"',
  );
  expect(plan.down).toContain(
    'ALTER TABLE "users" RENAME CONSTRAINT "members_display_name_key" TO "users_name_key"',
  );
  expect(() =>
    diffSchemas(before.$snapshot(), after.$snapshot(), {
      renames: { tables: { typo: "members" } },
    }),
  ).toThrow(/invalid table rename/);

  // A hint that fits nothing says which side has no such name, and what is there.
  const refused = (renames: RenameHints): string => {
    try {
      diffSchemas(before.$snapshot(), after.$snapshot(), { renames });
    } catch (error) {
      return (error as Error).message;
    }

    return "";
  };

  expect(refused({ tables: { typo: "members" } })).toBe(
    'symmetria: invalid table rename "typo" -> "members": the latest snapshot has no table "typo" (it has "posts", "users"); a rename goes from the name in the latest snapshot to the name in the schema, both as SQL names',
  );
  expect(refused({ tables: { users: "people" } })).toBe(
    'symmetria: invalid table rename "users" -> "people": the schema has no table "people" to rename it to (it has "members", "posts"); a rename goes from the name in the latest snapshot to the name in the schema, both as SQL names',
  );
  expect(
    refused({
      tables: { users: "members" },
      columns: { members: { name: "displayName" } },
    }),
  ).toBe(
    'symmetria: invalid column rename "members.name" -> "displayName": the schema has no column "displayName" in "members" to rename it to (it has "id", "display_name"); a rename goes from the name in the latest snapshot to the name in the schema, both as SQL names',
  );
  expect(
    refused({
      tables: { users: "members" },
      columns: { members: { full_name: "display_name" } },
    }),
  ).toBe(
    'symmetria: invalid column rename "members.full_name" -> "display_name": the latest snapshot has no column "full_name" in "users" (it has "id", "name"); a rename goes from the name in the latest snapshot to the name in the schema, both as SQL names',
  );
  expect(
    refused({
      tables: { users: "members" },
      columns: { users: { name: "display_name" } },
    }),
  ).toBe(
    'symmetria: unknown column-rename table "users": column renames are keyed by the table\'s SQL name in the schema (its new name when the table is renamed too), and no table of that name is in both the latest snapshot and the schema; the tables in both are "posts", "members"',
  );
});

test("only definitions and keys that use changed columns are rebuilt", () => {
  const version = (renamed: boolean, small: boolean) =>
    schema({
      accounts: table({
        id: int.auto,
        code: text.unique,
        ...(renamed ? { displayName: text } : { name: text }),
        score: small ? int : bigint,
        slug: text,
      })
        .indexes((accounts) => ({
          bySlug: index(accounts.slug).unique,
          byScore: index(accounts.score),
        }))
        .checks((accounts) => ({
          slugShape: accounts.slug.isNot(""),
          positive: accounts.score.above(0),
        })),
    }).$snapshot();

  const plan = diffSchemas(version(false, false), version(true, true), {
    renames: { columns: { accounts: { name: "display_name" } } },
  });
  // bigint to integer converts the values: what uses the column is rebuilt.
  const rebuilds = plan.up.filter((sql) => /INDEX|CONSTRAINT/.test(sql));
  expect(rebuilds).toEqual([
    'DROP INDEX "accounts_by_score_idx"',
    'ALTER TABLE "accounts" DROP CONSTRAINT "accounts_positive_check"',
    'ALTER TABLE "accounts" ADD CONSTRAINT "accounts_positive_check" CHECK ("score" > 0)',
    'CREATE INDEX "accounts_by_score_idx" ON "accounts" USING btree ("score")',
  ]);
  // The way back only widens the column: PostgreSQL keeps the index on it,
  // and the check is built again to read as the schema declares it for bigint.
  expect(plan.down.filter((sql) => /INDEX|CONSTRAINT/.test(sql))).toEqual([
    'ALTER TABLE "accounts" DROP CONSTRAINT "accounts_positive_check"',
    'ALTER TABLE "accounts" ADD CONSTRAINT "accounts_positive_check" CHECK ("score" > E\'0\')',
  ]);
});

test("column type conversions, defaults, nullability and indexes are reversible", () => {
  const before = schema(
    { records: { id: int.auto, value: text.nullable } },
    { indexes: ({ records }) => ({ byValue: index(records.value) }) },
  );
  const after = schema(
    { records: { id: int.auto, value: int.default(0), label: text.nullable } },
    {
      indexes: ({ records }) => ({ byValue: index(records.value.descending) }),
    },
  );
  const plan = diffSchemas(before.$snapshot(), after.$snapshot(), {
    using: {
      records: {
        value: {
          up: "COALESCE(\"value\", '0')::integer",
          down: '"value"::text',
        },
      },
    },
  });
  expect(plan.up).toContain(
    'ALTER TABLE "records" ALTER COLUMN "value" TYPE integer USING COALESCE("value", \'0\')::integer',
  );
  expect(plan.up).toContain(
    'ALTER TABLE "records" ALTER COLUMN "value" SET NOT NULL',
  );
  expect(plan.up).toContain(
    'ALTER TABLE "records" ALTER COLUMN "value" SET DEFAULT 0',
  );
  expect(plan.down).toContain('ALTER TABLE "records" DROP COLUMN "label"');
  expect(plan.up[0]).toBe('DROP INDEX "by_value"');
  expect(plan.up.at(-1)).toContain('("value" DESC)');
});

test("enum changes rebuild the type and dependent indexes instead of ADD VALUE inside a transaction", () => {
  const before = schema(
    {
      records: {
        id: int,
        status: oneOf("draft", "published").default("draft"),
      },
    },
    { indexes: ({ records }) => ({ byStatus: index(records.status) }) },
  );
  const after = schema(
    {
      records: {
        id: int,
        status: oneOf("draft", "published", "archived").default("archived"),
      },
    },
    { indexes: ({ records }) => ({ byStatus: index(records.status) }) },
  );
  const plan = diffSchemas(before.$snapshot(), after.$snapshot());
  expect(
    plan.up.some((sql) =>
      sql.startsWith('ALTER TYPE "records_status_enum" RENAME TO'),
    ),
  ).toBe(true);
  expect(plan.up).toContain(
    'ALTER TABLE "records" ALTER COLUMN "status" TYPE "records_status_enum" USING "status"::text::"records_status_enum"',
  );
  expect(plan.up).toContain(
    'ALTER TABLE "records" ALTER COLUMN "status" SET DEFAULT E\'archived\'',
  );
  expect(plan.up.at(-1)).toMatch(
    /^-- symmetria: caution: type "records_status_enum_previous_\w+" held the previous labels of "records_status_enum" and is no longer used; dropping it loses no data\.\nDROP TYPE "records_status_enum_previous_/,
  );
  // lint of the saved file rates the drop of the old type as generate does.
  expect(
    lintMigrationSQL(plan.up.map((sql) => `${sql};`).join("\n")).filter(
      (finding) => finding.level !== "caution",
    ),
  ).toEqual([]);
});

test("an enum value nothing in the migration uses is appended with ADD VALUE, even transactionally", () => {
  const before = schema({
    records: {
      id: int,
      status: oneOf("draft", "published").default("draft"),
    },
  });
  const after = schema({
    records: {
      id: int,
      status: oneOf("draft", "archived", "published").default("draft"),
    },
  });
  const plan = diffSchemas(before.$snapshot(), after.$snapshot());
  expect(plan.up).toEqual([
    "ALTER TYPE \"records_status_enum\" ADD VALUE E'archived' BEFORE E'published'",
  ]);
  // Removing it again needs the rewrite.
  expect(
    plan.down.some((sql) =>
      sql.startsWith('ALTER TYPE "records_status_enum" RENAME TO'),
    ),
  ).toBe(true);
});

test("a column that becomes an enum in the migration that adds a label rebuilds the type", () => {
  const state = (...labels: [string, ...string[]]) =>
    oneOf(...labels).typeName("State");
  const before = schema({
    posts: { id: int.auto, state: state("draft", "published") },
    comments: { id: int.auto, state: text },
  }).$snapshot();
  const shared = state("draft", "published", "hidden");
  const after = schema({
    posts: { id: int.auto, state: shared },
    comments: { id: int.auto, state: shared },
  }).$snapshot();
  const plan = diffSchemas(before, after);

  // A row of comments may hold 'hidden', which PostgreSQL refuses to cast in
  // the transaction that added the label.
  expect(
    plan.up.map((sql) => sql.replaceAll(/_previous_\w+/g, "_previous")),
  ).toEqual([
    'ALTER TYPE "State" RENAME TO "State_previous"',
    "CREATE TYPE \"State\" AS ENUM (E'draft', E'published', E'hidden')",
    'ALTER TABLE "comments" ALTER COLUMN "state" TYPE "State" USING "state"::text::"State"',
    'ALTER TABLE "posts" ALTER COLUMN "state" TYPE "State" USING "state"::text::"State"',
    '-- symmetria: caution: type "State_previous" held the previous labels of "State" and is no longer used; dropping it loses no data.\nDROP TYPE "State_previous"',
  ]);
  expect(
    lintMigration(plan).map(
      (finding) => `${finding.level}: ${finding.message}`,
    ),
  ).toContain('caution: Enum "State" is rebuilt to change its labels.');
  // A renamed column, another enum and a varchar are converted the same way.
  const mood = oneOf("draft", "hidden").typeName("Mood");

  for (const [column, hints] of [
    [{ state: varchar(20) }, {}],
    [{ state: mood }, {}],
    [
      { status: text },
      { renames: { columns: { comments: { status: "state" } } } },
    ],
  ] as const) {
    expect(
      diffSchemas(
        schema({
          posts: { id: int.auto, state: state("draft", "published") },
          comments: { id: int.auto, ...column },
        }).$snapshot(),
        after,
        hints,
      ).up.filter((sql) => sql.includes("ADD VALUE")),
    ).toEqual([]);
  }

  // Each statement of an online migration commits, so the label is there
  // when the column is converted.
  expect(diffSchemas(before, after, { online: true }).up).toEqual([
    "ALTER TYPE \"State\" ADD VALUE E'hidden'",
    'ALTER TABLE "comments" ALTER COLUMN "state" TYPE "State" USING "state"::text::"State"',
  ]);
  // A column that leaves the enum, or one added with it, converts no row
  // into the new label.
  expect(
    diffSchemas(
      schema({
        posts: { id: int.auto, state: state("draft", "published") },
        comments: { id: int.auto, state: state("draft", "published") },
      }).$snapshot(),
      schema({
        posts: { id: int.auto, state: shared, second: shared.nullable },
        comments: { id: int.auto, state: text },
      }).$snapshot(),
    ).up,
  ).toEqual([
    "ALTER TYPE \"State\" ADD VALUE E'hidden'",
    'ALTER TABLE "comments" ALTER COLUMN "state" TYPE text USING "state"::text',
    'ALTER TABLE "posts" ADD COLUMN "second" "State"',
  ]);
});

test("generated object names respect PostgreSQL's byte limit and reject collisions", () => {
  const name = objectName("я".repeat(30), "long_column_name", "fkey");
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
  expect(name).toBe(objectName("я".repeat(30), "long_column_name", "fkey"));
  const invalid = schema({ records: { id: int } }).$snapshot();
  invalid.tables.push(structuredClone(invalid.tables[0]!));
  expect(() => migrationSnapshot(invalid)).toThrow(/duplicate/);
});

test("SQL splitting preserves escaped strings, quoted identifiers, nested comments and dollar bodies", () => {
  const script = `-- header ;\nCREATE TABLE "semi;colon" (value text DEFAULT E'a\\';b');
/* outer ; /* inner ; */ still outer */
DO $body$ BEGIN PERFORM 'a;b'; PERFORM 2; END $body$;
SELECT 'one'';two', 'backslash\\', $$three;four$$; -- tail
`;
  const statements = splitMigrationSQL(script);
  expect(statements).toHaveLength(3);
  expect(statements[1]).toContain("PERFORM 'a;b'; PERFORM 2;");
  expect(statements[2]).toContain("$$three;four$$");
  expect(splitMigrationSQL("-- comments only\n/* ; */")).toEqual([]);
  expect(() => splitMigrationSQL("/* comment */ COMMIT;")).toThrow(
    /transaction boundaries/,
  );
  expect(() => splitMigrationSQL("SELECT 'unterminated")).toThrow(
    /unterminated/,
  );
  expect(() => splitMigrationSQL("DO $$unterminated")).toThrow(/unterminated/);
  // A carriage return ends a comment, as in PostgreSQL: what follows is SQL,
  // and lint sees it.
  expect(splitMigrationSQL("-- note\rDROP TABLE victim; SELECT 1;")).toEqual([
    "-- note\rDROP TABLE victim",
    "SELECT 1",
  ]);
  expect(lintMigrationSQL("-- note\rDROP TABLE victim;")).toEqual([
    expect.objectContaining({ level: "destructive", statement: 1 }),
  ]);
});

test("names and labels with line breaks stay inside the comments of generated SQL and on their line of the review", () => {
  // Each name would drop the table if it ended its comment.
  const drop = (name: string) => `${name}\nDROP TABLE victim; --`;
  const before = schema({
    victim: table({ id: int.auto }),
    items: table({
      id: int.auto,
      a: text,
      mood: oneOf("kept", drop("gone")).nullable,
      score: int.named("s\u2028DROP TABLE victim; --"),
    }).indexes((t) => ({ [drop("old")]: index(t.a) })),
  });
  const after = schema({
    victim: table({ id: int.auto }),
    items: table({
      id: int.auto,
      a: text,
      mood: oneOf("kept").nullable,
      score: smallint.named("s\u2028DROP TABLE victim; --"),
      added: int.named("n\rDROP TABLE victim; --"),
    }),
  });
  const plan = diffSchemas(before.$snapshot(), after.$snapshot());
  const statements = parseMigrationSQL(formatMigrationSQL(plan.up));
  const comments = plan.up.flatMap((statement) =>
    statement.split("\n").filter((line) => line.startsWith("--")),
  );

  // The names reach the comments of the drop, the label removal, the
  // narrowing and the backfill, escaped; no DROP TABLE is SQL.
  expect(comments).toEqual([
    `-- symmetria: caution: index "items_old\\ndrop table victim; --_idx" is no longer declared; dropping it loses no data, but queries that used it can get slower.`,
    `-- symmetria: destructive: Enum "items_mood_enum" drops 'gone\\nDROP TABLE victim; --'; rows using those labels make the rebuild fail.`,
    `-- Backfill "items"."n\\rDROP TABLE victim; --" for existing rows before this statement.`,
    expect.stringMatching(
      /^-- symmetria: destructive: Column "s\\u2028DROP TABLE victim; --" narrows from integer to smallint/,
    ),
    expect.stringMatching(
      /^-- symmetria: caution: type "items_mood_enum_previous_/,
    ),
  ]);
  expect(statements).toHaveLength(plan.up.length);
  expect(
    statements.filter((statement) => statement.words[0] === "DROP"),
  ).toEqual([
    expect.objectContaining({ words: ["DROP", "INDEX"] }),
    expect.objectContaining({ words: ["DROP", "TYPE"] }),
  ]);

  // The review generate and lint print: one line per finding, one for its advice.
  const review = formatLintFindings(lintMigration(plan));

  expect(review).not.toMatch(/[\r\u2028\u2029]/);
  expect(
    review
      .split("\n")
      .every((line) => /^(DESTRUCTIVE|BLOCKING|CAUTION) | {12}\S/.test(line)),
  ).toBe(true);
  expect(review).toContain("drops 'gone\\nDROP TABLE victim; --'");
});

test("lintMigration flags destructive, blocking and cautionary changes with advice", () => {
  const before = schema({
    users: { id: int.auto, email: text, nickname: text.nullable, age: int },
    posts: { id: int.auto, title: text },
    legacy: { id: int.auto },
    records: {
      id: int.auto,
      state: oneOf("draft", "published", "archived"),
    },
  });
  const after = schema({
    users: table({
      id: int.auto,
      email: text.unique,
      nickname: text,
      age: bigint,
      score: int,
      slug: text.unique.default("x"),
    }).indexes((users) => ({ byAge: index(users.age) })),
    articles: { id: int.auto, title: text },
    records: { id: int.auto, state: oneOf("draft", "published") },
  });
  const renames = { tables: { posts: "articles" } };
  const findings = lintMigration(
    diffSchemas(before.$snapshot(), after.$snapshot(), { renames }),
    renames,
  );
  const summary = findings.map(
    (finding) =>
      `${finding.level} ${finding.table}${finding.column ? `.${finding.column}` : ""}`,
  );
  expect(summary).toEqual([
    "destructive legacy",
    "destructive records_state_enum",
    "blocking users.email",
    "blocking users.nickname",
    "blocking users.score",
    // Every existing row gets the same default, so the UNIQUE key fails.
    "blocking users.slug",
    "caution users.age",
    "caution users",
  ]);
  expect(
    findings.find((finding) => finding.table === "legacy")?.advice,
  ).toMatch(/later migration/);
  expect(formatLintFindings(findings)).toContain("DESTRUCTIVE legacy");
  expect(formatLintFindings([])).toBe("No risky operations found.");
  expect(
    lintMigration(diffSchemas(before.$snapshot(), before.$snapshot())),
  ).toEqual([]);
});

test("lintMigration follows renames into indexes and checks like the diff does", () => {
  const version = (
    name: "posts" | "articles",
    column: "views" | "hits",
    extra: boolean,
  ) =>
    schema({
      [name]: table({ id: int.auto, slug: text, [column]: int })
        .checks((posts) => ({
          positive: sql<boolean>`${posts[column]!} >= 0`,
          ...(extra ? { small: sql<boolean>`${posts[column]!} < 100` } : {}),
        }))
        .indexes((posts) => ({
          slug: index(posts.slug!).unique,
          popular: index(posts[column]!),
          ...(extra ? { both: index(posts.slug!, posts[column]!) } : {}),
        })),
    }).$snapshot();
  const lint = (
    after: ReturnType<typeof version>,
    renames: NonNullable<Parameters<typeof lintMigration>[1]>,
  ) => {
    const plan = diffSchemas(version("posts", "views", false), after, {
      renames,
    });

    return {
      up: plan.up,
      findings: lintMigration(plan, renames).map(
        (finding) => `${finding.level}: ${finding.message}`,
      ),
    };
  };

  // A table rename changes the derived index and check names only.
  const table_ = lint(version("articles", "views", false), {
    tables: { posts: "articles" },
  });
  expect(table_.up.join("\n")).not.toMatch(/CREATE|ADD CONSTRAINT/);
  expect(table_.findings).toEqual([]);

  // A column rename is followed into index keys and check expressions.
  const column = lint(version("posts", "hits", false), {
    columns: { posts: { views: "hits" } },
  });
  expect(column.up.join("\n")).not.toMatch(/CREATE|ADD CONSTRAINT/);
  expect(column.findings).toEqual([]);

  // What is really new next to the renames is still reported.
  const added = lint(version("articles", "hits", true), {
    tables: { posts: "articles" },
    columns: { articles: { views: "hits" } },
  });
  expect(added.findings).toEqual([
    'blocking: CHECK constraint "articles_small_check" is added; the statement fails when an existing row violates it.',
    'caution: Index "articles_both_idx" is created inside the migration transaction and blocks writes while it builds.',
  ]);

  // The same check written the way PostgreSQL prints it is no new check.
  const rendered = migrationSnapshot(version("posts", "views", false));
  expect(
    lintMigration(
      diffSchemas(version("posts", "views", false), {
        ...rendered,
        tables: rendered.tables.map((entry) => ({
          ...entry,
          checks: (entry.checks ?? []).map((check) => ({
            ...check,
            expression: "(views >= 0)",
          })),
        })),
      }),
    ),
  ).toEqual([]);
});

test("normalizeSqlType resolves PostgreSQL aliases for drift comparison", () => {
  expect(normalizeSqlType("timestamptz")).toBe("timestamp with time zone");
  expect(normalizeSqlType("timestamptz[]")).toBe("timestamp with time zone[]");
  expect(normalizeSqlType("varchar(40)[]")).toBe("character varying(40)[]");
  // The spellings PostgreSQL prints back differently.
  expect(normalizeSqlType("char(5)")).toBe("character(5)");
  expect(normalizeSqlType("decimal(8, 2)")).toBe("numeric(8,2)");
  expect(normalizeSqlType("dec(8,2)[]")).toBe("numeric(8,2)[]");
  // Custom types may spell modifiers with spaces; format_type() never does.
  expect(normalizeSqlType("numeric(12, 2)")).toBe("numeric(12,2)");
  expect(normalizeSqlType("Numeric( 12 , 2 )[]")).toBe("numeric(12,2)[]");
  expect(normalizeSqlType("int4[][]")).toBe("integer[][]");
  expect(normalizeSqlType("int")).toBe("integer");
  expect(normalizeSqlType("varchar(255)")).toBe("character varying(255)");
  expect(normalizeSqlType("numeric(20,2)")).toBe("numeric(20,2)");
  expect(normalizeSqlType("my_schema.post_state")).toBe("post_state");
  expect(normalizeSqlType("Timestamp With Time Zone")).toBe(
    "timestamp with time zone",
  );
});

test("a renamed table keeps its indexes and checks under their new names", () => {
  const version = (name: "categories" | "topics") =>
    schema({
      [name]: table({ id: int.auto, slug: text, rank: int })
        .indexes((rows) => ({ bySlug: index(rows.slug).unique }))
        .checks((rows) => ({ positive: rows.rank.above(0) })),
    });

  const plan = diffSchemas(
    version("categories").$snapshot(),
    version("topics").$snapshot(),
    { renames: { tables: { categories: "topics" } } },
  );
  expect(plan.up).toEqual([
    'ALTER TABLE "categories" RENAME TO "topics"',
    'ALTER TABLE "topics" RENAME CONSTRAINT "categories_pkey" TO "topics_pkey"',
    'ALTER TABLE "topics" RENAME CONSTRAINT "categories_positive_check" TO "topics_positive_check"',
    'ALTER INDEX "categories_by_slug_idx" RENAME TO "topics_by_slug_idx"',
  ]);
  expect(plan.down).toEqual([
    'ALTER TABLE "topics" RENAME TO "categories"',
    'ALTER TABLE "categories" RENAME CONSTRAINT "topics_pkey" TO "categories_pkey"',
    'ALTER TABLE "categories" RENAME CONSTRAINT "topics_positive_check" TO "categories_positive_check"',
    'ALTER INDEX "topics_by_slug_idx" RENAME TO "categories_by_slug_idx"',
  ]);
});

test("a NOT NULL column without a default is added in two steps around a backfill marker", () => {
  const before = schema({ comments: { id: int.auto, body: text } });
  const after = schema({
    comments: {
      id: int.auto,
      body: text,
      authorId: int,
      score: int.default(0),
    },
  });
  const plan = diffSchemas(before.$snapshot(), after.$snapshot());
  expect(plan.up).toEqual([
    'ALTER TABLE "comments" ADD COLUMN "author_id" integer',
    '-- Backfill "comments"."author_id" for existing rows before this statement.\nALTER TABLE "comments" ALTER COLUMN "author_id" SET NOT NULL',
    'ALTER TABLE "comments" ADD COLUMN "score" integer DEFAULT 0 NOT NULL',
  ]);
  expect(plan.down).toEqual([
    'ALTER TABLE "comments" DROP COLUMN "author_id"',
    'ALTER TABLE "comments" DROP COLUMN "score"',
  ]);
});

test("extensions, operator classes and storage options round-trip through snapshots and DDL", () => {
  const documents = table({
    id: int.auto,
    embedding: vector(3),
  }).indexes((documents) => ({
    embedding: index(operatorClass(documents.embedding, "vector_cosine_ops"))
      .using("hnsw")
      .with({ m: 16, ef_construction: 64 }),
  }));
  const model = schema({ documents }, { extensions: ["vector"] });
  const snapshot = migrationSnapshot(model.$snapshot());
  const roundTrip = parseMigrationSnapshot(
    JSON.parse(JSON.stringify(snapshot)),
  );

  expect(roundTrip).toEqual(snapshot);
  expect(snapshot.extensions).toEqual(["vector"]);
  expect(snapshot.tables[0]!.indexes[0]).toMatchObject({
    method: "hnsw",
    opclasses: ["vector_cosine_ops"],
    with: { ef_construction: 64, m: 16 },
  });

  // Schemas without the new features serialize exactly as before.
  const plain = migrationSnapshot(
    schema({ rows: { id: int, name: text } }).$snapshot(),
  );
  const serialized = JSON.stringify(plain);
  expect(serialized).not.toContain("opclasses");
  expect(serialized).not.toContain('"with"');
  expect(serialized).not.toContain("extensions");
  expect(snapshotHash(plain)).toBe(
    snapshotHash(parseMigrationSnapshot(JSON.parse(serialized))),
  );

  const statements = createSchemaSQL(model.$snapshot()).map(
    (entry) => entry.sql,
  );
  expect(statements[0]).toBe('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE');
  expect(statements.at(-1)).toBe(
    `CREATE INDEX "documents_embedding_idx" ON "documents" USING hnsw ("embedding" vector_cosine_ops) WITH (ef_construction = 64, m = 16)`,
  );

  const withoutExtension = schema({ documents }).$snapshot();
  const removal = diffSchemas(model.$snapshot(), withoutExtension);
  expect(removal.up).toEqual([
    '-- extension "vector" is kept; drop it manually once nothing else uses it',
  ]);
  expect(removal.down).toEqual([
    'CREATE EXTENSION IF NOT EXISTS "vector" CASCADE',
  ]);

  const retuned = schema(
    {
      documents: table({ id: int.auto, embedding: vector(3) }).indexes(
        (documents) => ({
          embedding: index(
            operatorClass(documents.embedding, "vector_cosine_ops"),
          )
            .using("hnsw")
            .with({ m: 32, ef_construction: 64 }),
        }),
      ),
    },
    { extensions: ["vector"] },
  );
  expect(diffSchemas(model.$snapshot(), retuned.$snapshot()).up).toEqual([
    'DROP INDEX "documents_embedding_idx"',
    `CREATE INDEX "documents_embedding_idx" ON "documents" USING hnsw ("embedding" vector_cosine_ops) WITH (ef_construction = 64, m = 32)`,
  ]);

  const broken = JSON.parse(JSON.stringify(snapshot));
  broken.tables[0].indexes[0].opclasses = ["vector_cosine_ops", "extra"];
  expect(() => parseMigrationSnapshot(broken)).toThrow(
    /invalid migration snapshot/,
  );
  const badExtension = { ...snapshot, extensions: ["Vector"] };
  expect(() => parseMigrationSnapshot(badExtension)).toThrow(
    /invalid migration snapshot/,
  );
});

test("changing ON UPDATE recreates the foreign key; keeping it changes nothing", () => {
  const build = (cascade: boolean) => {
    const users = table({ id: int.auto });

    return schema({
      users,
      posts: table({
        id: int.auto,
        author: cascade ? users.onUpdate.cascade : users,
      }),
    }).$snapshot();
  };

  expect(diffSchemas(build(true), build(true)).up).toEqual([]);
  const changed = diffSchemas(build(false), build(true));
  // The key held with the same column and target, so adding it again cannot
  // fail; the saved SQL says so, and lint rates it as generate does.
  expect(changed.up).toEqual([
    'ALTER TABLE "posts" DROP CONSTRAINT "posts_author_id_fkey"',
    '-- symmetria: caution: the foreign key held with the same column and target; only its actions change, so existing rows still match.\nALTER TABLE "posts" ADD CONSTRAINT "posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE',
  ]);
  expect(
    lintMigrationSQL(changed.up.map((sql) => `${sql};`).join("\n")).map(
      (finding) => finding.level,
    ),
  ).toEqual(["caution", "caution"]);
  expect(lintMigration(changed).map((finding) => finding.level)).toEqual([
    "caution",
  ]);
  // Online, every statement commits on its own: one statement drops the key
  // and adds it again, so no commit boundary leaves the table without it,
  // and the rows it held are read again without blocking writes.
  const online = diffSchemas(build(false), build(true), { online: true });

  expect(online.up).toEqual([
    '-- symmetria: caution: the foreign key held with the same column and target; only its actions change, and one statement replaces it, so the table is never without it.\nALTER TABLE "posts" DROP CONSTRAINT "posts_author_id_fkey", ADD CONSTRAINT "posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID',
    'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_author_id_fkey"',
  ]);
  expect(online.down).toEqual([
    '-- symmetria: caution: the foreign key held with the same column and target; only its actions change, and one statement replaces it, so the table is never without it.\nALTER TABLE "posts" DROP CONSTRAINT "posts_author_id_fkey", ADD CONSTRAINT "posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users" ("id") ON DELETE RESTRICT NOT VALID',
    'ALTER TABLE "posts" VALIDATE CONSTRAINT "posts_author_id_fkey"',
  ]);
  expect(
    lintMigrationSQL(online.up.map((sql) => `${sql};`).join("\n")).map(
      (finding) => finding.level,
    ),
  ).toEqual(["caution", "caution", "caution"]);
  expect(lintMigration(online).map((finding) => finding.message)).toEqual([
    'The foreign key of column "author_id" is replaced to change its actions: one statement drops it and adds it again NOT VALID, so the table is never without it, and a separate statement checks every existing row again while reads and writes go on.',
  ]);

  // A key whose table is renamed as well changes its name: it is dropped
  // first and added again after the rename, and the finding says so, not
  // that one statement replaces it.
  const renamed = (() => {
    const users = table({ id: int.auto });

    return schema({
      users,
      articles: table({
        id: int.auto,
        author: users.onDelete.restrict.onUpdate.cascade,
      }),
    }).$snapshot();
  })();
  const renames = { tables: { posts: "articles" } };
  const moved = diffSchemas(build(false), renamed, { online: true, renames });

  expect(
    moved.up.map((statement) =>
      statement.split("\n").at(-1)!.split(" ").slice(0, 6).join(" "),
    ),
  ).toEqual([
    'ALTER TABLE "posts" DROP CONSTRAINT "posts_author_id_fkey"',
    'ALTER TABLE "posts" RENAME TO "articles"',
    'ALTER TABLE "articles" RENAME CONSTRAINT "posts_pkey"',
    'ALTER TABLE "articles" ADD CONSTRAINT "articles_author_id_fkey"',
    'ALTER TABLE "articles" VALIDATE CONSTRAINT "articles_author_id_fkey"',
  ]);
  expect(
    lintMigration(moved, renames)
      .map((finding) => finding.message)
      .filter((message) => message.includes("foreign key")),
  ).toEqual([
    'The foreign key of column "author_id" is rebuilt to change its actions: it is dropped, added again NOT VALID further down, and validated in a separate statement while reads and writes go on. Between the two the table is without the key.',
  ]);
  // NO ACTION stays out of snapshots, so earlier snapshots compare unchanged.
  expect(
    migrationSnapshot(build(false))
      .tables.find((table) => table.name === "posts")!
      .columns.find((column) => column.name === "author_id")!.references,
  ).toEqual({ table: "users", column: "id", onDelete: "restrict" });
});

test("a named enum shared by several columns is one type that changes and renames in place", () => {
  const build = (name: string, labels: [string, ...string[]]) => {
    const role = oneOf(...labels).typeName(name);

    return schema({
      users: { id: int.auto, role: role.default("USER") },
      invites: { id: int.auto, role },
    }).$snapshot();
  };

  const created = createSchemaSQL(build("Role", ["USER", "ADMIN"])).map(
    (statement) => statement.sql,
  );
  expect(created.filter((sql) => sql.startsWith("CREATE TYPE"))).toEqual([
    "CREATE TYPE \"Role\" AS ENUM (E'USER', E'ADMIN')",
  ]);
  expect(
    migrationSnapshot(build("Role", ["USER", "ADMIN"])).enumerations,
  ).toEqual([{ name: "Role", values: ["USER", "ADMIN"] }]);

  // A label nothing in the migration uses is added in place.
  expect(
    diffSchemas(
      build("Role", ["USER", "ADMIN"]),
      build("Role", ["USER", "EDITOR", "ADMIN"]),
    ).up,
  ).toEqual(["ALTER TYPE \"Role\" ADD VALUE E'EDITOR' BEFORE E'ADMIN'"]);

  // Removing or reordering labels rebuilds the type once for both columns.
  const reordered = diffSchemas(
    build("Role", ["USER", "ADMIN"]),
    build("Role", ["ADMIN", "USER"]),
  ).up;
  expect(reordered.filter((sql) => sql.startsWith("CREATE TYPE"))).toEqual([
    "CREATE TYPE \"Role\" AS ENUM (E'ADMIN', E'USER')",
  ]);
  expect(reordered.filter((sql) => / TYPE "Role" USING /.test(sql))).toEqual([
    'ALTER TABLE "invites" ALTER COLUMN "role" TYPE "Role" USING "role"::text::"Role"',
    'ALTER TABLE "users" ALTER COLUMN "role" TYPE "Role" USING "role"::text::"Role"',
  ]);

  // A new name with the same labels and columns is a rename, not a rebuild.
  const renamed = diffSchemas(
    build("Role", ["USER", "ADMIN"]),
    build("UserRole", ["USER", "ADMIN"]),
  );
  expect(renamed.up).toEqual(['ALTER TYPE "Role" RENAME TO "UserRole"']);
  expect(renamed.down).toEqual(['ALTER TYPE "UserRole" RENAME TO "Role"']);
  // The rename rewrites nothing, so lint has nothing to report.
  expect(lintMigration(renamed)).toEqual([]);

  // A derived name follows its table.
  const version = (name: "accounts" | "members") =>
    schema({ [name]: { id: int.auto, state: oneOf("on", "off") } }).$snapshot();
  expect(
    diffSchemas(version("accounts"), version("members"), {
      renames: { tables: { accounts: "members" } },
    }).up,
  ).toContain(
    'ALTER TYPE "accounts_state_enum" RENAME TO "members_state_enum"',
  );

  // Two columns cannot share a derived name, and a named type needs one label list.
  expect(() =>
    migrationSnapshot({
      tables: [
        {
          name: "a",
          sqlName: "a",
          junction: false,
          relations: [],
          columns: [
            {
              name: "role",
              sqlName: "role",
              sqlType: "enum",
              notNull: true,
              unique: false,
              primaryKey: false,
              enumerationValues: ["x"],
              enumerationName: "Role",
            },
            {
              name: "kind",
              sqlName: "kind",
              sqlType: "enum",
              notNull: true,
              unique: false,
              primaryKey: false,
              enumerationValues: ["y"],
              enumerationName: "Role",
            },
          ],
        },
      ],
    }),
  ).toThrow(/enum type "Role" is declared with different labels/);
});

test("collations are part of the column type and change with ALTER COLUMN TYPE", () => {
  const build = (collation?: string) =>
    schema({
      codes: {
        id: int.auto,
        code: collation ? text.collate(collation).unique : text.unique,
      },
    }).$snapshot();

  expect(
    createSchemaSQL(build("C")).map((statement) => statement.sql)[0],
  ).toContain('"code" text COLLATE "C" NOT NULL');
  expect(diffSchemas(build("C"), build("C")).up).toEqual([]);

  const plan = diffSchemas(build(), build("C"));
  expect(plan.up).toContain(
    'ALTER TABLE "codes" ALTER COLUMN "code" TYPE text COLLATE "C" USING "code"::text COLLATE "C"',
  );
  expect(plan.down).toContain(
    'ALTER TABLE "codes" ALTER COLUMN "code" TYPE text USING "code"::text',
  );
  expect(
    migrationSnapshot(build("C")).tables[0]!.columns.find(
      (column) => column.name === "code",
    ),
  ).toMatchObject({ collation: "C" });
  // Snapshots without collations keep their hashes.
  expect(snapshotHash(migrationSnapshot(build()))).toBe(
    snapshotHash(parseMigrationSnapshot(migrationSnapshot(build()))),
  );
});

test("identity generation changes in place between ALWAYS and BY DEFAULT", () => {
  const build = (byDefault: boolean) =>
    schema({
      items: { id: byDefault ? int.auto.byDefault : int.auto, label: text },
    }).$snapshot();

  expect(
    createSchemaSQL(build(true)).map((statement) => statement.sql)[0],
  ).toContain('"id" integer GENERATED BY DEFAULT AS IDENTITY NOT NULL');
  expect(migrationSnapshot(build(true)).tables[0]!.columns[0]).toMatchObject({
    identity: true,
    identityByDefault: true,
  });
  expect(diffSchemas(build(false), build(true))).toMatchObject({
    up: ['ALTER TABLE "items" ALTER COLUMN "id" SET GENERATED BY DEFAULT'],
    down: ['ALTER TABLE "items" ALTER COLUMN "id" SET GENERATED ALWAYS'],
  });

  const plain = schema({ items: { id: int, label: text } }).$snapshot();
  expect(diffSchemas(plain, build(true)).up).toEqual([
    'ALTER TABLE "items" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY',
    'SELECT setval(pg_get_serial_sequence(E\'"items"\', E\'id\'), GREATEST(COALESCE(MAX("id"), 0), 0) + 1, false) FROM "items"',
  ]);
});

test("checks and partial indexes accept boolean expressions without = true", () => {
  const model = schema({
    products: table({
      id: int.auto,
      price: int,
      active: bool,
      deletedAt: timestamptz.nullable,
    })
      .checks((products) => ({
        positive: sql<boolean>`${products.price} > 0`,
        compared: sql<boolean>`${products.price} < 1000`.is(true),
      }))
      .indexes((products) => ({
        live: index(products.price).where(
          sql<boolean>`${products.deletedAt} IS NULL`,
        ),
        enabled: index(products.price).where(products.active),
      })),
  });
  const table_ = model.$snapshot().tables[0]!;

  expect(table_.checks).toEqual([
    {
      name: "positive",
      sqlName: "products_positive_check",
      expression: '"price" > 0',
    },
    {
      name: "compared",
      sqlName: "products_compared_check",
      expression: '("price" < 1000) = TRUE',
    },
  ]);
  expect(
    Object.fromEntries(
      table_.indexes!.map((entry) => [entry.name, entry.where]),
    ),
  ).toEqual({ live: '"deleted_at" IS NULL', enabled: '"active"' });
});

test("timestamptz and timestamp convert at UTC, not in the migrating session's time zone", () => {
  const build = (zoned: boolean) =>
    schema({
      events: { id: int.auto, at: zoned ? timestamptz : timestamp(3) },
    }).$snapshot();

  expect(diffSchemas(build(true), build(false))).toMatchObject({
    up: [
      // Rounding to milliseconds loses digits; the saved SQL says so for lint.
      `-- symmetria: destructive: Column "at" narrows from timestamptz to timestamp(3): fractional seconds are rounded to 3 digits.\nALTER TABLE "events" ALTER COLUMN "at" TYPE timestamp(3) USING "at" AT TIME ZONE 'UTC'`,
    ],
    down: [
      `ALTER TABLE "events" ALTER COLUMN "at" TYPE timestamptz USING "at" AT TIME ZONE 'UTC'`,
    ],
  });

  // An array has no AT TIME ZONE: the cast runs with the zone set to UTC.
  const arrays = (zoned: boolean) =>
    schema({
      events: { id: int.auto, at: zoned ? timestamptz.array : timestamp.array },
    }).$snapshot();

  expect(diffSchemas(arrays(true), arrays(false))).toMatchObject({
    up: [
      "SET TIME ZONE 'UTC'",
      'ALTER TABLE "events" ALTER COLUMN "at" TYPE timestamp[] USING "at"::timestamp[]',
      "RESET TIME ZONE",
    ],
    down: [
      "SET TIME ZONE 'UTC'",
      'ALTER TABLE "events" ALTER COLUMN "at" TYPE timestamptz[] USING "at"::timestamptz[]',
      "RESET TIME ZONE",
    ],
  });
});

test("expression keys ignore rendering and keep meaning", () => {
  const types = new Map([
    ["score", "integer"],
    ["label", "varchar(10)"],
    ["code", "text"],
    ["active", "boolean"],
  ]);
  const same = (left: string, right: string) =>
    expect(expressionKey(left, types)).toBe(expressionKey(right, types));
  const different = (left: string, right: string) =>
    expect(expressionKey(left, types)).not.toBe(expressionKey(right, types));

  // The String methods on a citext or char(n) column: PostgreSQL passes the
  // column to lower(), upper() and the trims as text, and prints that cast.
  // Anywhere else a cast to text changes what is compared, and other types
  // have functions of these names for themselves.
  const others = new Map([
    ["handle", "citext"],
    ["code", "char(3)"],
    ["span", "tsrange"],
    ["label", "text"],
  ]);

  for (const [left, right, equal] of [
    ['lower("handle")', "lower((handle)::text)", true],
    ['(upper("code"))', "upper((code)::text)", true],
    [
      '(btrim("handle")) = "handle"',
      "(btrim((handle)::text) = (handle)::text)",
      true,
    ],
    ['"code" = (upper("code"))', "((code)::text = upper((code)::text))", true],
    ['ltrim("code", "code")', "ltrim((code)::text, (code)::text)", true],
    ["\"handle\" = 'Bob'", "((handle)::text = 'Bob'::text)", false],
    ['"code" = "label"', '("code")::text = "label"', false],
    ['length("code")', "length((code)::text)", false],
    ['lower("span")', "lower((span)::text)", false],
    [
      "replace(\"handle\", 'a', 'b')",
      "replace((handle)::text, 'a'::text, 'b'::text)",
      false,
    ],
  ] as const) {
    expect([
      left,
      expressionKey(left, others) === expressionKey(right, others),
    ]).toEqual([left, equal]);
  }

  same('"score" > -100', "(score > '-100'::integer)");
  same('"score" BETWEEN 1 AND 10', "((score >= 1) AND (score <= 10))");
  same('NOT ("score" BETWEEN 1 AND 10)', "((score < 1) OR (score > 10))");
  same(
    `"label" IN (E'a', E'b')`,
    "((label)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))",
  );
  same(`"label" NOT IN (E'a')`, "((label)::text <> 'a'::text)");
  same(`"code" LIKE E'a%'`, "(code ~~ 'a%'::text)");
  same(`NOT ("code" ILIKE E'%b')`, "(code !~~* '%b'::text)");
  same('"active" = TRUE', "active");
  same('"active" = FALSE', "(NOT active)");
  same('NOT ("label" IS NULL)', "(label IS NOT NULL)");
  same('0 < "score"', "(score > 0)");
  same(
    '("score" > 0 AND ("score" < 5 OR "code" <> E\'x\'))',
    "((score > 0) AND ((score < 5) OR (code <> 'x'::text)))",
  );
  same('length("label") > 0', "(length((label)::text) > 0)");
  same("/* note */ score   >  0 -- trailing", "score > 0");

  different('"score" > 0', '"score" >= 0');
  different(`"code" = E'007'`, `"code" = E'7'`);
  different(`"code" LIKE E'a%'`, `"code" ILIKE E'a%'`);
  different('"score" / 2 > 1', '"score"::numeric / 2 > 1');
  different(`"label" IN (E'a', E'b')`, `"label" IN (E'a', E'c')`);
  // A number and a string select different operators, and a date or JSON
  // type decides what the text means.
  different(`"doc" -> 0 IS NOT NULL`, `"doc" -> '0' IS NOT NULL`);
  different(
    `"at" > '2026-01-01 00:00:00+00'::timestamptz`,
    `"at" > '2026-01-01 00:00:00+00'::timestamp`,
  );
  different(
    `"doc" = '{"a":1}'::jsonb`,
    `"doc"::json::text = '{"a":1}'::json::text`,
  );
  // A cast to text of a column that is not text keeps its meaning, and so
  // does a real literal, which compares in single precision.
  different(`"score"::text = E'1'`, `"score" = E'1'`);
  different('"ratio" < 0.1::text::real', '"ratio" < 0.1');
  same('"ratio" < 0.1::text::real', "(ratio < ((0.1)::text)::real)");
  // A cast that changes the value is part of the expression: a length
  // truncates, an integer type rounds and a scale rounds too.
  different(`"code"::varchar(3) = E'abc'`, `"code" = E'abc'`);
  different(`"label"::varchar(3) = E'abc'`, `"label" = E'abc'`);
  different(`"code" = 'abc'::varchar(2)`, `"code" = 'abc'`);
  different(`"code" = 'abc'::char(2)`, `"code" = 'abc'`);
  different('"score" > 1.9::integer', '"score" > 1.9');
  different(`"score" > '1.9'::integer`, '"score" > 1.9');
  different('"score" > 1.25::numeric(3,1)', '"score" > 1.25');
  // The same casts over a value they leave alone are still rendering.
  same(`"code" = 'ab'::varchar(2)`, `"code" = 'ab'`);
  same('"score" > 1.50::numeric(3,1)', '"score" > 1.50');
  same('"score" > 2.0::integer', '"score" > 2.0');
  same(`"label"::varchar(10) = E'a'`, `"label" = E'a'`);
  // As PostgreSQL prints them back.
  same(
    `"code" = 'abc'::varchar(2)`,
    "(code = ('abc'::character varying(2))::text)",
  );
  same(`"code" = 'abc'::char(2)`, "(code = ('abc'::character(2))::text)");
  same(
    `"label"::varchar(3) = E'abc'`,
    "(((label)::character varying(3))::text = 'abc'::text)",
  );
  same('"ratio" > 1.25::numeric(3,1)', "(ratio > 1.25::numeric(3,1))");
  same('"score" > 1.9::integer', "(score > (1.9)::integer)");
  same(
    `"code"::varchar(3) = E'abc'`,
    "(((code)::character varying(3))::text = 'abc'::text)",
  );
  // SQL the parser does not model is compared as text.
  same("x SIMILAR TO 'a'", "x  SIMILAR TO 'a'");
  // There, a negative number and a bytea value read the same in the
  // spellings of 3.5.0 (`-5`, `'\x01'::bytea`) and 3.6.0 (`(-5)`, `E'\\x01'::bytea`).
  same(`"s"[1] > -5`, `"s"[1] > (-5)`);
  same(`"s"[1] - -5 > -1e+21`, `"s"[1] - (-5) > (-1e+21)`);
  same(`"s"[1]>-5`, `"s"[1]>(-5)`);
  same(`f("s"[1], -5) IN (-1)`, `f("s"[1], (-5)) IN ((-1))`);
  same(
    `ARRAY[-1] && "s" AND "s"[-1] BETWEEN -2 AND 0`,
    `ARRAY[(-1)] && "s" AND "s"[(-1)] BETWEEN (-2) AND 0`,
  );
  same(`"s"[1] >= -1::numeric(10,2)`, `"s"[1] >= (-1)::numeric(10,2)`);
  same(
    String.raw`"b" <> '\x0102'::bytea OR "s"[1] > 0`,
    String.raw`"b" <> E'\\x0102'::bytea OR "s"[1] > 0`,
  );
  // Elsewhere the parentheses mean something.
  different(`"s"[1]::text = -5::text`, `"s"[1]::text = (-5)::text`);
  different(`"s"[1] - -5 > 0`, `"s"[1]--5 > 0`);
  different(`"s"[1] @-5`, `"s"[1] @(-5)`);
  different(`g (-5) > "s"[1]`, `g -5 > "s"[1]`);
  different(`"s"[1] > '(-5)'`, `"s"[1] > '-5'`);
  different(`"s"[1] > $q$(-5)$q$`, `"s"[1] > $q$-5$q$`);
  different(
    String.raw`"b" <> E'\\x01'::text OR "s"[1] > 0`,
    String.raw`"b" <> '\x01'::text OR "s"[1] > 0`,
  );
  // A negative number cast through text to a number type, as a real[]
  // element compared with one and arithmetic on array elements write it.
  same(`"r"[1] > -0.5::text::real`, `"r"[1] > (-0.5)::text::real`);
  same(
    `("s"[1])::double precision + -1::text::double precision > 0`,
    `("s"[1])::double precision + (-1)::text::double precision > 0`,
  );
  same(
    `CASE "e" WHEN E'a' THEN -2147483647::text::integer END > "s"[1]`,
    `CASE "e" WHEN E'a' THEN (-2147483647)::text::integer END > "s"[1]`,
  );
  // Not where the minus and the casts give another value: text negated,
  // the sign of a float zero, a rounding to zero before a float, the most
  // negative integer.
  different(`"s"[1]::text <> -5::int::text`, `"s"[1]::text <> (-5)::int::text`);
  different(
    `"s"[1] > 0 OR "x" <> (-0::float8)::text`,
    `"s"[1] > 0 OR "x" <> ((-0)::float8)::text`,
  );
  different(`"r"[1] > -0::text::real`, `"r"[1] > (-0)::text::real`);
  different(`"r"[1] > -0.4::int::real`, `"r"[1] > (-0.4)::int::real`);
  different(`"s"[1] > -2147483648::int4`, `"s"[1] > (-2147483648)::int4`);
  different(
    `"s"[1] > -32768::text::smallint`,
    `"s"[1] > (-32768)::text::smallint`,
  );
  // The parser keeps these apart too.
  different(`"x" <> (-0::float8)::text`, `"x" <> ((-0)::float8)::text`);
  different(`"ratio" > -0::real`, `"ratio" > (-0)::real`);
  different(`"code" <> -5::text`, `"code" <> (-5)::text`);
  different(`"score" > -2147483648::int4`, `"score" > (-2147483648)::int4`);
  same(`"ratio" > -0.5::text::real`, `"ratio" > (-0.5)::text::real`);
  same(`"ratio" > -0::real`, `"ratio" > '-0'::real`);
  // Each cast of a chain keeps what it does to a literal: a number out of
  // an integer type's range or a numeric(p,s)'s digits fails, an exponent is
  // a number like any other, and a float rounds half to even where a
  // numeric rounds half away from zero (2.5::float8::integer is 2,
  // 2.5::integer is 3).
  different(
    `"score" > -32768::smallint::integer`,
    `"score" > (-32768)::smallint::integer`,
  );
  different(`"score" > 32768::smallint::integer`, `"score" > 32768::integer`);
  different(`"score" > 32768::smallint`, `"score" > 32768`);
  different(`"score" > 1e3::numeric(4,1)`, `"score" > 1e3`);
  different(`"score" > 2.5e0::integer`, `"score" > 2.5e0`);
  different(`"score" > 25e-1::smallint`, `"score" > 25e-1`);
  different(`"score" > 2.5::float8::integer`, `"score" > 2.5::integer`);
  different(`"score" > 2.5::real::integer`, `"score" > 2.5::integer`);
  different(`"score" > 0.1::real::float8`, `"score" > 0.1::float8`);
  same(`"score" > (-32768)::smallint::integer`, `"score" > -32768`);
  same(`"score" > 1.5e1::integer`, `"score" > 1.5e1`);
  same(`"score" > 2::float8::integer`, `"score" > 2`);
  same(
    `"score" > 2.5::numeric::float8::integer`,
    `"score" > 2.5::float8::integer`,
  );
  // As PostgreSQL prints them back; it drops a second cast to one type.
  same(
    `"score" > -32768::smallint::integer`,
    "(score > (- ((32768)::smallint)::integer))",
  );
  same(
    `"score" > 2.5::float8::integer`,
    "(score > ((2.5)::double precision)::integer)",
  );
  same(
    `"score" > 2147483647::real::bigint::bigint`,
    "(score > ((2147483647)::real)::bigint)",
  );
  same(
    `"score" > '2147483649'::numeric::numeric(3,0)::smallint`,
    "(score > ('2147483649'::numeric(3,0))::smallint)",
  );
});

test("checks, predicates and computed keys written either way need no migration", () => {
  const build = (raw: boolean) =>
    schema({
      items: table({
        id: int.auto,
        score: int,
        label: varchar(10).nullable,
        active: bool,
        state: oneOf("open", "closed"),
      })
        .checks((items) =>
          raw
            ? {
                score: sql<boolean>`(${items.score} > '-100'::integer)`,
                range: sql<boolean>`((${items.score} >= 1) AND (${items.score} <= 10))`,
                label: sql<boolean>`((${items.label})::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))`,
                active: sql<boolean>`(${items.active} = true)`,
              }
            : {
                score: items.score.above(-100),
                range: items.score.between(1, 10),
                label: items.label.in(["a", "b"]),
                active: items.active,
              },
        )
        .indexes((items) => ({
          live: index(items.score).where(
            raw
              ? sql<boolean>`${items.state} = 'open'::items_state_enum`
              : items.state.is("open"),
          ),
          next: index(
            (raw ? sql<number>`(${items.score} + 1)` : items.score.plus(1))
              .descending,
          ),
        })),
    });
  const dsl = migrationSnapshot(build(false).$snapshot());
  const raw = migrationSnapshot(build(true).$snapshot());

  expect(diffSchemas(dsl, raw)).toMatchObject({ up: [], down: [] });
  expect(diffSchemas(raw, dsl)).toMatchObject({ up: [], down: [] });

  // A real change is still a migration, in checks and in predicates.
  const changed = migrationSnapshot(
    schema({
      items: table({
        id: int.auto,
        score: int,
        label: varchar(10).nullable,
        active: bool,
        state: oneOf("open", "closed"),
      })
        .checks((items) => ({
          score: items.score.above(-99),
          range: items.score.between(1, 10),
          label: items.label.in(["a", "b"]),
          active: items.active,
        }))
        .indexes((items) => ({
          live: index(items.score).where(items.state.is("closed")),
          next: index(items.score.plus(1).descending),
        })),
    }).$snapshot(),
  );

  expect(diffSchemas(raw, changed).up).toEqual([
    'DROP INDEX "items_live_idx"',
    'ALTER TABLE "items" DROP CONSTRAINT "items_score_check"',
    'ALTER TABLE "items" ADD CONSTRAINT "items_score_check" CHECK ("score" > (-99))',
    `CREATE INDEX "items_live_idx" ON "items" USING btree ("score") WHERE "state" = E'closed'`,
  ]);
});

test("a minus before a cast that changes the number is the cast of the negated number where PostgreSQL gives both one value", () => {
  const types = new Map([
    ["f", "double precision"],
    ["x", "real"],
    ["n", "integer"],
  ]);
  const same = (left: string, right: string) =>
    expect(expressionKey(left, types)).toBe(expressionKey(right, types));
  const different = (left: string, right: string) =>
    expect(expressionKey(left, types)).not.toBe(expressionKey(right, types));

  // PostgreSQL reads `-0.5::integer` (3.5.0's spelling) as `-(0.5::integer)`,
  // -1 like `(-0.5)::integer`: an integer, numeric or float rounds the same
  // on either side of zero.
  for (const [number, casts] of [
    ["0.5", "::integer"],
    ["0.25", "::real::float8"],
    ["5", "::real::float8"],
    ["1.5", "::smallint"],
    ["2.5", "::float8::integer"],
    ["0.81743454", "::text::numeric(5,2)"],
    ["2147483520", "::real::integer"],
    ["1e2", "::float8::bigint"],
    ["0.0", "::bigint"],
  ]) {
    same(`"f" > -${number}${casts}`, `"f" > (-${number})${casts}`);
    // SQL the parser does not model (a subscript) is compared as text.
    same(`"s"[1] > -${number}${casts}`, `"s"[1] > (-${number})${casts}`);
  }

  same(`("f" + -0.1::real::float8)`, `("f" + (-0.1)::real::float8)`);

  // Not where the positive number reaches an integer type's most negative
  // value on the way, which PostgreSQL refuses, nor where a float comes out
  // zero, whose sign only the minus outside the casts keeps.
  for (const [number, casts] of [
    ["32767.5", "::smallint"],
    ["2147483647", "::real::integer"],
    ["2147483647.5", "::float8::integer"],
    ["9223372036854775807", "::float8::bigint"],
    ["1e-7", "::integer::float8"],
    ["0.5", "::real::integer::float8"],
    ["0.04", "::numeric(2,1)::float8"],
    ["0", "::real::float8"],
    ["1", "::numeric(2,-3)::float8"],
  ]) {
    different(`"f" > -${number}${casts}`, `"f" > (-${number})${casts}`);
    different(`"s"[1] > -${number}${casts}`, `"s"[1] > (-${number})${casts}`);
  }
});

test("checks and indexes 3.5.0 saved with a minus before a value-changing cast need no migration", () => {
  const current = migrationSnapshot(
    schema({
      items: table({ id: int.auto, n: int, f: doublePrecision, x: real })
        .checks((t) => ({
          a: sql<boolean>`${t.f} > ${-0.5}::integer`,
          b: sql<boolean>`${t.x} <> ${-0.25}::real::float8`,
          c: sql<boolean>`${t.n} <> ${-5}::real::float8`,
          refused: sql<boolean>`${t.n} > ${-32767.5}::smallint`,
        }))
        .indexes((t) => ({
          p: index(t.n).where(sql<boolean>`${t.f} > ${-1.5}::smallint`),
          e: index(sql<number>`(${t.f} + ${-0.1}::real::float8)`),
        })),
    }).$snapshot(),
  );
  // 3.5.0 wrote the numbers without parentheses.
  const saved = parseMigrationSnapshot(
    JSON.parse(
      JSON.stringify(current).replace(/\((-\d[\d.]*)\)/g, "$1"),
    ) as typeof current,
  );

  expect(saved.tables[0]!.checks!.map((check) => check.expression)).toEqual([
    '"f" > -0.5::integer',
    '"x" <> -0.25::real::float8',
    '"n" <> -5::real::float8',
    '"n" > -32767.5::smallint',
  ]);
  // Only the check PostgreSQL refused in 3.5.0's spelling is written again.
  expect(diffSchemas(saved, current).up).toEqual([
    'ALTER TABLE "items" DROP CONSTRAINT "items_refused_check"',
    'ALTER TABLE "items" ADD CONSTRAINT "items_refused_check" CHECK ("n" > (-32767.5)::smallint)',
  ]);
});

test("a default or index predicate 3.5.0 saved ending in a -- comment needs no migration, and SQL restoring it ends the comment", () => {
  const current = migrationSnapshot(
    schema({
      items: table({
        id: int.auto,
        n: int.default(sql`1 -- one`).nullable,
        m: int.nullable,
      }).indexes((t) => ({
        m: index(t.m).where(sql<boolean>`${t.m} > 0 -- positive`),
      })),
    }).$snapshot(),
  );
  // 3.5.0 saved them without the line break after the comment.
  const saved = parseMigrationSnapshot(
    JSON.parse(JSON.stringify(current).replaceAll("\\n", "")) as typeof current,
  );

  expect(saved.tables[0]!.columns[1]!.default).toBe("1 -- one");
  expect(saved.tables[0]!.indexes[0]!.where).toBe('"m" > 0 -- positive');
  expect(diffSchemas(saved, current)).toMatchObject({ up: [], down: [] });

  // A later migration that changes both restores them on the way down, each
  // statement apart: the comment does not take in the semicolon after it.
  const later = migrationSnapshot(
    schema({
      items: table({
        id: int.auto,
        n: int.default(2).nullable,
        m: int.nullable,
      }),
    }).$snapshot(),
  );
  const plan = diffSchemas(saved, later);
  const down = splitMigrationSQL(formatMigrationSQL(plan.down));

  expect(plan.before.tables[0]!.columns[1]!.default).toBe("1 -- one");
  expect(down).toHaveLength(plan.down.length);
  expect(down).toContain(
    'ALTER TABLE "items" ALTER COLUMN "n" SET DEFAULT 1 -- one',
  );
  expect(down).toContain(
    'CREATE INDEX "items_m_idx" ON "items" USING btree ("m") WHERE "m" > 0 -- positive',
  );
});

test("a type change PostgreSQL has no cast for asks for the conversion", () => {
  const number = schema({
    items: table({ id: int.auto, value: int }),
  }).$snapshot();
  const identifier = schema({
    items: table({ id: int.auto, value: uuid }),
  }).$snapshot();
  const list = schema({
    items: table({ id: int.auto, value: int.array }),
  }).$snapshot();
  const words = schema({
    items: table({ id: int.auto, value: text }),
  }).$snapshot();

  expect(() => diffSchemas(number, identifier)).toThrow(
    'PostgreSQL has no cast from integer to uuid for "items"."value"',
  );
  expect(() => diffSchemas(number, list)).toThrow(
    "PostgreSQL has no cast from integer to integer[]",
  );
  // Text reads as any type, and a supplied conversion is used as written.
  expect(diffSchemas(words, identifier).up).toEqual([
    'ALTER TABLE "items" ALTER COLUMN "value" TYPE uuid USING "value"::uuid',
  ]);
  expect(
    diffSchemas(number, identifier, {
      using: {
        items: { value: { up: "gen_random_uuid()", down: "0" } },
      },
    }).up,
  ).toEqual([
    'ALTER TABLE "items" ALTER COLUMN "value" TYPE uuid USING gen_random_uuid()',
  ]);
});

test("an SQL default longer than one value is written in parentheses", () => {
  const model = schema({
    items: table({
      id: int.auto,
      code: text.default(sql`'a' COLLATE "C"`),
      ok: bool.default(sql`NOT false`),
      at: timestamp.default(sql`now() AT TIME ZONE 'UTC'`),
      created: timestamptz.default(sql`now()`),
      label: text.default(sql`'x'::text`),
    }),
  });
  const [create] = createSchemaSQL(model.$snapshot()).map(
    (statement) => statement.sql,
  );

  // Unparenthesized, COLLATE would collate the column itself and the
  // others would not parse.
  expect(create).toContain(`"code" text DEFAULT ('a' COLLATE "C") NOT NULL`);
  expect(create).toContain('"ok" boolean DEFAULT (NOT false) NOT NULL');
  expect(create).toContain(
    `"at" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL`,
  );
  expect(create).toContain('"created" timestamptz DEFAULT now() NOT NULL');
  expect(create).toContain(`"label" text DEFAULT 'x'::text NOT NULL`);
});

test("vector to halfvec is a caution that says what half precision does", () => {
  const embeddings = (column: ReturnType<typeof vector>) =>
    schema(
      { documents: table({ id: int.auto, embedding: column }) },
      { extensions: ["vector"] },
    ).$snapshot();
  const findings = lintMigration(
    diffSchemas(embeddings(vector(3)), embeddings(halfvec(3) as never)),
  );

  expect(findings.map((finding) => [finding.level, finding.message])).toEqual([
    [
      "caution",
      'Column "embedding" changes from vector(3) to halfvec(3): every stored number is rounded to half precision, about 3 significant digits, and a number beyond ±65504 makes the migration fail.',
    ],
  ]);
});

test("spellings PostgreSQL treats as one value are no migration", () => {
  const none = (
    before: { $snapshot(): Parameters<typeof diffSchemas>[0] },
    after: typeof before,
  ) =>
    expect(diffSchemas(before.$snapshot(), after.$snapshot()).up).toEqual([]);

  // numeric(6) is numeric(6,0).
  none(
    schema({ items: { id: int.auto, n: numeric(6) } }),
    schema({ items: { id: int.auto, n: numeric(6, 0) } }),
  );

  // An index's default ordering, and storage values as PostgreSQL keeps them.
  const names = table({ id: int.auto, name: text });

  none(
    schema({ items: names.indexes((t) => ({ byName: index(t.name) })) }),
    schema({
      items: names.indexes((t) => ({ byName: index(t.name.ascending) })),
    }),
  );
  none(
    schema({
      items: names.indexes((t) => ({ byName: index(t.name.descending) })),
    }),
    schema({
      items: names.indexes((t) => ({
        byName: index(t.name.descending.nullsFirst),
      })),
    }),
  );
  none(
    schema({
      items: names.indexes((t) => ({
        byName: index(t.name).with({ fillfactor: "50" }),
      })),
    }),
    schema({
      items: names.indexes((t) => ({
        byName: index(t.name).with({ fillfactor: 50 }),
      })),
    }),
  );

  // A quoted literal compared with a column has the column's type.
  const measured = table({ id: int.auto, n: numeric(10, 2), day: date });

  none(
    schema({ items: measured.checks((t) => ({ k: t.n.above("0") })) }),
    schema({
      items: measured.checks((t) => ({
        k: sql<boolean>`${t.n} > '0'::numeric`,
      })),
    }),
  );
  none(
    schema({
      items: measured.checks((t) => ({ k: t.day.above("1999-01-01") })),
    }),
    schema({
      items: measured.checks((t) => ({
        k: sql<boolean>`${t.day} > '1999-01-01'::date`,
      })),
    }),
  );

  // Value defaults in PostgreSQL's printed form, as pull writes them.
  none(
    schema({
      items: {
        id: int.auto,
        tags: text.array.default(["a b", "c"]),
        meta: jsonb<{ a: number }>().default({ a: 1 }),
        exact: jsonb().default(
          sql`'{"n":[9007199254740993],"s":"9007199254740993"}'::jsonb`,
        ),
        precise: timestamptz.default(
          sql`'2026-01-01 12:00:00.000001+02'::timestamptz`,
        ),
        at: timestamptz.default(new Date("2026-01-01T00:00:00Z")),
        wait: interval.default("90 minutes"),
      },
    }),
    schema({
      items: {
        id: int.auto,
        tags: text.array.default(sql`'{"a b",c}'::text[]`),
        meta: jsonb<{ a: number }>().default(sql`'{"a": 1}'::jsonb`),
        exact: jsonb().default(
          sql`'{"s":"9007199254740993","n":[9.007199254740993e15]}'::jsonb`,
        ),
        precise: timestamptz.default(
          sql`'2026-01-01 10:00:00.000001Z'::timestamptz`,
        ),
        at: timestamptz.default(
          sql`'2026-01-01 00:00:00+00'::timestamp with time zone`,
        ),
        wait: interval.default("01:30:00"),
      },
    }),
  );
  // A different value is still a change.
  expect(
    diffSchemas(
      schema({
        items: { id: int.auto, wait: interval.default("90 minutes") },
      }).$snapshot(),
      schema({
        items: { id: int.auto, wait: interval.default("2 hours") },
      }).$snapshot(),
    ).up,
  ).toEqual([`ALTER TABLE "items" ALTER COLUMN "wait" SET DEFAULT E'2 hours'`]);
});

test("the spellings earlier releases wrote for a declaration are no migration", () => {
  const orders = table({
    id: int.auto,
    price: numeric(10, 2),
    discount: numeric,
    quantity: int,
    weight: real,
    flags: bool.array.default([true, false]),
  });
  const checked = (
    check: (
      order: Parameters<Parameters<typeof orders.checks>[0]>[0],
    ) => ReturnType<typeof sql<boolean>> | ReturnType<typeof order.price.above>,
  ) =>
    migrationSnapshot(
      schema({
        orders: orders.checks((order) => ({ k: check(order) })),
      }).$snapshot(),
    );
  /** The same snapshot with the text of its check or of a default replaced. */
  const respelled = (
    snapshot: ReturnType<typeof migrationSnapshot>,
    from: string,
    to: string,
  ) => {
    const text = JSON.stringify(snapshot);

    expect(text).toContain(JSON.stringify(from).slice(1, -1));

    return JSON.parse(
      text.replace(JSON.stringify(from).slice(1, -1), () =>
        JSON.stringify(to).slice(1, -1),
      ),
    ) as typeof snapshot;
  };

  // Arithmetic over numeric values compared with a number: written bare
  // until 2.3.0, in quotes since.
  for (const [check, quoted, bare] of [
    [
      (order) => order.price.multiply(order.quantity).above("0"),
      `> E'0'`,
      "> 0",
    ],
    [(order) => order.price.plus(1).atMost("100"), `<= E'100'`, "<= 100"],
    [
      (order) => order.price.minus(order.discount).below("10.5"),
      `< E'10.5'`,
      "< 10.5",
    ],
    [(order) => order.price.divide(2).atLeast("-5"), `>= E'-5'`, ">= -5"],
    [(order) => order.price.multiply(2).is("1e+21"), `= E'1e+21'`, "= 1e+21"],
    // The same through isDistinctFrom(), of a numeric column too, and
    // negated (IS NOT DISTINCT FROM).
    [
      (order) => order.price.multiply(order.quantity).isDistinctFrom("0"),
      `IS DISTINCT FROM E'0'`,
      "IS DISTINCT FROM 0",
    ],
    [
      (order) => order.price.isDistinctFrom("1.5"),
      `IS DISTINCT FROM E'1.5'`,
      "IS DISTINCT FROM 1.5",
    ],
    [
      (order) => not(order.price.minus(order.discount).isDistinctFrom("0")),
      `IS DISTINCT FROM E'0'`,
      "IS DISTINCT FROM 0",
    ],
    [
      (order) => sql<boolean>`${order.price} IS NOT DISTINCT FROM '10'`,
      "IS NOT DISTINCT FROM '10'",
      "IS NOT DISTINCT FROM 10",
    ],
  ] as [Parameters<typeof checked>[0], string, string][]) {
    const now = checked(check);
    const then = respelled(now, quoted, bare);

    expect([bare, diffSchemas(then, now).up]).toEqual([bare, []]);
    expect([bare, diffSchemas(now, then).up]).toEqual([bare, []]);
  }

  // Another number is another check, as is the same text where the quoted
  // number is not the bare one: arithmetic of a float compares a quoted
  // number as a float and a bare one as a double.
  const total = checked((order) =>
    order.price.multiply(order.quantity).above("0"),
  );

  expect(diffSchemas(respelled(total, `> E'0'`, "> 1"), total).up).toHaveLength(
    2,
  );

  const heavy = checked(
    (order) => sql<boolean>`(${order.weight} * 2::real) > '0.1'`,
  );

  expect(
    diffSchemas(respelled(heavy, "> '0.1'", "> 0.1"), heavy).up,
  ).toHaveLength(2);

  const light = checked(
    (order) => sql<boolean>`${order.weight} IS DISTINCT FROM '0.1'`,
  );

  expect(
    diffSchemas(respelled(light, "FROM '0.1'", "FROM 0.1"), light).up,
  ).toHaveLength(2);

  // A boolean array default: `t` and `f` until 2.3.0, as PostgreSQL prints
  // them, `true` and `false` since.
  const flagged = migrationSnapshot(schema({ orders }).$snapshot());
  const letters = respelled(flagged, `E'{"true","false"}'`, `E'{"t","f"}'`);

  expect(diffSchemas(letters, flagged).up).toEqual([]);
  expect(diffSchemas(flagged, letters).up).toEqual([]);
  expect(
    diffSchemas(respelled(flagged, `E'{"true","false"}'`, `'{t,f}'`), flagged)
      .up,
  ).toEqual([]);
  // Other values, and the letters in an array of text, are a change.
  expect(
    diffSchemas(
      respelled(flagged, `E'{"true","false"}'`, `E'{"t","t"}'`),
      flagged,
    ).up,
  ).toEqual([
    `ALTER TABLE "orders" ALTER COLUMN "flags" SET DEFAULT E'{"true","false"}'::boolean[]`,
  ]);

  const words = migrationSnapshot(
    schema({
      items: { id: int.auto, tags: text.array.default(["true", "false"]) },
    }).$snapshot(),
  );

  expect(
    diffSchemas(respelled(words, `E'{"true","false"}'`, `E'{"t","f"}'`), words)
      .up,
  ).toHaveLength(1);
});

test("an array default is compared as PostgreSQL's array input reads it", () => {
  const tags = (value: string) => {
    const snapshot = migrationSnapshot(
      schema({ items: { id: int.auto, tags: text.array } }).$snapshot(),
    );

    snapshot.tables[0]!.columns[1]!.default = value;

    return snapshot;
  };
  const changes = (from: string, to: string) =>
    diffSchemas(tags(from), tags(to)).up.length;

  // White space after a quoted element is no element, and `{ }` is empty.
  expect(changes(`'{"a" ,"b"}'::text[]`, `E'{"a","","b"}'::text[]`)).toBe(1);
  expect(changes(`'{ }'::text[]`, `E'{""}'::text[]`)).toBe(1);
  expect(changes(`'{ "a" }'::text[]`, String.raw`E'{"\\"a\\""}'::text[]`)).toBe(
    1,
  );
  expect(changes(`'{NULL}'::text[]`, `'{"NULL"}'::text[]`)).toBe(1);
  // The same arrays, as written and as PostgreSQL prints them.
  expect(changes(`'{"a" ,"b"}'::text[]`, `'{a,b}'::text[]`)).toBe(0);
  expect(changes(`'{ "a" , b }'::text[]`, `E'{"a","b"}'::text[]`)).toBe(0);
  expect(changes(`'{ }'::text[]`, `E'{}'::text[]`)).toBe(0);
  expect(
    changes(` '{"a b" , null ,"NULL"} '`, `'{"a b",NULL,"NULL"}'::text[]`),
  ).toBe(0);
  expect(
    changes(
      String.raw`'{"a\"b","c\d"}'::text[]`,
      String.raw`E'{"a\\"b","cd"}'::text[]`,
    ),
  ).toBe(0);
  // What PostgreSQL refuses, other bounds and nested arrays compare as written.
  expect(changes(`'{a,b}'::text[]`, `'[0:1]={a,b}'::text[]`)).toBe(1);
  expect(changes(`'{"a"b}'::text[]`, `'{ab}'::text[]`)).toBe(1);
  expect(changes(`'{a,}'::text[]`, `'{a}'::text[]`)).toBe(1);
  expect(changes(`'{a,,b}'::text[]`, `'{a,"",b}'::text[]`)).toBe(1);
  expect(changes(`'{{a}}'::text[]`, `'{a}'::text[]`)).toBe(1);
});

test("an extension name may have a hyphen, as uuid-ossp does", () => {
  const model = schema(
    { items: { id: int.auto } },
    { extensions: ["uuid-ossp", "pg_trgm"] },
  );

  expect(model.$snapshot().extensions).toEqual(["pg_trgm", "uuid-ossp"]);
  expect(
    createSchemaSQL(model.$snapshot()).map((entry) => entry.sql),
  ).toContain('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" CASCADE');
  expect(() =>
    schema({ items: { id: int.auto } }, { extensions: ["Bad Name"] }),
  ).toThrow('extension names are lowercase identifiers such as "pg_trgm"');
});

test("tables and columns named like Object.prototype members are no change and follow rename hints", () => {
  const names = [
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
    "__proto__",
    "isPrototypeOf",
  ];
  const version = (extra: boolean) =>
    schema({
      a: table(
        Object.fromEntries([
          ["id", int.auto],
          ...names.map((name, position) => [
            `c${position}`,
            text.nullable.named(name),
          ]),
          ...(extra ? [["extra", text.nullable]] : []),
        ]),
      ).named("constructor"),
      b: table({ id: int.auto, n: int.nullable.named("valueOf") }).named(
        "__proto__",
      ),
    }).$snapshot();

  // Before: `{}["constructor"]` was a function, so every such table and
  // column looked renamed to nothing and was dropped and added again.
  expect(diffSchemas(version(false), version(false))).toMatchObject({
    up: [],
    down: [],
  });
  expect(diffSchemas(version(false), version(true)).up).toEqual([
    'ALTER TABLE "constructor" ADD COLUMN "extra" text',
  ]);
  expect(
    lintMigration(diffSchemas(version(false), version(true))).filter(
      (finding) => finding.level === "destructive",
    ),
  ).toEqual([]);

  // Hints keyed by such names, as a --diff file gives them (JSON keeps
  // `__proto__` as an own key).
  const renamed = schema({
    a: table({ id: int.auto, toString: text.nullable }).named("constructor"),
    b: table({ id: int.auto, n: bigint.nullable.named("toString") }).named(
      "valueOf",
    ),
  }).$snapshot();
  const original = schema({
    a: table({ id: int.auto, toString: text.nullable }).named("constructor"),
    b: table({ id: int.auto, n: int.nullable.named("__proto__") }).named(
      "__proto__",
    ),
  }).$snapshot();
  const options = JSON.parse(`{
    "renames": { "tables": { "__proto__": "valueOf" }, "columns": { "valueOf": { "__proto__": "toString" } } },
    "using": { "valueOf": { "toString": { "up": "\\"toString\\"::bigint", "down": "\\"toString\\"::integer" } } }
  }`);
  const plan = diffSchemas(original, renamed, options);

  expect(plan.up).toEqual([
    'ALTER TABLE "__proto__" RENAME TO "valueOf"',
    'ALTER TABLE "valueOf" RENAME COLUMN "__proto__" TO "toString"',
    'ALTER TABLE "valueOf" RENAME CONSTRAINT "__proto___pkey" TO "valueOf_pkey"',
    'ALTER TABLE "valueOf" ALTER COLUMN "toString" TYPE bigint USING "toString"::bigint',
  ]);
  expect(plan.down).toContain('ALTER TABLE "valueOf" RENAME TO "__proto__"');
  expect(
    plan.down.some((sql) =>
      sql.endsWith(
        'ALTER TABLE "__proto__" ALTER COLUMN "toString" TYPE integer USING "toString"::integer',
      ),
    ),
  ).toBe(true);
  expect(plan.down.at(-1)).toBe(
    'ALTER TABLE "__proto__" RENAME COLUMN "toString" TO "__proto__"',
  );
  expect(
    lintMigration(plan, options.renames).map((finding) => finding.level),
  ).toEqual(["caution"]);
});

test("date and time conversions where a time zone enters convert at UTC, up and down", () => {
  const timetz = customType<string>("timetz", {
    encode: (value) => value,
    decode: (value) => String(value),
  });
  const change = (from: Column, to: Column) =>
    diffSchemas(
      schema({ items: table({ id: int.auto, at: from }) }).$snapshot(),
      schema({ items: table({ id: int.auto, at: to }) }).$snapshot(),
    );
  const statement = (sql: readonly string[]) =>
    sql.map((entry) => entry.replace(/^-- symmetria: .*\n/, ""));

  // A plain cast reads the session's zone: the stored values would depend on
  // who runs the migration.
  const day = change(date, timestamptz);
  expect(statement(day.up)).toEqual([
    `ALTER TABLE "items" ALTER COLUMN "at" TYPE timestamptz USING "at"::timestamp AT TIME ZONE 'UTC'`,
  ]);
  expect(statement(day.down)).toEqual([
    `ALTER TABLE "items" ALTER COLUMN "at" TYPE date USING ("at" AT TIME ZONE 'UTC')::date`,
  ]);
  // A value to timetz takes the session's offset, and a string has no zone
  // of its own: the statement runs with the zone set to UTC.
  expect(change(time, timetz).up).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE timetz USING "at"::timetz',
    "RESET TIME ZONE",
  ]);
  const words = change(text, timestamptz);
  expect(words.up).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE timestamptz USING "at"::timestamptz',
    "RESET TIME ZONE",
  ]);
  expect(words.down).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE text USING "at"::text',
    "RESET TIME ZONE",
  ]);
  // Lint passes the zone statements.
  expect(
    lintMigrationSQL(words.up.map((sql) => `${sql};`).join("\n")).map(
      (finding) => finding.level,
    ),
  ).toEqual(["caution"]);
  // timestamp to date reads no zone.
  expect(statement(change(timestamp, date).up)).toEqual([
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE date USING "at"::date',
  ]);
});

test("a string that holds an array of timestamptz as text converts at UTC, up and down", () => {
  const change = (from: Column, to: Column) =>
    diffSchemas(
      schema({ items: table({ id: int.auto, at: from }) }).$snapshot(),
      schema({ items: table({ id: int.auto, at: to }) }).$snapshot(),
    );
  const read = change(text, timestamptz.array);

  // Each element is read and written as a single value is: in the session's
  // zone, unless it is set.
  expect(read.up).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE timestamptz[] USING "at"::timestamptz[]',
    "RESET TIME ZONE",
  ]);
  expect(read.down).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE text USING "at"::text',
    "RESET TIME ZONE",
  ]);
  expect(change(timestamptz.array, varchar).up).toEqual([
    "SET TIME ZONE 'UTC'",
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE varchar USING "at"::varchar',
    "RESET TIME ZONE",
  ]);
  // An array without a zone in it reads none: an offset written in the text
  // is dropped, which the note says.
  expect(change(text, timestamp.array).up).toEqual([
    '-- symmetria: destructive: Column "at" narrows from text to timestamp[]: a time zone offset written in the elements is dropped.\nALTER TABLE "items" ALTER COLUMN "at" TYPE timestamp[] USING "at"::timestamp[]',
  ]);
  expect(change(text, int.array).down).toEqual([
    'ALTER TABLE "items" ALTER COLUMN "at" TYPE text USING "at"::text',
  ]);
});

test("type changes between built-in types without a cast are refused, in either direction", () => {
  const change = (from: Column, to: Column) => () =>
    diffSchemas(
      schema({ items: table({ id: int.auto, value: from }) }).$snapshot(),
      schema({ items: table({ id: int.auto, value: to }) }).$snapshot(),
    );

  for (const [from, to, message] of [
    [int, date, "PostgreSQL has no cast from integer to date"],
    [bool, numeric(10, 2), "PostgreSQL has no cast from boolean to numeric"],
    [date, int, "PostgreSQL has no cast from date to integer"],
    [int, timestamptz, "PostgreSQL has no cast from integer to timestamptz"],
    [interval, int, "PostgreSQL has no cast from interval to integer"],
    // integer and bytea cast into each other from PostgreSQL 18 only.
    [int, bytea, "PostgreSQL has no cast from integer to bytea"],
  ] as const) {
    expect(change(from, to)).toThrow(message);
  }

  // up.sql runs, down.sql never could: the migration could not be rolled back.
  expect(change(jsonb(), int)).toThrow(
    'PostgreSQL has no cast from integer back to jsonb for "items"."value", so the migration could not be rolled back',
  );
  expect(change(timestamptz, time)).toThrow(
    "PostgreSQL has no cast from time back to timestamptz",
  );

  // Casts PostgreSQL has, element by element for arrays, and text both ways.
  for (const [from, to] of [
    [int, bool],
    [jsonb(), text],
    [text, date],
    [date, timestamp],
    [time, interval],
    [int.array, bigint.array],
    [text.array, uuid.array],
  ] as const) {
    expect(change(from, to)).not.toThrow();
  }

  // A conversion given for both directions is used.
  expect(
    diffSchemas(
      schema({ items: table({ id: int.auto, value: int }) }).$snapshot(),
      schema({ items: table({ id: int.auto, value: date }) }).$snapshot(),
      {
        using: {
          items: {
            value: {
              up: "date '2000-01-01' + \"value\"",
              down: "\"value\" - date '2000-01-01'",
            },
          },
        },
      },
    ).up,
  ).toEqual([
    `ALTER TABLE "items" ALTER COLUMN "value" TYPE date USING date '2000-01-01' + "value"`,
  ]);
});

test("numeric to an integer type narrows when its digits before the point can exceed the target", () => {
  const destructive = (from: Column, to: Column) =>
    lintMigration(
      diffSchemas(
        schema({ t: table({ id: int.auto, n: from }) }).$snapshot(),
        schema({ t: table({ id: int.auto, n: to }) }).$snapshot(),
      ),
    )
      .filter((finding) => finding.level === "destructive")
      .map((finding) => finding.message);

  expect(destructive(numeric(20, 0), int)).toEqual([
    'Column "n" narrows from numeric(20,0) to integer: values outside the integer range make the migration fail.',
  ]);
  expect(destructive(numeric(12, 2), int)).toEqual([
    'Column "n" narrows from numeric(12,2) to integer: values are rounded to whole numbers, and values outside the integer range make the migration fail.',
  ]);
  expect(destructive(numeric(10, 2), numeric(8, 2))).toEqual([
    'Column "n" narrows from numeric(10,2) to numeric(8,2): values with more than 6 digits before the decimal point make the migration fail.',
  ]);
  expect(destructive(int, numeric(9, 0))).toHaveLength(1);
  // Every value fits.
  expect(destructive(numeric(9, 0), int)).toEqual([]);
  expect(destructive(numeric(4, 0), smallint)).toEqual([]);
  expect(destructive(int, numeric(10, 0))).toEqual([]);
  expect(destructive(numeric(18, 0), bigint)).toEqual([]);
});

test("interval to time narrows: PostgreSQL keeps the time of day only", () => {
  const change = (from: Column, to: Column) =>
    diffSchemas(
      schema({ t: table({ id: int.auto, wait: from }) }).$snapshot(),
      schema({ t: table({ id: int.auto, wait: to }) }).$snapshot(),
    );
  const message =
    'Column "wait" narrows from interval to time: months and days are dropped, and so are whole days of hours (26:00:00 becomes 02:00:00).';
  const plan = change(interval, time);

  // `1 day 02:00:00` and `26:00:00` become `02:00:00`, and a rollback cannot
  // bring them back.
  expect(plan.up).toEqual([
    `-- symmetria: destructive: ${message}\nALTER TABLE "t" ALTER COLUMN "wait" TYPE time USING "wait"::time`,
  ]);
  expect(
    lintMigration(plan).map((finding) => [finding.level, finding.message]),
  ).toEqual([["destructive", message]]);
  // The saved file is rated as the plan is.
  expect(
    lintMigrationSQL(`${plan.up[0]};`).map((finding) => finding.level),
  ).toContain("destructive");
  expect(
    lintMigrationSQL(`${plan.down[0]};`).map((finding) => finding.level),
  ).toEqual(["caution"]);
  expect(
    lintMigration(change(interval.array, time.array)).map(
      (finding) => finding.level,
    ),
  ).toEqual(["destructive"]);
  // An interval declared with fields loses the same days.
  expect(
    lintMigration(
      change(
        customType<string>("interval hour to minute", {
          encode: (value) => value,
          decode: String,
        }),
        time,
      ),
    ).map((finding) => finding.level),
  ).toEqual(["destructive"]);
  // A time is an interval as it is.
  expect(plan.down).toEqual([
    'ALTER TABLE "t" ALTER COLUMN "wait" TYPE interval USING "wait"::interval',
  ]);
  expect(
    lintMigration(change(time, interval)).map((finding) => finding.level),
  ).toEqual(["caution"]);
});

test("an interval given fields narrows: PostgreSQL drops what is below the last one", () => {
  const fields = (sqlType: string) =>
    sqlType === "interval"
      ? interval
      : customType<string>(sqlType, {
          encode: (value) => value,
          decode: String,
        });
  const findings = (from: string, to: string) =>
    lintMigration(
      diffSchemas(
        schema({ t: table({ id: int.auto, wait: fields(from) }) }).$snapshot(),
        schema({ t: table({ id: int.auto, wait: fields(to) }) }).$snapshot(),
      ),
    ).map((finding) => [finding.level, finding.message]);
  const narrows = (from: string, to: string, effect: string) =>
    expect(findings(from, to)).toEqual([
      [
        "destructive",
        `Column "wait" narrows from ${from} to ${to}: ${effect}.`,
      ],
    ]);

  // `1 day 04:05:36` becomes `1 day 04:05:00`: the fields above stay.
  narrows(
    "interval",
    "interval hour to minute",
    "what is smaller than a minute is dropped (04:05:36 becomes 04:05:00)",
  );
  narrows(
    "interval day to second",
    "interval day to hour",
    "what is smaller than a hour is dropped (04:05:36 becomes 04:00:00)",
  );
  narrows(
    "interval(3)",
    "interval year to month",
    "what is smaller than a month is dropped (04:05:36 becomes 00:00:00)",
  );
  narrows(
    "interval[]",
    "interval day[]",
    "what is smaller than a day is dropped (04:05:36 becomes 00:00:00)",
  );
  // Seconds kept, their fraction cut.
  narrows(
    "interval",
    "interval second(2)",
    "fractional seconds are rounded to 2 digits",
  );
  narrows(
    "interval day to second",
    "interval minute to second(0)",
    "fractional seconds are rounded to 0 digits",
  );

  // Nothing is lost on the way to a type that keeps as much or more.
  for (const [from, to] of [
    ["interval hour to minute", "interval"],
    ["interval year", "interval year to month"],
    ["interval hour to minute", "interval day to minute"],
    ["interval day to second(3)", "interval second(3)"],
    // No seconds, so no fraction to round.
    ["interval hour to minute", "interval(0)"],
  ] as const) {
    expect(findings(from, to).map(([level]) => level)).toEqual(["caution"]);
  }

  // PostgreSQL has no cast from an interval into timetz, with fields or not.
  for (const from of ["interval", "interval hour to minute"]) {
    expect(() => findings(from, "timetz")).toThrow(
      `symmetria: PostgreSQL has no cast from ${from} to timetz for "t"."wait"`,
    );
  }
});

test("CHECK literals PostgreSQL stores in another spelling compare as the same", () => {
  const timetz = customType<string>("timetz", {
    encode: (value) => value,
    decode: (value) => String(value),
  });
  const version = (spelling: "dsl" | "stored") =>
    schema({
      t: table({
        id: int.auto,
        tm: time,
        tz: timetz,
        iv: interval,
        key: uuid,
        ip: inet,
      }).checks((t) =>
        spelling === "dsl"
          ? {
              late: t.tm.below("23:00"),
              zoned: t.tz.isNot("7:00+02"),
              long: t.iv.below("24 hours"),
              key: t.key.isNot("{A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11}"),
              host: t.ip.isNot("10.0.0.1/32"),
            }
          : {
              late: sql<boolean>`${t.tm} < '23:00:00'::time without time zone`,
              zoned: sql<boolean>`${t.tz} <> '07:00:00+02'::time with time zone`,
              long: sql<boolean>`${t.iv} < '24:00:00'::interval`,
              key: sql<boolean>`${t.key} <> 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid`,
              host: sql<boolean>`${t.ip} <> '10.0.0.1'::inet`,
            },
      ),
    }).$snapshot();

  expect(diffSchemas(version("dsl"), version("stored")).up).toEqual([]);
  // Another value is still a change.
  expect(
    diffSchemas(
      version("dsl"),
      schema({
        t: table({
          id: int.auto,
          tm: time,
          tz: timetz,
          iv: interval,
          key: uuid,
          ip: inet,
        }).checks((t) => ({
          late: t.tm.below("22:00"),
          zoned: t.tz.isNot("7:00+02"),
          long: t.iv.below("24 hours"),
          key: t.key.isNot("{A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11}"),
          host: t.ip.isNot("10.0.0.0/32"),
        })),
      }).$snapshot(),
    ).up,
  ).toHaveLength(4);
});

test("interval literals compare as PostgreSQL keeps them: months, days and time apart", () => {
  const check = (bound: string) =>
    schema({
      t: table({ id: int.auto, iv: interval }).checks((t) => ({
        short: t.iv.below(bound),
      })),
    }).$snapshot();
  const changes = (from: string, to: string) =>
    diffSchemas(check(from), check(to)).up.length;

  // One value, other spellings.
  expect(changes("24 hours", "24:00:00")).toBe(0);
  expect(changes("1440 minutes", "24:00:00")).toBe(0);
  expect(changes("1.5 days", "1 day 12:00:00")).toBe(0);
  expect(changes("1 year 2 mons", "14 mons")).toBe(0);
  // Another value: a day is not always 24 hours, a month not always 30 days.
  expect(changes("1 day", "24 hours")).toBe(2);
  expect(changes("1.5 days", "36 hours")).toBe(2);
  expect(changes("1 mon", "30 days")).toBe(2);
});

test("an interval is compared as PostgreSQL reads it, and a spelling it reads another way as written", () => {
  const wait = (value: string) => {
    const snapshot = migrationSnapshot(
      schema({ items: { id: int.auto, wait: interval } }).$snapshot(),
    );

    snapshot.tables[0]!.columns[1]!.default = value;

    return snapshot;
  };
  const changes = (from: string, to: string) =>
    diffSchemas(wait(from), wait(to)).up.length;
  const check = (bound: string) =>
    schema({
      t: table({ id: int.auto, iv: interval }).checks((t) => ({
        short: t.iv.below(bound),
      })),
    }).$snapshot();

  // A number before a clock time is days: one day against one second.
  expect(diffSchemas(wait("E'1 0:00:00'"), wait("E'0:00:01'")).up).toEqual([
    `ALTER TABLE "items" ALTER COLUMN "wait" SET DEFAULT E'0:00:01'`,
  ]);
  expect(changes("E'3 4:05:06'", "E'04:05:09'")).toBe(1);
  expect(diffSchemas(check("1 0:00:00"), check("0:00:01")).up).toHaveLength(2);
  // Two numbers and a fraction are minutes and seconds, without it hours
  // and minutes; a number before hours is days.
  expect(changes("E'1:30'", "E'1:30.0'")).toBe(1);
  expect(changes("E'1:30.0'", "'00:01:30'::interval")).toBe(0);
  expect(changes("E'2 hours 1'", "E'1 2 hours'")).toBe(1);
  // The spellings PostgreSQL prints for a value are that value.
  for (const [written, printed] of [
    ["1 0:00:00", "1 day"],
    ["1 2:03:04", "1 day 02:03:04"],
    ["1 2 hours", "1 day 02:00:00"],
    ["90", "00:01:30"],
    ["1.5 days", "1 day 12:00:00"],
    ["1.5 years", "1 year 6 mons"],
    ["0.5 weeks 1 ms", "3 days 12:00:00.001"],
    ["-1 day +2:00", "-1 days +02:00:00"],
    ["@ 1 hour 30 mins ago", "-01:30:00"],
    ["1 Decade\t2 D", "10 years 2 days"],
  ]) {
    expect([
      written,
      changes(`E'${written}'`, `'${printed}'::interval`),
    ]).toEqual([written, 0]);
  }

  expect(changes("INTERVAL '1 d'", "'1 day'::interval")).toBe(0);
  expect(changes("('1 day')::interval", "E'24 hours'")).toBe(1);
  // What PostgreSQL refuses is no value, so it is never equal to one.
  for (const [refused, valid] of [
    ["1 day 1 day", "2 days"],
    ["1 12", "00:00:13"],
    ["-.5 days", "-12:00:00"],
    ["1:60", "02:00:00"],
    ["1 ago", "-00:00:01"],
    ["", "00:00:00"],
    ["1\u00a0day", "1 day"],
    // Longer than the 256 bytes PostgreSQL reads an interval into.
    [`1.5${"0".repeat(260)} hours`, "01:30:00"],
  ]) {
    expect([refused, changes(`E'${refused}'`, `'${valid}'::interval`)]).toEqual(
      [refused, 1],
    );
  }

  // Left to the text: read differently under IntervalStyle sql_standard, by
  // PostgreSQL versions (half a microsecond), or not read here (ISO 8601).
  expect(changes("E'-1 day 2:00'", "'-1 days +02:00:00'::interval")).toBe(1);
  expect(changes("E'1.0000005 seconds'", "'00:00:01'::interval")).toBe(1);
  expect(changes("E'P1D'", "'1 day'::interval")).toBe(1);
  // A number that ends in its point is read from PostgreSQL 16, refused before.
  expect(changes("E'24. seconds'", "'00:00:24'::interval")).toBe(1);
  expect(changes("E'1. day'", "'1 day'::interval")).toBe(1);
  // A type restricted to some fields reads a bare number in its own unit.
  const minutes = (value: string) => {
    const snapshot = wait(value);

    snapshot.tables[0]!.columns[1]!.sqlType = "interval minute";

    return snapshot;
  };

  expect(diffSchemas(minutes("E'90'"), minutes("E'00:01:30'")).up).toHaveLength(
    1,
  );
});

test("typed literals and IN lists compare the way PostgreSQL stores them", () => {
  const version = (spelling: "dsl" | "stored") =>
    schema({
      t: table({ id: int.auto, iv: interval, tm: time, ip: inet }).checks(
        (t) =>
          spelling === "dsl"
            ? {
                list: t.iv.in(["1440 minutes", "1 day"]),
                times: t.tm.in(["7:05"]),
                host: sql<boolean>`${t.ip} <> inet '10.0.0.01/32'`,
              }
            : {
                list: sql<boolean>`${t.iv} = ANY (ARRAY['24:00:00'::interval, '1 day'::interval])`,
                times: sql<boolean>`${t.tm} = '07:05:00'::time without time zone`,
                host: sql<boolean>`${t.ip} <> '10.0.0.1'::inet`,
              },
      ),
    }).$snapshot();

  expect(diffSchemas(version("dsl"), version("stored")).up).toEqual([]);
  // A different value in a list is still a change.
  expect(
    diffSchemas(
      version("dsl"),
      schema({
        t: table({ id: int.auto, iv: interval, tm: time, ip: inet }).checks(
          (t) => ({
            list: t.iv.in(["1440 minutes", "24 hours"]),
            times: t.tm.in(["7:05"]),
            host: sql<boolean>`${t.ip} <> inet '10.0.0.01/32'`,
          }),
        ),
      }).$snapshot(),
    ).up,
  ).toHaveLength(2);
});

test("pull renders a condition's literals as PostgreSQL stored them, not as their comparison key", () => {
  const node = readExpression(
    `(iv > '-1000 years'::interval) AND (at < '23:00:00'::time without time zone)`,
    new Map([
      ["iv", "interval"],
      ["at", "time"],
    ]),
  );

  expect(JSON.stringify(node)).toContain('"value":"-1000 years"');
  expect(JSON.stringify(node)).toContain('"value":"23:00:00"');
});

test("a USING conversion without one of its directions is refused with its name", () => {
  const before = schema({ items: table({ id: int.auto, v: int }) }).$snapshot();
  const after = schema({ items: table({ id: int.auto, v: date }) }).$snapshot();

  expect(() =>
    diffSchemas(before, after, {
      using: { items: { v: { up: "date '2000-01-01' + v" } as never } },
    }),
  ).toThrow(
    'symmetria: the USING conversion for "items.v" needs both directions, and "down" is missing',
  );
});

test("an index another index serves is dropped after that index is built, and the saved SQL says it is not missed", () => {
  // `earlier` declares what releases before the index rules created by
  // themselves; declaring them is also how a project keeps them.
  const declare = (earlier: boolean) =>
    schema({
      users: { id: int.auto },
      tags: { id: int.auto },
      posts: ({ users }) =>
        table({
          id: int.auto,
          author: one(users),
          title: text,
          published: bool.default(false),
        }).indexes((posts) => ({
          ...(earlier ? { authorId: index(posts.authorId) } : {}),
          latest: index(posts.authorId, posts.published, posts.id.descending),
        })),
      postTags: ({ posts, tags }) =>
        junction({ post: posts, tag: tags }).indexes((link) => ({
          ...(earlier ? { tagId: index(link.tagId) } : {}),
        })),
    }).$snapshot();
  const reference =
    '-- symmetria: caution: index "posts_author_id_idx" is no longer declared; dropping it loses no data, and lookups that used it use index "posts_latest_idx", which starts with the same column.\n';
  const junctionNote =
    '-- symmetria: caution: index "post_tags_tag_id_idx" is no longer declared; dropping it loses no data, and lookups that used it use index "post_tags_tag_id_post_id_idx", which starts with the same column.\n';
  const plan = diffSchemas(declare(true), declare(false));

  // The index that is already there needs no order; the junction's new index
  // is built before the one it replaces goes.
  expect(plan.up).toEqual([
    `${reference}DROP INDEX "posts_author_id_idx"`,
    'CREATE INDEX "post_tags_tag_id_post_id_idx" ON "post_tags" USING btree ("tag_id", "post_id")',
    `${junctionNote}DROP INDEX "post_tags_tag_id_idx"`,
  ]);
  // Back: the index on one key first, then the wider one goes.
  expect(plan.down).toEqual([
    'CREATE INDEX "post_tags_tag_id_idx" ON "post_tags" USING btree ("tag_id")',
    'CREATE INDEX "posts_author_id_idx" ON "posts" USING btree ("author_id")',
    '-- symmetria: caution: index "post_tags_tag_id_post_id_idx" is no longer declared; dropping it loses no data, but queries that used it can get slower.\nDROP INDEX "post_tags_tag_id_post_id_idx"',
  ]);
  expect(
    diffSchemas(declare(true), declare(false), { online: true }).up,
  ).toEqual([
    `${reference}DROP INDEX CONCURRENTLY "posts_author_id_idx"`,
    'CREATE INDEX CONCURRENTLY "post_tags_tag_id_post_id_idx" ON "post_tags" USING btree ("tag_id", "post_id")',
    `${junctionNote}DROP INDEX CONCURRENTLY "post_tags_tag_id_idx"`,
  ]);

  // Nothing is lost, so nothing asks for --allow-destructive: the review and
  // the lint of the saved file rate every statement a caution.
  expect(
    lintMigration(plan).map((finding) => [finding.level, finding.message]),
  ).toEqual([
    [
      "caution",
      'Index "post_tags_tag_id_idx" is dropped; lookups that used it use index "post_tags_tag_id_post_id_idx", which starts with the same column.',
    ],
    [
      "caution",
      'Index "post_tags_tag_id_post_id_idx" is created inside the migration transaction and blocks writes while it builds.',
    ],
    [
      "caution",
      'Index "posts_author_id_idx" is dropped; lookups that used it use index "posts_latest_idx", which starts with the same column.',
    ],
  ]);
  expect(
    lintMigrationSQL(`${plan.up.join(";\n")};`).map((finding) => finding.level),
  ).toEqual(["caution", "caution", "caution"]);

  // The same schema on both sides is no migration, with or without them.
  expect(diffSchemas(declare(true), declare(true)).up).toEqual([]);
  expect(diffSchemas(declare(false), declare(false)).up).toEqual([]);
});

test("an index is dropped first when something else in the migration needs it gone", () => {
  const before = schema({
    records: table({
      id: int.auto,
      owner: int,
      code: text,
      note: text,
      kind: text,
    }).indexes((records) => ({
      byOwner: index(records.owner),
      byCode: index(records.code).unique,
      byNote: index(records.note),
      byKind: index(records.kind),
    })),
    others: { id: int.auto, owner: int },
  }).$snapshot();
  const after = schema(
    {
      // Each index built here leads with the column of an index that goes.
      records: table({
        id: int.auto,
        owner: bigint,
        code: text,
        note: text,
        kind: text,
      }).indexes((records) => ({
        ownerCode: index(records.owner, records.code),
        codeOwner: index(records.code, records.owner),
        noteCode: index(records.note, records.code),
        kindCode: index(records.kind, records.code),
      })),
      others: { id: int.auto, owner: int },
    },
    // The name of an index that goes, given to an index of another table.
    { indexes: ({ others }) => ({ records_by_note_idx: index(others.owner) }) },
  ).$snapshot();
  const up = diffSchemas(before, after, {
    using: {
      records: { owner: { up: '"owner"::bigint', down: '"owner"::int' } },
    },
  }).up.map((statement) => statement.split("\n").at(-1)!);
  const position = (statement: string) => {
    expect(up).toContain(statement);

    return up.indexOf(statement);
  };
  const built = up.findIndex((statement) =>
    statement.startsWith("CREATE INDEX"),
  );

  expect(
    up.filter((statement) => /^(?:CREATE|DROP) INDEX/.test(statement)),
  ).toHaveLength(9);
  // Over a converted column, unique, and under a name that is given again.
  expect(position('DROP INDEX "records_by_owner_idx"')).toBeLessThan(built);
  expect(position('DROP INDEX "records_by_code_idx"')).toBeLessThan(built);
  expect(position('DROP INDEX "records_by_note_idx"')).toBeLessThan(built);
  // The one nothing else needs gone waits for the index that takes over.
  expect(position('DROP INDEX "records_by_kind_idx"')).toBeGreaterThan(
    position(
      'CREATE INDEX "records_kind_code_idx" ON "records" USING btree ("kind", "code")',
    ),
  );
});

test("what serves an index's lookups is read by the rule the schema leaves a reference's own index out by", () => {
  const users = table({ id: uuid.v7, posts: many });
  const columns = {
    id: int.auto,
    author: one(users.posts),
    title: text,
    deleted: bool.default(false),
  };
  const declarations: Record<string, (posts: any) => any> = {
    plain: (posts) => index(posts.authorId, posts.title),
    descending: (posts) => index(posts.authorId.descending.nullsLast),
    included: (posts) => index(posts.authorId).include(posts.title),
    unique: (posts) => index(posts.authorId, posts.id).unique,
    partial: (posts) => index(posts.authorId).where(posts.deleted.is(false)),
    expression: (posts) => index(sql<string>`(${posts.authorId}::text)`),
    collated: (posts) => index(sql<string>`${posts.title} COLLATE "C"`),
    operatorClass: (posts) => index(operatorClass(posts.authorId, "uuid_ops")),
    hash: (posts) => index(posts.authorId).using("hash"),
    later: (posts) => index(posts.title, posts.authorId),
  };

  for (const [name, declared] of Object.entries(declarations)) {
    const table_ = migrationSnapshot(
      schema({
        users,
        posts: table(columns).indexes((posts) => ({ own: declared(posts) })),
      }).$snapshot(),
    ).tables.find((entry) => entry.name === "posts")!;
    const own = table_.indexes.find(
      (entry) => entry.sqlName === "posts_own_idx",
    )!;
    // The schema left the reference's own index out: the declared one serves.
    const left = !table_.indexes.some(
      (entry) => entry.sqlName === "posts_author_id_idx",
    );

    expect([name, runtimeLeadingColumn(own)]).toEqual([
      name,
      leadingColumn(own),
    ]);
    expect([name, leadingColumn(own) === '"author_id"']).toEqual([name, left]);
    // And an index on the column alone is then served by it, or by nothing.
    expect([
      name,
      servedBy(
        {
          name: "x",
          sqlName: "x",
          unique: false,
          method: "btree",
          keys: ['"author_id"'],
          include: [],
        },
        { ...table_, indexes: [own] },
      ),
    ]).toEqual([
      name,
      left ? { by: "index", name: "posts_own_idx" } : undefined,
    ]);
  }

  const keyed = migrationSnapshot(
    schema({
      orgs: { id: int.auto },
      items: ({ orgs }) =>
        table({
          org: one(orgs),
          sku: text,
          owner: one(orgs.inverse("owned")).unique,
        })
          .primaryKey((items) => [items.orgId, items.sku])
          .indexes((items) => ({
            wide: index(items.sku, items.orgId.descending, items.ownerId),
          })),
    }).$snapshot(),
  ).tables.find((entry) => entry.name === "items")!;
  const lookup = (keys: string[], extra: object = {}) =>
    servedBy(
      {
        name: "x",
        sqlName: "x",
        unique: false,
        method: "btree",
        keys,
        include: [],
        ...extra,
      },
      keyed,
    );

  expect(lookup(['"org_id"'])).toEqual({
    by: "primary key",
    name: "items_pkey",
  });
  expect(lookup(['"owner_id"'])).toEqual({
    by: "unique constraint",
    name: "items_owner_id_key",
  });
  // Several keys are served by an index that starts with all of them, as written.
  expect(lookup(['"sku"', '"org_id" DESC'])).toEqual({
    by: "index",
    name: "items_wide_idx",
  });
  expect(lookup(['"sku"', '"org_id"'])).toBeUndefined();
  expect(lookup(['"org_id"', '"sku"'])).toBeUndefined();
  // Never a unique index, a partial one or one with INCLUDE columns.
  expect(lookup(['"org_id"'], { unique: true })).toBeUndefined();
  expect(lookup(['"org_id"'], { where: '"sku" IS NOT NULL' })).toBeUndefined();
  expect(lookup(['"org_id"'], { include: ['"sku"'] })).toBeUndefined();
});
