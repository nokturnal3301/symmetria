/** Public runtime API: typed PostgreSQL schemas and queries for Node.js and Bun. */

export {
  uuid,
  text,
  int,
  bigint,
  bool,
  smallint,
  real,
  doublePrecision,
  date,
  time,
  timestamp,
  interval,
  bytea,
  inet,
  timestamptz,
  varchar,
  jsonb,
  oneOf,
  numeric,
  customType,
  tsvector,
  isColumn,
  type StandardSchema,
  type StandardOutput,
  type StandardInput,
  type Column,
  type ColumnMetadata,
  type ColumnDefinition,
  type Branded,
  type TsVector,
  type Vector,
  type NumericColumn,
  type VarcharColumn,
} from "./schema/column";

export type { Infer, InferInsert, InferUpdate } from "./schema/infer";
export {
  sqlState,
  databaseError,
  type DatabaseError,
  type DatabaseErrorKind,
} from "./driver/errors";
export {
  SymmetriaError,
  NotFoundError,
  TooManyRowsError,
  OutOfScopeError,
  DuplicateConflictKeyError,
  QueryError,
  UniqueViolation,
  ForeignKeyViolation,
  NotNullViolation,
  CheckViolation,
  ExclusionViolation,
  SerializationFailure,
  DeadlockDetected,
  ConnectionError,
  ValueError,
  type ValueProblem,
} from "./errors";
export { callSites } from "./call-site";

export {
  table,
  junction,
  self,
  isTable,
  TABLE,
  type Table,
  type TableHandle,
  type JunctionHandle,
  type TableIndexColumns,
  type ColumnInput,
  type ReferenceFlags,
  type OnDeleteAction,
  type OnUpdateAction,
  type ConditionRelation,
  type RelationTools,
} from "./schema/table";

export {
  link,
  one,
  maybe,
  many,
  type Slot,
  type SlotReference,
  type ManyThrough,
  type RelationChain,
} from "./schema/slots";

export {
  snakeCase,
  sqlKey,
  type Casing,
  type SchemaSnapshot,
  type TableSnapshot,
  type ColumnSnapshot,
  type RelationSnapshot,
} from "./schema/assembly";

export { schema } from "./schema/model";
export type {
  Database,
  DatabaseTable,
  TransactionDatabase,
  Transaction,
  SchemaOptions,
  ScopeDefinitions,
} from "./schema/database";
export type { Link } from "./schema/links";
export type { Row, Insert } from "./schema/graph";

export {
  and,
  or,
  not,
  when,
  exists,
  notExists,
  count,
  sum,
  average,
  minimum,
  maximum,
  coalesce,
  dateTrunc,
  now,
  today,
  searchDocument,
  sql,
  defaultValue,
} from "./query/select";

export type {
  Query,
  QueryColumn,
  ColumnTraits,
  SelectedColumn,
  Predicate,
  PredicateList,
  InferShape,
  Ordering,
  ShapeControls,
  QueryOptions,
  SelectedFields,
  ShapeJoins,
  ShapeTools,
  CompiledQuery,
  QueryExecutor,
  ExecutionResult,
} from "./query/select";

export type { InferSource, InferOptions } from "./query/select/types";
export type {
  UuidColumn,
  IdentityColumn,
  IntegerColumn,
  BigintColumn,
  TimestampWithTimeZoneColumn,
  FloatColumn,
  StringColumn,
  DateColumn,
  JsonbColumn,
  SchemaJsonbColumn,
  VarcharMetadata,
  NumericMetadata,
} from "./schema/column";
export type {
  TablePrimaryKey,
  TableUniqueKeys,
  TableRelations,
  TableSearches,
  JunctionTable,
  WithoutPrimaryKey,
} from "./schema/table";

export type { Codec } from "./query/codecs";

export { createDatabase, type DatabaseOptions } from "./schema/binding";

export {
  index,
  operatorClass,
  createIndexesSQL,
  type OperatorClassKey,
  type IndexStorageOptions,
  type IndexDefinition,
  type IndexSnapshot,
  type IndexMethod,
  type IndexQuery,
  type CreateIndexesOptions,
  type SchemaCondition,
} from "./schema/indexes";

export {
  IsolationLevel,
  type TransactionOptions,
  type RowLockOptions,
} from "./query/plan/types";

export { prepare, type PreparedQuery } from "./query/select/prepared";

export type {
  Parameter,
  Condition,
  TextOperand,
  TextMatchOptions,
  IntervalOperand,
  DateTruncUnit,
  DateTruncOptions,
  SearchOptions,
  SearchMode,
  SearchWeight,
  SearchRankOptions,
  SearchHeadlineOptions,
  SearchDocumentOptions,
  SearchDocumentParts,
} from "./query/expressions";

export type { CheckSnapshot } from "./schema/checks";

export type {
  Page,
  PageCursor,
  PageOptions,
} from "./query/select/pagination";
export type { ReturningTools } from "./query/select/projections";

export type {
  InspectQueryOptions,
  QueryInspection,
} from "./observability/inspection";

export {
  rowNumber,
  rank,
  denseRank,
  lag,
  lead,
  over,
  type WindowOptions,
  type WindowBoundary,
  type WindowExpression,
  type Decimal,
  type SkippedPredicate,
} from "./query/expressions";

export {
  createProfiler,
  type QueryProfiler,
  type ProfiledRequest,
  type ProfiledQuery,
} from "./observability/profiling";

/**
 * The names TypeScript writes when a project emits declaration files
 * (`declaration: true`, project references) for the tables, schema, shapes
 * and queries it exports. A `.d.ts` can only mention what this entry exports,
 * so they are exported; they are not an API to write by hand. `Infer*`,
 * `Query` and the table and database handles are.
 */
export type {
  EnumerationColumn,
  TimestamptzColumn,
  ValueBrand,
} from "./schema/column";
export type {
  ReferenceBuilder,
  SelfReference,
  JunctionColumns,
} from "./schema/table";
export type { LinkMetadata, LinkOptions } from "./schema/links";
export type {
  ManySlot,
  OneSlot,
  SlotVariants,
  SelfRelationChain,
  Claim,
  SelfSlotReference,
} from "./schema/slots";
export type {
  NormalizedTables,
  AutoJunctions,
  RelationGraph,
} from "./schema/graph";
export type { QueryRows } from "./schema/database";
export type {
  BooleanColumn,
  DateTraits,
  RowTraits,
} from "./query/expressions";
export type { JsonPathColumn } from "./query/expressions/column-types";
export type { SqlTemplate } from "./query/expressions/sql";
export type {
  SourceColumn,
  NestedColumn,
  NestedResult,
  NamedRelation,
  ForeignKeyReference,
  QueryColumns,
  RelatedColumns,
  RootScope,
  OptionsQuery,
  AliasedSource,
  DerivedQuery,
  KeyLookup,
  QueryTable,
  TableSearchQuery,
  SearchRows,
} from "./query/select/types";
export type { ReusableShape } from "./query/select/projections";
export type { TableSource } from "./query/plan/types";
export type {
  Mutation,
  NestedInsertQuery,
  TableMutations,
} from "./query/write/types";
