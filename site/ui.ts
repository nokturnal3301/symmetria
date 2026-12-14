const dialog = document.querySelector("dialog")!;
const field = dialog.querySelector("input")!;
dialog.querySelector("button")!.onclick = () => dialog.close();
const results = document.getElementById("results")!;
type Section = { title: string; url: string; body: string };
let sections: Section[] = [];
const render = () => {
  const query = field.value.trim().toLowerCase();
  const terms = query.split(/\s+/);
  results.replaceChildren();
  const hits = sections.filter((s) =>
    terms.every((t) => `${s.title} ${s.body}`.toLowerCase().includes(t)),
  );
  hits.sort(
    (a, b) =>
      Number(b.title.toLowerCase().includes(query)) -
      Number(a.title.toLowerCase().includes(query)),
  );
  for (const hit of hits.slice(0, 20)) {
    const link = document.createElement("a");
    link.href = hit.url;
    link.textContent = hit.title;
    link.onclick = () => dialog.close();
    const detail = document.createElement("small");
    const start = Math.max(0, hit.body.toLowerCase().indexOf(terms[0]!) - 50);
    detail.textContent = hit.body.slice(start, start + 155);
    link.append(detail);
    results.append(link);
  }
  if (!hits.length) results.textContent = "No matching sections.";
};
const openSearch = async () => {
  dialog.showModal();
  field.select();
  if (!sections.length) {
    try {
      sections = await fetch("search.json").then((r) => r.json());
    } catch {
      results.textContent = "Search index unavailable.";
      return;
    }
  }
  render();
};
document.getElementById("search")!.onclick = openSearch;
field.oninput = render;
field.onkeydown = (e) => {
  if (e.key === "Enter") results.querySelector("a")?.click();
  if (e.key === "ArrowDown") {
    e.preventDefault();
    results.querySelector("a")?.focus();
  }
};
results.onkeydown = (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const link = e.target as HTMLAnchorElement;
  const next =
    e.key === "ArrowDown"
      ? link.nextElementSibling
      : link.previousElementSibling;
  ((next as HTMLElement | null) ?? field).focus();
};
document.addEventListener("keydown", (e) => {
  if (
    (e.key === "/" || ((e.metaKey || e.ctrlKey) && e.key === "k")) &&
    !dialog.open &&
    !(e.target as HTMLElement).isContentEditable &&
    !(e.target instanceof HTMLInputElement)
  ) {
    e.preventDefault();
    void openSearch();
  }
});
dialog.onclick = (e) => {
  if (e.target === dialog) dialog.close();
};

const menu = document.getElementById("menu")!;
const closeMenu = () => menu.setAttribute("aria-expanded", "false");
menu.onclick = () =>
  menu.setAttribute(
    "aria-expanded",
    String(menu.getAttribute("aria-expanded") !== "true"),
  );
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target as Node)) closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMenu();
});
document.getElementById("theme")!.onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
  try {
    localStorage.setItem("symmetria:theme", root.dataset.theme);
  } catch {}
};

document
  .querySelectorAll<HTMLButtonElement>(".wrap-button")
  .forEach((button) => {
    button.onclick = () =>
      button.setAttribute(
        "aria-pressed",
        String(button.getAttribute("aria-pressed") !== "true"),
      );
  });
// Copy the editor's entire document and the original, unwrapped SQL.
let noticeTimeout: ReturnType<typeof setTimeout>;
document
  .querySelectorAll<HTMLButtonElement>(".copy-button")
  .forEach((button) => {
    button.onclick = async () => {
      const code = button
        .closest(".install, .snippet, section")!
        .querySelector<HTMLElement>("code, #sql, #editor")!;
      const value = code.dataset.source ?? code.textContent;
      const notice = document.getElementById("notice")!;
      clearTimeout(noticeTimeout);
      try {
        await navigator.clipboard.writeText(value ?? "");
        button.classList.add("copied");
        setTimeout(() => button.classList.remove("copied"), 1600);
        notice.textContent = "Copied to clipboard";
      } catch {
        notice.textContent =
          "Clipboard unavailable. Select the text to copy it.";
      }
      noticeTimeout = setTimeout(() => {
        notice.textContent = "";
      }, 1800);
    };
  });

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
  const update = () => {
    const index = headings.findLastIndex(
      (h) => h.getBoundingClientRect().top <= 125,
    );
    if (index === current) return;
    toc[current]?.removeAttribute("aria-current");
    current = index;
    const link = toc[index];
    if (overview && start) {
      const gettingStarted = link?.hash === "#get-started";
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
  update();
}

const art = document.querySelector<HTMLElement>(".art");
if (
  art &&
  matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)")
    .matches
) {
  art.onpointermove = (e) => {
    const box = art.getBoundingClientRect();
    art.style.setProperty(
      "--x",
      `${((e.clientX - box.left) / box.width - 0.5) * 32}deg`,
    );
    art.style.setProperty(
      "--y",
      `${(0.5 - (e.clientY - box.top) / box.height) * 36}deg`,
    );
  };
  art.onpointerleave = () => {
    art.style.removeProperty("--x");
    art.style.removeProperty("--y");
  };
}
