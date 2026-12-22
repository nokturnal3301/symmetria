import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { slug } from "github-slugger";
import { repo } from "../src/content";
import { basePath, sitePath } from "../src/site";
import { markdownLinks, prose } from "./markdown";

// Checks the built site without the network: every local link and anchor in
// the HTML, the Markdown editions and the llms files, links into this
// repository, the tags search engines read, and the sitemap.

const dist = resolve(dirname(import.meta.dir), "dist");
const root = resolve(dist, "../..");
const read = (file: string) => readFileSync(`${dist}/${file}`, "utf8");
const files = readdirSync(dist);
const pages = files.filter((file) => file.endsWith(".html"));
const texts = files.filter((file) => /\.md$|^llms.*\.txt$/.test(file));
const problems: string[] = [];
const fail = (file: string, message: string) =>
  problems.push(`${file}: ${message}`);

const html = new Map(pages.map((file) => [file, read(file)]));
const ids = new Map(
  [...html].map(([file, text]) => [
    file,
    new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!)),
  ]),
);
// Heading anchors of a Markdown file, as GitHub and the site derive them.
const headings = new Map(
  texts.map((file) => {
    const seen = new Map<string, number>();
    const anchors = new Set<string>();
    prose(read(file), (text) => {
      for (const [, title] of text.matchAll(/^#{1,6} (.+)$/gm)) {
        const name = slug(
          title!.replaceAll("`", "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"),
        );
        const count = seen.get(name) ?? 0;
        seen.set(name, count + 1);
        anchors.add(count ? `${name}-${count}` : name);
      }
      return text;
    });
    return [file, anchors] as const;
  }),
);

const sources = ["blob", "edit", "tree"].map((kind) => `${repo}/${kind}/main/`);
sources.push(
  `${repo.replace("github.com", "raw.githubusercontent.com")}/main/`,
);

/** Check one link found in `from`. Addresses outside the project pass. */
function check(from: string, url: string) {
  if (!url) return fail(from, "empty link");
  const source = sources.find((prefix) => url.startsWith(prefix));
  if (source) {
    const path = decodeURIComponent(url.slice(source.length).split(/[?#]/)[0]!);
    if (!existsSync(`${root}/${path}`))
      fail(from, `${url} is not a file in the repository`);
    return;
  }
  let local = sitePath(url);
  if (local === undefined) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return;
    if (url.startsWith("/")) {
      if (!url.startsWith(basePath))
        return fail(from, `${url} leaves the site's base path`);
      local = url.slice(basePath.length);
    } else if (url.startsWith("#") || url.startsWith("?")) local = from + url;
    else local = posix.join(posix.dirname(from), url);
  }
  const [path = "", hash] = local.split("#");
  const file = path.split("?")[0] || "index.html";
  if (!existsSync(`${dist}/${file}`))
    return fail(from, `${url} does not exist`);
  if (!hash) return;
  const anchors = ids.get(file) ?? headings.get(file);
  if (anchors && !anchors.has(decodeURIComponent(hash)))
    fail(from, `${url} has no such anchor`);
}

const reached = new Set(["index.html"]);
const queue = ["index.html"];
let links = 0;
for (const [file, text] of html) {
  for (const [, name, value] of text.matchAll(/\s(href|src|srcset)="([^"]*)"/g))
    for (const url of name === "srcset"
      ? value!.split(",").map((item) => item.trim().split(/\s+/)[0]!)
      : [value!]) {
      links += 1;
      check(file, url.replaceAll("&amp;", "&"));
    }

  for (const [, url] of text.matchAll(
    /<meta (?:property|name)="(?:og|twitter):(?:image|url)" content="([^"]+)"/g,
  ))
    check(file, url!);

  // What a crawler reads first.
  const count = (pattern: RegExp) => [...text.matchAll(pattern)].length;
  const missing = file === "404.html";
  for (const [label, pattern, expected] of [
    ["<title>", /<title>[^<]+<\/title>/g, 1],
    [
      "meta description",
      /<meta name="description" content="[^"]{50,200}">/g,
      1,
    ],
    ["<h1>", /<h1[\s>]/g, 1],
    ['<html lang="en">', /<html lang="en">/g, 1],
    [
      "canonical link",
      /<link rel="canonical" href="https:[^"]+">/g,
      missing ? 0 : 1,
    ],
    ["og:image", /<meta property="og:image" content="https:[^"]+\.png">/g, 1],
    [
      "twitter:card",
      /<meta name="twitter:card" content="summary_large_image">/g,
      1,
    ],
    [
      "Markdown alternate",
      /<link rel="alternate" type="text\/markdown"/g,
      missing ? 0 : 1,
    ],
    ["image without alt", /<img(?![^>]*\salt=)[^>]*>/g, 0],
  ] as const)
    if (count(pattern) !== expected)
      fail(file, `expected ${expected} × ${label}, found ${count(pattern)}`);
  for (const [, data] of text.matchAll(
    /<script type="application\/ld\+json">([^]*?)<\/script>/g,
  )) {
    try {
      const graph = JSON.parse(data!)["@graph"] as { "@type"?: string }[];
      if (!graph.every((node) => node["@type"])) throw new Error("no @type");
    } catch (error) {
      fail(file, `structured data does not parse: ${error}`);
    }
  }
}
// Every page must be reachable by following links from the home page.
while (queue.length) {
  const file = queue.pop()!;
  for (const [, url] of html.get(file)!.matchAll(/<a\s[^>]*href="([^"#?]+)/g)) {
    const next = sitePath(url!) ?? url!;
    if (html.has(next) && !reached.has(next)) {
      reached.add(next);
      queue.push(next);
    }
  }
}
const listed = new Set(
  [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    ([, url]) => sitePath(url!) || "index.html",
  ),
);
for (const file of pages) {
  if (file === "404.html") continue;
  if (!reached.has(file)) fail(file, "not linked from the home page");
  if (!listed.has(file)) fail(file, "not in sitemap.xml");
}
for (const file of listed)
  if (!html.has(file)) fail("sitemap.xml", `${file} does not exist`);

for (const file of texts)
  for (const url of markdownLinks(read(file))) {
    links += 1;
    check(file, url);
  }
for (const { url } of JSON.parse(read("search.json")) as { url: string }[])
  check("search.json", url);

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} problems in site/dist.`);
  process.exit(1);
}
console.log(
  `Checked ${links} links in ${pages.length} pages and ${texts.length} Markdown and llms files, and ${listed.size} sitemap entries.`,
);
