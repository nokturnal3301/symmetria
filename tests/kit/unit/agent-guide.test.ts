/**
 * Keeps the cheat sheet for coding agents (docs/agents.md) and the rules
 * `symmetria init` writes into a project true: the page's code is compiled
 * and run, the forms it warns against must fail, and what it names in prose
 * must exist. tests/support/agent-guide.ts says how the page is read.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import * as symmetria from "../../../packages/runtime/src";
import {
  createDatabase,
  link,
  many,
  maybe,
  one,
  schema,
  self,
  table,
  int,
  text,
  uuid,
} from "../../../packages/runtime/src";
import { testDatabase } from "../../../packages/kit/src/testing";
import { agentBlock, agentRules } from "../../../packages/kit/src/cli/agents";
import {
  FLAGS,
  parseCommandLine,
  requestedHelp,
  resolveCommand,
} from "../../../packages/kit/src/cli/options";
import {
  checkProgram,
  codeBlocks,
  codeSpans,
  emptyDriver,
  guidePath,
  guideProgram,
  loadProgram,
  proseOf,
  runMarked,
  unexpectedTypeErrors,
  type CheckedProgram,
  type GuideProgram,
  type LoadedProgram,
} from "../../support/agent-guide";

const databaseUrl = process.env.SYMMETRIA_TEST_DATABASE_URL;
const root = resolve(import.meta.dir, "../../..");
const markdown = await readFile(guidePath, "utf8");
const prose = proseOf(markdown);
const tsBlocks = codeBlocks(markdown).filter(
  ({ language }) => language === "ts",
);

let program: GuideProgram;
let checked: CheckedProgram;
let loaded: LoadedProgram;

beforeAll(async () => {
  program = guideProgram(markdown, Object.keys(symmetria));
  checked = await checkProgram(program);
  loaded = await loadProgram(checked.file);
});

afterAll(async () => {
  await loaded?.db.$close();
  await checked?.remove();
});

const json = async (path: string) =>
  JSON.parse(await readFile(resolve(root, path), "utf8"));

/** Every identifier the two packages' sources hold: what a name on the page can refer to. */
const sourceNames = async (): Promise<Set<string>> => {
  const names = new Set<string>();

  for (const directory of ["packages/runtime/src", "packages/kit/src"]) {
    for await (const file of new Bun.Glob("**/*.ts").scan(
      resolve(root, directory),
    )) {
      const source = await readFile(resolve(root, directory, file), "utf8");

      for (const [name] of source.matchAll(/[A-Za-z_$][\w$]*/g)) {
        names.add(name);
      }
    }
  }

  return names;
};

const identifiers = (code: string): string[] =>
  Array.from(
    code
      // What a string or a template holds names nothing.
      .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '""')
      .matchAll(/[A-Za-z_$][\w$]*/g),
    ([name]) => name,
  );

/** A span that is a name or a path of names: `count`, `.nullable`, `posts.none(...)`, `db.$transaction(...)`. */
const NAMES =
  /^\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\((?:\.\.\.)?\))?$/;

/** Runs a command line of the page through the CLI's own parser. */
const parses = (line: string): boolean => {
  const argumentsList = line
    .replace(/^(?:npx|bunx --bun) --package symmetria-kit /, "")
    .replace(/^symmetria ?/, "")
    .split(/\s+/)
    .filter(Boolean)
    // `<command>` stands for any command, `<name>` for a name of the reader's.
    .map((argument) =>
      argument === "<command>" ? "status" : argument.replace(/^<(\w+)>$/, "$1"),
    );

  try {
    const parsed = parseCommandLine(argumentsList);

    if (requestedHelp(parsed) === undefined) {
      resolveCommand(parsed, false);
    }

    return true;
  } catch {
    return false;
  }
};

test("the cheat sheet's code type-checks, and what it marks as wrong is a type error or throws", async () => {
  // Only the lines marked `// wrong:` may fail to type-check.
  expect(unexpectedTypeErrors(program, checked)).toEqual([]);

  const stand = createDatabase({
    schema: loaded.appSchema as never,
    driver: emptyDriver(),
  });
  const outcome = await runMarked(program, checked, loaded, stand);

  // Statements with `// => …` compile to SQL that ends as the page says.
  expect(outcome.mismatches).toEqual([]);
  expect(outcome.wrong.length).toBeGreaterThan(10);

  for (const form of outcome.wrong) {
    // A form the library came to accept leaves the page's list of mistakes.
    expect(
      [form.line, form.code, form.typeError ?? form.thrown],
      `docs/agents.md:${form.line} "${form.code}" neither is a type error nor throws`,
    ).toEqual([form.line, form.code, expect.any(String)]);
  }

  // The search block is built, never sent: it needs extensions and a model.
  expect(program.kinds).toContain("build");
  await loaded.__build(stand);
});

test.skipIf(!databaseUrl)(
  "with a database: the cheat sheet's program runs against PostgreSQL, block after block",
  async () => {
    const fixture = await testDatabase({
      url: databaseUrl!,
      schema: loaded.appSchema as never,
      prefix: "symmetria_agent_guide",
    });

    try {
      const database = fixture.database as unknown as {
        users: {
          insert(row: object): {
            returning(key: string): Promise<{ id: number }>;
          };
        };
        posts: { insert(row: object): Promise<unknown> };
      };
      // The page reads `db.posts.get(1)` before it writes anything.
      const author = await database.users
        .insert({ email: "seed@x.io", name: "Seed" })
        .returning("id");

      await database.posts.insert({
        title: "Typed SQL",
        authorId: author.id,
        views: 42,
        state: "published",
        price: "19.90",
        day: "2026-03-15",
      });
      await loaded.__run(fixture.database);
    } finally {
      await fixture.close();
    }
  },
);

test("the forms the cheat sheet names in prose build and compile", () => {
  const users = table({
    id: int.auto,
    name: text,
    posts: many,
    following: many,
    followers: many,
  });
  const posts = table({
    id: uuid.v4,
    title: text.nullable,
    labels: text.array,
    views: int.default(0).index,
    author: one(users.posts).cascade,
  }).named("articles");
  const comments = table({
    id: int.auto,
    post: one(posts),
    parent: maybe(self.replies),
    replies: many,
  });
  const follows = link(users.following, users.followers);
  const offline = schema(
    { users, posts, comments, follows },
    { rowSecurity: false },
  );
  const compiled = [
    offline.posts(({ id, comments }) => ({ id, replies: comments.count() }), {
      where: ({ views, title }) => [
        views.below(5),
        views.atMost(5),
        views.between(1, 5),
        views.in([1, 2]),
        views.notIn([3]),
        title.like("a%"),
        title.is(null),
      ],
      orderBy: { id: "asc" },
      limit: 1,
      forUpdate: { skipLocked: true },
    }),
    offline.users({
      where: ({ posts }) => [posts.none(), posts.every(({ id }) => id.is(""))],
    }),
    offline.users(({ id }) => ({ id })).cte("named")(({ id }) => ({ id })),
    offline.comments(({ parent }, { coalesce }) => ({
      parent: coalesce(parent.id, 0),
    })),
    offline.users(({ id }) => ({ id: id.minus(1).multiply(2).divide(3) })),
    offline.users.update({ name: "x" }).all(),
  ].map((query) => query.toSQL().sql);

  expect(compiled.join("\n")).toContain('FROM "articles"');
  expect(compiled[0]).toContain("FOR UPDATE SKIP LOCKED");
  // The key a relation declares cannot be declared again.
  expect(() =>
    schema({
      users: table({ id: int.auto, posts: many }),
      posts: (tables: { users: never }) =>
        table({ id: int.auto, authorId: int, author: tables.users }),
    } as never),
  ).toThrow('declares two columns named "author_id"');
});

test("the cheat sheet names entries, exports, errors, flags and commands the packages have", async () => {
  const spans = codeSpans(prose);
  const paths = (await json("tsconfig.json")).compilerOptions.paths as Record<
    string,
    [string]
  >;
  const published = new Set([
    ...Object.keys((await json("packages/runtime/package.json")).exports).map(
      (entry) => `symmetria${entry.slice(1)}`,
    ),
    ...Object.keys((await json("packages/kit/package.json")).exports).map(
      (entry) => `symmetria-kit${entry.slice(1)}`,
    ),
  ]);

  // Each entry is published, and the names listed after it are its exports.
  const entries = [
    ...prose.matchAll(/`(symmetria(?:-kit)?(?:\/[\w-]+)?)`(?: \(([^)]*)\))?/g),
  ];

  expect(entries.length).toBeGreaterThan(12);

  for (const [, entry, listed] of entries) {
    expect(published.has(entry!), `${entry} is not a published entry`).toBe(
      true,
    );

    const exported = await import(resolve(root, paths[entry!]![0]));

    for (const name of codeSpans(listed ?? "")) {
      expect(name in exported, `${entry} does not export ${name}`).toBe(true);
    }
  }

  // Error classes are exports, and a class has the code written after it.
  const classes = spans.filter((span) =>
    /^[A-Z]\w+(?:Error|Violation|Failure|Detected)$/.test(span),
  );

  expect(classes.length).toBeGreaterThan(8);

  for (const name of classes) {
    expect(name in symmetria, `symmetria does not export ${name}`).toBe(true);
  }

  for (const [, name, code] of prose.matchAll(
    /`(\w+Error)`\s+\(`(SYMMETRIA_\w+)`/g,
  )) {
    const failure = new (
      symmetria as unknown as Record<
        string,
        new (
          message: string,
          table: string,
        ) => { code: string }
      >
    )[name!]!("", "");

    expect([name, failure.code]).toEqual([name, code]);
  }

  // What a failure can be asked for.
  const violation = new symmetria.UniqueViolation(
    "",
    { kind: "unique", sqlState: "23505" },
    undefined,
  );

  expect(violation).toBeInstanceOf(symmetria.QueryError);
  expect(new symmetria.ValueError("", "null")).toMatchObject({
    code: "SYMMETRIA_INVALID_VALUE",
    problem: "null",
  });

  // Flags and command lines are the CLI's own.
  for (const flag of spans.filter((span) => /^--[a-z]/.test(span))) {
    expect(Object.keys(FLAGS)).toContain(flag.slice(2).split(" ")[0]!);
  }

  const commands = codeBlocks(markdown)
    .filter(({ language }) => language === "sh")
    .flatMap(({ code }) => code.split("\n"))
    .map((line) => line.replace(/\s+#.*$/, "").trim())
    .filter((line) => line && !line.startsWith("#"));

  expect(commands.length).toBeGreaterThan(8);

  for (const line of commands) {
    expect([line, parses(line)]).toEqual([line, true]);
  }

  expect(
    await readFile(
      resolve(root, "packages/kit/src/migrations/sql-lint.ts"),
      "utf8",
    ),
  ).toContain("symmetria: reviewed:");
  expect(spans).toContain("-- symmetria: reviewed: <reason>");

  // Every other name on the page is one the sources or the page's code have.
  const known = await sourceNames();
  const pageCode = new Set(tsBlocks.flatMap(({ code }) => identifiers(code)));
  const mistaken = new Set(
    program.wrong.flatMap(({ code }) => identifiers(code)),
  );
  // Words that stand for the reader's own names in a pattern.
  const placeholders = new Set(["a", "b", "v", "n", "pattern", "replies"]);
  const unknown = spans
    .filter((span) => !/^(?:--|symmetria|node_modules\/)/.test(span))
    .flatMap((span) =>
      identifiers(span)
        .filter(
          (name) =>
            !known.has(name) &&
            !pageCode.has(name) &&
            !mistaken.has(name) &&
            !placeholders.has(name),
        )
        .map((name) => `${name} in \`${span}\``),
    );

  expect(unknown).toEqual([]);
});

test("the cheat sheet states the supported versions and fits the short llms edition", async () => {
  const engines = (await json("package.json")).engines as Record<
    string,
    string
  >;
  const atLeast = (range: string) =>
    `${range.replace(">=", "").replace(/\.0$/, "")}+`;

  expect(markdown).toContain(`Node.js ${atLeast(engines.node!)}`);
  expect(markdown).toContain(`Bun ${atLeast(engines.bun!)}`);
  expect(markdown).toStartWith("# ");
  // The packages ship the page as AGENTS.md, which the page points at.
  expect(markdown).toContain("`node_modules/symmetria/AGENTS.md`");

  for (const name of ["runtime", "kit"]) {
    expect((await json(`packages/${name}/package.json`)).files).toContain(
      "AGENTS.md",
    );
  }

  // The site puts the page at the top of llms-small.txt, which has a size
  // limit (site/scripts/llms.ts): comments are dropped there, as here.
  const published = markdown
    .replace(/<!--[^]*?-->\n?/g, "")
    .replace(/\n{3,}/g, "\n\n");

  expect(Buffer.byteLength(published)).toBeLessThanOrEqual(17_000);
});

/**
 * The code spans of a text that the cheat sheet does not back: a command
 * line the CLI's parser refuses, a name neither the library nor the page
 * has, or code the page does not hold word for word (in a block that is
 * compiled and run, or in a line it marks as wrong, which must fail).
 */
const unbacked = async (rules: string): Promise<string[]> => {
  const pageCode = tsBlocks
    .map(({ code }) => code)
    .join("\n")
    .replace(/\s+/g, " ");
  const known = await sourceNames();
  const pageNames = new Set(tsBlocks.flatMap(({ code }) => identifiers(code)));

  return codeSpans(rules).filter((span) => {
    if (/^(?:symmetria|npx|bunx) /.test(span)) {
      return !parses(span);
    }

    // Checked with the packages' `files`, in the test above.
    if (/^node_modules\/symmetria(?:-kit)?\/AGENTS\.md$/.test(span)) {
      return false;
    }

    if (NAMES.test(span)) {
      return (
        !identifiers(span).every(
          (name) => known.has(name) || pageNames.has(name),
        ) &&
        !program.wrong.some(({ code }) =>
          identifiers(span).every((name) => identifiers(code).includes(name)),
        )
      );
    }

    return !pageCode.includes(span);
  });
};

/**
 * What a text calls silent is silent on the page: a statement there that
 * runs, with the SQL it sends written beside it. `===` is a type error only,
 * and the page has it among its wrong forms.
 */
const provenTraps = (rules: string) => {
  expect(rules).toContain("`||`");
  expect(markdown).toMatch(/^db\..* \|\| .*; \/\/ => /m);
  expect(rules).toContain("`===`");
  expect(program.wrong.some(({ code }) => code.includes(" === "))).toBe(true);
};

test("the rules init writes into a project quote the cheat sheet and name real commands", async () => {
  expect(await unbacked(agentRules)).toEqual([]);
  provenTraps(agentRules);
  expect(agentBlock.split("\n").length).toBeLessThanOrEqual(40);
});

test("context7.json indexes folders the repository has, and its rules quote the cheat sheet", async () => {
  const settings = (await json("context7.json")) as {
    folders: string[];
    excludeFolders: string[];
    rules: string[];
  };

  for (const folder of settings.folders) {
    expect(
      (await stat(resolve(root, folder))).isDirectory(),
      `${folder} is not a folder`,
    ).toBe(true);
  }

  // What is indexed is documentation, not tests, builds or sources.
  expect(settings.folders).toEqual(
    expect.arrayContaining(["docs", "examples"]),
  );
  expect(settings.excludeFolders).toEqual(
    expect.arrayContaining(["tests", "benchmarks", ".build", "node_modules"]),
  );
  expect(settings.rules.length).toBeGreaterThanOrEqual(5);
  expect(settings.rules.length).toBeLessThanOrEqual(6);
  expect(await unbacked(settings.rules.join("\n"))).toEqual([]);
  provenTraps(settings.rules.join("\n"));
});
