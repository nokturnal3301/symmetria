import { relative, resolve } from "node:path";
import {
  agentFileLines,
  agentFilesFailed,
  agentTargets,
  planAgentFiles,
  writeAgentFiles,
  type AgentFile,
} from "../agents";
import { formatAgentFiles, formatCreated } from "../ui/format";
import { existingSchema, importSpelling, initializeProject } from "../scaffold";
import type { CliContext } from "../context";

const quoteArgument = (value: string) =>
  /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * `init [directory]`: scaffold schema modules, a connection and migration
 * config, and put the rules for coding agents into the project's agent files
 * (also in a project that is set up already; `--no-ai` leaves them out).
 * Nothing about an agent file stops the scaffold: a file that cannot take
 * the rules is reported after everything else is written, and the exit code
 * is 1 so that it is not overlooked.
 */
export const init = async (
  context: CliContext,
  name: string | undefined,
): Promise<void> => {
  const { style, color, values } = context;
  const directory = resolve(name ?? ".");
  // A module the project already has: `pull` wrote it, or the application.
  const existing = await existingSchema(directory);
  // A misspelled --ai stops init before anything is created.
  const targets = agentTargets(values.ai);
  const files = await context.progress("Creating your project", () =>
    initializeProject(directory),
  );
  const agents: AgentFile[] = values["no-ai"]
    ? []
    : await planAgentFiles(directory, targets)
        .then(writeAgentFiles)
        // The project is created: what went wrong is reported with it.
        .catch((error: unknown) => [
          {
            file: "AGENTS.md",
            action: "failed" as const,
            reason: `the agent files could not be looked at (${error instanceof Error ? error.message : String(error)}). Run "symmetria agents" once that is solved.`,
          },
        ]);
  // What init says about agent files: those it wrote and those it could
  // not, one line each.
  const written = agents.filter(({ action }) => action !== "unchanged");

  if (agentFilesFailed(agents)) {
    process.exitCode = 1;
  }

  const rules = (list: readonly AgentFile[]) =>
    `Agent rules\n${agentFileLines(list).join("\n")}`;

  if (!files.length) {
    context.emit({
      json: { directory, files, agents },
      ...(written.length
        ? {
            pretty: () =>
              `Existing project files preserved.\n${formatAgentFiles(written, color)}`,
          }
        : {}),
      plain: () =>
        written.length
          ? `Existing project files preserved.\n\n${rules(written)}`
          : "Existing project files preserved; nothing to create.",
    });

    return;
  }

  const schema = existing?.path ?? "src/database/schema.ts";
  // How the files spell their imports of each other, and from which tsconfig.
  const spelling = await importSpelling(directory);
  // As the README writes it: Bun runs the command itself with --bun.
  const invocation = `${process.versions.bun ? "bunx --bun" : "npx"} --package symmetria-kit symmetria`;
  const changeDirectory =
    directory === process.cwd()
      ? ""
      : `  cd ${quoteArgument(relative(process.cwd(), directory))}\n`;
  const adoption = [
    `  ${style(`${invocation} drift --strict`, "accent")}`,
    `  ${style(`${invocation} generate initial`, "accent")}`,
    `  ${style(`${invocation} adopt`, "accent")}`,
  ];
  const next = [
    style("Next", "violet"),
    `${changeDirectory}  Set DATABASE_URL (see .env.example)`,
    ...(existing?.pulled
      ? [
          // The schema describes a database that exists: nothing to create.
          `  Review ${schema}, which pull wrote (lines marked "pull:")`,
          "  Match the schema with the database, then record it as the baseline:",
          ...adoption,
        ]
      : [
          `  Review ${schema}`,
          "  For a new database:",
          `  ${style(`${invocation} generate initial`, "accent")}`,
          `  ${style(`${invocation} migrate`, "accent")}`,
          "",
          "  For an existing database, match the schema first:",
          ...adoption,
        ]),
    // The files are written for a compiler setting nobody has chosen yet.
    ...(spelling.tsconfig === undefined
      ? [
          "",
          "  No tsconfig.json was found: the new files import each other with .ts extensions.",
          '  When you add one, set "allowImportingTsExtensions": true (with "noEmit": true)',
          '  or "rewriteRelativeImportExtensions": true, which that spelling needs.',
        ]
      : []),
  ].join("\n");
  context.emit({
    json: {
      directory,
      files,
      schema,
      importExtension: spelling.extension,
      agents,
    },
    pretty: () =>
      `${formatCreated(directory, files, color)}${written.length ? formatAgentFiles(written, color) : ""}\n${next}`,
    plain: () =>
      `Created\n${files.map((file) => `  ${file}`).join("\n")}\n\n${written.length ? `${rules(written)}\n\n` : ""}${next}`,
  });
};
