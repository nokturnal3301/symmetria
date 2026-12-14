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
be wrapped or copied without their line numbers.

Move the pointer over Drift to tilt the loop, or click it to scatter the
particles. Successful query previews send a light pulse around the loop. The
animation pauses off screen and respects reduced motion. Browsers without WebGL
2 show the static SVG.

Open `motion.html` directly to compare the separate motion studies. Use the
arrow keys to switch studies and click the ribbon to trigger each effect. Glyph
uses the playground examples and their SQL, compiled at build time.

`bun run --cwd site build` creates a static `site/dist/` directory. Serve it
over HTTP at any path. The site reads the Markdown guides at build time. For
your own offline schema view run `symmetria graph schema.html` in your project
and open the resulting file directly.
