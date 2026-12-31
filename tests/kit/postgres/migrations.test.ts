import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  junction,
  schema,
  table,
  int,
  text,
  varchar,
  bigint,
  bool,
  jsonb,
  doublePrecision,
  real,
  interval,
  time,
  timestamp,
  timestamptz,
  date,
  oneOf,
  one,
  index,
  sql,
  bytea,
} from "../../../packages/runtime/src";
import {
  postgres,
  testStringMode,
  transactionPooling,
} from "../../support/postgres";
import {
  createSchemaSQL,
  detectDrift,
  diffSchemas,
  emptySnapshot,
  formatDriftFindings,
  generateMigration,
  loadMigrationState,
  migrationSnapshot,
  migrator,
  squashMigrations,
  verifyMigrations,
  type DriftFinding,
} from "../../../packages/kit/src";
import { migrationDirectory } from "../../support/directories";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("PostgreSQL migrations", () => {
  const namespace = `symmetria_migrate_${crypto.randomUUID().replaceAll("-", "")}`;
  // Migrations run in a session, whose connection is closed afterwards: every
  // connection gets the search_path from the URL rather than from a SET. The
  // second connection answers the migrator's transaction-pooling check.
  const address = new URL(databaseUrl ?? "postgres://localhost/postgres");
  address.searchParams.set("options", `-c search_path=${namespace}`);
  const driver = postgres({ url: address.toString(), max: 2 });
  const secondDriver = postgres({ url: address.toString(), max: 2 });
  let directory: string;

  const execute = async (statement: string, parameters: unknown[] = []) => {
    const result = await driver.execute({ sql: statement, parameters });

    return Array.isArray(result) ? result : result.rows;
  };

  const runner = () =>
    migrator({
      driver,
      directory,
      metadataSchema: namespace,
      verificationDatabaseUrl: databaseUrl!,
    });

  const runCli = async (config: string, ...argumentsList: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        resolve("packages/kit/src/cli/index.ts"),
        ...argumentsList,
        "--config",
        config,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return { stdout, stderr, exitCode };
  };

  const catalog = async () => ({
    columns: await execute(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default, is_identity
      FROM information_schema.columns WHERE table_schema = $1 AND table_name <> '_symmetria_migrations' ORDER BY table_name, column_name`,
      [namespace],
    ),
    constraints: await execute(
      `SELECT relation.relname, constraint_definition.conname, pg_get_constraintdef(constraint_definition.oid) AS definition
      FROM pg_constraint constraint_definition JOIN pg_class relation ON relation.oid = constraint_definition.conrelid
      JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname <> '_symmetria_migrations'
      ORDER BY relation.relname, constraint_definition.conname`,
      [namespace],
    ),
    indexes: await execute(
      "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename <> '_symmetria_migrations' ORDER BY tablename, indexname",
      [namespace],
    ),
    enumerations: await execute(
      `SELECT type.typname, enumeration.enumlabel, enumeration.enumsortorder FROM pg_type type
      JOIN pg_enum enumeration ON enumeration.enumtypid = type.oid JOIN pg_namespace namespace ON namespace.oid = type.typnamespace
      WHERE namespace.nspname = $1 ORDER BY type.typname, enumeration.enumsortorder`,
      [namespace],
    ),
  });

  beforeEach(async () => {
    directory = await migrationDirectory();
    await execute(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    await execute(`CREATE SCHEMA "${namespace}"`);
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  afterAll(async () => {
    try {
      await execute(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    } finally {
      await Promise.all([driver.close(), secondDriver.close()]);
    }
  });

  test("generated migrations preserve PostgreSQL default values across upgrades", async () => {
    const version = (changed: boolean) =>
      schema({
        events: {
          id: int.auto,
          wait: interval.default(changed ? "24 hours" : "1 day"),
          doc: jsonb().default(
            changed
              ? sql`'{"n":9007199254740993}'::jsonb`
              : sql`'{"n":9007199254740992}'::jsonb`,
          ),
          at: timestamptz.default(
            changed
              ? sql`'2026-01-01 12:00:00.123999+00'::timestamptz`
              : sql`'2026-01-01 12:00:00.123001+00'::timestamptz`,
          ),
          wall: timestamp.default(
            changed
              ? sql`'2026-01-01 10:00:00+00'::timestamp`
              : sql`'2026-01-01 12:00:00+02'::timestamp`,
          ),
          labels: text.array.default(changed ? sql`'{ a }'::text[]` : ["a"]),
        },
      }).$snapshot();
    for (const [name, changed] of [
      ["initial", false],
      ["changed", true],
    ] as const) {
      const migration = await generateMigration({
        directory,
        name,
        snapshot: version(changed),
      });
      expect(migration).not.toBeNull();
      await runner().migrate();
    }
    const result = await execute(`INSERT INTO events DEFAULT VALUES RETURNING
      extract(day FROM wait) = 0 AND extract(hour FROM wait) = 24 AS elapsed,
      doc->>'n' AS n, at = TIMESTAMPTZ '2026-01-01 12:00:00.123999+00' AS micros,
      wall = TIMESTAMP '2026-01-01 10:00' AS wall, labels[1] AS label`);
    expect(result).toEqual([
      {
        elapsed: true,
        n: "9007199254740993",
        micros: true,
        wall: true,
        label: "\u00a0a\u00a0",
      },
    ]);
  });

  test("floating defaults preserve signed zero, NaN and both infinities", async () => {
    const columns = (kind: typeof real | typeof doublePrecision) => ({
      zero: kind.default(-0),
      nan: kind.default(NaN),
      pos: kind.default(Infinity),
      neg: kind.default(-Infinity),
    });
    const model = schema({
      single: { id: int.auto, ...columns(real) },
      dbl: { id: int.auto, ...columns(doublePrecision) },
    });
    for (const query of createSchemaSQL(model.$snapshot()))
      await driver.execute(query);
    for (const [name, bits] of [
      ["single", 4],
      ["dbl", 8],
    ] as const) {
      expect(
        await execute(
          `INSERT INTO ${name} DEFAULT VALUES RETURNING encode(float${bits}send(zero),'hex') AS zero,nan::text,pos::text,neg::text`,
        ),
      ).toEqual([
        {
          zero: "80" + "00".repeat(bits - 1),
          nan: "NaN",
          pos: "Infinity",
          neg: "-Infinity",
        },
      ]);
    }
  });

  test("a default changed into a value that only reads alike gets its migration", async () => {
    const version = (changed: boolean) =>
      schema({
        jobs: {
          id: int.auto,
          // PostgreSQL reads a number before a clock time as days: one day,
          // then one second.
          wait: interval.default(changed ? "0:00:01" : "1 0:00:00"),
          // White space after a quoted element is no element: two tags, then
          // three.
          tags: text.array.default(
            changed ? ["a", "", "b"] : sql`'{"a" ,"b"}'::text[]`,
          ),
          // The zero of a float has a sign, in an array too.
          ratios: real.array.default(changed ? [-0, 1.5] : [0, 1.5]),
          wide: doublePrecision.array.default(changed ? [-0] : [0]),
        },
      }).$snapshot();
    const fresh = () =>
      execute(`INSERT INTO jobs DEFAULT VALUES RETURNING wait::text AS wait,
        to_jsonb(tags)::text AS tags, encode(float4send(ratios[1]), 'hex') AS ratio,
        encode(float8send(wide[1]), 'hex') AS wide`);

    await generateMigration({
      directory,
      name: "initial",
      snapshot: version(false),
    });
    await runner().migrate();
    expect(await fresh()).toEqual([
      {
        wait: "1 day",
        tags: '["a", "b"]',
        ratio: "00000000",
        wide: "0000000000000000",
      },
    ]);

    const migration = await generateMigration({
      directory,
      name: "changed",
      snapshot: version(true),
    });

    expect(migration?.up.match(/SET DEFAULT/g)).toHaveLength(4);
    await runner().migrate();
    expect(await fresh()).toEqual([
      {
        wait: "00:00:01",
        tags: '["a", "", "b"]',
        ratio: "80000000",
        wide: "8000000000000000",
      },
    ]);
    expect(
      await detectDrift({
        execute: driver.execute,
        snapshot: version(true),
        metadataSchema: namespace,
      }),
    ).toEqual([]);
    expect(
      await generateMigration({
        directory,
        name: "again",
        snapshot: version(true),
      }),
    ).toBeNull();
  });

  test("Date defaults match explicit timestamps outside UTC, including BC dates", async () => {
    const modern = new Date("2024-02-01T00:00:00.123Z");
    const ancient = new Date("0000-01-01T00:00:00.000Z");
    const model = schema({
      events: {
        id: int.auto,
        wall: timestamp(3).default(modern),
        instant: timestamptz.default(ancient),
      },
    });
    await driver.transaction!(async (tx) => {
      await tx.execute({
        sql: "SET LOCAL TIME ZONE 'America/New_York'",
        parameters: [],
      });
      for (const query of createSchemaSQL(model.$snapshot())) {
        await tx.execute(query);
      }
      const result = await tx.execute({
        sql: `INSERT INTO events DEFAULT VALUES RETURNING
          wall = TIMESTAMP '2024-02-01 00:00:00.123' AS wall,
          instant = TIMESTAMPTZ '0001-01-01 00:00:00+00 BC' AS instant`,
        parameters: [],
      });
      expect(Array.isArray(result) ? result : result.rows).toEqual([
        { wall: true, instant: true },
      ]);
    });
  });

  test("generated DDL supports defaults, enums, composite keys, cyclic and self foreign keys", async () => {
    const model = schema(
      {
        users: ({ teams }) => ({
          id: int.auto,
          email: text.unique,
          status: oneOf("active", "disabled").default("active"),
          team: teams.nullable,
          balance: bigint.default(9007199254740993n),
          settings: jsonb<{ theme: string }>().default({ theme: "dark" }),
          createdAt: timestamptz.default(new Date("2026-01-01T00:00:00Z")),
          tags: text.array.default([]),
          labels: text.array.default(['a "b"', "c\\d", "e'f"]),
          preferences: jsonb({
            "~standard": {
              version: 1,
              vendor: "test",
              validate: (value: unknown) => ({ value }),
            },
          }).default({ digest: "weekly" }),
        }),
        teams: ({ users }) => ({ id: int.auto, owner: users.nullable }),
        tags: { id: int.auto, name: text },
        userTags: ({ users, tags }) => junction({ user: users, tag: tags }),
        categories: ({ categories }) => ({
          id: int.auto,
          parent: categories.nullable.inverse("children"),
        }),
      },
      {
        driver,
        indexes: ({ users }) => ({
          byStatus: index(users.status),
          emailLower: index(sql<string>`lower(${users.email})`).unique,
        }),
      },
    );
    await driver.transaction!(async (transaction) => {
      for (const query of createSchemaSQL(model.$snapshot())) {
        await transaction.execute(query);
      }
    });
    const rows = await model.users
      .insert({ email: "Ada" })
      .returning((users) => [
        users.id,
        users.status,
        users.balance,
        users.settings,
        users.createdAt,
        users.tags,
        users.labels,
        users.preferences,
      ])
      .execute();
    expect(rows).toEqual({
      id: 1,
      status: "active",
      balance: 9007199254740993n,
      settings: { theme: "dark" },
      createdAt: new Date("2026-01-01T00:00:00Z"),
      tags: [],
      labels: ['a "b"', "c\\d", "e'f"],
      preferences: { digest: "weekly" },
    });
    await expect(
      model.users.insert({ email: "ada" }).execute(),
    ).rejects.toThrow();
    await model.tags.insert({ name: "sql" }).execute();
    await model.userTags.insert({ userId: 1, tagId: 1 }).execute();
    await expect(
      model.userTags.insert({ userId: 1, tagId: 1 }).execute(),
    ).rejects.toThrow();
    await expect(
      model.categories.insert({ parentId: 999 }).execute(),
    ).rejects.toThrow();
    await model.categories.insert({}).execute();
    await model.categories.insert({ parentId: 2 }).execute();
    await driver.transaction!(async (transaction) => {
      for (const sql of diffSchemas(model.$snapshot(), emptySnapshot()).up) {
        await transaction.execute({ sql, parameters: [] });
      }
    });
    expect((await catalog()).columns).toEqual([]);
  });

  test("renames and enum rebuilds recreate only the indexes and keys that depend on them", async () => {
    const before = schema({
      users: table({
        id: int.auto,
        email: text.unique,
        title: text.nullable,
        managerId: int.nullable,
      }).indexes((users) => ({
        byManager: index(users.managerId).where(users.managerId.isNot(null)),
        byTitle: index(users.title),
      })),
      tasks: ({ users }) =>
        table({
          id: int.auto,
          owner: users,
          slug: text,
          status: oneOf("todo", "done", "blocked"),
        }).indexes((tasks) => ({
          bySlug: index(tasks.slug).unique,
          byStatus: index(tasks.status),
        })),
      comments: ({ tasks }) => ({ id: int.auto, task: tasks }),
    }).$snapshot();
    const after = schema({
      users: table({
        id: int.auto,
        email: text.unique,
        jobTitle: text.nullable,
        managerId: int.nullable,
      }).indexes((users) => ({
        byManager: index(users.managerId).where(users.managerId.isNot(null)),
        byTitle: index(users.jobTitle),
      })),
      tasks: ({ users }) =>
        table({
          id: int.auto,
          owner: users,
          slug: text,
          status: oneOf("todo", "done"),
        }).indexes((tasks) => ({
          bySlug: index(tasks.slug).unique,
          byStatus: index(tasks.status),
        })),
      comments: ({ tasks }) => ({ id: int.auto, task: tasks }),
    }).$snapshot();

    const objects = async () =>
      Object.fromEntries(
        (
          await execute(
            `SELECT relname AS name, oid::text AS oid FROM pg_class
            WHERE relnamespace = $1::regnamespace AND relkind = 'i'
            UNION ALL SELECT conname, oid::text FROM pg_constraint
            WHERE connamespace = $1::regnamespace AND contype = 'f'`,
            [namespace],
          )
        ).map((row) => [String(row.name), String(row.oid)]),
      );

    await driver.transaction!(async (transaction) => {
      for (const query of createSchemaSQL(before)) {
        await transaction.execute(query);
      }
    });
    await execute(
      "INSERT INTO users (email, title) VALUES ('ada', 'Engineer') RETURNING id",
    );
    await execute(
      "INSERT INTO tasks (owner_id, slug, status) VALUES (1, 'a', 'done')",
    );
    await execute("INSERT INTO comments (task_id) VALUES (1)");
    const original = await catalog();
    const initial = await objects();
    const plan = diffSchemas(before, after, {
      renames: { columns: { users: { title: "job_title" } } },
    });
    expect(
      plan.up.filter((sql) => /^(DROP|CREATE).*INDEX|FOREIGN KEY/.test(sql)),
    ).toEqual([
      'DROP INDEX "tasks_by_status_idx"',
      'CREATE INDEX "tasks_by_status_idx" ON "tasks" USING btree ("status")',
    ]);

    const apply = (statements: readonly string[]) =>
      driver.transaction!(async (transaction) => {
        for (const sql of statements) {
          await transaction.execute({ sql, parameters: [] });
        }
      });

    await apply(plan.up);
    const upgraded = await objects();

    for (const name of [
      "users_by_manager_idx",
      "users_by_title_idx",
      "users_email_key",
      "tasks_by_slug_idx",
      "comments_task_id_fkey",
      "tasks_owner_id_fkey",
    ]) {
      expect(upgraded[name]).toBe(initial[name]);
    }

    expect(upgraded.tasks_by_status_idx).not.toBe(initial.tasks_by_status_idx);
    expect(
      await detectDrift({
        execute: (query) => driver.execute(query),
        snapshot: migrationSnapshot(after),
        metadataSchema: namespace,
      }),
    ).toEqual([]);
    expect(
      await execute(
        "SELECT job_title, status::text AS status FROM users, tasks",
      ),
    ).toEqual([{ job_title: "Engineer", status: "done" }]);
    await apply(plan.down);
    expect(await catalog()).toEqual(original);
  });

  test("generate -> migrate -> rename/type/index changes -> rollback restores the catalog and retained data", async () => {
    const first = schema(
      {
        accounts: {
          id: int.auto,
          email: text.unique,
          state: oneOf("active", "disabled").default("active"),
          score: int.default(1),
        },
        posts: ({ accounts }) => ({
          id: int.auto,
          account: accounts,
          title: text,
          legacy: text.nullable,
        }),
      },
      {
        driver,
        indexes: ({ accounts, posts }) => ({
          accountsByState: index(accounts.state),
          postsByAccount: index(posts.accountId).include(posts.title),
        }),
      },
    );
    const initial = await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    });
    expect((await runner().status())[0]?.status).toBe("pending");
    expect(await runner().migrate()).toEqual([initial!.id]);
    await first.accounts.insert({ email: "Ada" }).execute();
    await first.posts
      .insert({ accountId: 1, title: "SQL first", legacy: "old data" })
      .execute();
    const baseline = await catalog();
    const second = schema(
      {
        members: {
          id: int.auto,
          address: text.unique,
          state: oneOf("active", "disabled", "paused").default("paused"),
          score: bigint.default(1n),
        },
        posts: ({ members }) => ({
          id: int.auto,
          account: members,
          title: varchar(80),
          published: bool.default(false),
        }),
      },
      {
        driver,
        indexes: ({ members, posts }) => ({
          accountsByState: index(members.state),
          postsByAccount: index(posts.accountId, posts.title.descending),
        }),
      },
    );
    const changed = await generateMigration({
      directory,
      name: "members",
      allowDestructive: true,
      snapshot: second.$snapshot(),
      renames: {
        tables: { accounts: "members" },
        columns: { members: { email: "address" } },
      },
    });
    expect(await runner().migrate()).toEqual([changed!.id]);
    expect(
      await second
        .members((members) => ({
          address: members.address,
          state: members.state,
          score: members.score,
        }))
        .execute(),
    ).toEqual([{ address: "Ada", state: "active", score: 1n }]);
    expect(
      await second
        .posts((posts) => ({
          id: posts.id,
          title: posts.title,
          published: posts.published,
          accountId: posts.accountId,
          account: posts.account((account) => ({
            id: account.id,
            address: account.address,
            state: account.state,
            score: account.score,
          })),
        }))
        .execute(),
    ).toMatchObject([
      { title: "SQL first", published: false, account: { address: "Ada" } },
    ]);
    expect(
      await second.members
        .insert({ address: "New" })
        .returning((members) => [members.state])
        .execute(),
    ).toEqual({ state: "paused" });
    await second.members
      .delete()
      .where((members) => members.address.is("New"))
      .execute();
    expect(await runner().rollback()).toEqual([changed!.id]);
    expect(await catalog()).toEqual(baseline);
    expect(await execute("SELECT email, score FROM accounts")).toEqual([
      { email: "Ada", score: 1 },
    ]);
    expect(await execute("SELECT title, legacy FROM posts")).toEqual([
      { title: "SQL first", legacy: null },
    ]);
    expect(await runner().migrate()).toEqual([changed!.id]);
    expect(await runner().rollback({ steps: 2 })).toEqual([
      changed!.id,
      initial!.id,
    ]);
    expect((await catalog()).columns).toEqual([]);
    expect((await runner().status()).map((entry) => entry.status)).toEqual([
      "pending",
      "pending",
    ]);
  });

  test("fluent table indexes are generated, enforce partial uniqueness and roll back independently", async () => {
    const records = table({
      id: int.auto,
      email: text,
      active: bool.default(true),
    });
    const initial = schema({ records }, { driver });
    await generateMigration({
      directory,
      name: "initial",
      snapshot: initial.$snapshot(),
    });
    await runner().migrate();
    await initial.records.insert({ email: "Ada" }).execute();
    const indexed = schema(
      {
        records: records.indexes((records) => ({
          activeEmail: index(sql<string>`lower(${records.email})`).unique.where(
            records.active.is(true),
          ),
          byActivity: index(records.active, records.id.descending).include(
            records.email,
          ),
        })),
      },
      { driver },
    );
    const migration = await generateMigration({
      directory,
      name: "indexes",
      snapshot: indexed.$snapshot(),
    });
    expect(migration?.up).toContain(
      'CREATE UNIQUE INDEX "records_active_email_idx"',
    );
    await runner().migrate();
    expect((await catalog()).indexes.map((row) => row.indexname)).toContain(
      "records_by_activity_idx",
    );
    await expect(
      indexed.records.insert({ email: "ada" }).execute(),
    ).rejects.toThrow();
    await indexed.records.insert({ email: "ada", active: false }).execute();
    expect(await runner().rollback()).toEqual([migration!.id]);
    expect((await catalog()).indexes.map((row) => row.indexname)).toEqual([
      "records_pkey",
    ]);
    await initial.records.insert({ email: "ada" }).execute();
    expect(
      await execute("SELECT email, active FROM records ORDER BY id"),
    ).toEqual([
      { email: "Ada", active: true },
      { email: "ada", active: false },
      { email: "ada", active: true },
    ]);
  });

  for (const online of [false, true]) {
    // --online builds indexes outside a transaction, which a pooler in
    // transaction mode cannot carry: the migrator refuses it there.
    test.skipIf(online && transactionPooling)(
      `the reference and junction indexes of an earlier release are replaced with data in place, the wider index first, and back${online ? " (--online)" : ""}`,
      async () => {
        // `earlier` declares what releases before the index rules created by
        // themselves: an index of its own for a reference that a declared index
        // leads with, and a junction index on the second key alone. Declaring
        // them is also how a project keeps them.
        const declare = (earlier: boolean) =>
          schema(
            {
              users: { id: int.auto, name: text },
              tags: { id: int.auto, label: text },
              posts: ({ users }) =>
                table({
                  id: int.auto,
                  author: one(users),
                  title: text,
                  published: bool.default(false),
                }).indexes((posts) => ({
                  ...(earlier ? { authorId: index(posts.authorId) } : {}),
                  latest: index(
                    posts.authorId,
                    posts.published,
                    posts.id.descending,
                  ),
                })),
              postTags: ({ posts, tags }) =>
                junction({
                  post: posts.onDelete.cascade,
                  tag: tags.onDelete.cascade,
                }).indexes((link) => ({
                  ...(earlier ? { tagId: index(link.tagId) } : {}),
                })),
            },
            { driver },
          );
        const before = declare(true);
        const after = declare(false);
        const indexes = async () =>
          (await catalog()).indexes
            .filter((row) => !String(row.indexname).endsWith("_pkey"))
            .map((row) =>
              String(row.indexdef).replace(
                / ON \S+\.(\S+) USING btree /,
                " ON $1 ",
              ),
            );
        const earlierIndexes = [
          "CREATE INDEX post_tags_tag_id_idx ON post_tags (tag_id)",
          "CREATE INDEX posts_author_id_idx ON posts (author_id)",
          "CREATE INDEX posts_latest_idx ON posts (author_id, published, id DESC)",
        ];
        const currentIndexes = [
          "CREATE INDEX post_tags_tag_id_post_id_idx ON post_tags (tag_id, post_id)",
          "CREATE INDEX posts_latest_idx ON posts (author_id, published, id DESC)",
        ];
        const drift = (model: typeof before) =>
          detectDrift({
            execute: driver.execute,
            snapshot: model.$snapshot(),
            schemaName: namespace,
            metadataSchema: namespace,
          });
        const rows = async () =>
          (
            await execute(
              "SELECT (SELECT count(*)::int FROM posts) AS posts, (SELECT count(*)::int FROM post_tags) AS links",
            )
          )[0];

        await generateMigration({
          directory,
          name: "initial",
          snapshot: before.$snapshot(),
        });
        await runner().migrate();
        expect(await indexes()).toEqual(earlierIndexes);
        await execute(
          "INSERT INTO users (name) SELECT 'user ' || n FROM generate_series(1, 40) n",
        );
        await execute(
          "INSERT INTO tags (label) SELECT 'tag ' || n FROM generate_series(1, 25) n",
        );
        await execute(
          "INSERT INTO posts (author_id, title, published) SELECT 1 + n % 40, 'post ' || n, n % 3 = 0 FROM generate_series(1, 2000) n",
        );
        await execute(
          "INSERT INTO post_tags (post_id, tag_id) SELECT post.id, tag.id FROM posts post JOIN tags tag ON (post.id + tag.id) % 5 = 0",
        );
        const held = await rows();

        // No --allow-destructive: nothing here loses data.
        const upgrade = (await generateMigration({
          directory,
          name: "indexes",
          snapshot: after.$snapshot(),
          ...(online ? { online: true } : {}),
        }))!;
        // With --online every index statement is CONCURRENTLY, in the same
        // order, and commits by itself.
        const statements = (text: string) => {
          const lines = text
            .split("\n")
            .filter((line) =>
              /^(?:CREATE|DROP|--\s*symmetria: caution)/.test(line),
            );

          expect(
            lines
              .filter((line) => /^(?:CREATE|DROP)/.test(line))
              .map((line) => / INDEX CONCURRENTLY /.test(line)),
          ).toEqual(
            lines
              .filter((line) => /^(?:CREATE|DROP)/.test(line))
              .map(() => online),
          );

          return lines.map((line) =>
            line.replace(" INDEX CONCURRENTLY ", " INDEX "),
          );
        };

        expect(statements(upgrade.up)).toEqual([
          '-- symmetria: caution: index "posts_author_id_idx" is no longer declared; dropping it loses no data, and lookups that used it use index "posts_latest_idx", which starts with the same column.',
          'DROP INDEX "posts_author_id_idx";',
          // The index on both keys is built before the one it replaces goes.
          'CREATE INDEX "post_tags_tag_id_post_id_idx" ON "post_tags" USING btree ("tag_id", "post_id");',
          '-- symmetria: caution: index "post_tags_tag_id_idx" is no longer declared; dropping it loses no data, and lookups that used it use index "post_tags_tag_id_post_id_idx", which starts with the same column.',
          'DROP INDEX "post_tags_tag_id_idx";',
        ]);
        expect(statements(upgrade.down)).toEqual([
          'CREATE INDEX "post_tags_tag_id_idx" ON "post_tags" USING btree ("tag_id");',
          'CREATE INDEX "posts_author_id_idx" ON "posts" USING btree ("author_id");',
          '-- symmetria: caution: index "post_tags_tag_id_post_id_idx" is no longer declared; dropping it loses no data, but queries that used it can get slower.',
          'DROP INDEX "post_tags_tag_id_post_id_idx";',
        ]);

        // Before it runs, drift against the schema names the indexes and says
        // what replaces them.
        expect(
          (await drift(after)).map(({ kind, expected, actual, note }) => [
            kind,
            expected ?? actual,
            note,
          ]),
        ).toEqual([
          [
            "missing-index",
            "post_tags_tag_id_post_id_idx",
            'the database has index "post_tags_tag_id_idx", on "tag_id" alone, where the schema declares this one; build this one, then drop that one.',
          ],
          [
            "extra-index",
            "post_tags_tag_id_idx",
            'the schema declares no index on "tag_id" alone: lookups by it use index "post_tags_tag_id_post_id_idx", which starts with the same column; earlier releases of symmetria created this index as well. Drop it (DROP INDEX "post_tags_tag_id_idx"), or keep it by declaring it: .indexes() on the table, or the indexes option of schema().',
          ],
          [
            "extra-index",
            "posts_author_id_idx",
            'the schema declares no index on "author_id" alone: lookups by it use index "posts_latest_idx", which starts with the same column; earlier releases of symmetria created this index as well. Drop it (DROP INDEX "posts_author_id_idx"), or keep it by declaring it: .indexes() on the table, or the indexes option of schema().',
          ],
        ]);

        // Replayed from nothing on a scratch database, the chain installs,
        // upgrades, rolls back and reapplies to the same indexes.
        expect(
          await verifyMigrations({ directory, url: databaseUrl! }),
        ).toMatchObject({ verified: true });
        expect(formatDriftFindings(await drift(after))).toContain(
          'extra-index           "posts" (expected nothing, found posts_author_id_idx)\n  the schema declares no index on "author_id" alone: lookups by it use index "posts_latest_idx", which starts with the same column;',
        );

        expect(await runner().migrate()).toEqual([upgrade.id]);
        expect(await indexes()).toEqual(currentIndexes);
        expect(await drift(after)).toEqual([]);
        expect(await rows()).toEqual(held);
        // A label's links in post order, and their count, come from the new index.
        await execute("ANALYZE post_tags");
        const plan = (
          await execute(
            "EXPLAIN SELECT post_id FROM post_tags WHERE tag_id = 7 ORDER BY post_id LIMIT 10",
          )
        )
          .map((row) => Object.values(row)[0])
          .join("\n");

        expect(plan).toContain("post_tags_tag_id_post_id_idx");
        expect(plan).not.toContain("Sort");

        expect(await runner().rollback()).toEqual([upgrade.id]);
        expect(await indexes()).toEqual(earlierIndexes);
        expect(await drift(before)).toEqual([]);
        expect(await rows()).toEqual(held);
      },
    );
  }

  test("same-name enum replacement applies new defaults atomically and narrowing failure rolls back cleanly", async () => {
    const first = schema(
      { records: { id: int.auto, status: oneOf("draft").default("draft") } },
      { driver },
    );
    await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    });
    await runner().migrate();
    await first.records.insert({}).execute();
    const second = schema(
      {
        records: {
          id: int.auto,
          status: oneOf("draft", "archived").default("archived"),
        },
      },
      { driver },
    );
    await generateMigration({
      directory,
      name: "archive",
      snapshot: second.$snapshot(),
    });
    await runner().migrate();
    expect(
      await second.records
        .insert({})
        .returning((records) => [records.status])
        .execute(),
    ).toEqual({ status: "archived" });
    const baseline = await catalog();
    await expect(runner().rollback()).rejects.toThrow(/failed \(down,/);
    expect(await catalog()).toEqual(baseline);
    expect((await runner().status()).map((entry) => entry.status)).toEqual([
      "applied",
      "applied",
    ]);
    await second.records
      .delete()
      .where((records) => records.status.is("archived"))
      .execute();
    await runner().rollback();
    expect(await execute("SELECT status FROM records")).toEqual([
      { status: "draft" },
    ]);
  });

  test("a text column turned into an enum in the migration that adds a label converts rows that hold it", async () => {
    const state = (...labels: [string, ...string[]]) =>
      oneOf(...labels).typeName("State");
    const shared = state("draft", "published", "hidden");
    const before = schema({
      posts: { id: int.auto, state: state("draft", "published") },
      comments: { id: int.auto, state: text },
    });
    const after = schema({
      posts: { id: int.auto, state: shared },
      comments: { id: int.auto, state: shared },
    });

    await generateMigration({
      directory,
      name: "initial",
      snapshot: before.$snapshot(),
    });
    await runner().migrate();
    await execute(`INSERT INTO posts (state) VALUES ('draft')`);
    await execute(`INSERT INTO comments (state) VALUES ('draft'), ('hidden')`);
    await generateMigration({
      directory,
      name: "share_state",
      snapshot: after.$snapshot(),
    });
    // PostgreSQL refuses to cast the row that holds 'hidden' in the
    // transaction that added the label (55P04), so the type is rebuilt.
    await runner().migrate();
    expect(
      await execute(
        `SELECT state::text AS state, pg_typeof(state)::text AS type FROM comments ORDER BY id`,
      ),
    ).toEqual([
      { state: "draft", type: '"State"' },
      { state: "hidden", type: '"State"' },
    ]);
    expect(
      (await catalog()).enumerations.map((label) => label.enumlabel),
    ).toEqual(["draft", "published", "hidden"]);
    expect(
      await detectDrift({
        execute: driver.execute,
        snapshot: after.$snapshot(),
        metadataSchema: namespace,
      }),
    ).toEqual([]);
    await runner().rollback();
    expect(
      await execute(
        `SELECT state, pg_typeof(state)::text AS type FROM comments ORDER BY id`,
      ),
    ).toEqual([
      { state: "draft", type: "text" },
      { state: "hidden", type: "text" },
    ]);
    expect(
      (await catalog()).enumerations.map((label) => label.enumlabel),
    ).toEqual(["draft", "published"]);
  });

  test("CHECK constraints and explicit keys survive renames, type changes and rollback", async () => {
    const first = schema(
      {
        tenants: table({ code: text.index, title: text }).primaryKey(
          (tenants) => [tenants.code],
        ),
        records: ({ tenants }) =>
          table({
            tenant: tenants.index,
            externalId: text,
            stock: int,
            state: oneOf("draft", "published"),
          })
            .primaryKey((records) => [records.externalId, records.tenantId])
            .checks((records) => ({
              stock: records.stock.atLeast(0),
              state: records.state.isNot("draft"),
            })),
      },
      { driver },
    );
    await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    });
    await runner().migrate();
    await first.tenants.insert({ code: "team", title: "Team" }).execute();
    await first.records
      .insert({
        tenantId: "team",
        externalId: "first",
        stock: 3,
        state: "published",
      })
      .execute();
    await expect(
      first.records
        .insert({
          tenantId: "team",
          externalId: "negative",
          stock: -1,
          state: "published",
        })
        .execute(),
    ).rejects.toThrow();
    await expect(
      first.records
        .insert({
          tenantId: "team",
          externalId: "first",
          stock: 1,
          state: "published",
        })
        .execute(),
    ).rejects.toThrow();
    const baseline = await catalog();
    expect(baseline.indexes.map((row) => row.indexname)).toEqual([
      "records_pkey",
      "records_tenant_id_idx",
      "tenants_pkey",
    ]);
    expect(
      baseline.constraints.find((row) => row.conname === "records_pkey")
        ?.definition,
    ).toBe("PRIMARY KEY (external_id, tenant_id)");
    expect(
      await first
        .records((records) => ({
          state: records.state,
          externalId: records.externalId,
          stock: records.stock,
          tenantId: records.tenantId,
          tenant: records.tenant((tenant) => ({
            title: tenant.title,
            code: tenant.code,
          })),
        }))
        .execute(),
    ).toMatchObject([{ tenant: { code: "team", title: "Team" } }]);
    const second = schema(
      {
        tenants: table({ code: text.index, title: text }).primaryKey(
          (tenants) => [tenants.code],
        ),
        inventory: ({ tenants }) =>
          table({
            tenant: tenants.index,
            externalId: text,
            quantity: bigint,
            state: oneOf("draft", "published", "archived"),
          })
            .primaryKey((inventory) => [
              inventory.tenantId,
              inventory.externalId,
            ])
            .checks((inventory) => ({
              stock: inventory.quantity.atLeast(0n),
              state: inventory.state.isNot("draft"),
            })),
      },
      { driver },
    );
    await generateMigration({
      directory,
      name: "inventory",
      snapshot: second.$snapshot(),
      renames: {
        tables: { records: "inventory" },
        columns: { inventory: { stock: "quantity" } },
      },
    });
    await runner().migrate();
    expect(
      await second
        .inventory((inventory) => ({ quantity: inventory.quantity }))
        .execute(),
    ).toEqual([{ quantity: 3n }]);
    await expect(
      second.inventory
        .insert({
          tenantId: "team",
          externalId: "negative",
          quantity: -1n,
          state: "published",
        })
        .execute(),
    ).rejects.toThrow();
    await runner().rollback();
    expect(await catalog()).toEqual(baseline);
    expect(
      await first.records((records) => ({ stock: records.stock })).execute(),
    ).toEqual([{ stock: 3 }]);
  });

  test("a failed batch rolls back both schema changes and migration history", async () => {
    const model = schema({ records: { id: int.auto, name: text } });
    await generateMigration({
      directory,
      name: "initial",
      snapshot: model.$snapshot(),
    });
    const invalid = await generateMigration({
      directory,
      name: "broken",
      empty: true,
    });
    await writeFile(
      join(directory, invalid!.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('before failure'); SELECT missing_column FROM records;",
    );
    await expect(runner().migrate()).rejects.toThrow(invalid!.id);
    expect(
      await execute("SELECT to_regclass('records')::text AS name"),
    ).toEqual([{ name: null }]);
    expect(
      await execute(
        "SELECT to_regclass('_symmetria_migrations')::text AS name",
      ),
    ).toEqual([{ name: null }]);
    await writeFile(
      join(directory, invalid!.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('fixed');",
    );
    expect(await runner().migrate()).toHaveLength(2);
    expect(await execute("SELECT name FROM records")).toEqual([
      { name: "fixed" },
    ]);
  });

  test("targeted migration and rollback use the journal without changing the shared snapshot", async () => {
    const first = schema({ records: { id: int.auto } });
    const second = schema({ records: { id: int.auto, name: text.nullable } });
    const initial = (await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    }))!;
    const added = (await generateMigration({
      directory,
      name: "name",
      snapshot: second.$snapshot(),
    }))!;

    const readMetadata = () =>
      Promise.all(
        ["migration.json", "snapshot.json"].map((file) =>
          readFile(join(directory, "meta", file), "utf8"),
        ),
      );

    const metadata = await readMetadata();
    expect(await runner().migrate({ to: initial.id })).toEqual([initial.id]);
    expect((await runner().status()).map((entry) => entry.status)).toEqual([
      "applied",
      "pending",
    ]);
    expect(
      (await catalog()).columns.map((column) => column.column_name),
    ).toEqual(["id"]);
    expect(await runner().adopt()).toEqual([initial.id]);
    expect(await runner().migrate()).toEqual([added.id]);
    expect(await runner().rollback()).toEqual([added.id]);
    expect(
      (await catalog()).columns.map((column) => column.column_name),
    ).toEqual(["id"]);
    expect(await readMetadata()).toEqual(metadata);
    expect(
      await generateMigration({
        directory,
        name: "unchanged",
        snapshot: second.$snapshot(),
      }),
    ).toBeNull();
    expect(await runner().migrate()).toEqual([added.id]);
    expect(await runner().rollback({ steps: 2 })).toEqual([
      added.id,
      initial.id,
    ]);
    expect((await catalog()).columns).toEqual([]);
    expect(await readMetadata()).toEqual(metadata);
  });

  test("checksums reject edits to applied up/down SQL before executing any further migrations", async () => {
    const model = schema({ records: { id: int.auto } });
    const initial = await generateMigration({
      directory,
      name: "initial",
      snapshot: model.$snapshot(),
    });
    await runner().migrate();
    const path = join(directory, initial!.id, "down.sql");
    const original = await readFile(path, "utf8");
    await writeFile(path, `${original}\n-- modified\n`);
    await expect(runner().status()).rejects.toThrow(/checksum mismatch/);
    await expect(runner().rollback()).rejects.toThrow(/checksum mismatch/);
    await writeFile(path, original);
    expect(await runner().migrate()).toEqual([]);
  });

  test("adopt preserves the applied boundary across data-only migrations with equal schema hashes", async () => {
    const initial = (await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({ records: { id: int.auto, name: text } }).$snapshot(),
    }))!;
    const seed = (await generateMigration({
      directory,
      name: "seed",
      empty: true,
    }))!;
    const pending = (await generateMigration({
      directory,
      name: "pending",
      empty: true,
    }))!;
    await writeFile(
      join(directory, seed.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('seed');",
    );
    await writeFile(
      join(directory, pending.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('pending');",
    );
    await runner().migrate({ to: seed.id });

    expect(await runner().adopt()).toEqual([initial.id, seed.id]);
    expect(await runner().migrate()).toEqual([pending.id]);
    expect(await execute("SELECT name FROM records ORDER BY id")).toEqual([
      { name: "seed" },
      { name: "pending" },
    ]);
    expect(await runner().adopt()).toEqual([initial.id, seed.id, pending.id]);
    expect(await runner().migrate()).toEqual([]);
  });

  test("adopt rejects ambiguous snapshot matches after squash without rewriting history", async () => {
    await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({ records: { id: int.auto, name: text } }).$snapshot(),
    });
    await generateMigration({ directory, name: "empty", empty: true });
    await runner().migrate();
    const history = await execute(
      'SELECT id FROM "_symmetria_migrations" ORDER BY id',
    );
    const baseline = (await squashMigrations({ directory, name: "baseline" }))!;
    const seed = (await generateMigration({
      directory,
      name: "empty",
      empty: true,
    }))!;
    await writeFile(
      join(directory, seed.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('seed');",
    );

    // Reusing an old ID with different SQL must not identify it as already applied.
    await expect(runner().adopt()).rejects.toThrow(/multiple local migrations/);
    expect(
      await execute('SELECT id FROM "_symmetria_migrations" ORDER BY id'),
    ).toEqual(history);
    expect(await runner().adopt({ to: baseline.id })).toEqual([baseline.id]);
    expect(await runner().migrate()).toEqual([seed.id]);
    expect(await execute("SELECT name FROM records")).toEqual([
      { name: "seed" },
    ]);
  });

  test("two concurrent runners serialize initialization and apply each migration once", async () => {
    const model = schema({ records: { id: int.auto, name: text } });
    await generateMigration({
      directory,
      name: "initial",
      snapshot: model.$snapshot(),
    });
    const seed = await generateMigration({
      directory,
      name: "seed",
      empty: true,
    });
    await writeFile(
      join(directory, seed!.id, "up.sql"),
      "INSERT INTO records (name) VALUES ('once');",
    );
    const second = migrator({
      driver: secondDriver,
      directory,
      metadataSchema: namespace,
    });
    const results = await Promise.all([runner().migrate(), second.migrate()]);
    expect(results.map((result) => result.length).sort()).toEqual([0, 2]);
    expect(await execute("SELECT name FROM records")).toEqual([
      { name: "once" },
    ]);
    expect(
      (await runner().status()).every((entry) => entry.status === "applied"),
    ).toBe(true);
  });

  test("manual SQL supports dollar-quoted bodies and semicolons inside literals", async () => {
    const model = schema({ records: { id: int.auto, name: text } });
    await generateMigration({
      directory,
      name: "initial",
      snapshot: model.$snapshot(),
    });
    const seed = await generateMigration({
      directory,
      name: "seed",
      empty: true,
    });
    await writeFile(
      join(directory, seed!.id, "up.sql"),
      `DO $body$ BEGIN INSERT INTO records (name) VALUES ('one;two'); END $body$;
      INSERT INTO records (name) VALUES (E'quote\\';backslash\\\\'); -- trailing ;\n`,
    );
    await writeFile(
      join(directory, seed!.id, "down.sql"),
      "DELETE FROM records;",
    );
    await runner().migrate({ to: seed!.id });
    expect(await execute("SELECT name FROM records ORDER BY id")).toEqual([
      { name: "one;two" },
      { name: "quote';backslash\\" },
    ]);
    await runner().rollback();
    expect(await execute("SELECT name FROM records")).toEqual([]);
  });

  test("promoting an existing primary key to identity resumes above existing values", async () => {
    const first = schema({ records: { id: int, name: text } });
    const second = schema(
      { records: { id: int.auto, name: text } },
      { driver },
    );

    for (const query of createSchemaSQL(first.$snapshot())) {
      await driver.execute(query);
    }

    await execute("INSERT INTO records (id, name) VALUES (12, 'existing')");
    const plan = diffSchemas(first.$snapshot(), second.$snapshot());
    await driver.transaction!(async (transaction) => {
      for (const sql of plan.up) {
        await transaction.execute({ sql, parameters: [] });
      }
    });
    expect(
      await second.records
        .insert({ name: "next" })
        .returning((records) => [records.id])
        .execute(),
    ).toEqual({ id: 13 });
    await driver.transaction!(async (transaction) => {
      for (const sql of plan.down) {
        await transaction.execute({ sql, parameters: [] });
      }
    });
    expect(await execute("SELECT id FROM records ORDER BY id")).toEqual([
      { id: 12 },
      { id: 13 },
    ]);
  });

  test("primary-key type changes rebuild incoming foreign keys in dependency order", async () => {
    const first = schema(
      {
        parents: { id: int.auto },
        children: ({ parents }) => ({ id: int.auto, parent: parents }),
      },
      { driver },
    );
    const second = schema(
      {
        parents: { id: bigint },
        children: ({ parents }) => ({ id: int.auto, parent: parents }),
      },
      { driver },
    );
    await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    });
    await runner().migrate();
    await first.parents.insert({}).execute();
    await first.children.insert({ parentId: 1 }).execute();
    await generateMigration({
      directory,
      name: "big_identifiers",
      snapshot: second.$snapshot(),
    });
    await runner().migrate();
    expect(
      await second
        .children((children) => ({ parentId: children.parentId }))
        .execute(),
    ).toEqual([{ parentId: 1n }]);
    await expect(
      second.children.insert({ parentId: 999n }).execute(),
    ).rejects.toThrow();
    await runner().rollback();
    expect(
      await first.parents
        .insert({})
        .returning((parents) => [parents.id])
        .execute(),
    ).toEqual({ id: 2 });
  });

  test("enum primary keys and referencing columns migrate together", async () => {
    const first = schema(
      {
        codes: { id: oneOf("first", "second") },
        records: ({ codes }) => ({ id: int.auto, code: codes }),
      },
      { driver },
    );
    const second = schema(
      {
        codes: { id: oneOf("second", "first", "third") },
        records: ({ codes }) => ({ id: int.auto, code: codes }),
      },
      { driver },
    );
    await generateMigration({
      directory,
      name: "initial",
      snapshot: first.$snapshot(),
    });
    await runner().migrate();
    await first.codes.insert({ id: "first" }).execute();
    await first.records.insert({ codeId: "first" }).execute();
    await generateMigration({
      directory,
      name: "more_codes",
      snapshot: second.$snapshot(),
    });
    await runner().migrate();
    expect(
      await second
        .records((records) => ({
          id: records.id,
          codeId: records.codeId,
          code: records.code((code) => ({ id: code.id })),
        }))
        .execute(),
    ).toEqual([{ id: 1, codeId: "first", code: { id: "first" } }]);
    await runner().rollback();
    expect(
      await first.records((records) => ({ codeId: records.codeId })).execute(),
    ).toEqual([{ codeId: "first" }]);
  });

  test("CLI migrate/status/rollback use the persisted files and return failure exit codes", async () => {
    const model = schema({ cliRecords: { id: int.auto, name: text } });
    const snapshot = model.$snapshot();
    // CLI uses its own connection; create a separate schema-qualified search_path
    // in config by passing a connection URL with PostgreSQL startup options.
    const config = join(directory, "config.ts");
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${namespace}`);
    await writeFile(
      config,
      `export default ${JSON.stringify({ schema: snapshot, directory: "files", databaseUrl: url.toString(), metadataSchema: namespace })};\n`,
    );

    const run = (...argumentsList: string[]) =>
      runCli(config, ...argumentsList);

    // The id, then the files it wrote (in full: they lie outside the working directory).
    expect(await run("generate", "cli")).toMatchObject({
      exitCode: 0,
      stdout: `Generated 000001_cli\n${["000001_cli/up.sql", "000001_cli/down.sql", "meta/snapshot.json", "meta/migration.json"].map((file) => `  ${join(directory, "files", file)}\n`).join("")}`,
    });
    expect(await run("migrate")).toMatchObject({
      exitCode: 0,
      stdout: "Applied 000001_cli\n",
    });
    expect((await run("status")).stdout).toContain("applied 000001_cli");
    expect(await run("drift", "--strict", "--json")).toMatchObject({
      exitCode: 0,
      stdout: '{\n  "findings": []\n}\n',
    });
    // Lists are one object too: status, plans and lint.
    expect(JSON.parse((await run("status", "--json")).stdout)).toMatchObject({
      migrations: [{ id: "000001_cli", status: "applied" }],
    });
    expect(
      JSON.parse((await run("rollback", "--plan", "--json")).stdout),
    ).toMatchObject({ steps: [{ id: "000001_cli", group: 1 }] });
    expect(
      JSON.parse((await run("lint", "--pending", "--json")).stdout),
    ).toEqual({ findings: [] });
    expect(
      (await execute("SELECT to_regclass('cli_records')::text AS name"))[0]
        ?.name,
    ).toBe("cli_records");
    // down.sql never runs unasked: without a terminal it needs --yes.
    const refused = await run("rollback");

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("pass --yes");
    expect(await run("rollback", "--yes")).toMatchObject({
      exitCode: 0,
      stdout: "Reverted 000001_cli\n",
    });
    expect((await run("rollback", "--steps", "0")).exitCode).toBe(1);
    expect(
      (await loadMigrationState(join(directory, "files"))).snapshot.tables[0]
        ?.name,
    ).toBe("cli_records");
  });

  test("drift detection reports manual changes and adopt re-baselines history after a squash", async () => {
    const first = schema({
      users: { id: int.auto, email: text.unique, name: text },
    });
    const second = schema({
      users: {
        id: int.auto,
        email: text.unique,
        name: text,
        age: int.nullable,
      },
      tags: { id: int.auto, label: text },
    });
    await generateMigration({
      directory,
      name: "users",
      snapshot: first.$snapshot(),
    });
    await generateMigration({
      directory,
      name: "tags",
      snapshot: second.$snapshot(),
    });
    expect(await runner().migrate()).toHaveLength(2);

    const sorted = (findings: readonly DriftFinding[]) =>
      [...findings].sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );

    const drift = () =>
      detectDrift({
        execute: driver.execute,
        snapshot: second.$snapshot(),
        schemaName: namespace,
        metadataSchema: namespace,
      });

    expect(await drift()).toEqual([]);
    await execute(`ALTER TABLE "users" ADD COLUMN "manual" text`);
    await execute(`ALTER TABLE "users" ALTER COLUMN "name" DROP NOT NULL`);
    await execute(`ALTER TABLE "tags" ALTER COLUMN "label" TYPE varchar(10)`);
    await execute(`CREATE INDEX "tags_manual_idx" ON "tags" ("label")`);
    await execute(`CREATE TABLE "scratch" ("id" int)`);
    expect(sorted(await drift())).toEqual(
      sorted([
        {
          kind: "nullability-mismatch",
          table: "users",
          column: "name",
          expected: "NOT NULL",
          actual: "NULL",
        },
        { kind: "extra-column", table: "users", column: "manual" },
        {
          kind: "type-mismatch",
          table: "tags",
          column: "label",
          expected: "text",
          actual: "character varying(10)",
        },
        { kind: "extra-index", table: "tags", actual: "tags_manual_idx" },
        { kind: "extra-table", table: "scratch" },
      ]),
    );
    await execute(`DROP TABLE "scratch"`);
    await execute(`DROP INDEX "tags_manual_idx"`);
    expect((await drift()).map((finding) => finding.kind).sort()).toEqual([
      "extra-column",
      "nullability-mismatch",
      "type-mismatch",
    ]);
    const squashed = await squashMigrations({ directory, name: "baseline" });
    expect(squashed?.id).toBe("000001_baseline");
    await expect(runner().status()).rejects.toThrow(/missing or out of order/);
    await expect(runner().adopt()).rejects.toThrow(/schema does not match/);
    await execute("ALTER TABLE users DROP COLUMN manual");
    await execute("ALTER TABLE users ALTER COLUMN name SET NOT NULL");
    await execute("ALTER TABLE tags ALTER COLUMN label TYPE text");
    expect(await runner().adopt()).toEqual(["000001_baseline"]);
    expect(await runner().status()).toMatchObject([
      { id: "000001_baseline", status: "applied" },
    ]);
    expect(await runner().migrate()).toEqual([]);
    const third = schema({
      users: {
        id: int.auto,
        email: text.unique,
        name: text,
        age: int.nullable,
      },
      tags: { id: int.auto, label: text },
      notes: { id: int.auto, body: text },
    });
    await generateMigration({
      directory,
      name: "notes",
      snapshot: third.$snapshot(),
    });
    expect(await runner().migrate()).toEqual(["000002_notes"]);
    await expect(runner().adopt({ to: "000009_missing" })).rejects.toThrow(
      /unknown migration target/,
    );
  });

  test("CLI drift on a database behind the chain reports that, and verifies the applied boundary on request", async () => {
    const config = join(directory, "config.ts");
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${namespace}`);
    const configure = (model: { $snapshot: () => unknown }) =>
      writeFile(
        config,
        `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "files", databaseUrl: url.toString(), metadataSchema: namespace })};\n`,
      );
    const run = (...argumentsList: string[]) =>
      runCli(config, ...argumentsList);
    const report = async (...argumentsList: string[]) => {
      const result = await run("drift", "--strict", "--json", ...argumentsList);

      return { exitCode: result.exitCode, ...JSON.parse(result.stdout) };
    };

    await configure(schema({ notes: { id: int.auto, title: text } }));
    expect((await run("generate", "initial")).exitCode).toBe(0);
    await configure(
      schema({ notes: { id: int.auto, title: text, body: text.nullable } }),
    );
    expect((await run("generate", "body")).exitCode).toBe(0);
    expect((await run("migrate")).exitCode).toBe(0);
    expect(await report()).toEqual({ exitCode: 0, findings: [] });

    // One migration back on purpose: the missing column is not drift.
    expect((await run("rollback", "--yes")).exitCode).toBe(0);
    const behind = {
      migrations: 1,
      lastApplied: "000001_initial",
      pending: ["000002_body"],
    };
    expect(await report()).toEqual({
      exitCode: 0,
      findings: [],
      behind: { ...behind, verified: null },
    });
    expect((await run("drift", "--strict")).stdout).toBe(
      "The database is 1 migration behind the local chain (last applied: 000001_initial); drift is checked against the latest snapshot only.\nRun migrate, or verify the database against 000001_initial with --verify-url.\n",
    );
    expect(await report("--verify-url", databaseUrl!)).toEqual({
      exitCode: 0,
      findings: [],
      behind: { ...behind, verified: true },
    });
    expect((await run("drift", "--verify-url", databaseUrl!)).stdout).toContain(
      "Replaying the chain up to 000001_initial on the verification server gives the same schema: no schema drift detected.",
    );

    // A manual change on top of the older boundary is drift again.
    await execute("ALTER TABLE notes ADD COLUMN manual text");
    expect(await report()).toMatchObject({
      exitCode: 0,
      behind: { verified: null },
    });
    const drifted = await report("--verify-url", databaseUrl!);
    expect(drifted).toMatchObject({
      exitCode: 1,
      findings: [],
      behind: { ...behind, verified: false },
    });
    expect(drifted.behind.differences).toEqual([
      expect.stringMatching(/^unexpected columns: .*"manual"/),
    ]);
    expect((await run("drift", "--verify-url", databaseUrl!)).stdout).toMatch(
      /gives a different schema:\n {2}unexpected columns: /,
    );

    // Caught up, the latest snapshot is the reference again.
    expect((await run("migrate")).exitCode).toBe(0);
    expect(await report()).toEqual({
      exitCode: 1,
      findings: [{ kind: "extra-column", table: "notes", column: "manual" }],
    });
  });

  test("CLI creates a separate metadata schema and checks drift in the application schema", async () => {
    const metadataSchema = `${namespace}_meta`;
    const model = schema({
      users: { id: int.auto, email: text.unique },
      history: { id: int.auto, note: text },
    });
    const config = join(directory, "config.ts");
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${namespace}`);
    await writeFile(
      config,
      `export default ${JSON.stringify({ schema: model.$snapshot(), directory: "files", databaseUrl: url.toString(), metadataSchema, metadataTable: "history" })};\n`,
    );

    try {
      expect((await runCli(config, "generate", "initial")).exitCode).toBe(0);
      expect((await runCli(config, "status")).stdout).toContain("pending");
      expect(
        (
          await execute("SELECT to_regnamespace($1)::text AS name", [
            metadataSchema,
          ])
        )[0]?.name,
      ).toBeNull();
      const migrated = await runCli(config, "migrate");
      expect(migrated.exitCode, migrated.stderr).toBe(0);
      expect(
        await execute(`SELECT id FROM "${metadataSchema}".history`),
      ).toEqual([{ id: "000001_initial" }]);
      expect((await execute("SELECT current_schema() AS name"))[0]?.name).toBe(
        namespace,
      );
      expect((await runCli(config, "status")).stdout).toContain("applied");
      expect(await runCli(config, "drift", "--strict", "--json")).toMatchObject(
        {
          exitCode: 0,
          stdout: '{\n  "findings": []\n}\n',
        },
      );
      await execute("ALTER TABLE history ADD COLUMN manual text");
      const drift = await runCli(config, "drift", "--strict", "--json");
      expect(drift.exitCode, drift.stderr).toBe(1);
      expect(JSON.parse(drift.stdout)).toEqual({
        findings: [
          { kind: "extra-column", table: "history", column: "manual" },
        ],
      });
      expect((await runCli(config, "rollback", "--yes")).exitCode).toBe(0);
      expect(
        await execute(`SELECT id FROM "${metadataSchema}".history`),
      ).toEqual([]);
      expect((await runCli(config, "status")).stdout).toContain("pending");
    } finally {
      await execute(`DROP SCHEMA IF EXISTS "${metadataSchema}" CASCADE`);
    }
  });

  test("tables and columns named like Object.prototype members keep their data through migrations and drift", async () => {
    const version = (extra: boolean) =>
      schema({
        cars: table({
          id: int.auto,
          maker: text.nullable.named("constructor"),
          label: text.nullable.named("__proto__"),
          ...(extra ? { extra: text.nullable } : {}),
        }),
        labels: table({ id: int.auto, label: text }).named("toString"),
      }).$snapshot();

    await generateMigration({
      directory,
      name: "initial",
      snapshot: version(false),
    });
    await runner().migrate();
    await execute(
      `INSERT INTO cars ("constructor", "__proto__") VALUES ('Ferrari', 'F40')`,
    );
    await execute(`INSERT INTO "toString" (label) VALUES ('kept')`);

    // Before, every later migration dropped and added them again.
    const next = await generateMigration({
      directory,
      name: "extra",
      snapshot: version(true),
    });
    expect(next!.up.trim()).toBe('ALTER TABLE "cars" ADD COLUMN "extra" text;');
    await runner().migrate();
    expect(
      await detectDrift({
        execute: driver.execute,
        snapshot: version(true),
        metadataSchema: namespace,
      }),
    ).toEqual([]);
    await runner().rollback({ steps: 1 });
    expect(
      await execute(`SELECT "constructor", "__proto__" FROM cars`),
    ).toEqual([{ constructor: "Ferrari", ["__proto__"]: "F40" }]);
    expect(await execute(`SELECT label FROM "toString"`)).toEqual([
      { label: "kept" },
    ]);
  });

  test("names and labels with line breaks stay in the comments of a migration: only the index and the label go", async () => {
    const drop = (name: string) => `${name}\nDROP TABLE victim; --`;
    const version = (before: boolean) =>
      schema({
        victim: table({ id: int.auto }),
        items: table({
          id: int.auto,
          a: text,
          mood: (before ? oneOf("kept", drop("gone")) : oneOf("kept")).nullable,
        }).indexes((t) => (before ? { [drop("old")]: index(t.a) } : {})),
      }).$snapshot();

    await generateMigration({
      directory,
      name: "initial",
      snapshot: version(true),
    });
    await generateMigration({
      directory,
      name: "labels",
      snapshot: version(false),
      allowDestructive: true,
    });
    await runner().migrate();

    expect(
      (
        await execute(
          "SELECT relname FROM pg_class WHERE relnamespace = $1::regnamespace AND relkind = 'r' AND relname <> '_symmetria_migrations' ORDER BY relname",
          [namespace],
        )
      ).map((row) => row.relname),
    ).toEqual(["items", "victim"]);
    expect(
      await detectDrift({
        execute: driver.execute,
        snapshot: version(false),
        metadataSchema: namespace,
      }),
    ).toEqual([]);
  });

  test("DDL literals and negative numbers survive legacy string parsing where supported", async () => {
    const offset = -5;
    const declared = schema({
      blobs: table({
        id: int.auto,
        n: int.default(1),
        data: bytea.default(new Uint8Array([0x41, 0x42])),
        path: text.default("C:\\temp\\x41"),
      }).checks((t) => ({
        bytes: t.data.isNot(new Uint8Array([0x5c, 0x78])),
        slash: t.path.isNot("a\\x41"),
        shifted: sql<boolean>`${t.n}-${offset}
          > 0`,
        cast: sql<boolean>`${offset}::text <> ${t.path}`,
      })),
    }).$snapshot();
    const legacy = new URL(address);
    const mode = await testStringMode(driver);
    legacy.searchParams.set(
      "options",
      `${address.searchParams.get("options")} -c standard_conforming_strings=${mode}`,
    );
    const off = postgres({ url: legacy.toString(), max: 1 });

    try {
      const setting = await off.execute({
        sql: "SELECT current_setting('standard_conforming_strings') AS value",
        parameters: [],
      });

      expect(Array.isArray(setting) ? setting : setting.rows).toEqual([
        { value: mode },
      ]);

      for (const statement of createSchemaSQL(declared)) {
        await off.execute(statement);
      }
    } finally {
      await off.close();
    }

    await execute("INSERT INTO blobs DEFAULT VALUES");
    expect(
      await execute("SELECT encode(data, 'hex') AS data, path FROM blobs"),
    ).toEqual([{ data: "4142", path: "C:\\temp\\x41" }]);
    // The checks hold the values written: 5c78 is the bytes of "\x".
    await expect(
      execute("INSERT INTO blobs (data) VALUES ('\\x5c78'::bytea)"),
    ).rejects.toThrow(/blobs_bytes_check/);
    await expect(
      execute("INSERT INTO blobs (path) VALUES ('a\\x41')"),
    ).rejects.toThrow(/blobs_slash_check/);
    // n - (-5) > 0, not n > 0: -3 is allowed.
    await execute("INSERT INTO blobs (n) VALUES (-3)");
    expect(
      await detectDrift({
        execute: driver.execute,
        snapshot: declared,
      }),
    ).toEqual([]);
  });

  test("date and time conversions convert at UTC whatever the migrating session's zone", async () => {
    const zoned = new URL(address);
    zoned.searchParams.set(
      "options",
      `-c search_path=${namespace} -c TimeZone=America/New_York`,
    );
    const newYork = postgres({ url: zoned.toString(), max: 2 });
    const utc = new URL(address);
    utc.searchParams.set(
      "options",
      `-c search_path=${namespace} -c TimeZone=UTC`,
    );
    const reader = postgres({ url: utc.toString(), max: 1 });
    const read = async () => {
      const result = await reader.execute({
        sql: "SELECT day::text AS day, at::text AS at, plain::text AS plain FROM events",
        parameters: [],
      });

      return (Array.isArray(result) ? result : result.rows)[0];
    };
    const version = (after: boolean) =>
      schema({
        events: {
          id: int.auto,
          day: after ? timestamptz : date,
          at: after ? date : timestamptz,
          plain: after ? timestamptz : text,
        },
      }).$snapshot();
    const migrations = () =>
      migrator({ driver: newYork, directory, metadataSchema: namespace });

    try {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: version(false),
      });
      await migrations().migrate();
      await execute(
        `INSERT INTO events (day, at, plain) VALUES ('2024-01-02', '2024-01-02 03:04:05+00', '2024-01-02 03:04:05')`,
      );
      await generateMigration({
        directory,
        name: "retype",
        snapshot: version(true),
        allowDestructive: true,
      });
      await migrations().migrate();
      // A plain cast in New York gave 05:00 UTC, the date 2024-01-01 and 08:04:05.
      expect(await read()).toEqual({
        day: "2024-01-02 00:00:00+00",
        at: "2024-01-02",
        plain: "2024-01-02 03:04:05+00",
      });
      await migrations().rollback({ steps: 1 });
      expect(await read()).toEqual({
        day: "2024-01-02",
        at: "2024-01-02 00:00:00+00",
        plain: "2024-01-02 03:04:05+00",
      });
    } finally {
      await Promise.all([newYork.close(), reader.close()]);
    }
  });

  test("a string that holds an array of timestamptz converts at UTC whatever the migrating session's zone", async () => {
    const zoned = new URL(address);
    zoned.searchParams.set(
      "options",
      `-c search_path=${namespace} -c TimeZone=Asia/Tokyo`,
    );
    const tokyo = postgres({ url: zoned.toString(), max: 2 });
    const utc = new URL(address);
    utc.searchParams.set(
      "options",
      `-c search_path=${namespace} -c TimeZone=UTC`,
    );
    const reader = postgres({ url: utc.toString(), max: 1 });
    const read = async () => {
      const result = await reader.execute({
        sql: "SELECT slots::text AS slots, seen::text AS seen FROM events",
        parameters: [],
      });

      return (Array.isArray(result) ? result : result.rows)[0];
    };
    const version = (after: boolean) =>
      schema({
        events: {
          id: int.auto,
          slots: after ? timestamptz.array : text,
          seen: after ? varchar : timestamptz.array,
        },
      }).$snapshot();
    const migrations = () =>
      migrator({ driver: tokyo, directory, metadataSchema: namespace });

    try {
      await generateMigration({
        directory,
        name: "initial",
        snapshot: version(false),
      });
      await migrations().migrate();
      await execute(
        `INSERT INTO events (slots, seen) VALUES ('{"2024-03-10 23:30:00"}', '{"2024-03-10 23:30:00+00"}')`,
      );
      await generateMigration({
        directory,
        name: "retype",
        snapshot: version(true),
      });
      await migrations().migrate();
      // A plain cast in Tokyo read 23:30 as 14:30 UTC and wrote 08:30+09.
      expect(await read()).toEqual({
        slots: '{"2024-03-10 23:30:00+00"}',
        seen: '{"2024-03-10 23:30:00+00"}',
      });
      await migrations().rollback({ steps: 1 });
      expect(await read()).toEqual({
        slots: '{"2024-03-10 23:30:00+00"}',
        seen: '{"2024-03-10 23:30:00+00"}',
      });
    } finally {
      await Promise.all([tokyo.close(), reader.close()]);
    }
  });

  test("interval to time is refused without allowDestructive: the cast keeps the time of day only", async () => {
    const version = (after: boolean) =>
      schema({
        jobs: { id: int.auto, wait: after ? time : interval },
      }).$snapshot();

    await generateMigration({
      directory,
      name: "initial",
      snapshot: version(false),
    });
    await runner().migrate();
    await execute(
      `INSERT INTO jobs (wait) VALUES ('1 day 02:00:00'), ('30:00:00')`,
    );
    await expect(
      generateMigration({
        directory,
        name: "retype",
        snapshot: version(true),
      }),
    ).rejects.toThrow(
      /destructive migration requires[^]*jobs\.wait: Column "wait" narrows from interval to time: months and days are dropped/,
    );

    const migration = await generateMigration({
      directory,
      name: "retype",
      snapshot: version(true),
      allowDestructive: true,
    });

    expect(migration?.up).toStartWith(
      '-- symmetria: destructive: Column "wait" narrows from interval to time',
    );
    await runner().migrate();
    expect(
      await execute(`SELECT wait::text AS wait FROM jobs ORDER BY id`),
    ).toEqual([{ wait: "02:00:00" }, { wait: "06:00:00" }]);
  });

  test("a failed migration rolls back its newly created metadata schema", async () => {
    const metadataSchema = `${namespace}_meta`;
    await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({ users: { id: int } }).$snapshot(),
    });
    await execute("CREATE TABLE users (id int)");

    try {
      await expect(
        migrator({ driver, directory, metadataSchema }).migrate(),
      ).rejects.toThrow(/migration.*failed/);
      expect(
        (
          await execute("SELECT to_regnamespace($1)::text AS name", [
            metadataSchema,
          ])
        )[0]?.name,
      ).toBeNull();
    } finally {
      await execute(`DROP SCHEMA IF EXISTS "${metadataSchema}" CASCADE`);
    }
  });
});
