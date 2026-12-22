import { readFileSync } from "node:fs";
import { typescriptLanguage } from "@codemirror/lang-javascript";
import { escape, highlight } from "../playground/syntax";
import { icon } from "./icons";
import { db } from "./lab-schema";
import { schemaSource, schemaTree } from "./sample-schema";
import { snippet } from "./snippet";

// Compile at build time. Only the switch controls run in the browser.
const labSchema = readFileSync(
  new URL("./lab-schema.ts", import.meta.url),
  "utf8",
).replace(/^import \{[^}]+\}/, (list) =>
  list.replace(/\s+/g, " ").replace(", }", " }"),
);
const searchPosts = (term?: string, minViews?: number) =>
  db.posts(({ title, views }) => ({ title, views }), {
    where: ({ title, views }, { when }) => [
      term && title.ilike(`%${term}%`),
      when(minViews, (n) => views.atLeast(n)),
    ],
  });
const titles = db.posts(({ title }) => ({ title }));
const withEditor = db.posts(({ title, editor }) => ({
  title,
  editor: editor.name,
}));

// The four rows stay in place, including the ones the selected query excludes.
const rows = ["Typed SQL", "SQL for teams", "Typed results", "SQL typed"];
type Values = [string, string, string, string];
const editors: Values = ["Ada", "null", "Lin", "null"];
type Example = {
  name: string;
  expression: string;
  explanation: string;
  matches: number[];
  values?: Values;
  query: { toSQL(): { sql: string; parameters: readonly unknown[] } };
};
type Lab = {
  title: string;
  /** What the value beside each sample post is, for the Markdown edition. */
  legend: string;
  values: Values;
  focus: string | [string, string, string];
  examples: [Example, Example, Example];
};
const labs: Record<string, Lab> = {
  filters: {
    title: "Try optional filters",
    legend: "views",
    focus: ["posts.title posts.views", "posts.views", "posts"],
    values: ["42 views", "16 views", "35 views", "0 views"],
    examples: [
      {
        name: "Both filters",
        expression: 'searchPosts("SQL", 10)',
        explanation:
          "The third title doesn't contain SQL. The last post has fewer than ten views.",
        matches: [1, 2],
        query: searchPosts("SQL", 10),
      },
      {
        name: "Keep zero",
        expression: 'searchPosts("", 0)',
        explanation:
          "The empty title drops out. Zero stays bound to $1, so even a post with no views qualifies.",
        matches: [1, 2, 3, 4],
        query: searchPosts("", 0),
      },
      {
        name: "No filters",
        expression: "searchPosts()",
        explanation:
          "Same four results, different SQL. There is no WHERE clause and no parameter to bind.",
        matches: [1, 2, 3, 4],
        query: searchPosts(),
      },
    ],
  },
  visibility: {
    title: "Field or row?",
    legend: "editor",
    focus: [
      "posts.editor users.name",
      "posts.editor users.active users.name",
      "posts.editor users.active",
    ],
    values: editors,
    examples: [
      {
        name: "No filter",
        expression: "editor: editor.name",
        explanation:
          "Ada is active. Lin is inactive. Both names appear, and the two unassigned posts show null.",
        matches: [1, 2, 3, 4],
        query: withEditor,
      },
      {
        name: "Filter editor",
        expression: "editor: editor({ where: { active: true } }).name",
        explanation:
          "Lin’s name becomes null, but Typed results stays. The LEFT JOIN checks active in ON.",
        matches: [1, 2, 3, 4],
        values: ["Ada", "null", "null", "null"],
        query: db.posts(({ title, editor }) => ({
          title,
          editor: editor({ where: { active: true } }).name,
        })),
      },
      {
        name: "Filter posts",
        expression: "where: ({ editor }) => editor.active.is(true)",
        explanation:
          "The outer WHERE removes Lin’s post and both unassigned posts. Only Ada’s post remains.",
        matches: [1],
        query: withEditor({ where: ({ editor }) => editor.active.is(true) }),
      },
    ],
  },
  joins: {
    title: "Follow the editor",
    legend: "editor",
    focus: [
      "posts.editor posts.editorId users.name",
      "posts.editor posts.editorId users.id users.name",
      "posts.editorId",
    ],
    values: editors,
    examples: [
      {
        name: "Left join",
        expression: "editor: editor.name",
        explanation:
          "The editor is optional. Posts without one keep their place and return a null editor.",
        matches: [1, 2, 3, 4],
        query: withEditor,
      },
      {
        name: "Inner join",
        expression: "editor: innerJoin(editor).name",
        explanation:
          "Only posts with a matching editor survive. The returned editor name is a string.",
        matches: [1, 3],
        query: db.posts(({ title, editor }, { innerJoin }) => ({
          title,
          editor: innerJoin(editor).name,
        })),
      },
      {
        name: "Unassigned",
        expression: "where: ({ editorId }) => editorId.is(null)",
        explanation:
          "editorId reads posts.editor_id directly. A null ID means nobody is assigned to the post.",
        matches: [2, 4],
        query: withEditor({ where: ({ editorId }) => editorId.is(null) }),
      },
    ],
  },
  search: {
    title: "Compare search modes",
    legend: "word order",
    focus: "posts.title",
    values: ["In order", "SQL only", "Typed only", "Reversed"],
    examples: [
      {
        name: "All words",
        expression: 'title.search("typed SQL", { mode: "plain" })',
        explanation:
          "Both words must appear. Their order doesn't matter, so the last title matches too.",
        matches: [1, 4],
        query: titles({
          where: ({ title }) => title.search("typed SQL", { mode: "plain" }),
        }),
      },
      {
        name: "Phrase",
        expression: 'title.search("typed SQL", { mode: "phrase" })',
        explanation:
          "The words must appear together in this order. Reversing them changes the result.",
        matches: [1],
        query: titles({
          where: ({ title }) => title.search("typed SQL", { mode: "phrase" }),
        }),
      },
      {
        name: "Exclude",
        expression: 'title.search("SQL -typed")',
        explanation:
          "The default web search parser treats the minus sign as an exclusion. Only SQL for teams remains.",
        matches: [2],
        query: titles({ where: ({ title }) => title.search("SQL -typed") }),
      },
    ],
  },
  json: {
    title: "Compare JSON values",
    legend: "metadata.theme",
    focus: "posts.metadata",
    values: ['"dark"', "Missing key", '"light"', "JSON null"],
    examples: [
      {
        name: "Is null",
        expression: 'metadata.path("theme").is(null)',
        explanation:
          "A missing key and an explicit JSON null both count as null.",
        matches: [2, 4],
        query: titles({
          where: ({ metadata }) => metadata.path("theme").is(null),
        }),
      },
      {
        name: "Not dark",
        expression: 'metadata.path("theme").isNot("dark")',
        explanation:
          "Only a known value different from dark matches. An unknown theme doesn't count as a different color.",
        matches: [3],
        query: titles({
          where: ({ metadata }) => metadata.path("theme").isNot("dark"),
        }),
      },
      {
        name: "Has value",
        expression: 'metadata.path("theme").isNot(null)',
        explanation:
          "Both named themes match. The two rows with no usable value drop out.",
        matches: [1, 3],
        query: titles({
          where: ({ metadata }) => metadata.path("theme").isNot(null),
        }),
      },
    ],
  },
};

export function queryLab(id: string) {
  const lab = labs[id];
  if (!lab) throw new Error(`Unknown query example: ${id}`);
  const { title, examples, values } = lab;
  const rowValue = (i: number) => {
    if (!examples.some((v) => v.values))
      return `<span>${escape(values[i]!)}</span>`;
    return `<span class="lab-values">${examples.map((v, j) => `<span ${j ? "hidden" : ""}>${escape((v.values ?? values)[i]!)}</span>`).join("")}</span>`;
  };
  const choices = examples.map(
    (example, i) =>
      `<button aria-pressed="${i === 0}">${escape(example.name)}</button>`,
  );
  const cases = examples.map((example, i) => {
    const { sql, parameters } = example.query.toSQL();
    const fields = typeof lab.focus === "string" ? lab.focus : lab.focus[i]!;
    return `<div ${i ? "hidden" : ""} data-matches="${example.matches.join(" ")}" data-fields="${escape(fields)}">
      ${snippet(sql, "sql", JSON.stringify(parameters, null, 2), `${id}-${i}-`)}
    </div>`;
  });
  const html = `${schemaSource(`${id}-schema`, labSchema)}<div class="lab" id="try-${id}" hidden>
    <div class="lab-head">${icon("trace")}${title}<span>Sample data</span></div>
    <div class="lab-choices" role="group" aria-label="${title}">${choices.join("")}</div>
    <div class="lab-code">${examples.map((v, i) => `<pre ${i ? "hidden" : ""}>${highlight(v.expression, typescriptLanguage)}</pre>`).join("")}</div>
    <div class="lab-rows" role="list" aria-label="Sample posts">
      ${rows
        .map(
          (name, i) => `<div role="listitem" class="lab-row">
        <span>${name}</span><i aria-hidden="true"></i>${rowValue(i)}
        <span class="lab-mark" role="img">${icon("check")}</span>
      </div>`,
        )
        .join("")}
    </div>
    <div class="lab-result" role="status" aria-atomic="true">${examples.map((v, i) => `<div ${i ? "hidden" : ""}><strong>${v.matches.length} of ${rows.length} ${v.matches.length === 1 ? "matches" : "match"}.</strong> ${escape(v.explanation)}</div>`).join("")}</div>
    <details class="lab-schema"><summary>${icon("nested")}Schema <span></span>${icon("down")}</summary>
      ${schemaTree(labSchema)}
      <button class="lab-source" popovertarget="${id}-schema">${icon("examples")}View schema.ts</button>
    </details>
    <details><summary>${icon("database")}Inspect SQL and parameters ${icon("down")}</summary>${cases.join("")}</details>
  </div>`;
  // The same comparison without the switches: every variant with its SQL.
  const markdown = [
    `Sample posts and their ${lab.legend}: ${rows.map((name, i) => `${name} (${values[i]})`).join(", ")}.`,
    ...examples.map((example) => {
      const { sql, parameters } = example.query.toSQL();
      const kept = example.matches.map((n) => rows[n - 1]).join(", ");
      return `**${example.name}:** \`${example.expression}\` keeps ${example.matches.length} of ${rows.length} posts (${kept}). ${example.explanation}

\`\`\`sql
${sql}
\`\`\`

Parameters: \`${JSON.stringify(parameters)}\``;
    }),
  ].join("\n\n");
  return {
    html,
    title,
    markdown,
    body: examples.map((v) => `${v.name}: ${v.expression}`).join(" · "),
  };
}
