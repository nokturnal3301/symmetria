import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { build } from "esbuild";
import { Marked } from "marked";
import GithubSlugger from "github-slugger";
import { compiler } from "./bundle";
import { compileQuery } from "./compile-query";
import { samples, schema } from "./samples";
import { schemaContent, schemaScript } from "../packages/kit/src/graph/html";
import { schemaGraph } from "../packages/kit/src/graph/mermaid";
import { appSchema } from "../examples/schema";
import { layout, pages, playground, repo, snippet } from "./layout";
import { escape } from "./syntax";

const text = (html: string) =>
  html
    .replace(/<figcaption>.*?<\/figcaption>/g, "")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"');
const search: { title: string; url: string; body: string }[] = [];
const write = (name: string, body: string) => Bun.write(`dist/${name}`, body);

process.chdir(import.meta.dir);
await rm("dist", { recursive: true, force: true });
await mkdir("dist");
await cp("../docs/assets", "dist/assets", { recursive: true });
await cp("style.css", "dist/style.css");
await cp("motion.html", "dist/motion.html");
await cp("mark.svg", "dist/mark.svg");
for (const name of ["geist", "geist-mono"]) {
  const dir = `node_modules/@fontsource-variable/${name}`;
  await cp(
    `${dir}/files/${name}-latin-wght-normal.woff2`,
    `dist/${name}.woff2`,
  );
  await cp(`${dir}/LICENSE`, `dist/${name}-LICENSE.txt`);
}
await build({
  entryPoints: [
    "playground.ts",
    "ui.ts",
    "theme.ts",
    "sculpture.ts",
    "motion.ts",
  ],
  define: {
    GLYPH_ROWS: JSON.stringify(
      samples.map(({ code }) => [code, compileQuery(schema + code).sql]),
    ),
  },
  bundle: true,
  format: "esm",
  outdir: "dist",
  minify: true,
});
await write("compiler.js", await compiler());
await write("schema.js", schemaScript);
await write(
  "schema.html",
  layout(
    "schema",
    "Schema",
    `${schemaContent(schemaGraph(appSchema.$snapshot()))}<script type="module" src="schema.js"></script>`,
  ),
);
for (const [id, title, path] of pages) {
  const slugger = new GithubSlugger();
  const toc: string[] = [];
  const md = new Marked({
    renderer: {
      code({ text, lang }) {
        return snippet(text, lang);
      },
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
  // The website has its own cover and navigation, independent of GitHub's.
  const source =
    id === "index"
      ? `# Introduction\n\n${markdown.slice(markdown.indexOf("```ts"))}`
      : markdown.replace(/^\[← Symmetria\][^]*?\n\n/m, "");
  const html = (await md.parse(source)).replace(
    /(src|href|srcset)="([^"]+)"/g,
    (all, attr: string, url: string) => {
      const site = "https://nokturnal3301.github.io/symmetria/";
      if (url.startsWith(site)) return `${attr}="${url.slice(site.length)}"`;
      if (/^(?:[a-z]+:|#|\/)/.test(url)) return all;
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
    const body = text(section).replace(/\s+/g, " ").trim();
    if (!body) continue;
    search.push({
      title:
        heading && text(heading[2]!) !== title
          ? `${title} · ${text(heading[2]!)}`
          : title,
      url: `${id}.html${heading ? `#${heading[1]}` : ""}`,
      body,
    });
  }
  await write(`${id}.html`, layout(id, title, html, toc.join("")));
}
await write("search.json", JSON.stringify(search));
await write(
  "playground.html",
  layout("playground", "Playground", playground()),
);
console.log(
  `Built ${pages.length} guides, ${search.length} searchable sections, playground and schema browser.`,
);
