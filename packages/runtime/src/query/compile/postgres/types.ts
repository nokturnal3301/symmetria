/** Compiler services used while rendering PostgreSQL expressions. */
export type RenderContext = {
  /** Registers a parameter value and returns its placeholder text. */
  readonly parameter: (value: unknown) => string;
  /** A quoted alias that no binding in scope occupies. */
  readonly nestedAlias: (prefix: string) => string;
};

type CastTarget =
  | { readonly kind: "parameter"; readonly type: string }
  | { readonly kind: "numeric" }
  | { readonly kind: "text"; readonly array: boolean }
  | { readonly kind: "typed"; readonly type: string };

export type JsonObjectEntry = {
  readonly key: string;
  readonly value: string;
};
/**
 * Nested rows that the plain `json_agg("__symmetria_row")` would not read
 * right, or that are read under another alias (`"row"`).
 */
export type JsonRowsShape = {
  /** The rows' quoted alias; a reserved one is named like none of their fields. */
  readonly alias: string;
  /** The rows as one value, where the alias alone is not written: `"row".*`. */
  readonly whole?: string;
  /** Each row built from these fields, when a key's column has another name. */
  readonly fields?: readonly JsonObjectEntry[];
};
type JsonPathOptions = {
  readonly scalarType: string | undefined;
};
type JsonHasOptions = {
  readonly overlap: boolean;
  /** The element is a bound parameter rather than an expression. */
  readonly encoded: boolean;
  readonly elementArray: boolean;
  /** The element with precision casts applied, for array overlap operands. */
  readonly operand: string;
};
type RowLock = {
  readonly mode: "UPDATE" | "SHARE";
  /** Already quoted aliases. */
  readonly of: readonly string[] | undefined;
  readonly noWait: boolean;
  readonly skipLocked: boolean;
};
type ExplainStatement = {
  readonly sql: string;
  readonly analyzed: boolean;
  /** Turns the EXPLAIN result rows into the reported plan, validating them. */
  readonly plan: (rows: Record<string, unknown>[]) => Record<string, unknown>[];
};
/** Internal PostgreSQL rendering operations, independent of the transport. */
export type PostgresRenderer = {
  readonly placeholder: (position: number) => string;
  readonly cast: (value: string, target: CastTarget) => string;
  readonly limitOffset: (
    limit: string | undefined,
    offset: string | undefined,
  ) => readonly string[];
  readonly rowLock: (lock: RowLock) => string;
  /** Wrapping that casts an expression to text in cursor columns. */
  readonly textCast: { readonly prefix: string; readonly suffix: string };
  readonly jsonObject: (
    entries: readonly JsonObjectEntry[],
    jsonOutput: boolean,
  ) => string;
  readonly jsonRows: (
    nested: string,
    many: boolean,
    jsonOutput: boolean,
    shape?: JsonRowsShape,
  ) => string;
  /** One key of a JSON path, as the text the path's `ARRAY[…]` holds. */
  readonly pathKey: (key: string, context: RenderContext) => string;
  readonly jsonPath: (
    value: string,
    path: readonly (string | number)[],
    options: JsonPathOptions,
    context: RenderContext,
  ) => string;
  readonly arrayIndex: (
    value: string,
    position: number,
    context: RenderContext,
  ) => string;
  readonly arrayLength: (value: string, json: boolean) => string;

  readonly jsonHas: (
    value: string,
    element: string,
    options: JsonHasOptions,
    context: RenderContext,
  ) => string;
  readonly arrayHas: (value: string, element: string) => string;
  readonly search: (vector: string, query: string) => string;

  readonly recursiveUnion: (
    anchor: string,
    recursive: string,
    options: { readonly unionAll: boolean },
  ) => string;

  readonly explain: (sql: string, analyze: boolean) => ExplainStatement;
  readonly nullsDefault: (direction: "ASC" | "DESC") => "FIRST" | "LAST";
};
