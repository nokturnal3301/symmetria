/**
 * Renders a pulled schema as TypeScript source in the keyed-callback schema() form,
 * importing only the builders it uses and marking approximations with `// pull:`.
 * A foreign key is `one(users)` or `maybe(users)` on the table that holds it
 * and a slot (`posts: many`) on the table it points to.
 */
import { sqlKey, type Casing } from "symmetria";
import { commentText } from "../migrations/snapshot";
import {
  escapeTemplate,
  MODULE_HELPERS,
  quoteString,
  RUNTIME_IMPORTS,
  SEARCH_IMPORTS,
  VECTOR_IMPORTS,
  type ModuleHelper,
} from "./names";
import type {
  ColumnType,
  IndexKeySource,
  PulledColumn,
  PulledCondition,
  PulledIndex,
  PulledMember,
  PulledReference,
  PulledSchema,
  PulledSearch,
  PulledTable,
} from "./model";

export type RenderOptions = {
  /** Name of the exported schema constant (default: appSchema). */
  readonly exportName?: string;
  /** Module specifier for the runtime import (default: symmetria). */
  readonly module?: string;
  /** Comment lines placed at the top of the file. */
  readonly header?: readonly string[];
  /** Module specifier for the pgvector entry (default: `${module}/vector`). */
  readonly vectorModule?: string;
  /** Module specifier for the search entry (default: `${module}/search`). */
  readonly searchModule?: string;
};

/**
 * The customType() option that names the type whose values a column has (a
 * domain's base type); the runtime reads and writes the values as that type's
 * builder does.
 */
export const CUSTOM_TYPE_BASE_OPTION = "base";

/** The declaration of each helper a module may hold; their names are listed in MODULE_HELPERS. */
const HELPER_SOURCE: Readonly<Record<ModuleHelper, string>> = {
  passthrough: `/** Driver-native values for types without a builder; replace with real codecs when convenient. */
const passthrough = <Value>() => ({
  encode: (value: Value): unknown => value,
  decode: (value: unknown): Value => value as Value,
});`,
  asNumber: `/** Numbers that a driver or JSON may deliver as text. */
const asNumber = () => ({
  encode: (value: number): unknown => value,
  decode: (value: unknown): number => Number(value),
});`,
};

const typeSource = (type: ColumnType, imports: Set<string>): string => {
  switch (type.kind) {
    case "builder":
      imports.add(type.name);

      return type.name === "jsonb"
        ? "jsonb<unknown>()"
        : type.precision === undefined
          ? type.name
          : `${type.name}(${type.precision})`;
    case "varchar":
      imports.add("varchar");

      return type.length === undefined ? "varchar" : `varchar(${type.length})`;
    case "numeric": {
      imports.add("numeric");
      const arguments_ = [type.precision, type.scale].filter(
        (part) => part !== undefined,
      );

      return arguments_.length
        ? `numeric(${arguments_.join(", ")})`
        : "numeric";
    }
    case "enum":
      imports.add("oneOf");

      return `oneOf(${type.values.map(quoteString).join(", ")})${type.name === undefined ? "" : `.typeName(${quoteString(type.name)})`}`;
    case "vector":
      imports.add(type.half ? "halfvec" : "vector");

      return `${type.half ? "halfvec" : "vector"}(${type.dimensions ?? ""})`;
    case "custom":
      imports.add("customType");

      if (/\bDecimal\b/.test(type.valueType)) {
        imports.add("type Decimal");
      }

      return type.base !== undefined
        ? `customType<${type.valueType}>(${quoteString(type.sqlType)}, { ${CUSTOM_TYPE_BASE_OPTION}: ${quoteString(type.base)} })`
        : type.valueType === "number"
          ? `customType<number>(${quoteString(type.sqlType)}, asNumber())`
          : `customType<${type.valueType}>(${quoteString(type.sqlType)}, passthrough<${type.valueType}>())`;
  }
};

const columnSource = (
  column: PulledColumn,
  imports: Set<string>,
  casing: Casing,
): string => {
  let source = typeSource(column.type, imports);

  // `.auto`, `.now`, `.v4` and `.v7` belong to their builders: the modifiers
  // every column has (`.named()`, `.nullable`, …) return a plain column that
  // is typed without them, so the shortcut comes first.
  switch (column.default?.kind) {
    case "auto":
      source += column.default.byDefault ? ".auto.byDefault" : ".auto";
      break;
    case "now":
      source += ".now";
      break;
    case "v4":
      source += ".v4";
      break;
    case "v7":
      source += ".v7";
      break;
    default:
  }

  if (column.collation !== undefined) {
    source += `.collate(${quoteString(column.collation)})`;
  }

  if (column.array) {
    source += ".array";
  }

  if (sqlKey(column.key, casing) !== column.sqlName) {
    source += `.named(${quoteString(column.sqlName)})`;
  }

  switch (column.default?.kind) {
    case "identity":
      imports.add("sql");
      source += ".default(sql`identity`)";
      break;
    case "value":
      source += `.default(${column.default.source})`;
      break;
    case "sql":
      imports.add("sql");
      source += `.default(sql\`${escapeTemplate(column.default.sql)}\`)`;
      break;
    default:
  }

  if (column.nullable) {
    source += ".nullable";
  }

  if (column.unique) {
    source += ".unique";
  }

  if (column.index) {
    source += ".index";
  }

  if (column.primaryKey) {
    source += ".primaryKey";
  }

  return source;
};

/** Names a table handle answers to by itself; a slot cannot take one. */
const HANDLE_KEYS = new Set([
  "indexes",
  "checks",
  "computed",
  "relations",
  "named",
  "primaryKey",
  "nullable",
  "unique",
  "index",
  "onDelete",
  "onUpdate",
  "inverse",
  "by",
  "column",
]);

/**
 * `one(users)` / `maybe(users)`: a foreign key with its index. What decides
 * the column and the names goes inside (`users.by("email").inverse("x")`),
 * what the key does goes after (`.unique`, `.noIndex`, `.cascade`).
 */
const claimSource = (
  reference: PulledReference,
  bindings: ReadonlyMap<string, string>,
  imports: Set<string>,
): string => {
  let target = bindings.get(reference.target) ?? reference.target;

  if (reference.by) {
    target += `.by(${quoteString(reference.by)})`;
  }

  if (reference.column) {
    target += `.column(${quoteString(reference.column)})`;
  }

  if (reference.inverse) {
    target += `.inverse(${quoteString(reference.inverse)})`;
  }

  const claim = reference.nullable ? "maybe" : "one";
  imports.add(claim);
  let source = `${claim}(${target})`;

  if (reference.unique) {
    source += ".unique";
  } else if (!reference.index) {
    source += ".noIndex";
  }

  if (reference.onDelete === "cascade" || reference.onDelete === "setNull") {
    source += `.${reference.onDelete}`;
  } else if (reference.onDelete) {
    source += `.onDelete.${reference.onDelete}`;
  }

  if (reference.onUpdate) {
    source += `.onUpdate.${reference.onUpdate}`;
  }

  return source;
};

/** The reverse sides a table gets from the tables that reference it, as slots. */
type Slots = ReadonlyMap<
  string,
  readonly { key: string; kind: "many" | "one" }[]
>;

const tableSlots = (model: PulledSchema): Slots => {
  const slots = new Map<string, { key: string; kind: "many" | "one" }[]>();
  const members = new Map(
    model.tables.map((table) => [
      table.key,
      new Set(
        table.members.flatMap((member) =>
          member.kind === "reference"
            ? [member.key, `${member.key}Id`]
            : [member.key],
        ),
      ),
    ]),
  );

  for (const table of model.tables) {
    // A junction's references name many-to-many relations, not slots.
    if (table.junction) {
      continue;
    }

    for (const member of table.members) {
      if (member.kind !== "reference") {
        continue;
      }

      const key = member.inverse ?? table.key;
      const taken = slots.get(member.target) ?? [];

      // A slot is optional: without one the relation is still declared.
      if (
        HANDLE_KEYS.has(key) ||
        members.get(member.target)?.has(key) ||
        taken.some((slot) => slot.key === key)
      ) {
        continue;
      }

      taken.push({ key, kind: member.unique ? "one" : "many" });
      slots.set(member.target, taken);
    }
  }

  return slots;
};

/** A junction's reference: the table, then what differs from the junction's defaults. */
const referenceSource = (
  reference: PulledReference,
  bindings: ReadonlyMap<string, string>,
  defaultDelete?: PulledReference["onDelete"],
): string => {
  let source = bindings.get(reference.target) ?? reference.target;

  if (reference.by) {
    source += `.by(${quoteString(reference.by)})`;
  }

  if (reference.column) {
    source += `.column(${quoteString(reference.column)})`;
  }

  if (reference.nullable) {
    source += ".nullable";
  }

  if (reference.unique) {
    source += ".unique";
  }

  if (reference.index) {
    source += ".index";
  }

  if (reference.onDelete && reference.onDelete !== defaultDelete) {
    source += `.onDelete.${reference.onDelete}`;
  }

  if (reference.onUpdate) {
    source += `.onUpdate.${reference.onUpdate}`;
  }

  if (reference.inverse) {
    source += `.inverse(${quoteString(reference.inverse)})`;
  }

  return source;
};

/** Notes quote names from the database: commentText() keeps each on its line. */
const comment = (notes: readonly string[]): string =>
  notes.length ? ` // pull: ${commentText(notes.join("; "))}` : "";

const memberLine = (
  member: PulledMember,
  imports: Set<string>,
  casing: Casing,
  bindings: ReadonlyMap<string, string>,
  junction: "junction" | "link" | undefined,
): string =>
  `${member.key}: ${
    member.kind === "column"
      ? columnSource(member, imports, casing)
      : junction
        ? referenceSource(
            member,
            bindings,
            junction === "link" ? "cascade" : undefined,
          )
        : claimSource(member, bindings, imports)
  },${comment(member.comments)}`;

/** `{ users, date: dateTable }`: tables destructured by key under their bindings. */
const destructure = (
  keys: readonly string[],
  bindings: ReadonlyMap<string, string>,
): string =>
  `{ ${keys
    .map((key) => {
      const binding = bindings.get(key) ?? key;

      return binding === key ? key : `${key}: ${binding}`;
    })
    .join(", ")} }`;

const keySource = (
  key: IndexKeySource,
  tableKey: string,
  imports: Set<string>,
): string => {
  let source =
    key.kind === "column"
      ? `${tableKey}.${key.source}`
      : key.kind === "value"
        ? key.source
        : `sql<string>\`${key.source}\``;

  if (key.descending) {
    source += ".descending";
  } else if (key.nulls) {
    source += ".ascending";
  }

  if (key.nulls) {
    source += key.nulls === "first" ? ".nullsFirst" : ".nullsLast";
  }

  if (key.opclass) {
    imports.add("operatorClass");

    return `operatorClass(${source}, ${quoteString(key.opclass)})`;
  }

  return source;
};

const storageSource = (options: Record<string, string | number>): string =>
  `{ ${Object.entries(options)
    .map(
      ([name, value]) =>
        `${/^[a-z_][a-z0-9_]*$/i.test(name) ? name : quoteString(name)}: ${typeof value === "number" ? value : quoteString(value)}`,
    )
    .join(", ")} }`;

/**
 * A CHECK or WHERE condition: a predicate as it is, or a boolean `sql`
 * expression, which is a condition by itself (`.is(true)` would add `= true`).
 */
const conditionSource = (
  condition: PulledCondition,
  imports: Set<string>,
): string => {
  if (condition.kind === "predicate") {
    for (const name of condition.imports) {
      imports.add(name);
    }

    return condition.source;
  }

  imports.add("sql");

  return `sql<boolean>\`${condition.template}\``;
};

const indexSource = (
  index: PulledIndex,
  tableKey: string,
  imports: Set<string>,
): string => {
  imports.add("index");

  if (index.keys.some((key) => key.kind === "expression")) {
    imports.add("sql");
  }

  let source = `index(${index.keys.map((key) => keySource(key, tableKey, imports)).join(", ")})`;

  if (index.unique) {
    source += ".unique";
  }

  if (index.method !== "btree") {
    source += `.using(${quoteString(index.method)})`;
  }

  if (index.include.length) {
    source += `.include(${index.include.map((member) => `${tableKey}.${member}`).join(", ")})`;
  }

  if (index.with) {
    source += `.with(${storageSource(index.with)})`;
  }

  if (index.where) {
    source += `.where(${conditionSource(index.where, imports)})`;
  }

  return source;
};

/** `t.title`, `[t.title, t.body]` or `{ A: t.title, B: [t.body, t.tags] }`. */
const searchParts = (search: PulledSearch, binding: string): string => {
  const columns = (members: readonly string[]) =>
    members.length === 1
      ? `${binding}.${members[0]}`
      : `[${members.map((member) => `${binding}.${member}`).join(", ")}]`;

  if (search.parts.every((part) => part.weight === "A")) {
    return columns(search.parts.map((part) => part.member));
  }

  return `{ ${(["A", "B", "C", "D"] as const)
    .flatMap((weight) => {
      const members = search.parts
        .filter((part) => part.weight === weight)
        .map((part) => part.member);

      return members.length ? [`${weight}: ${columns(members)}`] : [];
    })
    .join(", ")} }`;
};

const tableSource = (
  table: PulledTable,
  imports: Set<string>,
  casing: Casing,
  bindings: ReadonlyMap<string, string>,
  slots: Slots,
): string[] => {
  const targets = [
    ...new Set(
      table.members
        .filter(
          (member): member is PulledReference => member.kind === "reference",
        )
        .map((member) => member.target),
    ),
  ].sort();
  const callback = targets.length > 0;
  const indent = callback ? "      " : "    ";
  // link() is a junction whose rows go with either side: both keys cascade.
  const junction = !table.junction
    ? undefined
    : table.members.every(
          (member) =>
            member.kind !== "reference" || member.onDelete === "cascade",
        )
      ? "link"
      : "junction";
  const constructor = junction ?? "table";
  imports.add(constructor);
  const declared = slots.get(table.key) ?? [];

  for (const slot of declared) {
    imports.add(slot.kind);
  }

  const body = [
    ...table.comments.map((note) => `${indent}// pull: ${commentText(note)}`),
    ...table.members.map(
      (member) =>
        `${indent}${memberLine(member, imports, casing, bindings, junction)}`,
    ),
    ...declared.map((slot) => `${indent}${slot.key}: ${slot.kind},`),
    ...table.skipped.map(
      (column) =>
        `${indent}// ${commentText(`${column.sqlName} ${column.dataType}: pull: ${column.reason}`)}`,
    ),
  ];
  // Chain links are rendered as line arrays so outer indentation applies to every line.
  const chain: string[][] = [];

  if (sqlKey(table.key, casing) !== table.sqlName) {
    chain.push([`.named(${quoteString(table.sqlName)})`]);
  }

  if (table.primaryKey) {
    chain.push([
      `.primaryKey((${table.binding}) => [${table.primaryKey.map((key) => `${table.binding}.${key}`).join(", ")}])`,
    ]);
  }

  if (table.indexes.length) {
    chain.push([
      `.indexes((${table.binding}) => ({`,
      ...table.indexes.map(
        (index) =>
          `  ${index.key}: ${indexSource(index, table.binding, imports)},${comment(index.comments)}`,
      ),
      "}))",
    ]);
  }

  if (table.checks.length) {
    chain.push([
      `.checks((${table.binding}) => ({`,
      ...table.checks.map(
        (check) =>
          `  ${check.key}: ${conditionSource(check.condition, imports)},${comment(check.comments)}`,
      ),
      "}))",
    ]);
  }

  if (table.searches?.length) {
    imports.add("fullText");
    chain.push([
      `.search((${table.binding}) => ({`,
      ...table.searches.map(
        (search) =>
          `  ${search.key}: { words: fullText(${searchParts(search, table.binding)}${search.language === "simple" ? "" : `, { language: ${quoteString(search.language)} }`}) },`,
      ),
      "}))",
    ]);
  }

  const chainIndent = callback ? "      " : "    ";
  const chainLines = chain.flatMap((link, position) =>
    link.map((line, lineIndex) =>
      position === chain.length - 1 && lineIndex === link.length - 1
        ? `${chainIndent}${line},`
        : `${chainIndent}${line}`,
    ),
  );
  const closing = chainLines.length
    ? [`${indent.slice(2)}})`, ...chainLines]
    : [`${indent.slice(2)}}),`];

  if (!callback) {
    return [`  ${table.key}: ${constructor}({`, ...body, ...closing];
  }

  return [
    `  ${table.key}: (${destructure(targets, bindings)}) =>`,
    `    ${constructor}({`,
    ...body,
    ...closing,
  ];
};

/** The export a pulled module lists its unmanaged objects under; `init` wires it into the config. */
export const UNMANAGED_EXPORT = "unmanaged";

/**
 * The module's list of what the database keeps and the schema cannot
 * declare, for the config's `unmanaged`. Plain data: the module needs no
 * import for it.
 */
const unmanagedSource = (
  unmanaged: PulledSchema["unmanaged"],
  schemaExport: string,
): string => {
  // A schema exported under the list's own name keeps it; the list moves.
  const name =
    schemaExport === UNMANAGED_EXPORT
      ? `${UNMANAGED_EXPORT}Objects`
      : UNMANAGED_EXPORT;
  const entries = unmanaged.map(
    (entry) =>
      `  { ${Object.entries(entry)
        .map(
          ([key, value]) =>
            `${key}: ${typeof value === "string" ? quoteString(value) : String(value)}`,
        )
        .join(", ")} },`,
  );

  return [
    "/**",
    " * What the database holds on these tables that the schema cannot declare.",
    ` * Pass the list to the migration config, \`defineMigrationConfig({ schema: ${schemaExport}, unmanaged${name === UNMANAGED_EXPORT ? "" : `: ${name}`} })\`,`,
    " * and drift, adopt and repair leave these objects as the database has them.",
    " * Migrations do not create them: a database built from the migrations lacks",
    " * them unless a migration with custom SQL (generate --empty) adds them.",
    " */",
    `export const ${name} = [`,
    ...entries,
    "];",
  ].join("\n");
};

const importLine = (names: readonly string[], module: string): string => {
  const single = `import { ${names.join(", ")} } from ${quoteString(module)};`;

  return single.length <= 80
    ? single
    : `import {\n${names.map((name) => `  ${name},`).join("\n")}\n} from ${quoteString(module)};`;
};

export const renderSchema = (
  model: PulledSchema,
  options: RenderOptions = {},
): string => {
  const exportName = options.exportName ?? "appSchema";
  const module = options.module ?? "symmetria";
  const imports = new Set<string>(["schema"]);
  const bindings = new Map(
    model.tables.map((table) => [table.key, table.binding]),
  );
  const slots = tableSlots(model);
  const tables = model.tables.flatMap((table) =>
    tableSource(table, imports, model.casing, bindings, slots),
  );
  // Schema-level indexes contribute imports too, so render them before the import line.
  for (const { binding, index } of model.schemaIndexes) {
    indexSource(index, binding, imports);
  }
  const customs = model.tables.flatMap((table) =>
    table.members.flatMap((member) =>
      member.kind === "column" &&
      member.type.kind === "custom" &&
      member.type.base === undefined
        ? [member.type.valueType]
        : [],
    ),
  );
  const helpers = new Set<ModuleHelper>(
    customs.map((valueType) =>
      valueType === "number" ? "asNumber" : "passthrough",
    ),
  );
  const header = options.header ?? [
    `Generated by symmetria pull from schema ${quoteString(model.schemaName)}.`,
    "Lines marked `pull:` are approximations; the command lists every warning.",
  ];
  const schemaIndexLines = model.schemaIndexes.map(
    ({ binding, index }) =>
      `      ${/^[a-z_][a-z0-9_]*$/i.test(index.key) ? index.key : quoteString(index.key)}: ${indexSource(index, binding, imports)},${comment(index.comments)}`,
  );
  const optionLines = [
    ...(model.casing === "preserve" ? [`    casing: "preserve",`] : []),
    ...(model.extensions.length
      ? [`    extensions: [${model.extensions.map(quoteString).join(", ")}],`]
      : []),
    ...(schemaIndexLines.length
      ? [
          `    indexes: (${destructure([...new Set(model.schemaIndexes.map((entry) => entry.table))].sort(), bindings)}) => ({`,
          ...schemaIndexLines,
          "    }),",
        ]
      : []),
  ];
  const vectorBuilders = VECTOR_IMPORTS.filter((name) => imports.has(name));
  const searchHelpers = SEARCH_IMPORTS.filter((name) => imports.has(name));
  const vectorImport = vectorBuilders.length
    ? [
        `import { ${vectorBuilders.join(", ")} } from ${quoteString(options.vectorModule ?? `${module}/vector`)};`,
      ]
    : [];
  const searchImport = searchHelpers.length
    ? [
        `import { ${searchHelpers.join(", ")} } from ${quoteString(options.searchModule ?? `${module}/search`)};`,
      ]
    : [];
  const sections = [
    header.map((line) => `// ${commentText(line)}`).join("\n"),
    [
      importLine(
        RUNTIME_IMPORTS.filter((name) => imports.has(name)),
        module,
      ),
      ...vectorImport,
      ...searchImport,
    ].join("\n"),
    ...MODULE_HELPERS.filter((name) => helpers.has(name)).map(
      (name) => HELPER_SOURCE[name],
    ),
    ...(model.skippedTables.length
      ? [
          model.skippedTables
            .map(
              (table) =>
                `// pull: ${commentText(`table "${table.sqlName}" skipped: ${table.reason}`)}`,
            )
            .join("\n"),
        ]
      : []),
    optionLines.length
      ? `export const ${exportName} = schema(\n  {\n${tables.map((line) => (line ? `  ${line}` : line)).join("\n")}\n  },\n  {\n${optionLines.join("\n")}\n  },\n);`
      : `export const ${exportName} = schema({\n${tables.join("\n")}\n});`,
    ...(model.unmanaged.length
      ? [unmanagedSource(model.unmanaged, exportName)]
      : []),
  ];

  return `${sections.join("\n\n")}\n`;
};
