/**
 * The `@example` blocks of the packages' JSDoc as a program. An editor shows
 * them in hovers and a coding agent reads them in `dist/*.d.ts`, so each one
 * has to be what the library does. They are collected from the sources, laid
 * out as a page like the cheat sheet (docs/agents.md) and given to the same
 * helper that keeps that page true (./agent-guide.ts): one module,
 * type-checked, with the same `// =>` marks.
 *
 * How an example is read:
 * - It is written against the schema of the cheat sheet's first block
 *   (`users`, `tags`, `posts`, `appSchema`, `db`), which becomes the module's
 *   setup. Every value `symmetria` exports is in scope: the ones an example
 *   names are imported for it. An `import` line in an example names what
 *   comes from another entry (`symmetria/pg`, `symmetria-kit`, …) or a type;
 *   it is checked and moved to the top.
 * - A statement followed by `// => <text>` compiles to SQL that ends with the
 *   text (`// => no WHERE`: the SQL has no such clause). The mark stands
 *   after a statement that is the query itself, not a declaration; a
 *   statement that runs over several lines has it after its last line. In
 *   such an example every statement starts at the margin, the queries
 *   without a mark are compiled too, and a `const` shares its name with the
 *   other examples that have marks. They run against a database that answers
 *   every statement with no rows, so they hold no `await`.
 * - An example with `await` and no mark needs rows to mean anything: it is
 *   type-checked only.
 * - Any other example builds queries or declares a schema. It is type-checked
 *   and run against the same stand-in database, in a block of its own, so
 *   what throws when a query or a schema is built fails here too.
 */
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  checkProgram,
  codeBlocks,
  guidePath,
  guideProgram,
  loadProgram,
  runMarked,
  unexpectedTypeErrors,
  type CheckedProgram,
  type GuideProgram,
  type LoadedProgram,
} from "./agent-guide";

const root = resolve(import.meta.dir, "../..");

/** Where JSDoc is read from: the sources of both packages. */
export const sourceDirectories = ["packages/runtime/src", "packages/kit/src"];

export type Example = {
  /** The source file, from the repository's root. */
  readonly file: string;
  /** The line of the file the example's first line of code is on. */
  readonly line: number;
  readonly code: readonly string[];
};

/** A JSDoc line without its ` * ` margin. */
const unmargined = (text: string): string =>
  text
    .replace(/\*\/\s*$/, "")
    .replace(/^\s*(?:\/\*\*|\*)? ?/, "")
    .trimEnd();

/** The `@example` blocks of one source file's JSDoc comments. */
export const examplesOf = (source: string, file: string): Example[] => {
  const examples: Example[] = [];

  for (const comment of source.matchAll(/\/\*\*[^]*?\*\//g)) {
    const first = source.slice(0, comment.index).split("\n").length;
    let open: { line: number; code: string[] } | undefined;
    const close = () => {
      if (!open) {
        return;
      }

      while (open.code.length && !open.code[0]!.trim()) {
        open.code.shift();
        open.line += 1;
      }

      while (open.code.length && !open.code.at(-1)!.trim()) {
        open.code.pop();
      }

      if (!open.code.length) {
        throw new Error(`${file}:${open.line}: an @example without code`);
      }

      examples.push({ file, line: open.line, code: open.code });
      open = undefined;
    };

    comment[0].split("\n").forEach((raw, index) => {
      const text = unmargined(raw);
      const tag = /^@(\w+)\b ?(.*)$/.exec(text);

      if (tag) {
        close();

        if (tag[1] === "example") {
          open = { line: first + index, code: [tag[2]!] };
        }
      } else if (open) {
        // A fence is how some editors want an example; the code is the same.
        open.code.push(/^```/.test(text) ? "" : text);
      }
    });
    close();
  }

  return examples;
};

/** Every `@example` of the packages' sources, in the order of their files. */
export const collectExamples = async (): Promise<Example[]> => {
  const examples: Example[] = [];

  for (const directory of sourceDirectories) {
    const files = await Array.fromAsync(
      new Bun.Glob("**/*.ts").scan(resolve(root, directory)),
    );

    for (const name of files.sort()) {
      const path = join(root, directory, name);

      examples.push(
        ...examplesOf(await readFile(path, "utf8"), relative(root, path)),
      );
    }
  }

  return examples;
};

export type ExampleKind = "typed" | "built" | "sql";

/**
 * What is done with an example beyond type-checking it: its SQL is compared
 * (`sql`), it is built against the stand-in database (`built`), or nothing,
 * since it awaits rows (`typed`).
 */
export const kindOf = (example: Example): ExampleKind =>
  example.code.some((text) => /\/\/ =>/.test(text))
    ? "sql"
    : example.code.some((text) => /\bawait\b/.test(text))
      ? "typed"
      : "built";

type Imported = { readonly name: string; readonly local: string };

/** `import { a, type B, c as d } from "m";` or `import type { B } from "m";` on one line. */
const importOf = (
  text: string,
): { module: string; names: Imported[] } | undefined => {
  const statement =
    /^import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";?\s*$/.exec(text);

  if (!statement) {
    return undefined;
  }

  return {
    module: statement[3]!,
    names: statement[2]!
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [name, local] = entry.split(/\s+as\s+/) as [string, string?];
        const typed =
          statement[1] && !/^type\s/.test(name) ? `type ${name}` : name;

        return { name: typed, local: (local ?? name).replace(/^type\s+/, "") };
      }),
  };
};

/** The names a line of code uses, outside its strings and comments. */
const identifiers = (text: string): string[] =>
  Array.from(
    text
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
      .replace(/\/\/.*$/, "")
      .matchAll(/[A-Za-z_$][\w$]*/g),
    ([name]) => name,
  );

/**
 * The statements of an example with `// =>` marks, each on one line, as the
 * cheat sheet's helper reads a marked block: a statement written over
 * several lines is joined, and keeps the place of its first line.
 */
const statements = (
  example: Example,
  code: readonly string[],
): { text: string; line: number }[] => {
  const joined: { text: string; line: number }[] = [];

  code.forEach((text, index) => {
    const previous = joined.at(-1);

    if (!previous || !text.trim() || !/^[\s})\]]/.test(text)) {
      joined.push({ text, line: example.line + index });
    } else if (/(?:^|\s)\/\/(?:\s|$)/.test(previous.text)) {
      throw new Error(
        `${example.file}:${previous.line}: a comment inside a statement of an example with "// =>" marks; put it on a line of its own`,
      );
    } else {
      previous.text = `${previous.text} ${text.trim()}`;
    }
  });

  for (const { text, line } of joined) {
    // The stand-in database has no rows to wait for.
    if (/\bawait\b/.test(text.replace(/\/\/.*$/, ""))) {
      throw new Error(
        `${example.file}:${line}: an example with "// =>" marks runs without rows; move the statement that awaits to an example of its own`,
      );
    }

    // The helper compares the SQL of an expression statement only.
    if (
      /\/\/ =>/.test(text) &&
      /^(?:const|let|var|return|export|void)\b/.test(text)
    ) {
      throw new Error(
        `${example.file}:${line}: write "// =>" after a statement that is the query itself, not a declaration`,
      );
    }
  }

  return joined;
};

export type ExamplePage = {
  /** The examples as a page the cheat sheet's helper reads. */
  readonly markdown: string;
  /** For a line of the page, the source line it came from. */
  readonly origin: (pageLine: number) => string | undefined;
  readonly kinds: Readonly<Record<ExampleKind, number>>;
};

/**
 * The page: the cheat sheet's schema block as the setup, with the examples'
 * imports, then one block for each example. `exported` are the value
 * exports of `symmetria`, which the helper imports by itself.
 */
export const examplePage = async (
  examples: readonly Example[],
  exported: readonly string[],
): Promise<ExamplePage> => {
  const setup = codeBlocks(await readFile(guidePath, "utf8")).find(
    ({ language }) => language === "ts",
  );

  if (!setup) {
    throw new Error("docs/agents.md has no ts block to take the schema from");
  }

  /** What a name stands for at the top of the module: the entry it comes from. */
  const bound = new Map<string, string>(
    exported.map((name) => [name, "symmetria"]),
  );
  /** What the setup imports itself, which no example needs imported again. */
  const given = new Set<string>();
  const setupCode: string[] = [];

  for (const text of setup.code.split("\n")) {
    const statement = importOf(text.replace(/\s*\/\/.*$/, ""));

    for (const { local } of statement?.names ?? []) {
      bound.set(local, statement!.module);
      given.add(local);
    }

    setupCode.push(text);
  }

  const added = new Map<string, Set<string>>();
  /** The exports of `symmetria` the examples name and the setup does not import. */
  const used = new Set<string>();
  const lines: string[] = [];
  const sources: (string | undefined)[] = [];
  const emit = (text: string, source?: string) => {
    lines.push(text);
    sources.push(source);
  };
  const kinds = { typed: 0, built: 0, sql: 0 };
  const blocks: {
    example: Example;
    lines: { text: string; line: number }[];
    kind: ExampleKind;
  }[] = [];
  let aliases = 0;

  for (const example of examples) {
    const kind = kindOf(example);
    const renamed: string[] = [];
    const code = example.code.map((text, index) => {
      const statement = importOf(text);

      if (!statement) {
        if (/^\s*import\b/.test(text)) {
          throw new Error(
            `${example.file}:${example.line + index}: write an import on one line, as import { a, b } from "module"`,
          );
        }

        for (const name of identifiers(text)) {
          if (bound.get(name) === "symmetria" && exported.includes(name)) {
            used.add(name);
          }
        }

        return text;
      }

      for (const { name, local } of statement.names) {
        const typed = /^type\s/.test(name);

        if (statement.module === "symmetria" && !typed) {
          if (!exported.includes(name)) {
            throw new Error(
              `${example.file}:${example.line + index}: symmetria does not export ${name}`,
            );
          }
        } else if (
          (bound.get(local) ?? statement.module) === statement.module
        ) {
          bound.set(local, statement.module);
          added.set(
            statement.module,
            (added.get(statement.module) ?? new Set()).add(
              local === name.replace(/^type\s+/, "")
                ? name
                : `${name} as ${local}`,
            ),
          );
        } else if (kind === "sql" || typed) {
          throw new Error(
            `${example.file}:${example.line + index}: ${local} already comes from ${bound.get(local)}; give it another name here`,
          );
        } else {
          // The same name from another entry (`postgres` of symmetria/bun):
          // imported under an alias and named again inside the example.
          aliases += 1;
          added.set(
            statement.module,
            (added.get(statement.module) ?? new Set()).add(
              `${name} as __imported_${aliases}`,
            ),
          );
          renamed.push(`const ${local} = __imported_${aliases};`);
        }
      }

      // A config module's `export default` is a value like any other here.
      return renamed.splice(0).join(" ");
    });

    kinds[kind] += 1;
    blocks.push({
      example,
      kind,
      lines:
        kind === "sql"
          ? statements(example, code)
          : code.map((text, index) => ({
              text: text
                .replace(/^export default /, "void ")
                .replace(/^export /, ""),
              line: example.line + index,
            })),
    });
  }

  emit("# The JSDoc examples of symmetria and symmetria-kit");
  emit("");
  emit("```ts");

  for (const [module, names] of added) {
    emit(`import { ${[...names].join(", ")} } from "${module}";`);
  }

  const named = [...used].filter((name) => !given.has(name));

  if (named.length) {
    emit(`import { ${named.join(", ")} } from "symmetria";`);
  }

  for (const text of setupCode) {
    emit(text, "docs/agents.md (the schema block)");
  }

  emit("```");

  for (const { example, kind, lines: code } of blocks) {
    emit("");
    emit(`<!-- ${example.file}:${example.line} (${kind}) -->`);
    emit("```ts");

    if (kind === "built") {
      // The helper builds such a block and never sends it to a database.
      emit("// Needs extensions: none (built against a stand-in database)");
    }

    if (kind !== "sql") {
      emit("{");
    }

    for (const { text, line } of code) {
      emit(text, `${example.file}:${line}`);
    }

    if (kind !== "sql") {
      emit("}");
    }

    emit("```");
  }

  return {
    markdown: `${lines.join("\n")}\n`,
    origin: (pageLine) => sources[pageLine - 1],
    kinds,
  };
};

export type CheckedExamples = {
  readonly page: ExamplePage;
  readonly program: GuideProgram;
  readonly checked: CheckedProgram;
  /** Type errors, each with the source line of the example it is in. */
  readonly typeErrors: readonly string[];
};

/** The helper's messages name the page; these name the source. */
const located = (page: ExamplePage, message: string): string =>
  message.replace(
    /^docs\/agents\.md:(\d+)/,
    (whole, line: string) => page.origin(Number(line)) ?? whole,
  );

/** Builds the examples' module and type-checks it. */
export const checkExamples = async (
  examples: readonly Example[],
  exported: readonly string[],
): Promise<CheckedExamples> => {
  const page = await examplePage(examples, exported);
  let program: GuideProgram;

  try {
    program = guideProgram(page.markdown, exported);
  } catch (error) {
    throw new Error(located(page, (error as Error).message));
  }

  const checked = await checkProgram(program);

  return {
    page,
    program,
    checked,
    typeErrors: unexpectedTypeErrors(program, checked).map((message) =>
      located(page, message),
    ),
  };
};

export type RunExamples = {
  /** Statements whose SQL does not end as their `// =>` says. */
  readonly mismatches: readonly string[];
  /** What building an example threw, with its source line. */
  readonly thrown: string | undefined;
};

/**
 * Runs the examples that can run without rows against `database`, made from
 * the module's own schema by `connect`: those with `// =>` marks, whose SQL
 * is compared, and those that only build.
 */
export const runExamples = async (
  { page, program, checked }: CheckedExamples,
  connect: (loaded: LoadedProgram) => unknown,
): Promise<RunExamples> => {
  const loaded = await loadProgram(checked.file);
  /** An error of the module, with the source line of the example that threw. */
  const placed = (error: unknown): string => {
    const failure = error instanceof Error ? error : new Error(String(error));
    const generated = new RegExp(
      `${checked.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`,
    ).exec(failure.stack ?? "")?.[1];
    const pageLine =
      generated === undefined ? undefined : program.pageLine(Number(generated));

    return `${(pageLine === undefined ? undefined : page.origin(pageLine)) ?? "an example"}: ${failure.message}`;
  };

  try {
    const database = connect(loaded);
    let mismatches: readonly string[] = [];
    let thrown: string | undefined;

    try {
      ({ mismatches } = await runMarked(program, checked, loaded, database));
      await loaded.__build(database);
    } catch (error) {
      thrown = placed(error);
    }

    return {
      mismatches: mismatches.map((message) => located(page, message)),
      thrown,
    };
  } finally {
    await loaded.db.$close();
  }
};
