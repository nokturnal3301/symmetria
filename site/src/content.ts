export const pages = [
  ["index", "Introduction", "README.md", "Start here"],
  ["first-query", "Your first query", "site/content/first-query.md"],
  ["guide", "Core concepts", "docs/guide.md"],
  ["examples", "Examples", "examples/README.md", "Guides"],
  ["advanced", "Advanced recipes", "docs/advanced.md"],
  ["performance", "Query performance", "docs/performance.md"],
  ["benchmarks", "Benchmark results", "benchmarks/report/README.md"],
  ["switching", "From Prisma & Drizzle", "docs/switching.md"],
  ["reference", "API reference", "docs/reference.md", "Reference"],
  ["frameworks", "Framework starters", "starters/README.md", "Integrations"],
  ["vscode", "VS Code", "vscode/README.md"],
] as const;

// Every chapter starts at an existing heading in the shared Markdown.
// Subsections travel with their parent unless they start another chapter.
export const chapters = [
  {
    id: "api-schema",
    title: "Schema & connections",
    icon: "database",
    intro:
      "Declare tables, connect to PostgreSQL and control which rows a database handle can see.",
    sections: ["schema-and-connection", "scoped-databases"],
  },
  {
    id: "api-columns",
    title: "Columns & indexes",
    icon: "guide",
    intro:
      "Model enums and JSON, compute fields and choose keys, constraints and indexes.",
    sections: [
      "computed-fields-enums-and-json",
      "indexes",
      "primary-keys-and-check-constraints",
    ],
  },
  {
    id: "api-select",
    title: "Select & join",
    icon: "join",
    intro:
      "Choose result fields, join tables, reuse a projection or prepare a query with parameters.",
    sections: ["select", "prepared-queries"],
  },
  {
    id: "api-reads",
    title: "Relations & pagination",
    icon: "nested",
    intro:
      "Filter related rows, load nested collections and read large results one page at a time.",
    sections: [
      "shape-the-result-directly",
      "nested-relations",
      "unique-key-lookups",
    ],
  },
  {
    id: "api-writes",
    title: "Writes & transactions",
    icon: "insert",
    intro:
      "Insert, update or delete rows, handle conflicts and commit related changes together.",
    sections: ["insert-update-delete", "atomic-nested-inserts", "transactions"],
  },
  {
    id: "api-analytics",
    title: "Aggregates & CTEs",
    icon: "aggregate",
    intro:
      "Compute totals, rank rows with window functions and reuse a query as a named SQL expression.",
    sections: ["aggregates-and-subqueries", "ctes-and-window-functions"],
  },
  {
    id: "api-types",
    title: "Values & drivers",
    icon: "reference",
    intro:
      "Map PostgreSQL values to TypeScript, choose an adapter and handle database errors.",
    sections: ["values-and-drivers", "arrays", "better-auth"],
  },
  {
    id: "api-search",
    title: "Search & vectors",
    icon: "search",
    intro:
      "Rank text matches, find nearby vectors with pgvector or combine both in a single search.",
    sections: [
      "full-text-search",
      "vectors-pgvector",
      "search-by-words-and-meaning",
    ],
  },
  {
    id: "api-inspection",
    title: "Inspection & profiling",
    icon: "performance",
    intro:
      "Inspect SQL, trace a request, review index suggestions and export OpenTelemetry spans.",
    sections: ["query-inspector", "live-request-profiler", "opentelemetry"],
  },
  {
    id: "api-migrations",
    title: "Migration tools",
    icon: "terminal",
    intro:
      "Configure Symmetria Kit, compare schemas, generate migration files and inspect the SQL.",
    sections: ["migrations"],
  },
  {
    id: "api-deployment",
    title: "Deploying migrations",
    icon: "switching",
    intro:
      "Adopt an existing database, plan a rollout, verify a migration and recover a failed step.",
    sections: ["adopting-an-existing-database"],
  },
  {
    id: "api-development",
    title: "Project development",
    icon: "examples",
    intro:
      "Build the packages from source and run the repository’s tests and examples.",
    sections: ["development", "license"],
  },
] as const;
export const repo = "https://github.com/nokturnal3301/symmetria";

// The home page also contains the introduction. Use local anchors at both
// "/" and "/index.html" to keep the editor and Drift alive while navigating.
export const homeLink = (id: string, anchor: string) =>
  `${id === "index" ? "" : "index.html"}#${anchor}`;
