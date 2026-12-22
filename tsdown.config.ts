import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig, type UserConfig } from "tsdown";

const formatterMark = (text: string) => `<!-- prettier-ignore-${text} -->`;

/**
 * AGENTS.md of each package, written from the cheat sheet for coding agents
 * (docs/agents.md), so an agent finds the rules of the installed version in
 * `node_modules`: the whole page for `symmetria`, and its part about the CLI
 * for `symmetria-kit`. Notes to editors are left out; the marks that keep
 * the formatter away from the page's layout stay, since the copies are
 * Markdown files of the repository too.
 */
const agentGuide = async (name: "runtime" | "kit") => {
  const page = (
    await readFile(resolve(import.meta.dirname, "docs/agents.md"), "utf8")
  )
    .replace(/^<!--(?! prettier-ignore-).*-->\n+/gm, "")
    .replace(/\n{3,}/g, "\n\n");
  const migrations = /^## Migrations\n[^]*?(?=^## )/m.exec(page)?.[0];

  if (name === "kit" && !migrations) {
    throw new Error('docs/agents.md has no "## Migrations" section');
  }

  await writeFile(
    resolve(import.meta.dirname, "packages", name, "AGENTS.md"),
    name === "runtime"
      ? page
      : `# Symmetria Kit for coding agents

${formatterMark("start")}

Symmetria Kit is the \`symmetria\` command: it writes SQL migrations from a Symmetria schema and
applies them. Queries and the schema itself are in \`node_modules/symmetria/AGENTS.md\`: read that
page before you write either. \`symmetria agents\` puts the short rules for both into a project's
AGENTS.md and brings them up to date after an upgrade.

${migrations!.trimEnd()}

${formatterMark("end")}
`,
  );
};

const shared = {
  format: "esm",
  platform: "node",
  target: "es2022",
  sourcemap: true,
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
  clean: true,
  dts: true,
  publint: true,
  tsconfig: resolve(import.meta.dirname, "tsconfig.build.json"),
  deps: { neverBundle: true },
  inputOptions: { external: [/^bun:/] },
} satisfies UserConfig;

export default defineConfig([
  {
    ...shared,
    name: "symmetria",
    cwd: resolve(import.meta.dirname, "packages/runtime"),
    entry: {
      index: "src/index.ts",
      driver: "src/entries/driver.ts",
      bun: "src/entries/bun.ts",
      pg: "src/entries/pg.ts",
      vector: "src/entries/vector.ts",
      search: "src/entries/search.ts",
      voyage: "src/entries/voyage.ts",
      ollama: "src/entries/ollama.ts",
      openai: "src/entries/openai.ts",
      cohere: "src/entries/cohere.ts",
      google: "src/entries/google.ts",
      mistral: "src/entries/mistral.ts",
      jina: "src/entries/jina.ts",
      "better-auth": "src/entries/better-auth.ts",
      opentelemetry: "src/entries/opentelemetry.ts",
      internal: "src/entries/internal.ts",
    },
    copy: [{ from: "../../LICENSE", to: "." }],
    hooks: { "build:prepare": () => agentGuide("runtime") },
  },
  {
    ...shared,
    name: "symmetria-kit",
    cwd: resolve(import.meta.dirname, "packages/kit"),
    entry: {
      index: "src/index.ts",
      cli: "src/cli/index.ts",
      testing: "src/testing.ts",
      "cli/query-inspect": "src/cli/screens/query-inspector.ts",
    },
    copy: [{ from: "../../LICENSE", to: "." }],
    hooks: { "build:prepare": () => agentGuide("kit") },
  },
]);
