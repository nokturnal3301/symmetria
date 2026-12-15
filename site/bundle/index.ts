import { build } from "esbuild";
import { resolve } from "node:path";

// Shared by the site build and the VS Code extension.
export const compiler = async () => {
  const shim = resolve(import.meta.dir, "browser.ts");
  const modules = [
    "node:async_hooks",
    "node:util",
    "node:crypto",
    "node:http",
    "symmetria-kit/inspect",
  ];
  const result = await build({
    absWorkingDir: import.meta.dir,
    entryPoints: ["compiler.ts"],
    bundle: true,
    write: false,
    minify: true,
    platform: "browser",
    target: "es2022",
    inject: [shim],
    alias: Object.fromEntries(modules.map((name) => [name, shim])),
    define: {
      "process.env.SYMMETRIA_FREEZE": '"1"',
      "process.env.NODE_ENV": '"production"',
    },
  });
  return result.outputFiles[0]!.text;
};
