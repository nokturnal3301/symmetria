import { cp, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { build } from "esbuild";
import { compiler } from "../bundle";
import { schemaContent, schemaScript } from "../../packages/kit/src/graph/html";
import { schemaGraph } from "../../packages/kit/src/graph/mermaid";
import { appSchema } from "../../examples/schema";
import { layout } from "../src/layout";
import { playground } from "../src/components/editor";
import { buildGuides } from "./guides";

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
await write(
  "schema.html",
  layout(
    "schema",
    "Schema",
    `${schemaContent(schemaGraph(appSchema.$snapshot()))}<script type="module" src="schema.js"></script>`,
  ),
);
await buildGuides();
await write(
  "playground.html",
  layout("playground", "Playground", playground()),
);
