import { dirname, posix } from "node:path";
import { Marked, type Token, type Tokens } from "marked";
import GithubSlugger from "github-slugger";
import { compileQuery } from "../bundle/compile-query";
import { chapters, pages, repo } from "../src/content";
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

const example = samples[0]!.code;

// A CLI option has its own search result, not just a link to the table.
const flagName = (row: Tokens.TableCell[]) =>
  row[0]?.text.match(/^`--([a-z-]+)/)?.[1];
type ArticleSection = Section & {
  flags?: Tokens.TableCell[][];
  searchText?: string;
};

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
      slug: slugger.slug(label),
      depth: token.depth,
      body: "",
    });
  }
  flush();
  return result;
}

async function readPage(id: string, path: string) {
  const md = await Bun.file(`../${path}`).text();
  if (id === "index") {
    const overview = sections(`# Introduction

Symmetria turns a TypeScript result shape into a PostgreSQL query. Ask for a list of users and up to three published posts per user, and PostgreSQL returns both in one statement.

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
  return sections(md.replace(/^\[← Symmetria\][^]*?\n\n/m, ""));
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

function rewrite(
  html: string,
  path: string,
  id: string,
  routes: Map<string, string>,
) {
  return html.replace(
    /(src|href|srcset)="([^"]+)"/g,
    (all, attr, url: string) => {
      const site = "https://nokturnal3301.github.io/symmetria/";
      if (url.startsWith(site)) return `${attr}="${url.slice(site.length)}"`;
      if (/^(?:[a-z]+:|\/)/.test(url)) return all;
      const [relative, hash] = url.split("#");
      const target = relative ? posix.join(dirname(path), relative) : path;
      const page = pages.find((p) => p[2] === target);
      const anchor = target === "README.md" && !hash ? "introduction" : hash;
      const name =
        page?.[0] === "reference" && anchor
          ? (routes.get(anchor) ?? "reference")
          : page?.[0];
      const link = name
        ? name === id && anchor
          ? ""
          : `${name}.html`
        : target.startsWith("docs/assets/")
          ? target.slice(5)
          : `${repo}/blob/main/${target}`;
      return `${attr}="${link}${anchor ? `#${anchor}` : ""}"`;
    },
  );
}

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
  reference.sections = [reference.sections[0]!];
  reference.sections[0]!.body =
    "<p>Browse by task or search the documentation for a method, option or example.</p>";
  const articles = topics.map(({ id, title, intro, sections }) => {
    for (const { slug } of sections) routes.set(slug, id);
    const lead: ArticleSection = {
      depth: 1,
      slug: id,
      label: title,
      body: `<p>${escape(intro)}</p>`,
    };
    return { id, title, path: reference.path, sections: [lead, ...sections] };
  });
  const search = [];
  for (const { id, title, path, sections } of [...guides, ...articles]) {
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
      const html = rewrite(section.body, path, id, routes).replace(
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
      body += heading(section);
      body +=
        id === "index" && depth === 1
          ? html.replace("</p>", `</p>${startHere}`)
          : html;
      if (depth === 1 && id === "reference") body += catalog(topics);
    }
    await Bun.write(
      `dist/${id}.html`,
      layout(id, title, body, outline(sections)),
    );
  }
  await Bun.write("dist/search.json", JSON.stringify(search));
  console.log(
    `Built ${guides.length} guides, ${articles.length} API chapters and ${search.length} searchable sections.`,
  );
}
