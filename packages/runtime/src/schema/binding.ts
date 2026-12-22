import type { Driver } from "../query/plan/types";

/** Rebind compiled schema metadata without evaluating declaration callbacks again. */
export const SCHEMA_BIND = Symbol("symmetria.schema.bind");
export type BindableSchema = {
  readonly [SCHEMA_BIND]: (driver: Driver) => unknown;
};

export type DatabaseOptions<Model extends BindableSchema> = {
  /** What `schema()` returned. */
  readonly schema: Model;
  /**
   * The connection pool: `postgres()` from `symmetria/pg` or `symmetria/bun`.
   */
  readonly driver: Driver;
};

/**
 * Binds a schema to a connection pool: the returned `db` has the schema's
 * tables and runs their queries through the driver. `db.$close()` closes
 * the pool.
 *
 * @example
 * import { postgres } from "symmetria/pg";
 * const db = createDatabase({ schema: appSchema, driver: postgres({ url: process.env.DATABASE_URL! }) });
 */
export const createDatabase = <Model extends BindableSchema>({
  schema: model,
  driver,
}: DatabaseOptions<Model>): ReturnType<Model[typeof SCHEMA_BIND]> => {
  if (!model || typeof model[SCHEMA_BIND] !== "function") {
    throw new Error(
      "symmetria: createDatabase() expects a schema() declaration",
    );
  }

  return model[SCHEMA_BIND](driver) as ReturnType<Model[typeof SCHEMA_BIND]>;
};
