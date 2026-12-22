import { resolve, sep } from "node:path";
import { basePath } from "../src/site";

const root = resolve(import.meta.dir, "../dist");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 4390),
  async fetch(req) {
    // Serve the site at "/" and at its published path, as the 404 page links
    // from the root of the host.
    let path = new URL(req.url).pathname;
    if (path.startsWith(basePath)) path = `/${path.slice(basePath.length)}`;
    const file = resolve(root, path === "/" ? "index.html" : path.slice(1));
    if (file.startsWith(root + sep) && (await Bun.file(file).exists()))
      return new Response(Bun.file(file));
    return new Response(Bun.file(resolve(root, "404.html")), { status: 404 });
  },
});
console.log(server.url.href);
