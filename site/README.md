# Documentation and SQL playground

[Read the docs](https://symmetria.nokturnal.dev/) ·
[Try the playground](https://symmetria.nokturnal.dev/playground.html) ·
[Explore the example schema](https://symmetria.nokturnal.dev/schema.html)

The site is built from Markdown in this repository. The homepage and playground
compile TypeScript to SQL locally in the browser. You don't need PostgreSQL to
preview the documentation.

## Local development

From the repository root, install the workspace and the site's separate tools:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run --cwd site dev
```

Open [the documentation](http://127.0.0.1:4390/). `dev` builds once and serves
`site/dist/`. After editing, run `bun run --cwd site build` in a second terminal
and reload the page. To use another port, start with
`PORT=4391 bun run --cwd site dev`.

## Editing the documentation

| Page                                                            | Source                                                                                                                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Introduction                                                    | [Root README](../README.md) starting at the first second-level heading. The build supplies the introductory paragraph.                                                                     |
| [First query](https://symmetria.nokturnal.dev/first-query.html) | [Tutorial](content/first-query.md) and the first [playground sample](src/playground/samples.ts). The build compiles the SQL and parameters.                                                |
| Guides                                                          | [Core concepts](../docs/guide.md), [examples](../examples/README.md), [advanced recipes](../docs/advanced.md), [performance](../docs/performance.md) and [switching](../docs/switching.md) |
| API catalog and chapters                                        | [Shared reference](../docs/reference.md). [Chapter definitions](src/content.ts) assign headings to pages.                                                                                  |
| Benchmark results                                               | [Published report](../benchmarks/report/README.md), written by the benchmark publisher. The build supplies its opening sentence.                                                           |
| Integrations                                                    | [Framework starters](../starters/README.md) and [VS Code](../vscode/README.md)                                                                                                             |

Link between source files with relative Markdown paths. The build rewrites links
to local pages, routes reference headings to their chapters and sends
source-code links to GitHub. Preserve heading text when moving a section:
`reference.html#…` bookmarks rely on the generated heading IDs. Assign new
top-level reference sections in `src/content.ts` before building. Add search
aliases for methods in [`keywords.ts`](src/client/keywords.ts).

The benchmark results start with a sentence that only the site has. Edit it
under `leads` in [`scripts/guides.ts`](scripts/guides.ts).

## Search engines

Every page gets a title, a description, a canonical address, link preview tags
and structured data from [`src/seo.ts`](src/seo.ts). A new page needs a title
there, or the build stops. The description is the page's opening sentences
unless that file sets one. Two pages can't share a title or a description.

The build also writes:

- `sitemap.xml` with every page and the date of the last commit to its source. A
  checkout without history dates everything with its only commit, so CI fetches
  the full history.
- `robots.txt`, which points to the sitemap. Crawlers only read this file at the
  root of a host, which is where the site's own domain serves it. A build for a
  project path such as `github.io/symmetria/` writes a copy nobody requests;
  submit the sitemap in Search Console instead.
- `404.html`, which GitHub Pages serves for any missing address.

The site's address lives in [`src/site.ts`](src/site.ts). To build for another
address, run `SITE_URL=https://example.dev/ bun run --cwd site build`, or set
the repository variable `SITE_URL`. The site was first published at
`nokturnal3301.github.io/symmetria/`, which now redirects to the domain; links
in the Markdown sources that still use that address keep working. To verify the
site in Search Console with the "HTML tag" method, set the repository variable
`GOOGLE_SITE_VERIFICATION` to the token. The home page then carries the tag.

The link preview image and the icons in `public/` are rendered from `art/` with
`rsvg-convert` (`brew install librsvg`). Geist must be installed for the card's
text:

```sh
rsvg-convert -w 1200 -h 630 site/art/social-card.svg -o site/public/social-card.png
rsvg-convert -w 512 -h 512 site/art/icon.svg -o site/public/icon-512.png
rsvg-convert -w 192 -h 192 site/art/icon.svg -o site/public/icon-192.png
rsvg-convert -w 48 -h 48 site/art/icon.svg -o site/public/favicon-48.png
rsvg-convert -w 180 -h 180 --background-color "#0b0d18" site/art/icon.svg -o site/public/apple-touch-icon.png
```

## AI agents

The site follows the [llms.txt](https://llmstxt.org) convention. Next to every
`page.html` the build writes `page.md`: the same source as plain Markdown, with
absolute links, interactive examples written out as SQL and the code blocks
untouched. [`scripts/markdown.ts`](scripts/markdown.ts) does the conversion and
stops the build when a source contains layout HTML it doesn't know how to write
as Markdown.

[`scripts/llms.ts`](scripts/llms.ts) then writes three files:

| File             | Contents                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `llms.txt`       | A summary, the conventions for writing Symmetria code and a link to every Markdown page.   |
| `llms-small.txt` | Setup, the core concepts and the everyday parts of the reference. The build caps its size. |
| `llms-full.txt`  | The whole documentation in reading order, with a table of contents.                        |

The sections of `llms-small.txt` are listed under `essentials` in that script.
The build stops if one of them no longer exists, if the file outgrows its limit
or if `llms.txt` links to a page that wasn't built.

When `docs/agents.md` exists, the build publishes it as `agents.md`, links it
first in `llms.txt` and puts it at the top of the other two files. To try a
draft from another location, set `AGENT_GUIDE` to its path for one build.

## Check the preview

On the home page, select `authorId` in **Schema** to trace `authorId` to
`posts.author_id`. Selecting `author` highlights the JOIN and the reverse
`users.posts` relation. **Nested read** follows that link back to the posts, and
**Insert** writes the key. On narrow screens, switch between **Query** and
**Schema**. Use `</>` to view and copy the full schema. In **Join & filter**,
choose `maybe` next to `author`. `authorId` becomes nullable and the same query
now produces a `LEFT JOIN`. **Open in Playground** brings both the selected
schema and your edited query into the
[full editor](http://127.0.0.1:4390/playground.html) where you can also edit the
schema. Press Ctrl/⌘ + Enter to compile. The worker uses the repository's
PostgreSQL compiler; it strips TypeScript types and displays SQL and parameters
without connecting to a database.

Press `/` to search the guides. Try `toSQL()` or `--online` to check method and
flag results. Open an API chapter from the catalog and check its contents, focus
mode and previous/next links on a narrow screen. Examples are highlighted at
build time and can be wrapped or copied without their line numbers. On the home
page, hover over an example or use the **Query trace** arrows to see how its
TypeScript maps to SQL. The walkthrough hides when you edit the example. Small
changes in the resulting SQL or parameter values light up briefly. Reset
restores the walkthrough.

Hover over a PostgreSQL placeholder like `$2` to see its value in Parameters, or
hover over the value to locate it in SQL. Click or tap to pin the pair. Press
Escape or click again to release it. The copy button beside Parameters copies
the original JSON array.

Try [optional filters](http://127.0.0.1:4390/api-reads.html#try-filters). Switch
from **Keep zero** to **No filters** with the SQL panel open: the same four
posts qualify, but the WHERE clause disappears. Expand **Schema** to see which
fields the current example uses. These comparisons use their own
[two tables](src/components/lab-schema.ts), including an optional editor and
JSON metadata. Each `<!-- explore:… -->` marker in Markdown loads a
[sample](src/components/query-lab.ts) at build time. Symmetria compiles the SQL;
the highlighted rows are examples, not a live database connection.

In [Field or row?](http://127.0.0.1:4390/guide.html#try-visibility), **Filter
editor** changes Lin's name to `null` and keeps all four posts. **Filter posts**
keeps only the post edited by Ada. Check that the condition moves from `ON` to
`WHERE`.

The homepage's **Kit** and **Benchmarks** links lead to the matching sections.
The [benchmark chart](http://127.0.0.1:4390/#performance) and the homepage
timing use the same [published report](../benchmarks/report/summary.json). The
site replaces the README's static chart and table at build time. Switch between
**Time** and **Throughput** and expand a bar to see individual runs and the
library's benchmark code. Open **TypeScript** or **SQL** and switch between
**Nested read · cursor** and **Nested read · skip 1,900**. They read the same
users on this dataset, but only the cursor query filters by ID. **Insert 500
posts** measures whole batches. **Build SQL** only measures time because it runs
locally without PostgreSQL.

Move the pointer over Drift to tilt the loop and pull nearby particles along.
Click or tap the loop to push them away. Repeated taps add to the current
motion. Successful query previews send a light pulse around the loop. Drift
pauses off screen and respects reduced motion. Browsers without WebGL 2 show the
static SVG.

## Source layout

- `scripts/` builds the static site, checks it and serves the local preview.
- `art/` holds the sources of the link preview image and the icons.
- `src/content.ts` lists the guides and their Markdown sources. `src/layout.ts`
  assembles pages from `src/components/`.
- `src/client/` handles navigation, search, reading controls and themes.
- `src/playground/` contains the examples, editor, SQL display and query traces.
- `src/motion/` renders Drift and its SVG fallback.
- `src/styles/style.css` imports the stylesheets by feature.
- `public/` contains files copied as-is.
- `bundle/` builds the same offline compiler for the site and VS Code extension.

## Publishing the site

Run the same site checks as CI from the repository root:

```sh
bunx tsc -p site
bun run --cwd site build
bun run --cwd site check
bun run --cwd vscode build
```

`check` reads `site/dist/` without using the network. It follows every local
link and anchor in the pages, the Markdown files and the llms files, confirms
that links to this repository point at real files, and checks that each page has
one main heading, a title, a description and valid structured data, is linked
from the home page and is listed in the sitemap.

The [Check workflow](../.github/workflows/check.yml) deploys `site/dist/` to
GitHub Pages after the checks job succeeds on `main`. A push or a manual run of
**Actions → Check** on `main` can publish the site. Review the local preview
first. Pull requests build the site without publishing it.

Serve the built directory over HTTP for a private preview. For a standalone
schema browser, run `symmetria graph schema.html` in your application and open
the resulting file directly.
