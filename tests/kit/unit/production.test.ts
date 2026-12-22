import { expect, test } from "bun:test";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { schema, int, text } from "../../../packages/runtime/src";
import {
  formatLintFindings,
  formatReviewedFindings,
  generateMigration,
  loadMigrationState,
  lintMigrationSQL,
  migrationSnapshot,
  snapshotHash,
  recoverMigrationFiles,
} from "../../../packages/kit/src";
import {
  fileIdentity,
  rollbackPublication,
  savePublication,
  type Publication,
} from "../../../packages/kit/src/migrations/publication";
import { rollbackSummary } from "../../../packages/kit/src/cli/screens/rollback-prompt";
import { parseMigrationScript } from "../../../packages/kit/src/migrations/sql";
import { withMigrationDirectory } from "../../support/directories";

test("generation preserves column declaration order and refuses implicit destructive renames", () =>
  withMigrationDirectory(async (directory) => {
    const before = schema({
      records: { id: int, zeta: text.nullable, alpha: text },
    }).$snapshot();
    const after = schema({
      records: { id: int, mail: text.nullable, alpha: text },
    }).$snapshot();
    const initial = (await generateMigration({
      directory,
      name: "initial",
      snapshot: before,
    }))!;
    expect(initial.up.indexOf('"id"')).toBeLessThan(
      initial.up.indexOf('"zeta"'),
    );
    expect(initial.up.indexOf('"zeta"')).toBeLessThan(
      initial.up.indexOf('"alpha"'),
    );
    const original = await readFile(
      join(directory, "meta", "snapshot.json"),
      "utf8",
    );
    await expect(
      generateMigration({ directory, name: "mail", snapshot: after }),
    ).rejects.toThrow(/explicit rename hints/);
    expect(
      await readFile(join(directory, "meta", "snapshot.json"), "utf8"),
    ).toBe(original);
    expect(
      (await generateMigration({
        directory,
        name: "mail",
        snapshot: after,
        renames: { columns: { records: { zeta: "mail" } } },
      }))!.up,
    ).toContain('RENAME COLUMN "zeta" TO "mail"');
    await generateMigration({
      directory,
      name: "remove",
      snapshot: schema({ records: { id: int, alpha: text } }).$snapshot(),
      allowDestructive: true,
    });
    expect((await loadMigrationState(directory)).migrations).toHaveLength(3);
    const reordered = migrationSnapshot(before);
    reordered.tables[0]!.columns.reverse();
    expect(snapshotHash(reordered)).toBe(
      snapshotHash(migrationSnapshot(before)),
    );
  }));

test("SQL lint inspects real statements, including optional COLUMN syntax, without treating quotes as SQL", () => {
  const findings = lintMigrationSQL(`
    -- DROP TABLE ignored;
    CREATE TABLE "drop" ("drop column" text DEFAULT 'DELETE FROM anything');
    ALTER TABLE "drop" DROP "drop column";
    WITH removed AS (DELETE FROM "drop" RETURNING *) SELECT * FROM removed;
    DO $body$ BEGIN EXECUTE 'DROP TABLE secret'; END $body$;
    ALTER TABLE "legacy" ADD label text DEFAULT 'x' NOT NULL, ADD required text NOT NULL;
  `);
  expect(findings.map((finding) => [finding.statement, finding.level])).toEqual(
    [
      [2, "destructive"],
      [3, "destructive"],
      [4, "caution"],
      [5, "blocking"],
    ],
  );
});

test("SQL lint treats tables created earlier in the migration as new and empty", () => {
  const findings = lintMigrationSQL(`
    CREATE TABLE "users" ("id" integer NOT NULL, "email" text NOT NULL);
    CREATE TABLE app.events ("id" integer NOT NULL);
    CREATE UNIQUE INDEX "users_email_idx" ON "users" USING btree ("email");
    CREATE INDEX "events_id_idx" ON app.events ("id");
    ALTER TABLE "users" ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");
    ALTER TABLE ONLY users ADD COLUMN "name" text NOT NULL;
    ALTER TABLE "users" ADD CONSTRAINT "fk" FOREIGN KEY ("id") REFERENCES "accounts" ("id");
    CREATE UNIQUE INDEX "accounts_email_idx" ON "accounts" ("email");
    ALTER TABLE "Users" ADD COLUMN "flag" boolean NOT NULL;
    DROP TABLE "users";
  `);
  expect(findings.map((finding) => [finding.statement, finding.level])).toEqual(
    [
      [8, "blocking"],
      [9, "blocking"],
      [10, "destructive"],
    ],
  );
});

test("publication recovery is idempotent across interrupted forward and reverse renames", () =>
  withMigrationDirectory(async (directory) => {
    const lock = join(directory, ".symmetria-generate.lock");
    const temporary = join(directory, ".symmetria-crash");
    await mkdir(lock);
    await mkdir(temporary);
    await mkdir(join(directory, "meta"));
    // Obtain a PID known to have exited rather than guessing whether a system PID exists.
    const child = Bun.spawn([process.execPath, "-e", ""], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await child.exited;
    await writeFile(
      join(lock, "owner.json"),
      JSON.stringify({ pid: child.pid, host: hostname() }),
    );
    const original = join(directory, "meta", "snapshot.json");
    const backup = join(temporary, "backup");
    const staged = join(temporary, "staged");
    await writeFile(original, "original");
    await writeFile(staged, "replacement");
    const publication: Publication = {
      temporary,
      hadMetadata: true,
      committed: false,
      moves: [
        {
          source: original,
          destination: backup,
          identity: (await fileIdentity(original))!,
        },
        {
          source: staged,
          destination: original,
          identity: (await fileIdentity(staged))!,
        },
      ],
    };
    await savePublication(directory, publication);
    await rename(original, backup);
    await rename(staged, original);
    await rollbackPublication(publication);
    // Simulate a second crash after undoing moves but before clearing the durable journal.
    await recoverMigrationFiles(directory);
    expect(await readFile(original, "utf8")).toBe("original");
  }));

test("recovery refuses to steal a live generator's lock", () =>
  withMigrationDirectory(async (directory) => {
    const lock = join(directory, ".symmetria-generate.lock");
    await mkdir(lock);
    await writeFile(
      join(lock, "owner.json"),
      JSON.stringify({ pid: process.pid, host: hostname() }),
    );
    await expect(recoverMigrationFiles(directory)).rejects.toThrow(
      /still running/,
    );
  }));

test("SQL lint passes safe column additions and renames, and downgrades rebuilt objects to cautions", () => {
  const findings = lintMigrationSQL(`
    ALTER TABLE "posts" ADD COLUMN "published_at" timestamptz;
    ALTER TABLE "posts" ADD COLUMN "score" numeric(6, 2) DEFAULT 0 NOT NULL;
    ALTER TABLE "posts" ADD COLUMN "seen_at" timestamptz DEFAULT now() NOT NULL;
    ALTER TABLE "posts" ADD COLUMN "author_id" integer NOT NULL;
    ALTER TABLE "categories" RENAME TO "topics";
    ALTER TABLE "topics" RENAME CONSTRAINT "categories_pkey" TO "topics_pkey";
    ALTER INDEX "categories_by_slug_idx" RENAME TO "topics_by_slug_idx";
    ALTER TABLE "posts" DROP CONSTRAINT "posts_views_check";
    ALTER TABLE "posts" ALTER COLUMN "views" TYPE bigint USING "views"::bigint;
    ALTER TABLE "posts" ADD CONSTRAINT "posts_views_check" CHECK ("views" >= 0);
    DROP INDEX "posts_old_idx";
    ALTER TABLE "posts" ADD COLUMN "opened_at" timestamptz DEFAULT clock_timestamp() NOT NULL;
    ALTER TABLE "posts" ADD COLUMN "position" integer GENERATED ALWAYS AS IDENTITY;
  `);
  expect(findings.map((finding) => [finding.statement, finding.level])).toEqual(
    [
      [4, "blocking"],
      [8, "caution"],
      [9, "caution"],
      [10, "caution"],
      [11, "destructive"],
      [12, "caution"],
      [13, "caution"],
    ],
  );
});

test("SQL lint takes a backfill earlier in the migration for what makes SET NOT NULL a caution", () => {
  const rated = (sql: string) =>
    lintMigrationSQL(sql, "000002_add_age").map((finding) => [
      finding.statement,
      finding.level,
    ]);
  // How the SET NOT NULL after `between` is rated: its statement is the last.
  const setNotNull = (between: string) => {
    const sql = `
      ALTER TABLE "users" ADD COLUMN "age" integer;
      ${between}
      ALTER TABLE "users" ALTER COLUMN "age" SET NOT NULL;
    `;
    const last = parseMigrationScript(sql).statements.length;

    return (
      rated(sql)
        .filter(([statement]) => statement === last)
        .map(([, level]) => level)
        .join() || "nothing"
    );
  };

  // What generate's own marker asks for: the column is filled, then NOT NULL.
  const findings = lintMigrationSQL(
    `ALTER TABLE "users" ADD COLUMN "age" integer;

UPDATE "users" SET "age" = 0;
-- Backfill "users"."age" for existing rows before this statement.
ALTER TABLE "users" ALTER COLUMN "age" SET NOT NULL;
`,
    "000002_add_age",
  );

  expect(
    findings.map(({ statement, level, message }) => [
      statement,
      level,
      message,
    ]),
  ).toEqual([
    [
      2,
      "caution",
      "Statement 2: Contains a schema change, data operation or executable SQL requiring review.",
    ],
    [
      3,
      "caution",
      "Statement 3: Sets NOT NULL on a column that statement 2 of this migration fills in every row; PostgreSQL scans the table under a lock that blocks reads and writes, and the statement fails if a row holds NULL after all (one that another session wrote after the backfill, or that a trigger changed).",
    ],
  ]);
  // The migration a finding belongs to has its own field; `table` keeps it too.
  expect(findings.map(({ migration, table }) => [migration, table])).toEqual([
    ["000002_add_age", "000002_add_age"],
    ["000002_add_age", "000002_add_age"],
  ]);

  // Every row, or every row that holds none, gets a value that cannot be
  // NULL, and nothing that writes rows or renames anything follows.
  for (const backfill of [
    'UPDATE "users" SET "age" = 0;',
    "UPDATE users SET name = upper(name), age = 0;",
    'UPDATE "users" SET "age" = 0 WHERE "age" IS NULL;',
    "UPDATE users AS u SET age = 18 WHERE (u.age IS NULL) RETURNING u.id;",
    "UPDATE users SET age = '18'::integer;",
    "UPDATE users SET age = CAST(18 AS integer);",
    "UPDATE users SET age = COALESCE(extract(year FROM born)::integer, 0);",
    "UPDATE users SET age = (COALESCE(legacy_age, guessed_age, -1));",
    "UPDATE users SET age = nextval('ages');",
    "UPDATE users SET age = integer '18';",
    "UPDATE users SET age = (18)::bigint;",
    "UPDATE users SET age = CAST('18' AS smallint);",
    // One cast of a string literal is the type's own reading of the text:
    // a value or an error, whatever the type.
    "UPDATE users SET age = '{}'::jsonb;",
    "UPDATE users SET age = 'null'::jsonb;",
    "UPDATE users SET age = 'adult'::age_group;",
    "update Users set Age = 0;",
    "UPDATE users SET age = 0; CREATE INDEX users_age_idx ON users (age);",
    "UPDATE users SET age = 0; SET lock_timeout = '2s'; LOCK TABLE users IN ACCESS EXCLUSIVE MODE;",
    "UPDATE users SET age = 0; ALTER TABLE users ALTER COLUMN age SET DEFAULT 0, ADD CONSTRAINT users_age_check CHECK (age >= 0) NOT VALID;",
    "UPDATE users SET age = 0; ALTER TABLE users DROP COLUMN legacy_age, ADD COLUMN born date; ALTER TABLE users RENAME CONSTRAINT a TO b;",
    "UPDATE users SET age = 0; COMMENT ON COLUMN users.age IS 'in years'; ANALYZE users;",
  ]) {
    expect([backfill, setNotNull(backfill)]).toEqual([backfill, "caution"]);
  }

  // Not a proof that no NULL is left. Some rows are not written:
  for (const other of [
    "",
    "UPDATE users SET age = 0 WHERE id > 5;",
    "UPDATE users SET age = 0 WHERE true;",
    "UPDATE users SET age = 0 WHERE age IS NULL AND active;",
    "UPDATE users SET age = 0 WHERE name IS NULL;",
    "UPDATE users SET age = p.age FROM profiles p WHERE p.user_id = users.id;",
    // ONLY leaves out the rows of partitions and child tables.
    "UPDATE ONLY users SET age = 0;",
    "UPDATE ONLY users AS u SET age = 0 WHERE (u.age IS NULL) RETURNING u.id;",
    "WITH old AS (SELECT 1) UPDATE users SET age = 0;",
    // The value may be NULL, or lint cannot tell:
    "UPDATE users SET age = NULL;",
    "UPDATE users SET age = DEFAULT;",
    "UPDATE users SET age = (NULL);",
    "UPDATE users SET age = NULL::integer;",
    "UPDATE users SET age = CAST(NULL AS integer);",
    "UPDATE users SET age = age;",
    "UPDATE users SET age = extract(year FROM born)::integer;",
    "UPDATE users SET age = (SELECT 18);",
    "UPDATE users SET age = NULLIF(18, 18);",
    "UPDATE users SET age = COALESCE(legacy_age, guessed_age);",
    "UPDATE users SET age = COALESCE(NULL, NULL);",
    "UPDATE users SET age = COALESCE(legacy_age, NULL);",
    // A cast of anything but a literal is a conversion that may give NULL:
    // the second of these is NULL in PostgreSQL 18.
    "UPDATE users SET age = nextval('ages')::integer;",
    "UPDATE users SET age = 'null'::jsonb::integer;",
    "UPDATE users SET age = ('null'::jsonb)::integer;",
    "UPDATE users SET age = CAST('null'::jsonb AS integer);",
    "UPDATE users SET age = CAST(COALESCE(legacy_age, 18) AS integer);",
    "UPDATE users SET age = now()::text;",
    "UPDATE users SET age = '18'::text::integer;",
    // A number becomes a built-in number, text or boolean, nothing else.
    "UPDATE users SET age = 18::jsonb;",
    "UPDATE users SET age = 18::age_group;",
    // A keyword before a literal is no type.
    "UPDATE users SET age = NULL '18';",
    "UPDATE users SET age = NOT 'true';",
    "UPDATE users SET age = COALESCE(legacy_age, 18) + bonus;",
    "UPDATE users SET age = CASE WHEN born IS NULL THEN 0 END;",
    "UPDATE users SET (age, name) = (0, 'x');",
    "UPDATE users SET age[1] = 0;",
    "UPDATE users SET age = 0, age = NULL;",
    // Another column, or a table that is another one or may be:
    "UPDATE users SET name = 'x';",
    'UPDATE users SET "Age" = 0;',
    "UPDATE people SET age = 0;",
    'UPDATE "Users" SET age = 0;',
    "UPDATE public.users SET age = 0;",
    // Rows written after it, in that table or through another relation:
    "UPDATE users SET age = 0; UPDATE users SET age = NULL WHERE id = 1;",
    "UPDATE users SET age = 0; UPDATE public.users SET age = NULL;",
    "UPDATE users SET age = 0; UPDATE ONLY users SET age = NULL;",
    "UPDATE users SET age = 0; UPDATE orders SET total = 0;",
    "UPDATE users SET age = 0; INSERT INTO users (name) VALUES ('late');",
    "UPDATE users SET age = 0; INSERT INTO public.\"users\" (name) VALUES ('late');",
    "UPDATE users SET age = 0; INSERT INTO audit (note) VALUES ('filled');",
    "UPDATE users SET age = 0; DELETE FROM profiles;",
    "UPDATE users SET age = 0; MERGE INTO users USING people ON users.id = people.id WHEN MATCHED THEN UPDATE SET age = NULL;",
    "UPDATE users SET age = 0; COPY users (name) FROM '/tmp/names';",
    "UPDATE users SET age = 0; TRUNCATE profiles CASCADE;",
    "UPDATE users SET age = 0; DO $$ BEGIN UPDATE users SET age = NULL; END $$;",
    "UPDATE users SET age = 0; SELECT reset_ages();",
    "UPDATE users SET age = 0; CREATE TABLE ages AS SELECT reset_ages();",
    "UPDATE users SET age = 0; CREATE VIEW adults AS SELECT * FROM users;",
    "UPDATE users SET age = 0; CREATE EXTENSION ages;",
    // The column or the table is no longer the one that was filled:
    "UPDATE users SET age = 0; ALTER TABLE users ALTER COLUMN age TYPE bigint USING NULLIF(age, 0);",
    "UPDATE users SET age = 0; ALTER TABLE users DROP COLUMN age; ALTER TABLE users ADD COLUMN age integer;",
    "UPDATE users SET age = 0; ALTER TABLE users DROP COLUMN age, ADD COLUMN age integer;",
    "UPDATE users SET age = 0; ALTER TABLE people DROP COLUMN age CASCADE;",
    "UPDATE users SET age = 0; ALTER TABLE users RENAME COLUMN age TO years; ALTER TABLE users RENAME COLUMN guess TO age;",
    "UPDATE users SET age = 0; ALTER TABLE users RENAME age TO years; ALTER TABLE users RENAME guess TO age;",
    "UPDATE users SET age = 0; ALTER TABLE people RENAME COLUMN guess TO age;",
    "UPDATE users SET age = 0; ALTER TABLE users RENAME TO people; ALTER TABLE accounts RENAME TO users;",
    "UPDATE users SET age = 0; ALTER INDEX users RENAME TO people; ALTER INDEX accounts RENAME TO users;",
    "UPDATE users SET age = 0; ALTER VIEW users RENAME COLUMN age TO years;",
    "UPDATE users SET age = 0; ALTER TABLE users SET SCHEMA archive;",
    "UPDATE users SET age = 0; DROP TABLE users; CREATE TABLE archive.users (age integer);",
    // Rows of another table become rows of this one:
    "UPDATE users SET age = 0; ALTER TABLE users ATTACH PARTITION users_2026 FOR VALUES IN (2026);",
    "UPDATE users SET age = 0; ALTER TABLE guests INHERIT users;",
    // Names may resolve elsewhere:
    "UPDATE users SET age = 0; SET search_path = other;",
    "UPDATE users SET age = 0; ALTER SCHEMA public RENAME TO old;",
  ]) {
    expect([other, setNotNull(other)]).toEqual([other, "blocking"]);
  }

  // Each action of one ALTER TABLE is rated alone, and what the other
  // actions do to the column counts first, in whatever order they stand.
  expect(
    rated(`
      UPDATE users SET age = 0;
      ALTER TABLE users ALTER COLUMN age SET NOT NULL, ALTER COLUMN name SET NOT NULL, DROP COLUMN legacy;
    `).slice(1),
  ).toEqual([
    [2, "destructive"],
    [2, "blocking"],
    [2, "caution"],
  ]);
  expect(
    rated(`
      UPDATE users SET age = 0;
      ALTER TABLE users ALTER COLUMN age SET NOT NULL, ALTER COLUMN age TYPE bigint USING NULL;
    `).slice(1),
  ).toEqual([
    [2, "destructive"],
    [2, "blocking"],
  ]);

  // Under its schema a table is the same one whatever search_path says.
  expect(
    rated(`
      UPDATE public.users SET age = 0;
      SET search_path = other;
      ALTER TABLE "public"."users" ALTER COLUMN age SET NOT NULL;
    `).at(-1),
  ).toEqual([3, "caution"]);
  // Two columns of one table: one UPDATE fills both, or each is filled
  // right before its SET NOT NULL.
  expect(
    rated(`
      UPDATE users SET age = 0, city = '';
      ALTER TABLE users ALTER COLUMN age SET NOT NULL;
      ALTER TABLE users ALTER COLUMN city SET NOT NULL;
    `).slice(1),
  ).toEqual([
    [2, "caution"],
    [3, "caution"],
  ]);
  // A table the migration creates under that name is new and empty: its
  // SET NOT NULL cannot fail, whatever was filled before.
  expect(
    setNotNull(
      "UPDATE users SET age = 0; CREATE TEMP TABLE users (age integer);",
    ),
  ).toBe("nothing");
  // Every name is read as PostgreSQL reads it. An unquoted word that is a
  // value of its own there is not the column of that name: the WHERE then
  // tests the session's role, the date or a constant, and no row is written.
  const last = (sql: string) => {
    const count = parseMigrationScript(sql).statements.length;

    return (
      rated(sql)
        .filter(([statement]) => statement === count)
        .map(([, level]) => level)
        .join() || "nothing"
    );
  };

  for (const word of [
    "user",
    "current_user",
    "session_user",
    "system_user",
    "current_role",
    "current_catalog",
    "current_schema",
    "current_date",
    "current_time",
    "current_timestamp",
    "localtime",
    "localtimestamp",
    "true",
    "false",
    "null",
  ]) {
    const required = `ALTER TABLE "accounts" ALTER COLUMN "${word}" SET NOT NULL;`;

    for (const [where, level] of [
      [`"${word}"`, "caution"],
      // After the name the table goes by, any word is its column.
      [`accounts.${word}`, "caution"],
      [`"accounts" . ${word.toUpperCase()}`, "caution"],
      [word, "blocking"],
      [word.toUpperCase(), "blocking"],
      [`(${word})`, "blocking"],
    ] as const) {
      const sql = `UPDATE "accounts" SET "${word}" = 'unknown' WHERE ${where} IS NULL;\n${required}`;

      expect([sql, last(sql)]).toEqual([sql, level]);
    }

    // The same word in a CHECK is the same value, and proves nothing.
    for (const [checked, level] of [
      [`"${word}"`, "nothing"],
      [word, "blocking"],
    ] as const) {
      const sql = `ALTER TABLE "accounts" ADD CONSTRAINT c CHECK (${checked} IS NOT NULL) NOT VALID;\nALTER TABLE "accounts" VALIDATE CONSTRAINT c;\n${required}`;

      expect([sql, last(sql)]).toEqual([sql, level]);
    }
  }

  for (const [sql, level] of [
    // Other keywords name the column, as any word does.
    [
      "UPDATE events SET time = now(), value = 0 WHERE time IS NULL; ALTER TABLE events ALTER COLUMN time SET NOT NULL;",
      "caution",
    ],
    [
      'UPDATE events SET position = 0 WHERE POSITION IS NULL; ALTER TABLE events ALTER COLUMN "position" SET NOT NULL;',
      "caution",
    ],
    // The alias is the name the table goes by, when it has one.
    [
      'UPDATE accounts a SET "user" = \'x\' WHERE a.user IS NULL; ALTER TABLE accounts ALTER COLUMN "user" SET NOT NULL;',
      "caution",
    ],
    [
      'UPDATE accounts AS "A" SET "user" = \'x\' WHERE "A"."user" IS NULL; ALTER TABLE accounts ALTER COLUMN "user" SET NOT NULL;',
      "caution",
    ],
    [
      'UPDATE accounts a SET "user" = \'x\' WHERE accounts."user" IS NULL; ALTER TABLE accounts ALTER COLUMN "user" SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE accounts AS "A" SET "user" = \'x\' WHERE a."user" IS NULL; ALTER TABLE accounts ALTER COLUMN "user" SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE accounts SET "user" = \'x\' WHERE people."user" IS NULL; ALTER TABLE accounts ALTER COLUMN "user" SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE public.accounts SET "user" = \'x\' WHERE public.accounts."user" IS NULL; ALTER TABLE public.accounts ALTER COLUMN "user" SET NOT NULL;',
      "blocking",
    ],
    // A reserved word names no column and no table unless it is quoted.
    [
      "UPDATE accounts SET user = 'x'; ALTER TABLE accounts ALTER COLUMN \"user\" SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accounts SET \"user\" = 'x'; ALTER TABLE accounts ALTER COLUMN user SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE user SET name = 'x'; ALTER TABLE \"user\" ALTER COLUMN name SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE \"user\" SET name = 'x'; ALTER TABLE user ALTER COLUMN name SET NOT NULL;",
      "blocking",
    ],
    [
      'UPDATE "user" SET name = \'x\' WHERE "user".name IS NULL; ALTER TABLE "user" ALTER COLUMN name SET NOT NULL;',
      "caution",
    ],
    // Names are compared part by part: a dot inside a quoted name parts
    // nothing, and a schema is no part of a name.
    [
      'UPDATE "a.b" SET "c.d" = 1 WHERE "a.b"."c.d" IS NULL; ALTER TABLE "a.b" ALTER COLUMN "c.d" SET NOT NULL;',
      "caution",
    ],
    [
      'UPDATE "a.b" SET x = 1; ALTER TABLE a.b ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE a.b SET x = 1; ALTER TABLE "a.b" ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE a.b SET x = 1; SET search_path = a; ALTER TABLE "a.b" ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE a."b.c" SET x = 1; ALTER TABLE "a.b".c ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE "a%2Eb" SET x = 1; ALTER TABLE "a.b" ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE t SET "c.d" = 1; ALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      "blocking",
    ],
    // The older proofs keep to the same reading: a validated CHECK, and a
    // table the migration created.
    [
      'ALTER TABLE "a.b" ADD CONSTRAINT c CHECK (x IS NOT NULL); ALTER TABLE a.b ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'CREATE TABLE "a.b" (x integer); ALTER TABLE a.b ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'CREATE TABLE "a.b" (x integer); ALTER TABLE "a.b" ALTER COLUMN x SET NOT NULL;',
      "nothing",
    ],
    // Quotes inside a name, case, and what stands between the words.
    [
      'UPDATE "a""b" SET "c""d" = 1 WHERE "c""d" IS NULL; ALTER TABLE "a""b" ALTER COLUMN "c""d" SET NOT NULL;',
      "caution",
    ],
    [
      'UPDATE "a""b" SET x = 1; ALTER TABLE "a"."b" ALTER COLUMN x SET NOT NULL;',
      "blocking",
    ],
    [
      'UPDATE Accounts SET Email = \'\' WHERE EMAIL IS NULL; ALTER TABLE "accounts" ALTER COLUMN "email" SET NOT NULL;',
      "caution",
    ],
    [
      "UPDATE accounts SET \"Email\" = ''; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      'UPDATE /* every row */ public\n  .\t"accounts"\nSET -- the column\n  "email" = \'\'\nWHERE ( accounts /**/ . email IS NULL );\nALTER TABLE public."accounts" ALTER COLUMN email SET NOT NULL;',
      "caution",
    ],
    // A name lint does not read is no name it compares: a Unicode escape,
    // or letters outside ASCII without quotes.
    [
      "UPDATE U&\"accounts\" SET email = ''; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accounts SET U&\"email\" = ''; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accounts SET email = '' WHERE U&\"email\" IS NULL; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accounts SET emailé = ''; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accounts SET email = '' WHERE emailé IS NULL; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
    [
      "UPDATE accountsé SET email = ''; ALTER TABLE accounts ALTER COLUMN email SET NOT NULL;",
      "blocking",
    ],
  ] as const) {
    expect([sql, last(sql)]).toEqual([sql, level]);
  }

  // A setting changes where names resolve unless lint can read which one
  // it is: a name written with Unicode escapes may be search_path or role.
  const fill = "UPDATE users SET age = 0;";
  const required = "ALTER TABLE users ALTER COLUMN age SET NOT NULL;";

  for (const [setting, level] of [
    ["SET lock_timeout = '2s'", "caution"],
    ['SET LOCAL "statement_timeout" TO 0', "caution"],
    ["SET app.flag = 'on'", "caution"],
    ["SET TIME ZONE 'UTC'", "caution"],
    ["RESET lock_timeout", "caution"],
    ['SET U&"search\\005fpath" = app', "blocking"],
    ['SET LOCAL U&"\\0073earch_path" TO app', "blocking"],
    ['SET U&"\\0072ole" = other', "blocking"],
    ['SET "Search_Path" = app', "blocking"],
    ["SET SCHEMA 'app'", "blocking"],
    ["SET SESSION AUTHORIZATION other", "blocking"],
    ["RESET ALL", "blocking"],
    ["RESET SESSION AUTHORIZATION", "blocking"],
    ["ALTER ROLE current_user SET search_path = app", "blocking"],
  ] as const) {
    const sql = `${fill}\n${setting};\n${required}`;

    expect([sql, last(sql)]).toEqual([sql, level]);

    // The same for the proof a validated CHECK gives.
    const checked = `ALTER TABLE users ADD CONSTRAINT c CHECK (age IS NOT NULL);\n${setting};\n${required}`;

    expect([checked, last(checked)]).toEqual([
      checked,
      level === "caution" ? "nothing" : "blocking",
    ]);
  }

  expect(
    last(
      `ALTER TABLE users ADD CONSTRAINT c CHECK (age IS NOT NULL);\nSELECT U&"set\\005fconfig"('search_path', 'app', false);\n${required}`,
    ),
  ).toBe("blocking");

  // Names are compared as PostgreSQL stores them: cut to 63 bytes, at the
  // end of a character. A longer spelling is the same column.
  const stored = "c".repeat(63);
  const longer = "c".repeat(70);
  const accented = `"${"c".repeat(62)}é"`;

  for (const [sql, level] of [
    [
      `UPDATE users SET ${longer} = 'x'; ALTER TABLE users ALTER COLUMN ${stored} SET NOT NULL;`,
      "caution",
    ],
    [
      `UPDATE users SET ${accented} = 'x'; ALTER TABLE users ALTER COLUMN "${"c".repeat(62)}" SET NOT NULL;`,
      "caution",
    ],
    [
      `UPDATE users SET ${longer} = 'x'; ALTER TABLE users DROP COLUMN ${stored}, ADD COLUMN ${stored} text; ALTER TABLE users ALTER COLUMN ${longer} SET NOT NULL;`,
      "blocking",
    ],
    [
      `UPDATE users SET ${longer} = 'x'; ALTER TABLE users ALTER COLUMN ${stored}zz TYPE text USING NULL; ALTER TABLE users ALTER COLUMN ${longer} SET NOT NULL;`,
      "blocking",
    ],
    [
      `UPDATE ${"t".repeat(70)} SET age = 0; INSERT INTO ${"t".repeat(63)} (id) VALUES (1); ALTER TABLE ${"t".repeat(70)} ALTER COLUMN age SET NOT NULL;`,
      "blocking",
    ],
    [
      `ALTER TABLE users ADD CONSTRAINT c CHECK (${longer} IS NOT NULL); ALTER TABLE users DROP COLUMN ${stored} CASCADE, ADD COLUMN ${stored} text; ALTER TABLE users ALTER COLUMN ${longer} SET NOT NULL;`,
      "blocking",
    ],
  ] as const) {
    expect([sql, last(sql)]).toEqual([sql, level]);
  }

  // A rule, a trigger or row security decides what an UPDATE writes. Once
  // the migration creates or switches one, on any table (a partition has
  // those of its parent), or runs code that may, no UPDATE is a proof.
  for (const hook of [
    "CREATE RULE quiet AS ON UPDATE TO users DO INSTEAD NOTHING;",
    "CREATE OR REPLACE RULE quiet AS ON UPDATE TO users DO INSTEAD NOTHING;",
    "CREATE TRIGGER keep BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION keep();",
    "CREATE TRIGGER keep BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION keep();",
    "CREATE CONSTRAINT TRIGGER late AFTER UPDATE ON users FOR EACH ROW EXECUTE FUNCTION keep();",
    "ALTER TABLE users DISABLE TRIGGER ALL;",
    "ALTER TABLE users ENABLE REPLICA TRIGGER keep;",
    "ALTER TABLE users ENABLE RULE quiet;",
    "ALTER TABLE users ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;",
    "CREATE POLICY own ON users USING (false);",
    "DO $$ BEGIN EXECUTE 'CREATE RULE quiet AS ON UPDATE TO users DO INSTEAD NOTHING'; END $$;",
  ]) {
    for (const sql of [
      `${hook}\n${fill}\n${required}`,
      `CREATE INDEX users_name_idx ON users (name);\n${hook}\nCOMMENT ON TABLE users IS 'x';\n${fill}\n${required}`,
      `${fill}\n${hook}\n${required}`,
    ]) {
      expect([sql, last(sql)]).toEqual([sql, "blocking"]);
    }
  }

  // A table the migration creates is exempt only while it is surely empty:
  // not once rows may have been written, or when it was created with them.
  for (const [sql, level] of [
    [
      "CREATE TABLE fresh (id integer, age integer); CREATE INDEX fresh_age_idx ON fresh (age); ALTER TABLE fresh ALTER COLUMN age SET NOT NULL;",
      "nothing",
    ],
    [
      "CREATE TABLE fresh (id integer, age integer); INSERT INTO fresh (id) VALUES (1); ALTER TABLE fresh ALTER COLUMN age SET NOT NULL;",
      "blocking",
    ],
    [
      "CREATE TABLE fresh AS SELECT 1 AS id, NULL::integer AS age; ALTER TABLE fresh ALTER COLUMN age SET NOT NULL;",
      "blocking",
    ],
    [
      `CREATE TABLE ${"t".repeat(63)} (id integer, age integer); INSERT INTO ${"t".repeat(63)} (id) VALUES (1); ALTER TABLE ${"t".repeat(70)} ALTER COLUMN age SET NOT NULL;`,
      "blocking",
    ],
    [
      "CREATE TABLE fresh (id integer, age integer); INSERT INTO fresh (id) VALUES (1); UPDATE fresh SET age = 0; ALTER TABLE fresh ALTER COLUMN age SET NOT NULL;",
      "caution",
    ],
  ] as const) {
    expect([sql, last(sql)]).toEqual([sql, level]);
  }

  // A text that only looks like an UPDATE fills nothing.
  expect(
    setNotNull("COMMENT ON TABLE users IS 'UPDATE users SET age = 0';"),
  ).toBe("blocking");
  expect(setNotNull("-- UPDATE users SET age = 0;")).toBe("blocking");
});

test("a reviewed note marks every finding of its statement, and only with a reason", () => {
  const findings = lintMigrationSQL(
    `-- symmetria: reviewed: the column has been unused since the 3.2 release
ALTER TABLE "users" DROP COLUMN "legacy_code";

-- symmetria: reviewed:
ALTER TABLE "users" DROP COLUMN "fax";

ALTER TABLE "users" ADD COLUMN "note" text DEFAULT '
-- symmetria: reviewed: this is text inside a default
' NOT NULL, ALTER COLUMN "age" SET NOT NULL;

-- A comment of the author.
-- symmetria: reviewed: three rows, checked by hand
ALTER TABLE "users" ALTER COLUMN "city" SET NOT NULL, ADD CONSTRAINT "users_email_key" UNIQUE ("email");
`,
    "000007_cleanup",
  );

  expect(
    findings.map(({ statement, level, reviewed }) => [
      statement,
      level,
      reviewed,
    ]),
  ).toEqual([
    [1, "destructive", "the column has been unused since the 3.2 release"],
    // No reason, no review; nor from text inside a literal.
    [2, "destructive", undefined],
    [3, "blocking", undefined],
    // Each finding of the statement is marked.
    [4, "blocking", "three rows, checked by hand"],
    [4, "blocking", "three rows, checked by hand"],
    // The note without a reason is reported, with its line.
    [0, "caution", undefined],
  ]);
  expect(findings.at(-1)).toMatchObject({
    line: 4,
    migration: "000007_cleanup",
    message:
      'Line 4: the note "-- symmetria: reviewed:" gives no reason, so it marks nothing.',
    advice:
      "Write the reason after the colon: -- symmetria: reviewed: <reason>.",
  });
  // What a rollback removes is still listed before it asks.
  expect(
    rollbackSummary([
      {
        id: "000007_cleanup",
        statements: [
          '-- symmetria: reviewed: restored from the nightly backup\nDROP TABLE "users"',
        ],
      },
    ]),
  ).toMatchObject({ droppedTables: 1, destructive: [expect.any(String)] });
});

test("a reviewed note marks one statement: the one directly below it, or the one that ends on its line", () => {
  // [reviewed statements, lines of the notes reported as marking nothing]
  const marked = (sql: string) => {
    const findings = lintMigrationSQL(sql, "000008_notes");

    return [
      [
        ...new Set(
          findings
            .filter(({ reviewed }) => reviewed !== undefined)
            .map(({ statement }) => statement),
        ),
      ],
      findings.flatMap(({ line }) => (line === undefined ? [] : [line])),
    ];
  };
  const counted = (sql: string) =>
    lintMigrationSQL(sql, "000008_notes")
      .filter(({ reviewed, line }) => reviewed === undefined && !line)
      .map(({ statement, level }) => [statement, level]);

  // At the end of a line the note is for the statement that ends there,
  // never for the one below: the DROP TABLE stays counted.
  const trailing = `ALTER TABLE "users" ADD COLUMN "note" text; -- symmetria: reviewed: nullable column, checked with ops
DROP TABLE "audit_log";
`;

  expect(marked(trailing)).toEqual([[], []]);
  expect(counted(trailing)).toEqual([[2, "destructive"]]);

  for (const [sql, statements, unused] of [
    // Above a statement, on a line of its own, indented or not.
    ["-- symmetria: reviewed: empty\nDROP TABLE a;\nDROP TABLE b;\n", [1], []],
    [
      "DROP TABLE a;\n  -- symmetria: reviewed: empty\n  DROP TABLE b;\n",
      [2],
      [],
    ],
    [
      "--symmetria:reviewed:empty\r\nDROP TABLE a;\r\nDROP TABLE b;\r\n",
      [1],
      [],
    ],
    ["-- symmetria: reviewed: empty\rDROP TABLE a;\rDROP TABLE b;\r", [1], []],
    // At the end of the line its statement ends on, the last one of a file too.
    ["DROP TABLE a; -- symmetria: reviewed: empty\nDROP TABLE b;\n", [1], []],
    ["DROP TABLE a;\nDROP TABLE b; -- symmetria: reviewed: empty", [2], []],
    [
      "DROP TABLE a\n  CASCADE; -- symmetria: reviewed: empty\nDROP TABLE b;\n",
      [1],
      [],
    ],
    [
      "DROP TABLE a; /* why */ -- symmetria: reviewed: empty\nDROP TABLE b;\n",
      [1],
      [],
    ],
    // Never more than one statement: the first of a line below the note,
    // the last of a line before it.
    [
      "-- symmetria: reviewed: both empty\nDROP TABLE a; DROP TABLE b;\n",
      [1],
      [],
    ],
    [
      "DROP TABLE a; DROP TABLE b; -- symmetria: reviewed: empty\nDROP TABLE c;\n",
      [2],
      [],
    ],
    // A statement with several findings, and one whose body holds statements.
    [
      "-- symmetria: reviewed: unused\nALTER TABLE t DROP COLUMN a, DROP COLUMN b;\nDROP TABLE c;\n",
      [1],
      [],
    ],
    [
      "-- symmetria: reviewed: checked\nDO $$ BEGIN DROP TABLE a; DROP TABLE b; END $$;\nDROP TABLE c;\n",
      [1],
      [],
    ],
    // Several notes on one statement, and the comment lines generate writes
    // above a statement, may stand between a note and the statement.
    [
      "-- symmetria: reviewed: empty\n-- symmetria: reviewed: and backed up\nDROP TABLE a;\n",
      [1],
      [],
    ],
    [
      "-- symmetria: reviewed: empty\n-- symmetria: destructive: Column narrows\nALTER TABLE t ALTER COLUMN c TYPE smallint;\n",
      [1],
      [],
    ],
    [
      '-- symmetria: reviewed: no rows yet\n-- Backfill "t"."c" for existing rows before this statement.\nALTER TABLE t ALTER COLUMN c SET NOT NULL;\n',
      [1],
      [],
    ],
    [
      "-- symmetria: reviewed:\n-- symmetria: reviewed: empty\nDROP TABLE a;\n",
      [1],
      [1],
    ],
    // An empty line parts a note from the statement below it.
    ["-- symmetria: reviewed: empty\n\nDROP TABLE a;\n", [], [1]],
    ["-- symmetria: reviewed: empty\n  \t\nDROP TABLE a;\n", [], [1]],
    [
      "-- Migration 7\n-- symmetria: reviewed: the whole file was read\n\nDROP TABLE a;\nDROP TABLE b;\n",
      [],
      [2],
    ],
    [
      "DROP TABLE a;\n\n-- symmetria: reviewed: empty\n\nDROP TABLE b;\n",
      [],
      [3],
    ],
    // So does a comment of any other kind: a statement that was commented
    // out does not hand its note to the next one.
    [
      "-- symmetria: reviewed: old_stuff is empty\n-- DROP TABLE old_stuff;\nDROP TABLE users;\n",
      [],
      [1],
    ],
    [
      "-- symmetria: reviewed: empty\n/* DROP TABLE a; */\nDROP TABLE b;\n",
      [],
      [1],
    ],
    ["-- symmetria: reviewed: empty\n/* why */ DROP TABLE b;\n", [], [1]],
    // A stray `;` and the end of the file hold no statement.
    ["-- symmetria: reviewed: empty\n;\nDROP TABLE a;\n", [], [1]],
    ["DROP TABLE a;\n-- symmetria: reviewed: empty\n", [], [2]],
    [
      "DROP TABLE a;\n; -- symmetria: reviewed: empty\nDROP TABLE b;\n",
      [],
      [2],
    ],
    // Inside a statement a note marks nothing: it would stand for one
    // action and mark them all.
    [
      "ALTER TABLE t\n  DROP COLUMN a,\n-- symmetria: reviewed: b is unused\n  DROP COLUMN b;\nDROP TABLE c;\n",
      [],
      [3],
    ],
    [
      "ALTER TABLE t\n  DROP COLUMN a, -- symmetria: reviewed: a is unused\n  DROP COLUMN b;\n",
      [],
      [2],
    ],
    ["DROP TABLE a -- symmetria: reviewed: empty\n;\nDROP TABLE b;\n", [], [1]],
    ["DROP TABLE a; DROP TABLE b -- symmetria: reviewed: empty\n;\n", [], [1]],
    // A comment that runs over lines ends on another line than the statement.
    [
      "DROP TABLE a; /* one\ntwo */ -- symmetria: reviewed: empty\nDROP TABLE b;\n",
      [],
      [2],
    ],
    // Text that is no comment is no note: a block comment, a string, a
    // quoted name, a dollar body. Another spelling is no note either.
    ["/* symmetria: reviewed: empty */\nDROP TABLE a;\n", [], []],
    ["/*\n-- symmetria: reviewed: empty\n*/\nDROP TABLE a;\n", [], []],
    [
      "INSERT INTO notes (t) VALUES ('\n-- symmetria: reviewed: empty\n');\nDROP TABLE a;\n",
      [],
      [],
    ],
    ['DROP TABLE "\n-- symmetria: reviewed: empty\n";\n', [], []],
    [
      "DO $$\n-- symmetria: reviewed: empty\nBEGIN DROP TABLE a; END $$;\nDROP TABLE b;\n",
      [],
      [],
    ],
    ["-- Symmetria: Reviewed: empty\nDROP TABLE a;\n", [], []],
    // A note on a statement lint finds nothing in marks nothing, and does
    // not reach the next statement.
    [
      "-- symmetria: reviewed: fine\nCOMMENT ON TABLE a IS 'x';\nDROP TABLE a;\n",
      [],
      [],
    ],
  ] as const) {
    expect([sql, ...marked(sql)]).toEqual([sql, [...statements], [...unused]]);
  }

  // Several reasons on one statement are all kept.
  expect(
    lintMigrationSQL(
      "-- symmetria: reviewed: empty\nDROP TABLE a; -- symmetria: reviewed: and backed up\n",
    )[0]!.reviewed,
  ).toBe("empty; and backed up");
  // A note that marks nothing is a finding of its own, which says where to
  // write it.
  expect(
    lintMigrationSQL(
      "DROP TABLE a;\n\n-- symmetria: reviewed: empty\n\nDROP TABLE b;\n",
      "000008_notes",
    ).at(-1),
  ).toEqual({
    level: "caution",
    table: "000008_notes",
    migration: "000008_notes",
    statement: 0,
    line: 3,
    message:
      'Line 3: the note "-- symmetria: reviewed: empty" belongs to no statement, so it marks nothing.',
    advice:
      "Write it on a line of its own directly above the statement it is for, with no empty line and no other comment between them, or at the end of the line that statement ends on. A note marks one whole statement.",
  });

  // The notes generate writes keep their place too: one at the end of a
  // line is not read for the statement below it.
  expect(
    lintMigrationSQL(
      "ALTER TABLE users ADD COLUMN x int; -- symmetria: caution: nothing to see\nDROP INDEX important_idx;\n",
    ).map(({ statement, level }) => [statement, level]),
  ).toEqual([[2, "destructive"]]);
  expect(
    lintMigrationSQL(
      '-- symmetria: caution: Index "old_idx" is no longer declared\nDROP INDEX old_idx;\n\n-- symmetria: destructive: Column "c" narrows\n\nALTER TABLE t ALTER COLUMN c TYPE smallint;\n',
    ).map(({ statement, level }) => [statement, level]),
  ).toEqual([
    [2, "destructive"],
    [1, "caution"],
    [2, "caution"],
  ]);

  // A caution note lowers a rating, so it counts where a reviewed note
  // does and nowhere else: directly above its statement (as generate writes
  // it) or at the end of the statement's line. Left above a statement that
  // was commented out, above an empty line or inside the statement, it
  // lowers nothing. A destructive note raises a rating and keeps counting.
  const note = '-- symmetria: caution: Index "old_idx" is no longer declared';

  for (const [sql, level] of [
    [`${note}\nDROP INDEX "old_idx";\n`, "caution"],
    [`-- Dropped on purpose.\n${note}\nDROP INDEX "old_idx";\n`, "caution"],
    [`DROP INDEX "old_idx"; ${note}\n`, "caution"],
    [
      `${note}\n-- DROP INDEX "old_idx";\nDROP INDEX "other_idx";\n`,
      "destructive",
    ],
    [
      `${note}\n/* DROP INDEX "old_idx"; */\nDROP INDEX "other_idx";\n`,
      "destructive",
    ],
    [`${note}\n\nDROP INDEX "other_idx";\n`, "destructive"],
    [`DROP INDEX\n${note}\n"other_idx";\n`, "destructive"],
  ] as const) {
    expect([
      sql,
      lintMigrationSQL(sql).map(({ level: found }) => found),
    ]).toEqual([sql, [level]]);
  }
});

test("the lint output the reference shows for a reviewed migration is what lint prints for it", async () => {
  const reference = await readFile("docs/reference.md", "utf8");
  const section = reference.slice(
    reference.indexOf("**Reviewed statements.**"),
    reference.indexOf("**Checks that can block writes.**"),
  );
  const blocks = [...section.matchAll(/```(sql|text)\n([\s\S]*?)```\n/g)].map(
    ([, language, body]) => [language, body] as const,
  );
  const output = (sql: string) => {
    const findings = lintMigrationSQL(sql, "000005_add_locale");

    return `${formatLintFindings(findings.filter(({ reviewed }) => reviewed === undefined))}${formatReviewedFindings(findings.filter(({ reviewed }) => reviewed !== undefined))}\n`;
  };

  // The sample migration and its output, then the report of a note that
  // marks nothing.
  expect(blocks.map(([language]) => language)).toEqual(["sql", "text", "text"]);
  expect(output(blocks[0]![1]!)).toBe(blocks[1]![1]!);
  expect(
    output(
      'ALTER TABLE "users" ADD COLUMN "locale" text;\n\n-- symmetria: reviewed: the table is empty until the launch\n\nALTER TABLE "users" ALTER COLUMN "locale" SET NOT NULL;\n',
    ),
  ).toEndWith(blocks[2]![1]!);
});

test("a statement's text keeps the comment at the end of its line, and the next statement does not get it", () => {
  const { statements, unplaced } = parseMigrationScript(
    "-- above a\nDROP TABLE a; -- after a\n\n-- loose\n\n-- above b\nDROP TABLE b -- inside b\n;\n-- at the end\n",
  );

  expect(statements.map(({ sql }) => sql)).toEqual([
    "-- after a\n-- above a\nDROP TABLE a",
    "-- loose\n\n-- above b\nDROP TABLE b -- inside b",
  ]);
  expect(statements.map(({ notes }) => notes.map(({ text }) => text))).toEqual([
    ["-- above a", "-- after a"],
    ["-- above b"],
  ]);
  expect(statements.map(({ lineComments }) => lineComments)).toEqual([
    ["-- above a", "-- after a"],
    ["-- loose", "-- above b"],
  ]);
  expect(unplaced.map(({ text }) => text)).toEqual([
    "-- loose",
    "-- inside b",
    "-- at the end",
  ]);
  // Split and joined again, a script means what it meant.
  expect(
    lintMigrationSQL(statements.map(({ sql }) => `${sql};`).join("\n")).map(
      ({ statement, level }) => [statement, level],
    ),
  ).toEqual([
    [1, "destructive"],
    [2, "destructive"],
  ]);
});

test("SQL lint reviews statements whose table or column is called rename", () => {
  const findings = lintMigrationSQL(`
    ALTER TABLE "posts" ADD COLUMN rename text NOT NULL;
    ALTER TABLE rename DROP COLUMN "title";
    ALTER TABLE rename ALTER COLUMN "views" SET NOT NULL;
    ALTER INDEX rename SET TABLESPACE fast;
    ALTER TABLE rename RENAME TO "renamed";
    ALTER TABLE "posts" RENAME COLUMN rename TO "drop";
    ALTER TYPE "posts_state_enum" RENAME VALUE 'draft' TO 'rename';
    ALTER INDEX IF EXISTS rename RENAME TO "posts_rename_idx";
  `);
  expect(findings.map((finding) => [finding.statement, finding.level])).toEqual(
    [
      [1, "blocking"],
      [2, "destructive"],
      [3, "blocking"],
      [4, "caution"],
    ],
  );
});

test("SQL lint sees anonymous table constraints, including those added next to a column", () => {
  const findings = lintMigrationSQL(`
    ALTER TABLE "posts" ADD PRIMARY KEY ("id");
    ALTER TABLE "posts" ADD UNIQUE ("slug");
    ALTER TABLE "posts" ADD COLUMN "kind" text, ADD CONSTRAINT "posts_kind_key" UNIQUE ("kind");
    ALTER TABLE "posts" ADD CHECK ("views" IS NOT NULL);
    ALTER TABLE "posts" ADD COLUMN "author_id" integer, ADD FOREIGN KEY ("author_id") REFERENCES "users" ("id");
    ALTER TABLE "posts" ADD CONSTRAINT "posts_pkey" PRIMARY KEY USING INDEX "posts_id_idx";
  `);
  // A column added without a default holds only NULL, which a UNIQUE key
  // and a foreign key accept (statements 3 and 5).
  expect(findings.map((finding) => [finding.statement, finding.level])).toEqual(
    [
      [1, "blocking"],
      [2, "blocking"],
      [3, "caution"],
      [4, "blocking"],
      [5, "caution"],
      [6, "caution"],
    ],
  );
});
