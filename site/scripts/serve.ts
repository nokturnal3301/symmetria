import { resolve, sep } from "node:path";
const root = resolve(import.meta.dir, "../dist");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 4390),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const file = resolve(root, path === "/" ? "index.html" : path.slice(1));
    if (!file.startsWith(root + sep) || !(await Bun.file(file).exists()))
      return new Response(null, { status: 404 });
    return new Response(Bun.file(file));
  },
});
console.log(server.url.href);
