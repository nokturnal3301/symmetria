import type { ExpressionDescription, ValueNode } from "../expressions";
import { sameExpression } from "./equivalence";
import type { OrderingDescription, SelectPlan } from "./types";

const DISTANCES = new Set(["<->", "<=>", "<#>", "<+>"]);

// PostgreSQL can inline a derived table or CTE, turning ORDER BY its alias
// back into an index scan. Follow only projections of the value itself.
export const projectedNode = (node: ValueNode): ValueNode => {
  if (node.kind === "column") {
    const { binding, column } = node.description;
    const field = binding.projection?.[column.name];

    if (field) {
      return projectedNode(field.node);
    }
  }

  return node;
};

export const isDistance = (value: ValueNode): boolean => {
  const node = projectedNode(value);

  return node.kind === "binary" && DISTANCES.has(node.operator);
};

export const byDistance = ({ expression }: OrderingDescription) =>
  isDistance(expression.node);

// PostgreSQL can use an approximate index for the first key of an incremental
// sort even without LIMIT. Adding zero preserves the distance but forces an
// exact sort for full reads and cursor pages.
export const exactDistance = (
  expression: ExpressionDescription,
): ExpressionDescription => ({
  ...expression,
  node: {
    kind: "raw",
    parts: ["(", expression.node, " + 0)"],
    composed: true,
    delimited: true,
    sqlType: "double precision",
  },
});

export const exactDistanceOrder = (plan: SelectPlan): SelectPlan => {
  if (!plan.ordering.some(byDistance)) {
    return plan;
  }

  return {
    ...plan,
    ordering: plan.ordering.map((key) =>
      byDistance(key)
        ? { ...key, expression: exactDistance(key.expression) }
        : key,
    ),
    // DISTINCT requires the same expression in SELECT and ORDER BY. Other
    // queries also benefit from computing a selected distance only once.
    selection: plan.selection.map((field) =>
      plan.ordering.some(
        (key) =>
          byDistance(key) && sameExpression(field.node, key.expression.node),
      )
        ? exactDistance(field)
        : field,
    ),
  };
};
