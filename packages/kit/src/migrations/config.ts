import type { SchemaSnapshot } from "symmetria";
import type { ExecutionOptions } from "./execution";
import type { VerifyOptions } from "./verify";
import type { UnmanagedObject } from "./unmanaged";

export type MigrationConfig = ExecutionOptions & {
  /** The schema the migrations follow: what `schema()` returned. */
  readonly schema?: { $snapshot: () => SchemaSnapshot } | SchemaSnapshot;
  /** The folder that holds the migration files. */
  readonly directory?: string;
  /**
   * The database to migrate, as `postgres://…`. The `--database-url` flag
   * and `DATABASE_URL` set it too.
   */
  readonly databaseUrl?: string | undefined;
  /** Migration journal schema (default public); does not change the application search_path. */
  readonly metadataSchema?: string;
  /** The journal table's name; `_symmetria_migrations` unless given. */
  readonly metadataTable?: string;
  /**
   * Undeclared tables that pull, drift, adopt, repair and verify leave out:
   * another tool's tables, PostGIS `spatial_ref_sys`. A table the schema
   * declares is still compared. The CLI adds `_prisma_migrations` everywhere
   * but in pull, which reports it.
   */
  readonly ignoreTables?: readonly string[];
  /**
   * Objects of declared tables that the schema cannot declare and the
   * database keeps on purpose: a stored generated column
   * (`{ table, column, generated }`), a constraint such as a composite
   * foreign key (`{ table, constraint, definition }`) or an index
   * (`{ table, index, definition }`). drift lists them apart from the
   * differences, and adopt, repair and verify accept them. `pull` writes the
   * list as the `unmanaged` export of the schema module. Also, written by
   * hand only: `{ table, rowSecurity: true }` for a table that has row-level
   * security enabled while the schema is declared with `rowSecurity: false`,
   * when every role the application connects as reads all its rows; drift
   * then lists the table here instead of reporting it. Migrations do not
   * create these objects: generate works from snapshots, which do not hold
   * them, so a database built from the migrations lacks them unless a
   * migration with custom SQL adds them.
   *
   * @example
   * import { defineMigrationConfig } from "symmetria-kit";
   * export default defineMigrationConfig({
   *   schema: appSchema,
   *   unmanaged: [{ table: "users", column: "initial", generated: '"left"(name, 1)' }],
   * });
   */
  readonly unmanaged?: readonly UnmanagedObject[];
  /**
   * A PostgreSQL server on which `verify` may create and drop databases to
   * try the migrations. It is never taken from `DATABASE_URL`.
   */
  readonly verificationDatabaseUrl?: string;
  /**
   * What `verify` builds and runs: the schema to build in (`schemaName`) and
   * hooks that run before and after each migration.
   */
  readonly verify?: Pick<
    VerifyOptions,
    "schemaName" | "beforeMigration" | "afterMigration"
  >;
};

/**
 * The migration configuration, as `symmetria.config.ts` exports it by
 * default: the `symmetria` command reads the schema, the folder of the
 * migrations and the database from it.
 *
 * @example
 * // symmetria.config.ts
 * import { defineMigrationConfig } from "symmetria-kit";
 * export default defineMigrationConfig({
 *   schema: appSchema,
 *   directory: "./migrations",
 *   databaseUrl: process.env.DATABASE_URL,
 * });
 */
export const defineMigrationConfig = (
  config: MigrationConfig,
): MigrationConfig => config;
