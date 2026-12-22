/**
 * Compilation state: identifier quoting, alias bindings, parameter collection and expression caching.
 */
import { sha256Hex } from "../../hash";
import type {
  CommonTableExpression,
  MutationPlan,
  SelectPlan,
  TableBinding,
} from "../plan/types";
import type {
  PlaceholderNode,
  PredicateDescription,
  ScopePredicate,
  ValueNode,
} from "../expressions";
import type { PostgresRenderer, RenderContext } from "./postgres/types";
import { aliasNaming, type ReadableNames, type SourceNames } from "./aliases";

export type Bindings = Readonly<Record<string, TableBinding>>;
type ExpressionCache = {
  node: ValueNode;
  sql: string;
  jsonOutput: boolean;
}[];

/** Where one $scope() filter landed in a compiled statement. */
export type ScopeSlot = {
  readonly description: ScopePredicate;
  readonly bindings: Bindings;
  readonly aliases: ReadonlyMap<TableBinding, string>;
  /**
   * The statement's readable names and which of them the filter's sources
   * were given (`asked` before and after it): rendered again, the filter's
   * sources take the same names, whatever objects they are then.
   */
  readonly names: ReadableNames | undefined;
  readonly from: number;
  readonly to: number;
  /** Its parameters are `parameters[start..end)`. */
  readonly start: number;
  readonly end: number;
  readonly sql: string;
};

/**
 * A page that LIMIT and OFFSET cut in a subquery before the rest of its
 * SELECT reads it. The subquery hands on the columns the rest reads (see
 * `carriedColumns` in `select.ts`), and what the rest reads is recorded as
 * it is rendered: `read`, the columns of `binding` written while the page
 * itself was not being rendered (`inside`), and `written`, the sql``
 * templates rendered then, which can name a column no one wrote.
 */
export type PageCut = {
  readonly binding: TableBinding;
  inside: boolean;
  readonly read: TableBinding["table"]["columns"][number][];
  written: Extract<ValueNode, { kind: "raw" }>[] | undefined;
};

/** Records a column as written, for the page of its source that is being cut. */
export const readOutsidePage = (
  cuts: readonly PageCut[],
  binding: TableBinding,
  column: TableBinding["table"]["columns"][number],
): void => {
  for (let position = cuts.length - 1; position >= 0; position--) {
    const cut = cuts[position]!;

    if (cut.binding === binding) {
      if (!cut.inside) {
        cut.read.push(column);
      }

      return;
    }
  }
};

/** Records a rendered sql`` template, for every page it is rendered outside of. */
export const writtenOutsidePage = (
  cuts: readonly PageCut[],
  template: Extract<ValueNode, { kind: "raw" }>,
): void => {
  for (const cut of cuts) {
    if (!cut.inside) {
      (cut.written ??= []).push(template);
    }
  }
};

/** Everything one compilation shares between its render functions. */
export type Compilation = {
  readonly plan: SelectPlan | MutationPlan;
  readonly renderer: PostgresRenderer;
  readonly placeholder: ((node: PlaceholderNode) => unknown) | undefined;
  readonly parameters: unknown[];
  /** $scope() results to render instead of the ones from build time. */
  readonly scopeValues:
    | ReadonlyMap<ScopePredicate, PredicateDescription>
    | undefined;
  scopes: ScopeSlot[] | undefined;
  /**
   * Renders every $scope() filter as a fixed marker without parameters, so
   * the result describes the query whatever the callbacks currently return,
   * and keeps the SQL earlier versions sent wherever a statement's own SQL
   * is different (rewrites that only make it faster, stricter casts), so the
   * text stays the same from one release to the next and page cursors stay
   * valid.
   */
  readonly shapeOnly: boolean;
  readonly commonTables: Map<string, CommonTableExpression>;
  readonly visiting: Set<object>;
  readonly references: Map<object, string>;
  // Temporary alias overrides for nested source occurrences.
  readonly aliasNames: Map<TableBinding, string>;
  /**
   * Names as earlier versions wrote them: `"__symmetria_path_0"` for a
   * relation path, `"__symmetria_row"` for nested rows and `FROM "t" AS "t"`.
   * A page cursor's shape keeps them, so cursors those versions issued stay
   * valid, and so does a statement whose readable names failed their check.
   */
  reservedAliases: boolean;
  /** The readable names of the statement, when it has sources to give them to. */
  readable: SourceNames | undefined;
  /**
   * The statement holds a sql`` template, anywhere: a field, a filter, a
   * `$scope()` filter as it answers now, a computed field. Hand-written SQL
   * may name any source or column in its scope, so such a statement keeps
   * its JOINs where they were written and its relation aggregates per row
   * (see "Hand-written SQL" in plan/joined-rows.ts).
   */
  handwritten: boolean;
  /** The pages taken first whose SELECT is being rendered, the innermost last. */
  cuts: PageCut[] | undefined;
  expressionCaches: Map<Bindings, ExpressionCache> | undefined;
  /** The distance whose nearest-neighbour scan this SELECT widens. */
  nearestOrders?: Map<Bindings, ValueNode>;
  /** GROUP BY and DISTINCT can sort by distance even without an ORDER BY. */
  groupedDistances?: Set<Bindings>;
  /** A lock or caller-written SQL could have side effects on a second scan. */
  singleScan?: Set<SelectPlan>;
  /** Plain columns carried through derived tables for a validated JSON result. */
  outputSources?: ReadonlyMap<SelectPlan | CommonTableExpression, SelectPlan>;
  aggregateReferences: Map<Bindings, Map<ValueNode, string>> | undefined;
  /** Recursion seam: values and predicates render subqueries through it. */
  readonly selectSql: (
    query: SelectPlan,
    outerBindings: Bindings,
    jsonValues?: boolean,
    jsonOutput?: boolean,
  ) => string;
};

export const createCompilation = (
  plan: SelectPlan | MutationPlan,
  renderer: PostgresRenderer,
  placeholder: ((node: PlaceholderNode) => unknown) | undefined,
  selectSql: Compilation["selectSql"],
  scopeValues?: Compilation["scopeValues"],
  shapeOnly = false,
): Compilation => ({
  plan,
  renderer,
  placeholder,
  parameters: [],
  scopeValues,
  scopes: undefined,
  shapeOnly,
  commonTables: new Map(),
  visiting: new Set(),
  references: new Map(),
  aliasNames: new Map(),
  reservedAliases: shapeOnly || aliasNaming.reserved,
  readable: undefined,
  handwritten: false,
  cuts: undefined,
  expressionCaches: undefined,
  aggregateReferences: undefined,
  selectSql,
});

const quotedIdentifiers = new Map<string, string>();

export const quoteIdentifier = (identifier: string): string => {
  const cached = quotedIdentifiers.get(identifier);

  if (cached !== undefined) {
    return cached;
  }

  // A name left out or misplaced, as in `query.cte()` or `table.as()`. A
  // String object, of this realm or another and of any class, is a name as
  // it always was, by what it prints: `valueOf` of String itself takes
  // nothing else, whatever the object says of itself.
  if (typeof identifier !== "string") {
    let held: string | undefined;

    try {
      String.prototype.valueOf.call(identifier);
      held = `${identifier}`;
    } catch {}

    if (held !== undefined) {
      return quoteIdentifier(held);
    }

    throw new Error(
      `symmetria: the name of a CTE, an alias, a table or a column must be a string, received ${identifier === null ? "null" : typeof identifier}`,
    );
  }

  if (identifier.length <= 63 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    const quoted = `"${identifier}"`;

    // Schema names and aliases form a small set; user-supplied names stay bounded.
    if (quotedIdentifiers.size < 4096) {
      quotedIdentifiers.set(identifier, quoted);
    }

    return quoted;
  }

  if (!identifier.length || identifier.includes("\0")) {
    throw new Error(
      "symmetria: SQL identifiers must be nonempty and cannot contain null bytes",
    );
  }

  if (Buffer.byteLength(identifier) > 63) {
    throw new Error(
      `symmetria: PostgreSQL identifiers cannot exceed 63 bytes: "${identifier}" has ${Buffer.byteLength(identifier)}; shorten the table, column or index name`,
    );
  }

  return `"${identifier.replaceAll('"', '""')}"`;
};

/** Bytes of a long key kept in its alias, before `_` and the hash; at most 63 in all. */
const KEY_PREFIX_BYTES = 46;
const keyAliases = new Map<string, string>();

/**
 * The SQL alias of a result key. A key is a JavaScript name, which may be
 * longer than PostgreSQL's 63-byte identifiers: such a key is written as its
 * first bytes and a hash of the whole key, and rows are read back under the
 * key itself. A key that fits is its own alias.
 */
export const keyAlias = (key: string): string => {
  // 21 UTF-16 units are at most 63 bytes of UTF-8.
  if (key.length <= 21 || Buffer.byteLength(key) <= 63) {
    return key;
  }

  let alias = keyAliases.get(key);

  if (alias === undefined) {
    let prefix = "";
    let bytes = 0;

    for (const character of key) {
      bytes += Buffer.byteLength(character);

      if (bytes > KEY_PREFIX_BYTES) {
        break;
      }

      prefix += character;
    }

    alias = `${prefix}_${sha256Hex(key).slice(0, 16)}`;

    if (keyAliases.size < 4096) {
      keyAliases.set(key, alias);
    }
  }

  return alias;
};

/** The alias a source is rendered under, unquoted. */
export const aliasOf = (
  compilation: Compilation,
  binding: TableBinding,
): string =>
  compilation.aliasNames.get(binding) ??
  (compilation.readable !== undefined && binding.readable !== undefined
    ? compilation.readable.outside(binding)
    : binding.alias);

export const aliasSql = (
  compilation: Compilation,
  binding: TableBinding,
): string => quoteIdentifier(aliasOf(compilation, binding));

export const parameter = (compilation: Compilation, value: unknown): string => {
  compilation.parameters.push(value);

  return compilation.renderer.placeholder(compilation.parameters.length);
};

export const nestedAlias = (
  compilation: Compilation,
  prefix: string,
  bindings: Bindings,
): string => {
  const occupied = new Set(
    Object.values(bindings).map(
      (binding) => compilation.aliasNames.get(binding) ?? binding.alias,
    ),
  );
  let name = prefix;

  while (occupied.has(name)) {
    name += "_";
  }

  return quoteIdentifier(name);
};

/** Services handed to renderer methods that render within the given bindings. */
export const renderContext = (
  compilation: Compilation,
  bindings: Bindings,
): RenderContext => ({
  parameter: (value) => parameter(compilation, value),
  nestedAlias: (prefix) => nestedAlias(compilation, prefix, bindings),
});
