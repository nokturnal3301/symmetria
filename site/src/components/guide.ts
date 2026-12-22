import { chapters, homeLink, pages, repo } from "../content";
import { escape } from "../playground/syntax";
import type { PageMeta } from "../seo";
import { icon } from "./icons";

export type Section = {
  label: string;
  slug: string;
  depth: number;
  body: string;
};
type Topic = Omit<(typeof chapters)[number], "sections"> & {
  sections: Section[];
};

// The source headings and their links stay intact. The reading rail uses
// shorter labels so long chapter titles don't swallow the outline.
const labels: Record<string, string> = {
  performance: "Benchmarks",
  "1-describe-data-once-connect-where-needed": "Schema & connection",
  "2-a-shape-describes-the-result": "Result shapes",
  "3-choose-a-flat-field-or-a-nested-result": "Related data",
  "4-use-an-explicit-join-when-its-behavior-matters": "Explicit JOINs",
  "5-write-rows-and-group-work-in-a-transaction": "Writes & transactions",
  "6-keep-large-values-exact-at-the-json-boundary": "Big integers & JSON",
  "7-search-vectors-and-relations-without-keys": "Search & legacy tables",
  "8-read-large-results-in-batches": "Large results",
  "destructive-changes-and-type-conversions": "Destructive changes",
  "transaction-boundaries-and-checksums": "Transactions & checksums",
  "operator-classes-storage-parameters-and-vector-indexes": "Index options",
  "primary-keys-and-check-constraints": "Keys & checks",
  "how-many-rows-do-you-expect": "Row counts",
  "relations-without-a-foreign-key": "Without foreign keys",
  "relate-tables-without-a-foreign-key": "Without foreign keys",
  "several-reads-in-one-statement": "Batched reads",
  "conditional-filters-and-narrowing": "Conditional filters",
  "search-vectors-and-tables-without-keys": "Search & legacy tables",
  "1-author-analytics-three-ctes-windows-and-nested-results":
    "Author analytics",
  "2-bulk-import-resolve-keys-batch-upsert-commit": "Bulk import",
  "3-work-queue-concurrent-claims-and-expiring-leases": "Work queue",
  "reference-modifiers-and-the-earlier-spelling": "Reference modifiers",
  "an-object-or-collection-inside-the-current-row": "Nested objects & lists",
  "why-a-required-author-still-has-a-nullable-object": "Nullable results",
  "a-related-field-in-the-current-row": "Flat fields",
};

/** `second` renders a page title one level down, on a page with its own h1. */
export function heading({ depth, slug, label }: Section, second = false) {
  const number = label.match(/^(\d+)\. /);
  const title = number
    ? `<span class="step-no">${number[1]!.padStart(2, "0")}</span> ${escape(label.slice(number[0].length))}`
    : escape(label);
  const tag = second ? "h2" : `h${depth}`;
  return `<${tag} id="${slug}"${second ? ' class="page-title"' : ""}>${title}<a class="anchor" href="#${slug}" aria-label="Permalink">${icon("link")}</a></${tag}>\n`;
}

export const outline = (sections: Section[]) =>
  sections
    .slice(1)
    .map(
      ({ depth, slug, label }) =>
        `<a href="#${slug}" data-depth="${depth}">${escape(labels[slug] ?? label)}</a>`,
    )
    .join("");

export function catalog(topics: Topic[]) {
  const cards = topics
    .map(
      ({ id, title, intro, icon: symbol, sections }) =>
        `<section class="topic">
      <a href="${id}.html">${icon(symbol)}${escape(title)}${icon("arrow")}</a>
      <p>${escape(intro)}</p>
      <details><summary>${sections.length} ${sections.length === 1 ? "section" : "sections"} ${icon("down")}</summary>
        ${sections.map(({ slug, label }) => `<a id="${slug}" href="${id}.html#${slug}">${escape(label)}</a>`).join("")}
      </details>
    </section>`,
    )
    .join("");
  return `<div class="topic-tools"><label>${icon("search")}<input type="search" id="filter-topics" aria-label="Filter API topics" placeholder="Filter topics, e.g. joins, indexes, pgvector"></label>
    <button id="expand-topics" aria-expanded="false">Expand all ${icon("down")}</button></div>
    <div class="catalog">${cards}</div>
    <p id="no-topics" hidden>No matching topics. <button>Search the full documentation</button></p>
    <a class="schema-link" href="schema.html">${icon("database")}Explore the example schema ${icon("arrow")}</a>`;
}

export const startHere = `<div class="start-here">
  <a href="first-query.html">${icon("first-query")}Try your first query ${icon("arrow")}</a>
  <a href="#get-started">${icon("database")}Connect PostgreSQL ${icon("arrow")}</a>
  <a href="reference.html">${icon("reference")}Browse the API ${icon("arrow")}</a>
</div>`;

function navigation(id: string) {
  if (id.startsWith("api-"))
    return `<a class="back" href="reference.html">${icon("left")}API reference</a>
      <strong>Chapters</strong>${chapters
        .map(
          (c) =>
            `<a href="${c.id}.html" ${id === c.id ? 'aria-current="page"' : ""}>${icon(c.icon)}${escape(c.title)}</a>`,
        )
        .join("")}
      <strong>Resources</strong>
      <a href="guide.html">${icon("guide")}Core concepts</a>
      <a href="examples.html">${icon("examples")}Examples</a>
      <a href="schema.html">${icon("database")}Example schema</a>`;
  return pages
    .map(([name, label, , group]) => {
      const href =
        name === "index" ? homeLink(id, "introduction") : `${name}.html`;
      const current = name === id ? 'aria-current="page"' : "";
      return `${group ? `<strong>${group}</strong>` : ""}
      <a href="${href}" ${current}>${icon(name)}${escape(label)}</a>
      ${name === "index" ? `<a href="${homeLink(id, "get-started")}">${icon("start")}Get started</a>` : ""}
      ${name === "reference" ? `<a href="schema.html">${icon("database")}Example schema</a>` : ""}`;
    })
    .join("");
}

const order = pages.flatMap<{ id: string; title: string }>(([id, title]) =>
  id === "reference" ? [{ id, title }, ...chapters] : [{ id, title }],
);

function neighbors(id: string) {
  const index = order.findIndex((item) => item.id === id);
  const link = (item: (typeof order)[number] | undefined, next: boolean) =>
    item
      ? `<a rel="${next ? "next" : "prev"}" href="${item.id === "index" ? "index.html#introduction" : `${item.id}.html`}">
      <small>${next ? "Next" : "Previous"}</small>${escape(item.title)}${icon("arrow")}
    </a>`
      : "";
  return `<div class="neighbors">${link(order[index - 1], false)}${link(order[index + 1], true)}</div>`;
}

/** Where people and agents find the plain-text edition of the docs. */
export const siteLinks = (meta: PageMeta) =>
  `${meta.markdown ? `<a href="${meta.id}.md" type="text/markdown">View as Markdown</a>` : ""}<a href="llms.txt" title="llms.txt: the documentation as plain Markdown for AI coding agents">For AI agents</a>`;

export function guide(meta: PageMeta, path: string, body: string, toc: string) {
  const { id, name: title } = meta;
  const api = id.startsWith("api-");
  return `<div class="docs"><div class="shell frame">
    <nav aria-label="Documentation">${navigation(id)}</nav>
    <main>
      <div class="reading-tools">
        <a href="${homeLink(id, "introduction")}">Docs</a> ${icon("right")}
        ${api ? `<a href="reference.html">API reference</a> ${icon("right")}` : ""}<span>${escape(title)}</span>
        ${id === "reference" ? "" : `<button id="focus" aria-pressed="false" title="Toggle focus mode">${icon("focus")}Focus</button>`}
      </div>
      ${toc ? `<details class="contents"><summary>On this page ${icon("down")}</summary>${toc}</details>` : ""}
      ${body}
      ${neighbors(id)}
      <footer>
        <a href="${repo}/edit/main/${path}">Edit this page ${icon("external")}</a>
        ${siteLinks(meta)}
        <a href="${id === "index" ? "#introduction" : "#content"}">Back to top ↑</a>
      </footer>
    </main>
    ${toc ? `<aside><strong>${icon("list")}On this page</strong>${toc}</aside>` : ""}
  </div></div>`;
}
