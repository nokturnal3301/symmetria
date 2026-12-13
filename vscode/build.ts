import { compiler } from "../site/bundle";
import { copyFile } from "node:fs/promises";

process.chdir(import.meta.dir);
await Bun.write("dist/compiler.js", await compiler());
await copyFile("../LICENSE", "LICENSE");
