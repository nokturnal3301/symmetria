import { pages } from "./content";
import { guide, siteLinks } from "./components/guide";
import { header } from "./components/header";
import { home } from "./components/home";
import { head, type PageMeta } from "./seo";

export const layout = (meta: PageMeta, body: string, toc = "") => {
  const { id } = meta;
  const page = pages.find(
    ([name]) => name === (id.startsWith("api-") ? "reference" : id),
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' ${id === "index" || id === "playground" ? "'unsafe-eval'" : ""}; worker-src blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">
${head(meta)}
<link rel="preload" href="geist.woff2" as="font" type="font/woff2" crossorigin>${id === "index" ? '<link rel="preload" href="geist-mono.woff2" as="font" type="font/woff2" crossorigin><link rel="modulepreload" href="sculpture.js">' : ""}
<script src="theme.js"></script><link rel="stylesheet" href="style.css"><script type="module" src="ui.js"></script></head>
<body class="${id === "404" ? "missing" : id}"><a class="skip" href="#content">Skip to content</a>${header(id)}
<div id="content">
${id === "index" ? home() : ""}
  ${page ? guide(meta, page[2], body, toc) : `<div class="frame workspace">${body}<footer>${siteLinks(meta)}</footer></div>`}
</div><div id="notice" role="status"></div></body></html>`;
};
