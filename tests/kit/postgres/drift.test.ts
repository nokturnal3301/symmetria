import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  schema,
  table,
  customType,
  bigint,
  int,
  text,
  bool,
  date,
  timestamp,
  timestamptz,
  varchar,
  numeric,
  oneOf,
  index,
  sql,
  not,
  or,
  now,
  today,
  operatorClass,
  CheckViolation,
  UniqueViolation,
} from "../../../packages/runtime/src";
import { normalizeResult } from "../../../packages/runtime/src/entries/internal";
import {
  detectDrift,
  diffSchemas,
  formatDriftFindings,
  formatUnmanaged,
  inspectDrift,
  migrationSnapshot,
  parseMigrationSnapshot,
  rowSecurityFindings,
  type UnmanagedObject,
} from "../../../packages/kit/src";
import { expressionKey } from "../../../packages/kit/src/migrations/expressions";
import { testDatabase } from "../../support/postgres";
import { migrationDirectory } from "../../support/directories";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("PostgreSQL drift definitions", () => {
  test("char(n) and decimal columns have no drift, and a same-named type from another schema does", async () => {
    const passthrough = {
      encode: (value: string) => value,
      decode: (value: unknown) => String(value),
    };
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const [allowed, loose] = [`drift_a_${suffix}`, `drift_b_${suffix}`];
    const admin = await testDatabase({
      url: databaseUrl!,
      schema: schema({ marker: { id: int } }),
    });
    const run = (statement: string) =>
      admin.driver.execute({ sql: statement, parameters: [] });

    await run(`CREATE SCHEMA "${allowed}"`);
    await run(`CREATE SCHEMA "${loose}"`);
    await run(
      `CREATE DOMAIN "${allowed}".code AS text CHECK (VALUE ~ '^[A-Z]+$')`,
    );
    await run(`CREATE DOMAIN "${loose}".code AS text`);

    const model = schema({
      records: {
        id: int,
        short: customType<string>("char(5)", passthrough),
        price: customType<string>("decimal(8,2)", passthrough),
        code: customType<string>(`${allowed}.code`, passthrough),
        codes: customType<string>(`${allowed}.code[]`, passthrough).nullable,
      },
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const drift = () =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      });

    try {
      // PostgreSQL prints character(5) and numeric(8,2) for these.
      expect(await drift()).toEqual([]);

      await fixture.driver.execute({
        sql: `ALTER TABLE records ALTER COLUMN code TYPE "${loose}".code`,
        parameters: [],
      });
      expect(await drift()).toEqual([
        {
          kind: "type-mismatch",
          table: "records",
          column: "code",
          expected: `${allowed}.code`,
          actual: `${loose}.code`,
        },
      ]);
    } finally {
      await fixture.close();
      await run(`DROP SCHEMA "${allowed}" CASCADE`);
      await run(`DROP SCHEMA "${loose}" CASCADE`);
      await admin.close();
    }
  });

  test("fresh array aliases and expression, partial and covering indexes have no drift", async () => {
    const model = schema({
      records: table({
        id: int,
        email: text,
        label: varchar(40),
        active: bool,
        seen: timestamptz.array,
        state: oneOf("draft", "published"),
      }).indexes((records) => ({
        email: index(sql<string>`lower(${records.email})`).unique.where(
          records.active.is(true),
        ),
        labels: index(
          records.label.ascending.nullsFirst,
          records.id.descending,
        ).include(records.email),
        filtered: index(records.id).where(records.email.is("A  B")),
        membership: index(sql<string>`lower(${records.label})`).where(
          records.email.in(["A", "B"]),
        ),
        state: index(records.id).where(records.state.is("draft")),
      })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("String methods, boolean columns, now() and today() in indexes and checks have no drift", async () => {
    const model = schema({
      records: table({
        id: int.auto,
        email: text,
        label: varchar(40).nullable,
        active: bool.default(true),
        dueOn: date.nullable,
        createdAt: timestamptz.now,
        seenAt: timestamp.nullable,
      })
        .indexes(({ id, email, label, active, dueOn, seenAt }) => ({
          // An interval in an index is a constant, which PostgreSQL prints
          // in its own spelling: '1 mon', '01:00:00', '7 days'.
          dayAfter: index(dueOn.plus("1 month")),
          hourBefore: index(seenAt.minus("1 hour")),
          settled: index(id).where(seenAt.plus("1 week").above(seenAt)),
          lowerEmail: index(email.toLowerCase()).unique,
          upper: index(email.toUpperCase()),
          trimmed: index(label.trim(), email.trimStart().trimEnd()),
          joined: index(email.concat(":", label)),
          replaced: index(email.replaceAll("@", " at ")),
          internal: index(id).where(email.endsWith("@example.com")),
          percent: index(email).where(email.includes("50%_\\")),
          named: index(label).where(
            label.startsWith("a", { ignoreCase: true }),
          ),
          own: index(id).where(email.startsWith(label)),
          live: index(email).where(active),
          dead: index(id).where(not(active)),
        }))
        .checks(({ email, label, active, dueOn, createdAt, seenAt }) => ({
          // Beside a timestamp without time zone, now() is the time in UTC.
          seen: seenAt.atMost(now().plus("1 day")),
          seenSince: now().minus("100 years").below(seenAt),
          lower: label.toLowerCase().is(label),
          at: email.includes("@"),
          trimmed: label.trim().is(label),
          live: or(active, not(email.includes("%"))),
          future: dueOn.atLeast(today()),
          soon: dueOn.below(today().plus("1 year")),
          past: createdAt.atMost(now().plus("1 day")),
        })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([]);

      // A second generate writes nothing: the snapshot a migration stores
      // reads back as the schema.
      expect(
        diffSchemas(
          parseMigrationSnapshot(
            JSON.parse(JSON.stringify(migrationSnapshot(model.$snapshot()))),
          ),
          model.$snapshot(),
        ).up,
      ).toEqual([]);

      // The unique index is on the lowered text, and the checks hold.
      await fixture.database.records.insert({ email: "ada@example.com" });
      await fixture.database.records.insert({
        email: "now@example.com",
        seenAt: now(),
      });
      await expect(
        fixture.database.records
          .insert({ email: "later@example.com", seenAt: now().plus("2 days") })
          .execute(),
      ).rejects.toBeInstanceOf(CheckViolation);
      await expect(
        fixture.database.records.insert({ email: "ADA@example.com" }).execute(),
      ).rejects.toBeInstanceOf(UniqueViolation);
      await expect(
        fixture.database.records.insert({ email: "no-at-sign" }).execute(),
      ).rejects.toBeInstanceOf(CheckViolation);
      await expect(
        fixture.database.records
          .insert({ email: "bob@example.com", dueOn: "2000-01-01" })
          .execute(),
      ).rejects.toBeInstanceOf(CheckViolation);
      expect(
        await fixture.database.records(({ email }) => ({ email }), {
          where: ({ email }) => email.toLowerCase().is("ada@example.com"),
        }),
      ).toEqual([{ email: "ada@example.com" }]);
    } finally {
      await fixture.close();
    }
  });

  test("same-name index changes report drift for uniqueness, keys, ordering, method, includes and predicates", async () => {
    const model = schema({
      records: table({
        id: int,
        email: text,
        label: text,
        active: bool,
      }).indexes((records) => ({ email: index(records.email).unique })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      const options = {
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      };
      expect(await detectDrift(options)).toEqual([]);

      for (const definition of [
        "CREATE INDEX records_email_idx ON records (email)",
        "CREATE UNIQUE INDEX records_email_idx ON records (label)",
        "CREATE UNIQUE INDEX records_email_idx ON records (email DESC)",
        "CREATE INDEX records_email_idx ON records USING hash (email)",
        "CREATE UNIQUE INDEX records_email_idx ON records (email) INCLUDE (label)",
        "CREATE UNIQUE INDEX records_email_idx ON records (email) WHERE active = true",
      ]) {
        await fixture.driver.execute({
          sql: "DROP INDEX records_email_idx",
          parameters: [],
        });
        await fixture.driver.execute({ sql: definition, parameters: [] });
        expect(await detectDrift(options)).toMatchObject([
          { kind: "index-mismatch", table: "records" },
        ]);
      }
    } finally {
      await fixture.close();
    }
  });

  test("a NOT VALID NOT NULL constraint (PostgreSQL 18+) counts as nullable", async () => {
    const model = schema({ records: table({ id: int, note: text }) });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const run = (sql: string) =>
      fixture.driver.execute({ sql, parameters: [] });

    try {
      const { rows } = normalizeResult(await run("SHOW server_version_num"));
      const drift = () =>
        detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        });
      expect(await drift()).toEqual([]);

      // Older servers have no NOT VALID form; their NOT NULL is always enforced.
      if (Number(rows[0]!.server_version_num) < 180000) {
        return;
      }

      // attnotnull stays true, yet rows written before the constraint may hold NULL.
      await run("ALTER TABLE records ALTER COLUMN note DROP NOT NULL");
      await run("INSERT INTO records (id, note) VALUES (1, NULL)");
      await run(
        "ALTER TABLE records ADD CONSTRAINT records_note_not_null NOT NULL note NOT VALID",
      );
      expect(await drift()).toEqual([
        {
          kind: "nullability-mismatch",
          table: "records",
          column: "note",
          expected: "NOT NULL",
          actual: "NULL",
        },
      ]);

      await run("UPDATE records SET note = '' WHERE note IS NULL");
      await run(
        "ALTER TABLE records VALIDATE CONSTRAINT records_note_not_null",
      );
      expect(await drift()).toEqual([]);

      // A generated column of 18 that is computed when read is named so,
      // not as a stored one.
      await run("ALTER TABLE records DROP COLUMN note");
      await run(
        "ALTER TABLE records ADD COLUMN note text GENERATED ALWAYS AS (id::text) VIRTUAL NOT NULL",
      );
      expect((await drift()).map((finding) => finding.actual)).toEqual([
        "GENERATED ALWAYS AS ((id)::text) VIRTUAL",
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("renaming an indexed column reports drift with Bun SQLSTATE errors", async () => {
    const model = schema({
      records: table({ id: int, name: text }).indexes((records) => ({
        name: index(records.name),
      })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      await fixture.driver.execute({
        sql: "ALTER TABLE records RENAME COLUMN name TO label",
        parameters: [],
      });
      const findings = await detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      });
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "missing-column",
            table: "records",
            column: "name",
          }),
          expect.objectContaining({
            kind: "extra-column",
            table: "records",
            column: "label",
          }),
          expect.objectContaining({ kind: "index-mismatch", table: "records" }),
        ]),
      );
    } finally {
      await fixture.close();
    }
  });
  test("value-changing casts keep their key through PostgreSQL's own rendering", async () => {
    const conditions = {
      truncated_literal: `"code" = 'abc'::varchar(2)`,
      padded_literal: `"code" = 'abc'::char(2)`,
      rounded_literal: `"score" > 1.9::integer`,
      scaled_literal: `"ratio" > 1.25::numeric(3,1)`,
      truncated_text: `"code"::varchar(3) = 'abc'`,
      truncated_varchar: `"label"::varchar(3) = 'abc'`,
    };
    const model = schema({
      records: table({
        id: int,
        code: text,
        label: varchar(10),
        score: int,
        ratio: numeric(6, 2),
      })
        .checks(() =>
          Object.fromEntries(
            Object.entries(conditions).map(([name, condition]) => [
              name,
              sql<boolean>(
                // The tag takes template literals only; text built at run
                // time has to be made into one on purpose.
                Object.assign([condition], { raw: [condition] }),
              ),
            ]),
          ),
        )
        .indexes((records) => ({
          short: index(records.id).where(
            sql<boolean>`${records.code}::varchar(3) = 'abc'`,
          ),
        })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      const types = new Map([
        ["code", "text"],
        ["label", "varchar(10)"],
        ["score", "integer"],
        ["ratio", "numeric(6,2)"],
      ]);
      const printed = normalizeResult(
        await fixture.driver.execute({
          sql: `SELECT conname AS name, pg_get_expr(conbin, conrelid) AS expression
                FROM pg_constraint
                WHERE conrelid = 'records'::regclass AND contype = 'c'
                UNION ALL
                SELECT 'short', pg_get_expr(indpred, indrelid)
                FROM pg_index
                WHERE indrelid = 'records'::regclass AND indpred IS NOT NULL`,
          parameters: [],
        }),
      ).rows as { name: string; expression: string }[];

      expect(printed).toHaveLength(Object.keys(conditions).length + 1);

      for (const { name, expression } of printed) {
        const written =
          name === "short"
            ? conditions.truncated_text
            : Object.entries(conditions).find(([key]) =>
                name.includes(key),
              )![1];

        expect([name, expressionKey(expression, types)]).toEqual([
          name,
          expressionKey(written, types),
        ]);
        // The cast is why these are not the plain comparison.
        expect(expressionKey(expression, types)).not.toBe(
          expressionKey(
            written.replace(/::[a-z]+\([\d,]+\)|::integer/, ""),
            types,
          ),
        );
      }

      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("a minus before a cast and the cast of the negated number compare the same exactly where PostgreSQL gives them one value", async () => {
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ marker: { id: int } }),
    });
    // What PostgreSQL makes of it, as text (a float's -0 shows), or that it refuses it.
    const value = async (expression: string) => {
      try {
        const [row] = normalizeResult(
          await fixture.driver.execute({
            sql: `SELECT (${expression})::text AS value`,
            parameters: [],
          }),
        ).rows as { value: string }[];

        return row!.value;
      } catch {
        return "refused";
      }
    };

    try {
      for (const [number, casts] of [
        ["0.5", "::integer"],
        ["0.25", "::real::float8"],
        ["5", "::real::float8"],
        ["1.5", "::smallint"],
        ["0.1", "::real::float8"],
        ["2.5", "::float8::integer"],
        ["2147483520", "::real::integer"],
        ["0.5", "::integer::float8"],
        ["0.81743454", "::text::numeric(5,2)"],
        ["32767.5", "::smallint"],
        ["2147483647", "::real::integer"],
        ["2147483647.5", "::float8::integer"],
        ["32768", "::text::smallint"],
        ["1e-7", "::integer::float8"],
        ["0.5", "::real::integer::float8"],
        ["0.04", "::numeric(2,1)::float8"],
        ["0", "::real::float8"],
      ]) {
        const minus = `-${number}${casts}`;
        const negated = `(-${number})${casts}`;

        expect([
          minus,
          expressionKey(`"f" > ${minus}`) === expressionKey(`"f" > ${negated}`),
        ]).toEqual([minus, (await value(minus)) === (await value(negated))]);
      }
    } finally {
      await fixture.close();
    }
  });

  test("a default and an index predicate saved by 3.5.0 ending in a -- comment have no drift", async () => {
    const model = schema({
      items: table({
        id: int.auto,
        n: int.default(sql`1 -- one`).nullable,
        m: int.nullable,
      }).indexes((t) => ({
        m: index(t.m).where(sql<boolean>`${t.m} > 0 -- positive`),
      })),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const current = migrationSnapshot(model.$snapshot());
    // 3.5.0 saved them without the line break after the comment.
    const saved = (text: string) =>
      parseMigrationSnapshot(
        JSON.parse(
          JSON.stringify(current)
            .replaceAll("\\n", "")
            .replace("1 -- one", text),
        ) as typeof current,
      );
    const drift = (snapshot: typeof current) =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot,
        schemaName: fixture.namespace,
      });

    try {
      expect(await drift(current)).toEqual([]);
      expect(await drift(saved("1 -- one"))).toEqual([]);
      // Another value is still drift.
      expect(await drift(saved("2 -- two"))).toEqual([
        {
          kind: "default-mismatch",
          table: "items",
          column: "n",
          expected: "2 -- two",
          actual: "1",
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("spellings PostgreSQL stores in its own form have no drift after migrate", async () => {
    const model = schema({
      items: table({ id: int.auto, name: text, amount: numeric(6) }).indexes(
        (t) => ({
          // Stored as the column with a collation, not as an expression.
          byNameC: index(sql<string>`(${t.name} COLLATE "C")`),
          // The type's default operator class, written out.
          byNameText: index(operatorClass(t.name, "text_ops")),
        }),
      ),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });

    try {
      // numeric(6) is stored as numeric(6,0).
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("a nullable column declared with default(null) has no drift: PostgreSQL stores no DEFAULT NULL", async () => {
    const model = schema({
      items: table({
        id: int.auto,
        note: text.nullable.default(null),
        active: bool.nullable.default(null),
        kept: text.nullable.default("x"),
      }),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const drift = () =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      });

    try {
      expect(await drift()).toEqual([]);
      // A default the database really lacks is still reported.
      await fixture.driver.execute({
        sql: `ALTER TABLE "items" ALTER COLUMN "kept" DROP DEFAULT`,
        parameters: [],
      });
      expect((await drift()).map((finding) => finding.kind)).toEqual([
        "default-mismatch",
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("a default written as NULL with a type has no drift where PostgreSQL stores none", async () => {
    // PostgreSQL keeps no default that is the constant NULL of the column's
    // own type (NULL::integer), and keeps one that needs a conversion
    // (NULL::numeric(10, 2), NULL::integer for a bigint).
    const model = schema({
      items: table({
        id: int.auto,
        amount: int.nullable.default(sql`NULL::integer`),
        note: text.nullable.default(sql`CAST(NULL AS text)`),
        price: numeric(10, 2).nullable.default(sql`NULL::numeric(10, 2)`),
        total: bigint.nullable.default(sql`NULL::integer`),
        kept: int.nullable.default(sql`nullif(1, 2)`),
      }),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const drift = () =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      });
    const stored = async () =>
      normalizeResult(
        await fixture.driver.execute({
          sql: `SELECT a.attname AS name FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = 'items'::regclass AND a.attidentity = '' ORDER BY 1`,
          parameters: [],
        }),
      ).rows.map((row) => row.name);

    try {
      expect(await stored()).toEqual(["kept", "price", "total"]);
      expect(await drift()).toEqual([]);
      // A default the database really lacks is still reported.
      await fixture.driver.execute({
        sql: `ALTER TABLE "items" ALTER COLUMN "kept" DROP DEFAULT`,
        parameters: [],
      });
      expect(await drift()).toEqual([
        {
          kind: "default-mismatch",
          table: "items",
          column: "kept",
          expected: "nullif(1, 2)",
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("a declared default PostgreSQL cannot read is reported where the database has none, not thrown", async () => {
    // The database is behind the schema: the columns have no default yet,
    // and the sequence one default calls does not exist. Asking PostgreSQL
    // whether such a default is a typed NULL failed the whole comparison
    // with its error (42P01, 22008, 22012). So did one that only begins
    // like a typed NULL, and a NULL of a type PostgreSQL refuses (22012,
    // 22023). A NULL of another type than the column's is a default
    // PostgreSQL stores, with its cast: missing, it is reported as well.
    const applied = schema({
      orders: table({
        id: int.auto,
        number: int.nullable,
        day: date.nullable,
        share: int.nullable,
        open: bool.nullable,
        code: text.nullable,
        label: text.nullable,
        wide: int.nullable,
        plain: int.nullable,
      }),
    });
    const declared = schema({
      orders: table({
        id: int.auto,
        number: int.nullable.default(sql`nextval('order_numbers')`),
        day: date.nullable.default(sql`'2024-13-45'`),
        share: int.nullable.default(sql`1/0`),
        open: bool.nullable.default(
          sql`NULL::integer IS NOT DISTINCT FROM mod(1, 0)`,
        ),
        code: text.nullable.default(sql`NULL::varchar(0)`),
        label: text.nullable.default(sql`NULL::integer::text`),
        wide: int.nullable.default(sql`NULL::bigint`),
        plain: int.nullable.default(sql`(NULL)::int4`),
      }),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: applied });

    try {
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: declared.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([
        {
          kind: "default-mismatch",
          table: "orders",
          column: "number",
          expected: "nextval('order_numbers')",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "day",
          expected: "'2024-13-45'",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "share",
          expected: "1/0",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "open",
          expected: "NULL::integer IS NOT DISTINCT FROM mod(1, 0)",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "code",
          expected: "NULL::varchar(0)",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "label",
          expected: "NULL::integer::text",
        },
        {
          kind: "default-mismatch",
          table: "orders",
          column: "wide",
          expected: "NULL::bigint",
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("DEFAULT CURRENT_TIMESTAMP is .now, and another default is still drift", async () => {
    const model = schema({
      events: { id: int.auto, at: timestamptz.now, later: timestamptz.now },
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });

    try {
      await run(
        "ALTER TABLE events ALTER COLUMN at SET DEFAULT CURRENT_TIMESTAMP",
      );
      await run(
        "ALTER TABLE events ALTER COLUMN later SET DEFAULT clock_timestamp()",
      );
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
        }),
      ).toEqual([
        {
          kind: "default-mismatch",
          table: "events",
          column: "later",
          expected: "now()",
          actual: "clock_timestamp()",
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("the partitions of a table are not extra tables; an undeclared table and an INHERITS child are", async () => {
    // `pull` declares a partitioned table by its parent alone. Before, every
    // partition was an extra table: `drift --strict` failed after each new
    // partition, and `adopt` refused the database.
    const model = schema({
      marker: { id: int },
      events: table({ id: int, at: int }).primaryKey((entry) => [
        entry.id,
        entry.at,
      ]),
    });
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ marker: { id: int } }),
    });
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });
    const drift = () =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
      });

    try {
      for (const statement of [
        `CREATE TABLE events (id integer NOT NULL, at integer NOT NULL, CONSTRAINT events_pkey PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`,
        `CREATE TABLE events_low PARTITION OF events FOR VALUES FROM (0) TO (100)`,
        // A partition that is partitioned again, and a default one.
        `CREATE TABLE events_high PARTITION OF events FOR VALUES FROM (100) TO (200) PARTITION BY RANGE (at)`,
        `CREATE TABLE events_high_a PARTITION OF events_high FOR VALUES FROM (100) TO (150)`,
        `CREATE TABLE events_rest PARTITION OF events DEFAULT`,
      ]) {
        await run(statement);
      }

      expect(await drift()).toEqual([]);

      await run(`CREATE TABLE notes (id integer)`);
      await run(`CREATE TABLE notes_child () INHERITS (notes)`);
      expect(await drift()).toEqual([
        { kind: "extra-table", table: "notes" },
        { kind: "extra-table", table: "notes_child" },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("expressions of a partitioned table, an inheritance parent and a partition are compared", async () => {
    // One declaration for every table: a default, a CHECK, an index and an
    // expression index, which are all compared through PostgreSQL's own text.
    const declared = () =>
      table({ id: int, at: int, v: text.nullable.default("a") })
        .primaryKey((entry) => [entry.id, entry.at])
        .indexes((entry) => ({
          v: index(entry.v),
          lower: index(sql<string>`lower(${entry.v})`),
        }))
        .checks((entry) => ({ v: entry.v.isNot("x") }));
    const model = schema({
      marker: { id: int },
      // Two partitions: PostgreSQL plans a read of the table as an Append.
      events: declared(),
      // No partition at all, and one.
      empty: declared(),
      single: declared(),
      // A parent of two INHERITS children, and a partition declared by itself.
      parent: declared(),
      part: declared(),
    });
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ marker: { id: int } }),
    });
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });
    const create = (name: string, suffix = "") => [
      `CREATE TABLE ${name} (id integer NOT NULL, at integer NOT NULL, v text DEFAULT 'a',
        CONSTRAINT ${name}_pkey PRIMARY KEY (id, at), CONSTRAINT ${name}_v_check CHECK (v <> 'x')) ${suffix}`,
      `CREATE INDEX ${name}_v_idx ON ${name} (v)`,
      `CREATE INDEX ${name}_lower_idx ON ${name} (lower(v))`,
    ];
    const drift = () =>
      detectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
        ignoreTables: [
          "events_low",
          "events_high",
          "single_low",
          "child_a",
          "child_b",
          "whole",
        ],
      });

    try {
      for (const statement of [
        ...create("events", "PARTITION BY RANGE (at)"),
        `CREATE TABLE events_low PARTITION OF events FOR VALUES FROM (0) TO (100)`,
        `CREATE TABLE events_high PARTITION OF events FOR VALUES FROM (100) TO (200)`,
        ...create("empty", "PARTITION BY RANGE (at)"),
        ...create("single", "PARTITION BY RANGE (at)"),
        `CREATE TABLE single_low PARTITION OF single FOR VALUES FROM (0) TO (100)`,
        ...create("parent"),
        `CREATE TABLE child_a () INHERITS (parent)`,
        `CREATE TABLE child_b (extra integer) INHERITS (parent)`,
        `CREATE TABLE whole (id integer NOT NULL, at integer NOT NULL, v text DEFAULT 'a') PARTITION BY RANGE (at)`,
        `CREATE TABLE part PARTITION OF whole FOR VALUES FROM (0) TO (100)`,
        `ALTER TABLE part ADD CONSTRAINT part_pkey PRIMARY KEY (id, at), ADD CONSTRAINT part_v_check CHECK (v <> 'x')`,
        `CREATE INDEX part_v_idx ON part (v)`,
        `CREATE INDEX part_lower_idx ON part (lower(v))`,
      ]) {
        await run(statement);
      }

      expect(await drift()).toEqual([]);

      // A real difference on the table with two partitions is still found.
      await run(
        `ALTER TABLE events DROP CONSTRAINT events_v_check, ADD CONSTRAINT events_v_check CHECK (v <> 'y')`,
      );
      await run(`DROP INDEX events_lower_idx`);
      await run(`CREATE INDEX events_lower_idx ON events (upper(v))`);
      await run(`ALTER TABLE events ALTER COLUMN v SET DEFAULT 'b'`);

      expect(
        (await drift()).map(({ kind, table: name, column, expected }) => ({
          kind,
          table: name,
          ...(column === undefined ? {} : { column }),
          expected,
        })),
      ).toEqual([
        {
          kind: "default-mismatch",
          table: "events",
          column: "v",
          expected: "E'a'",
        },
        {
          kind: "constraint-mismatch",
          table: "events",
          expected: "events_v_check",
        },
        {
          kind: "index-mismatch",
          table: "events",
          expected:
            'CREATE INDEX "events_lower_idx" ON "events" USING btree ((lower("v")))',
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("unmanaged entries accept exactly the object they name: a generated column's expression, an extra constraint, an extra index", async () => {
    const model = schema({
      items: table({ orderId: int, lineNo: int }).primaryKey((items) => [
        items.orderId,
        items.lineNo,
      ]),
      events: table({
        id: int.auto,
        orderId: int,
        lineNo: int,
        title: text,
        shout: text.nullable,
      }),
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });
    const report = (unmanaged: readonly UnmanagedObject[]) =>
      inspectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
        unmanaged,
      });
    const kinds = async (unmanaged: readonly UnmanagedObject[]) =>
      (await report(unmanaged)).findings.map(
        ({ kind, table: name, column, actual }) =>
          [kind, name, column ?? actual].join(" "),
      );
    const FOREIGN_KEY =
      "FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no) ON DELETE CASCADE";

    try {
      // What the schema cannot declare: a stored generated column, a
      // composite foreign key, an exclusion constraint and a BRIN index.
      await run("ALTER TABLE events DROP COLUMN shout");
      await run(
        "ALTER TABLE events ADD COLUMN shout text GENERATED ALWAYS AS (upper(title)) STORED",
      );
      await run(
        `ALTER TABLE events ADD CONSTRAINT events_order_id_line_no_fkey ${FOREIGN_KEY}`,
      );
      await run(
        "ALTER TABLE events ADD CONSTRAINT events_title_excl EXCLUDE (title WITH =)",
      );
      await run(
        "CREATE INDEX events_order_brin ON events USING brin (order_id)",
      );

      expect(await kinds([])).toEqual([
        "default-mismatch events shout",
        "extra-constraint events events_order_id_line_no_fkey",
        "extra-constraint events events_title_excl",
        "extra-index events events_order_brin",
      ]);

      const unmanaged: UnmanagedObject[] = [
        { table: "events", column: "shout", generated: "upper(title)" },
        {
          table: "events",
          constraint: "events_order_id_line_no_fkey",
          definition: FOREIGN_KEY,
        },
        { table: "events", constraint: "events_title_excl" },
        {
          table: "events",
          index: "events_order_brin",
          definition:
            "CREATE INDEX events_order_brin ON events USING brin (order_id)",
        },
        // Nothing in the database needs this one.
        { table: "events", index: "events_gone_idx" },
      ];
      const accepted = await report(unmanaged);

      expect(accepted.findings).toEqual([]);
      expect(accepted.unmanaged).toEqual([
        {
          ...unmanaged[0]!,
          found: "GENERATED ALWAYS AS (upper(title)) STORED",
        },
        { ...unmanaged[1]!, found: FOREIGN_KEY },
        {
          ...unmanaged[2]!,
          found: "EXCLUDE USING btree (title WITH =)",
        },
        // The table's schema, which is another one elsewhere, is left out.
        {
          ...unmanaged[3]!,
          found:
            "CREATE INDEX events_order_brin ON events USING brin (order_id)",
        },
        { ...unmanaged[4]!, stale: true },
      ]);
      expect(formatUnmanaged(accepted.unmanaged).split("\n")).toEqual([
        'unmanaged             "events"."shout" (generated column, found GENERATED ALWAYS AS (upper(title)) STORED)',
        `unmanaged             "events" (constraint events_order_id_line_no_fkey, found ${FOREIGN_KEY})`,
        'unmanaged             "events" (constraint events_title_excl, found EXCLUDE USING btree (title WITH =))',
        'unmanaged             "events" (index events_order_brin, found CREATE INDEX events_order_brin ON events USING brin (order_id))',
        'stale-unmanaged       "events" (index events_gone_idx: nothing in the database differs because of this entry any more; remove it from `unmanaged`)',
      ]);
      // detectDrift() takes the list too, and another spelling of the
      // expression is the same expression.
      expect(
        await detectDrift({
          execute: fixture.driver.execute,
          snapshot: model.$snapshot(),
          schemaName: fixture.namespace,
          unmanaged: [
            { table: "events", column: "shout", generated: "UPPER( title )" },
            ...unmanaged.slice(1),
          ],
        }),
      ).toEqual([]);

      // An entry accepts nothing else about its object, or about another one.
      await run("ALTER TABLE events ALTER COLUMN shout TYPE varchar(80)");
      await run(
        "ALTER TABLE events ADD CONSTRAINT events_other_fkey FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no)",
      );
      expect(await kinds(unmanaged)).toEqual([
        "type-mismatch events shout",
        "extra-constraint events events_other_fkey",
      ]);
      await run("ALTER TABLE events ALTER COLUMN shout TYPE text");
      await run("ALTER TABLE events DROP CONSTRAINT events_other_fkey");

      // Once an object no longer reads as its entry says, it is a finding
      // again, with both readings, and no longer listed as left alone.
      await run(
        "ALTER TABLE events DROP CONSTRAINT events_order_id_line_no_fkey",
      );
      await run(
        "ALTER TABLE events ADD CONSTRAINT events_order_id_line_no_fkey FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no)",
      );
      await run("ALTER TABLE events DROP COLUMN shout");
      await run(
        "ALTER TABLE events ADD COLUMN shout text GENERATED ALWAYS AS (lower(title)) STORED",
      );
      await run("DROP INDEX events_order_brin");
      await run(
        "CREATE INDEX events_order_brin ON events USING brin (line_no)",
      );

      const changed = await report(unmanaged);

      expect(changed.findings).toEqual([
        {
          kind: "default-mismatch",
          table: "events",
          column: "shout",
          expected: "GENERATED ALWAYS AS (upper(title)) STORED",
          actual: "GENERATED ALWAYS AS (lower(title)) STORED",
        },
        {
          kind: "constraint-mismatch",
          table: "events",
          expected: `events_order_id_line_no_fkey ${FOREIGN_KEY}`,
          actual:
            "FOREIGN KEY (order_id, line_no) REFERENCES items(order_id, line_no)",
        },
        {
          kind: "index-mismatch",
          table: "events",
          expected:
            "CREATE INDEX events_order_brin ON events USING brin (order_id)",
          actual: `CREATE INDEX events_order_brin ON ${fixture.namespace}.events USING brin (line_no)`,
        },
      ]);
      expect(changed.unmanaged.map((entry) => Object.keys(entry))).toEqual([
        ["table", "constraint", "found"],
        ["table", "index", "stale"],
      ]);

      // Entries without the pinned text accept any reading of their object;
      // a plain column or a default in the schema's place is not one.
      const loose: UnmanagedObject[] = [
        { table: "events", column: "shout" },
        { table: "events", constraint: "events_order_id_line_no_fkey" },
        { table: "events", constraint: "events_title_excl" },
        { table: "events", index: "events_order_brin" },
      ];

      expect(await kinds(loose)).toEqual([]);
      await run("ALTER TABLE events DROP COLUMN shout");
      await run("ALTER TABLE events ADD COLUMN shout text DEFAULT 'x'");
      expect(await kinds(loose)).toEqual(["default-mismatch events shout"]);

      // A list that is not what it should be is refused, and says where.
      for (const [list, problem] of [
        [{ table: "events" }, "expected an array of"],
        [[{ column: "shout" }], 'entry 1 ({"column":"shout"}) names no table'],
        [
          [loose[0], { table: "events", colum: "shout" }],
          'entry 2 ({"table":"events","colum":"shout"}) names no column, constraint or index',
        ],
        [
          [{ table: "events", column: "shout", index: "x" }],
          "names column and index at once",
        ],
        [
          [{ table: "events", column: "shout", definition: "upper(title)" }],
          'has "definition", which a column entry does not take',
        ],
        [
          [{ table: "events", index: "x", expression: "y" }],
          'has an unknown key "expression"',
        ],
      ] as const) {
        await expect(report(list as never)).rejects.toThrow(problem);
      }
    } finally {
      await fixture.close();
    }
  }, 30000);

  test("row-level security on a table of a schema declared with rowSecurity: false is a finding of its own", async () => {
    const model = schema({
      notes: { id: int.auto, body: text },
      tags: { id: int.auto, label: text },
      plain: { id: int.auto },
      other: { id: int.auto },
    });
    const fixture = await testDatabase({ url: databaseUrl!, schema: model });
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });
    const role = `drift_reader_${crypto.randomUUID().replaceAll("-", "")}`;
    const expected =
      "no row-level security: the schema is declared with rowSecurity: false";
    const wrong =
      "With rowSecurity: false, count() and exists() leave out the JOINs that would notice a hidden row: a role that cannot read every row then gets counts that include rows whose related rows it cannot read.";
    const entry = (table: string) =>
      `unmanaged: [{ table: "${table}", rowSecurity: true, reason: "<why>" }]`;
    const owner = String(
      normalizeResult(await run("SELECT current_user AS role")).rows[0]!.role,
    );
    const report = (rowsVisible?: string[], unmanaged?: UnmanagedObject[]) =>
      inspectDrift({
        execute: fixture.driver.execute,
        snapshot: model.$snapshot(),
        schemaName: fixture.namespace,
        ...(rowsVisible ? { rowsVisible } : {}),
        ...(unmanaged ? { unmanaged } : {}),
      });
    const drift = async (rowsVisible?: string[]) =>
      (await report(rowsVisible)).findings;
    // The tables the application declares: "other" is not among them.
    const declared = ["notes", "plain", "tags"];

    try {
      expect(await drift(declared)).toEqual([]);

      await run("ALTER TABLE notes ENABLE ROW LEVEL SECURITY");
      await run("CREATE POLICY notes_read ON notes FOR SELECT USING (id > 1)");
      await run("CREATE POLICY notes_owner ON notes USING (id > 2)");
      await run("ALTER TABLE tags ENABLE ROW LEVEL SECURITY");
      await run("ALTER TABLE tags FORCE ROW LEVEL SECURITY");
      await run("ALTER TABLE other ENABLE ROW LEVEL SECURITY");
      // A policy alone hides nothing while row-level security is off.
      await run("CREATE POLICY plain_all ON plain USING (true)");

      // Without the declaration the schema says nothing of it: no finding.
      expect(await drift()).toEqual([]);

      // The finding says what goes wrong when the declaration is not true,
      // and the two ways out: vouch for the table, or remove the declaration.
      const bypassing = (table: string) =>
        `The role this check is connected as ("${owner}") is not subject to it (the table's owner, a superuser or a role with BYPASSRLS); every other role is. ${wrong} If the application only connects as roles it does not apply to, say so in the migration config and drift accepts the table: ${entry(table)}. If it also connects as a role it hides rows from, remove rowSecurity: false from schema().`;
      const notes = {
        kind: "row-security" as const,
        table: "notes",
        expected,
        actual:
          'row-level security enabled with policies "notes_owner" and "notes_read"',
        note: bypassing("notes"),
      };
      const tags = {
        kind: "row-security" as const,
        table: "tags",
        expected,
        actual:
          "row-level security enabled and forced without a policy, which hides every row",
        note: bypassing("tags"),
      };

      expect(await drift(declared)).toEqual([notes, tags]);
      expect(formatDriftFindings(await drift(["tags"]))).toBe(
        `row-security          "tags" (expected ${expected}, found row-level security enabled and forced without a policy, which hides every row)\n  ${bypassing("tags")}`,
      );

      // An entry vouches for a table: the roles the application connects as
      // read every row. The table is then listed with what the database
      // has, and is no finding; the other table still is.
      const vouched: UnmanagedObject[] = [
        {
          table: "notes",
          rowSecurity: true,
          reason: "the application connects as the owner",
        },
        // Nothing to vouch for: no row-level security, or none declared absent.
        { table: "plain", rowSecurity: true },
        { table: "other", rowSecurity: true },
      ];
      const accepted = await report(declared, vouched);

      expect(accepted.findings).toEqual([tags]);
      expect(accepted.unmanaged).toEqual([
        {
          ...vouched[0]!,
          found: `enabled with policies "notes_owner" and "notes_read"; the role this check is connected as ("${owner}") is not subject to it`,
        },
        { ...vouched[1]!, stale: true },
        { ...vouched[2]!, stale: true },
      ]);
      expect(formatUnmanaged(accepted.unmanaged).split("\n")).toEqual([
        `unmanaged             "notes" (row-level security, found enabled with policies "notes_owner" and "notes_read"; the role this check is connected as ("${owner}") is not subject to it)`,
        'stale-unmanaged       "plain" (row-level security: nothing in the database differs because of this entry any more; remove it from `unmanaged`)',
        'stale-unmanaged       "other" (row-level security: nothing in the database differs because of this entry any more; remove it from `unmanaged`)',
      ]);
      expect(
        await rowSecurityFindings({
          execute: fixture.driver.execute,
          tables: declared,
          schemaName: fixture.namespace,
          unmanaged: [vouched[0]!, { table: "tags", rowSecurity: true }],
        }),
      ).toEqual([]);
      // Without the declaration there is nothing to vouch for: every such
      // entry is stale.
      expect(
        (await report(undefined, vouched)).unmanaged.map(
          (match) => "stale" in match,
        ),
      ).toEqual([true, true, true]);
      // The entry is exactly that: a table, `rowSecurity: true`, a reason.
      for (const [list, problem] of [
        [
          [{ table: "notes", rowSecurity: false }],
          "has a rowSecurity that is not true",
        ],
        [
          [{ table: "notes", rowSecurity: "yes" }],
          "has a rowSecurity that is not true",
        ],
        [
          [{ table: "notes", rowSecurity: true, index: "notes_idx" }],
          "names index and rowSecurity at once",
        ],
        [
          [{ table: "notes", rowSecurity: true, definition: "x" }],
          'has "definition", which a rowSecurity entry does not take',
        ],
        [
          [{ table: "notes", rowSecurity: true, policies: ["a"] }],
          'has an unknown key "policies"',
        ],
        [
          [{ table: "notes", rowSecurity: true, reason: 5 }],
          "has a reason that is not text",
        ],
        [[{ rowSecurity: true }], "names no table"],
      ] as const) {
        await expect(report(declared, list as never)).rejects.toThrow(problem);
      }
      // The finding comes next to whatever else differs.
      await run("ALTER TABLE plain ADD COLUMN extra int");
      expect((await drift(declared)).map((finding) => finding.kind)).toEqual([
        "extra-column",
        "row-security",
        "row-security",
      ]);

      // As a role the policies apply to, the finding says so.
      await run(`CREATE ROLE ${role}`);

      try {
        const subject = await fixture.driver.transaction!(async (tx) => {
          await tx.execute({ sql: `SET LOCAL ROLE ${role}`, parameters: [] });

          return rowSecurityFindings({
            execute: tx.execute,
            tables: ["notes"],
            schemaName: fixture.namespace,
          });
        });

        expect(subject).toEqual([
          {
            kind: "row-security",
            table: "notes",
            expected,
            actual:
              'row-level security enabled with policies "notes_owner" and "notes_read"',
            note: `It applies to the role this check is connected as ("${role}"). ${wrong} If it hides rows from a role the application connects as, remove rowSecurity: false from schema(). If every role the application connects as reads all rows of the table (the policies let it, or it connects as a role they do not apply to), say so in the migration config and drift accepts the table: ${entry("notes")}.`,
          },
        ]);
      } finally {
        await run(`DROP ROLE ${role}`);
      }
    } finally {
      await fixture.close();
    }
  }, 30000);

  // The declaration is not part of a snapshot: the CLI reads it from the
  // schema() value of the config through the runtime's bridge
  // (visibleTables of symmetria/internal).
  test("the CLI reports row-level security for a config whose schema is declared with rowSecurity: false, until the config vouches for the table: drift, behind the chain, and adopt", async () => {
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: schema({ marker: { id: int } }),
    });
    const directory = await migrationDirectory();
    const run = (statement: string) =>
      fixture.driver.execute({ sql: statement, parameters: [] });
    const address = new URL(databaseUrl!);
    address.searchParams.set("options", `-c search_path=${fixture.namespace}`);
    const reason = "the application connects as the table's owner";
    const config = (declared: boolean, extra = "", vouched = false) => {
      const path = join(
        directory,
        `config-${declared}${extra ? "-next" : ""}${vouched ? "-vouched" : ""}.ts`,
      );

      return writeFile(
        path,
        `import { schema, table, int, text } from ${JSON.stringify(resolve("packages/runtime/src/index.ts"))};
export default {
  schema: schema(
    {
      users: { id: int.auto, name: text },
      notes: ({ users }) => table({ id: int.auto, author: users, body: text${extra} }),
    },
    ${declared ? "{ rowSecurity: false }" : "{}"},
  ),
  directory: "files",
  databaseUrl: ${JSON.stringify(address.toString())},
  metadataSchema: ${JSON.stringify(fixture.namespace)},${vouched ? `\n  unmanaged: [{ table: "notes", rowSecurity: true, reason: ${JSON.stringify(reason)} }],` : ""}
};
`,
      ).then(() => path);
    };
    const cli = async (path: string, ...argumentsList: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          resolve("packages/kit/src/cli/index.ts"),
          ...argumentsList,
          "--config",
          path,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, DATABASE_URL: "", NO_COLOR: "1" },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      return { stdout, stderr, exitCode };
    };
    const finding = {
      kind: "row-security",
      table: "notes",
      expected:
        "no row-level security: the schema is declared with rowSecurity: false",
      actual: 'row-level security enabled with policy "notes_own"',
    };

    try {
      await run("DROP TABLE marker");
      const declared = await config(true);
      const plain = await config(false);
      const generated = await cli(declared, "generate", "initial");

      expect(generated.exitCode, generated.stderr).toBe(0);
      expect((await cli(declared, "migrate")).exitCode).toBe(0);
      expect(await cli(declared, "drift", "--strict", "--json")).toMatchObject({
        exitCode: 0,
        stdout: '{\n  "findings": []\n}\n',
      });

      await run("ALTER TABLE notes ENABLE ROW LEVEL SECURITY");
      await run("CREATE POLICY notes_own ON notes USING (author_id = 1)");

      // The same database is fine for a schema that promises nothing.
      expect(await cli(plain, "drift", "--strict", "--json")).toMatchObject({
        exitCode: 0,
        stdout: '{\n  "findings": []\n}\n',
      });

      const drift = await cli(declared, "drift", "--strict", "--json");

      expect(drift.exitCode, drift.stderr).toBe(1);
      expect(JSON.parse(drift.stdout).findings).toMatchObject([finding]);
      expect((await cli(declared, "drift")).stdout).toContain(
        'row-security          "notes" (expected no row-level security: the schema is declared with rowSecurity: false, found row-level security enabled with policy "notes_own")\n  The role this check is connected as',
      );
      // The finding names the entry that accepts the table.
      expect(JSON.parse(drift.stdout).findings[0].note).toContain(
        'say so in the migration config and drift accepts the table: unmanaged: [{ table: "notes", rowSecurity: true, reason: "<why>" }]',
      );

      // With that entry the table is listed as left alone, and drift
      // passes, also under --strict.
      const vouched = await config(true, "", true);
      const accepted = await cli(vouched, "drift", "--strict", "--json");

      expect(accepted.exitCode, accepted.stderr).toBe(0);
      expect(JSON.parse(accepted.stdout)).toEqual({
        findings: [],
        unmanaged: [
          {
            table: "notes",
            rowSecurity: true,
            reason,
            found: expect.stringMatching(
              /^enabled with policy "notes_own"; the role this check is connected as \("[^"]+"\) is not subject to it$/,
            ),
          },
        ],
      });
      expect((await cli(vouched, "drift", "--strict")).stdout).toMatch(
        /^No schema drift detected\.\n\nLeft alone, as `unmanaged` in the config lists them \(not differences\):\nunmanaged {13}"notes" \(row-level security, found enabled with policy "notes_own"; the role this check is connected as \("[^"]+"\) is not subject to it\)\n$/,
      );
      expect(
        JSON.parse((await cli(vouched, "adopt", "--json")).stdout),
      ).toEqual({ adopted: ["000001_initial"] });
      // An entry that vouches for nothing is refused where the config is read.
      const refused = join(directory, "config-refused.ts");

      await writeFile(
        refused,
        `export default { directory: "files", databaseUrl: ${JSON.stringify(address.toString())}, unmanaged: [{ table: "notes", rowSecurity: false }] };\n`,
      );
      expect((await cli(refused, "drift")).stderr).toBe(
        'symmetria: invalid unmanaged in the config: entry 1 ({"table":"notes","rowSecurity":false}) has a rowSecurity that is not true; expected { table, column }, { table, constraint } or { table, index }, each a name as the database spells it, with an optional generated or definition text and a reason, or { table, rowSecurity: true } with an optional reason\n',
      );

      // Adoption records the chain and says the same.
      const adopted = await cli(declared, "adopt", "--json");

      expect(adopted.exitCode, adopted.stderr).toBe(0);
      expect(JSON.parse(adopted.stdout)).toMatchObject({
        adopted: ["000001_initial"],
        rowSecurity: [finding],
      });
      expect((await cli(declared, "adopt")).stdout).toContain(
        'Row-level security on 1 table of a schema declared with rowSecurity: false (drift reports the same):\n"notes": row-level security enabled with policy "notes_own", and the schema is declared with rowSecurity: false.',
      );
      expect(JSON.parse((await cli(plain, "adopt", "--json")).stdout)).toEqual({
        adopted: ["000001_initial"],
      });

      // A database behind the chain is not compared with the snapshot,
      // and is still asked what the schema declares of it.
      const next = await config(true, ", pinned: text.nullable");

      expect((await cli(next, "generate", "pinned")).exitCode).toBe(0);

      const behind = await cli(next, "drift", "--strict", "--json");

      expect(behind.exitCode, behind.stderr).toBe(1);
      expect(JSON.parse(behind.stdout)).toMatchObject({
        findings: [finding],
        behind: { migrations: 1, lastApplied: "000001_initial" },
      });

      const vouchedBehind = await cli(
        await config(true, ", pinned: text.nullable", true),
        "drift",
        "--strict",
        "--json",
      );

      expect(vouchedBehind.exitCode, vouchedBehind.stderr).toBe(0);
      expect(JSON.parse(vouchedBehind.stdout)).toMatchObject({
        findings: [],
        behind: { migrations: 1, lastApplied: "000001_initial" },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await fixture.close();
    }
  }, 30000);
});
