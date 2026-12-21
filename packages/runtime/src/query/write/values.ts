import { type TableBinding, DEFAULT_VALUE } from "../plan/types";
import {
  type ValueNode,
  jsonNullNode,
  valueNode,
  COLUMN_EXPRESSION,
} from "../expressions";
import { dataError } from "../codecs/deferred";
import { freeze } from "../plan/freeze";
import { embeddingColumns } from "../../schema/search-columns";
import type { RuntimeScope } from "../select/types";

/** A JS null stored as JSON null; a jsonb(schema) that rejects null makes it a data error. */
const jsonNullValue = (
  codec: TableBinding["codecs"][string] | undefined,
  sqlType: string,
): ValueNode => {
  try {
    return jsonNullNode(codec, sqlType);
  } catch (error) {
    dataError(error);

    return valueNode(null);
  }
};

export const mutationValues = (root: TableBinding) => {
  // Captured by the initial immutable plan; conflict assignments are walked separately.
  let atomicValues = true;
  const columnsByName = new Map(
    root.table.columns.map((column) => [column.name, column]),
  );
  const requiredColumns = root.table.columns.filter(
    (column) => column.notNull && !column.default,
  );

  const readValues = (
    values: Record<string, unknown>,
    insert = false,
    excluded?: RuntimeScope[string],
  ): Readonly<Record<string, ValueNode | typeof DEFAULT_VALUE>> => {
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      dataError(new Error("symmetria: values must be an object"));

      return freeze(Object.create(null));
    }

    // undefined means omitted, as for query options; unknown keys still fail.
    const result: Record<string, ValueNode | typeof DEFAULT_VALUE> =
      Object.create(null);
    let assigned = 0;

    for (const name of Object.keys(values)) {
      const value = values[name];
      const column = columnsByName.get(name);

      if (!column) {
        throw new Error(`symmetria: unknown column "${root.alias}.${name}"`);
      }

      if (value === undefined) {
        continue;
      }

      // A non-nullable json/jsonb column stores null as the JSON value null.
      const jsonNull =
        value === null &&
        column.notNull &&
        (column.sqlType === "jsonb" || column.sqlType === "json");

      // Errors about the values themselves fail the write when it runs.
      if (value === null && column.notNull && !jsonNull) {
        dataError(
          new Error(`symmetria: "${root.alias}.${name}" cannot be null`),
        );
      }

      if (value === DEFAULT_VALUE && !column.default && column.notNull) {
        dataError(
          new Error(`symmetria: "${root.alias}.${name}" has no default`),
        );
      }

      if (
        column.default?.kind === "sql" &&
        column.default.sql === "identity" &&
        value !== DEFAULT_VALUE
      ) {
        dataError(
          new Error(
            `symmetria: "${root.alias}.${name}" is generated always; use defaultValue`,
          ),
        );
      }

      // A text column would store an object as its JSON text without a word.
      if (
        typeof value === "object" &&
        value !== null &&
        !root.codecs[name] &&
        !(COLUMN_EXPRESSION in value) &&
        /^(?:text|varchar|character varying|char|character|bpchar)\b/.test(
          column.sqlType,
        ) &&
        !column.sqlType.endsWith("[]")
      ) {
        dataError(
          new Error(
            `symmetria: "${root.alias}.${name}" is ${column.sqlType} and takes a string, received ${Array.isArray(value) ? "an array" : "an object"}`,
          ),
        );
      }

      const node =
        value === DEFAULT_VALUE
          ? DEFAULT_VALUE
          : jsonNull
            ? jsonNullValue(root.codecs[name], column.sqlType)
            : valueNode(value, root.codecs[name]);

      if (
        node !== DEFAULT_VALUE &&
        node.kind !== "parameter" &&
        node.kind !== "placeholder" &&
        node.kind !== "column"
      ) {
        atomicValues = false;
      }

      result[name] = node;
      assigned += 1;
    }

    if (insert) {
      for (const column of requiredColumns) {
        // Own keys only: a column named "constructor" is not Object's.
        if (!Object.hasOwn(result, column.name)) {
          dataError(
            new Error(
              `symmetria: missing required column "${root.alias}.${column.name}"`,
            ),
          );
        }
      }
    }

    if (!insert && !assigned) {
      dataError(new Error("symmetria: update() requires at least one value"));
    }

    if (!insert) {
      // New text under an old embedding would be found by what it used to say.
      for (const { column, sources } of embeddingColumns.get(root.table) ??
        []) {
        if (result[column] !== undefined) {
          continue;
        }
        // Both doUpdate("title") and a callback that copies excluded.title
        // can reuse the incoming vector if they copy every source directly.
        if (
          excluded &&
          sources.every(
            (source) =>
              result[source] !== undefined &&
              result[source] === excluded[source]![COLUMN_EXPRESSION].node,
          )
        ) {
          result[column] = excluded[column]![COLUMN_EXPRESSION].node;
        } else if (
          sources.some((source) => {
            const value = result[source];
            if (value === undefined || value === DEFAULT_VALUE) {
              return value === DEFAULT_VALUE;
            }
            // SET key = existing.key keeps the source, unlike excluded.key.
            return (
              value.kind !== "column" ||
              value.description.binding !== root ||
              value.description.column.name !== source
            );
          })
        ) {
          result[column] = valueNode(null, root.codecs[column]);
        }
      }
    }

    return freeze(result);
  };

  return { readValues, atomic: () => atomicValues };
};
