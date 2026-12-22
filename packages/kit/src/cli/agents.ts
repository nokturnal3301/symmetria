/**
 * Rules for coding agents: the short block `symmetria init` and
 * `symmetria agents` keep in a project's agent files (AGENTS.md, CLAUDE.md,
 * GEMINI.md, Cursor, Copilot, Windsurf and Zed rules). The block names the
 * mistakes the library cannot report by itself, gives the shape of the API,
 * and points at the cheat sheet that ships inside the installed package, so
 * the project's copy stays short and does not go stale with an upgrade.
 */
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { closestName } from "./options";

export const AGENT_BLOCK_START = "<!-- symmetria:start -->";
export const AGENT_BLOCK_END = "<!-- symmetria:end -->";

/**
 * The rules, as Markdown. The mistakes Symmetria reports with a message of
 * its own are left to those messages; first come the ones that run without
 * an error. Every piece of code is quoted from the cheat sheet
 * (docs/agents.md), whose test compiles and runs it; the test of this block
 * checks that it still is.
 */
export const agentRules = `## Symmetria

This project uses Symmetria for PostgreSQL. It is not Prisma, Drizzle or Kysely: do not carry
their API over. Before you write a query, change the schema or add a migration, read
\`node_modules/symmetria/AGENTS.md\`, the cheat sheet of the installed version
(\`node_modules/symmetria-kit/AGENTS.md\` covers the migration CLI). When a call throws, read the
message before you guess again: it names the form to write. What no message can tell you:

- \`||\` between two conditions sends only the first, without an error. Join conditions with a
  list (AND) or with \`and()\` and \`or()\`. \`===\` and \`!\` on a column build no filter either:
  write \`is()\`, \`isNot()\` and \`not()\`.
- In \`db.$transaction(...)\` send every statement through the callback's \`tx\`, and await each.
  \`db\` there runs outside the transaction and survives its rollback.
- \`limit\` without \`orderBy\` returns any rows. Sort what you limit: \`orderBy: { id: "desc" }\`.
- The object form \`where: { state: "draft", editorId: null }\` is equality on columns, and it
  skips a key whose value is \`undefined\`: an empty request field removes its filter.
- \`bigint\` columns are JavaScript \`bigint\` (\`JSON.stringify\` needs a replacer). \`numeric\`,
  \`sum()\` and \`average()\` are decimal strings, \`count()\` is a number, \`date\` is a string.
- \`author: one(users.posts)\` in a table creates the \`authorId\` column: do not declare it as well.
- An awaited query is always an array. One row is \`db.posts.get(1)\` (rejects when there is
  none), \`db.posts.find(1)\` (or \`null\`) or \`.first()\`.

The shape of the API:

- A read is the table called with the shape you want back, then options:
  \`db.posts(({ title, author }) => ({ title, author }), { where: { id: 1 }, limit: 1 })\`. A
  relation returned by its name gives its rows; \`author.name\` reads one field through a JOIN.
- Filters are methods on columns in a callback: \`where: ({ views }) => views.above(10)\`, with
  \`is\`, \`isNot\`, \`above\`, \`below\`, \`atLeast\`, \`atMost\`, \`between\`, \`in\`, \`notIn\`; for text
  \`startsWith\`, \`endsWith\`, \`includes\`, not \`like\` patterns. A boolean column is a condition.
- Writes: \`db.posts.insert({ title: "Hi", authorId: 1 }).returning("id")\` (one object; a list for
  a bulk insert), \`db.posts.byId(1).update({ title: "Hi" })\`,
  \`db.posts.delete({ where: { id: post.id } })\`. An update or delete without a filter throws.
- Schema changes go through migrations: edit the schema, run \`symmetria generate <name>\`, review
  the SQL, run \`symmetria migrate\`, as \`npx --package symmetria-kit symmetria <command>\` (Bun:
  \`bunx --bun --package symmetria-kit symmetria <command>\`). Never edit an applied migration.
- To see what a query does, print \`query.toSQL()\`; it needs no database.`;

/** The block as it stands in a file: the rules between their two marks. */
export const agentBlock = `${AGENT_BLOCK_START}\n${agentRules}\n${AGENT_BLOCK_END}`;

/** The tools whose files can carry the block; `--ai` takes these names, or `all`. */
export const AGENT_TARGETS = [
  "agents",
  "claude",
  "cursor",
  "copilot",
  "windsurf",
  "gemini",
  "zed",
] as const;
export type AgentTarget = (typeof AGENT_TARGETS)[number];

const CURSOR_RULE = ".cursor/rules/symmetria.mdc";

/**
 * What a new Cursor rule file starts with: a rule that is always in the
 * agent's context, like the block in AGENTS.md.
 */
const CURSOR_FRONT_MATTER =
  "---\ndescription: Symmetria rules for PostgreSQL queries, schema and migrations\nalwaysApply: true\n---\n\n";

/**
 * What happened to an agent file, or would happen. `skipped`: Symmetria
 * leaves the path alone and nothing is wrong with the project (a directory
 * that only has a rules file's name, a link that leads out of the project).
 * `failed`: the file should carry the rules and does not; the command ends
 * with exit code 1 after it has written the others.
 */
export type AgentFile = {
  /** The file, relative to the project directory. */
  readonly file: string;
  readonly action: "created" | "updated" | "unchanged" | "skipped" | "failed";
  /** For a file that was skipped or failed: why, and what to do. */
  readonly reason?: string;
};

type PlannedFile = AgentFile & {
  readonly path: string;
  /** The text to write, for a file that is created or updated. */
  readonly text?: string;
};

/**
 * The targets a list of `--ai` values names: comma-separated names of
 * AGENT_TARGETS, or `all`. Undefined without the flag: the project's own
 * files decide then.
 */
export const agentTargets = (
  values: readonly string[] | undefined,
): AgentTarget[] | undefined => {
  if (!values?.length) {
    return undefined;
  }

  const targets = new Set<AgentTarget>();

  for (const name of values.flatMap((value) => value.split(","))) {
    const target = name.trim().toLowerCase();

    if (target === "all") {
      for (const each of AGENT_TARGETS) {
        targets.add(each);
      }
    } else if ((AGENT_TARGETS as readonly string[]).includes(target)) {
      targets.add(target as AgentTarget);
    } else {
      const meant = closestName(target, [...AGENT_TARGETS, "all"]);

      throw new Error(
        `symmetria: --ai takes ${AGENT_TARGETS.join(", ")} or all, separated by commas; received "${name.trim()}"${meant ? ` (did you mean ${meant}?)` : ""}`,
      );
    }
  }

  return AGENT_TARGETS.filter((target) => targets.has(target));
};

type Line = {
  /** Where the line starts and where its text ends, before its line break. */
  readonly from: number;
  readonly to: number;
  readonly text: string;
};

/** The lines of a text, each with its place in it. A final line break starts no line. */
const linesOf = (text: string): Line[] => {
  const lines: Line[] = [];
  const breaks = /\r\n|\n|\r/g;
  let from = 0;

  for (const found of text.matchAll(breaks)) {
    lines.push({ from, to: found.index, text: text.slice(from, found.index) });
    from = found.index + found[0].length;
  }

  if (from < text.length) {
    lines.push({ from, to: text.length, text: text.slice(from) });
  }

  return lines;
};

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Which lines belong to a fenced code block (``` or ~~~), its two fence
 * lines included: text there is an example, not the file's own. A fence
 * that is never closed is no fence, so that a block written after one is
 * still found by the next run.
 */
const fencedLines = (lines: readonly Line[]): boolean[] => {
  const fenced = lines.map(() => false);

  for (let position = 0; position < lines.length; position++) {
    const opening = FENCE.exec(lines[position]!.text);

    // The text after a backtick fence names a language and holds no backtick.
    if (!opening || (opening[1]![0] === "`" && opening[2]!.includes("`"))) {
      continue;
    }

    const closing = lines.findIndex((line, index) => {
      const fence = index > position ? FENCE.exec(line.text) : null;

      return (
        fence !== null &&
        fence[1]![0] === opening[1]![0] &&
        fence[1]!.length >= opening[1]!.length &&
        !fence[2]!.trim()
      );
    });

    if (closing !== -1) {
      fenced.fill(true, position, closing + 1);
      position = closing;
    }
  }

  return fenced;
};

/**
 * Where a mark stands in a text: only as a whole line of its own (spaces and
 * tabs around it allowed) outside a fenced code block. A mark inside a
 * sentence, as a page that describes the block has it, is text.
 */
const marks = (
  lines: readonly Line[],
  fenced: readonly boolean[],
  mark: string,
): { from: number; to: number }[] =>
  lines.flatMap((line, position) => {
    if (fenced[position] || line.text.trim() !== mark) {
      return [];
    }

    const from = line.from + line.text.indexOf(mark);

    return [{ from, to: from + mark.length }];
  });

const DAMAGED = `holds a damaged Symmetria block: the lines "${AGENT_BLOCK_START}" and "${AGENT_BLOCK_END}" must each stand once, the first above the second. Restore the two lines or delete the block, then run "symmetria agents" again`;

/**
 * A file's text with the block in it: put in place of the block the file
 * has, or after everything else in a file that has none. A block is what
 * stands between the two marks, each a line of its own outside a fenced
 * code block (see marks). Nothing outside the two marks changes, not a
 * character: the text before a new block keeps its trailing spaces and empty
 * lines, and only the line breaks that part it from the block are added (an
 * empty line, unless the text ends with one). The block takes the line
 * endings the file uses most, so a CRLF file stays one. `initial` starts a
 * file that does not exist yet. Throws for a block whose marks are damaged.
 */
export const withAgentBlock = (
  existing: string | undefined,
  file: string,
  initial = "",
): { action: "created" | "updated" | "unchanged"; text: string } => {
  if (existing === undefined) {
    return { action: "created", text: `${initial}${agentBlock}\n` };
  }

  // A byte order mark is not part of the first line.
  const bom = existing.startsWith("﻿") ? "﻿" : "";
  const body = existing.slice(bom.length);
  const lines = linesOf(body);
  const fenced = fencedLines(lines);
  const starts = marks(lines, fenced, AGENT_BLOCK_START);
  const ends = marks(lines, fenced, AGENT_BLOCK_END);
  const windows = body.match(/\r\n/g)?.length ?? 0;
  const eol =
    windows > 0 && windows * 2 >= (body.match(/\n/g)?.length ?? 0)
      ? "\r\n"
      : "\n";
  const block = agentBlock.replaceAll("\n", eol);
  let text: string;

  if (!starts.length && !ends.length) {
    // What parts the block from the text above it: the end of an unfinished
    // last line, then an empty line unless the text ends with one.
    const last = lines.at(-1);
    const unfinished = last !== undefined && last.to === body.length;
    const blank = last?.text.trim() === "";

    text = `${body}${
      last === undefined ? "" : `${unfinished ? eol : ""}${blank ? "" : eol}`
    }${block}${eol}`;
  } else if (
    starts.length === 1 &&
    ends.length === 1 &&
    starts[0]!.from < ends[0]!.from
  ) {
    text = `${body.slice(0, starts[0]!.from)}${block}${body.slice(ends[0]!.to)}`;
  } else {
    throw new Error(`symmetria: ${file} ${DAMAGED}`);
  }

  return {
    action: text === body ? "unchanged" : "updated",
    text: `${bom}${text}`,
  };
};

/** Whether a text holds a mark of the block, sound or damaged. */
const hasMarks = (text: string): boolean => {
  const lines = linesOf(text.replace(/^﻿/, ""));
  const fenced = fencedLines(lines);

  return (
    marks(lines, fenced, AGENT_BLOCK_START).length > 0 ||
    marks(lines, fenced, AGENT_BLOCK_END).length > 0
  );
};

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;

/** Nothing stands at the path: not the file, or not one of its directories. */
const missing = (error: unknown): boolean =>
  errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";

/**
 * Where a path leads once every link in it is followed, also when its end
 * does not exist yet (a file to create, a link whose target is missing).
 */
const realTarget = async (path: string, hops = 0): Promise<string> => {
  try {
    return await realpath(path);
  } catch (error) {
    if (!missing(error) || hops > 40) {
      throw error;
    }
  }

  const link = await readlink(path).catch(() => undefined);

  if (link !== undefined) {
    return realTarget(resolve(dirname(path), link), hops + 1);
  }

  const parent = dirname(path);

  return parent === path
    ? path
    : join(await realTarget(parent, hops + 1), basename(path));
};

const inside = (root: string, path: string): boolean => {
  const way = relative(root, path);

  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
};

const AGAIN = 'then run "symmetria agents" again';

/**
 * A file's text, or why it is not text Symmetria can add to: decoded
 * strictly, so that no byte is replaced when the file is written back. A
 * UTF-8 byte order mark is fine and stays where it is.
 */
const decoded = (bytes: Uint8Array): { text: string } | { problem: string } => {
  const damage = `and adding the rules would damage it. Save it as UTF-8, ${AGAIN}.`;

  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe) ||
    (bytes[0] === 0xfe && bytes[1] === 0xff)
  ) {
    return {
      problem: `it is UTF-16 text, not UTF-8 (Windows PowerShell 5 writes that with ">"), ${damage}`,
    };
  }

  let text: string;

  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return {
      problem: `it is not UTF-8 text (it holds bytes of another encoding, such as Windows-1252), ${damage}`,
    };
  }

  return text.includes("\0")
    ? {
        problem: `it holds NUL bytes, so it is not UTF-8 text (UTF-16 without a byte order mark, or not text at all), ${damage}`,
      }
    : { text };
};

/** What stands at an agent file's path. */
type Found =
  /** Nothing: the file can be created. */
  | { readonly is: "missing"; readonly real: string }
  /** A file of the project whose text can be read and written back. */
  | { readonly is: "text"; readonly real: string; readonly text: string }
  /** Not a file: a directory, or something else that is no rules file. */
  | { readonly is: "other"; readonly reason: string }
  /**
   * A link that leads out of the project: Symmetria writes nothing there.
   * `exists`: a file stands where it leads.
   */
  | {
      readonly is: "outside";
      readonly exists: boolean;
      readonly reason: string;
    }
  /** No file, and no place for one: one of the path's directories is a file. */
  | { readonly is: "nowhere"; readonly reason: string }
  /** A file that cannot be read as text. */
  | { readonly is: "unusable"; readonly reason: string };

const found = async (
  directory: string,
  root: string,
  file: string,
): Promise<Found> => {
  const path = resolve(directory, file);

  try {
    const real = await realTarget(path);
    // Undefined: nothing is there. Null: one of its directories is a file.
    const stats = await stat(path).catch((error: unknown) => {
      if (missing(error)) {
        return errorCode(error) === "ENOENT" ? undefined : null;
      }

      throw error;
    });

    if (!inside(root, real)) {
      return {
        is: "outside",
        exists: !!stats,
        reason: `it is a link that leads out of the project, to ${real}, and only files inside the project are written. Replace the link with a file to keep the rules here.`,
      };
    }

    if (stats === null) {
      let parent = dirname(path);

      while (await lstat(parent).then(() => false, missing)) {
        parent = dirname(parent);
      }

      return {
        is: "nowhere",
        reason: `${relative(directory, parent)} is a file, so nothing can be created in it. Remove or rename ${relative(directory, parent)}, ${AGAIN}.`,
      };
    }

    if (stats === undefined) {
      return { is: "missing", real };
    }

    if (!stats.isFile()) {
      return {
        is: "other",
        reason: stats.isDirectory()
          ? "it is a directory, not a file."
          : "it is not a regular file.",
      };
    }

    const text = decoded(await readFile(path));

    return "text" in text
      ? { is: "text", real, text: text.text }
      : { is: "unusable", reason: text.problem };
  } catch (error) {
    return {
      is: "unusable",
      reason: `it cannot be read (${errorCode(error) ?? (error instanceof Error ? error.message : String(error))}). Allow reading and writing it, ${AGAIN}.`,
    };
  }
};

/**
 * A CLAUDE.md that pulls in AGENTS.md by itself, with Claude Code's import:
 * `@AGENTS.md`, or `@../AGENTS.md` from `.claude/CLAUDE.md`, also at the end
 * of a sentence. Not one inside a fenced code block or a code span, which
 * Claude Code does not follow.
 */
const importsAgentsFile = (text: string): boolean => {
  const lines = linesOf(text);
  const fenced = fencedLines(lines);

  return lines.some(
    (line, position) =>
      !fenced[position] &&
      /(?:^|\s)@(?:\.\.?\/)?AGENTS\.md(?![\w/-])(?!\.\w)/.test(line.text),
  );
};

/**
 * The files to write for a project, each with its new text, without writing
 * any. With `targets` (from `--ai`) exactly those tools get the block, and a
 * file that is missing is created. Without it AGENTS.md gets the block, and
 * so does each tool-specific file the project already has: CLAUDE.md (or
 * `.claude/CLAUDE.md`), GEMINI.md, a rule in `.cursor/rules/`,
 * `.cursorrules`, `.github/copilot-instructions.md`, `.windsurfrules` and
 * Zed's `.rules`. Either way a file that already carries the block is
 * brought up to date, so that no file keeps the rules of an earlier release.
 *
 * Every file is read before any is written, and a file that cannot take the
 * block is no reason to stop: it comes back as `skipped` or `failed` with
 * the reason (see AgentFile), and the others are planned as usual. A file is
 * left as it is when it is not UTF-8 text, when its block is damaged, when
 * its path is a directory, and when it is a link that leads out of the
 * project.
 *
 * Claude Code reads AGENTS.md by itself only where no CLAUDE.md exists (its
 * documentation, "How Claude remembers your project"): with one, it reads
 * that file alone, so the block goes there too, unless the file imports
 * AGENTS.md. A project with a `.claude/` directory and no CLAUDE.md needs
 * nothing besides AGENTS.md.
 */
export const planAgentFiles = async (
  directory: string,
  targets?: readonly AgentTarget[],
): Promise<PlannedFile[]> => {
  const chosen = (target: AgentTarget) => targets?.includes(target) ?? false;
  const root = await realTarget(resolve(directory));
  const claudeFiles = ["CLAUDE.md", ".claude/CLAUDE.md"];
  // Every file that can carry the block, in the order they are reported,
  // with its tool and what a new one starts with.
  const known: readonly (readonly [string, AgentTarget, string?])[] = [
    ["AGENTS.md", "agents"],
    ...claudeFiles.map((file) => [file, "claude"] as const),
    [CURSOR_RULE, "cursor", CURSOR_FRONT_MATTER],
    [".cursorrules", "cursor"],
    [".github/copilot-instructions.md", "copilot"],
    [".windsurfrules", "windsurf"],
    ["GEMINI.md", "gemini"],
    // Zed reads the first rules file it finds, and `.rules` comes before AGENTS.md.
    [".rules", "zed"],
  ];
  const at = new Map<string, Found>();

  for (const [file] of known) {
    at.set(file, await found(directory, root, file));
  }

  /** A file stands at the path that is, or may be, the tool's. */
  const present = (file: string) => {
    const here = at.get(file)!;

    return (
      here.is === "text" ||
      here.is === "unusable" ||
      (here.is === "outside" && here.exists)
    );
  };
  // The files that must carry the block: those the command was asked for.
  const asked = new Set<string>();
  // Those the project has, which get it too.
  const used = new Set<string>();

  if (!targets || chosen("agents")) {
    asked.add("AGENTS.md");
  }

  // Claude Code loads both of its files; the block goes into the first the
  // project has, and into a new CLAUDE.md when the tool is named and it has none.
  const claudeFile = claudeFiles.find(present);

  if (chosen("claude")) {
    asked.add(claudeFile ?? "CLAUDE.md");
  } else if (
    !targets &&
    claudeFile &&
    !claudeFiles.some((file) => {
      const claude = at.get(file)!;

      return claude.is === "text" && importsAgentsFile(claude.text);
    })
  ) {
    used.add(claudeFile);
  }

  if (chosen("cursor")) {
    asked.add(CURSOR_RULE);
  } else if (
    !targets &&
    (await stat(resolve(directory, ".cursor/rules")).then(
      (stats) => stats.isDirectory(),
      () => false,
    ))
  ) {
    used.add(CURSOR_RULE);
  }

  // The earlier single-file form of Cursor rules, where a project still has it.
  if ((!targets || chosen("cursor")) && present(".cursorrules")) {
    used.add(".cursorrules");
  }

  // A tool with one file: written when the tool is named, or when the
  // project has the file.
  for (const [file, target] of known) {
    if (!["copilot", "windsurf", "gemini", "zed"].includes(target)) {
      continue;
    }

    if (chosen(target)) {
      asked.add(file);
    } else if (!targets && present(file)) {
      used.add(file);
    }
  }

  const planned: PlannedFile[] = [];
  // The files planned so far by where they lead: two names of one file
  // (CLAUDE.md as a link to AGENTS.md) get the block once.
  const written = new Map<string, string>();

  for (const [file, target, initial] of known) {
    const here = at.get(file)!;
    const path = resolve(directory, file);
    const must = asked.has(file);
    // A file that carries the block is refreshed whatever was asked for.
    const wanted =
      must || used.has(file) || (here.is === "text" && hasMarks(here.text));
    const plan = (
      action: AgentFile["action"],
      rest: { text?: string; reason?: string } = {},
    ) => {
      planned.push({ file, path, action, ...rest });
    };

    if (here.is === "other") {
      // Not a rules file, whatever its name: worth a word where the tool is
      // in question, and a failure only when the file was asked for.
      if (must) {
        plan("failed", {
          reason: `${here.reason} Remove or rename it, ${AGAIN}.`,
        });
      } else if (!targets || chosen(target)) {
        plan("skipped", { reason: here.reason });
      }
    } else if (!wanted) {
      continue;
    } else if (here.is === "outside") {
      plan("skipped", { reason: here.reason });
    } else if (here.is === "unusable" || here.is === "nowhere") {
      plan("failed", { reason: here.reason });
    } else if (written.has(here.real)) {
      plan("skipped", {
        reason: `it is the same file as ${written.get(here.real)}, which carries the rules.`,
      });
    } else {
      written.set(here.real, file);

      try {
        const { action, text } = withAgentBlock(
          here.is === "text" ? here.text : undefined,
          file,
          initial,
        );

        plan(action, { text });
      } catch {
        plan("failed", { reason: `it ${DAMAGED}.` });
      }
    }
  }

  return planned;
};

/**
 * Writes what planAgentFiles planned; a file that is up to date is left
 * alone. A file that cannot be written does not stop the others: it comes
 * back as `failed` with the reason.
 */
export const writeAgentFiles = async (
  planned: readonly PlannedFile[],
): Promise<AgentFile[]> => {
  const files: AgentFile[] = [];

  for (const { file, path, text, action, reason } of planned) {
    if (text !== undefined && (action === "created" || action === "updated")) {
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text);
      } catch (error) {
        const code = errorCode(error);

        files.push({
          file,
          action: "failed",
          reason: `it could not be written (${
            code === "EACCES" || code === "EPERM"
              ? `${code}: permission denied`
              : code === "EROFS"
                ? "EROFS: the file system is read-only"
                : (code ?? (error instanceof Error ? error.message : "error"))
          }). Make ${action === "created" ? "its directory" : "it"} writable, ${AGAIN}.`,
        });
        continue;
      }
    }

    files.push({ file, action, ...(reason === undefined ? {} : { reason }) });
  }

  return files;
};

/** Whether a file that should carry the rules does not: the command's exit code is 1 then. */
export const agentFilesFailed = (files: readonly AgentFile[]): boolean =>
  files.some(({ action }) => action === "failed");

/** How an action reads in a report. */
export const agentAction = ({ action, reason }: AgentFile): string =>
  `${action === "failed" ? "not written" : action}${reason === undefined ? "" : `: ${reason}`}`;

/**
 * The lines that report agent files, one per file: `AGENTS.md created`, and
 * for a file that was left alone `AGENTS.md not written: ` with the reason.
 */
export const agentFileLines = (files: readonly AgentFile[]): string[] =>
  files.map((entry) => `  ${entry.file} ${agentAction(entry)}`);
