import { engines } from "../../package.json";
import { version } from "../../packages/runtime/package.json";
import { chapters, repo } from "./content";
import { escape } from "./playground/syntax";
import { googleVerification, siteUrl } from "./site";

export type PageMeta = {
  /** The file name without its extension. */
  id: string;
  /** The short name in navigation and breadcrumbs. */
  name: string;
  /** The page's own first heading. */
  heading: string;
  /** The search result title, including the site name. */
  title: string;
  description: string;
  kind: "home" | "article" | "tool" | "missing";
  /** The last commit date of the page's sources. */
  modified?: string;
  /** The page has a Markdown version beside it. */
  markdown: boolean;
};

export const tagline =
  "Type-safe, SQL-first PostgreSQL query builder for TypeScript on Node.js and Bun";

// Search titles name the topic in the words people type. A description is
// set here only where the page's own opening doesn't stand on its own.
const entries: Record<string, { title: string; description?: string }> = {
  index: {
    title: "Symmetria — type-safe PostgreSQL query builder for TypeScript",
    description: `${tagline}. An ORM alternative: relations, nested reads in one statement, a migrations CLI.`,
  },
  "first-query": { title: "Your first query: TypeScript to PostgreSQL SQL" },
  guide: { title: "Core concepts: relations, joins and nested results" },
  examples: {
    title: "Runnable PostgreSQL query examples in TypeScript",
    description:
      "Runnable Symmetria examples for PostgreSQL: compare queries in the browser, print SQL offline or pick a program for reads, writes, transactions, search and vectors.",
  },
  advanced: {
    title: "Advanced recipes: CTEs, bulk upserts, a work queue",
    description:
      "Three complete PostgreSQL programs in TypeScript: an author report with CTEs and window functions, a repeatable bulk import and a concurrent work queue.",
  },
  performance: {
    title: "Find expensive PostgreSQL queries: profiler and plans",
  },
  benchmarks: {
    title: "PostgreSQL benchmarks: Symmetria, Drizzle, Kysely, Prisma",
    description:
      "Measured PostgreSQL latency and throughput for Symmetria, Drizzle, Kysely, Prisma and hand-written Bun.SQL on one dataset: lookups, joins, nested reads, inserts and updates.",
  },
  switching: {
    title: "Switching from Prisma or Drizzle to Symmetria",
    description:
      "Evaluating Symmetria as a Prisma or Drizzle alternative? Import your PostgreSQL schema, compare one query at a time on the same database and move migrations when ready.",
  },
  reference: {
    title: "API reference: schema, queries, writes and migrations",
    description:
      "Symmetria API reference by task: schema and connections, SELECT and JOIN, nested relations, writes and transactions, aggregates, search, vectors and migrations.",
  },
  frameworks: { title: "Next.js, Hono and Elysia starters for PostgreSQL" },
  vscode: { title: "VS Code extension: preview SQL for TypeScript queries" },
  playground: {
    title: "SQL playground: compile TypeScript to PostgreSQL",
    description:
      "Write a Symmetria query in TypeScript and see the PostgreSQL statement and parameters it compiles to. Runs in your browser without a database or an install.",
  },
  schema: {
    title: "Example schema: tables, relations and foreign keys",
    description:
      "Browse the tables, columns and foreign keys of the Symmetria example schema in a searchable map, the same page that symmetria graph writes for your own database.",
  },
  "404": {
    title: "Page not found",
    description:
      "This address doesn't match a page in the Symmetria documentation.",
  },
  "api-schema": { title: "Schema, relations and PostgreSQL connections" },
  "api-columns": { title: "Columns, enums, JSON, indexes and constraints" },
  "api-select": { title: "SELECT, JOINs, projections and prepared queries" },
  "api-reads": {
    title: "Nested relations, JSON aggregation and cursor pages",
  },
  "api-writes": { title: "INSERT, UPDATE, DELETE, upserts and transactions" },
  "api-analytics": { title: "Aggregates, window functions and CTEs" },
  "api-types": {
    title: "PostgreSQL types, drivers for Node.js and Bun, errors",
  },
  "api-search": { title: "Full-text search and pgvector in TypeScript" },
  "api-inspection": {
    title: "Query inspector, live profiler and OpenTelemetry",
  },
  "api-migrations": {
    title: "PostgreSQL migrations in TypeScript: Symmetria Kit CLI",
  },
  "api-deployment": {
    title: "Deploying migrations: adopt, plan, verify and recover",
  },
  "api-development": { title: "Building and testing Symmetria from source" },
};

/**
 * A description from a page's opening text: whole sentences up to about 180
 * characters, or one long sentence cut at a word.
 */
export function summarize(text: string) {
  const sentences = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/);
  let result = "";
  for (const sentence of sentences) {
    const next = result ? `${result} ${sentence}` : sentence;
    if (next.length > 180) break;
    result = next;
    if (result.length >= 110) break;
  }
  if (result) return result;
  const cut = sentences[0]!.slice(0, 178);
  return `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:–—-]$/, "")}…`;
}

const known = new Map<string, PageMeta>();

/** Describe one page. `opening` is the plain text under its first heading. */
export function describe(page: {
  id: string;
  name: string;
  heading?: string;
  opening?: string;
  modified?: string;
}): PageMeta {
  const { id, name, modified } = page;
  const entry = entries[id];
  if (!entry) throw new Error(`Add a search title for "${id}" in src/seo.ts`);
  const chapter = chapters.find((item) => item.id === id);
  const description =
    entry.description ??
    (chapter
      ? `${chapter.intro} Symmetria API reference for PostgreSQL and TypeScript.`
      : summarize(page.opening ?? ""));
  if (description.length < 50)
    throw new Error(`The description of "${id}" is too short: ${description}`);
  const meta: PageMeta = {
    id,
    name,
    heading: page.heading ?? name,
    title: entry.title.includes("Symmetria")
      ? entry.title
      : `${entry.title} · Symmetria`,
    description,
    kind:
      id === "index"
        ? "home"
        : id === "404"
          ? "missing"
          : id === "playground" || id === "schema"
            ? "tool"
            : "article",
    markdown: id !== "404",
    ...(modified ? { modified } : {}),
  };
  for (const other of known.values()) {
    if (other.id === id) continue;
    if (other.title === meta.title || other.description === meta.description)
      throw new Error(
        `"${id}" repeats the title or description of "${other.id}"`,
      );
  }
  known.set(id, meta);
  return meta;
}

/** Every described page that search engines should index, in build order. */
export const indexed = () =>
  [...known.values()].filter((page) => page.kind !== "missing");

export const pageUrl = (id: string, extension = "html") =>
  id === "index" && extension === "html"
    ? siteUrl
    : `${siteUrl}${id}.${extension}`;

export const socialCard = {
  file: "social-card.png",
  width: 1200,
  height: 630,
  alt: "Symmetria: a type-safe PostgreSQL query builder for TypeScript.",
};

function structuredData(page: PageMeta) {
  const url = pageUrl(page.id);
  const website = {
    "@type": "WebSite",
    "@id": `${siteUrl}#website`,
    url: siteUrl,
    name: "Symmetria",
    description: `${tagline}.`,
    inLanguage: "en",
  };
  if (page.kind === "home")
    return [
      website,
      {
        "@type": "SoftwareSourceCode",
        "@id": `${siteUrl}#source`,
        name: "Symmetria",
        description: page.description,
        url: siteUrl,
        codeRepository: repo,
        programmingLanguage: {
          "@type": "ComputerLanguage",
          name: "TypeScript",
        },
        runtimePlatform: [`Node.js ${engines.node}`, `Bun ${engines.bun}`],
        version,
        license: "https://spdx.org/licenses/MIT",
        image: `${siteUrl}${socialCard.file}`,
        keywords:
          "PostgreSQL, TypeScript, query builder, ORM, SQL, migrations, Bun, Node.js, pgvector, full-text search",
      },
    ];
  const chapter = page.id.startsWith("api-");
  const trail = [
    ["Docs", siteUrl],
    ...(chapter ? [["API reference", pageUrl("reference")]] : []),
    [page.name, url],
  ];
  const breadcrumbs = {
    "@type": "BreadcrumbList",
    itemListElement: trail.map(([name, item], index) => ({
      "@type": "ListItem",
      position: index + 1,
      name,
      item,
    })),
  };
  const project = { "@type": "Organization", name: "Symmetria", url: repo };
  return [
    breadcrumbs,
    {
      "@type": page.kind === "tool" ? "WebPage" : "TechArticle",
      ...(page.kind === "tool"
        ? { name: page.heading }
        : { headline: page.heading }),
      description: page.description,
      url,
      mainEntityOfPage: url,
      inLanguage: "en",
      image: `${siteUrl}${socialCard.file}`,
      ...(page.modified ? { dateModified: page.modified } : {}),
      ...(page.kind === "tool" ? {} : { author: project, publisher: project }),
      isPartOf: { "@type": "WebSite", name: "Symmetria", url: siteUrl },
      about: {
        "@type": "SoftwareSourceCode",
        name: "Symmetria",
        codeRepository: repo,
      },
    },
  ];
}

/** Everything in `<head>` that describes the page to crawlers and previews. */
export function head(page: PageMeta) {
  const url = pageUrl(page.id);
  const image = `${siteUrl}${socialCard.file}`;
  const title = escape(page.title);
  const description = escape(page.description);
  const data = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": structuredData(page),
  }).replaceAll("<", "\\u003c");
  const missing = page.kind === "missing";
  return `<title>${title}</title>
<meta name="description" content="${description}">
${
  missing
    ? '<meta name="robots" content="noindex">'
    : `<link rel="canonical" href="${url}">`
}
${page.markdown ? `<link rel="alternate" type="text/markdown" href="${pageUrl(page.id, "md")}" title="${escape(page.name)} (Markdown)">` : ""}
${googleVerification && page.kind === "home" ? `<meta name="google-site-verification" content="${escape(googleVerification)}">` : ""}
<meta name="theme-color" content="#090a0f">
<link rel="icon" href="mark.svg" type="image/svg+xml"><link rel="icon" href="favicon-48.png" type="image/png" sizes="48x48"><link rel="apple-touch-icon" href="apple-touch-icon.png"><link rel="manifest" href="site.webmanifest">
<meta property="og:site_name" content="Symmetria"><meta property="og:type" content="${page.kind === "article" ? "article" : "website"}"><meta property="og:locale" content="en_US">
<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">
${missing ? "" : `<meta property="og:url" content="${url}">`}${page.kind === "article" && page.modified ? `<meta property="article:modified_time" content="${page.modified}">` : ""}
<meta property="og:image" content="${image}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="${socialCard.width}"><meta property="og:image:height" content="${socialCard.height}"><meta property="og:image:alt" content="${escape(socialCard.alt)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title}"><meta name="twitter:description" content="${description}"><meta name="twitter:image" content="${image}"><meta name="twitter:image:alt" content="${escape(socialCard.alt)}">
${missing ? "" : `<script type="application/ld+json">${data}</script>`}`.replace(
    /\n{2,}/g,
    "\n",
  );
}
