/**
 * Constraint-level drift: compares CHECK, UNIQUE, PRIMARY KEY and FOREIGN KEY definitions between the catalog
 * and the expected snapshot.
 */
import type { CatalogConstraint } from "./catalog";
import type { DriftFinding, DriftOptions } from "./drift";
import { expressionsMatch } from "./drift-expressions";
import { objectName, type MigrationTable } from "./snapshot";

/**
 * What drift says of a key the database has as a temporal one (PRIMARY KEY
 * or UNIQUE … WITHOUT OVERLAPS, PostgreSQL 18) where the schema declares the
 * plain key over the same columns, which is all it can declare. An
 * `unmanaged` entry for the constraint accounts for it.
 */
export const TEMPORAL_KEY_NOTE =
  "the database has a temporal key (WITHOUT OVERLAPS) where the schema declares a plain one, which is all it can declare; `symmetria pull` lists the key in the module's `unmanaged` export, and with that entry in the config drift accepts it";

export const constraintDrift = async (
  table: MigrationTable,
  catalog: CatalogConstraint[],
  options: DriftOptions,
): Promise<DriftFinding[]> => {
  const findings: DriftFinding[] = [];
  const constraints: {
    name: string;
    kind: string;
    columns?: string[];
    reference?: {
      table: string;
      column: string;
      onDelete: string;
      onUpdate?: string;
    };
    expression?: string;
  }[] = [
    ...(table.primaryKey.length
      ? [
          {
            name: objectName(table.name, "pkey"),
            kind: "p",
            columns: table.primaryKey,
          },
        ]
      : []),
    ...table.columns.flatMap((column) => [
      ...(column.unique
        ? [
            {
              name: objectName(table.name, column.name, "key"),
              kind: "u",
              columns: [column.name],
            },
          ]
        : []),
      ...(column.references
        ? [
            {
              name: objectName(table.name, column.name, "fkey"),
              kind: "f",
              columns: [column.name],
              reference: column.references,
            },
          ]
        : []),
    ]),
    ...(table.checks ?? []).map((check) => ({
      name: check.sqlName,
      kind: "c",
      expression: check.expression,
    })),
  ];
  const liveConstraints = catalog.filter(
    (constraint) => constraint.table_name === table.name,
  );
  const actions: Record<string, string> = {
    "no action": "a",
    restrict: "r",
    cascade: "c",
    "set null": "n",
    "set default": "d",
  };

  for (const constraint of constraints) {
    const live = liveConstraints.find(
      (entry) => entry.name === constraint.name,
    );

    if (!live) {
      findings.push({
        kind: "missing-constraint",
        table: table.name,
        expected: constraint.name,
      });
      continue;
    }

    if (!live.validated) {
      findings.push({
        kind: "invalid-constraint",
        table: table.name,
        actual: constraint.name,
      });
    }

    const mismatch = findings.length;

    if (
      live.kind !== constraint.kind ||
      live.deferrable ||
      live.initially_deferred ||
      (constraint.kind === "c" && live.no_inherit) ||
      live.nulls_not_distinct ||
      (constraint.columns &&
        JSON.stringify(constraint.columns) !== JSON.stringify(live.columns)) ||
      (constraint.reference &&
        (live.reference_table !== constraint.reference.table ||
          live.reference_schema !== null ||
          JSON.stringify(live.reference_columns) !==
            JSON.stringify([constraint.reference.column]) ||
          live.on_delete !== actions[constraint.reference.onDelete] ||
          live.on_update !==
            actions[constraint.reference.onUpdate ?? "no action"] ||
          live.match !== "s")) ||
      (constraint.expression &&
        (!live.expression ||
          !(await expressionsMatch(
            [constraint.expression],
            [live.expression],
            table.name,
            options,
          ))))
    ) {
      findings.push({
        kind: "constraint-mismatch",
        table: table.name,
        expected: constraint.name,
        actual: live.definition,
      });
    }

    // The same columns, and a rule the schema does not declare.
    if (live.period && findings.length === mismatch) {
      findings.push({
        kind: "constraint-mismatch",
        table: table.name,
        expected: constraint.name,
        actual: live.definition,
        note: TEMPORAL_KEY_NOTE,
      });
    }
  }

  for (const constraint of liveConstraints) {
    if (!constraints.some((entry) => entry.name === constraint.name)) {
      findings.push({
        kind: "extra-constraint",
        table: table.name,
        actual: constraint.name,
      });
    }
  }

  return findings;
};
