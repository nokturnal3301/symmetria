/** JOIN construction: relation JOINs, explicit sources and the local join helpers of a shape. */
import { freeze } from "../plan/freeze";
import { derivedBinding } from "../plan/derived";
import { pathPredicates } from "../plan/occurrence";
import type { PredicateList } from "./types";
import {
  COLUMN_EXPRESSION,
  predicate,
  readColumn,
  presentPredicates,
  readPredicate,
  type Predicate,
  type PredicateDescription,
  type SelectedColumn,
  type ValueNode,
} from "../expressions";
import {
  TABLE_SOURCE,
  numberedAlias,
  sourceName,
  type JoinDescription,
  type SelectPlan,
  type TableBinding,
  type TableSource,
} from "../plan/types";
import type { shapeExpressions } from "./projections";
import { primaryKeyColumns, type ColumnSnapshot } from "../../schema/assembly";
import {
  createScope,
  initialPlan,
  presentSelection,
  validatePredicate,
} from "./scope";
import { columnsOnly } from "./suggest";
import {
  pauseCollecting,
  resumeCollecting,
  startCollecting,
  stopCollecting,
  unusedConditions,
  type BuiltConditions,
} from "../expressions/core";
import {
  CONDITION,
  conditionRelations,
  declaredConditions,
} from "../../schema/conditions";
import {
  coversScope,
  type QueryContext,
  type ScopedSource,
  type TableRegistry,
} from "./registry";
import {
  RELATION_SOURCE,
  type JoinReference,
  type RelationReference,
  type RuntimeScope,
} from "./types";

/**
 * Check the joins against the outer row, once per matching parent. Reading
 * the parent again in an IN subquery would see its old values if an UPDATE
 * or DELETE waits on another writer and PostgreSQL rechecks the filter.
 */
export const joinedFilter = (plan: SelectPlan): PredicateDescription => {
  const first = plan.joins[0]!;
  // An inner join can start the FROM list, with its ON condition in WHERE.
  // A left join needs one input row even when there are no matching children.
  const left = first.kind === "LEFT";
  const root = left
    ? derivedBinding(
        freeze({
          ...initialPlan(freeze({ ...plan.root })),
          selection: presentSelection,
          rootless: true,
        }),
        "__symmetria_target",
      )
    : first.binding;
  const joins = left ? plan.joins : freeze(plan.joins.slice(1));
  return freeze({
    kind: "exists",
    negated: false,
    query: freeze({
      ...initialPlan(root),
      joins,
      selection: presentSelection,
      predicates:
        !left && first.condition
          ? freeze([first.condition, ...plan.predicates])
          : plan.predicates,
    }),
  });
};

export const columnNode = (
  binding: TableBinding,
  name: string,
  sqlName = false,
): ValueNode => {
  const column = binding.table.columns.find(
    (candidate) => (sqlName ? candidate.sqlName : candidate.name) === name,
  );

  if (!column) {
    throw new Error(
      `symmetria: unknown join column "${sourceName(binding)}.${name}"`,
    );
  }

  return freeze({
    kind: "column",
    description: freeze({ binding, column }),
  });
};

/**
 * A one() condition relation can match several rows. It resolves to the first
 * match by the target's primary key, so a JOIN never multiplies source rows
 * and a nested object never meets a second row. Each key column equals a
 * scalar subquery over the matches, which PostgreSQL can still hash-join.
 */
const firstMatch = (
  registry: TableRegistry,
  source: TableBinding,
  relationName: string,
  target: TableBinding,
  condition: (target: TableBinding) => PredicateDescription,
): PredicateDescription => {
  const keys = primaryKeyColumns(target.table);

  if (!keys.length) {
    throw new Error(
      `symmetria: relation "${source.table.name}.${relationName}" is one() and resolves to the first match by the primary key of "${target.table.name}", which has none; declare a primary key or use many()`,
    );
  }

  const candidate = registry.bindingFor(
    target.table.name,
    target.alias,
    target.readable,
  );
  const key = (column: ColumnSnapshot) =>
    freeze({
      outputName: column.name,
      node: columnNode(candidate, column.name),
    });
  const matches: SelectPlan = freeze({
    ...initialPlan(candidate),
    predicates: freeze([
      condition(candidate),
      ...registry.scopePredicates(candidate),
    ]),
    ordering: freeze(
      keys.map((column) =>
        freeze({ expression: key(column), direction: "ASC" as const }),
      ),
    ),
    limit: 1,
  });
  const comparisons = keys.map(
    (column): PredicateDescription =>
      freeze({
        kind: "comparison",
        left: columnNode(target, column.name),
        operator: "=",
        right: freeze({
          kind: "subquery",
          query: freeze({ ...matches, selection: freeze([key(column)]) }),
        }),
      }),
  );

  return comparisons.length === 1
    ? comparisons[0]!
    : freeze({
        kind: "group",
        operator: "AND",
        predicates: freeze(comparisons),
      });
};

/**
 * The inverse of a one() condition relation agrees with firstMatch(): a row
 * of the declaring table belongs to `owner` only when no other match the
 * scope admits sorts before `owner` by primary key. PostgreSQL can hash such
 * an anti-join, where a subquery would run once per row. A missing owner (a
 * LEFT JOIN's NULLs) has no rows, whatever the condition says.
 */
const firstMatchOwner = (
  registry: TableRegistry,
  declaring: TableBinding,
  relationName: string,
  owner: TableBinding,
  condition: (owner: TableBinding) => PredicateDescription,
): readonly PredicateDescription[] => {
  const keys = primaryKeyColumns(owner.table);

  if (!keys.length) {
    throw new Error(
      `symmetria: relation "${declaring.table.name}.${relationName}" is one() and resolves to the first match by the primary key of "${owner.table.name}", which has none; declare a primary key or use many()`,
    );
  }

  const candidate = registry.bindingFor(
    owner.table.name,
    owner.alias,
    owner.readable,
  );
  const compared = (
    column: ColumnSnapshot,
    operator: "<" | "=",
  ): PredicateDescription =>
    freeze({
      kind: "comparison",
      left: columnNode(candidate, column.name),
      operator,
      right: columnNode(owner, column.name),
    });
  // The candidate's key sorts before the owner's: (a, b) < (a', b').
  const before = keys.slice(0, -1).reduceRight<PredicateDescription>(
    (later, column) =>
      freeze({
        kind: "group",
        operator: "OR",
        predicates: freeze([
          compared(column, "<"),
          freeze({
            kind: "group",
            operator: "AND",
            predicates: freeze([compared(column, "="), later]),
          }),
        ]),
      }),
    compared(keys.at(-1)!, "<"),
  );

  return [
    freeze({
      kind: "nullCheck",
      value: columnNode(owner, keys[0]!.name),
      negated: true,
    }),
    freeze({
      kind: "exists",
      negated: true,
      query: freeze({
        ...initialPlan(candidate),
        predicates: freeze([
          condition(candidate),
          ...registry.scopePredicates(candidate),
          before,
        ]),
        selection: presentSelection,
      }),
    }),
  ];
};

const relationNameSets = new WeakMap<
  TableRegistry["snapshot"],
  ReadonlySet<string>
>();

/** Every relation name of the schema: a generated junction alias avoids them all. */
const schemaRelationNames = (registry: TableRegistry): ReadonlySet<string> => {
  let names = relationNameSets.get(registry.snapshot);

  if (!names) {
    names = new Set(
      registry.snapshot.tables.flatMap((table) =>
        table.relations.map((relation) => relation.name),
      ),
    );
    relationNameSets.set(registry.snapshot, names);
  }

  return names;
};

export const joinRelation = (
  registry: TableRegistry,
  state: SelectPlan,
  kind: "LEFT" | "INNER",
  from: string,
  relationName: string,
  alias: string,
  outerAliases: readonly string[] = [],
  /** What a statement calls the target when `alias` is a reserved name. */
  readable?: string,
): SelectPlan => {
  if (
    state.joins.some((join) => join.binding.alias === alias) ||
    Object.hasOwn(state.bindings, alias)
  ) {
    throw new Error(`symmetria: duplicate query alias "${alias}"`);
  }

  const source = state.bindings[from];

  if (!source) {
    throw new Error(`symmetria: unknown query alias "${from}"`);
  }

  const relation = source.table.relations.find(
    (candidate) => candidate.name === relationName,
  );

  if (!relation) {
    throw new Error(
      `symmetria: unknown relation "${sourceName(source)}.${relationName}"`,
    );
  }

  const target = registry.bindingFor(relation.target, alias, readable);
  const joins = [...state.joins];

  const equals = (left: ValueNode, right: ValueNode): PredicateDescription =>
    freeze({ kind: "comparison", left, operator: "=", right });

  const addJoin = (
    binding: TableBinding,
    comparison: PredicateDescription,
  ): void => {
    const scope = registry.scopePredicates(binding);

    joins.push(
      freeze({
        kind,
        binding,
        ...(binding === target
          ? { relation: freeze({ from: source, name: relationName }) }
          : {}),
        condition: scope.length
          ? freeze({
              kind: "group",
              operator: "AND",
              predicates: freeze([comparison, ...scope]),
            })
          : comparison,
      }),
    );
  };

  const reference = (
    foreignKey: ValueNode,
    binding: TableBinding,
  ): ValueNode => {
    if (
      foreignKey.kind !== "column" ||
      !foreignKey.description.column.references
    ) {
      throw new Error("symmetria: missing foreign key metadata");
    }

    return columnNode(
      binding,
      foreignKey.description.column.references.column,
      true,
    );
  };

  if (relation.kind === "condition") {
    // The declaring table's callbacks run again with this query's bindings, so
    // the predicate refers to the real source and target aliases.
    const declaredCondition = (
      targetBinding: TableBinding,
      sourceBinding: TableBinding = source,
    ): PredicateDescription => {
      const declaring =
        relation.reverse === true ? targetBinding : sourceBinding;
      const other = relation.reverse === true ? sourceBinding : targetBinding;
      const name =
        relation.reverse === true ? relation.inverseOf : relation.name;
      const scope = createScope({
        [declaring.alias]: declaring,
        [other.alias]: other,
      });
      const strict = (binding: TableBinding) =>
        columnsOnly(
          binding.table,
          scope[binding.alias]!,
          "relations() predicates",
        );
      // The declaration runs wherever the relation is first read, which
      // may be inside a filter callback: what it builds is its own.
      const collecting = pauseCollecting();
      let declared: ReturnType<typeof declaredConditions>;

      try {
        declared = declaredConditions(
          conditionRelations.get(declaring.table) ?? [],
          strict(declaring),
          declaring.table.name,
        );
      } finally {
        resumeCollecting(collecting);
      }

      const entry = declared[name];

      if (!entry) {
        throw new Error(
          `symmetria: condition relation "${declaring.table.name}.${name}" is not declared by relations()`,
        );
      }

      const outer = startCollecting();
      let built: BuiltConditions;
      let result: Predicate;

      try {
        result = entry[CONDITION].predicate(strict(other));
      } finally {
        built = stopCollecting(outer);
      }

      const callback = `relation "${declaring.table.name}.${name}"`;

      if (!result) {
        unusedConditions(built, callback, result, entry[CONDITION].predicate);
      }

      const condition = readPredicate(result);

      unusedConditions(built, callback, result, entry[CONDITION].predicate);

      try {
        validatePredicate(condition, {
          [sourceBinding.alias]: sourceBinding,
          [targetBinding.alias]: targetBinding,
        });
      } catch (error) {
        throw new Error(
          `symmetria: relation "${declaring.table.name}.${name}" may only compare columns of "${sourceBinding.table.name}" and "${targetBinding.table.name}" (${(error as Error).message.replace(/^symmetria: /, "")})`,
        );
      }

      return condition;
    };
    // The inverse of a one(): a row of this table lists the rows whose first
    // match it is, as the forward relation resolves them.
    const forward =
      relation.reverse === true
        ? target.table.relations.find(
            (candidate) =>
              candidate.kind === "condition" &&
              candidate.reverse !== true &&
              candidate.name === relation.inverseOf,
          )
        : undefined;
    const ownedOne =
      forward?.kind === "condition" && !forward.many ? forward.name : undefined;

    addJoin(
      target,
      ownedOne !== undefined
        ? freeze({
            kind: "group",
            operator: "AND",
            predicates: freeze([
              declaredCondition(target),
              ...firstMatchOwner(
                registry,
                target,
                ownedOne,
                source,
                (candidate) => declaredCondition(target, candidate),
              ),
            ]),
          })
        : relation.many
          ? declaredCondition(target)
          : firstMatch(
              registry,
              source,
              relationName,
              target,
              declaredCondition,
            ),
    );
  } else if (relation.kind === "through") {
    const relationNames = schemaRelationNames(registry);
    const reserved = (name: string): boolean =>
      name === alias ||
      outerAliases.includes(name) ||
      Object.hasOwn(state.bindings, name) ||
      joins.some((join) => join.binding.alias === name) ||
      relationNames.has(name);
    let junctionNumber = 0;

    while (reserved(`__symmetria_junction_${junctionNumber}`)) {
      junctionNumber += 1;
    }

    // A statement calls the junction by its table's own name where it can.
    const junction = registry.bindingFor(
      relation.junction,
      `__symmetria_junction_${junctionNumber}`,
      registry.tablesByName.get(relation.junction)?.sqlName,
    );
    const sourceForeignKey = columnNode(junction, relation.sourceForeignKey);
    const targetForeignKey = columnNode(junction, relation.targetForeignKey);
    const linked = equals(
      reference(sourceForeignKey, source),
      sourceForeignKey,
    );

    // Two LEFT JOINs keep a link whose target the scope hides, as a row of
    // NULLs; the link joins only when its target is one the scope admits.
    if (kind === "LEFT" && registry.scopePredicates(target).length) {
      let scopedNumber = junctionNumber;

      while (reserved(`__symmetria_scoped_${scopedNumber}`)) {
        scopedNumber += 1;
      }

      const admitted = registry.bindingFor(
        target.table.name,
        `__symmetria_scoped_${scopedNumber}`,
      );

      addJoin(
        junction,
        freeze({
          kind: "group",
          operator: "AND",
          predicates: freeze([
            linked,
            freeze({
              kind: "exists",
              negated: false,
              query: freeze({
                ...initialPlan(admitted),
                predicates: freeze([
                  equals(
                    targetForeignKey,
                    reference(targetForeignKey, admitted),
                  ),
                  ...registry.scopePredicates(admitted),
                ]),
                selection: presentSelection,
              }),
            }),
          ]),
        }),
      );
    } else {
      addJoin(junction, linked);
    }

    addJoin(
      target,
      equals(targetForeignKey, reference(targetForeignKey, target)),
    );
  } else if (relation.reverse === true) {
    const foreignKey = columnNode(target, relation.foreignKey);
    addJoin(target, equals(reference(foreignKey, source), foreignKey));
  } else {
    const foreignKey = columnNode(source, relation.foreignKey);
    addJoin(target, equals(foreignKey, reference(foreignKey, target)));
  }

  return freeze({
    ...state,
    joins: freeze(joins),
    bindings: freeze({ ...state.bindings, [alias]: target }),
  });
};

/** A filtered to-one path keeps its parent, even for a required foreign key.
 * The nested plan already contains the key comparison and the target scope. */
export const joinFilteredPath = (
  context: QueryContext,
  query: SelectPlan,
  alias: string,
  /** What a statement calls the path; none when the caller chose `alias`. */
  readable?: string,
): SelectPlan => {
  const state = context.plan;
  if (
    Object.hasOwn(state.bindings, alias) ||
    state.joins.some((join) => join.binding.alias === alias)
  ) {
    throw new Error(`symmetria: duplicate query alias "${alias}"`);
  }

  const binding = freeze({ ...query.root, alias, readable });
  const on = pathPredicates(
    query.joins.length ? query.predicates.slice(0, 1) : query.predicates,
    query.root,
    binding,
    context.bindings(),
  );
  // A filter that joins another table must keep those joins local. The
  // relation identifies at most one row, so testing its existence suffices.
  const predicates = query.joins.length
    ? freeze([
        ...on,
        freeze({
          kind: "exists" as const,
          query: freeze({ ...query, selection: presentSelection }),
          negated: false,
        }),
      ])
    : on;
  // Do not register this as the ordinary relation: post.editor.name must
  // still read the unfiltered editor, regardless of projection order.
  const join: JoinDescription = freeze({
    kind: "LEFT",
    binding,
    condition: freeze({ kind: "group", operator: "AND", predicates }),
  });
  return freeze({
    ...state,
    bindings: freeze({ ...state.bindings, [alias]: binding }),
    joins: freeze([...state.joins, join]),
  });
};

/**
 * The `$scope()` filters of a joined table: this query's for that table and
 * those of the database the source came from (`tenant.users` joined into a
 * `db.posts` query, or a narrower `$scope()` of it), each once. A derived
 * table or CTE carries its source's filters inside.
 */
const sourceScope = (
  registry: TableRegistry,
  source: ScopedSource,
  binding: TableBinding,
): readonly PredicateDescription[] => {
  const name = binding.table.name;
  const outer = Object.hasOwn(registry.scopes, name)
    ? registry.scopes[name]
    : undefined;
  const own =
    source.registry &&
    !binding.derived &&
    !binding.cteReference &&
    Object.hasOwn(source.registry.scopes, name)
      ? source.registry.scopes[name]
      : undefined;

  if (!own || (outer && coversScope(outer, own))) {
    return registry.scopePredicates(binding);
  }

  const ownPredicates = source.registry!.scopePredicates(binding);

  return !outer || coversScope(own, outer)
    ? ownPredicates
    : [...registry.scopePredicates(binding), ...ownPredicates];
};

const joinSource = (
  registry: TableRegistry,
  state: SelectPlan,
  kind: "LEFT" | "INNER" | "CROSS" | "FULL",
  input: TableSource<Record<string, unknown>, string>,
  condition?: (scope: RuntimeScope) => Predicate,
  context?: QueryContext,
  occurrence?: TableBinding,
): SelectPlan => {
  if (input[TABLE_SOURCE].schema !== registry.snapshot) {
    throw new Error("symmetria: cannot join a table from another schema");
  }

  const source = occurrence ?? input[TABLE_SOURCE].binding;

  if (
    Object.hasOwn(state.bindings, source.alias) ||
    state.joins.some((join) => join.binding.alias === source.alias)
  ) {
    throw new Error(`symmetria: duplicate query alias "${source.alias}"`);
  }

  if (kind !== "CROSS" && !condition) {
    throw new Error("symmetria: an explicit join requires an ON callback");
  }

  const binding = freeze({ ...source });
  const scope = sourceScope(
    registry,
    input[TABLE_SOURCE] as ScopedSource,
    binding,
  );
  const joinCondition = condition
    ? readPredicate(
        condition(createScope({ ...state.bindings, [binding.alias]: binding })),
      )
    : undefined;
  // Reading an outer relation path inside ON can add dependency joins.
  const current = context?.plan ?? state;

  if (
    Object.hasOwn(current.bindings, source.alias) ||
    current.joins.some((join) => join.binding.alias === source.alias)
  ) {
    throw new Error(`symmetria: duplicate query alias "${source.alias}"`);
  }

  const bindings = freeze({
    ...current.bindings,
    [binding.alias]: binding,
  });
  const description: JoinDescription = freeze({
    kind,
    binding,
    ...(joinCondition
      ? {
          condition: scope.length
            ? freeze({
                kind: "group" as const,
                operator: "AND" as const,
                predicates: freeze([joinCondition, ...scope]),
              })
            : joinCondition,
        }
      : {}),
  });

  return freeze({
    ...current,
    bindings,
    joins: freeze([...current.joins, description]),
    predicates:
      joinCondition || !scope.length
        ? current.predicates
        : freeze([...current.predicates, ...scope]),
  });
};

export type ShapeCallback = (
  columns: RuntimeScope[string],
  tools: typeof shapeExpressions & {
    join: LocalJoin;
    innerJoin: LocalJoin;
    leftJoin: LocalJoin;
    crossJoin: LocalJoin;
    whereNotNull: (column: SelectedColumn) => SelectedColumn;
  },
) => Record<string, unknown>;

export type LocalJoinInput =
  | JoinReference
  | TableSource<Record<string, unknown>, string>;
export type ShapePredicate = Predicate | PredicateList;
type LocalJoin = (
  input: LocalJoinInput,
  condition?: (columns: RuntimeScope[string]) => ShapePredicate,
) => RuntimeScope[string];

/** Reads one predicate or a list; falsy entries (`undefined`, `null`, `false`, `""`, `0`) are skipped. */
export const readShapePredicates = (
  value: ShapePredicate,
): readonly PredicateDescription[] =>
  presentPredicates(Array.isArray(value) ? value : [value]);

const joinReference = (
  context: QueryContext,
  input: JoinReference,
): RelationReference[typeof RELATION_SOURCE] => {
  if (!input || (typeof input !== "object" && typeof input !== "function")) {
    throw new Error(
      "symmetria: JOIN requires a foreign-key column or an unfiltered relation",
    );
  }

  if (COLUMN_EXPRESSION in input) {
    const node = readColumn(input).node;

    if (node.kind !== "column" || !node.description.column.references) {
      throw new Error(
        "symmetria: JOIN requires a foreign-key column or an unfiltered relation",
      );
    }

    const { binding, column } = node.description;
    const relation = binding.table.relations.find(
      (relation) =>
        relation.kind === "one" &&
        !relation.reverse &&
        relation.foreignKey === column.name,
    );

    if (context.plan.bindings[binding.alias] !== binding || !relation) {
      throw new Error(
        "symmetria: JOIN foreign-key column belongs to another query scope",
      );
    }

    return {
      from: binding.alias,
      relation: relation.name,
      target: relation.target,
      alias: relation.name,
      owner: binding,
      nullable:
        !column.notNull ||
        context.plan.joins.some(
          (join) => join.binding === binding && join.kind === "LEFT",
        ),
    };
  }

  const relation = input?.[RELATION_SOURCE];

  if (!relation || context.plan.bindings[relation.from] !== relation.owner) {
    throw new Error(
      "symmetria: JOIN expects an unfiltered relation from its query scope",
    );
  }

  return relation;
};

const joinAlias = (
  context: QueryContext,
  preferred: string,
  explicit = false,
): string => {
  let alias = preferred;
  let ordinal = 2;

  while (
    Object.hasOwn(context.plan.bindings, alias) ||
    context.plan.joins.some((join) => join.binding.alias === alias) ||
    context.reservedAliases.has(alias)
  ) {
    if (explicit) {
      throw new Error(`symmetria: duplicate query alias "${preferred}"`);
    }

    alias = numberedAlias(preferred, ordinal++);
  }

  return alias;
};

/** The tool `search()` joins its ranked lists with; not part of the public shape tools. */
export const FULL_JOIN = Symbol("symmetria.query.fullJoin");

/** A relation is joined LEFT or INNER; a full join takes an explicit source. */
const relationKind = (kind: "LEFT" | "INNER" | "FULL"): "LEFT" | "INNER" => {
  if (kind === "FULL") {
    throw new Error("symmetria: a full join requires a table source");
  }

  return kind;
};

export const localJoin = (
  context: QueryContext,
  kind: "LEFT" | "INNER" | "AUTO" | "CROSS" | "FULL",
  input: LocalJoinInput,
  condition?: (columns: RuntimeScope[string]) => ShapePredicate,
): RuntimeScope[string] => {
  if (!input || (typeof input !== "object" && typeof input !== "function")) {
    throw new Error(
      "symmetria: local JOIN expects a foreign-key column, relation or table source",
    );
  }

  if (TABLE_SOURCE in input) {
    if (kind === "AUTO" || (kind === "CROSS" && condition)) {
      throw new Error(
        "symmetria: join() requires a relation; crossJoin() accepts a source without ON",
      );
    }

    const source = input[TABLE_SOURCE].binding;

    if (!condition && (kind !== "CROSS" || source.explicitAlias)) {
      const matches = context.plan.joins.filter((join) =>
        source.explicitAlias
          ? join.binding.alias === source.alias
          : join.binding.table === source.table &&
            join.binding.derived === source.derived &&
            join.binding.cteReference?.identity ===
              source.cteReference?.identity,
      );

      if (matches.length === 1) {
        return context.columns(matches[0]!.binding);
      }

      if (matches.length > 1) {
        throw new Error(
          `symmetria: "${source.alias}" is joined more than once; name the JOIN with .as() to refer to it`,
        );
      }
    }

    const alias = joinAlias(context, source.alias, source.explicitAlias);
    context.reservedAliases.add(alias);

    try {
      context.plan = joinSource(
        context.registry,
        context.plan,
        kind,
        input,
        condition
          ? (scope) => {
              const outer = startCollecting();
              let built: BuiltConditions;
              let result: ShapePredicate;

              try {
                result = condition(scope[alias]!);
              } finally {
                built = stopCollecting(outer);
              }

              const predicates = readShapePredicates(result);

              unusedConditions(
                built,
                "the ON callback of a join",
                result,
                condition,
              );

              return predicate({ kind: "group", operator: "AND", predicates });
            }
          : undefined,
        context,
        freeze({ ...source, alias }),
      );
    } finally {
      context.reservedAliases.delete(alias);
    }

    return context.columns(context.plan.bindings[alias]!);
  }

  const relation = joinReference(context, input);

  if (condition) {
    throw new Error(
      "symmetria: inferred JOIN sources do not take an ON callback",
    );
  }

  // The relation's own row is not the row of a CROSS JOIN, so the two never
  // stand in for each other.
  const sameRelation = (join: JoinDescription) =>
    join.relation?.from === relation.owner &&
    join.relation.name === relation.relation &&
    (join.kind === "CROSS") === (kind === "CROSS");

  if (relation.explicitAlias) {
    const existing = context.plan.joins.find(
      (join) => join.binding.alias === relation.alias && sameRelation(join),
    );

    if (existing) {
      return context.columns(existing.binding);
    }
  }

  const resolved =
    kind === "AUTO"
      ? relation.nullable ||
        Object.hasOwn(context.registry.scopes, relation.target)
        ? "LEFT"
        : "INNER"
      : kind === "CROSS"
        ? "CROSS"
        : relationKind(kind);

  // As with a table source: an option callback reaches the JOIN the
  // projection made (or a path made) of the same relation and kind.
  if (context.options && !relation.explicitAlias && kind !== "CROSS") {
    const matches = context.plan.joins.filter(
      (join) => sameRelation(join) && join.kind === resolved,
    );

    if (matches.length === 1) {
      return context.columns(matches[0]!.binding);
    }

    if (matches.length > 1) {
      throw new Error(
        `symmetria: "${relation.relation}" is joined more than once; name the JOIN with .as() to refer to it`,
      );
    }
  }

  const alias = joinAlias(context, relation.alias, relation.explicitAlias);

  if (kind === "CROSS") {
    const joined = joinSource(context.registry, context.plan, kind, {
      [TABLE_SOURCE]: {
        binding: context.registry.bindingFor(relation.target, alias),
        schema: context.registry.snapshot,
      },
    });
    const last = joined.joins.at(-1)!;

    context.plan = freeze({
      ...joined,
      joins: freeze([
        ...joined.joins.slice(0, -1),
        freeze({
          ...last,
          relation: freeze({
            from: relation.owner,
            name: relation.relation,
          }),
        }),
      ]),
    });

    return context.columns(context.plan.bindings[alias]!);
  }

  context.plan = joinRelation(
    context.registry,
    context.plan,
    resolved as "LEFT" | "INNER",
    relation.from,
    relation.relation,
    alias,
    Object.keys(context.bindings()),
  );

  return context.columns(context.plan.bindings[alias]!);
};
