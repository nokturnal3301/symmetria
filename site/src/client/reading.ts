import { linkParameters } from "../playground/bindings";
import { methods, normalizeQuery } from "./keywords";

document.querySelectorAll<HTMLElement>(".bound-query").forEach(linkParameters);

for (const lab of document.querySelectorAll<HTMLElement>(".lab")) {
  const buttons = lab.querySelectorAll<HTMLButtonElement>(
    ".lab-choices button",
  );
  const cases = lab.querySelectorAll<HTMLElement>("[data-matches]");
  const rows = lab.querySelectorAll<HTMLElement>(".lab-row");
  const select = (index: number) => {
    buttons.forEach((button, i) =>
      button.setAttribute("aria-pressed", String(i === index)),
    );
    lab.style.setProperty("--choice", String(index));
    cases.forEach((panel, i) => (panel.hidden = i !== index));
    for (const group of lab.querySelectorAll(
      ".lab-code, .lab-result, .lab-values",
    )) {
      Array.from(group.children).forEach((item, i) =>
        item.toggleAttribute("hidden", i !== index),
      );
    }
    const { matches: selected, fields } = cases[index]!.dataset;
    const focus = fields!.split(" ");
    lab.querySelector(".lab-schema summary span")!.textContent =
      focus.join(" · ");
    for (const row of lab.querySelectorAll<HTMLElement>("[data-field]"))
      row.classList.toggle("lit", focus.includes(row.dataset.field!));
    const matches = selected!.split(" ");
    rows.forEach((row, i) => {
      const match = matches.includes(String(i + 1));
      row.classList.toggle("match", match);
      row.lastElementChild!.setAttribute(
        "aria-label",
        match ? "Matches" : "Excluded",
      );
    });
  };
  buttons.forEach((button, i) => (button.onclick = () => select(i)));
  select(0);
  lab.hidden = false;
}

const focusButton = document.querySelector<HTMLButtonElement>("#focus");
if (focusButton) {
  const shell = document.querySelector<HTMLElement>(".shell")!;
  const setFocus = (on: boolean) => {
    shell.classList.toggle("focused", on);
    focusButton.setAttribute("aria-pressed", String(on));
  };
  focusButton.onclick = () => setFocus(!shell.classList.contains("focused"));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector("dialog[open]"))
      setFocus(false);
  });
  const contents = shell.querySelector<HTMLDetailsElement>(".contents");
  contents?.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) contents.open = false;
  });
}

const toc = Array.from(document.querySelectorAll<HTMLAnchorElement>("aside a"));
if (toc.length) {
  const headings = toc.map(
    (link) => document.getElementById(decodeURIComponent(link.hash.slice(1)))!,
  );
  const overview = document.querySelector(
    '.index .shell nav a[href$="#introduction"]',
  );
  const start = document.querySelector(
    '.index .shell nav a[href$="#get-started"]',
  );
  let current = -1;
  const article = document.querySelector(".shell main")!;
  const progress = document.querySelector<HTMLElement>(".progress")!;
  const update = () => {
    const box = article.getBoundingClientRect();
    const distance = Math.max(1, box.height - window.innerHeight + 100);
    const read = Math.min(1, Math.max(0, (100 - box.top) / distance));
    progress.style.transform = `scaleX(${read})`;
    const index =
      read === 1
        ? headings.length - 1
        : headings.findLastIndex((h) => h.getBoundingClientRect().top <= 125);
    if (index === current) return;
    toc[current]?.removeAttribute("aria-current");
    current = index;
    const link = toc[index];
    if (overview && start) {
      const gettingStarted = [
        "#get-started",
        "#new-database",
        "#existing-database",
      ].includes(link?.hash ?? "");
      (gettingStarted ? overview : start).removeAttribute("aria-current");
      (gettingStarted ? start : overview).setAttribute("aria-current", "page");
    }
    if (!link) return;
    link.setAttribute("aria-current", "location");
    const aside = link.parentElement!;
    if (
      link.offsetTop < aside.scrollTop ||
      link.offsetTop + link.offsetHeight > aside.scrollTop + aside.clientHeight
    )
      aside.scrollTop = link.offsetTop - aside.clientHeight / 3;
  };
  window.addEventListener("scroll", update, { passive: true });
  new ResizeObserver(update).observe(article);
  update();
}

const directory = document.querySelector<HTMLElement>(".catalog");
if (directory) {
  // A bookmarked reference.html#... opens the same heading in its chapter.
  function followBookmark() {
    const target = document.getElementById(location.hash.slice(1));
    if (target instanceof HTMLAnchorElement && directory?.contains(target))
      location.replace(target.href);
  }
  followBookmark();
  window.addEventListener("hashchange", followBookmark);
  const field = document.querySelector<HTMLInputElement>("#filter-topics")!;
  const expand = document.querySelector<HTMLButtonElement>("#expand-topics")!;
  const empty = document.querySelector<HTMLElement>("#no-topics")!;
  const topics = [...directory.querySelectorAll<HTMLElement>(".topic")];
  const visible = () =>
    topics
      .filter((topic) => !topic.hidden)
      .map((topic) => topic.querySelector("details")!);
  function describe() {
    const items = visible();
    const open = items.length > 0 && items.every((item) => item.open);
    expand.firstChild!.textContent = open ? "Collapse all " : "Expand all ";
    expand.setAttribute("aria-expanded", String(open));
    expand.disabled = items.length === 0;
    empty.hidden = items.length > 0;
  }
  expand.onclick = () => {
    const open = expand.getAttribute("aria-expanded") !== "true";
    for (const item of visible()) item.open = open;
    describe();
  };
  directory.addEventListener("toggle", describe, true);
  field.oninput = () => {
    const query = normalizeQuery(field.value);
    const terms = query.split(/\s+/);
    for (const topic of topics) {
      const details = topic.querySelector("details")!;
      const links = [...details.querySelectorAll("a")];
      const matches = links.filter((link) => {
        const text = `${link.textContent.toLowerCase()} ${methods[link.id] ?? ""}`;
        return terms.every((word) => text.includes(word));
      });
      const text = topic.textContent.toLowerCase();
      topic.hidden =
        !matches.length && !terms.every((word) => text.includes(word));
      for (const link of links)
        link.hidden = !!matches.length && !matches.includes(link);
      details.open = !topic.hidden && !!query;
      const count = matches.length || links.length;
      details.querySelector("summary")!.firstChild!.textContent =
        `${count} ${count === 1 ? "section" : "sections"} `;
    }
    describe();
  };
  empty.querySelector("button")!.onclick = () => {
    document.querySelector<HTMLInputElement>("dialog input")!.value =
      field.value;
    document.getElementById("search")!.click();
  };
}
