import { type ValueNode, type PlaceholderNode } from "../../expressions";
import { jsonNullInner, type Analysis, isJsonNullText } from "./values";

/** Numbers for bindings, columns and prepared scopes in the keys of conditions. */
const identities = new WeakMap<object, number>();

let identified = 0;

export const identity = (object: object): number => {
  let id = identities.get(object);

  if (id === undefined) {
    identified += 1;
    id = identified;
    identities.set(object, id);
  }

  return id;
};

/**
 * A text only the same value has: a column of one binding, a JSON path into
 * one, or SQL around one (`NULLIF(…, 'null'::jsonb)`); undefined otherwise.
 */
export const operandKey = (node: ValueNode): string | undefined => {
  const cached = operandKeys.get(node);

  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const key = newOperandKey(node);

  operandKeys.set(node, key ?? null);

  return key;
};

/** Operand keys by node, found once. */
const operandKeys = new WeakMap<ValueNode, string | null>();

const newOperandKey = (node: ValueNode): string | undefined => {
  switch (node.kind) {
    case "column":
      return `c${identity(node.description.binding)}.${identity(node.description.column)}`;
    case "jsonPath": {
      const inner = operandKey(node.value);

      return inner === undefined
        ? undefined
        : `p${inner}\u0001${JSON.stringify(node.path)}\u0001${node.scalarType ?? ""}`;
    }
    case "raw": {
      const [open, inner, close] = node.parts;

      if (
        node.parts.length !== 3 ||
        typeof open !== "string" ||
        typeof close !== "string" ||
        typeof inner !== "object"
      ) {
        return undefined;
      }

      // JSON null read as NULL, in any of its spellings.
      const json = jsonNullInner(node);
      const key = operandKey(json ?? inner);

      return key === undefined
        ? undefined
        : json
          ? `N${key}`
          : `r${open}\u0001${key}\u0001${close}`;
    }
    default:
      return undefined;
  }
};

/** What a literal binds and the type it is cast to. */
export const literalKey = (
  value: unknown,
  cast: string | undefined,
): string | undefined => {
  switch (typeof value) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return `v${cast ?? ""}\u0001${typeof value}${value}`;
    case "object":
      if (value === null) {
        return `v${cast ?? ""}\u0001null`;
      }

      try {
        return `v${cast ?? ""}\u0001o${JSON.stringify(
          value,
          (_key, item: unknown) =>
            typeof item === "bigint" ? `${item}n` : item,
        )}`;
      } catch {
        return undefined;
      }
    default:
      return undefined;
  }
};

type Bound = Extract<ValueNode, { kind: "parameter" | "placeholder" }>;

/**
 * The literal or parameter a value binds: itself, or the one that
 * `NULLIF(…, 'null'::jsonb)` reads with JSON null as NULL.
 */
export const boundNode = (node: ValueNode): Bound | undefined => {
  const value = node.kind === "raw" ? jsonNullInner(node) : node;

  return value?.kind === "parameter" || value?.kind === "placeholder"
    ? value
    : undefined;
};

/** The type a literal or a parameter is cast to where it binds. */
export const castOf = (node: ValueNode): string | undefined => {
  const value = boundNode(node);

  return value?.kind === "parameter"
    ? value.cast
    : value?.kind === "placeholder"
      ? value.codec?.parameterCast
      : undefined;
};

/** A value not known before the statement runs. */
export const UNKNOWN = Symbol("unknown");

/**
 * The value of a literal, or of a parameter at this execution; JSON null
 * read through NULLIF() is null.
 */
export const literalValue = (node: ValueNode, analysis: Analysis): unknown => {
  if (node.kind === "parameter") {
    return node.value;
  }

  const value = boundNode(node);

  if (!value) {
    return UNKNOWN;
  }

  if (value !== node) {
    const inner = literalValue(value, analysis);

    return isJsonNullText(inner) ? null : inner;
  }

  const bound = analysis.bound?.(value as PlaceholderNode);

  return bound ? bound.value : UNKNOWN;
};

/**
 * A text only the same value has: a literal or a parameter by the value it
 * binds (a parameter of unknown value by itself), or an operand.
 */
export const valueKey = (
  node: ValueNode,
  analysis: Analysis,
): string | undefined => {
  const bound = boundNode(node);

  if (bound) {
    const value = literalValue(node, analysis);

    if (value !== UNKNOWN) {
      return literalKey(value, castOf(bound));
    }

    const { scope, name } = bound as PlaceholderNode;

    // Unknown, NULLIF() of a parameter is the parameter but for JSON null.
    return `$${identity(scope)}\u0001${name}${bound === node ? "" : "\u0001n"}`;
  }

  const key = operandKey(node);

  return key === undefined ? undefined : `@${key}`;
};
