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
const theme = document.getElementById("theme")!;
const root = document.documentElement;
function switchTheme() {
  root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
  try {
    localStorage.setItem("symmetria:theme", root.dataset.theme);
  } catch {}
}
theme.onclick = () => {
  if (
    !document.startViewTransition ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return switchTheme();
  const box = theme.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const radius = Math.hypot(
    Math.max(x, innerWidth - x),
    Math.max(y, innerHeight - y),
  );
  root.style.setProperty("--theme-origin", `${x}px ${y}px`);
  root.style.setProperty("--theme-radius", `${radius}px`);
  document.startViewTransition(switchTheme);
};

const manager = document.querySelector<HTMLSelectElement>(".install select");
if (manager) {
  const command = document.querySelector(".install code")!;
  manager.onchange = () => {
    command.textContent = manager.value;
    try {
      localStorage.setItem("symmetria:install", manager.value);
    } catch {}
  };
  try {
    const saved = localStorage.getItem("symmetria:install");
    if (saved && Array.from(manager.options).some((o) => o.value === saved)) {
      manager.value = saved;
      command.textContent = saved;
    }
  } catch {}
}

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
        .closest(".install, .snippet, section, .params")!
        .querySelector<HTMLElement>("code, #sql, #editor, [data-source]")!;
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
