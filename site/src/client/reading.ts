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
  const contents = shell.querySelector("details");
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
  new ResizeObserver(update).observe(article);
  update();
}
