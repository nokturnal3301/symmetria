export const pages = [
  ["index", "Introduction", "README.md", "Overview"],
  ["guide", "Core concepts", "docs/guide.md"],
  ["reference", "API reference", "docs/reference.md"],
  ["examples", "Examples", "examples/README.md", "Guides"],
  ["advanced", "Advanced recipes", "docs/advanced.md"],
  ["performance", "Query performance", "docs/performance.md"],
  ["switching", "From Prisma & Drizzle", "docs/switching.md"],
  ["frameworks", "Framework starters", "starters/README.md", "Integrations"],
  ["vscode", "VS Code", "vscode/README.md"],
] as const;
export const repo = "https://github.com/nokturnal3301/symmetria";

// The home page also contains the introduction. Use local anchors at both
// "/" and "/index.html" to keep the editor and Drift alive while navigating.
export const homeLink = (id: string, anchor: string) =>
  `${id === "index" ? "" : "index.html"}#${anchor}`;
