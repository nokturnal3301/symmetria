/**
 * What a JOIN does to the rows it is joined to, as far as the schema proves
 * it: whether it can remove or multiply them, and whether anything reads the
 * table it brings in. The compiler uses the answers to leave a JOIN out or to
 * make it after the rows of a page are chosen; a JOIN it cannot prove
 * anything about stays where it was written.
 */
import { rowsVisible } from "../../schema/row-security";
import { templateText } from "../compile/aliases";
import type { PredicateDescription, ValueNode } from "../expressions";
import { freeze } from "./freeze";
import type {
  ColumnDescription,
  JoinDescription,
  SelectPlan,
  TableBinding,
} from "./types";

/**
 * Hand-written SQL and the sources around it.
 *
 * A sql`` template may name anything in its scope, in any spelling: a column
 * by its bare name (`rank`), a source by its alias, a whole row. Nothing here
 * reads a template's text to prove that it names less. So a statement that
 * holds a template anywhere (a field, `where`, `having`, `orderBy`,
 * `groupBy`, a JOIN's ON, a `$scope()` filter as it answers now, a condition
 * relation, `some()`/`none()`/`every()`, a nested query's own options, a
 * window, a computed field) is written as 4.2.2 wrote it wherever this
 * round's forms would move a source out of a template's scope or put one in:
 * its JOINs stay inside a page (`joinsFollowRows`), none is left out
 * (`withoutUnreadJoins`), relation aggregates are not grouped
 * (`sharedAggregates`), and a cursor page is one SELECT, not branches read
 * through a derived table (`branchColumns` in select/pagination.ts). The
 * compiler asks one question for the first three, `Compilation.handwritten`,
 * answered by the walk that already visits the whole statement; the form of
 * a cursor page is chosen before a statement is compiled, and its own walk
 * answers the same question there.
 *
 * One form existed in 4.2.2 already: the page cut first, which read its
 * table through a subquery listing the declared columns. It now lists the
 * ones that are read (`carriedColumns` in compile/select.ts), and for the
 * templates around it there is a search, `namedColumns`: a column whose
 * name a template holds is listed, and a template that holds the table's
 * own name, or a name that cannot be searched for, gets every column, as in
 * 4.2.2. Nothing that worked there reads a column the list can lack.
 */

/**
 * A name as it stands in SQL text, compared without case: PostgreSQL folds
 * an unquoted name, and a quote inside a quoted one is doubled.
 */
export const spelled = (name: string): string =>
  (name.includes('"') ? name.replaceAll('"', '""') : name).toLowerCase();

/** The text of sql`` templates as `namedColumns` searches it. */
export const searchable = (
  templates: readonly Extract<ValueNode, { kind: "raw" }>[],
): string => templates.map(templateText).join("\n").toLowerCase();

/**
 * Which columns of one source hand-written SQL may read. `text` is the
 * templates in whose scope the source stands (see `searchable`), `aliases`
 * the names the source goes by there, `names` its columns as `spelled`.
 * A flag per column: its name stands in the text, bare (`notes`), quoted or
 * in another case (`NOTES`). Undefined when the text may read any of them:
 * it holds a name of the source itself, as a qualifier (`"posts"."notes"`,
 * `posts.*`) or as the row (`to_jsonb(POSTS)`), or spells a name in Unicode
 * escapes (`U&"\0074itle"`), which no search finds.
 */
export const namedColumns = (
  text: string,
  aliases: readonly string[],
  names: readonly string[],
): readonly boolean[] | undefined =>
  text.includes('u&"') || aliases.some((alias) => text.includes(spelled(alias)))
    ? undefined
    : names.map((name) => text.includes(name));

/** What a part of a plan reads. */
export type Reads = {
  /** The sources read by a column, a `$scope()` filter or a nested plan. */
  readonly bindings: Set<TableBinding>;
  /** Hand-written SQL, which can name a source without a column of it. */
  readonly text: string[];
};

/** Fields that hold no SQL: schema metadata, result conversion, and the names a scope resolves. */
const SILENT: ReadonlySet<string> = new Set([
  "bindings",
  "codec",
  "codecs",
  "column",
  "failure",
  "projection",
  "table",
]);

const isBinding = (value: object): value is TableBinding =>
  "alias" in value && "table" in value && "codecs" in value;

const collect = (value: unknown, reads: Reads, seen: Set<object>): void => {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collect(item, reads, seen);
    }

    return;
  }

  if (isBinding(value)) {
    reads.bindings.add(value);
    collect(value.derived, reads, seen);
    collect(value.cte, reads, seen);

    return;
  }

  const node = value as { kind?: unknown; composed?: unknown; parts?: unknown };

  // Bound values are application data, whatever they look like.
  if (node.kind === "parameter" || node.kind === "placeholder") {
    return;
  }

  if (node.kind === "raw" && !node.composed && Array.isArray(node.parts)) {
    for (const part of node.parts) {
      if (typeof part === "string") {
        reads.text.push(part);
      }
    }
  }

  for (const field in value) {
    if (!SILENT.has(field)) {
      collect((value as Record<string, unknown>)[field], reads, seen);
    }
  }
};

/**
 * Everything the given parts of a plan read, nested plans included. The walk
 * follows every field rather than the node kinds it knows, so a kind added
 * later is read too.
 */
export const readsOf = (...parts: readonly unknown[]): Reads => {
  const reads: Reads = { bindings: new Set(), text: [] };

  collect(parts, reads, new Set());

  return reads;
};

/** Whether what was read includes the source, by a column or by its name in hand-written SQL. */
export const reads = (found: Reads, binding: TableBinding): boolean =>
  found.bindings.has(binding) ||
  found.text.some((text) => text.includes(binding.alias));

/** A table of the schema itself, not a derived table or a CTE. */
const stored = (binding: TableBinding): boolean =>
  !binding.derived && !binding.cte && !binding.cteReference;

/** The conditions a predicate requires all of. */
export const conjuncts = (
  predicate: PredicateDescription,
): readonly PredicateDescription[] =>
  predicate.kind === "group" && predicate.operator === "AND"
    ? predicate.predicates.flatMap(conjuncts)
    : [predicate];

type KeyEquality = {
  /** The joined table's column. */
  readonly key: ColumnDescription;
  /** The column of another source it equals. */
  readonly other: ColumnDescription;
};

/** `other.column = joined.key`, written either way round, between plain columns. */
const keyEquality = (
  predicate: PredicateDescription,
  joined: TableBinding,
): KeyEquality | undefined => {
  if (
    predicate.kind !== "comparison" ||
    predicate.operator !== "=" ||
    predicate.bareJson ||
    predicate.nullableParameter ||
    predicate.left.kind !== "column" ||
    predicate.right.kind !== "column"
  ) {
    return undefined;
  }

  const left = predicate.left.description;
  const right = predicate.right.description;

  return left.binding === joined && right.binding !== joined
    ? { key: left, other: right }
    : right.binding === joined && left.binding !== joined
      ? { key: right, other: left }
      : undefined;
};

/** Whether `column` is declared as a foreign key to `key`. */
export const referencesKey = (
  column: ColumnDescription,
  key: ColumnDescription,
): boolean => {
  const reference = column.column.references;

  return (
    !!reference &&
    stored(column.binding) &&
    stored(key.binding) &&
    reference.table === key.binding.table.sqlName &&
    reference.column === key.column.sqlName
  );
};

/** At most one row of the joined table has the key: it is unique by itself. */
const uniqueKey = ({ key, other }: KeyEquality): boolean => {
  const { table } = key.binding;

  return (
    stored(key.binding) &&
    (key.column.unique ||
      (key.column.primaryKey &&
        (table.primaryKey?.length ??
          table.columns.filter((column) => column.primaryKey).length) === 1) ||
      referencesKey(other, key))
  );
};

/**
 * An INNER JOIN of a relation on a required foreign key, and on nothing else:
 * the row it joins exists, because PostgreSQL enforces the key, and can be
 * read, because the schema says no row-level security policy hides it
 * (`rowSecurity: false`). It therefore matches exactly one row. A `$scope()`
 * on the joined table adds a condition, and the JOIN is then no proof of
 * anything. The row that holds the key must be a real one: the NULLs of an
 * outer join hold no key, and the JOIN would remove them.
 */
const joinsOneRow = (plan: SelectPlan, join: JoinDescription): boolean => {
  if (
    join.kind !== "INNER" ||
    !join.relation ||
    !join.condition ||
    !rowsVisible(join.binding.table)
  ) {
    return false;
  }

  const equality = keyEquality(join.condition, join.binding);

  if (
    !equality ||
    !equality.other.column.notNull ||
    !referencesKey(equality.other, equality.key) ||
    plan.joins.some((other) => other.kind === "RIGHT" || other.kind === "FULL")
  ) {
    return false;
  }

  const holder = equality.other.binding;

  return (
    holder === plan.root ||
    plan.joins.some(
      (other) =>
        other.binding === holder &&
        (other.kind === "INNER" || other.kind === "CROSS"),
    )
  );
};

/** A LEFT JOIN whose condition requires a key that at most one row has. */
const joinsAtMostOneRow = (join: JoinDescription): boolean =>
  join.kind === "LEFT" &&
  !!join.condition &&
  conjuncts(join.condition).some((condition) => {
    const equality = keyEquality(condition, join.binding);

    return !!equality && uniqueKey(equality);
  });

/**
 * Whether the JOIN returns each row it is joined to exactly once: a LEFT
 * JOIN to at most one row, whatever else its condition asks, or an INNER
 * JOIN to the one row a required foreign key points at.
 */
const keepsRows = (plan: SelectPlan, join: JoinDescription): boolean =>
  joinsAtMostOneRow(join) || joinsOneRow(plan, join);

/** Whether no JOIN of the plan removes or multiplies the rows of its root. */
export const joinsKeepRows = (plan: SelectPlan): boolean =>
  plan.joins.every((join) => keepsRows(plan, join));

const followed = new WeakMap<SelectPlan, boolean>();

/**
 * Whether every JOIN of the plan can be made after its rows are chosen: no
 * JOIN removes or multiplies them, and neither the filters nor the ordering
 * read a joined table. LIMIT and OFFSET can then cut the root's rows first,
 * and only the rows of the page are joined. The nodes of the plan say what
 * is read; of a statement with hand-written SQL they do not say enough, and
 * the compiler does not ask (see "Hand-written SQL" above).
 */
export const joinsFollowRows = (plan: SelectPlan): boolean => {
  if (!plan.joins.length) {
    return true;
  }

  let follow = followed.get(plan);

  if (follow === undefined) {
    follow = joinsKeepRows(plan);

    if (follow) {
      const chosen = readsOf(plan.predicates, plan.ordering);

      follow = !plan.joins.some((join) => reads(chosen, join.binding));
    }

    followed.set(plan, follow);
  }

  return follow;
};

const unread = new WeakMap<SelectPlan, SelectPlan>();

/**
 * The plan without the JOINs that nothing reads and that change no row:
 * `count()` of a list keeps the JOINs of its filters and drops those only
 * its fields read, and a many-to-many `count()` or `exists()` reads the link
 * table without the table behind it. Only relation JOINs of a schema
 * declared with `rowSecurity: false` are candidates; a LEFT JOIN among them
 * goes as well, so the JOIN it was reached through can go. A row lock names
 * the rows of every joined table, so a locking plan keeps its JOINs, and so
 * does every plan of a statement with hand-written SQL, for which the
 * compiler does not call this (see "Hand-written SQL" above).
 */
export const withoutUnreadJoins = (plan: SelectPlan): SelectPlan => {
  if (!plan.joins.length || plan.locking || plan.rootless) {
    return plan;
  }

  const existing = unread.get(plan);

  if (existing) {
    return existing;
  }

  const candidates = plan.joins.map(
    (join) =>
      !!join.relation &&
      !!join.condition &&
      rowsVisible(join.binding.table) &&
      (join.kind === "LEFT"
        ? conjuncts(join.condition).length === 1 && joinsAtMostOneRow(join)
        : joinsOneRow(plan, join)),
  );
  let pruned = plan;

  if (candidates.includes(true)) {
    const clauses = readsOf(
      plan.selection,
      plan.predicates,
      plan.grouping,
      plan.having,
      plan.ordering,
    );
    // A derived table joined LATERAL reads the sources before it.
    const conditions = plan.joins.map((join) =>
      readsOf(join.condition, join.binding.derived, join.binding.cte),
    );
    const removed = new Set<TableBinding>();
    let changed = true;

    // A JOIN that only a removed JOIN read can go too: `project.org.name`.
    while (changed) {
      changed = false;

      for (let position = plan.joins.length - 1; position >= 0; position--) {
        const { binding } = plan.joins[position]!;

        if (
          candidates[position] &&
          !removed.has(binding) &&
          !reads(clauses, binding) &&
          !plan.joins.some(
            (other, index) =>
              index !== position &&
              !removed.has(other.binding) &&
              reads(conditions[index]!, binding),
          )
        ) {
          removed.add(binding);
          changed = true;
        }
      }
    }

    if (removed.size) {
      pruned = freeze({
        ...plan,
        joins: freeze(plan.joins.filter((join) => !removed.has(join.binding))),
        bindings: freeze(
          Object.fromEntries(
            Object.entries(plan.bindings).filter(
              ([, binding]) => !removed.has(binding),
            ),
          ),
        ),
      });
    }
  }

  unread.set(plan, pruned);

  return pruned;
};
