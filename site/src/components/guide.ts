import { homeLink, pages, repo } from "../content";
import { escape } from "../playground/syntax";
import { icon } from "./icons";

type Page = (typeof pages)[number];

function navigation(id: string) {
  return pages
    .map(([name, label, , group]) => {
      const href =
        name === "index" ? homeLink(id, "introduction") : `${name}.html`;
      const current = name === id ? 'aria-current="page"' : "";
      return `${group ? `<strong>${group}</strong>` : ""}
      <a href="${href}" ${current}>${icon(name)}${escape(label)}</a>
      ${name === "index" ? `<a href="${homeLink(id, "get-started")}">${icon("start")}Get started</a>` : ""}`;
    })
    .join("");
}

export const guide = ([id, title, path]: Page, body: string, toc: string) =>
  `<div class="docs"><div class="shell frame">
    <nav aria-label="Documentation">${navigation(id)}</nav>
    <main>
      <div class="reading-tools">
        <a href="${homeLink(id, "introduction")}">Docs</a> ${icon("right")} ${escape(title)}
        <button id="focus" aria-pressed="false" title="Toggle focus mode">${icon("focus")}Focus</button>
      </div>
      ${toc ? `<details class="contents"><summary>On this page ${icon("down")}</summary>${toc}</details>` : ""}
      ${body}
      <footer>
        <a href="${repo}/edit/main/${path}">Edit this page ${icon("external")}</a>
        <a href="#content">Back to top ↑</a>
      </footer>
    </main>
    ${toc ? `<aside><strong>${icon("list")}On this page</strong>${toc}</aside>` : ""}
  </div></div>`;
