import type { ProfiledRequest, SchemaSnapshot, TableSnapshot } from "symmetria";
import { quoteSql } from "./introspection/names";
import { objectName } from "./migrations/snapshot";

type Node = Record<string, unknown>;
const record = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);

export type IndexAdvice = {
  table: string;
  keys: string[];
  /** An example for .indexes(), only when the actual field names are known. */
  expression?: string;
  /** Estimates are per scan. Measured counts include repeated loops. */
  estimatedRows?: number;
  scanned?: number;
  passed?: number;
  loops?: number;
  sorted: boolean;
};

/** Match only plain column references. An expression, cast or ambiguous
 * qualifier is not a column on which we can suggest a btree. */
const identifier = /^(?:"((?:[^"]|"")+)"|([a-z_][a-z0-9_$]*))$/;
const unquote = (token: string) => {
  const match = identifier.exec(token);
  return match?.[1]?.replaceAll('""', '"') ?? match?.[2];
};

const column = (token: string, alias: string) => {
  const parts = token.split(".");
  if (parts.length === 2 && unquote(parts[0]!) === alias) {
    return unquote(parts[1]!);
  }
  return parts.length === 1 ? unquote(token) : undefined;
};

/**
 * A side of a comparison as a column. PostgreSQL prints a varchar column
 * there as `(slug)::text`, which is the column read as it is stored: a btree
 * on it serves the comparison. Of another type the same text is a real
 * conversion (`(id)::text`), which no index on the column serves, so
 * `varchar` says which columns may be read this way.
 */
const operand = (
  token: string,
  alias: string,
  varchar: (name: string) => boolean,
) => {
  const relabeled = /^\(?(.+)\)::text$/.exec(token);

  if (!relabeled) {
    return column(token, alias);
  }

  const name = column(relabeled[1]!, alias);

  return name !== undefined && varchar(name) ? name : undefined;
};

/** Simple conjunctions in PostgreSQL's own EXPLAIN notation, not arbitrary SQL. */
const equalities = (
  condition: unknown,
  alias: string,
  varchar: (name: string) => boolean,
): string[] => {
  if (typeof condition !== "string" || /\bOR\b/.test(condition)) return [];
  // Skip conjunctions inside a quoted literal or identifier, never treating
  // the text of a bound value as another condition.
  const quoted = condition.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g);
  if (quoted?.some((part) => part.includes(" AND "))) return [];
  const result: string[] = [];
  for (const part of condition.split(" AND ")) {
    const text = part.replace(/^\(+|\)+$/g, "");
    const match = /^(.*?) = (.+)$/.exec(text);
    if (!match) {
      const flag = column(text.replace(/^NOT /, ""), alias);
      if (flag && flag !== "true" && flag !== "false") result.push(flag);
      continue;
    }
    const left = operand(match[1]!, alias, varchar);
    const right = operand(match[2]!, alias, varchar);
    // A comparison to another column of this same row cannot bound a scan.
    const other = left ? match[2]! : match[1]!;
    const constant =
      /^(?:\$\d+|-?\d+(?:\.\d+)?|true|false|'(?:[^']|'')*')(?:::[\w ]+)?$/.test(
        other,
      );
    const external = other.split(".");
    const correlated =
      external.length === 2 &&
      unquote(external[0]!) &&
      unquote(external[0]!) !== alias &&
      unquote(external[1]!);
    const name = constant || correlated ? (left ?? right) : undefined;
    if (name) result.push(name);
  }
  return result;
};

type Key = { name: string; descending: boolean };
const covers = (table: TableSnapshot, keys: Key[], fixed: number) => {
  const equal = new Set(keys.slice(0, fixed).map((k) => k.name));
  const primary =
    table.primaryKey ??
    table.columns.filter((c) => c.primaryKey).map((c) => c.sqlName);
  // Once a unique key is fixed there is at most one row left to sort.
  if (
    (primary.length && primary.every((name) => equal.has(name))) ||
    table.columns.some((c) => c.unique && equal.has(c.sqlName))
  )
    return true;
  if (
    !fixed &&
    keys.length === 1 &&
    table.columns.some((c) => c.unique && c.sqlName === keys[0]!.name)
  )
    return true;
  if (
    !fixed &&
    keys.every(
      (key, i) =>
        key.name === primary[i] && key.descending === keys[0]!.descending,
    )
  )
    return true;
  return table.indexes?.some((index) => {
    if (index.method !== "btree" || index.where || index.opclasses)
      return false;
    if (
      index.unique &&
      index.keys.every((k) =>
        equal.has(unquote(k.replace(/ (ASC|DESC)$/, "")) ?? ""),
      )
    )
      return true;
    const prefix = new Set(
      index.keys.slice(0, fixed).map((key) => key.replace(/ (ASC|DESC)$/, "")),
    );
    if (!keys.slice(0, fixed).every((k) => prefix.has(quoteSql(k.name))))
      return false;
    // A btree can also be read backwards, reversing all sort keys together.
    return [false, true].some((backward) =>
      keys.slice(fixed).every((key, i) => {
        const expected =
          quoteSql(key.name) + (key.descending !== backward ? " DESC" : "");
        return index.keys[fixed + i]?.replace(/ ASC$/, "") === expected;
      }),
    );
  });
};

const field = (name: string) =>
  /^[a-zA-Z_$][\w$]*$/.test(name)
    ? `row.${name}`
    : `row[${JSON.stringify(name)}]`;

/** Suggest candidates from the scan immediately below a sort or a filtered scan.
 * A plan with just estimates never claims to have measured discarded rows. */
export const advisePlan = (
  input: unknown,
  schema?: SchemaSnapshot,
): IndexAdvice[] => {
  const plan =
    record(input) && "QUERY PLAN" in input ? input["QUERY PLAN"] : input;
  const entries = Array.isArray(plan) ? plan : [plan];
  const findings: IndexAdvice[] = [];
  const visit = (node: Node, order: unknown[] = [], limited = false) => {
    const type = node["Node Type"];
    const children = Array.isArray(node.Plans) ? node.Plans.filter(record) : [];
    const sort =
      (type === "Sort" || type === "Incremental Sort") &&
      Array.isArray(node["Sort Key"])
        ? node["Sort Key"]
        : [];
    for (const child of children)
      visit(child, children.length === 1 ? sort : [], type === "Limit");
    const table = node["Relation Name"];
    if (
      typeof table !== "string" ||
      ![
        "Seq Scan",
        "Index Scan",
        "Index Only Scan",
        "Bitmap Heap Scan",
      ].includes(String(type))
    )
      return;
    const declared = schema?.tables.find((t) => t.sqlName === table);
    if (schema && !declared) return;
    const alias = String(node.Alias ?? table);
    const varchar = (name: string) =>
      declared?.columns.some(
        (c) =>
          c.sqlName === name &&
          // Not an array of them: `(tags)::text = '{a}'` is a cast written
          // by hand, which a plain index on the column does not serve.
          /^(?:varchar|character varying)\b(?!.*\[\s*\]\s*$)/i.test(c.sqlType),
      ) ?? false;
    const filtered = equalities(node.Filter, alias, varchar);
    if (!order.length && !filtered.length) return;
    const names = new Set([
      ...equalities(node["Index Cond"], alias, varchar),
      ...equalities(node["Recheck Cond"], alias, varchar),
      ...filtered,
    ]);
    const keys: Key[] = Array.from(names, (name) => ({
      name,
      descending: false,
    }));
    // Prefer the foreign key to a low-selectivity boolean such as published.
    const flag = (key: Key) =>
      Number(
        declared?.columns.some(
          (c) => c.sqlName === key.name && c.sqlType === "boolean",
        ) ?? false,
      );
    keys.sort((a, b) => flag(a) - flag(b));
    // A LIMIT may already be consuming an ordered primary-key scan while
    // discarding many rows. Preserve that order after the new equality keys.
    if (
      limited &&
      names.size &&
      declared?.primaryKey &&
      node["Index Name"] === objectName(table, "pkey")
    ) {
      for (const name of declared.primaryKey) {
        if (!names.has(name))
          keys.push({
            name,
            descending: node["Scan Direction"] === "Backward",
          });
      }
    }
    for (const entry of order) {
      if (typeof entry !== "string") return;
      const name = column(entry.replace(/ (ASC|DESC)$/, ""), alias);
      if (!name) return;
      if (!keys.some((k) => k.name === name))
        keys.push({ name, descending: entry.endsWith(" DESC") });
    }
    if (
      !keys.length ||
      keys.length > 4 ||
      (declared && covers(declared, keys, names.size))
    )
      return;
    if (
      declared &&
      keys.some((k) => !declared.columns.some((c) => c.sqlName === k.name))
    )
      return;
    const loops = node["Actual Loops"];
    const actual = node["Actual Rows"];
    const removed = node["Rows Removed by Filter"] ?? 0;
    const finding: IndexAdvice = {
      table,
      sorted: order.length > 0,
      keys: keys.map((k) => quoteSql(k.name) + (k.descending ? " DESC" : "")),
    };
    if (
      typeof loops === "number" &&
      typeof actual === "number" &&
      typeof removed === "number"
    ) {
      if (!loops || (!order.length && !removed)) return;
      finding.loops = loops;
      finding.scanned = Math.round((actual + removed) * loops);
      finding.passed = Math.round(actual * loops);
    } else if (typeof node["Plan Rows"] === "number")
      finding.estimatedRows = node["Plan Rows"];
    if (declared) {
      const fields = keys.map(
        (k) =>
          field(declared.columns.find((c) => c.sqlName === k.name)!.name) +
          (k.descending ? ".descending" : ""),
      );
      finding.expression = `index(${fields.join(", ")})`;
    }
    findings.push(finding);
  };
  if (!entries.length)
    throw new Error("symmetria: expected an EXPLAIN (FORMAT JSON) plan");
  for (const entry of entries) {
    const root = record(entry)
      ? (entry.Plan ?? entry["QUERY PLAN"])
      : undefined;
    if (Array.isArray(root)) findings.push(...advisePlan(root, schema));
    else if (record(root) && typeof root["Node Type"] === "string") visit(root);
    else throw new Error("symmetria: expected an EXPLAIN (FORMAT JSON) plan");
  }
  return findings;
};

export const adviceLines = (findings: IndexAdvice[]) =>
  findings.flatMap((f) => [
    `Candidate on ${quoteSql(f.table)} (${f.keys.join(", ")})`,
    ...(f.expression ? [`  ${f.expression}`] : []),
    ...(f.scanned !== undefined
      ? [
          `  About ${f.scanned} rows visited across ${f.loops} scans; ${f.passed} passed the filter.`,
        ]
      : f.estimatedRows !== undefined
        ? [`  PostgreSQL estimates ${f.estimatedRows} matching rows per scan.`]
        : []),
    ...(f.sorted
      ? ["  Check if this index removes the separate sort."]
      : ["  Check if this index avoids filtering unrelated rows."]),
  ]);

/** Rank repeated statements by their total observed time in the driver. */
export const rankQueries = (requests: readonly ProfiledRequest[]) => {
  const bySQL = new Map<
    string,
    { id: number; calls: number; databaseMs: number; slowestMs: number }
  >();
  for (const request of requests) {
    for (const query of request.queries) {
      if (query.kind !== "select" || query.error) continue;
      const row = bySQL.get(query.sql) ?? {
        id: query.id,
        calls: 0,
        databaseMs: 0,
        slowestMs: 0,
      };
      row.calls++;
      row.databaseMs += query.databaseMs;
      if (query.databaseMs > row.slowestMs) {
        row.id = query.id;
        row.slowestMs = query.databaseMs;
      }
      bySQL.set(query.sql, row);
    }
  }
  return [...bySQL.values()].sort((a, b) => b.databaseMs - a.databaseMs);
};
