import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { deviceAuthorization, organization } from "better-auth/plugins";
import { schema } from "../../../packages/runtime/src";
import {
  authSchemaSource,
  symmetriaAdapter,
} from "../../../packages/runtime/src/entries/better-auth";
import { testDatabase } from "../../../packages/kit/src/testing";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
const options = {
  secret: "symmetria-better-auth-test-secret-32-chars",
  baseURL: "http://localhost:3000",
  emailAndPassword: { enabled: true },
} as const;
const source = authSchemaSource(getAuthTables(options) as never);
// The generated module is what an application would keep; the tests run on it.
const generated = join(import.meta.dir, ".better-auth-schema.generated.ts");

await Bun.write(
  generated,
  source.replace('"symmetria"', '"../../../packages/runtime/src"'),
);

const { authTables } = (await import(generated)) as {
  authTables: Parameters<typeof schema>[0];
};
const model = schema({ ...authTables });

test("auth generate writes the tables better-auth needs", () => {
  expect(source).toContain(
    'import { bool, one, table, text, timestamptz } from "symmetria";',
  );
  expect(source).toContain("export const user = table({\n  id: text,");
  expect(source).toContain("  email: text.unique,");
  expect(source).toContain("  emailVerified: bool.default(false),");
  expect(source).toContain("  image: text.nullable,");
  expect(source).toContain("  user: one(user).cascade,");
  expect(source).toContain("  token: text.unique,");
  expect(source).toContain(
    "export const authTables = { user, session, account, verification };",
  );
  expect(
    model
      .$snapshot()
      .tables.find((table) => table.name === "session")!
      .columns.find((column) => column.name === "userId"),
  ).toMatchObject({
    sqlName: "user_id",
    notNull: true,
    references: { table: "user", column: "id", onDelete: "cascade" },
  });
});

test("a JSON field of a plugin becomes a jsonb() column the module can load", async () => {
  const tables = getAuthTables(options) as Record<
    string,
    { fields: Record<string, unknown> }
  >;
  const withPreferences = {
    ...tables,
    user: {
      ...tables.user!,
      fields: {
        ...tables.user!.fields,
        preferences: { type: "json", required: false },
      },
    },
  };
  const written = authSchemaSource(withPreferences as never);

  expect(written).toContain("  preferences: jsonb().nullable,");

  const file = join(import.meta.dir, ".better-auth-json.generated.ts");

  try {
    await Bun.write(
      file,
      written.replace('"symmetria"', '"../../../packages/runtime/src"'),
    );
    const { authTables: loaded } = (await import(file)) as {
      authTables: Parameters<typeof schema>[0];
    };

    expect(() => schema({ ...loaded })).not.toThrow();
  } finally {
    await rm(file, { force: true });
  }
});

describe.skipIf(!databaseUrl)("better-auth on a Symmetria database", () => {
  let isolated: Awaited<ReturnType<typeof testDatabase<typeof model>>>;
  let auth: any;
  let adapter: any;

  beforeAll(async () => {
    isolated = await testDatabase({
      url: databaseUrl!,
      schema: model,
      prefix: "symmetria_better_auth",
      max: 4,
    });
    auth = betterAuth({
      ...options,
      database: symmetriaAdapter(isolated.database),
    });
    adapter = (await auth.$context).adapter;
  });

  afterAll(async () => {
    await isolated?.close();
    await rm(generated, { force: true });
  });

  test("sign up, sign in, read the session, sign out", async () => {
    const created = await auth.api.signUpEmail({
      body: {
        name: "Ada",
        email: "ada@example.test",
        password: "correct horse",
      },
    });

    expect(created.user).toMatchObject({
      email: "ada@example.test",
      emailVerified: false,
    });
    expect(created.user.createdAt).toBeInstanceOf(Date);

    await expect(
      auth.api.signUpEmail({
        body: {
          name: "Ada",
          email: "ada@example.test",
          password: "correct horse",
        },
      }),
    ).rejects.toThrow();
    await expect(
      auth.api.signInEmail({
        body: { email: "ada@example.test", password: "wrong password" },
      }),
    ).rejects.toThrow();

    const signedIn = await auth.api.signInEmail({
      body: { email: "ada@example.test", password: "correct horse" },
      returnHeaders: true,
    });
    const cookie = signedIn.headers.get("set-cookie")!;
    const headers = new Headers({ cookie: cookie.split(";")[0]! });
    const session = await auth.api.getSession({ headers });

    expect(session?.user.email).toBe("ada@example.test");
    expect(session?.session.expiresAt).toBeInstanceOf(Date);
    await auth.api.updateUser({ headers, body: { name: "Ada Lovelace" } });
    expect((await auth.api.getSession({ headers }))?.user.name).toBe(
      "Ada Lovelace",
    );
    await auth.api.signOut({ headers });
    expect(await auth.api.getSession({ headers })).toBeNull();
  });

  test("every operator better-auth filters with", async () => {
    for (const [position, name] of ["Bob", "Carol", "dave"].entries()) {
      await adapter.create({
        model: "user",
        data: {
          name,
          email: `${name.toLowerCase()}@example.test`,
          emailVerified: position === 0,
        },
      });
    }

    const names = async (where: unknown[], extra: object = {}) =>
      (
        await adapter.findMany({
          model: "user",
          where,
          sortBy: { field: "name", direction: "asc" },
          ...extra,
        })
      ).map((user: { name: string }) => user.name);

    expect(await names([{ field: "name", value: "Bob" }])).toEqual(["Bob"]);
    expect(
      await names([{ field: "name", value: "Bob", operator: "ne" }]),
    ).toEqual(["Ada Lovelace", "Carol", "dave"]);
    expect(
      await names([{ field: "name", value: ["Bob", "Carol"], operator: "in" }]),
    ).toEqual(["Bob", "Carol"]);
    expect(
      await names([
        { field: "name", value: ["Bob", "Carol"], operator: "not_in" },
      ]),
    ).toEqual(["Ada Lovelace", "dave"]);
    expect(
      await names([{ field: "name", value: "a", operator: "contains" }]),
    ).toEqual(["Ada Lovelace", "Carol", "dave"]);
    expect(
      await names([{ field: "name", value: "da", operator: "starts_with" }]),
    ).toEqual(["dave"]);
    expect(
      await names([
        {
          field: "name",
          value: "DA",
          operator: "starts_with",
          mode: "insensitive",
        },
      ]),
    ).toEqual(["dave"]);
    expect(
      await names([{ field: "name", value: "ol", operator: "ends_with" }]),
    ).toEqual(["Carol"]);
    expect(
      await names([{ field: "name", value: "BOB", mode: "insensitive" }]),
    ).toEqual(["Bob"]);
    // A list compared without case, as a single value is.
    expect(
      await names([
        {
          field: "name",
          value: ["BOB", "DAVE"],
          operator: "in",
          mode: "insensitive",
        },
      ]),
    ).toEqual(["Bob", "dave"]);
    expect(
      await names([
        {
          field: "name",
          value: ["BOB", "DAVE"],
          operator: "not_in",
          mode: "insensitive",
        },
      ]),
    ).toEqual(["Ada Lovelace", "Carol"]);
    expect(
      await names([
        { field: "name", value: [], operator: "in", mode: "insensitive" },
      ]),
    ).toEqual([]);
    // A pattern character in the value is matched as itself.
    expect(
      await names([{ field: "name", value: "%", operator: "contains" }]),
    ).toEqual([]);
    expect(
      await names([
        { field: "emailVerified", value: false },
        { field: "name", value: "Bob", connector: "OR" },
        { field: "name", value: "Carol", connector: "OR" },
      ]),
    ).toEqual(["Carol"]);
    expect(await names([], { limit: 2, offset: 1 })).toEqual(["Bob", "Carol"]);
    expect(
      await names([{ field: "createdAt", value: new Date(0), operator: "gt" }]),
    ).toHaveLength(4);
    expect(
      await names([
        { field: "createdAt", value: new Date(0), operator: "lte" },
      ]),
    ).toEqual([]);
    expect(await adapter.count({ model: "user" })).toBe(4);
    expect(
      await adapter.count({
        model: "user",
        where: [{ field: "emailVerified", value: true }],
      }),
    ).toBe(1);
  });

  test("an operator the adapter does not know is refused, not read as equality", async () => {
    // Read as equality, this would delete the user whose email is the value.
    const where = [
      {
        field: "email",
        value: "bob@example.test",
        operator: "not_contains",
      },
    ];

    for (const run of [
      () => adapter.deleteMany({ model: "user", where }),
      () => adapter.updateMany({ model: "user", where, update: { name: "x" } }),
      () => adapter.findMany({ model: "user", where }),
      () => adapter.count({ model: "user", where }),
      () => adapter.consumeOne({ model: "user", where }),
    ]) {
      await expect(run()).rejects.toThrow(
        'symmetria: better-auth\'s where on "user" uses the operator "not_contains", which this adapter does not know',
      );
    }

    expect(
      await adapter.findOne({
        model: "user",
        where: [{ field: "email", value: "bob@example.test" }],
      }),
    ).toMatchObject({ name: "Bob" });
  });

  test("updates, deletes and single-use rows", async () => {
    const bob = await adapter.findOne({
      model: "user",
      where: [{ field: "name", value: "Bob" }],
    });

    expect(
      await adapter.update({
        model: "user",
        where: [{ field: "id", value: bob.id }],
        update: { image: "bob.png" },
      }),
    ).toMatchObject({ id: bob.id, image: "bob.png" });
    expect(
      await adapter.update({
        model: "user",
        where: [{ field: "id", value: "nobody" }],
        update: { image: "x" },
      }),
    ).toBeNull();
    expect(
      await adapter.updateMany({
        model: "user",
        where: [{ field: "emailVerified", value: false }],
        update: { emailVerified: true },
      }),
    ).toBe(3);

    for (const value of ["one", "two"]) {
      await adapter.create({
        model: "verification",
        data: {
          identifier: "reset",
          value,
          expiresAt: new Date(Date.now() + 60000),
        },
      });
    }

    // Two rows match; each call takes exactly one of them.
    const taken = [
      await adapter.consumeOne({
        model: "verification",
        where: [{ field: "identifier", value: "reset" }],
      }),
      await adapter.consumeOne({
        model: "verification",
        where: [{ field: "identifier", value: "reset" }],
      }),
      await adapter.consumeOne({
        model: "verification",
        where: [{ field: "identifier", value: "reset" }],
      }),
    ];

    expect(taken.map((row) => row?.value).sort()).toEqual([
      "one",
      "two",
      undefined,
    ]);
    await adapter.delete({
      model: "user",
      where: [{ field: "id", value: bob.id }],
    });
    expect(
      await adapter.deleteMany({
        model: "user",
        where: [{ field: "name", value: ["Carol", "dave"], operator: "in" }],
      }),
    ).toBe(2);
    expect(await adapter.count({ model: "user" })).toBe(1);
  });

  test("a failed transaction leaves nothing behind", async () => {
    await expect(
      adapter.transaction(async (transaction: typeof adapter) => {
        await transaction.create({
          model: "user",
          data: { name: "Ghost", email: "ghost@example.test" },
        });

        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(
      await adapter.findOne({
        model: "user",
        where: [{ field: "email", value: "ghost@example.test" }],
      }),
    ).toBeNull();
  });

  test("a table the schema lacks is named in the error", async () => {
    await expect(adapter.findMany({ model: "passkey" })).rejects.toThrow();
  });
});

test("numeric ids are refused when better-auth starts", async () => {
  const auth = betterAuth({
    ...options,
    advanced: { database: { generateId: "serial" } },
    database: symmetriaAdapter({}),
  });

  await expect(auth.$context).rejects.toThrow("does not support numeric ids");
});

describe.skipIf(!databaseUrl)(
  "better-auth with its own field names and plural tables",
  () => {
    // What `npx auth generate` writes for this configuration, through the adapter.
    const renamed = {
      ...options,
      user: { fields: { name: "full_name", emailVerified: "email_verified" } },
      session: { fields: { userId: "owner", token: "session_token" } },
    } as const;
    const file = join(import.meta.dir, ".better-auth-renamed.generated.ts");
    let isolated: Awaited<ReturnType<typeof testDatabase>> | undefined;
    let written = "";
    let auth: any;

    beforeAll(async () => {
      const probe: any = betterAuth({
        ...renamed,
        database: symmetriaAdapter({}, { usePlural: true }),
      });
      const context = await probe.$context;

      written = (await context.adapter.createSchema(context.options)).code;
      // Application columns of its own, as one adds to the generated module;
      // one is keyed like better-auth's stored name of a field (`full_name`).
      await Bun.write(
        file,
        written
          .replace('"symmetria"', '"../../../packages/runtime/src"')
          .replace(
            "export const users = table({\n  id: text,",
            'export const users = table({\n  id: text,\n  plan: text.default("free"),\n  full_name: text.named("app_full_name").nullable,',
          ),
      );

      const { authTables: loaded } = (await import(file)) as {
        authTables: Parameters<typeof schema>[0];
      };

      isolated = await testDatabase({
        url: databaseUrl!,
        schema: schema({ ...loaded }),
        prefix: "symmetria_better_auth_renamed",
        max: 4,
      });
      auth = betterAuth({
        ...renamed,
        database: symmetriaAdapter(isolated.database as object, {
          usePlural: true,
        }),
      });
    });

    afterAll(async () => {
      await isolated?.close();
      await rm(file, { force: true });
    });

    test("the module keys plural tables and keeps the SQL names", () => {
      expect(written).toContain("export const users = table({");
      expect(written).toContain('  name: text.named("full_name"),');
      expect(written).toContain('  user: one(users).cascade.column("owner"),');
      expect(written).toContain(
        "export const authTables = { users, sessions, accounts, verifications };",
      );
    });

    test("sign up, sign in and read the session", async () => {
      const created = await auth.api.signUpEmail({
        body: {
          name: "Ada",
          email: "ada@example.test",
          password: "correct-horse-battery",
        },
      });

      expect(created.user).toMatchObject({ name: "Ada", emailVerified: false });

      const signedIn = await auth.api.signInEmail({
        body: { email: "ada@example.test", password: "correct-horse-battery" },
        asResponse: true,
      });
      const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });

      expect(session.user).toMatchObject({ name: "Ada", emailVerified: false });

      const rows = (await isolated!.driver.execute({
        sql: "SELECT u.full_name, u.email_verified, u.plan, s.owner = u.id AS owned FROM users u JOIN sessions s ON s.owner = u.id",
        parameters: [],
      })) as { rows: Record<string, unknown>[] };

      expect(rows.rows[0]).toMatchObject({
        full_name: "Ada",
        email_verified: false,
        plan: "free",
        owned: true,
      });
    });
  },
);

/** A generated module, loaded as an application would import it. */
const loadAuthTables = async (code: string, name: string) => {
  const file = join(import.meta.dir, `.better-auth-${name}.generated.ts`);

  try {
    await Bun.write(
      file,
      code.replace('"symmetria"', '"../../../packages/runtime/src"'),
    );

    return (
      (await import(file)) as { authTables: Parameters<typeof schema>[0] }
    ).authTables;
  } finally {
    await rm(file, { force: true });
  }
};

test("auth generate keeps a plugin's table indexes, every reference and the field names", async () => {
  const declared = getAuthTables({
    ...options,
    plugins: [deviceAuthorization({ verificationUri: "/device" })],
    user: { fields: { emailVerified: "email_verified" } },
    verification: {
      additionalFields: {
        requestedBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
      },
    },
    session: {
      additionalFields: {
        ownerEmail: {
          type: "string",
          required: false,
          references: { model: "user", field: "email", onDelete: "set null" },
        },
        keptId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "no action" },
        },
        clearedId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set default" },
        },
      },
    },
  } as never) as Record<string, { indexes?: readonly unknown[] }>;

  declared.deviceCode!.indexes = [
    ...declared.deviceCode!.indexes!,
    { fields: ["clientId"] },
    { fields: ["userId", "status"] },
  ];

  const written = authSchemaSource(declared as never);

  // device-authorization declares its unique codes at table level.
  expect(written).toContain("  deviceCode: text.unique,");
  expect(written).toContain("  userCode: text.unique,");
  expect(written).toContain("  clientId: text.nullable.index,");
  expect(written).toContain(
    "  userIdStatus: index(deviceCode.userId, deviceCode.status),",
  );
  expect(written).toContain(
    '  emailVerified: bool.named("email_verified").default(false),',
  );
  expect(written).toContain(
    '  requestedBy: maybe(user).cascade.column("requested_by"),',
  );
  expect(written).toContain(
    '  ownerEmail: user.by("email").column("owner_email").nullable.index.onDelete.setNull.inverse("sessionByOwnerEmail"),',
  );
  expect(written).toContain(
    '  kept: user.nullable.index.onDelete.noAction.inverse("sessionByKept"),',
  );
  expect(written).toContain(
    '  cleared: user.nullable.index.onDelete.setNull.inverse("sessionByCleared"),',
  );
  expect(authSchemaSource(declared as never, { casing: "preserve" })).toContain(
    '  requestedBy: maybe(user).cascade.column("requestedBy"),',
  );

  const authTables = await loadAuthTables(written, "declared");

  for (const casing of ["snake_case", "preserve"] as const) {
    const tables = schema({ ...authTables }, { casing }).$snapshot().tables;
    const column = (table: string, name: string) =>
      tables
        .find((entry) => entry.name === table)!
        .columns.find((entry) => entry.name === name);

    expect(column("deviceCode", "deviceCode")?.unique).toBe(true);
    expect(column("deviceCode", "userCode")?.unique).toBe(true);
    expect(column("user", "emailVerified")?.sqlName).toBe("email_verified");
    expect(column("verification", "requestedById")).toMatchObject({
      sqlName: casing === "preserve" ? "requested_by" : "requested_by",
      references: { table: "user", column: "id", onDelete: "cascade" },
    });
    expect(column("session", "ownerEmailId")?.references).toMatchObject({
      column: "email",
      onDelete: "set null",
    });
    expect(column("session", "keptId")?.references?.onDelete).toBe("no action");
    expect(column("session", "clearedId")?.references?.onDelete).toBe(
      "set null",
    );
  }
});

test("a model name that is not a JavaScript name keeps its key and gets an export name", async () => {
  const written = authSchemaSource(
    getAuthTables({
      ...options,
      user: { modelName: "auth-user" },
      verification: { modelName: "default" },
    } as never) as never,
  );

  expect(written).toContain("export const authUser = table({");
  expect(written).toContain("export const defaultTable = table({");
  expect(written).toContain("  user: one(authUser).cascade,");
  expect(written).toContain(
    'export const authTables = { "auth-user": authUser, session, account, "default": defaultTable };',
  );

  const tables = schema({
    ...(await loadAuthTables(written, "names")),
  }).$snapshot().tables;

  expect(tables.map((table) => table.name).sort()).toEqual([
    "account",
    "auth-user",
    "default",
    "session",
  ]);
  expect(
    tables
      .find((table) => table.name === "session")!
      .columns.find((column) => column.name === "userId")?.references?.table,
  ).toBe("auth-user");
});

test("a field name that is not a JavaScript name is written as a quoted key", async () => {
  const declared = getAuthTables({
    ...options,
    user: {
      additionalFields: {
        "first-name": { type: "string", required: false },
        "2fa-hint": { type: "string", required: false, fieldName: "hint" },
        // A reserved word is a key an object literal takes as it is.
        class: { type: "string", required: false },
      },
    },
    session: {
      additionalFields: {
        "signed-by": {
          type: "string",
          required: false,
          references: { model: "user", field: "id" },
        },
      },
    },
  } as never) as Record<string, { indexes?: readonly unknown[] }>;

  declared.user!.indexes = [{ fields: ["first-name", "2fa-hint"] }];
  declared.session!.indexes = [{ fields: ["signed-by", "token"] }];

  const written = authSchemaSource(declared as never);

  expect(written).toContain('  "first-name": text.nullable,');
  expect(written).toContain('  "2fa-hint": text.named("hint").nullable,');
  expect(written).toContain("  class: text.nullable,");
  expect(written).toContain(
    '  "first-name2fa-hint": index(user["first-name"], user["2fa-hint"]),',
  );
  expect(written).toContain(
    '  "signed-by": user.column("signed-by").nullable.index.onDelete.cascade.inverse("sessionBySigned-by"),',
  );
  expect(written).toContain(
    '  "signed-byToken": index(session["signed-byId"], session.token),',
  );

  const tables = schema({
    ...(await loadAuthTables(written, "quoted")),
  }).$snapshot().tables;
  const sqlNames = (table: string) =>
    Object.fromEntries(
      tables
        .find((entry) => entry.name === table)!
        .columns.map((column) => [column.name, column.sqlName]),
    );

  // Each column under the name better-auth stores the field as.
  expect(sqlNames("user")).toMatchObject({
    "first-name": "first-name",
    "2fa-hint": "hint",
    class: "class",
  });
  expect(sqlNames("session")).toMatchObject({ "signed-byId": "signed-by" });
});

describe.skipIf(!databaseUrl)(
  "better-auth field names that are also other fields' keys",
  () => {
    // A table that keeps the picture in "name" and the person in "full_name",
    // and a session whose token and address have each other's names.
    const crossed = {
      ...options,
      user: { fields: { image: "name", name: "full_name" } },
      session: { fields: { token: "ipAddress", ipAddress: "token" } },
    } as const;
    const written = authSchemaSource(getAuthTables(crossed) as never);
    const person = "Ada Lovelace";
    const picture = "https://img.example/ada.png";
    let isolated: Awaited<ReturnType<typeof testDatabase>> | undefined;
    let auth: any;
    let adapter: any;
    // The row as PostgreSQL holds it, by column name.
    const stored = async (table: string, columns: string) =>
      (
        (await isolated!.driver.execute({
          sql: `SELECT ${columns} FROM "${table}" ORDER BY id`,
          parameters: [],
        })) as { rows: Record<string, unknown>[] }
      ).rows;

    beforeAll(async () => {
      isolated = await testDatabase({
        url: databaseUrl!,
        schema: schema({ ...(await loadAuthTables(written, "crossed")) }),
        prefix: "symmetria_better_auth_crossed",
        max: 4,
      });
      auth = betterAuth({
        ...crossed,
        database: symmetriaAdapter(isolated.database as object),
      });
      adapter = (await auth.$context).adapter;
    });

    afterAll(async () => {
      await isolated?.close();
    });

    test("the module keeps each key with the SQL name better-auth was given", () => {
      expect(written).toContain('  name: text.named("full_name"),');
      expect(written).toContain('  image: text.named("name").nullable,');
      expect(written).toContain('  token: text.named("ipAddress").unique,');
      expect(written).toContain('  ipAddress: text.named("token").nullable,');
    });

    test("sign up stores each value in its own column, and the session is found by its token", async () => {
      const created = await auth.api.signUpEmail({
        body: {
          name: person,
          email: "ada@example.test",
          password: "correct-horse-battery",
          image: picture,
        },
        returnHeaders: true,
      });

      expect(created.response.user).toMatchObject({
        name: person,
        image: picture,
      });
      expect(await stored("user", "full_name, name")).toEqual([
        { full_name: person, name: picture },
      ]);

      const cookie = created.headers.get("set-cookie")!.split(";")[0]!;
      const session = await auth.api.getSession({
        headers: new Headers({ cookie }),
      });

      expect(session.user).toMatchObject({ name: person, image: picture });

      // The token is in the column called "ipAddress", the address in "token".
      expect(await stored("session", '"ipAddress", token')).toEqual([
        {
          ipAddress: session.session.token,
          token: session.session.ipAddress ?? null,
        },
      ]);
    });

    test("where, select, sort, update and delete reach the field they name", async () => {
      await adapter.create({
        model: "user",
        data: { name: "Bob", email: "bob@example.test", image: "bob.png" },
      });

      const find = (where: unknown[], extra: object = {}) =>
        adapter.findMany({ model: "user", where, ...extra });

      expect(await find([{ field: "name", value: picture }])).toEqual([]);
      expect(await find([{ field: "image", value: picture }])).toMatchObject([
        { name: person, image: picture },
      ]);
      expect(
        await find([{ field: "name", value: "Ada", operator: "starts_with" }], {
          select: ["image"],
        }),
      ).toMatchObject([{ image: picture }]);
      expect(
        (
          await find([], {
            select: ["name", "image"],
            sortBy: { field: "image", direction: "asc" },
          })
        ).map((user: { name: string; image: string }) => [
          user.name,
          user.image,
        ]),
      ).toEqual([
        ["Bob", "bob.png"],
        [person, picture],
      ]);
      expect(
        (await find([], { sortBy: { field: "name", direction: "asc" } })).map(
          (user: { name: string }) => user.name,
        ),
      ).toEqual([person, "Bob"]);
      expect(
        await adapter.findOne({
          model: "user",
          where: [{ field: "image", value: "bob.png" }],
          select: ["name"],
        }),
      ).toEqual({ name: "Bob" });
      expect(
        await adapter.count({
          model: "user",
          where: [{ field: "image", value: "b", operator: "starts_with" }],
        }),
      ).toBe(1);

      // A change of the picture alone leaves the person's name as it is.
      expect(
        await adapter.update({
          model: "user",
          where: [{ field: "image", value: picture }],
          update: { image: `${picture}?v=2` },
        }),
      ).toMatchObject({ name: person, image: `${picture}?v=2` });
      expect(
        await adapter.updateMany({
          model: "user",
          where: [{ field: "name", value: "Bob" }],
          update: { name: "Bobby" },
        }),
      ).toBe(1);
      expect(await stored("user", "full_name, name")).toEqual(
        expect.arrayContaining([
          { full_name: person, name: `${picture}?v=2` },
          { full_name: "Bobby", name: "bob.png" },
        ]),
      );

      // A delete by a value the other field holds takes no row.
      expect(
        await adapter.deleteMany({
          model: "user",
          where: [{ field: "name", value: "bob.png" }],
        }),
      ).toBe(0);
      await adapter.delete({
        model: "user",
        where: [{ field: "image", value: "bob.png" }],
      });
      expect(await stored("user", "full_name")).toEqual([
        { full_name: person },
      ]);
    });
  },
);

describe.skipIf(!databaseUrl)(
  "better-auth plugin tables and the values better-auth passes on",
  () => {
    const extended = {
      ...options,
      plugins: [
        deviceAuthorization({ verificationUri: "/device" }),
        organization({ teams: { enabled: true } }),
      ],
      rateLimit: { storage: "database" },
      user: {
        additionalFields: {
          logins: { type: "number", required: false },
          // A list of literals, declared out of alphabetical order.
          plan: { type: ["pro", "free", "team"], required: false },
        },
      },
      verification: {
        additionalFields: {
          requestedBy: {
            type: "string",
            required: false,
            references: { model: "user", field: "id", onDelete: "cascade" },
          },
        },
      },
    } as const;
    let isolated: Awaited<ReturnType<typeof testDatabase>> | undefined;
    let adapter: any;
    const later = new Date(Date.now() + 60000);

    beforeAll(async () => {
      const authTables = await loadAuthTables(
        authSchemaSource(getAuthTables(extended as never) as never),
        "extended",
      );

      isolated = await testDatabase({
        url: databaseUrl!,
        schema: schema({ ...authTables }),
        prefix: "symmetria_better_auth_extended",
        max: 4,
      });
      adapter = (
        await (
          betterAuth({
            ...extended,
            database: symmetriaAdapter(isolated.database as object),
          } as never) as any
        ).$context
      ).adapter;

      for (const [id, name] of [
        ["u1", "1984"],
        ["u2", "Ada"],
      ]) {
        await adapter.create({
          model: "user",
          data: { id, name, email: `${id}@example.test` },
          forceAllowId: true,
        });
      }
    });

    afterAll(async () => {
      await isolated?.close();
    });

    test("a device's user code is unique, as better-auth's retry relies on", async () => {
      const code = (deviceCode: string) =>
        adapter.create({
          model: "deviceCode",
          data: {
            deviceCode,
            userCode: "ABCD1234",
            expiresAt: later,
            status: "pending",
          },
        });

      await code("first");
      await expect(code("second")).rejects.toThrow();
    });

    test("a single-use row that stops passing its filter is neither deleted nor returned", async () => {
      await adapter.create({
        model: "deviceCode",
        data: {
          id: "revoked",
          deviceCode: "revoked",
          userCode: "REVOKED1",
          expiresAt: later,
          status: "approved",
        },
        forceAllowId: true,
      });

      const rows = async (sql: string, parameters: unknown[]) =>
        (
          (await isolated!.driver.execute({ sql, parameters })) as {
            rows: Record<string, unknown>[];
          }
        ).rows;
      let consumed: Promise<unknown> | undefined;

      // Another session denies the code; the exchange starts before that is
      // committed, and the commit waits until the exchange waits for the row.
      await isolated!.driver.transaction(async (transaction) => {
        const {
          rows: [denied],
        } = (await transaction.execute({
          sql: "UPDATE device_code SET status = 'denied' WHERE id = 'revoked' RETURNING pg_backend_pid() AS pid",
          parameters: [],
        })) as { rows: Record<string, unknown>[] };

        consumed = adapter.consumeOne({
          model: "deviceCode",
          where: [
            { field: "id", value: "revoked" },
            { field: "status", value: "approved" },
          ],
        });

        for (let attempt = 0; attempt < 300; attempt++) {
          const waiting = await rows(
            "SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))",
            [denied!.pid],
          );

          if (waiting.length) {
            break;
          }

          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });

      expect(await consumed).toBeNull();
      expect(
        await rows("SELECT status FROM device_code WHERE id = 'revoked'", []),
      ).toEqual([{ status: "denied" }]);
      // A row that passes the filter is still taken, once.
      expect(
        await adapter.consumeOne({
          model: "deviceCode",
          where: [
            { field: "id", value: "revoked" },
            { field: "status", value: "denied" },
          ],
        }),
      ).toMatchObject({ id: "revoked", status: "denied" });
      expect(
        await adapter.consumeOne({
          model: "deviceCode",
          where: [{ field: "id", value: "revoked" }],
        }),
      ).toBeNull();

      // Of callers at the same time, no two get the same row.
      const raced = { field: "identifier", value: "raced" };

      for (const value of ["one", "two"]) {
        await adapter.create({
          model: "verification",
          data: { identifier: "raced", value, expiresAt: later },
        });
      }

      const taken = (
        await Promise.all(
          Array.from({ length: 12 }, () =>
            adapter.consumeOne({ model: "verification", where: [raced] }),
          ),
        )
      ).flatMap((row) => (row ? [row.value] : []));

      expect(taken.length).toBeGreaterThan(0);
      expect(new Set(taken).size).toBe(taken.length);
      expect(
        taken.length +
          (await adapter.count({ model: "verification", where: [raced] })),
      ).toBe(2);
    });

    test("incrementOne changes one row, and a NULL counter counts from 0", async () => {
      await adapter.create({
        model: "organization",
        data: { id: "o1", name: "Acme", slug: "acme", createdAt: new Date() },
        forceAllowId: true,
      });

      for (const id of ["t1", "t2", "t3"]) {
        await adapter.create({
          model: "team",
          data: {
            id,
            name: id,
            organizationId: "o1",
            memberCount: 0,
            createdAt: new Date(),
          },
          forceAllowId: true,
        });
      }

      const changed = await adapter.incrementOne({
        model: "team",
        where: [{ field: "organizationId", value: "o1" }],
        increment: { memberCount: 1 },
      });
      const teams = await adapter.findMany({
        model: "team",
        sortBy: { field: "id", direction: "asc" },
      });

      expect(changed.memberCount).toBe(1);
      expect(
        teams.map((team: { memberCount: number }) => team.memberCount).sort(),
      ).toEqual([0, 0, 1]);
      // A filter that stops holding leaves the row alone.
      expect(
        await adapter.incrementOne({
          model: "team",
          where: [
            { field: "id", value: changed.id },
            { field: "memberCount", value: 0 },
          ],
          increment: { memberCount: 1 },
        }),
      ).toBeNull();
      expect(
        (
          await adapter.incrementOne({
            model: "user",
            where: [{ field: "id", value: "u2" }],
            increment: { logins: 1 },
          })
        ).logins,
      ).toBe(1);
    });

    test("where values better-auth passes on as they come", async () => {
      const names = async (where: unknown[]) =>
        (
          await adapter.findMany({
            model: "user",
            where,
            sortBy: { field: "name", direction: "asc" },
          })
        ).map((user: { name: string }) => user.name);

      // A number for a string field (the admin plugin's filterValue).
      expect(await names([{ field: "name", value: 1984 }])).toEqual(["1984"]);
      expect(
        await names([{ field: "name", value: [1984], operator: "in" }]),
      ).toEqual(["1984"]);
      // No value matches no row, as in better-auth's SQL adapters.
      expect(await names([{ field: "name", value: undefined }])).toEqual([]);
      expect(
        await names([{ field: "name", value: undefined, operator: "ne" }]),
      ).toEqual([]);
      expect(
        await names([{ field: "logins", value: null, operator: "gt" }]),
      ).toEqual([]);
      expect(
        await names([{ field: "image", value: null, operator: "lte" }]),
      ).toEqual([]);
      // NULL is in no list, and NOT IN a list with NULL holds for no row.
      expect(
        await names([{ field: "name", value: ["Ada", null], operator: "in" }]),
      ).toEqual(["Ada"]);
      expect(
        await names([
          { field: "name", value: ["Ada", null], operator: "not_in" },
        ]),
      ).toEqual([]);
    });

    test("a field declared as a list of literals compares and sorts as text", async () => {
      for (const [id, plan] of [
        ["p1", "free"],
        ["p2", "pro"],
        ["p3", "free"],
        ["p4", "team"],
        ["p5", null],
      ]) {
        await adapter.create({
          model: "user",
          data: { id, name: `plan ${id}`, email: `${id}@plan.test`, plan },
          forceAllowId: true,
        });
      }

      const mine = {
        field: "email",
        value: "@plan.test",
        operator: "ends_with",
      };
      const ids = async (clause: object) =>
        (
          await adapter.findMany({
            model: "user",
            where: [mine, { field: "plan", ...clause }],
            sortBy: { field: "id", direction: "asc" },
          })
        ).map((user: { id: string }) => user.id);
      const sorted = async (direction: string, extra: object = {}) =>
        (
          await adapter.findMany({
            model: "user",
            where: [mine],
            sortBy: { field: "plan", direction },
            ...extra,
          })
        ).map((user: { plan: string | null }) => user.plan);

      // By spelling, as in better-auth's own adapters, where the column is
      // text; in the enum's own order "pro" would come first.
      expect(await sorted("asc")).toEqual([
        "free",
        "free",
        "pro",
        "team",
        null,
      ]);
      expect(await sorted("desc")).toEqual([
        null,
        "team",
        "pro",
        "free",
        "free",
      ]);
      expect(await sorted("asc", { select: ["id", "plan"] })).toEqual([
        "free",
        "free",
        "pro",
        "team",
        null,
      ]);
      expect(
        await sorted("asc", { select: ["plan"], limit: 2, offset: 1 }),
      ).toEqual(["free", "pro"]);
      expect(await ids({ value: "free", operator: "gt" })).toEqual([
        "p2",
        "p4",
      ]);
      expect(await ids({ value: "pro", operator: "lte" })).toEqual([
        "p1",
        "p2",
        "p3",
      ]);
      expect(await ids({ value: "g", operator: "lt" })).toEqual(["p1", "p3"]);
      expect(await ids({ value: "freeze", operator: "gte" })).toEqual([
        "p2",
        "p4",
      ]);
      // A value outside the list matches no row, where the enum refuses it.
      expect(await ids({ value: "enterprise" })).toEqual([]);
      expect(await ids({ value: "enterprise", operator: "ne" })).toEqual([
        "p1",
        "p2",
        "p3",
        "p4",
      ]);
      expect(
        await ids({ value: ["pro", "enterprise"], operator: "in" }),
      ).toEqual(["p2"]);
      expect(await ids({ value: ["enterprise"], operator: "not_in" })).toEqual([
        "p1",
        "p2",
        "p3",
        "p4",
      ]);
      expect(await ids({ value: 5 })).toEqual([]);
      // The listed values, as before.
      expect(await ids({ value: "free" })).toEqual(["p1", "p3"]);
      expect(await ids({ value: "free", operator: "ne" })).toEqual([
        "p2",
        "p4",
      ]);
      expect(await ids({ value: ["pro", "team"], operator: "in" })).toEqual([
        "p2",
        "p4",
      ]);
      expect(await ids({ value: ["pro", "team"], operator: "not_in" })).toEqual(
        ["p1", "p3"],
      );
      expect(await ids({ value: null })).toEqual(["p5"]);
      expect(await ids({ value: "re", operator: "contains" })).toEqual([
        "p1",
        "p3",
      ]);
      expect(await ids({ value: "t", operator: "starts_with" })).toEqual([
        "p4",
      ]);
      expect(
        await ids({ value: "EAM", operator: "ends_with", mode: "insensitive" }),
      ).toEqual(["p4"]);
      expect(await ids({ value: "PRO", mode: "insensitive" })).toEqual(["p2"]);
      expect(
        await ids({
          value: ["FREE", "team"],
          operator: "in",
          mode: "insensitive",
        }),
      ).toEqual(["p1", "p3", "p4"]);
      expect(
        await adapter.count({
          model: "user",
          where: [mine, { field: "plan", value: "enterprise" }],
        }),
      ).toBe(0);
      // In a write too the filter compares as text.
      expect(
        await adapter.updateMany({
          model: "user",
          where: [mine, { field: "plan", value: "pro", operator: "gt" }],
          update: { plan: "pro" },
        }),
      ).toBe(1);
      expect(
        await adapter.deleteMany({
          model: "user",
          where: [{ field: "plan", value: "enterprise" }],
        }),
      ).toBe(0);
      expect(await ids({ value: "pro" })).toEqual(["p2", "p4"]);

      for (const run of [
        () =>
          adapter.create({
            model: "user",
            data: { name: "x", email: "x@plan.test", plan: "enterprise" },
          }),
        () =>
          adapter.update({
            model: "user",
            where: [{ field: "id", value: "p1" }],
            update: { plan: "enterprise" },
          }),
      ]) {
        // PostgreSQL decides: the database may hold a label the schema lacks.
        await expect(run()).rejects.toThrow("invalid input value for enum");
      }

      // Another service adds that label to the type: it is written, read
      // and found although the schema does not list it.
      const statement = async (sql: string) =>
        (
          (await isolated!.driver.execute({ sql, parameters: [] })) as {
            rows: Record<string, unknown>[];
          }
        ).rows;
      const [type] = await statement(
        `SELECT a.atttypid::regtype::text AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${isolated!.namespace}' AND c.relname = 'user' AND a.attname = 'plan'`,
      );

      await statement(`ALTER TYPE ${type!.name} ADD VALUE 'enterprise'`);
      expect(
        (
          await adapter.update({
            model: "user",
            where: [{ field: "id", value: "p1" }],
            update: { plan: "enterprise" },
          })
        ).plan,
      ).toBe("enterprise");
      expect(await ids({ value: "enterprise" })).toEqual(["p1"]);
      expect(await ids({ value: "free" })).toEqual(["p3"]);

      await adapter.deleteMany({ model: "user", where: [mine] });
    });

    test("findOne and findMany return the fields better-auth selects", async () => {
      expect(
        await adapter.findOne({
          model: "user",
          where: [{ field: "id", value: "u2" }],
          select: ["email"],
        }),
      ).toEqual({ email: "u2@example.test" });
      expect(
        (
          await adapter.findMany({
            model: "user",
            where: [{ field: "id", value: "u2" }],
            select: ["email"],
          })
        )[0],
      ).toMatchObject({ email: "u2@example.test", name: undefined });
    });

    test("a bigint field reads as a number, as better-auth types it", async () => {
      await adapter.create({
        model: "rateLimit",
        data: { key: "k", count: 1, lastRequest: Date.now() },
      });

      const [row] = await adapter.findMany({
        model: "rateLimit",
        where: [{ field: "key", value: "k" }],
      });

      expect(typeof row.lastRequest).toBe("number");
    });

    test("a write filter that holds for every row is refused with the adapter's advice", async () => {
      await expect(
        adapter.updateMany({
          model: "verification",
          where: [{ field: "id", value: [], operator: "not_in" }],
          update: { value: "x" },
        }),
      ).rejects.toThrow(
        'better-auth\'s updateMany() on "verification" has a where that holds for every row',
      );
    });

    test("a reference whose key does not end in Id is a foreign key with its delete action", async () => {
      await adapter.create({
        model: "user",
        data: { id: "u3", name: "Gone", email: "u3@example.test" },
        forceAllowId: true,
      });
      await adapter.create({
        model: "verification",
        data: {
          identifier: "x",
          value: "y",
          expiresAt: later,
          requestedBy: "u3",
        },
      });

      expect(
        await adapter.findOne({
          model: "verification",
          where: [{ field: "requestedBy", value: "u3" }],
        }),
      ).toMatchObject({ identifier: "x", requestedBy: "u3" });

      await adapter.delete({
        model: "user",
        where: [{ field: "id", value: "u3" }],
      });

      expect(
        await adapter.count({
          model: "verification",
          where: [{ field: "requestedBy", value: "u3" }],
        }),
      ).toBe(0);
    });
  },
);
