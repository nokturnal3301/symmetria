import { StreamLanguage } from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { typescriptLanguage } from "@codemirror/lang-javascript";
import { PostgreSQL } from "@codemirror/lang-sql";
import { version } from "../packages/runtime/package.json";
import { samples, schema } from "./samples";
import { compileQuery } from "./compile-query";
import { ribbon } from "./ribbon";
import { escape, highlight, sqlPreview } from "./syntax";

export const pages = [
  ["index", "Introduction", "README.md", "Overview"],
  ["guide", "Core concepts", "docs/guide.md"],
  ["reference", "API reference", "docs/reference.md"],
  ["examples", "Examples", "examples/README.md", "Guides"],
  ["advanced", "Advanced recipes", "docs/advanced.md"],
  ["performance", "Query performance", "docs/performance.md"],
  ["switching", "From Prisma & Drizzle", "docs/switching.md"],
  ["frameworks", "Framework starters", "starters/README.md", "Integrations"],
  ["vscode", "VS Code", "vscode/README.md"],
] as const;
export const repo = "https://github.com/nokturnal3301/symmetria";

const paths = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  external: "M5 19 19 5M6 5h13v13",
  menu: "M3 7h18M3 17h18",
  copy: "M10 9h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2ZM15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  reset: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  database:
    "M20 6a8 3 0 1 0-16 0 8 3 0 1 0 16 0ZM4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0",
  terminal: "m4 5 7 7-7 7m9-1h7",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  moon: "M20.5 14.5a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z",
  check: "m4 12 5 5L20 6",
  list: "M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1",
  close: "m6 6 12 12M6 18 18 6",
  wrap: "M3 5h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 18h5",
};
const icon = (name: keyof typeof paths) =>
  `<svg class="icon ${name}" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
const copy = (label: string, id = "") =>
  `<button class="icon-button copy-button" ${id ? `id="${id}"` : ""} title="Copy ${label}" aria-label="Copy ${label}">${icon("copy")}${icon("check")}</button>`;
const ts = `<b class="ts-icon" aria-hidden="true">TS</b>`;
const bash = StreamLanguage.define(shell);

export const snippet = (code: string, lang = "") => {
  const [label, badge, language] =
    lang === "ts"
      ? (["TypeScript", ts, typescriptLanguage] as const)
      : lang === "sh"
        ? (["Terminal", icon("terminal"), bash] as const)
        : lang === "sql"
          ? (["PostgreSQL", icon("database"), PostgreSQL.language] as const)
          : (["Text", "", undefined] as const);
  const lines = highlight(code, language).split("\n");
  return `<figure class="snippet ${lang === "ts" && lines.length > 3 ? "numbered" : ""}">
    <figcaption>${badge}${label}<button class="icon-button wrap-button" title="Wrap lines" aria-label="Wrap lines" aria-pressed="false">${icon("wrap")}</button>${copy("code")}</figcaption>
    <pre><code class="language-${escape(lang)}">${lines.map((line) => `<span class="line">${line}</span>`).join("\n")}</code></pre>
  </figure>\n`;
};

const editor = (home: boolean) => {
  const example = samples[0]!.code;
  const preview = home ? compileQuery(schema + example) : undefined;
  return `
<div class="workbench">
  <div class="tools">
    ${
      home
        ? `<div class="samples" role="group" aria-label="Examples">${samples.map(({ name }, i) => `<button aria-pressed="${i === 0}">${escape(name)}</button>`).join("")}</div>
    <a id="open-editor" href="playground.html">Open in Playground ${icon("external")}</a>`
        : `<select id="sample" aria-label="Example">${samples.map(({ name }) => `<option>${escape(name)}</option>`).join("")}</select>
    <button class="primary" id="compile">Compile SQL <kbd>⌘ ↵</kbd></button>`
    }
  </div>
  <div class="panels">
    <section>
      <div class="panel-heading">${ts}TypeScript ${home ? '<span class="hint">Editable</span>' : ""}
        <button class="icon-button" id="reset" title="Reset example" aria-label="Reset example">${icon("reset")}</button>
        ${copy("TypeScript", "copy-ts")}
      </div>
      <div id="editor">${home ? `<pre>${highlight(example, typescriptLanguage)}</pre>` : ""}</div>
    </section>
    <section>
      <div class="panel-heading">${icon("database")}PostgreSQL <span role="status" id="status"></span>${copy("SQL", "copy")}</div>
      <pre id="sql"${preview ? ` data-source="${escape(preview.sql)}"` : ""}>${preview ? sqlPreview(preview.sql) : ""}</pre>
      <div class="params">Parameters <pre id="parameters">${preview ? highlight(JSON.stringify(JSON.parse(preview.parameters)), typescriptLanguage) : ""}</pre></div>
    </section>
  </div>
</div>
<script type="module" src="playground.js"></script>`;
};

const home = () => `<div class="landing frame">
  <section class="hero" aria-label="Symmetria">
    <div class="intro">
      <div class="name"><h1>Symmetria</h1><a href="${repo}/blob/main/CHANGELOG.md">v${version}</a></div>
      <p>A type-safe PostgreSQL query builder for Node.js and Bun. Describe nested data in TypeScript and fetch it in a single SQL statement.</p>
      <div class="actions">
        <a class="primary" href="#get-started">Get started ${icon("arrow")}</a>
        <div class="install">${icon("terminal")}<code>npm i symmetria pg</code>${copy("install command")}</div>
      </div>
    </div>
    <div class="art">${ribbon()}
      <button class="inspect" aria-label="X-ray view" aria-pressed="false">
        <canvas aria-hidden="true"></canvas><span aria-hidden="true"></span>
      </button>
      <button class="motion" aria-label="Pause animation" title="Pause animation"></button>
    </div>
  </section>
  <script type="module" src="sculpture.js"></script>
  ${editor(true)}
</div>`;

export const playground = () => `<h1>SQL playground</h1>
  <p>Edit the schema and query, then compile to PostgreSQL. Runs in your browser without a database. TypeScript annotations are stripped, not type-checked.</p>
  ${editor(false)}`;

const header = (id: string) => `
<header class="top"><div class="frame bar">
  <a class="brand" href="index.html"><img src="mark.svg" width="36" height="30" alt="">Symmetria</a>
  <button id="menu" class="icon-button" aria-controls="links" aria-expanded="false" aria-label="Navigation">${icon("menu")}${icon("close")}</button>
  <nav id="links" aria-label="Primary">
    <a href="index.html#introduction" ${id !== "index" && id !== "playground" && id !== "schema" ? 'aria-current="page"' : ""}>Docs</a>
    <a href="playground.html" ${id === "playground" ? 'aria-current="page"' : ""}>Playground</a>
    <a href="schema.html" ${id === "schema" ? 'aria-current="page"' : ""}>Schema</a>
    <a class="mobile" href="index.html#get-started">Get started</a>
    ${pages
      .slice(1)
      .map(
        ([name, label]) =>
          `<a class="mobile" href="${name}.html">${escape(label)}</a>`,
      )
      .join("")}
  </nav>
  <button id="search" aria-label="Search documentation">${icon("search")}<span>Search docs</span><kbd>/</kbd></button>
  <a href="${repo}" class="github" aria-label="GitHub" title="GitHub"><svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38l-.01-1.49c-2.23.49-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.81.06 1.23.82 1.23.82.71 1.23 1.87.87 2.33.67.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.7 7.7 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.74.54 1.49l-.01 2.21c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg></a>
  <button class="icon-button" id="theme" title="Switch color theme" aria-label="Switch color theme">${icon("sun")}${icon("moon")}</button>
</div></header>
<dialog aria-label="Search docs"><div>${icon("search")}<input aria-label="Search documentation" placeholder="Search text, methods, examples…"><button class="icon-button" aria-label="Close">${icon("close")}</button></div><div id="results"></div></dialog>`;

export const layout = (id: string, title: string, body: string, toc = "") => {
  const page = pages.find(([name]) => name === id);
  const nav = pages
    .map(
      ([name, label, , group]) =>
        `${group ? `<strong>${group}</strong>` : ""}<a href="${name}.html${name === "index" ? "#introduction" : ""}" ${name === id ? 'aria-current="page"' : ""}>${escape(label)}</a>${name === "index" ? `<a href="index.html#get-started">Get started</a>` : ""}`,
    )
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' ${id === "index" || id === "playground" ? "'unsafe-eval'" : ""}; worker-src blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">
<title>${id === "index" ? "Symmetria — Type-safe PostgreSQL for TypeScript" : `${escape(title)} · Symmetria`}</title>
<link rel="icon" href="mark.svg"><link rel="preload" href="geist.woff2" as="font" type="font/woff2" crossorigin>
<script src="theme.js"></script><link rel="stylesheet" href="style.css"><script type="module" src="ui.js"></script></head>
<body class="${id}"><a class="skip" href="#content">Skip to content</a>${header(id)}
<div id="content">
${id === "index" ? home() : ""}
${
  page
    ? `<div class="docs"><div class="shell frame">
  <nav aria-label="Documentation">${nav}</nav>
  <main>${body}<footer><a href="${repo}/edit/main/${page[2]}">Edit this page ${icon("external")}</a><a href="#content">Back to top ↑</a></footer></main>
  ${toc ? `<aside><strong>${icon("list")}On this page</strong>${toc}</aside>` : ""}
</div></div>`
    : `<div class="frame workspace">${body}</div>`
}
</div><div id="notice" role="status"></div></body></html>`;
};
