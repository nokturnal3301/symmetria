import { homeLink, pages, repo } from "../content";
import { escape } from "../playground/syntax";
import { icon } from "./icons";

export const header = (id: string) => `
<header class="top"><div class="frame bar">
  <a class="brand" href="${id === "index" ? "#content" : "index.html"}"><img src="mark.svg" width="36" height="30" alt="">Symmetria</a>
  <button id="menu" class="icon-button" aria-controls="links" aria-expanded="false" aria-label="Navigation">${icon("menu")}${icon("close")}</button>
  <nav id="links" aria-label="Primary">
    <a href="${homeLink(id, "introduction")}" ${id !== "index" && id !== "playground" && id !== "examples" ? 'aria-current="page"' : ""}>Docs</a>
    <a href="examples.html" ${id === "examples" ? 'aria-current="page"' : ""}>Examples</a>
    <a href="playground.html" ${id === "playground" ? 'aria-current="page"' : ""}>Playground</a>
    <a href="${homeLink(id, "symmetria-kit")}">Kit</a>
    <a href="${homeLink(id, "performance")}">Benchmarks</a>
    <a class="mobile" href="${homeLink(id, "get-started")}">Get started</a>
    ${pages
      .slice(1)
      .filter(([name]) => name !== "examples")
      .map(
        ([name, label]) =>
          `<a class="mobile" href="${name}.html">${escape(label)}</a>`,
      )
      .join("")}
  </nav>
  <button id="search" aria-label="Search documentation">${icon("search")}<span>Search docs</span><kbd>/</kbd></button>
  <a href="${repo}" class="github" aria-label="GitHub" title="GitHub"><svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38l-.01-1.49c-2.23.49-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.81.06 1.23.82 1.23.82.71 1.23 1.87.87 2.33.67.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.7 7.7 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.74.54 1.49l-.01 2.21c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg></a>
  <button class="icon-button" id="theme" title="Switch color theme" aria-label="Switch color theme">${icon("sun")}${icon("moon")}</button>
</div><div class="progress"></div></header>
<dialog aria-label="Search docs"><div>${icon("search")}<input aria-label="Search documentation" placeholder="Search text, methods, examples…"><button class="icon-button" aria-label="Close">${icon("close")}</button></div><div id="results"></div>
  <div class="shortcuts"><kbd>↑</kbd><kbd>↓</kbd> Navigate <kbd>↵</kbd> Open <kbd>Esc</kbd> Close</div>
</dialog>`;
