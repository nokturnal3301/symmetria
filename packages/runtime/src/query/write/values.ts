import { type TableBinding, DEFAULT_VALUE } from "../plan/types";
import {
  type ValueNode,
  jsonNullNode,
  valueNode,
  COLUMN_EXPRESSION,
} from "../expressions";
import { dataError, valueError, valueSubject } from "../codecs/deferred";
import { ValueError } from "../../errors";
import { freeze } from "../plan/freeze";
import {
  objectForScalar,
  operationObject,
  takesNoObject,
  written,
} from "../expressions/idioms";
import { timeWritten } from "../expressions/time";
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
    dataError(valueError(error));

    return valueNode(null);
  }
};

/**
 * `update({ where, data })`, `insert({ data })`: the argument object of
 * Prisma and the builders of Drizzle and Kysely, read here as the values of
 * the row. Undefined for any other unknown key.
 */
const foreignValues = (
  method: "insert" | "update",
  key: string,
): string | undefined =>
  key === "data" || key === "where" || key === "values" || key === "set"
    ? `symmetria: ${method}() is given "${key}", which is no column but another library's argument: ${
        method === "insert"
          ? "insert() takes the row itself, insert({ title: … }), or a list of rows"
          : "update() takes the new values first and the filter as an option, update({ title: … }, { where: { id: 1 } }), or byId(1).update({ title: … })"
      }`
    : undefined;

/**
 * `update({ author: 1 })`: a relation named where a write takes the table's
 * own columns. Undefined when the key is no relation of the table.
 */
const relationValue = (
  root: TableBinding,
  method: "insert" | "update",
  key: string,
  value: unknown,
): string | undefined => {
  const relation = root.table.relations.find((entry) => entry.name === key);

  if (!relation) {
    return undefined;
  }

  const column =
    relation.kind === "one" && !relation.reverse
      ? relation.foreignKey
      : undefined;

  return `symmetria: unknown column "${root.alias}.${key}": "${key}" is a relation, and ${method === "update" ? "an update" : "this write"} takes the table's own columns. ${
    column
      ? `Set its key column: ${column}: ${["number", "string", "bigint"].includes(typeof value) && written(value) !== "…" ? written(value) : 1}`
      : `Its rows are written through "${relation.target}"${method === "update" ? "" : ", or linked by a plain insert({ … }) with { connect }, { create } or { connectOrCreate }"}`
  }`;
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
      dataError(
        new ValueError(
          "symmetria: values must be an object",
          "invalid",
          root.table.name,
        ),
      );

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
        throw new Error(
          relationValue(root, insert ? "insert" : "update", name, value) ??
            foreignValues(insert ? "insert" : "update", name) ??
            `symmetria: unknown column "${root.alias}.${name}"`,
        );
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
          new ValueError(
            `symmetria: "${root.alias}.${name}" cannot be null`,
            "null",
            root.table.name,
            name,
          ),
        );
      }

      if (value === DEFAULT_VALUE && !column.default && column.notNull) {
        dataError(
          new ValueError(
            `symmetria: "${root.alias}.${name}" has no default`,
            "default",
            root.table.name,
            name,
          ),
        );
      }

      if (
        column.default?.kind === "sql" &&
        column.default.sql === "identity" &&
        value !== DEFAULT_VALUE
      ) {
        dataError(
          new ValueError(
            `symmetria: "${root.alias}.${name}" is generated always; use defaultValue`,
            "generated",
            root.table.name,
            name,
          ),
        );
      }

      if (
        typeof value === "object" &&
        value !== null &&
        !(COLUMN_EXPRESSION in value)
      ) {
        const codec = root.codecs[name];
        const subject = `"${root.alias}.${name}"`;

        // `{ increment: 1 }`: an update operation of another library, where
        // a column takes its new value.
        if (takesNoObject(column.sqlType, codec)) {
          const operation = operationObject(
            insert ? "insert" : "update",
            name,
            value,
            subject,
            root.table.name,
            column.sqlType,
            codec,
          );

          if (operation) {
            dataError(operation);
          }
        }

        // A text column would store an object as its JSON text without a word.
        if (
          !codec &&
          /^(?:text|varchar|character varying|char|character|bpchar)\b/.test(
            column.sqlType,
          ) &&
          !column.sqlType.endsWith("[]")
        ) {
          dataError(
            new ValueError(
              `symmetria: ${subject} is ${column.sqlType} and takes a string, received ${Array.isArray(value) ? "an array" : "an object"}`,
              "invalid",
              root.table.name,
              name,
            ),
          );
        }

        // So would a column of any other scalar type: a number, a uuid, an
        // enum. `{ … }` and `[ … ]` are values of JSON and array columns.
        const refused = objectForScalar(
          value,
          column.sqlType,
          codec,
          subject,
          root.table.name,
          name,
        );

        if (refused) {
          dataError(refused);
        }
      }

      // A value the column's codec rejects names the column.
      const outer = valueSubject([root.table.name, name]);
      let node: ValueNode | typeof DEFAULT_VALUE;

      try {
        node =
          value === DEFAULT_VALUE
            ? DEFAULT_VALUE
            : jsonNull
              ? jsonNullValue(root.codecs[name], column.sqlType)
              : // now() written into a timestamp column is the UTC time.
                (timeWritten(value, column, root.codecs[name]) ??
                valueNode(value, root.codecs[name]));
      } finally {
        valueSubject(outer);
      }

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
            new ValueError(
              `symmetria: missing required column "${root.alias}.${column.name}"`,
              "missing",
              root.table.name,
              column.name,
            ),
          );
        }
      }
    }

    if (!insert && !assigned) {
      dataError(
        new ValueError(
          "symmetria: update() requires at least one value",
          "empty",
          root.table.name,
        ),
      );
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
