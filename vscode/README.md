# Symmetria SQL Preview

Inspect the PostgreSQL statement and bound parameters for a TypeScript query
without opening a database connection. The extension uses the same compiler as
the
[browser playground](https://nokturnal3301.github.io/symmetria/playground.html).

## Install the extension

From the repository root, build the extension package:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run --cwd vscode package
```

In VS Code, open the command palette, run **Extensions: Install from VSIX…** and
choose `vscode/dist/preview.vsix`.

## Preview a query

Paste the following into `preview.ts` in a trusted workspace. Leave the
selection empty to compile the entire file. Run **Symmetria: Preview SQL** from
the command palette or editor context menu.

```ts
import { schema, int, text } from "symmetria";

const db = schema({
  users: {
    id: int,
    name: text,
  },
});

const query = db.users(({ name }) => ({ name }), { where: { id: 7 } });
```

The side panel shows this statement with `[7]` as its parameters:

```sql
SELECT "users"."name" AS "name"
FROM "users" AS "users"
WHERE "users"."id" = $1
```

Change `7` to `42` and run the command again. The statement keeps `$1`; only the
value in the parameters changes. To see the same output from a script, install
`symmetria` in the project and add `console.log(query.toSQL())`.

## Reuse a schema

1. Select the import and the entire `db` declaration.
2. Run **Symmetria: Use Selection as Preview Schema**.
3. On a new line, type `db.users.byId(7)`. Select just that expression and run
   **Symmetria: Preview SQL**. The lookup selects both `id` and `name` because
   it has no projection limiting the returned fields.

The saved schema is prepended only to selected code. A full-file preview uses
the file's own declarations. To clear the saved schema, run the schema command
with no selection.

## Troubleshoot a preview

The preview compiles the selected code, or the entire active file when there is
no selection. Use a self-contained schema and `const query` or a default export.
Only imports from `symmetria` are supported. Code runs in a disposable web
worker with no database connection, using the compiler bundled from this
checkout. The TypeScript editor handles type checking.

| Symptom                            | What to check                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The compiler rejects an import     | Replace the local database import with a saved preview schema and select just the query.                                  |
| The preview asks for `const query` | Select the query expression without `await` or `.execute()`. The preview needs the query object so it can call `toSQL()`. |
| A name is declared twice           | Select just the query when using a saved schema, or clear the schema first.                                               |
| Commands are missing               | Confirm the workspace is trusted and the editor is in TypeScript mode.                                                    |

For extension development, run `bun run --cwd vscode build` and
`code --extensionDevelopmentPath="$PWD/vscode"` from the repository root.
