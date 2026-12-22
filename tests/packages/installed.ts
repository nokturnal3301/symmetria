import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, posix, resolve } from "node:path";
import { postgres } from "../support/postgres";

const root = resolve(import.meta.dir, "../..");
const temporaryRoot =
  process.env.SYMMETRIA_TEST_TMPDIR ?? join(tmpdir(), "symmetria");
await mkdir(temporaryRoot, { recursive: true });
const directory = await mkdtemp(join(temporaryRoot, "symmetria-packages-"));

const run = async (command: string[], cwd = directory, databaseUrl = "") => {
  const child = Bun.spawn(command, {
    cwd,
    timeout: 120_000,
    killSignal: "SIGKILL",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: databaseUrl, NO_COLOR: "1" },
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  assert.equal(status, 0, `${command.join(" ")}\n${stdout}\n${stderr}`);

  return stdout;
};

try {
  await run([process.execPath, "run", "build"], root);
  const tarballs: Record<string, string> = {};
  const runtimeManifest = await Bun.file(
    join(root, "packages/runtime/package.json"),
  ).json();
  const kitManifest = await Bun.file(
    join(root, "packages/kit/package.json"),
  ).json();
  assert.equal(kitManifest.version, runtimeManifest.version);
  assert.equal(kitManifest.peerDependencies.symmetria, runtimeManifest.version);

  for (const packageDirectory of ["runtime", "kit"]) {
    const packed = JSON.parse(
      await run(
        [
          "npm",
          "pack",
          "--ignore-scripts",
          "--json",
          "--pack-destination",
          directory,
        ],
        join(root, "packages", packageDirectory),
      ),
    ) as { name: string; filename: string; files: { path: string }[] }[];
    const archive = packed[0]!;
    assert(
      archive.files.every(
        (file) =>
          file.path.startsWith("dist/") ||
          ["package.json", "README.md", "AGENTS.md", "LICENSE"].includes(
            file.path,
          ),
      ),
    );
    // The cheat sheet for coding agents, where an agent looks for it.
    assert(archive.files.some((file) => file.path === "AGENTS.md"));
    assert(
      !archive.files.some(
        (file) => file.path.endsWith(".ts") && !file.path.endsWith(".d.ts"),
      ),
    );
    const readme = await Bun.file(
      join(root, "packages", packageDirectory, "README.md"),
    ).text();
    const links = [
      ...[...readme.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!),
      ...[...readme.matchAll(/(?:src|href|srcset)="([^"]+)"/g)].map(
        (match) => match[1]!,
      ),
    ];

    for (const link of links) {
      if (/^(?:https?:|mailto:|#)/.test(link)) {
        continue;
      }

      const path = posix.normalize(link.split("#")[0]!);
      assert(
        archive.files.some((file) => file.path === path),
        `${archive.name} README links outside its tarball: ${link}`,
      );
    }

    tarballs[archive.name] = `file:${join(directory, archive.filename)}`;
    console.log(`Packed ${archive.name}: ${archive.files.length} files`);
  }

  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { symmetria: tarballs.symmetria },
    }),
  );
  await run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await Bun.write(
    join(directory, "runtime-only.ts"),
    `import assert from "node:assert/strict";
import { createDatabase, schema, int, text } from "symmetria";
import { postgres } from "symmetria/bun";
const query = schema({ records: { id: int } }).records((record) => ({ id: record.id }));
assert.match((await query.inspect({ interactive: false })).sql, /SELECT/);
assert(!(await Bun.file("node_modules/symmetria-kit/package.json").exists()));
const driver = { execute: async () => [{ id: 1, name: "installed" }], close: async () => {} };
const database = createDatabase({ schema: schema({ records: { id: int.auto, name: text } }), driver });
try {
  const record = await database.records.insert({ name: "installed" }).returning((records) => [records.id, records.name]);
  assert.equal(record.name, "installed");
  assert.deepEqual(await database.records.byId(record.id).one(), record);
  assert.equal(typeof postgres, "function");
} finally {
  await database.$close();
}
`,
  );
  await run([process.execPath, "runtime-only.ts"]);
  await run([
    process.execPath,
    "build",
    "runtime-only.ts",
    "--target=bun",
    "--external=symmetria-kit/inspect",
    "--outdir=bundled",
    "--minify",
  ]);
  await run([process.execPath, "bundled/runtime-only.js"]);

  const rootPackage = await Bun.file(join(root, "package.json")).json();
  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: tarballs,
      // No @types/pg: the published declarations must compile with skipLibCheck off without it.
      devDependencies: {
        "@types/bun": rootPackage.devDependencies["@types/bun"],
      },
    }),
  );
  await run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await Bun.write(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        types: ["bun"],
        skipLibCheck: false,
      },
      include: ["smoke.ts", "symmetria.config.ts", "src/**/*.ts"],
    }),
  );
  await Bun.write(
    join(directory, "tsconfig.node.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
      },
      include: ["smoke.ts"],
    }),
  );
  await Bun.write(
    join(directory, "smoke.ts"),
    `import assert from "node:assert/strict";
import { createDatabase, schema, table, link, one, maybe, many, int, text, bigint, bool, jsonb, oneOf, index, rowNumber, prepare, createProfiler, NotFoundError, QueryError, UniqueViolation, type Transaction } from "symmetria";
import { postgres, type Driver } from "symmetria/driver";
import { vector, type Vector } from "symmetria/vector";
import { bm25, fullText, embedder } from "symmetria/search";
import { voyage4 } from "symmetria/voyage";
import { ollama } from "symmetria/ollama";
import { textEmbedding3Small } from "symmetria/openai";
import { embedV4 } from "symmetria/cohere";
import { geminiEmbedding } from "symmetria/google";
import { mistralEmbed } from "symmetria/mistral";
import { jinaV3 } from "symmetria/jina";
import { traced as withTracing } from "symmetria/opentelemetry";
import { createSchemaSQL, migrator, generateMigration, loadMigrationState, type MigrationState } from "symmetria-kit";
import { testDatabase } from "symmetria-kit/testing";

const users = table({ id: int.auto, email: text.unique });
assert.equal(typeof vector, "function");
assert.equal(typeof withTracing, "function");
const embeddings = table({ id: int.auto, embedding: vector(3) });
const embeddingRow: Vector | undefined = undefined;
void embeddings;
void embeddingRow;
const searched = table({ id: int.auto, title: text, body: text }).search((row) => ({
  about: { words: fullText({ A: row.title, B: row.body }), meaning: embedder(2, async (texts) => texts.map(() => [1, 0]))(row.body) },
  exact: { words: bm25(row.title) },
}));
const searchedSchema = schema({ searched }, { executor: async () => [] });
assert.deepEqual(searchedSchema.$snapshot().extensions, ["pg_search", "vector"]);
assert.equal(typeof searchedSchema.searched.search, "function");
assert.match((await searchedSchema.searched.search({ about: "words", limit: 2 }).toSQL()).sql, /FULL JOIN "search_about_words"/);
assert.equal(voyage4.model.size, 1024);
assert.equal(ollama("bge-m3").model.size, 1024);
assert.deepEqual([textEmbedding3Small, embedV4, geminiEmbedding, mistralEmbed, jinaV3].map((model) => model.model.size), [1536, 1536, 1536, 1024, 1024]);
const posts = table({ id: int.auto, author: users, title: text, views: bigint.default(0n), state: oneOf("draft", "published").default("draft") })
  .indexes((posts) => ({ authorTitle: index(posts.authorId, posts.title).unique }));
const model = schema({ users, posts });
const authors = table({ id: int.auto, name: text, books: many, drafts: many });
const genres = table({ id: int.auto, label: text.unique, books: many });
const books = table({ id: int.auto, title: text, author: one(authors.books), editor: maybe(authors.drafts).setNull, genres: many(genres.books) });
const library = schema({ authors, genres, books });
const featured = library.books(({ author, editor }) => ({
  author: author({ where: { name: "Ada" } }).name,
  editor: editor({ where: (user) => user.id.isNot(author.id) }).name,
}));
const featuredType: Promise<{ author: string | null; editor: string | null }[]> = null as unknown as ReturnType<typeof featured.execute>;
void featuredType;
assert.match(featured.toSQL().sql, /LEFT JOIN "authors".*"name" = \\$1/);
assert.equal(typeof link, "function");
const shelved = library.authors((author) => ({ name: author.name, books: author.books(({ title, genres }) => ({ title, genres: genres(({ label }) => ({ label })) })) }), { where: { name: "Ada" }, orderBy: { id: "desc" } });
assert.match(shelved.toSQL().sql, /"books_genres"/);
const shelvedType: Promise<{ name: string; books: { title: string; genres: { label: string }[] }[] }[]> = null as unknown as ReturnType<typeof shelved.execute>;
void shelvedType;
const whole = library.authors({ limit: 1 });
const wholeRow: Promise<{ id: number; name: string }[]> = null as unknown as ReturnType<typeof whole.execute>;
void wholeRow;
assert.match(library.books.upsert({ title: "x", authorId: 1 }, { by: "id" }).returning("id").toSQL().sql, /ON CONFLICT/);
assert.match(library.books.delete({ where: { id: 1 } }).toSQL().sql, /WHERE/);
// @ts-expect-error not a slot of authors
void (() => one(authors.pamphlets));
assert.equal(typeof library.authors.get, "function");
assert(new UniqueViolation("x", { kind: "unique", sqlState: "23505" }, undefined) instanceof QueryError);
assert.equal(typeof NotFoundError, "function");
const modern = model.users(({ email, posts }) => ({ email, posts: posts(({ title, views }) => ({ title, views }), { orderBy: ({ id }) => id.descending, limit: 3 }) }), { where: ({ email }) => email.is("ada"), limit: 20 });
assert.match(modern.toSQL().sql, /LIMIT 3/);
assert.deepEqual(modern.toSQL().parameters, ["ada"]);
const compact = model.users({ limit: 2 })(({ email, posts }) => ({ email, total: posts.sum.views }));
assert.match(compact.toSQL().sql, /SUM/);
const flatCard = model.users.shape(({ id, email }) => ({ id, email }));
const keyedWrite = model.users.by.email("ada").update({ email: "grace" }).returning(flatCard);
assert.match(keyedWrite.toSQL().sql, /UPDATE/);
const keyedWriteType: Promise<{ id: number; email: string }[]> = null as unknown as ReturnType<typeof keyedWrite.execute>;
void keyedWriteType;
const callableLookup = prepare({ id: int }, p => model.users.byId(p.id));
const callableType: Promise<{ id: number; email: string }[]> = null as unknown as ReturnType<typeof callableLookup>;
void callableType;
assert.deepEqual(callableLookup.toSQL({ id: 1 }).parameters, [1]);
const userCard = model.users.shape((user) => ({ email: user.email, total: user.posts.sum((post) => post.views) }));
const reusable = model.posts((post) => ({ author: post.author(userCard), state: post.state.match({ draft: "Draft", published: "Published" }) }));
const reusableType: Promise<{ author: { email: string; total: string | null } | null; state: "Draft" | "Published" }[]> = null as unknown as ReturnType<typeof reusable.execute>;
void reusableType;
const jsonColumn = jsonb<{ meta: { label: string } }>();
const sqlShape = model.users((user, { sql }) => {
  const value = sql.of(jsonColumn)\`'{}'::jsonb\`;
  // @ts-expect-error installed shape tools retain JSON path validation
  value.path("missing");
  return { active: sql.of(bool)\`TRUE\`, label: value.path("meta", "label") };
});
const sqlShapeType: Promise<{ active: boolean; label: string | null }[]> = null as unknown as ReturnType<typeof sqlShape.execute>;
void sqlShapeType;
assert.match(reusable.toSQL().sql, /CASE/);
assert.match(model.posts.update((post) => ({ views: post.views.plus(1n) })).where((post) => post.id.is(1)).returning((post) => ({ views: post.views })).toSQL().sql, /RETURNING/);
const shape = model.users((user, { leftJoin }) => {
  const post = leftJoin(model.posts.as("latest"), (post) => post.authorId.is(user.id));
  return { email: user.email, title: post.title, posts: user.posts((post) => ({ views: post.views }), { limit: 2 }) };
});
const shapeType: Promise<{ email: string; title: string | null; posts: { views: bigint }[] }[]> = null as unknown as ReturnType<typeof shape.execute>;
void shapeType;
assert.match(shape.toSQL().sql, /LEFT JOIN/);
const smartShape = model.posts((post, { join, count }) => {
  const author = join(post.authorId);
  return { email: author.email, total: count() };
}, { groupBy: (post) => [post.author.email] });
const smartShapeType: Promise<{ email: string; total: number }[]> = null as unknown as ReturnType<typeof smartShape.execute>;
void smartShapeType;
const scalarShape = model.users((user) => ({ id: user.id })).scalar();
assert.match(model.posts((post) => ({ id: post.id, scalar: scalarShape })).toSQL().sql, /SELECT/);
const lookup = model.users.by.email("ada")((user) => ({ id: user.id }));
const expected: Promise<{ id: number }[]> = null as unknown as ReturnType<typeof lookup.execute>;
void expected;
model.posts.by.authorTitle({ authorId: 1, title: "First" });
const nested = model.users.insert({ email: "ada", posts: { create: [{ title: "First" }] } }).returning((users) => [users.id]);
const nestedType: Promise<{ id: number }> = null as unknown as ReturnType<typeof nested.execute>;
void nestedType;
const findUser = (transaction: Transaction<typeof model>, email: string) => transaction.users.by.email(email).one();
const verifyTypes = (transaction: Transaction<typeof model>) => {
  // @ts-expect-error a pool-bound schema is not a reserved transaction
  findUser(model, "ada");
  // @ts-expect-error an installed transaction type cannot close the pool
  transaction.$close();
  // @ts-expect-error an installed transaction type retains scalar column types
  transaction.users.update({ email: 123 });
  // @ts-expect-error missing part of a composite key
  model.posts.by.authorTitle({ authorId: 1 });
  // @ts-expect-error non-unique field
  model.posts.by.title("First");
  // @ts-expect-error required author must be supplied
  model.posts.insert({ title: "First" });
};
void verifyTypes;
const ranked = model.posts((post) => ({ id: post.id, position: rowNumber().over({ orderBy: post.id.ascending }) })).cte("ranked");
assert.match(ranked((post) => ({ id: post.id }), { where: (post) => post.position.is(1) }).toSQL().sql, /^WITH/);
assert.deepEqual(prepare({ email: text }, (parameters) => model.users.by.email(parameters.email)).toSQL({ email: "ada" }).parameters, ["ada"]);
assert(createSchemaSQL(model.$snapshot()).length > 0);
const profiler = createProfiler();
const driver: Driver = { execute: async () => [{ id: 1 }], close: async () => {} };
const custom = createDatabase({ schema: model, driver });
assert.match(custom.users.byId(1).toSQL().sql, /\\$1/);
const traced = schema({ records: { id: int } }, { driver: profiler.driver(driver) });
await profiler.trace("smoke", () => traced.records((record) => ({ id: record.id })).execute());
assert.equal(profiler.snapshot()[0]!.queries.length, 1);
const { inspectQueryScreen } = await import("symmetria-kit/inspect");
assert.equal(typeof inspectQueryScreen, "function");
assert.equal(typeof testDatabase, "function");
const migrationState: MigrationState = await loadMigrationState("migrations");
assert.equal(migrationState.migrations[0]?.id, "000001_initial");
assert.equal(migrationState.snapshot.tables[0]?.name, "users");

if (process.env.SYMMETRIA_TEST_DATABASE_URL) {
  const fixture = await testDatabase({ url: process.env.SYMMETRIA_TEST_DATABASE_URL, schema: model });
  try {
    const user = await fixture.database.users.insert({ email: "fixture" }).returning((users) => [users.id]);
    assert.equal((await fixture.database.users.byId(user.id).one()).email, "fixture");
  } finally {
    await fixture.close();
  }
  const admin = postgres(process.env.SYMMETRIA_TEST_DATABASE_URL);
  const namespace = "symmetria_package_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(process.env.SYMMETRIA_TEST_DATABASE_URL);
  url.searchParams.set("options", "-c search_path=" + namespace);
  const connection = postgres(url.toString());

  try {
    await admin.execute({ sql: 'CREATE SCHEMA "' + namespace + '"', parameters: [] });
    await generateMigration({ directory: "package-migrations", name: "initial", snapshot: model.$snapshot() });
    const migration = migrator({ driver: connection, directory: "package-migrations", metadataSchema: namespace });
    await migration.migrate();
    const database = createDatabase({ schema: model, driver: connection });
    const user = await database.users.insert({ email: "ada", posts: { create: [{ title: "First", views: 9007199254740993n }] } }).returning((users) => [users.id]);
    assert(user);
    assert.equal((await database.users.by.email("ada").one()).id, user.id);
    assert.equal((await database.$transaction((transaction) => findUser(transaction, "ada"))).id, user.id);
    assert.equal((await database.posts((post) => ({ views: post.views })).one()).views, 9007199254740993n);
    assert.deepEqual(await database.users((user) => ({ email: user.email, posts: user.posts((post) => ({ title: post.title, views: post.views })) })), [{ email: "ada", posts: [{ title: "First", views: 9007199254740993n }] }]);
    await migration.rollback();
  } finally {
    await connection.close();
    await admin.execute({ sql: 'DROP SCHEMA "' + namespace + '" CASCADE', parameters: [] });
    await admin.close();
  }
}
console.log("Installed package runtime and declarations verified.");
`,
  );

  const binary = join(directory, "node_modules/.bin/symmetria");
  assert.match(await run([binary, "--help"]), /profile/);
  const initialized = await run([binary, "init"]);
  assert.match(
    initialized,
    /npx --package symmetria-kit symmetria generate initial/,
  );
  assert.match(initialized, /npx --package symmetria-kit symmetria migrate/);
  assert.match(initialized, /npx --package symmetria-kit symmetria adopt/);
  assert.match(await run([binary, "init"]), /nothing to create/);
  await run([binary, "generate", "initial", "--json"]);
  assert.match(await run([binary, "diff"]), /No schema changes/);
  await run([binary, "inspect", "users", "--json"]);
  await run([join(root, "node_modules/.bin/tsc"), "--noEmit"]);
  await run([join(root, "node_modules/.bin/tsc"), "-p", "tsconfig.node.json"]);

  // Declaration output. A project with `declaration: true` (project
  // references, a database package of a monorepo) writes the types of its
  // tables, schema, shapes and queries into `.d.ts` files, and those can only
  // mention names the published entry exports. declarations.ts is compiled
  // that way against the installed package, and declarations-use.ts against
  // the emitted file, with the row types it expects.
  for (const name of ["declarations.ts", "declarations-use.ts"]) {
    await Bun.write(
      join(directory, "declared", name),
      await Bun.file(join(import.meta.dir, name)).text(),
    );
  }
  await Bun.write(
    join(directory, "tsconfig.declarations.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: {
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        rootDir: "declared",
        outDir: "emitted",
      },
      include: ["declared/declarations.ts"],
    }),
  );
  await Bun.write(
    join(directory, "tsconfig.emitted.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      include: ["emitted/declarations.d.ts", "emitted/declarations-use.ts"],
    }),
  );
  // Each line of compilers writes an inferred type in a way of its own, so
  // the two steps run with the workspace's TypeScript and with every other
  // one at hand: a 5.x or 6.x in the workspace's package store, and the
  // compilers named in SYMMETRIA_TEST_TSC (paths of `tsc` scripts, separated
  // like the entries of PATH). A compiler that does not answer within the
  // time `run` allows fails the test, as an error does.
  const compilers: string[][] = [
    [join(root, "node_modules/.bin/tsc")],
    ...[
      ...new Bun.Glob(
        "node_modules/.bun/typescript@[56].*/node_modules/typescript/bin/tsc",
      ).scanSync({ cwd: root, absolute: true, onlyFiles: false }),
      ...(process.env.SYMMETRIA_TEST_TSC ?? "")
        .split(delimiter)
        .filter((path) => path !== "")
        .map((path) => resolve(root, path)),
    ].map((path) => ["node", path]),
  ];
  const declared: string[] = [];

  for (const compiler of compilers) {
    await rm(join(directory, "emitted"), { recursive: true, force: true });
    await run([...compiler, "-p", "tsconfig.declarations.json"]);
    await Bun.write(
      join(directory, "emitted/declarations-use.ts"),
      await Bun.file(join(directory, "declared/declarations-use.ts")).text(),
    );
    await run([...compiler, "-p", "tsconfig.emitted.json"]);
    declared.push((await run([...compiler, "--version"])).trim());
  }

  console.log(`Declarations emitted and used with ${declared.join(", ")}.`);

  // The bundler renames a type whose name another declaration or a type
  // parameter of any module also has (`Columns` became `Columns$1`), and the
  // renamed name is what errors and hovers print. Give such a type a name of
  // its own and export it under the public one.
  const renamed = new Set<string>();
  for (const file of new Bun.Glob("*.d.ts").scanSync(
    join(directory, "node_modules/symmetria/dist"),
  )) {
    const text = await Bun.file(
      join(directory, "node_modules/symmetria/dist", file),
    ).text();
    for (const match of text.matchAll(/\b[A-Za-z_]\w*\$\d+\b/g)) {
      renamed.add(match[0]);
    }
  }
  assert.deepEqual([...renamed].sort(), []);
  console.log(await run([process.execPath, "smoke.ts"]));
  console.log(await run(["node", "smoke.ts"]));

  // Execute the actual README snippets against the packed packages. A schema
  // written to the wrong path can otherwise leave init's example in use.
  const url = process.env.SYMMETRIA_TEST_DATABASE_URL;
  if (url) {
    const admin = postgres({ url });
    const name = `quickstart_${crypto.randomUUID().replaceAll("-", "")}`;
    const address = new URL(url);
    address.pathname = `/${name}`;
    const target = address.toString();
    const quick = join(directory, "quickstart");
    const existing = join(directory, "existing");
    await mkdir(quick);
    await mkdir(existing);
    const readme = await Bun.file(join(root, "README.md")).text();
    const snippets = Array.from(
      readme.matchAll(
        /```ts\n(\/\/ src\/database\/(?:schema|read)\.ts\n[^]*?)```/g,
      ),
      (m) => m[1]!,
    );
    assert.equal(snippets.length, 2);
    await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });
    try {
      await run([binary, "init"], quick, target);
      for (const code of snippets) {
        await Bun.write(join(quick, code.split("\n")[0]!.slice(3)), code);
      }
      await run([binary, "generate", "initial"], quick, target);
      await run([binary, "migrate"], quick, target);
      assert.equal(
        (await run(["node", "src/database/read.ts"], quick, target)).trim(),
        "[]",
      );
      await admin.execute({ sql: `DROP DATABASE "${name}"`, parameters: [] });
      await admin.execute({ sql: `CREATE DATABASE "${name}"`, parameters: [] });
      const connection = postgres({ url: target });
      try {
        await connection.execute({
          sql: `CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL)`,
          parameters: [],
        });
        await connection.execute({
          sql: `INSERT INTO customers VALUES (1,'Ada'), (2,'Grace')`,
          parameters: [],
        });
        for (const args of [
          ["pull", "src/database/schema.ts"],
          ["init"],
          ["drift", "--strict"],
          ["generate", "initial"],
          ["adopt"],
        ]) {
          await run([binary, ...args], existing, target);
        }
        await Bun.write(
          join(existing, "read.ts"),
          `import { db } from "./src/database/index.ts";
try { console.log(JSON.stringify(await db.customers({orderBy:{id:"asc"}}))); } finally { await db.$close(); }`,
        );
        assert.deepEqual(
          JSON.parse(await run(["node", "read.ts"], existing, target)),
          [
            { id: 1, name: "Ada" },
            { id: 2, name: "Grace" },
          ],
        );
      } finally {
        await connection.close();
      }
    } finally {
      await admin.execute({
        sql: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
        parameters: [],
      });
      await admin.close();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
