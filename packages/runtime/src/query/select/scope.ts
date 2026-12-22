/** Runtime scopes and plan helpers shared by every query module. */
import { freeze } from "../plan/freeze";
import { computedFields } from "../../schema/computed";
import { keyAlias, quoteIdentifier } from "../compile/state";
import { jsonRowCodec } from "../codecs/json";
import {
  COLUMN_EXPRESSION,
  ORDERING_EXPRESSION,
  createExpression,
  isPredicate,
  readColumn,
  type ExpressionDescription,
  type Ordering,
  type Parameter,
  type PlaceholderNode,
  type PredicateDescription,
  type QueryColumn,
  type SelectedColumn,
  type ValueNode,
} from "../expressions";
import {
  QUERY_PLAN,
  containsBinding,
  sourceName,
  type ExecutionResult,
  type RowLockOptions,
  type SelectPlan,
  type SourceDescription,
  type TableBinding,
} from "../plan/types";
import { childNodes, unhandledKind } from "../plan/traverse";
import { pauseCollecting, resumeCollecting } from "../expressions/core";
import { describedValue } from "../expressions/text";
import type { ProjectionObject, RuntimeScope } from "./types";
import type { QueryContext } from "./registry";

const bindingColumns = new WeakMap<TableBinding, RuntimeScope[string]>();
const limitedPlans = new WeakMap<SelectPlan, (SelectPlan | undefined)[]>();
export const QUERY_STATE = Symbol("symmetria.query.state");

type QueryState = {
  readonly plan: SelectPlan;
  readonly allowScopedAlias: boolean;
  readonly freshSource: boolean;
  source?: SourceDescription;
  /** Built at the top level on the table's shared root binding, so embedding it needs a fresh occurrence. */
  readonly sharedRoot: boolean;
  /** The plan with its own source bindings, for use inside another query (subquery, derived table, CTE). */
  embedded?: SelectPlan;
  /** The plan with the root's own columns selected, for a query given options only. */
  whole?: SelectPlan;
  /**
   * The plan as a terminal runs it, once its grouping was checked: the plan
   * itself, or the plan failing with what the check found.
   */
  checked?: SelectPlan;
  /** Set once the plan passed the grouping check on its way into another query. */
  grouped?: true;
};
export type QueryHandle = ((callback: never) => object) & {
  readonly [QUERY_STATE]: QueryState;
};

/** one()/first() reuse one derived plan per query so compiled SQL and decoders stay cached. */
export const limitedPlan = (state: SelectPlan, limit: 1 | 2): SelectPlan => {
  let derived = limitedPlans.get(state);

  if (!derived) {
    derived = [];
    limitedPlans.set(state, derived);
  }

  return (derived[limit] ??= freeze({
    ...state,
    limit:
      typeof state.limit === "number" ? Math.min(state.limit, limit) : limit,
  }));
};

export const resultRows = (
  result: ExecutionResult,
): Record<string, unknown>[] => result.rows;

/** The shape callback currently being evaluated: its merged bindings and nesting depth. */
export const shapeFrame: {
  bindings: (() => SelectPlan["bindings"]) | undefined;
  depth: number;
} = { bindings: undefined, depth: 0 };

const SCOPE_STATE = Symbol("symmetria.scope.state");

type ScopeState = {
  readonly binding: TableBinding;
  /** Column handles by position, made when first read. */
  readonly handles: (QueryColumn<unknown, string> | undefined)[];
};

const tableGetters = new WeakMap<
  TableBinding["table"],
  PropertyDescriptorMap
>();

/** One getter per column, shared by every binding of the table; the binding is read from the scope. */
const columnGetters = (table: TableBinding["table"]): PropertyDescriptorMap => {
  let getters = tableGetters.get(table);

  if (!getters) {
    getters = Object.fromEntries(
      table.columns.map((column, position) => [
        column.name,
        {
          // A hidden column is reachable by name and left out of `{ ...row }`.
          enumerable: !column.hidden,
          get(this: { readonly [SCOPE_STATE]: ScopeState }) {
            const { binding, handles } = this[SCOPE_STATE];

            // Handles are cached and shared by every query of the binding, so
            // they are frozen for real, once.
            return (handles[position] ??= Object.freeze(
              createExpression({
                node: freeze({
                  kind: "column",
                  description: freeze({ binding, column }),
                }),
                outputName: column.name,
                ...(binding.codecs[column.name]
                  ? { codec: binding.codecs[column.name] }
                  : {}),
              }),
            ) as QueryColumn<unknown, string>);
          },
        },
      ]),
    );
    tableGetters.set(table, getters);
  }

  return getters;
};

/** Lazy column handles for one binding; computed fields are evaluated once per binding. */
export const bindingScope = (
  binding: TableBinding,
  bindings: SelectPlan["bindings"],
): RuntimeScope[string] => {
  const existing = bindingColumns.get(binding);

  if (existing) {
    return existing;
  }

  // Aliases and nested scopes often use only a few of the table's columns.
  const columns = Object.defineProperty(
    Object.defineProperties({}, columnGetters(binding.table)),
    SCOPE_STATE,
    { value: { binding, handles: [] } },
  ) as RuntimeScope[string];

  for (const callback of computedFields.get(binding.table) ?? []) {
    // Computed fields are built where the table is first read, which may be
    // inside a filter callback: a condition they build is their own.
    const collecting = pauseCollecting();
    let fields: ReturnType<typeof callback>;

    try {
      fields = callback(freeze({ ...columns }));
    } finally {
      resumeCollecting(collecting);
    }

    for (const [name, selected] of Object.entries(fields)) {
      // A field name is a result key: a long one gets a shorter SQL alias.
      quoteIdentifier(keyAlias(name));

      if (Object.hasOwn(columns, name)) {
        throw new Error(`symmetria: duplicate computed field "${name}"`);
      }

      const description = readColumn(selected);
      validateNode(description.node, bindings);
      columns[name] = Object.freeze(
        createExpression({
          ...description,
          outputName: name,
        }),
      );
    }
  }

  // Column handles reach user callbacks; the scope is cached per binding, so a real freeze is cheap.
  const result = Object.freeze(columns);
  bindingColumns.set(binding, result);

  return result;
};

export const createScope = (bindings: SelectPlan["bindings"]): RuntimeScope =>
  freeze(
    Object.fromEntries(
      Object.entries(bindings).map(([aliasName, binding]) => [
        aliasName,
        bindingScope(binding, bindings),
      ]),
    ),
  );

/** Every column inside a predicate must belong to the given bindings (subqueries are checked when built). */
export const validatePredicate = (
  description: PredicateDescription,
  bindings: SelectPlan["bindings"],
): void => {
  switch (description.kind) {
    case "comparison":
      validateNode(description.left, bindings);
      validateNode(description.right, bindings);
      break;
    case "search":
      validateNode(description.value, bindings);
      validateNode(description.query, bindings);
      break;
    case "has":
      validateNode(description.value, bindings);
      validateNode(description.element, bindings);
      break;
    case "nullCheck":
      validateNode(description.value, bindings);
      break;
    case "group":
      description.predicates.forEach((predicate) =>
        validatePredicate(predicate, bindings),
      );
      break;
    case "not":
    case "notTrue":
    case "scope":
      validatePredicate(description.predicate, bindings);
      break;
    case "membership":
      validateNode(description.value, bindings);

      if (Array.isArray(description.values)) {
        description.values.forEach((value) => validateNode(value, bindings));
      }

      break;
    case "between":
      validateNode(description.value, bindings);
      validateNode(description.lower, bindings);
      validateNode(description.upper, bindings);
      break;
    case "exists":
      break;
    default:
      unhandledKind(description);
  }
};

export const validateNode = (
  node: ValueNode,
  bindings: SelectPlan["bindings"],
): void => {
  if (node.kind === "column") {
    const { binding, column } = node.description;

    if (!containsBinding(bindings, binding)) {
      throw new Error(
        `symmetria: column "${sourceName(binding)}.${column.name}" belongs to another query scope`,
      );
    }
  }

  // Subqueries validate both their local and correlated bindings during compilation.
  childNodes(node).forEach((child) => validateNode(child, bindings));
};

/**
 * What a projection field that is no value was meant to be, said by the
 * caller that knows the callback's source and tools (`comments.count`
 * without its parentheses); undefined for the general message.
 */
export type FieldMistake = (name: string, value: unknown) => string | undefined;

/** A JavaScript value that is no field, as an error names it. */
const describedField = (value: unknown): string => {
  if (value === null || value === undefined) {
    return String(value);
  }

  if (typeof value === "string") {
    // `name + "!"` joins a column to a string as JavaScript does.
    return value.includes("[object Object]")
      ? `the string ${JSON.stringify(value)}: JavaScript's + and template strings do not build SQL, so join text with column.concat(…) and add numbers with column.plus(…)`
      : "a string";
  }

  return `a ${typeof value}`;
};

export const readSelection = (
  expressions: readonly SelectedColumn[] | ProjectionObject,
  bindings: SelectPlan["bindings"],
  mistake?: FieldMistake,
): readonly ExpressionDescription[] => {
  if (
    expressions &&
    typeof expressions === "object" &&
    !Array.isArray(expressions)
  ) {
    const entries = Object.entries(expressions);

    if (!entries.length) {
      throw new Error("symmetria: a projection requires at least one field");
    }

    return freeze(
      entries.map(([name, selected]) => {
        quoteIdentifier(keyAlias(name));

        if (
          !selected ||
          (typeof selected !== "object" && typeof selected !== "function")
        ) {
          throw new Error(
            mistake?.(name, selected) ??
              `symmetria: projection field "${name}" is ${describedField(selected)}; selected fields must be SQL expressions, objects or selected queries`,
          );
        }

        if (isPredicate(selected)) {
          throw new Error(
            `symmetria: "${name}" is a predicate, not a value; select a boolean with sql<boolean>\`…\` or use it in where`,
          );
        }

        if (QUERY_PLAN in selected) {
          const query = selected[QUERY_PLAN];

          if (!query.selection.length) {
            throw new Error(
              "symmetria: nested queries require selected fields",
            );
          }

          if (
            Object.values(query.bindings).some((binding) =>
              containsBinding(bindings, binding),
            )
          ) {
            throw new Error(
              "symmetria: nested queries require a distinct source occurrence",
            );
          }

          return freeze({
            outputName: name,
            node: freeze({
              kind: "jsonRows" as const,
              query,
              many: true,
            }),
            codec: jsonRowCodec(query.selection, true),
          });
        }

        if (COLUMN_EXPRESSION in selected) {
          const description = readColumn(selected as SelectedColumn);
          validateNode(description.node, bindings);

          return description.outputName === name && Object.isFrozen(description)
            ? description
            : freeze({ ...description, outputName: name });
        }

        // An uncalled tool such as `count`, an uncalled method such as
        // `comments.count`, or a callback: none of them is a value or a set
        // of fields yet. (A relation left as it is was read as its row by
        // the shape that returned it.)
        if (typeof selected === "function") {
          const written = (selected as { name?: unknown }).name;

          throw new Error(
            mistake?.(name, selected) ??
              // A function written in place takes the field's own name.
              (typeof written === "string" && written && written !== name
                ? `symmetria: projection field "${name}": ${written} is a function: write ${written}(…)`
                : `symmetria: projection field "${name}" is a function, not a value: call it and select what it returns`),
          );
        }

        const selection = readSelection(
          selected as ProjectionObject,
          bindings,
          mistake,
        );

        return freeze({
          outputName: name,
          node: freeze({ kind: "jsonObject" as const, selection }),
          codec: jsonRowCodec(selection),
        });
      }),
    );
  }

  if (!Array.isArray(expressions) || !expressions.length) {
    throw new Error("symmetria: a projection requires at least one field");
  }

  const names = new Set<string>();

  return freeze(
    (expressions as readonly SelectedColumn[]).map((expression) => {
      const description = readColumn(expression);
      quoteIdentifier(keyAlias(description.outputName));
      validateNode(description.node, bindings);

      if (names.has(description.outputName)) {
        throw new Error(
          `symmetria: duplicate selected name "${description.outputName}"; use .as()`,
        );
      }

      names.add(description.outputName);

      return description;
    }),
  );
};

export const countValue = (
  name: string,
  count: number | Parameter<number>,
): number | PlaceholderNode => {
  if (typeof count !== "number") {
    // Such as "5" from a request's query string.
    if (count === null || typeof count !== "object") {
      throw new Error(`symmetria: ${name} must be a nonnegative safe integer`);
    }

    const node = readColumn(count).node;

    if (node.kind !== "placeholder") {
      throw new Error(
        `symmetria: ${name} requires a number or prepared parameter`,
      );
    }

    return freeze({ ...node, count: true });
  }

  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`symmetria: ${name} must be a nonnegative safe integer`);
  }

  return count;
};

export const EMPTY: readonly never[] = Object.freeze([]);
const noBindings: SelectPlan["bindings"] = Object.freeze({});

export const emptyBindings = () => noBindings;

export const initialPlan = (root: TableBinding): SelectPlan =>
  freeze({
    kind: "select",
    root,
    bindings: freeze({ [root.alias]: root }),
    joins: EMPTY,
    selection: EMPTY,
    predicates: EMPTY,
    ordering: EMPTY,
    grouping: EMPTY,
    having: EMPTY,
    distinct: false,
  });

export const evaluateContext = <Result>(
  context: QueryContext,
  callback: () => Result,
): Result => {
  const previousBindings = shapeFrame.bindings;
  shapeFrame.bindings = context.bindings;
  shapeFrame.depth += 1;

  try {
    return callback();
  } finally {
    shapeFrame.bindings = previousBindings;
    shapeFrame.depth -= 1;
  }
};

export const lockPlan = (
  state: SelectPlan,
  mode: "UPDATE" | "SHARE",
  options: RowLockOptions = {},
): SelectPlan => {
  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    Object.keys(options).some(
      (name) => !["of", "noWait", "skipLocked"].includes(name),
    ) ||
    (options.noWait !== undefined && typeof options.noWait !== "boolean") ||
    (options.skipLocked !== undefined &&
      typeof options.skipLocked !== "boolean")
  ) {
    throw new Error("symmetria: invalid row lock options");
  }

  if (options.noWait && options.skipLocked) {
    throw new Error("symmetria: choose either NOWAIT or SKIP LOCKED");
  }

  if (
    options.of !== undefined &&
    (!Array.isArray(options.of) ||
      !options.of.length ||
      options.of.some(
        (alias) =>
          typeof alias !== "string" || !Object.hasOwn(state.bindings, alias),
      ))
  ) {
    throw new Error("symmetria: row locks require existing query aliases");
  }

  // PostgreSQL accepts FOR UPDATE over a WITH query and locks none of its rows.
  if (
    (state.root.cte || state.root.cteReference) &&
    (!options.of || options.of.includes(state.root.alias))
  ) {
    throw new Error(
      `symmetria: a row lock does not reach the rows of CTE "${state.root.alias}"; lock them in the query that reads the table`,
    );
  }

  return freeze({
    ...state,
    locking: freeze({
      ...options,
      mode,
      ...(options.of ? { of: freeze([...options.of]) } : {}),
    }),
  });
};

/**
 * What stands where an ordering is expected, with the ordering to write: a
 * column without its direction (`orderBy: ({ id }) => id`), a column's name
 * as a string, or anything else.
 */
const notAnOrdering = (entry: unknown): Error => {
  const expected =
    "symmetria: orderBy() expects ascending or descending expressions";

  if (entry && typeof entry === "object" && COLUMN_EXPRESSION in entry) {
    const description = readColumn(entry as SelectedColumn);
    const column =
      description.node.kind === "column"
        ? description.node.description.column.name
        : undefined;
    const written = column ?? "expression";

    return new Error(
      `${expected}: ${describedValue(description)} has no direction. Write ${written}.ascending or ${written}.descending (.asc and .desc are the same)${column ? `, or the object form, orderBy: { ${column}: "asc" }` : ""}`,
    );
  }

  if (typeof entry === "string" && /^[A-Za-z_$][\w$]*$/.test(entry)) {
    return new Error(
      `${expected}: "${entry}" is a string. Write orderBy: { ${entry}: "asc" }, or a callback, orderBy: ({ ${entry} }) => ${entry}.ascending`,
    );
  }

  return new Error(
    `${expected}, such as orderBy: ({ id }) => id.descending or orderBy: { id: "desc" }`,
  );
};

export const readOrdering = (
  ordering: Ordering | readonly Ordering[],
  bindings: SelectPlan["bindings"],
) => {
  const descriptions = (Array.isArray(ordering) ? ordering : [ordering]).map(
    (entry: Ordering) => {
      // A string or a number has no `in`: orderBy: "name" fails with the same words.
      if (
        !entry ||
        typeof entry !== "object" ||
        !(ORDERING_EXPRESSION in entry)
      ) {
        throw notAnOrdering(entry);
      }

      validateNode(entry[ORDERING_EXPRESSION].expression.node, bindings);

      return entry[ORDERING_EXPRESSION];
    },
  );

  if (!descriptions.length) {
    throw new Error("symmetria: orderBy() requires expressions");
  }

  return descriptions;
};

export const presentSelection: readonly ExpressionDescription[] = Object.freeze(
  [
    {
      outputName: "present",
      node: Object.freeze({ kind: "raw", parts: Object.freeze(["1"]) }),
    },
  ],
);
