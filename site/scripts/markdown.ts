import { dirname, posix } from "node:path";
import { compileQuery } from "../bundle/compile-query";
import { chapters, pages, repo } from "../src/content";
import { queryLab } from "../src/components/query-lab";
import { samples, schema } from "../src/playground/samples";
import { sitePath, siteUrl } from "../src/site";

export type LinkContext = {
  /** The source file, relative to the repository root. */
  path: string;
  /** The page being built. */
  id: string;
  /** The API chapter that holds each reference heading. */
  routes: Map<string, string>;
};

const documents = new Set<string>([
  ...pages.map(([id]) => id),
  ...chapters.map(({ id }) => id),
]);
// Parts of a page that only exist in the browser keep their HTML address.
const interactive = (name: string, anchor = "") =>
  name === "playground" ||
  name === "schema" ||
  anchor.startsWith("try-") ||
  anchor === "show-schema";

/**
 * Where a link written in a Markdown source leads: a page of this site, a
 * documentation asset or a file on GitHub. HTML pages link to each other
 * relatively; the Markdown editions use absolute addresses of `.md` pages.
 */
export function resolveLink(
  url: string,
  context: LinkContext,
  markdown = false,
) {
  const { path, id, routes } = context;
  const local = sitePath(url);
  if (local !== undefined) {
    if (!markdown) return local || "index.html";
    if (local.startsWith("#") && !interactive("index", local.slice(1)))
      return `${siteUrl}index.md${local}`;
    const [, name, anchor] = /^([\w-]+)\.html(?:#(.*))?$/.exec(local) ?? [];
    if (!name || !documents.has(name) || interactive(name, anchor))
      return `${siteUrl}${local}`;
    const page = name === "reference" && anchor ? routes.get(anchor) : name;
    return `${siteUrl}${page ?? name}.md${anchor ? `#${anchor}` : ""}`;
  }
  if (/^(?:[a-z]+:|\/)/.test(url)) return url;
  const [relative, hash] = url.split("#");
  const target = relative ? posix.join(dirname(path), relative) : path;
  const page = pages.find((item) => item[2] === target);
  const anchor = target === "README.md" && !hash ? "introduction" : hash;
  const name =
    page?.[0] === "reference" && anchor
      ? (routes.get(anchor) ?? "reference")
      : page?.[0];
  const fragment = anchor ? `#${anchor}` : "";
  if (name) {
    if (name === id && anchor) return fragment;
    return `${markdown ? `${siteUrl}${name}.md` : `${name}.html`}${fragment}`;
  }
  // A page of its own that is not in the navigation: the agent cheat sheet.
  if (!relative) return fragment;
  if (markdown && target === "docs/agents.md")
    return `${siteUrl}agents.md${fragment}`;
  if (target.startsWith("docs/assets/"))
    return `${markdown ? siteUrl : ""}${target.slice(5)}${fragment}`;
  return `${repo}/blob/main/${target}${fragment}`;
}

/** Edit the text outside fenced code blocks. Code passes through untouched. */
export function prose(markdown: string, edit: (text: string) => string) {
  const result: string[] = [];
  let text: string[] = [];
  let fence: string | undefined;
  const flush = () => {
    if (text.length) result.push(edit(text.join("\n")));
    text = [];
  };
  for (const line of markdown.split("\n")) {
    const mark = /^[\s>]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      result.push(line);
      if (mark?.[1]!.startsWith(fence) && !mark[2]!.trim()) fence = undefined;
    } else if (mark && !mark[2]!.includes("`")) {
      flush();
      fence = mark[1]!;
      result.push(line);
    } else text.push(line);
  }
  flush();
  return result.join("\n");
}

// Inline code can hold `](` or a tag that is not a link or markup.
function outsideCode(text: string, edit: (part: string) => string) {
  let result = "";
  let last = 0;
  for (const span of text.matchAll(/(`+)(?:(?!\n\n)[^])*?[^`]\1(?!`)/g)) {
    result += edit(text.slice(last, span.index)) + span[0];
    last = span.index + span[0].length;
  }
  return result + edit(text.slice(last));
}

/** The address of every Markdown link outside code. */
export function markdownLinks(markdown: string) {
  const urls: string[] = [];
  prose(markdown, (text) =>
    outsideCode(text, (part) => {
      for (const [, url] of part.matchAll(/\]\(([^()\s]+)[^)]*\)/g))
        urls.push(url!);
      return part;
    }),
  );
  return urls;
}

/** Point the in-page links of a page at its address, for use in another file. */
export const absoluteAnchors = (markdown: string, page: string) =>
  prose(markdown, (text) =>
    outsideCode(text, (part) => part.replaceAll("](#", `](${page}#`)),
  );

const attribute = (tag: string, name: string) =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
const image = (tag: string) =>
  `![${attribute(tag, "alt")}](${attribute(tag, "src")})`;

/** Move every heading outside code down or up by a number of levels. */
export const shiftHeadings = (markdown: string, levels: number) =>
  prose(markdown, (text) =>
    text.replace(/^#{1,6}(?= )/gm, (marks) =>
      "#".repeat(Math.max(1, marks.length + levels)),
    ),
  );

/**
 * The Markdown edition of a section: the same source the HTML is built from,
 * with the site-only parts written out as plain Markdown and every link made
 * absolute. Fenced code is left exactly as written.
 */
export function cleanMarkdown(source: string, context: LinkContext) {
  const compiled = source
    .replace(/```sql\n\{\{sql\}\}\n```/g, () => {
      const { sql, parameters } = compileQuery(schema + samples[0]!.code);
      return `\`\`\`sql\n${sql}\n\`\`\`\n\nParameters: \`${JSON.stringify(JSON.parse(parameters))}\``;
    })
    .replace(/^<!-- explore:([a-z]+) -->$/gm, (_, name: string) => {
      const lab = queryLab(name);
      return `**Compare: ${lab.title}** ([interactive version](${siteUrl}${context.id}.html#try-${name}))\n\n${lab.markdown}`;
    });
  const result = prose(compiled, (text) =>
    outsideCode(
      text
        .replace(/<picture>[^]*?(<img[^>]*>)[^]*?<\/picture>/g, (_, tag) =>
          image(tag),
        )
        .replace(
          /<a href="([^"]+)">\s*(<img[^>]*>)\s*<\/a>/g,
          (_, href: string, tag: string) => `[${image(tag)}](${href})`,
        )
        .replace(/<img[^>]*>/g, image)
        .replace(
          /^<div[^>]*role="img"[^>]*>[^]*?^<\/div>$/gm,
          (block) => `_${attribute(block, "aria-label")}_`,
        )
        .replace(/^<\/?details>\n?/gm, "")
        .replace(
          /^<summary>(.*)<\/summary>$/gm,
          (_, title: string) => `**${title.replace(/<[^>]+>/g, "")}**`,
        )
        .replace(/<!--[^]*?-->\n?/g, ""),
      (part) =>
        part
          .replace(
            /\]\(([^()\s]+)((?:\s+"[^"]*")?)\)/g,
            (_, url: string, title: string) =>
              `](${resolveLink(url, context, true)}${title})`,
          )
          .replace(
            /\b(src|href|srcset)="([^"]+)"/g,
            (_, name: string, url: string) =>
              `${name}="${resolveLink(url, context, true)}"`,
          ),
    ),
  ).replace(/\n{3,}/g, "\n\n");
  prose(result, (text) => {
    outsideCode(text, (part) => {
      const markup =
        /<\/?(?:picture|source|img|svg|div|details|summary)\b/.exec(part);
      if (markup)
        throw new Error(
          `${context.path}: write ${markup[0]}> out as Markdown in scripts/markdown.ts`,
        );
      const link = /\]\((?![a-z]+:|#)[^)]*\)/.exec(part);
      if (link)
        throw new Error(`${context.path}: relative link left in ${link[0]}`);
      return part;
    });
    return text;
  });
  return result;
}
