/**
 * Public symmetria-kit API: migration generation, execution, drift detection, verification, linting and testing helpers.
 */
export { advisePlan, rankQueries, type IndexAdvice } from "./advice";
export {
  migrationSnapshot,
  parseMigrationSnapshot,
  snapshotHash,
  emptySnapshot,
  type MigrationSnapshot,
  type MigrationTable,
  type MigrationColumn,
} from "./migrations/snapshot";
export {
  createSchemaSQL,
  diffSchemas,
  type MigrationPlan,
  type MigrationDiffOptions,
  type RenameHints,
} from "./migrations/diff";
export {
  discardMigration,
  generateMigration,
  loadMigrations,
  loadMigrationState,
  squashMigrations,
  type DiscardMigrationOptions,
  type DiscardedMigration,
  type Migration,
  type GeneratedMigration,
  type MigrationState,
  type MigrationManifest,
  type GenerateMigrationOptions,
  type SquashMigrationsOptions,
} from "./migrations/files";
export {
  lintMigration,
  formatLintFindings,
  formatReviewedFindings,
  type LintFinding,
  type LintLevel,
} from "./migrations/lint";
export { lintMigrationSQL, type SQLFinding } from "./migrations/sql-lint";
export {
  verifyMigrations,
  type VerifyOptions,
  type VerificationContext,
} from "./migrations/verify";
export {
  MigrationExecutionError,
  type ExecutionOptions,
  type MigrationEvent,
  type ExecutionStep,
} from "./migrations/execution";
export { recoverMigrationFiles } from "./migrations/publication";
export {
  detectDrift,
  inspectDrift,
  formatDriftFindings,
  normalizeSqlType,
  type DriftFinding,
  type DriftKind,
  type DriftOptions,
  type DriftReport,
} from "./migrations/drift";
export {
  declaredVisible,
  rowSecurityFindings,
  type RowSecurity,
} from "./migrations/row-security";
export {
  formatUnmanaged,
  type UnmanagedMatch,
  type UnmanagedObject,
} from "./migrations/unmanaged";
export {
  migrator,
  type MigratorOptions,
  type MigrationStatus,
} from "./migrations/runner";
export {
  defineMigrationConfig,
  type MigrationConfig,
} from "./migrations/config";
export {
  pullSchema,
  type PullOptions,
  type PullResult,
  type PullWarning,
  type PullWarningCode,
} from "./introspection";
export {
  schemaGraph,
  renderMermaid,
  type SchemaGraph,
  type GraphTable,
  type GraphColumn,
  type GraphEdge,
  type MermaidOptions,
} from "./graph/mermaid";
