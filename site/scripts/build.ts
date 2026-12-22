import { cp, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { build } from "esbuild";
import { compiler } from "../bundle";
import { compileQuery } from "../bundle/compile-query";
import { schemaContent, schemaScript } from "../../packages/kit/src/graph/html";
import {
  renderMermaid,
  schemaGraph,
} from "../../packages/kit/src/graph/mermaid";
import { appSchema } from "../../examples/schema";
import { layout } from "../src/layout";
import { playground } from "../src/components/editor";
import { samples, schema } from "../src/playground/samples";
import { describe, pageUrl } from "../src/seo";
import { basePath, siteUrl } from "../src/site";
import { buildGuides, type Doc, renderDoc } from "./guides";
import { buildLlms } from "./llms";
import { lastModified, writeSitemap } from "./sitemap";

const write = (name: string, body: string) => Bun.write(`dist/${name}`, body);

process.chdir(dirname(import.meta.dir));
await rm("dist", { recursive: true, force: true });
await mkdir("dist");
await cp("../docs/assets", "dist/assets", { recursive: true });
await cp("public", "dist", { recursive: true });
for (const name of ["geist", "geist-mono"]) {
  const dir = `node_modules/@fontsource-variable/${name}`;
  await cp(
    `${dir}/files/${name}-latin-wght-normal.woff2`,
    `dist/${name}.woff2`,
  );
  await cp(`${dir}/LICENSE`, `dist/${name}-LICENSE.txt`);
}
await build({
  entryPoints: {
    playground: "src/playground/playground.ts",
    ui: "src/client/ui.ts",
    benchmarks: "src/client/benchmarks.ts",
    theme: "src/client/theme.ts",
    sculpture: "src/motion/index.ts",
    style: "src/styles/style.css",
  },
  external: ["*.woff2"],
  bundle: true,
  format: "esm",
  outdir: "dist",
  minify: true,
});
await write("compiler.js", await compiler());
await write("schema.js", schemaScript);

const { docs, routes } = await buildGuides();

const graph = schemaGraph(appSchema.$snapshot());
const schemaFiles = ["users", "posts", "tags", "index"];
const schemaPage = describe({
  id: "schema",
  name: "Example schema",
  modified: lastModified("examples/schema", "packages/kit/src/graph"),
});
await write(
  "schema.html",
  layout(
    schemaPage,
    `${schemaContent(graph)}<script type="module" src="schema.js"></script>`,
  ),
);
const schemaDoc: Doc = {
  id: "schema",
  heading: "Example schema",
  description: schemaPage.description,
  sections: [
    {
      slug: "example-schema",
      depth: 1,
      text: "Example schema",
      markdown: `The runnable examples share ${graph.tables.length} tables and ${graph.edges.length} relations. [Browse them as a searchable map](${pageUrl("schema")}); \`symmetria graph schema.html\` writes the same page for your own schema.

${renderMermaid(graph, { fenced: true }).trim()}`,
    },
    {
      slug: "declarations",
      depth: 2,
      text: "Declarations",
      markdown: (
        await Promise.all(
          schemaFiles.map(async (name) => {
            const path = `examples/schema/${name}.ts`;
            const source = await Bun.file(`../${path}`).text();
            return `\`\`\`ts\n// ${path}\n${source.trim()}\n\`\`\``;
          }),
        )
      ).join("\n\n"),
    },
  ],
};

const playgroundPage = describe({
  id: "playground",
  name: "Playground",
  heading: "SQL playground",
  modified: lastModified(
    "site/src/playground",
    "site/src/components/editor.ts",
  ),
});
await write("playground.html", layout(playgroundPage, playground()));
const playgroundDoc: Doc = {
  id: "playground",
  heading: "SQL playground",
  description: playgroundPage.description,
  sections: [
    {
      slug: "sql-playground",
      depth: 1,
      text: "SQL playground",
      markdown: `The [playground](${pageUrl("playground")}) compiles a TypeScript query to PostgreSQL in the browser, without a database. These are its built-in examples with the SQL and parameters each one produces. They share this schema:

\`\`\`ts
${schema.trim()}
\`\`\``,
    },
    ...samples.map(({ name, code }) => {
      const { sql, parameters } = compileQuery(schema + code);
      return {
        slug: name.toLowerCase().replace(/[^a-z]+/g, "-"),
        depth: 2,
        text: name,
        markdown: `\`\`\`ts\n${code.trim()}\n\`\`\`\n\n\`\`\`sql\n${sql}\n\`\`\`\n\nParameters: \`${JSON.stringify(JSON.parse(parameters))}\``,
      };
    }),
  ],
};
for (const doc of [schemaDoc, playgroundDoc])
  await write(`${doc.id}.md`, renderDoc(doc.sections));

// GitHub Pages serves 404.html for any missing path, at any depth, so its
// links and assets are written from the root of the host.
const destinations = [
  ["index.html", "Introduction and setup"],
  ["first-query.html", "Your first query"],
  ["guide.html", "Core concepts"],
  ["reference.html", "API reference"],
  ["examples.html", "Runnable examples"],
  ["playground.html", "SQL playground"],
];
await write(
  "404.html",
  layout(
    describe({ id: "404", name: "Page not found" }),
    `<main class="not-found"><h1>Page not found</h1>
  <p>This address doesn't match a page in the Symmetria documentation. The page may have moved. Start from one of these, or press <kbd>/</kbd> to search.</p>
  <ul>${destinations.map(([file, label]) => `<li><a href="${file}">${label}</a></li>`).join("")}</ul></main>`,
  )
    .replaceAll(' aria-current="page"', "")
    .replace(/\b(href|src)="(?![a-z]+:|[/#])/g, `$1="${basePath}`),
);

await buildLlms([...docs, schemaDoc, playgroundDoc], routes);
const count = await writeSitemap();
console.log(`Listed ${count} pages of ${siteUrl} in sitemap.xml.`);
