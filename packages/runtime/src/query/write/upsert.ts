import { type MutationPlan, type SelectPlan } from "../plan/types";
import { type mutationValues } from "./values";
import { uniqueColumnIndexes, type TableSnapshot } from "../../schema/assembly";
import { embeddingColumns } from "../../schema/search-columns";
import { freeze } from "../plan/freeze";
import { type RuntimeScope, createScope } from "../select";
import { rejectDuplicateKeys } from "./conflict-keys";
import { type Predicate, readPredicate, and } from "../expressions";
import {
  startCollecting,
  stopCollecting,
  unusedConditions,
  type BuiltConditions,
} from "../expressions/core";
import {
  FOREIGN_CONFLICT_METHODS,
  foreignMethods,
} from "../expressions/idioms";
import { type PredicateList } from "../select/types";
import { validatePredicate } from "../select/scope";

/** A key's name (`by: "identity"`, as by.identity) stands for its columns. */
export const upsertKey = (
  table: TableSnapshot,
  uniqueKeys: ReadonlyMap<string, readonly string[]>,
  by: unknown,
): readonly unknown[] =>
  Array.isArray(by)
    ? by.slice()
    : typeof by === "string" &&
        !table.columns.some((column) => column.name === by)
      ? (uniqueKeys.get(by) ?? [by])
      : [by];

/** Infer the conflict update before the model fills in vectors. A complete
 * replacement includes the vector even if only some rows supply it. */
export const upsertFields = (
  table: TableSnapshot,
  by: readonly unknown[],
  row: Record<string, unknown>,
): string[] => {
  const fields = Object.keys(row).filter(
    (name) => row[name] !== undefined && !by.includes(name),
  );
  for (const { column, sources } of embeddingColumns.get(table) ?? []) {
    if (
      !fields.includes(column) &&
      sources.every((name) => fields.includes(name))
    ) {
      fields.push(column);
    }
  }
  return fields;
};

/** What follows `.onConflict(…)` in other libraries; see `FOREIGN_CONFLICT_METHODS`. */
const foreignConflict = foreignMethods(
  Object.prototype,
  () => "onConflict()",
  FOREIGN_CONFLICT_METHODS,
);

export const conflictActions = (
  names: string[],
  state: MutationPlan,
  build: (state: MutationPlan) => object,
  derive: (next: () => MutationPlan) => MutationPlan,
  readValues: ReturnType<typeof mutationValues>["readValues"],
  ownOccurrences: <T>(
    local: () => SelectPlan["bindings"],
    callback: () => T,
  ) => T,
) => {
  const { kind, root, bindings } = state;
  if (kind !== "insert") {
    throw new Error("symmetria: ON CONFLICT is only available for INSERT");
  }

  // Kysely's `onConflict((oc) => oc.column("email").doNothing())` and
  // Drizzle's `{ target, set }`.
  if (names.some((name) => typeof name !== "string")) {
    throw new Error(
      `symmetria: onConflict() takes the columns of the conflict key, or the name of a unique key, as strings: .onConflict("email").doNothing() or .onConflict("email").doUpdate({ name: "New" }); ${typeof names[0] === "function" ? "a callback" : "an object of options"} is another library's form. upsert(row, { by: "email" }) inserts or overwrites in one call`,
    );
  }

  // A single name that is no column may be a unique index, as by.<name> names it.
  const index =
    names.length === 1 &&
    !root.table.columns.some((column) => column.name === names[0])
      ? uniqueColumnIndexes(root.table).find(
          (definition) => definition.name === names[0],
        )
      : undefined;
  const columns = index
    ? index.columns
    : names.map((name) => {
        const column = root.table.columns.find(
          (column) => column.name === name,
        );

        if (!column) {
          throw new Error(
            `symmetria: unknown conflict column "${name}"; the target is columns or the name of a unique key`,
          );
        }

        return column;
      });

  if (new Set(names).size !== names.length) {
    throw new Error("symmetria: duplicate conflict columns");
  }

  // The columns are not checked against the keys the schema declares:
  // PostgreSQL takes the target for any unique index of the table that fits
  // it, also one the schema does not declare (a key written with a
  // collation, a constraint added by hand), and answers 42P10 when none does.

  return freeze({
    // Inherited, never own: `merge()`, `ignore()`, `doUpdateSet()`.
    __proto__: foreignConflict,
    doNothing: () =>
      build(
        freeze({
          ...state,
          conflict: freeze({
            columns: freeze(columns),
            action: "nothing",
            values: freeze({}),
          }),
        }),
      ),
    doUpdate: (
      values:
        | string
        | Record<string, unknown>
        | ((
            row: RuntimeScope[string],
            excluded: RuntimeScope[string],
          ) => Record<string, unknown>),
      ...rest: unknown[]
    ) => {
      if (!columns.length) {
        throw new Error("symmetria: DO UPDATE requires conflict columns");
      }

      // `doUpdate(values, { where })` vs `doUpdate("name", "active")`.
      const conditional =
        typeof values !== "string" &&
        rest.length === 1 &&
        rest[0] !== null &&
        typeof rest[0] === "object";
      const names = conditional ? [] : (rest as string[]);
      const where = conditional
        ? (rest[0] as { where?: unknown }).where
        : undefined;

      if (
        conditional &&
        (typeof where !== "function" ||
          Object.keys(rest[0] as object).some((key) => key !== "where"))
      ) {
        throw new Error(
          "symmetria: doUpdate() options accept a where callback only",
        );
      }

      if (
        typeof values === "string"
          ? new Set([values, ...names]).size !== names.length + 1
          : names.some((name) => typeof name !== "string") ||
            (names.length > 0 && !conditional)
      ) {
        throw new Error(
          "symmetria: doUpdate() requires distinct column names or a single values object/callback",
        );
      }

      if (root.alias === "excluded") {
        throw new Error(
          "symmetria: the table alias 'excluded' conflicts with PostgreSQL's upsert row",
        );
      }

      const excluded = freeze({ ...root, alias: "excluded" });
      const conflictScope = createScope({ ...bindings, excluded });

      const overwrite = (first: string) =>
        Object.fromEntries(
          [first, ...names].map((name) => [
            name,
            conflictScope.excluded![name],
          ]),
        );

      // The plan's scope checks also guard the conflicting row.
      return build(
        derive(() => {
          rejectDuplicateKeys(root, columns, state.values);

          const condition = where
            ? (() => {
                let built: BuiltConditions = null;
                const result = ownOccurrences(
                  () => ({ ...bindings, excluded }),
                  () => {
                    const outer = startCollecting();

                    try {
                      return (
                        where as (
                          row: RuntimeScope[string],
                          excluded: RuntimeScope[string],
                        ) => Predicate | PredicateList
                      )(conflictScope[root.alias]!, conflictScope.excluded!);
                    } finally {
                      built = stopCollecting(outer);
                    }
                  },
                );
                if (!result) {
                  unusedConditions(built, "doUpdate() where", result, where);
                }

                const description = readPredicate(
                  Array.isArray(result)
                    ? and(...(result as PredicateList))
                    : (result as Predicate),
                );

                unusedConditions(built, "doUpdate() where", result, where);
                validatePredicate(description, {
                  ...bindings,
                  excluded,
                });

                return description;
              })()
            : undefined;

          return freeze({
            ...state,
            conflict: freeze({
              columns: freeze(columns),
              action: "update" as const,
              excluded,
              ...(condition ? { condition } : {}),
              values: readValues(
                typeof values === "string"
                  ? overwrite(values)
                  : typeof values === "function"
                    ? ownOccurrences(
                        () => ({ ...bindings, excluded }),
                        () =>
                          values(
                            conflictScope[root.alias]!,
                            conflictScope.excluded!,
                          ),
                      )
                    : values,
                false,
                conflictScope.excluded,
              ),
            }),
          });
        }),
      );
    },
  });
};
