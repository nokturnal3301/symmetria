import { transform } from "sucrase";
import * as symmetria from "../../packages/runtime/src";

// Called with the built-in example at build time, and only inside the
// disposable worker for edits made in the browser or VS Code.
export const compileQuery = (source: string) => {
  const { code } = transform(source, {
    transforms: ["typescript", "imports"],
  });
  const load = (name: string) => {
    if (name !== "symmetria")
      throw new Error(
        `Only imports from "symmetria" are available. Inline your schema for preview.`,
      );
    return symmetria;
  };
  const run = new Function(
    "require",
    "exports",
    `${code}
    return exports.default ?? exports.query ?? (typeof query !== "undefined" ? query : undefined);`,
  );
  const query = run(load, {});
  if (typeof query?.toSQL !== "function")
    throw new Error(
      "Define const query = db.… or export default a query without awaiting it.",
    );
  const { sql, parameters } = query.toSQL();
  if (typeof sql !== "string")
    throw new Error("Preview needs a single synchronous query.");
  return {
    sql,
    parameters: JSON.stringify(
      parameters,
      (_, v) => (typeof v === "bigint" ? `${v}n` : v),
      2,
    ),
  };
};
