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

Open [the documentation](http://127.0.0.1:4390/), press `/` to search, or open
[the playground](http://127.0.0.1:4390/playground.html). Edit the schema and
`const query` in the same file. Press Ctrl/⌘ + Enter to compile. The worker uses
the repository's PostgreSQL compiler; it strips TypeScript types and displays
SQL and parameters without connecting to a database.

`bun run --cwd site build` creates a static `site/dist/` directory. Serve it
over HTTP at any path. The site reads the Markdown guides at build time. For
your own offline schema view run `symmetria graph schema.html` in your project
and open the resulting file directly.
