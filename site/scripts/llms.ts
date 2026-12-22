import { existsSync } from "node:fs";
import { engines } from "../../package.json";
import { version } from "../../packages/runtime/package.json";
import { chapters, repo } from "../src/content";
import { pageUrl } from "../src/seo";
import { sitePath, siteUrl } from "../src/site";
import { type Doc, renderDoc } from "./guides";
import { absoluteAnchors, cleanMarkdown, shiftHeadings } from "./markdown";

// The llms.txt convention (llmstxt.org): a short index for language models,
// the same documentation as plain Markdown, and one-file editions for agents
// that would rather load everything at once.

// ">=24.11.0" as the documentation writes it: "24.11+".
const atLeast = (range: string) =>
  `${range.replace(">=", "").replace(/\.0$/, "")}+`;

const summary = `Symmetria is a type-safe, SQL-first query builder for PostgreSQL and TypeScript on Node.js and Bun. You declare tables and relations once in TypeScript and select the result shape you want; nested collections come back from PostgreSQL in one statement, and TypeScript infers the result type from the fields you select. The companion CLI, Symmetria Kit, generates and runs SQL migrations from the same schema. Version ${version}, MIT license, ESM only; needs PostgreSQL 14+ and Node.js ${atLeast(engines.node)} or Bun ${atLeast(engines.bun)}.`;

const rules = `To write correct Symmetria code, follow these conventions. Install \`symmetria\` with \`pg\` and connect through \`symmetria/pg\`, or use Bun's native pool through \`symmetria/bun\`; add \`symmetria-kit\` as a dev dependency for migrations. Declare each table once, for example \`table({ id: int.auto, name: text, posts: many })\`, and link tables with \`one(users.posts)\` or \`maybe(users.edited)\`: that declares the key \`authorId\` (column \`author_id\`), so do not declare it yourself. Combine the tables with \`schema({ users, posts })\` and connect with \`createDatabase({ schema, driver })\`. A read is \`db.posts(projection, options)\`. The projection callback destructures columns and relations and returns the object you want back; \`options\` holds \`where\`, \`orderBy\` and \`limit\`. \`author.name\` reads one related field through a JOIN, \`author(({ name }) => ({ name }))\` returns a nested object and \`posts(({ title }) => ({ title }), { limit: 3 })\` returns a nested list, each in the same SQL statement. Building a query does not run it: \`await query\` returns an array, \`.first()\`, \`.maybeOne()\` and \`.one()\` return a single row, and \`.toSQL()\` returns the SQL and parameters without a connection. Writes are \`db.posts.insert({ ... }).returning("id")\`, \`db.posts.byId(id).update({ ... })\`, \`db.posts.byId(id).delete()\` and \`db.$transaction(async (tx) => { ... })\` with every statement on \`tx\`. \`bigint\` columns come back as JavaScript \`bigint\` and \`numeric\` columns as strings. Create and apply migrations with \`npx --package symmetria-kit symmetria generate <name>\` and \`symmetria migrate\`. Symmetria is not Prisma, Drizzle or Kysely: when unsure about a method or option, look it up in the API reference below instead of carrying one over from another library.`;

// The middle tier takes whole sections, chosen for writing correct code. A
// name ending in * also takes the sections under it. "*" takes the page,
// except the sections named after a minus.
const essentials: [id: string, ...sections: string[]][] = [
  [
    "index",
    "schema-and-query",
    "get-started*",
    "relationships-become-sql",
    "compose-and-reuse",
    "write-with-the-same-schema",
  ],
  ["guide", "*", "-where-to-go-next"],
  ["api-schema", "schema-and-connection", "relations-one-maybe-many"],
  [
    "api-select",
    "select",
    "shape-first-queries",
    "query-options",
    "compose-filters-and-limits",
    "sql-expression-helpers",
  ],
  [
    "api-reads",
    "shape-the-result-directly",
    "filter-related-rows",
    "conditional-filters-and-narrowing*",
    "nested-relations",
    "unique-key-lookups",
  ],
  [
    "api-writes",
    "insert-update-delete",
    "filter-updates-and-deletes",
    "upsert-by-a-unique-key",
    "bulk-inserts-and-defaults",
    "select-fields-with-returning",
    "transactions",
  ],
  [
    "api-analytics",
    "aggregates-and-subqueries",
    "return-a-single-aggregate",
    "relation-aggregates",
  ],
  ["api-types", "values-and-drivers", "postgresql-adapters"],
  [
    "api-migrations",
    "migrations",
    "initialize-a-project",
    "run-the-cli",
    "generate-migration-files",
    "migrate-and-rollback",
  ],
];
// What "fits comfortably in about 30k tokens" allows, cheat sheet included.
const smallLimit = 122_000;

// The reading order of the complete edition: setup, concepts, practice, then
// the reference chapter by chapter.
const complete = [
  "index",
  "first-query",
  "guide",
  "examples",
  "advanced",
  "switching",
  "frameworks",
  "performance",
  ...chapters.map(({ id }) => id),
  "vscode",
];

const raw = (path: string) =>
  `${repo.replace("github.com", "raw.githubusercontent.com")}/main/${path}`;
const tokens = (text: string) =>
  `${Math.round(Buffer.byteLength(text) / 4000)}k`;
const size = (text: string) =>
  `${Buffer.byteLength(text).toLocaleString("en-US")} bytes, about ${tokens(text)} tokens`;

function pick(doc: Doc, names: string[]) {
  if (names.includes("*"))
    return doc.sections.filter(({ slug }) => !names.includes(`-${slug}`));
  const wanted = new Map(names.map((name) => [name.replace(/\*$/, ""), name]));
  const result: Doc["sections"] = [];
  let within = 0;
  for (const section of doc.sections) {
    const name = wanted.get(section.slug);
    if (name) {
      wanted.delete(section.slug);
      within = name.endsWith("*") ? section.depth : 0;
      result.push(section);
    } else if (within && section.depth > within) result.push(section);
    else within = 0;
  }
  if (wanted.size)
    throw new Error(
      `llms-small.txt: ${doc.id} has no section ${[...wanted.keys()].join(", ")}`,
    );
  return result;
}

// One page as a part of a larger file. Links within the page become links to
// its own Markdown address: the heading may not be in this file, or not once.
const part = (doc: Doc, sections = doc.sections) => {
  const whole = sections.length === doc.sections.length;
  const [first, ...rest] = sections;
  const lead = first?.depth === 1 ? first.markdown : "";
  const url = pageUrl(doc.id, "md");
  return `## ${doc.heading}

Source: ${url}${whole ? "" : " (selected sections)"}

${absoluteAnchors(`${lead ? `${lead}\n\n` : ""}${renderDoc(first?.depth === 1 ? rest : sections, 1)}`, url)}`;
};

export async function buildLlms(docs: Doc[], routes: Map<string, string>) {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const get = (id: string) => {
    const doc = byId.get(id);
    if (!doc) throw new Error(`llms: no page "${id}"`);
    return doc;
  };

  // A hand-written cheat sheet leads every edition once it exists.
  // AGENT_GUIDE points a trial build at a draft outside the repository.
  const guidePath = process.env.AGENT_GUIDE || "../docs/agents.md";
  let guide: { title: string; body: string } | undefined;
  if (existsSync(guidePath)) {
    const text = cleanMarkdown(await Bun.file(guidePath).text(), {
      path: "docs/agents.md",
      id: "agents",
      routes,
    }).trim();
    await Bun.write("dist/agents.md", `${text}\n`);
    const title = /^# (.+)\n+/.exec(text);
    guide = {
      title: title?.[1] ?? "Cheat sheet for coding agents",
      body: text.slice(title?.[0].length ?? 0),
    };
  }
  const guidePart = guide
    ? `## ${guide.title}\n\nSource: ${siteUrl}agents.md\n\n${absoluteAnchors(shiftHeadings(guide.body, 1), `${siteUrl}agents.md`)}\n\n`
    : "";

  const header = `# Symmetria\n\n> ${summary}\n\n${rules}\n\n`;

  const chosen = essentials.map(
    ([id, ...names]) => [get(id), pick(get(id), names)] as const,
  );
  const included = new Set(
    chosen.flatMap(([doc, sections]) =>
      sections.map(({ slug }) => `${doc.id}#${slug}`),
    ),
  );
  const elsewhere = complete
    .map(get)
    .map((doc) => {
      const left = doc.sections.filter(
        ({ slug, depth }) =>
          (depth === 2 || depth === 3) && !included.has(`${doc.id}#${slug}`),
      );
      return left.length
        ? `- [${doc.heading}](${pageUrl(doc.id, "md")}): ${left.map(({ text }) => text).join(" · ")}`
        : "";
    })
    .filter(Boolean);
  const small = `${header}This is the short edition: setup, the core concepts and the parts of the API reference that everyday reads, writes and migrations need. Each part names the Markdown page it comes from. The complete documentation is one file, ${siteUrl}llms-full.txt, under the same headings.

${guidePart}${chosen.map(([doc, sections]) => part(doc, sections)).join("")}## More in the complete edition

These sections are left out here. Open the linked Markdown page, or find the same heading in ${siteUrl}llms-full.txt.

${elsewhere.join("\n")}
`;

  const parts = complete.map(get);
  const contents = [
    ...(guide ? [`- ${guide.title}`] : []),
    ...parts.map(
      (doc) =>
        `- ${doc.heading}${doc.sections
          .filter(({ depth }) => depth === 2)
          .map(({ text }) => `\n  - ${text}`)
          .join("")}`,
    ),
  ];
  const full = `${header}This is the complete documentation in reading order: setup, a first query, the core concepts, examples and recipes, then the API reference chapter by chapter. Each part names the Markdown page it comes from; headings keep the wording of those pages.

## Contents

${contents.join("\n")}

${guidePart}${parts.map((doc) => part(doc)).join("")}`;

  const link = (doc: Doc, description = doc.description) =>
    `- [${doc.heading}](${pageUrl(doc.id, "md")}): ${description}`;
  const index = `${header}## One-file editions

- [llms-small.txt](${siteUrl}llms-small.txt): Setup, core concepts and the everyday API in one file (about ${tokens(small)} tokens).
- [llms-full.txt](${siteUrl}llms-full.txt): The complete documentation and API reference in one file (about ${tokens(full)} tokens).

## Start here

${guide ? `- [${guide.title}](${siteUrl}agents.md): Rules and patterns for writing Symmetria code, written for coding agents.\n` : ""}${["index", "first-query", "guide"].map((id) => link(get(id))).join("\n")}

## API reference

${link(get("reference"), "Every chapter and section of the reference, by task.")}
${chapters.map(({ id, intro }) => link(get(id), intro)).join("\n")}

## Guides

${["examples", "advanced", "switching", "frameworks", "performance"].map((id) => link(get(id))).join("\n")}

## Optional

${["vscode", "playground", "schema", "benchmarks"].map((id) => link(get(id))).join("\n")}
- [Symmetria Kit README](${raw("packages/kit/README.md")}): The migration CLI on one page: commands, flags, deployment and recovery.
- [Changelog](${raw("CHANGELOG.md")}): What changed in each release, including behaviour changes between major versions.
`;

  if (Buffer.byteLength(small) > smallLimit)
    throw new Error(
      `llms-small.txt is ${size(small)}; trim "essentials" in scripts/llms.ts to stay under ${smallLimit} bytes`,
    );
  await Bun.write("dist/llms.txt", index);
  await Bun.write("dist/llms-small.txt", small);
  await Bun.write("dist/llms-full.txt", full);

  // A link that leads nowhere fails the build, not an agent's request later.
  for (const [, url] of index.matchAll(/\]\(([^)]+)\)/g)) {
    const local = sitePath(url!);
    const file =
      local !== undefined
        ? `dist/${local}`
        : url!.startsWith(raw(""))
          ? `../${url!.slice(raw("").length)}`
          : undefined;
    if (!file || !existsSync(file))
      throw new Error(`llms.txt links to a page that does not exist: ${url}`);
  }
  console.log(
    `Built llms.txt (${size(index)}), llms-small.txt (${size(small)}) and llms-full.txt (${size(full)})${guide ? " with the agent cheat sheet" : ""}.`,
  );
}
