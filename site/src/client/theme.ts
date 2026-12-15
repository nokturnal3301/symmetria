// Set the initial view before styles load, even if the editor is still downloading.
if (location.hash === "#show-schema")
  document.documentElement.classList.add("show-tables");

try {
  if (localStorage.getItem("symmetria:theme") === "light")
    document.documentElement.dataset.theme = "light";
} catch {
  // The default theme also works with storage disabled.
}
