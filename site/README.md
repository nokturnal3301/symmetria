# Documentation and SQL playground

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
