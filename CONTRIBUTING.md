# Contributing to Symmetria

For a bug report, [start with a reproduction](#reporting-an-issue). For a
documentation change, [preview the relevant page](#documentation-changes). For
an API change, show the intended TypeScript result alongside the generated
PostgreSQL statement.

## Setup

Use the Bun version pinned in `package.json` and Node.js from `.node-version`.
Applications run on Node.js 24.11+ or Bun 1.4.4+.

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun run test
```

This runs the unit, CLI and compile-only type tests. You can leave
`SYMMETRIA_TEST_DATABASE_URL` unset for this first pass.

## Repository layout

| Directory          | Purpose                                                               |
| ------------------ | --------------------------------------------------------------------- |
| `packages/runtime` | The `symmetria` package: schemas, queries, drivers and observability  |
| `packages/kit`     | The `symmetria-kit` package: migrations and terminal tools            |
| `tests`            | Runtime, CLI, type contracts, PostgreSQL and installed-package checks |
| `examples`         | Runnable applications using the public package imports                |
| `docs`             | API reference, publishing instructions and visual assets              |
| `site`             | Static documentation, homepage, search and browser SQL playground     |
| `starters`         | Next.js, Hono and Elysia projects                                     |
| `vscode`           | SQL preview extension using the playground compiler                   |
| `benchmarks`       | Reproducible workloads and the generated benchmark report             |

## Documentation changes

Edit the source a reader will actually see. Several pages share Markdown:

| Destination                              | Source                                                                    | Check                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| GitHub overview and website introduction | [Root README](README.md)                                                  | Run `bun run test:packages` with a test database to execute the quick start.                                       |
| npm package pages                        | [Runtime](packages/runtime/README.md) and [Kit](packages/kit/README.md)   | Use absolute links to files outside the package. Check both installed tarballs with `bun run test:packages`.       |
| Website guides and API chapters          | [Source map](site/README.md#editing-the-documentation)                    | Build the site and follow links into the edited sections.                                                          |
| Example catalog                          | [Examples](examples/README.md)                                            | Run `bun run test:examples` on PostgreSQL.                                                                         |
| Cheat sheet for coding agents            | [docs/agents.md](docs/agents.md), shipped in both packages as `AGENTS.md` | Run `SYMMETRIA_FREEZE=1 bun test tests/kit/unit/agent-guide.test.ts`; `test:examples` runs the page on PostgreSQL. |
| Editor hovers and `.d.ts` examples       | JSDoc `@example` blocks in `packages/*/src`                               | Run `bun test tests/kit/unit/jsdoc-examples.test.ts`: every example is type-checked and its `// =>` SQL compared.  |
| Published benchmark tables               | [Report generator](benchmarks/README.md#develop-and-publish)              | Regenerate the report from a complete run.                                                                         |

Keep one field per line in table declarations. Include the import path, setup
and expected result for a runnable example. When changing a heading, check
incoming links and existing bookmarks.

## Build and test

```sh
bun run build:runtime   # Runtime only
bun run build:kit       # Runtime, then Kit
bun run build:watch     # Rebuild both packages on changes
bun run test:unit       # Unit tests with frozen query plans
bun run test:types      # Compile-only API contracts
bun run format:check    # Biome formatting and unused-code lint, Prettier for Markdown/YAML
bun run test:packages   # Build, pack and install into a fresh application
bun run pack            # Keep npm tarballs in .build/packages/
```

Use a dedicated PostgreSQL 14+ database. The test role needs permission to
create schemas and, for verification and the README quick start, databases. For
example, start a local server with pgvector in one terminal:

```sh
docker run --rm -e POSTGRES_PASSWORD=secret -p 127.0.0.1:5433:5432 pgvector/pgvector:pg17
```

Once PostgreSQL is ready, run the relevant suite in another terminal:

```sh
export SYMMETRIA_TEST_DATABASE_URL=postgres://postgres:secret@127.0.0.1:5433/postgres
bun run test:integration
bun run test:drivers
bun run test:examples
```

For the full package suite, `bun run check:release` runs these checks along with
a fresh build and installed-package verification. See [tests](tests/README.md)
for each suite's scope and [building and publishing](docs/publishing.md) for
package details.

Changes to drivers, catalog queries (`drift`, `pull`, `verify`) or migrations
should pass on every supported PostgreSQL major version, 14 through 18, and, for
drivers and migrations, through PgBouncer in transaction mode. The
[tests README](tests/README.md#postgresql-versions-and-pgbouncer) has the
commands.

## Making a change

- Keep each pull request focused and explain the behavior it changes.
- Match surrounding code: descriptive names, arrow functions, braces around
  control flow, and blank lines between logical blocks. Run `bun run format`.
  Biome formats and lints JavaScript, TypeScript and JSON throughout the
  repository, including benchmarks. Prettier formats Markdown and YAML.
  `bun run format:check` verifies formatting and lint rules in CI.
- Cover behavior changes with a regression test. Update compile-only contracts
  when inferred types change; shared SQL behavior belongs in `tests/support` so
  Bun.SQL and node-postgres exercise the same scenarios.
- Update the API reference, package READMEs and examples when public behavior
  changes.
- List the checks you ran in the pull request. New build outputs and local
  migration files belong in ignored directories.

## Reporting an issue

Include package versions, runtime, adapter and PostgreSQL versions, a minimal
schema and query, the generated SQL and parameters, and expected versus actual
behavior. Replace credentials and application data in reproductions with sample
values.

Use the
[issue forms](https://github.com/nokturnal3301/symmetria/issues/new/choose) for
bugs and feature requests. Report vulnerabilities through the
[private channel](SECURITY.md#reporting-a-vulnerability).
