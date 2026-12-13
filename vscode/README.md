# Symmetria SQL Preview

From the repository root, run `bun install --frozen-lockfile`,
`bun install --cwd site --frozen-lockfile` and `bun run --cwd vscode package`.
In VS Code, run **Extensions: Install from VSIX…** and choose
`vscode/dist/preview.vsix`. For development, run `bun run --cwd vscode build`
and `code --extensionDevelopmentPath="$PWD/vscode"`.

Open this TypeScript file in a trusted workspace. Run **Symmetria: Preview SQL**
from the command palette or editor context menu.

```ts
import { schema, int, text } from "symmetria";
const db = schema({ users: { id: int, name: text } });
const query = db.users(({ name }) => ({ name }), { where: { id: 7 } });
```

The side panel shows the PostgreSQL statement and its parameters. To try several
expressions, select the import and `db` declaration, run **Symmetria: Use
Selection as Preview Schema**, then select a query expression such as
`db.users.byId(7)` and run **Preview SQL**. The schema stays in this window
until replaced or cleared by running the schema command without a selection.

The preview compiles the selected code, or the entire active file when there is
no selection. Use a self-contained schema and `const query` or a default export.
Only imports from `symmetria` are supported. Code runs in a disposable web
worker with no database connection, using the compiler bundled from this
checkout. The TypeScript editor handles type checking.
