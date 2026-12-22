import type { PredicateDescription, ValueNode } from "../expressions";
import {
  DEFAULT_VALUE,
  type MutationPlan,
  type SelectPlan,
  type TableBinding,
} from "../plan/types";
import { quoteIdentifier, type Compilation } from "./state";
import { selectSql } from "./select";
import { childNodes } from "../plan/traverse";
import { ReadableNames, templateText } from "./aliases";

/**
 * Collects common table expressions before rendering, visiting the plan in the
 * order the renderer emits text, so `commonTables` keeps the dependency
 * post-order that WITH requires and every CTE body is rendered exactly once.
 * The same walk gathers what readable source names are checked against: the
 * aliases and sql`` templates of the plan (see `aliases.ts`).
 */
export const collectCommonTables = (compilation: Compilation): void => {
  const { plan, commonTables, visiting, references } = compilation;
  // SQL names of the real tables the statement reads or writes.
  const tables = new Set<string>();
  // This walk already visits nested SELECTs, JOIN conditions and the current
  // $scope() predicates. Remember which plans must not be run a second time
  // by the nearest-neighbour fallback, including their nested expressions.
  let effects = 0;
  // A statement in reserved names (a page cursor's shape) gathers nothing.
  const naming = !compilation.reservedAliases;
  const aliases: string[] = [];
  let templates: string[] | undefined;
  // A source has a readable name to take.
  let named = false;

  const walkValue = (node: ValueNode): void => {
    if (node.kind === "raw") {
      if (!node.composed) {
        effects++;
      }

      if (node.template) {
        // Hand-written SQL may name any source in its scope: the statement
        // keeps the forms that leave every source where it was written.
        compilation.handwritten = true;

        if (naming) {
          (templates ??= []).push(templateText(node));
        }
      }
    }
    if (
      node.kind === "subquery" ||
      node.kind === "rowCount" ||
      node.kind === "jsonRows"
    ) {
      walkSelect(node.query);

      return;
    }

    // A condition interpolated into sql`` can hold subqueries of its own.
    if (node.kind === "condition") {
      walkPredicate(node.predicate);

      return;
    }

    childNodes(node).forEach(walkValue);
  };

  const walkPredicate = (description: PredicateDescription): void => {
    switch (description.kind) {
      case "group":
        description.predicates.forEach(walkPredicate);

        return;
      case "not":
      case "notTrue":
        walkPredicate(description.predicate);

        return;
      case "scope":
        // A shape-only compilation renders a marker instead of the filter.
        if (compilation.shapeOnly) {
          return;
        }

        walkPredicate(
          compilation.scopeValues?.get(description) ?? description.predicate,
        );

        return;
      case "nullCheck":
        walkValue(description.value);

        return;
      case "comparison":
        walkValue(description.left);
        walkValue(description.right);

        return;
      case "between":
        walkValue(description.value);
        walkValue(description.lower);
        walkValue(description.upper);

        return;
      case "has":
        if (!description.json) {
          walkValue(description.element);
          walkValue(description.value);
        } else {
          walkValue(description.value);
          walkValue(description.element);
        }

        return;
      case "search":
        walkValue(description.value);
        walkValue(description.query);

        return;
      case "exists":
        walkSelect(description.query);

        return;
      case "membership":
        if (Array.isArray(description.values) && !description.values.length) {
          return;
        }

        walkValue(description.value);

        if (Array.isArray(description.values)) {
          description.values.forEach(walkValue);
        } else {
          walkSelect(description.values as SelectPlan);
        }

        return;
    }
  };

  const walkBinding = (binding: TableBinding): void => {
    if (naming) {
      aliases.push(binding.alias);
      named ||= binding.readable !== undefined;
    }

    if (binding.cteReference) {
      references.set(binding.cteReference.identity, binding.cteReference.name);
    } else if (!binding.derived) {
      tables.add(binding.table.sqlName);
    }

    if (binding.cte) {
      const definition = binding.cte;
      const existing = commonTables.get(definition.name);

      if (existing && existing.identity !== definition.identity) {
        throw new Error(`symmetria: duplicate CTE name "${definition.name}"`);
      }

      if (!existing) {
        if (visiting.has(definition.identity)) {
          throw new Error("symmetria: cyclic CTE dependency; use recursive()");
        }

        visiting.add(definition.identity);
        // WITH lives outside both branches. Its body is rendered only once.
        const before = effects;
        walkSelect(
          compilation.outputSources?.get(definition) ?? definition.query,
        );

        if (definition.recursive) {
          walkSelect(definition.recursive);
        }
        effects = before;

        visiting.delete(definition.identity);
        commonTables.set(definition.name, definition);
      }
    }

    if (binding.derived) {
      walkSelect(
        compilation.outputSources?.get(binding.derived) ?? binding.derived,
      );
    }
  };

  const walkSelect = (query: SelectPlan): void => {
    const before = effects;
    if (query.locking) {
      effects++;
    }
    if (!query.selection.length) {
      // A table awaited as it is says so itself (see `bareSource`).
      if (query.failure) {
        throw query.failure.error;
      }

      throw new Error(
        "symmetria: select fields in a shape before compiling or executing a query",
      );
    }

    query.selection.forEach((expression) => walkValue(expression.node));

    walkBinding(query.root);

    for (const join of query.joins) {
      walkBinding(join.binding);

      if (join.condition) {
        walkPredicate(join.condition);
      }
    }

    query.predicates.forEach(walkPredicate);
    query.grouping.forEach((expression) => walkValue(expression.node));
    query.having.forEach(walkPredicate);
    query.ordering.forEach((ordering) => walkValue(ordering.expression.node));
    if (
      effects !== before &&
      query.limit !== undefined &&
      query.ordering.length
    ) {
      (compilation.singleScan ??= new Set()).add(query);
    }
  };

  const walkMutation = (query: MutationPlan): void => {
    walkBinding(query.root);

    const walkAssignments = (
      values: Readonly<Record<string, ValueNode | typeof DEFAULT_VALUE>>,
    ) => {
      for (const value of Object.values(values)) {
        if (value !== DEFAULT_VALUE) {
          walkValue(value);
        }
      }
    };

    if (query.kind === "insert") {
      if (!query.atomicValues) {
        for (const column of query.root.table.columns) {
          for (const values of query.values) {
            const value = values[column.name];

            if (value !== undefined && value !== DEFAULT_VALUE) {
              walkValue(value);
            }
          }
        }
      }

      if (query.conflict?.action === "update") {
        walkAssignments(query.conflict.values);

        // The `doUpdate(values, { where })` condition, rendered after SET.
        if (query.conflict.condition) {
          walkPredicate(query.conflict.condition);
        }
      }
    } else if (query.kind === "update") {
      walkAssignments(query.values[0]!);
    }

    query.predicates.forEach(walkPredicate);
    query.checks?.forEach(walkPredicate);
    query.selection.forEach((expression) => walkValue(expression.node));
  };

  if (plan.kind === "select") {
    walkSelect(plan);
  } else {
    walkMutation(plan);
  }

  for (const [identity, name] of references) {
    if (commonTables.get(name)?.identity !== identity) {
      throw new Error(
        `symmetria: recursive reference "${name}" escaped its CTE`,
      );
    }
  }

  // WITH names shadow tables everywhere in the statement.
  for (const name of commonTables.keys()) {
    if (tables.has(name)) {
      throw new Error(
        `symmetria: CTE "${name}" has the SQL name of a table in this statement and would hide it; choose another CTE name`,
      );
    }
  }

  if (naming && named) {
    compilation.readable = ReadableNames.of(aliases, commonTables, templates);
  }
};

/** Renders `WITH …` for the collected CTEs; their parameters are numbered first. */
export const withClause = (compilation: Compilation): string => {
  const definitions = [...compilation.commonTables.values()];
  const rendered = definitions.map((definition) => {
    const anchor = selectSql(
      compilation,
      compilation.outputSources?.get(definition) ?? definition.query,
      {},
    );
    const body = definition.recursive
      ? compilation.renderer.recursiveUnion(
          anchor,
          selectSql(compilation, definition.recursive, {}),
          { unionAll: !!definition.unionAll },
        )
      : anchor;

    return `${quoteIdentifier(definition.name)} AS ${definition.materialized === undefined ? "" : definition.materialized ? "MATERIALIZED " : "NOT MATERIALIZED "}(${body})`;
  });

  return `WITH ${definitions.some((definition) => definition.recursive) ? "RECURSIVE " : ""}${rendered.join(",\n")}\n`;
};
