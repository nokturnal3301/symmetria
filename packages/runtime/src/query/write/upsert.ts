import { type MutationPlan, type SelectPlan } from "../plan/types";
import { type mutationValues } from "./values";
import { uniqueColumnIndexes } from "../../schema/assembly";
import { freeze } from "../plan/freeze";
import { type RuntimeScope, createScope } from "../select";
import { rejectDuplicateKeys } from "./conflict-keys";
import { type Predicate, readPredicate, and } from "../expressions";
import { type PredicateList } from "../select/types";
import { validatePredicate } from "../select/scope";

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

  return freeze({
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

      // The plan's scope checks also guard the conflicting row.
      return build(
        derive(() => {
          rejectDuplicateKeys(root, columns, state.values);

          const condition = where
            ? (() => {
                const result = ownOccurrences(
                  () => ({ ...bindings, excluded }),
                  () =>
                    (
                      where as (
                        row: RuntimeScope[string],
                        excluded: RuntimeScope[string],
                      ) => Predicate | PredicateList
                    )(conflictScope[root.alias]!, conflictScope.excluded!),
                );
                const description = readPredicate(
                  Array.isArray(result)
                    ? and(...(result as PredicateList))
                    : (result as Predicate),
                );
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
                  ? Object.fromEntries(
                      [values, ...names].map((name) => [
                        name,
                        conflictScope.excluded![name],
                      ]),
                    )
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
              ),
            }),
          });
        }),
      );
    },
  });
};
