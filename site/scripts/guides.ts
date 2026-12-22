import { Marked, type Token, type Tokens } from "marked";
import GithubSlugger from "github-slugger";
import { compileQuery } from "../bundle/compile-query";
import { chapters, pages } from "../src/content";
import { layout } from "../src/layout";
import { benchmarks } from "../src/components/benchmarks";
import { snippet } from "../src/components/snippet";
import { queryLab } from "../src/components/query-lab";
import {
  catalog,
  heading,
  outline,
  startHere,
  type Section,
} from "../src/components/guide";
import { samples, schema } from "../src/playground/samples";
import { escape } from "../src/playground/syntax";
import { describe, pageUrl } from "../src/seo";
import { sizeImages } from "./images";
import { cleanMarkdown, type LinkContext, resolveLink } from "./markdown";
import { lastModified } from "./sitemap";

const example = samples[0]!.code;

// A CLI option has its own search result, not just a link to the table.
const flagName = (row: Tokens.TableCell[]) =>
  row[0]?.text.match(/^`--([a-z-]+)/)?.[1];
type ArticleSection = Section & {
  /** The heading as written, with its inline Markdown. */
  text: string;
  /** The Markdown under the heading, for the plain-text edition. */
  source: string;
  flags?: Tokens.TableCell[][];
  searchText?: string;
};

/** A built page as Markdown: what `llms.txt` and its companions are made of. */
export type Doc = {
  id: string;
  /** The page's own first heading. */
  heading: string;
  description: string;
  sections: { slug: string; depth: number; text: string; markdown: string }[];
};

/** One Markdown document from a page's sections, optionally nested deeper. */
export const renderDoc = (sections: Doc["sections"], deeper = 0) =>
  sections
    .map(
      ({ depth, text, markdown }) =>
        `${"#".repeat(depth + deeper)} ${text}\n\n${markdown}${markdown ? "\n\n" : ""}`,
    )
    .join("");

const markdown = new Marked({
  renderer: {
    code({ text, lang }) {
      if (lang === "sql" && text === "{{sql}}") {
        const { sql, parameters } = compileQuery(schema + example);
        return snippet(sql, lang, parameters);
      }
      return snippet(text, lang);
    },
    table({ header, rows }) {
      const titles = header.map((c) => c.text.replaceAll("`", ""));
      const head = header
        .map((c) => `<th scope="col">${this.parser.parseInline(c.tokens)}</th>`)
        .join("");
      const body = rows
        .map((row) => {
          const flag = header[0]?.text === "Flag" && flagName(row);
          const cells = row
            .map(
              (cell, i) =>
                `<td data-label="${escape(titles[i]!)}">${this.parser.parseInline(cell.tokens)}</td>`,
            )
            .join("");
          return `<tr${flag ? ` id="flag-${flag}"` : ""}>${cells}</tr>`;
        })
        .join("\n");
      return `<div class="table-wrap"><table class="${header.length > 4 ? "metrics" : "fields"}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`;
    },
  },
});

function sections(source: string) {
  const slugger = new GithubSlugger();
  const result: ArticleSection[] = [];
  let tokens: Token[] = [];
  function flush() {
    const section = result.at(-1);
    if (section) {
      section.body = markdown.parser(tokens);
      section.source = tokens.map((token) => token.raw).join("");
      for (const token of tokens) {
        if (token.type === "table" && token.header[0]?.text === "Flag")
          section.flags = token.rows;
      }
    }
    tokens = [];
  }
  // Lex the complete file first, so a heading inside a fence never splits a
  // chapter and Markdown reference links still resolve across sections.
  for (const token of markdown.lexer(source)) {
    if (token.type !== "heading") {
      tokens.push(token);
      continue;
    }
    flush();
    const label = token.text.replaceAll("`", "");
    result.push({
      label,
      text: token.text,
      slug: slugger.slug(label),
      depth: token.depth,
      body: "",
      source: "",
    });
  }
  flush();
  return result;
}

// The site opens this page with a sentence that says what it is, for readers
// who arrive from a search result. Its Markdown is written by the benchmark
// publisher and starts with the results.
const leads: Record<string, string> = {
  benchmarks:
    "Latency and throughput of Symmetria, Drizzle, Kysely, Prisma and hand-written Bun.SQL on the same PostgreSQL dataset. The benchmark checks that each implementation returns the same data before timing it.",
};

async function readPage(id: string, path: string) {
  const md = await Bun.file(`../${path}`).text();
  if (id === "index") {
    const overview = sections(`# Introduction

Symmetria is a type-safe, SQL-first query builder for PostgreSQL and TypeScript on Node.js and Bun. Ask for a list of users and up to three published posts per user, and PostgreSQL returns both in one statement. A schema, relations, nested reads and migrations cover the work you would otherwise give to an ORM.

${md.slice(md.indexOf("## "))}`);
    const performance = overview.find(
      (section) => section.slug === "performance",
    )!;
    const chart = benchmarks();
    performance.label = "PostgreSQL benchmarks";
    performance.body = chart.html;
    performance.searchText = chart.body;
    return overview;
  }
  if (id === "first-query") {
    return sections(
      md
        .replace("// {{schema}}", () => schema.trim())
        .replaceAll("// {{query}}", () => example),
    );
  }
  const lead = leads[id];
  return sections(
    md
      .replace(/^\[← Symmetria\][^]*?\n\n/m, "")
      .replace(/^# .*\n\n/m, (title) => (lead ? `${title}${lead}\n\n` : title)),
  );
}

// Keep the GitHub slugs. Move whole sections together, promoting the
// children of a split chapter by one level in its new table of contents.
function splitReference(source: ArticleSection[]) {
  const groups = new Map<string, ArticleSection[]>();
  const roots = new Set<string>(
    chapters.flatMap((chapter) => chapter.sections),
  );
  let group: ArticleSection[] = [];
  let promote = 0;
  for (const section of source.slice(1)) {
    if (section.depth === 2 || roots.has(section.slug)) {
      if (!roots.delete(section.slug))
        throw new Error(
          `Assign reference section "${section.slug}" to a chapter`,
        );
      group = [];
      groups.set(section.slug, group);
      promote = section.depth - 2;
    }
    group.push({ ...section, depth: section.depth - promote });
  }
  if (roots.size)
    throw new Error(`Missing reference headings: ${[...roots].join(", ")}`);
  return chapters.map((chapter) => ({
    ...chapter,
    sections: chapter.sections.flatMap((slug) => groups.get(slug)!),
  }));
}

const rewrite = (html: string, context: LinkContext) =>
  html.replace(
    /(src|href|srcset)="([^"]+)"/g,
    (_, attribute: string, url: string) =>
      `${attribute}="${resolveLink(url, context)}"`,
  );

const plain = (html: string) =>
  html
    .replace(/<figcaption>.*?<\/figcaption>/g, "")
    .replace(/<\/(?:td|th|p|li|pre|tr)>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();

// A page is also as new as the data the build puts into it.
const built: Record<string, string[]> = {
  index: ["benchmarks/report/summary.json"],
  "first-query": ["site/src/playground/samples.ts"],
};

// The opening a description is written from: the text under the first heading.
const opening = (section: ArticleSection) =>
  [...section.body.matchAll(/<p>[^]*?<\/p>/g)]
    .slice(0, 2)
    .map(([paragraph]) => plain(paragraph))
    .join(" ");

export async function buildGuides() {
  const guides = await Promise.all(
    pages.map(async ([id, title, path]) => ({
      id,
      title,
      path,
      sections: await readPage(id, path),
    })),
  );
  const reference = guides.find((g) => g.id === "reference")!;
  const topics = splitReference(reference.sections);
  const routes = new Map<string, string>();
  const browse =
    "Browse by task or search the documentation for a method, option or example.";
  reference.sections = [reference.sections[0]!];
  reference.sections[0]!.body = `<p>${browse}</p>`;
  reference.sections[0]!.source = `${browse}\n\n${topics
    .map(
      ({ id, title, intro, sections }) =>
        `## [${title}](${pageUrl(id, "md")})\n\n${intro}\n\n${sections
          .map(
            ({ depth, slug, text }) =>
              `${"  ".repeat(depth - 2)}- [${text}](${pageUrl(id, "md")}#${slug})`,
          )
          .join("\n")}`,
    )
    .join("\n\n")}`;
  const articles = topics.map(({ id, title, intro, sections }) => {
    for (const { slug } of sections) routes.set(slug, id);
    const lead: ArticleSection = {
      depth: 1,
      slug: id,
      label: title,
      text: title,
      body: `<p>${escape(intro)}</p>`,
      source: intro,
    };
    return { id, title, path: reference.path, sections: [lead, ...sections] };
  });
  const search = [];
  const docs: Doc[] = [];
  for (const { id, title, path, sections } of [...guides, ...articles]) {
    const context = { path, id, routes };
    const meta = describe({
      id,
      name: title,
      heading: sections[0]!.label,
      opening: opening(sections[0]!),
      modified: lastModified(path, ...(built[id] ?? [])),
    });
    let body = "";
    for (const section of sections) {
      const { depth, slug, label } = section;
      search.push({
        title: depth === 1 ? label : `${title} · ${label}`,
        url: `${id}.html#${slug}`,
        body: section.searchText ?? plain(section.body),
      });
      for (const row of section.flags ?? []) {
        const flag = flagName(row);
        if (!flag) continue;
        search.push({
          title: `CLI flags · --${flag}`,
          url: `${id}.html#flag-${flag}`,
          body: row.map((cell) => cell.text.replaceAll("`", "")).join(" · "),
        });
      }
      const html = sizeImages(rewrite(section.body, context), "dist").replace(
        /<!-- explore:([a-z]+) -->/g,
        (_, example: string) => {
          const lab = queryLab(example);
          search.push({
            title: `Interactive examples · ${lab.title}`,
            url: `${id}.html#try-${example}`,
            body: lab.body,
          });
          return lab.html;
        },
      );
      // The home page already has its name in the hero as the only <h1>.
      body += heading(section, id === "index" && depth === 1);
      body +=
        id === "index" && depth === 1
          ? html.replace("</p>", `</p>${startHere}`)
          : html;
      if (depth === 1 && id === "reference") body += catalog(topics);
    }
    await Bun.write(`dist/${id}.html`, layout(meta, body, outline(sections)));
    const doc: Doc = {
      id,
      heading: sections[0]!.text,
      description: meta.description,
      sections: sections.map(({ slug, depth, text, source }) => ({
        slug,
        depth,
        text,
        markdown: cleanMarkdown(source, context).trim(),
      })),
    };
    await Bun.write(`dist/${id}.md`, renderDoc(doc.sections));
    docs.push(doc);
  }
  await Bun.write("dist/search.json", JSON.stringify(search));
  console.log(
    `Built ${guides.length} guides, ${articles.length} API chapters and ${search.length} searchable sections.`,
  );
  return { docs, routes };
}
