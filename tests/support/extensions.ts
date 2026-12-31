import { postgres } from "./postgres";

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : ((result as { rows?: Record<string, unknown>[] }).rows ?? []);

/**
 * Whether the test server can provide an extension. When it can, the extension is
 * installed once, in its required schema or in `public` for relocatable types.
 */
export const hasExtension = async (
  url: string | undefined,
  name: string,
): Promise<boolean> => {
  if (!url) {
    return false;
  }

  const driver = postgres({ url, max: 1 });

  try {
    const available = rowsOf(
      await driver.execute({
        sql: "SELECT 1 AS present FROM pg_available_extensions WHERE name = $1",
        parameters: [name],
      }),
    );

    if (!available.length) {
      console.log(`[tests] extension "${name}" is unavailable; skipping`);

      return false;
    }

    await driver.execute({
      sql: `CREATE EXTENSION IF NOT EXISTS "${name}"${name === "pg_search" ? "" : " SCHEMA public"} CASCADE`,
      parameters: [],
    });

    return true;
  } finally {
    await driver.close();
  }
};
