// Apply the saved palette before loading styles, including on deep links.
try {
  if (localStorage.getItem("symmetria:theme") === "light")
    document.documentElement.dataset.theme = "light";
} catch {
  // The default theme also works with storage disabled.
}
