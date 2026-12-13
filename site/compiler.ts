import { transform } from "sucrase";
import * as symmetria from "../packages/runtime/src";

// One worker per preview, including in VS Code. No Node.js or database driver.
self.onmessage = ({ data: source }: MessageEvent<string>) => {
  try {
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
    self.postMessage({
      sql,
      parameters: JSON.stringify(
        parameters,
        (_, v) => (typeof v === "bigint" ? `${v}n` : v),
        2,
      ),
    });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
