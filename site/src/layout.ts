import { pages } from "./content";
import { guide } from "./components/guide";
import { header } from "./components/header";
import { home } from "./components/home";
import { escape } from "./playground/syntax";

export const layout = (id: string, title: string, body: string, toc = "") => {
  const page = pages.find(
    ([name]) => name === (id.startsWith("api-") ? "reference" : id),
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' ${id === "index" || id === "playground" ? "'unsafe-eval'" : ""}; worker-src blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'">
<title>${id === "index" ? "Symmetria — Type-safe PostgreSQL for TypeScript" : `${escape(title)} · Symmetria`}</title>
<link rel="icon" href="mark.svg"><link rel="preload" href="geist.woff2" as="font" type="font/woff2" crossorigin>
${id === "index" ? '<link rel="preload" href="geist-mono.woff2" as="font" type="font/woff2" crossorigin><link rel="modulepreload" href="sculpture.js">' : ""}
<script src="theme.js"></script><link rel="stylesheet" href="style.css"><script type="module" src="ui.js"></script></head>
<body class="${id}"><a class="skip" href="#content">Skip to content</a>${header(id)}
<div id="content">
${id === "index" ? home() : ""}
  ${page ? guide(id, title, page[2], body, toc) : `<div class="frame workspace">${body}</div>`}
</div><div id="notice" role="status"></div></body></html>`;
};
