/**
 * The agent cheat sheet (docs/agents.md) as a program: its TypeScript blocks
 * become one module that is type-checked and run, so what the page shows is
 * what the library does.
 *
 * How the page is read:
 * - The first `ts` block is the setup (imports, tables, `appSchema`, `db`) and
 *   stays at the top level. The later blocks become three functions that
 *   receive `db`, so the test chooses the database: a stand-in that answers
 *   every statement with no rows, or a real PostgreSQL.
 * - `// wrong: <expression>` is a form the page tells the reader not to
 *   write. It must be a type error, or throw or reject when it is evaluated.
 * - A statement followed by `// => <text>` type-checks, compiles, and its SQL
 *   ends with the text (`// => no WHERE`: the SQL has no such clause). The
 *   statement is an expression or a `const` declaration, whose value is then
 *   what compiles; after any other statement the mark is an error.
 * - The blocks with either mark are one function, run against the stand-in,
 *   and each of their statements is one line.
 * - A block that starts with `// Needs extensions` is type-checked and built,
 *   never sent to a database.
 * - Every other block is part of one program, in the order of the page: a
 *   later block can use what an earlier one declared. It runs against
 *   PostgreSQL.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  Driver,
  TransactionDriver,
} from "../../packages/runtime/src/entries/driver";

const root = resolve(import.meta.dir, "../..");

export const guidePath = join(root, "docs/agents.md");

export type GuideBlock = {
  readonly language: string;
  readonly code: string;
  /** The line of the page the block's first line of code is on. */
  readonly line: number;
};

/** The fenced code blocks of a Markdown page. */
export const codeBlocks = (markdown: string): GuideBlock[] => {
  const blocks: GuideBlock[] = [];
  const lines = markdown.split("\n");
  let open: { language: string; line: number; code: string[] } | undefined;

  lines.forEach((text, index) => {
    const fence = /^```(\w*)\s*$/.exec(text);

    if (open && fence && !fence[1]) {
      blocks.push({
        language: open.language,
        code: open.code.join("\n"),
        line: open.line,
      });
      open = undefined;
    } else if (!open && fence) {
      open = { language: fence[1]!, line: index + 2, code: [] };
    } else if (open) {
      open.code.push(text);
    }
  });

  return blocks;
};

/** The text of a page outside its fenced code blocks. */
export const proseOf = (markdown: string): string => {
  let fenced = false;

  return markdown
    .split("\n")
    .filter((text) => {
      if (/^```/.test(text)) {
        fenced = !fenced;

        return false;
      }

      return !fenced;
    })
    .join("\n");
};

/** The inline code spans of prose, without their backticks. */
export const codeSpans = (prose: string): string[] =>
  Array.from(prose.matchAll(/(`+)((?:(?!\1)[^])+?)\1(?!`)/g), (match) =>
    match[2]!.trim().replace(/\s+/g, " "),
  );

export type BlockKind = "run" | "marked" | "build";

export type Wrong = {
  /** The expression the page says not to write. */
  readonly code: string;
  /** Its line on the page. */
  readonly line: number;
  /** Its line in the generated module, where a type error for it is reported. */
  readonly generatedLine: number;
};

export type GuideProgram = {
  readonly source: string;
  /**
   * The same module, line for line, with the imports the page itself writes
   * and nothing else, and without the wrong forms: a name the page uses and
   * forgot to import is a type error here.
   */
  readonly strictSource: string;
  /** What each block after the setup is, in the order of the page. */
  readonly kinds: readonly BlockKind[];
  readonly wrong: readonly Wrong[];
  /** For a line of the generated module, the line of the page it came from. */
  readonly pageLine: (generatedLine: number) => number | undefined;
};

const STATEMENT_KEYWORD =
  /^(?:import|export|const|let|var|if|for|try|return|function|class|type|interface|throw|do|while|switch|void)\b/;

/**
 * The module the page's `ts` blocks make. `exported` are the value exports of
 * `symmetria`: all of them are imported, so that a wrong form which calls
 * `eq()` or `desc()` fails because the library has no such export, not
 * because the page forgot an import. The page's own code is checked a second
 * time without them (`strictSource`).
 */
export const guideProgram = (
  markdown: string,
  exported: readonly string[],
): GuideProgram => {
  const blocks = codeBlocks(markdown).filter(({ language }) =>
    ["ts", "typescript"].includes(language),
  );
  const [setup, ...rest] = blocks;

  if (!setup) {
    throw new Error("docs/agents.md has no ts block");
  }

  const imports = new Set<string>();
  const imported = new Set<string>();
  const body = (block: GuideBlock) =>
    block.code.split("\n").map((text, index) => {
      const statement =
        /^import\s+\{([^}]*)\}\s+from\s+"([^"]+)";?\s*(?:\/\/.*)?$/.exec(text);

      if (!statement) {
        if (/^import\b/.test(text)) {
          throw new Error(
            `docs/agents.md:${block.line + index}: write an import on one line, as import { a, b } from "module"`,
          );
        }

        return { text, line: block.line + index };
      }

      imports.add(`import {${statement[1]}} from "${statement[2]}";`);

      for (const name of statement[1]!.split(",")) {
        imported.add(
          name
            .trim()
            .split(/\s+as\s+/)
            .at(-1)!,
        );
      }

      return { text: "", line: block.line + index };
    });

  const setupBody = body(setup);
  const restBodies = rest.map(body);
  const output: string[] = [];
  // Lines that only the wrong forms need: blank in the strict module.
  const lenient = new Set<number>();
  const origin: (number | undefined)[] = [];
  const emit = (text: string, line?: number) => {
    output.push(text);
    origin.push(line);
  };
  const wrong: Wrong[] = [];
  const kinds: BlockKind[] = [];

  for (const statement of imports) {
    emit(statement);
  }

  const others = exported.filter(
    (name) => !imported.has(name) && /^[A-Za-z_$][\w$]*$/.test(name),
  );

  lenient.add(output.length);
  emit(`import { ${others.join(", ")} } from "symmetria";`);
  emit(`import type { Transaction as __Transaction } from "symmetria";`);

  for (const { text, line } of setupBody) {
    emit(text, line);
  }

  emit("export type __Database = typeof db;");
  emit("export type __Tools = {");
  emit("  wrong(line: number, form: () => Promise<{ value: unknown }>): void;");
  emit("  right<Value>(line: number, value: Value, ends?: string): Value;");
  emit("};");
  emit("void (0 as unknown as __Transaction<typeof db>);");

  const kindOf = (block: GuideBlock, lines: { text: string }[]): BlockKind =>
    lines.some(({ text }) => /\/\/ (?:wrong:|=>)/.test(text))
      ? "marked"
      : /^\/\/ Needs extensions\b/.test(block.code)
        ? "build"
        : "run";

  rest.forEach((block, index) => {
    kinds.push(kindOf(block, restBodies[index]!));
  });

  const marked = (text: string, line: number): string => {
    const mistaken = /^\/\/ wrong: (.+)$/.exec(text);

    if (mistaken) {
      wrong.push({
        code: mistaken[1]!,
        line,
        generatedLine: output.length + 1,
      });
      lenient.add(output.length);

      return `__tools.wrong(${line}, async () => ({ value: ${mistaken[1]} }));`;
    }

    if (!text.trim() || /^\/\//.test(text)) {
      return text;
    }

    const statement = /^(await )?(.+?);(?:\s*\/\/ (.*))?$/.exec(text);

    if (/^\s/.test(text) || !statement) {
      throw new Error(
        `docs/agents.md:${line}: in a block with "// wrong:" or "// =>" marks, write each statement on one line`,
      );
    }

    const expectation = /^=> (.+)$/.exec(statement[3] ?? "")?.[1];

    if (!STATEMENT_KEYWORD.test(text)) {
      return `${statement[1] ?? ""}__tools.right(${line}, ${statement[2]}${expectation === undefined ? "" : `, ${JSON.stringify(expectation)}`});`;
    }

    if (expectation === undefined) {
      return text;
    }

    // `const query = db.posts(…); // => …`: the mark is about the value the
    // declaration takes, which is compared as an expression statement's is.
    // The `=` of the declaration is the first one that is no part of `=>`,
    // `==`, `<=`, `>=` or `!=`.
    const declared =
      /^((?:const|let|var)\s+[^=]*?[^=!<>]=)(?![=>])\s*(await\s+)?(.+)$/.exec(
        statement[2]!,
      );

    if (!declared) {
      throw new Error(
        `docs/agents.md:${line}: the "// =>" mark after this statement is never compared: write it after an expression or after a const declaration`,
      );
    }

    return `${declared[1]} ${declared[2] ?? ""}__tools.right(${line}, ${declared[3]}, ${JSON.stringify(expectation)});`;
  };

  for (const [name, kind, parameters] of [
    ["__run", "run", "db: __Database"],
    ["__marked", "marked", "db: __Database, __tools: __Tools"],
    ["__build", "build", "db: __Database"],
  ] as const) {
    emit(`export const ${name} = async (${parameters}): Promise<void> => {`);
    emit("void db;");

    rest.forEach((_, index) => {
      if (kinds[index] !== kind) {
        return;
      }

      for (const { text, line } of restBodies[index]!) {
        emit(kind === "marked" ? marked(text, line) : text, line);
      }
    });

    emit("};");
  }

  return {
    source: `${output.join("\n")}\n`,
    strictSource: `${output.map((text, index) => (lenient.has(index) ? "" : text)).join("\n")}\n`,
    kinds,
    wrong,
    pageLine: (generatedLine) => origin[generatedLine - 1],
  };
};

export type TypeError = {
  readonly generatedLine: number;
  readonly code: string;
  readonly message: string;
};

export type CheckedProgram = {
  readonly directory: string;
  readonly file: string;
  /** Type errors of the module with every export in scope: those of the wrong forms. */
  readonly typeErrors: readonly TypeError[];
  /** Type errors of the page's own code with the page's own imports. */
  readonly strictErrors: readonly TypeError[];
  readonly remove: () => Promise<void>;
};

/**
 * Writes the generated modules next to a tsconfig that extends the
 * workspace's (so `symmetria` is the source, as in the CLI tests) and
 * type-checks them.
 */
export const checkProgram = async ({
  source,
  strictSource,
}: Pick<GuideProgram, "source" | "strictSource">): Promise<CheckedProgram> => {
  const base = process.env.SYMMETRIA_TEST_TMPDIR ?? join(tmpdir(), "symmetria");

  await mkdir(base, { recursive: true });

  const directory = await mkdtemp(join(base, "symmetria-agent-guide-"));
  const file = join(directory, "guide.ts");

  await writeFile(file, source);
  await writeFile(join(directory, "strict.ts"), strictSource);
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.json"),
      compilerOptions: {
        noEmit: true,
        typeRoots: [join(root, "node_modules/@types")],
      },
      include: ["guide.ts", "strict.ts"],
      exclude: [],
    }),
  );

  const compiler = Bun.spawn(
    [join(root, "node_modules/.bin/tsc"), "-p", directory, "--pretty", "false"],
    { cwd: directory, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(compiler.stdout).text(),
    new Response(compiler.stderr).text(),
    compiler.exited,
  ]);
  const typeErrors: TypeError[] = [];
  const strictErrors: TypeError[] = [];
  const unread: string[] = [];

  for (const text of `${stdout}\n${stderr}`.split("\n")) {
    const reported = /^(.*?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(text);
    const errors = reported?.[1]!.endsWith("guide.ts")
      ? typeErrors
      : reported?.[1]!.endsWith("strict.ts")
        ? strictErrors
        : undefined;

    if (reported && errors) {
      errors.push({
        generatedLine: Number(reported[2]),
        code: reported[3]!,
        message: reported[4]!,
      });
    } else if (/error TS\d+/.test(text)) {
      unread.push(text);
    }
  }

  if (unread.length) {
    throw new Error(
      `the cheat sheet's program did not type-check outside its own file:\n${unread.join("\n")}`,
    );
  }

  return {
    directory,
    file,
    typeErrors,
    strictErrors,
    remove: () => rm(directory, { recursive: true, force: true }),
  };
};

export type LoadedProgram = {
  readonly appSchema: unknown;
  readonly db: { $close(): Promise<void> };
  /** The page's program: every block that is neither marked nor build-only. */
  readonly __run: (db: unknown) => Promise<void>;
  readonly __marked: (
    db: unknown,
    tools: {
      wrong(line: number, form: () => Promise<{ value: unknown }>): void;
      right<Value>(line: number, value: Value, ends?: string): Value;
    },
  ) => Promise<void>;
  readonly __build: (db: unknown) => Promise<void>;
};

/**
 * Imports a checked module. The page's own `db` reads `DATABASE_URL` when
 * the module loads and would connect when a query runs; the tests pass
 * another database to every block, so it never does, and any address will
 * do. The variable is put back as it was: other tests share the process.
 */
export const loadProgram = async (file: string): Promise<LoadedProgram> => {
  const previous = process.env.DATABASE_URL;

  process.env.DATABASE_URL = "postgres://localhost:5432/unused";

  try {
    return (await import(pathToFileURL(file).href)) as LoadedProgram;
  } finally {
    if (previous === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previous;
    }
  }
};

/** A driver that accepts every statement and answers with no rows. */
export const emptyDriver = (): Driver => {
  const execute = async () => ({ rows: [], affectedRows: 0 });
  const transaction: TransactionDriver = {
    execute,
    transaction: (callback) => callback(transaction),
  };

  return {
    execute,
    close: async () => {},
    transaction: (callback) => callback(transaction),
  };
};

/** The SQL of a built query, on one line. */
const compiled = (value: unknown): string | undefined => {
  if (
    (typeof value !== "object" && typeof value !== "function") ||
    value === null ||
    typeof (value as { toSQL?: unknown }).toSQL !== "function"
  ) {
    return undefined;
  }

  const result = (value as { toSQL(): { sql?: unknown } }).toSQL();

  return typeof result.sql === "string"
    ? result.sql.replace(/\s+/g, " ").trim()
    : undefined;
};

export type WrongOutcome = Wrong & {
  readonly typeError: string | undefined;
  /** What evaluating the form did: the error's text, or undefined when it ran. */
  readonly thrown: string | undefined;
};

export type MarkedOutcome = {
  readonly wrong: readonly WrongOutcome[];
  /** Statements whose SQL does not end as the page says: one message each. */
  readonly mismatches: readonly string[];
};

/**
 * Runs the blocks with `// wrong:` and `// =>` marks against the stand-in
 * database: every other statement of such a block must build and compile.
 */
export const runMarked = async (
  program: GuideProgram,
  checked: CheckedProgram,
  loaded: LoadedProgram,
  database: unknown,
): Promise<MarkedOutcome> => {
  const forms = new Map<number, () => Promise<{ value: unknown }>>();
  const mismatches: string[] = [];
  const tools = {
    wrong: (line: number, form: () => Promise<{ value: unknown }>) => {
      forms.set(line, form);
    },
    right: <Value>(line: number, value: Value, ends?: string): Value => {
      const sql = compiled(value);

      if (ends === undefined) {
        return value;
      }

      const absent = /^no (.+)$/.exec(ends)?.[1];

      if (sql === undefined) {
        mismatches.push(`docs/agents.md:${line}: the statement has no SQL`);
      } else if (absent ? sql.includes(absent) : !sql.endsWith(ends)) {
        mismatches.push(
          `docs/agents.md:${line}: expected ${absent ? `no ${absent}` : `"… ${ends}"`}, the SQL is: ${sql}`,
        );
      }

      return value;
    },
  };

  await loaded.__marked(database, tools);

  const wrong: WrongOutcome[] = [];

  for (const entry of program.wrong) {
    const typeError = checked.typeErrors.find(
      ({ generatedLine }) => generatedLine === entry.generatedLine,
    );
    let thrown: string | undefined;

    try {
      const { value } = await forms.get(entry.line)!();

      compiled(value);
      await value;
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }

    wrong.push({
      ...entry,
      typeError: typeError && `${typeError.code}: ${typeError.message}`,
      thrown,
    });
  }

  return { wrong, mismatches };
};

/**
 * Type errors of the page's own code, each with its place on the page: every
 * error of the strict module, and those of the other on lines that are not a
 * `// wrong:` form.
 */
export const unexpectedTypeErrors = (
  program: GuideProgram,
  checked: CheckedProgram,
): string[] => [
  ...new Set(
    [
      ...checked.strictErrors,
      ...checked.typeErrors.filter(
        ({ generatedLine }) =>
          !program.wrong.some((entry) => entry.generatedLine === generatedLine),
      ),
    ].map(
      ({ generatedLine, code, message }) =>
        `docs/agents.md:${program.pageLine(generatedLine) ?? `(generated line ${generatedLine})`}: ${code}: ${message}`,
    ),
  ),
];
