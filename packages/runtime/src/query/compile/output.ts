/** Keep validated JSON null distinct from SQL NULL at the driver boundary. */
import { arrayCodec } from "../codecs";
import { jsonRowCodec } from "../codecs/json";
import type { ExpressionDescription as Field, ValueNode } from "../expressions";
import type {
  CommonTableExpression,
  MutationPlan,
  SelectPlan,
  TableBinding,
} from "../plan/types";
import { keyAlias } from "./state";

type Plan = SelectPlan | MutationPlan;
type Output = {
  plan: Plan;
  /** Additional source columns needed only when reading a nested object. */
  sources?: Map<SelectPlan | CommonTableExpression, SelectPlan>;
};

const outputs = new WeakMap<Plan, Output>();

/** A result built as json rather than as a comparable jsonb value. */
export const terminalJson = (query: SelectPlan): boolean =>
  !query.distinct &&
  !query.grouping.length &&
  !query.having.length &&
  !query.ordering.some(
    (ordering) =>
      ordering.expression.node.kind === "jsonRows" ||
      ordering.expression.node.kind === "jsonObject",
  );

/** An object used by DISTINCT must compare JSON numbers as numbers (1 = 1.00).
 * jsonb_set is strict: it returns [null] for a document null and SQL NULL
 * for a missing value. It also evaluates the original expression just once. */
const boxed = (field: Field): Field => {
  const { node, codec } = field;
  if (codec?.element?.storedJson && node.kind === "column") {
    // jsonb_build_object collapses SQL NULL elements to document nulls.
    // Keep their positions beside the native values, including arrays whose
    // first PostgreSQL subscript is not 1. Repeat only a column reference.
    const element = codec.element;
    return {
      outputName: field.outputName,
      node: {
        kind: "raw",
        composed: true,
        parts: [
          "jsonb_build_array(",
          node,
          ", array_positions(",
          node,
          ", NULL), array_lower(",
          node,
          ", 1))",
        ],
      },
      codec: {
        encode: codec.encode,
        decode: (value) => {
          const [items, missing, lower] = value as [
            unknown[] | null,
            number[],
            number,
          ];
          if (items === null) return null;
          const positions = new Set(missing);
          return items.map((item, i) =>
            positions.has(lower + i) ? null : element.decode(item),
          );
        },
      },
    };
  }
  if (!codec?.storedJson) return field;
  return {
    outputName: field.outputName,
    node: {
      kind: "raw",
      composed: true,
      parts: ["jsonb_set('[]'::jsonb, '{0}', ", field.node, ")"],
    },
    codec: {
      encode: codec.encode,
      decode: (value) => codec.decode((value as unknown[])[0]),
    },
  };
};

/**
 * Once jsonb_build_object has run in a CTE or derived table, a document
 * null and a missing field have the same JSON. Carry the original columns
 * alongside the object when needed for output. Only forward plain columns;
 * never evaluate an arbitrary expression twice or change DISTINCT's keys.
 */
const carry = (
  output: Output,
  binding: TableBinding,
  node: ValueNode,
): ValueNode | undefined => {
  const source = binding.derived ?? binding.cte?.query;
  if (
    !source ||
    binding.cte?.recursive ||
    source.distinct ||
    source.grouping.length ||
    source.having.length
  ) {
    return;
  }
  if (node.kind === "arrayIndex") {
    const value = carry(output, binding, node.value);
    return value && { ...node, value };
  }
  if (node.kind !== "column") {
    return;
  }
  const sources = (output.sources ??= new Map());
  const key = binding.cte ?? source;
  const current = sources.get(key) ?? source;
  let name = current.selection.find((field) => field.node === node)?.outputName;
  if (!name) {
    let index = current.selection.length;
    do {
      name = `__symmetria_json_${index++}`;
    } while (current.selection.some((f) => keyAlias(f.outputName) === name));
    sources.set(key, {
      ...source,
      selection: [...current.selection, { outputName: name, node }],
    });
  }
  return {
    kind: "column",
    description: {
      binding,
      column: { ...node.description.column, name, sqlName: keyAlias(name) },
    },
  };
};

const projected = (output: Output, field: Field): Field => {
  const { node } = field;
  if (node.kind === "column") {
    const { binding, column } = node.description;
    const original = binding.projection?.[column.name]?.node;
    if (original?.kind !== "jsonObject") {
      return field;
    }
    const replacements: Field[] = [];
    const selection = original.selection.map((item) => {
      if (!item.codec?.storedJson && !item.codec?.element?.storedJson) {
        return item;
      }
      const value = carry(output, binding, item.node);
      if (!value) return item;
      const replacement = boxed({ ...item, node: value });
      replacements.push(replacement);
      return replacement;
    });
    if (replacements.length) {
      return {
        outputName: field.outputName,
        node: {
          kind: "raw",
          composed: true,
          parts: [
            "(",
            node,
            " || ",
            { kind: "jsonObject", selection: replacements },
            ")",
          ],
        },
        codec: jsonRowCodec(selection),
      };
    }
  }
  if (
    node.kind === "jsonPath" &&
    (node.target?.codec?.storedJson || node.target?.codec?.element?.storedJson)
  ) {
    const target = node.target;
    const parent = node.value;
    const index =
      parent.kind === "jsonPath" && parent.target?.codec?.element?.storedJson;
    const object = index ? parent.value : parent;
    if (object.kind === "column") {
      const { binding, column } = object.description;
      if (binding.projection?.[column.name]?.node.kind === "jsonObject") {
        const value = carry(output, binding, target.node);
        if (value) {
          return { ...target, outputName: field.outputName, node: value };
        }
      }
    }
  }
  return field;
};

/** Build the transport expressions and their matching decoders together.
 * Clauses that compute, compare and order the values keep the original nodes. */
export const resultOutput = (plan: Plan): Output => {
  const cached = outputs.get(plan);
  if (cached) return cached;
  const output: Output = { plan };
  const visit = (
    fields: readonly Field[],
    query: Plan,
    container: "columns" | "object" | "comparable" = "columns",
  ): readonly Field[] => {
    const terminal =
      container !== "comparable" &&
      (query.kind !== "select" || terminalJson(query));
    const forward =
      container !== "comparable" &&
      query.kind === "select" &&
      !query.distinct &&
      !query.grouping.length &&
      !query.having.length;
    let result: Field[] | undefined;
    for (let i = 0; i < fields.length; i++) {
      const original = fields[i]!;
      let field =
        forward &&
        (original.node.kind === "jsonPath" || original.node.kind === "column")
          ? projected(output, original)
          : original;
      const { node, codec } = field;
      if (container !== "columns" && !terminal) {
        field = boxed(field);
      } else if (codec?.element?.storedJson) {
        field = {
          ...field,
          codec: {
            ...codec,
            decode: arrayCodec("jsonb", codec.element, true).decode,
          },
        };
      } else if (codec?.storedJson) {
        field = {
          ...field,
          codec: {
            ...codec,
            decode: (value) =>
              codec.decode(
                typeof value === "string" ? JSON.parse(value) : value,
              ),
          },
        };
      }
      if (node.kind === "jsonObject" || node.kind === "jsonRows") {
        const rows = node.kind === "jsonRows";
        const selected = rows ? node.query.selection : node.selection;
        // A comparable parent builds jsonb all the way down. An inner
        // DISTINCT with ordered fields must keep its exact projection.
        const selection = !rows
          ? visit(selected, query, terminal ? "object" : "comparable")
          : !terminal && node.query.distinct && node.query.ordering.length
            ? selected
            : visit(selected, node.query, terminal ? "columns" : "comparable");
        if (selection !== selected) {
          field = {
            ...field,
            node: rows
              ? { ...node, query: { ...node.query, selection } }
              : { ...node, selection },
            codec: jsonRowCodec(selection, rows && node.many),
          };
        }
      }
      if (field !== original) (result ??= fields.slice())[i] = field;
    }
    return result ?? fields;
  };
  const selection = visit(plan.selection, plan);
  if (selection !== plan.selection) output.plan = { ...plan, selection };
  outputs.set(plan, output);
  return output;
};
