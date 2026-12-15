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

Open this TypeScript file in a trusted workspace. Run **Symmetria: Preview SQL**
from the command palette or editor context menu.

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
value in the parameters changes.

## Reuse a schema

1. Select the import and the entire `db` declaration.
2. Run **Symmetria: Use Selection as Preview Schema**.
3. Select a query expression such as `db.users.byId(7)` and run **Symmetria:
   Preview SQL**.

The schema stays in this window until replaced. To clear it, run the schema
command with no selection.

## Troubleshoot a preview

The preview compiles the selected code, or the entire active file when there is
no selection. Use a self-contained schema and `const query` or a default export.
Only imports from `symmetria` are supported. Code runs in a disposable web
worker with no database connection, using the compiler bundled from this
checkout. The TypeScript editor handles type checking.

If the file imports a local database module, select just the query and supply a
self-contained preview schema first. If the commands are missing, check that the
workspace is trusted and the editor is in TypeScript mode.

For extension development, run `bun run --cwd vscode build` and
`code --extensionDevelopmentPath="$PWD/vscode"` from the repository root.
