# Building and publishing

For contributors: [build locally](#build-the-packages) or
[check a release](#local-validation). For maintainers:
[publish to npm](#release). GitHub Pages uses a
[separate workflow step](../site/README.md#publishing-the-site).

## Build the packages

The repository is a private Bun workspace with **two public npm packages**:

| Package         | Source                  | Build output             |
| --------------- | ----------------------- | ------------------------ |
| `symmetria`     | `packages/runtime/src/` | `packages/runtime/dist/` |
| `symmetria-kit` | `packages/kit/src/`     | `packages/kit/dist/`     |

The core has no runtime dependencies. Its optional peers are `pg` for the
portable adapter, `better-auth` for `symmetria/better-auth` and `@types/bun` for
the Bun adapter's types. Kit depends on `pg` and `string-width`, and declares an
exact peer on the runtime version. `symmetria/internal` is their internal
bridge, not an application API. Interactive inspection dynamically loads Kit.

The runtime exposes `symmetria` for schemas, queries and `createDatabase`,
`symmetria/bun` for Bun.SQL and `symmetria/pg` for node-postgres.
`symmetria/driver` aliases the portable `pg` entry. Drivers ship in the same
package and release.

Bun workspaces manage the packages. `tsdown.config.ts` defines both build
targets: Rolldown bundles ESM, the declaration plugin emits `.d.ts`, and
`publint` validates the package exports. Each public package owns a
self-contained npm README: [runtime](../packages/runtime/README.md) and
[Kit](../packages/kit/README.md). The [repository README](../README.md) also
supplies the website introduction. The build copies LICENSE, emits source maps
and preserves the CLI shebang and executable bit. `bun run build:watch` rebuilds
on edits.

```sh
bun run build           # Both packages
bun run build:runtime   # Runtime only
bun run build:kit       # Runtime, then Kit
bun run pack            # Build once and write both npm tarballs to .build/packages/
```

Each package also exposes `bun run build` from its own directory. Package-local
`prepack` runs that build; the root `pack` command builds both together and
skips duplicate lifecycle builds while packing. Dependencies and Bun built-ins
remain external, and the runtime declares `sideEffects: false` for application
bundlers.

## Source layout

Runtime modules are grouped by responsibility:

```text
packages/runtime/src/
├── schema/         # Columns, tables, slots, links, relation graph, lowering, assembly, constraints
├── query/
│   ├── plan/       # Driver-neutral plan types, occurrences, equivalence, metadata
│   ├── expressions/ # Nodes, column handles, arithmetic, search, windows, functions, sql tag, aggregates, JSON paths
│   ├── codecs/     # Value and JSON codecs
│   ├── select/     # SELECT construction: types, scope, joins, shape, pagination, prepared
│   ├── write/      # INSERT/UPDATE/DELETE builders, their types, conflict keys, nested inserts
│   └── compile/    # SQL compiler (state, values, predicates, select, mutations)
│       └── postgres/ # PostgreSQL renderer, rendering types and value encoding
├── driver/         # Bun.SQL/pg adapters and shared pool/transaction/session lifecycle
├── embedders/      # HTTP requests shared by the ready-made embedding models
├── observability/  # Profiling, query inspection and OpenTelemetry spans
├── entries/        # One module per package entry: symmetria/bun, /pg, /vector, /search, /voyage, …
├── errors.ts       # Error classes
└── index.ts        # Public symmetria API
```

`schema/model.ts` holds `schema()` and binds a database to it. Its parts live
beside it: `table.ts` and `slots.ts` (declarations and `one`/`maybe`/`many`/
`link`), `links.ts` (keyed links inside a `schema()` callback), `lowering.ts`
(declarations turned into foreign keys and junction tables), `graph.ts` (the
type-level relation graph, `Row` and `Insert`) and `database.ts` (the types of a
bound database and its transactions). `query/expressions/index.ts` only
re-exports its neighbours. `query/plan/types.ts` holds the driver-neutral
plan/executor contracts; both PostgreSQL adapters consume those contracts. Kit
uses the public package entries rather than source paths.

An import that names only types is written `import type { … }`, not
`import { type … }`: the bundler keeps the second form as a real import, which
can order modules wrongly in the built package. `test:drivers` runs the built
package and catches it; the source tests do not.

## Local validation

Development pins Bun in the root `packageManager` field and Node in
`.node-version`. CI reads these same files. Applications require Bun 1.4.4+ or
Node.js 24.11+. See [contributing](../CONTRIBUTING.md) for setup.

```sh
bun install --frozen-lockfile
export SYMMETRIA_TEST_DATABASE_URL=postgres://user:password@localhost/testdb
bun run check:release
```

`check:release` runs lint, formatting, typechecking, unit/CLI/type contracts,
PostgreSQL integration through both adapters, native Node/Bun driver tests,
installed-package checks (including a fresh build), and the runnable examples.
Use a [dedicated PostgreSQL server](../CONTRIBUTING.md#build-and-test) where the
role can create schemas and databases. The quick start, migration verification
and adoption tests create and remove disposable databases.

The build emits ESM `.js` modules with explicit extensions and matching `.d.ts`
files. Source tests do not substitute for tarball validation. `test:packages`
packs both packages, installs them in an isolated temporary application, checks
runtime and declaration exports (including `symmetria/driver`, `symmetria/bun`,
`symmetria/pg` and `symmetria-kit/testing`), exercises reusable projections,
enum CASE, relation aggregates and direct-row writes, checks version/peer
alignment and package-local README links, bundles and executes a runtime-only
application, and runs the installed CLI's init/diff/generate workflow. Temporary
application files are removed afterwards. Set `SYMMETRIA_TEST_DATABASE_URL` to
also execute the schema and read script from the root README and exercise
`pull`, `drift` and `adopt` on an existing database.

Run examples independently:

```sh
bun examples/queries.ts
bun examples/shapes.ts
# Database-backed commands: examples/README.md
```

Examples generate migrations into the ignored `.symmetria-examples/migrations/`
directory. Their verification uses a separate temporary directory and cleans it
up, so running checks does not generate files under `examples/`.

## What CI publishes

The [Check workflow](../.github/workflows/check.yml) runs two sets of checks in
parallel:

- Formatting, lint, types and tests, then the documentation and VS Code builds.
  A successful run of this job on `main` enables GitHub Pages deployment.
- Installed packages, CLI database scenarios, integration tests, native driver
  tests and examples on PostgreSQL 14, 17 and 18.

The site can be live while PostgreSQL tests are still running. Check all three
database jobs before an npm release. A newer push to the same ref cancels the
previous run. npm publication is manual.

## Release

1. Set the same version in the root `package.json`,
   `packages/runtime/package.json`, `packages/kit/package.json`, and Kit's exact
   runtime peer dependency. Review both pinned versions in each of the
   [framework starters](../starters/README.md). Refresh `bun.lock` with
   `bun install` if dependency metadata changed.
2. Update the [changelog](../CHANGELOG.md) and both package READMEs. Run
   `bun run check:release` with the test database URL.
3. Run `bun run pack` and inspect the tarballs in `.build/packages/`. Only
   `dist`, README, `AGENTS.md`, LICENSE and package metadata ship. The build
   writes each package's `AGENTS.md` from the cheat sheet,
   [`docs/agents.md`](agents.md). The visual README assets, examples and tests
   stay in the repository.
4. Confirm the registry and account with `npm config get registry` and
   `npm whoami`. Check the versions in each package directory with
   `npm pkg get name version`.
5. From the repository root, publish the runtime first. Kit's peer dependency
   requires that exact version to be available:

```sh
npm publish ./packages/runtime --access public
npm publish ./packages/kit --access public
```

Package `prepack` scripts build the package and its workspace dependency. For a
prerelease, use matching prerelease versions and `--tag next` on both commands.
Verify a stable release with `npm view symmetria version` and
`npm view symmetria-kit version peerDependencies`. For a prerelease, query
`symmetria@next` and `symmetria-kit@next` instead. Check the rendered README on
both npm pages. They come from the tarballs, so changing Markdown on GitHub
alone does not update an already published version.

## Formatting

`packages/runtime/src/driver/transactions.ts` is the style reference:
descriptive identifiers, arrow implementations, braces around every if/else
body, and blank lines between control flow and logical blocks. Function
implementations are visually separated; consecutive ordinary variable
declarations stay together.

`bun run format` applies Biome to JavaScript, TypeScript and JSON across the
repository, including benchmarks, and Prettier to Markdown and YAML.
`bun run format:check` checks the same rules plus Biome's unused-code lint
without changing files and runs as part of `bun run check` in CI.
