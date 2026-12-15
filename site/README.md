# Documentation and SQL playground

[Read the docs](https://nokturnal3301.github.io/symmetria/) ·
[Try the playground](https://nokturnal3301.github.io/symmetria/playground.html)
·
[Explore the example schema](https://nokturnal3301.github.io/symmetria/schema.html)

The [Check workflow](../.github/workflows/check.yml) publishes `site/dist/` to
GitHub Pages after the checks job succeeds on `main`. To redeploy the current
site, run **Actions → Check → Run workflow** on `main`.

## Local development

From the repository root, install the workspace and the site's separate tools:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run --cwd site dev
```

Open [the documentation](http://127.0.0.1:4390/). Edit a query on the home page
to see the SQL and parameters update. **Open in Playground** brings the current
example into the [full editor](http://127.0.0.1:4390/playground.html) where you
can also edit the schema. Press Ctrl/⌘ + Enter to compile. The worker uses the
repository's PostgreSQL compiler; it strips TypeScript types and displays SQL
and parameters without connecting to a database.

Press `/` to search the guides. Examples are highlighted at build time and can
be wrapped or copied without their line numbers. On the home page, hover over an
example or use the **Query trace** arrows to see how its TypeScript maps to SQL.
The walkthrough hides when you edit the example. Small changes in the resulting
SQL or parameter values light up briefly. Reset restores the walkthrough.

Hover over a PostgreSQL placeholder like `$2` to see its value in Parameters, or
hover over the value to locate it in SQL. Click or tap to pin the pair. Press
Escape or click again to release it. The copy button beside Parameters copies
the original JSON array.

Move the pointer over Drift to tilt the loop and pull nearby particles along.
Click or tap the loop to push them away. Repeated taps add to the current
motion. Successful query previews send a light pulse around the loop. Drift
pauses off screen and respects reduced motion. Browsers without WebGL 2 show the
static SVG.

## Source layout

- `scripts/` builds the static site and serves the local preview.
- `src/content.ts` lists the guides and their Markdown sources. `src/layout.ts`
  assembles pages from `src/components/`.
- `src/client/` handles navigation, search, reading controls and themes.
- `src/playground/` contains the examples, editor, SQL display and query traces.
- `src/motion/` renders Drift and its SVG fallback.
- `src/styles/style.css` imports the stylesheets by feature.
- `public/` contains files copied as-is.
- `bundle/` builds the same offline compiler for the site and VS Code extension.

`bun run --cwd site build` creates a static `site/dist/` directory. Serve it
over HTTP at any path. The site reads the Markdown guides at build time. For
your own offline schema view run `symmetria graph schema.html` in your project
and open the resulting file directly.
