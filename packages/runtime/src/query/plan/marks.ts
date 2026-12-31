import type { ValueNode } from "../expressions";

/**
 * The nodes of a `dateTrunc()` that names no zone of its own: it cuts a
 * timestamp of either type, and its result has the type of its argument.
 */
export const truncations = new WeakSet<ValueNode>();

/**
 * The nodes of a `dateTrunc()` with a time zone of its own: a `timestamptz`
 * at the start of the unit in that zone, the same moment in any session.
 */
export const zonedTruncations = new WeakSet<ValueNode>();

/**
 * A copy of a node, as one made for another occurrence of its source (a CTE
 * read twice, a subquery placed in a statement), is what the original was.
 */
export const carryMarks = <Node extends ValueNode>(
  original: ValueNode,
  copy: Node,
): Node => {
  if (truncations.has(original)) {
    truncations.add(copy);
  }

  if (zonedTruncations.has(original)) {
    zonedTruncations.add(copy);
  }

  return copy;
};
