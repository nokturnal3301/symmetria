import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { build } from "esbuild";
import { Marked } from "marked";
import GithubSlugger from "github-slugger";
import { compiler } from "./bundle";
import { renderSchemaBrowser } from "../packages/kit/src/graph/html";
import { schemaGraph } from "../packages/kit/src/graph/mermaid";
import { appSchema } from "../examples/schema";

const pages = [
  ["index", "Introduction", "README.md"],
  ["guide", "Core concepts", "docs/guide.md"],
  ["reference", "API reference", "docs/reference.md"],
  ["advanced", "Advanced recipes", "docs/advanced.md"],
  ["switching", "From Prisma & Drizzle", "docs/switching.md"],
  ["examples", "Examples", "examples/README.md"],
  ["frameworks", "Frameworks", "starters/README.md"],
  ["performance", "Query performance", "docs/performance.md"],
  ["vscode", "VS Code", "vscode/README.md"],
] as const;
const repo = "https://github.com/nokturnal3301/symmetria";
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"');
const search: { title: string; url: string; body: string }[] = [];
const write = (name: string, body: string) => Bun.write(`dist/${name}`, body);
const layout = (
  id: string,
  title: string,
  body: string,
  toc = "",
) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-eval'; worker-src blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">
<title>${escape(title)} · Symmetria</title>
<link rel="stylesheet" href="style.css"><script type="module" src="search.js"></script></head>
<body class="${id}"><header><a class="brand" href="index.html"><span>∿</span> Symmetria</a>
<button id="search">Search docs <kbd>/</kbd></button>
<a href="playground.html">Playground</a><a href="schema.html">Schema</a><a href="${repo}">GitHub ↗</a></header>
<dialog><input aria-label="Search documentation" placeholder="Search text, methods, examples…"><div id="results"></div></dialog>
<div class="shell"><nav><strong>Documentation</strong>
${pages.map(([name, label]) => `<a href="${name}.html" ${name === id ? 'aria-current="page"' : ""}>${escape(label)}</a>`).join("")}</nav>
<main>${body}</main>${toc ? `<aside><strong>On this page</strong>${toc}</aside>` : ""}</div></body></html>`;

process.chdir(import.meta.dir);
await rm("dist", { recursive: true, force: true });
await mkdir("dist");
await cp("../docs/assets", "dist/assets", { recursive: true });
await cp("style.css", "dist/style.css");
await build({
  entryPoints: ["playground.ts", "search.ts"],
  bundle: true,
  format: "esm",
  outdir: "dist",
  minify: true,
});
await write("compiler.js", await compiler());
await write(
  "schema.html",
  renderSchemaBrowser(schemaGraph(appSchema.$snapshot())),
);
for (const [id, title, path] of pages) {
  const slugger = new GithubSlugger();
  const toc: string[] = [];
  const md = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const label = text(inner);
        const slug = slugger.slug(label);
        if (depth === 2) toc.push(`<a href="#${slug}">${escape(label)}</a>`);
        return `<h${depth} id="${slug}">${inner}<a class="anchor" href="#${slug}" aria-label="Permalink">#</a></h${depth}>\n`;
      },
    },
  });
  const markdown = await Bun.file(`../${path}`).text();
  // The docs site already has navigation and a title in the wordmark.
  const source =
    id === "index"
      ? markdown
          .replace('<h1 align="center">Symmetria</h1>', "")
          .replace(
            /<p align="center">\s*<a href="#get-started">[^]*?<\/p>/,
            `<p class="actions"><a href="#get-started">Get started →</a><a href="playground.html">Try the playground</a></p>`,
          )
      : markdown;
  const html = (await md.parse(source)).replace(
    /(src|href|srcset)="([^"]+)"/g,
    (all, attr: string, url: string) => {
      if (/^(?:[a-z]+:|#|\/)/.test(url) || url === "playground.html")
        return all;
      const [relative, hash] = url.split("#");
      const target = posix.join(dirname(path), relative!);
      const local = pages.find((p) => p[2] === target);
      const link = local
        ? `${local[0]}.html`
        : target.startsWith("docs/assets/")
          ? target.slice(5)
          : target === "site/README.md"
            ? "playground.html"
            : `${repo}/blob/main/${target}`;
      return `${attr}="${link}${hash ? `#${hash}` : ""}"`;
    },
  );
  for (const section of html.split(/(?=<h[1234] id=")/)) {
    const heading = section.match(/^<h\d id="([^"]+)">(.*?)<a class="anchor"/);
    search.push({
      title: heading ? `${title} · ${text(heading[2]!)}` : title,
      url: `${id}.html${heading ? `#${heading[1]}` : ""}`,
      body: text(section).replace(/\s+/g, " ").trim(),
    });
  }
  await write(`${id}.html`, layout(id, title, html, toc.join("")));
}
await write("search.json", JSON.stringify(search));
await write(
  "playground.html",
  layout(
    "playground",
    "Playground",
    `
  <h1>TypeScript to PostgreSQL</h1>
  <p>Edit the schema and query. Preview runs locally, without a database. TypeScript annotations are stripped, not type-checked.</p>
  <div class="tools"><select id="sample" aria-label="Example"><option>Nested read</option><option>Join and filter</option><option>Aggregate</option><option>Insert</option></select>
  <button id="reset">Reset</button><button id="compile">Compile SQL ⌘ / Ctrl ↵</button></div>
  <div class="panels"><section><h2>TypeScript</h2><div id="editor"></div></section>
  <section><button id="copy" disabled>Copy SQL</button><h2>PostgreSQL</h2><p role="status" id="status"></p><pre id="sql"></pre><h2>Parameters</h2><pre id="parameters"></pre></section></div>
  <script type="module" src="playground.js"></script>`,
  ),
);
console.log(
  `Built ${pages.length} guides, ${search.length} searchable sections, playground and schema browser.`,
);
