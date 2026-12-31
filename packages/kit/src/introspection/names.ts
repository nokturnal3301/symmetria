/**
 * Name conversions for introspection: SQL identifiers to schema keys that round-trip
 * through the assembler's snakeCase, conventional object names and source-text escaping.
 */
import { snakeCase, sqlKey, type Casing } from "symmetria";
import { objectName } from "../migrations/snapshot";

/** Names the table handle resolves to its own methods before columns. */
const RESERVED_COLUMN_KEYS = new Set([
  "indexes",
  "checks",
  "primaryKey",
  "computed",
  "nullable",
  "unique",
  "index",
  "onDelete",
  "onUpdate",
  "inverse",
  "relations",
  "named",
  "by",
  "column",
]);
/**
 * Table keys schema() refuses: the database's own methods, which a table of
 * the same name would replace; `then`, which would make the database object
 * awaitable; and the names every object has.
 */
export const RESERVED_TABLE_KEYS: ReadonlySet<string> = new Set([
  "$scope",
  "$batch",
  "$snapshot",
  "$close",
  "$transaction",
  "$createIndexes",
  "then",
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * The letters a key is made of: lowercase ones and ones without case, of any
 * script (`orders`, `заказы`, `注文`, `straße`), which snakeCase() leaves as
 * they are; after the first, also digits and the marks that combine with a
 * letter (Hindi, Thai). All of them may stand in a JavaScript identifier.
 */
const LOWER = String.raw`\p{Ll}\p{Lo}`;
const KEY_WORD = `[${LOWER}][${LOWER}0-9\\p{Mn}\\p{Mc}]*`;
const SNAKE_NAME = new RegExp(`^${KEY_WORD}(?:_${KEY_WORD})*$`, "u");

/** Whether this runtime's parser reads `name` as one identifier. */
const parses = (name: string): boolean => {
  try {
    new Function(`var ${name}`);

    return true;
  } catch (error) {
    // Where code may not be built from a string, the letter's class decides.
    return !(error instanceof SyntaxError);
  }
};

const IN_IDENTIFIER = /^\p{ID_Continue}$/u;
const readInIdentifier = new Map<string, boolean>();

/**
 * Whether a character beyond ASCII may stand in an identifier. Not every
 * letter may: `ⸯ` (U+2E2F) is one that the language leaves out, and a letter
 * of the newest Unicode is one to the regular expressions of a runtime
 * before its parser knows it. A module with such a key does not load, so the
 * parser is asked: one letter after an `a`, which is all that is compiled.
 */
const inIdentifier = (character: string): boolean => {
  let known = readInIdentifier.get(character);

  if (known === undefined) {
    known = IN_IDENTIFIER.test(character) && parses(`a${character}`);
    readInIdentifier.set(character, known);
  }

  return known;
};

/** Whether every character of a name beyond ASCII may stand in an identifier. */
const identifierLetters = (name: string): boolean => {
  for (const character of name) {
    if (character > "\x7f" && !inIdentifier(character)) {
      return false;
    }
  }

  return true;
};

/**
 * The camelCase key whose snake_case form is exactly `sqlName`, or undefined when
 * no key can produce that SQL name (uppercase letters, leading/trailing or doubled
 * underscores, digits after an underscore, a leading digit). An underscore
 * becomes a capital only between ASCII characters, where snakeCase() puts it
 * back: `заказ_id` and `café_name` are their own keys.
 */
export const camelKey = (sqlName: string): string | undefined => {
  if (!SNAKE_NAME.test(sqlName) || !identifierLetters(sqlName)) {
    return undefined;
  }

  const key = sqlName.replace(/(?<=[a-z0-9])_([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );

  return snakeCase(key) === sqlName ? key : undefined;
};

/** Keys written as they are: a lowercase start, then letters and digits. */
const PRESERVED_NAME = new RegExp(
  `^[${LOWER}][\\p{L}0-9\\p{Mn}\\p{Mc}]*$`,
  "u",
);
const readsAsItself = (sqlName: string): boolean =>
  PRESERVED_NAME.test(sqlName) && identifierLetters(sqlName);

/** The key whose SQL name under `casing` is exactly `sqlName`, or undefined. */
export const naturalKey = (
  sqlName: string,
  casing: Casing,
): string | undefined =>
  casing === "preserve"
    ? readsAsItself(sqlName)
      ? sqlName
      : undefined
    : camelKey(sqlName);

/**
 * A camelCase key for any SQL name (`User` → `user`, `CamelCol` → `camelCol`,
 * `_prisma_migrations` → `prismaMigrations`); the declaration adds `.named()`
 * when the key does not produce the name by itself.
 */
export const derivedKey = (sqlName: string): string => {
  // Words are runs of letters of any script, digits and combining marks,
  // which is what a JavaScript identifier may hold; a letter it may not hold
  // parts two words like any other sign.
  const words = Array.from(sqlName, (character) =>
    character > "\x7f" && !inIdentifier(character) ? " " : character,
  )
    .join("")
    .split(
      /[^\p{L}\p{Nd}\p{Mn}\p{Mc}]+|(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u,
    )
    .filter(Boolean);
  const key = words
    .map((word, position) => {
      if (position === 0) {
        return word.toLowerCase();
      }

      const [first = "", ...rest] = word;

      return first.toUpperCase() + rest.join("").toLowerCase();
    })
    .join("");

  return !key
    ? "unnamed"
    : /^[\p{Nd}\p{Mn}\p{Mc}]/u.test(key)
      ? `n${key}`
      : key;
};

export const keyFor = (sqlName: string, casing: Casing): string =>
  naturalKey(sqlName, casing) ?? derivedKey(sqlName);

/**
 * The casing that lets most names be declared without `.named()`: Prisma-style
 * camelCase (`createdAt`) chooses `"preserve"`, snake_case (`created_at`) the default.
 */
export const chooseCasing = (
  names: readonly string[],
  indexNames: readonly string[] = [],
): Casing => {
  let snake = 0;
  let preserved = 0;

  for (const name of names) {
    const asSnake = camelKey(name) !== undefined;
    const asPreserved = readsAsItself(name);

    if (asSnake && !asPreserved) {
      snake += 1;
    } else if (asPreserved && !asSnake) {
      preserved += 1;
    }
  }

  if (preserved === snake && indexNames.some((name) => /[A-Z]/.test(name))) {
    return "preserve";
  }

  return preserved > snake ? "preserve" : "snake_case";
};

/** Relation key and explicit column for a foreign-key column under a casing. */
export const referenceKey = (
  sqlName: string,
  casing: Casing,
): { key: string; column?: string } => {
  const base =
    casing === "preserve"
      ? sqlName.endsWith("Id") && readsAsItself(sqlName.slice(0, -2))
        ? sqlName.slice(0, -2)
        : undefined
      : sqlName.endsWith("_id") && sqlName.length > 3
        ? camelKey(sqlName.slice(0, -3))
        : undefined;

  if (base) {
    return { key: base };
  }

  const key = keyFor(sqlName, casing);

  return {
    key: key.endsWith("Id") && key.length > 2 ? key.slice(0, -2) : key,
    column: sqlName,
  };
};

/** Allocates distinct keys, suffixing a number when two names derive the same key. */
export const keyAllocator = (
  reserved: (key: string) => boolean = () => false,
) => {
  const taken = new Set<string>();

  return (base: string): string => {
    let key = reserved(base) ? `${base}Value` : base;
    let ordinal = 2;

    while (taken.has(key)) {
      key = `${base}${ordinal++}`;
    }

    taken.add(key);

    return key;
  };
};

/**
 * What a generated module imports from the runtime entry, in the order of its
 * import line. The renderer writes the import line from this list alone, so a
 * name it imports is always listed here.
 */
export const RUNTIME_IMPORTS: readonly string[] = [
  "and",
  "bigint",
  "bool",
  "bytea",
  "customType",
  "date",
  "doublePrecision",
  "index",
  "inet",
  "int",
  "interval",
  "jsonb",
  "junction",
  "link",
  "many",
  "maybe",
  "not",
  "numeric",
  "one",
  "oneOf",
  "operatorClass",
  "or",
  "real",
  "schema",
  "smallint",
  "sql",
  "table",
  "text",
  "time",
  "timestamp",
  "timestamptz",
  "tsvector",
  "uuid",
  "varchar",
  // The value type of a customType() over numeric, imported as a type.
  "type Decimal",
];

/** The builders a generated module imports from the pgvector entry. */
export const VECTOR_IMPORTS: readonly string[] = ["halfvec", "vector"];

/** What a generated module imports from the search entry. */
export const SEARCH_IMPORTS: readonly string[] = ["fullText"];

/** The codec helpers a generated module declares for itself, in the order it declares them. */
export const MODULE_HELPERS = ["passthrough", "asNumber"] as const;

export type ModuleHelper = (typeof MODULE_HELPERS)[number];

/**
 * Every identifier a generated module imports or declares at its top level:
 * a table bound under one of these names inside a callback would hide it
 * there (`({ one }) => table({ owner: one(one) })`).
 */
export const MODULE_IDENTIFIERS: readonly string[] = [
  ...RUNTIME_IMPORTS.map((name) => name.replace(/^type /, "")),
  ...VECTOR_IMPORTS,
  ...SEARCH_IMPORTS,
  ...MODULE_HELPERS,
];

/** Words a module cannot use as a parameter or binding name. */
const RESERVED_WORDS = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/**
 * Identifiers for tables inside generated callbacks. A table keyed like a builder
 * (`date`, `text`) would shadow the import in `({ date }) =>`, and a reserved word
 * cannot be a parameter, so those tables are bound as `dateTable` instead.
 */
export const tableBindings = (keys: readonly string[]): Map<string, string> => {
  const taken = new Set([...MODULE_IDENTIFIERS, ...keys]);
  const bindings = new Map<string, string>();

  for (const key of keys) {
    if (!MODULE_IDENTIFIERS.includes(key) && !RESERVED_WORDS.has(key)) {
      bindings.set(key, key);
      continue;
    }

    let binding = `${key}Table`;
    let ordinal = 2;

    while (taken.has(binding)) {
      binding = `${key}Table${ordinal++}`;
    }

    taken.add(binding);
    bindings.set(key, binding);
  }

  return bindings;
};

export const isReservedColumnKey = (key: string): boolean =>
  RESERVED_COLUMN_KEYS.has(key);

/**
 * Table keys schema() accepts and pull does not hand out: JavaScript calls
 * these by itself to turn an object into a string, a number or JSON. With a
 * table under one of them, `${db}` throws, and the call it makes on the table
 * leaves a rejected promise.
 */
const AVOIDED_TABLE_KEYS: ReadonlySet<string> = new Set([
  "toString",
  "valueOf",
  "toJSON",
]);

export const isReservedTableKey = (key: string): boolean =>
  RESERVED_TABLE_KEYS.has(key) || AVOIDED_TABLE_KEYS.has(key);

export const pascal = (key: string): string =>
  key.charAt(0).toUpperCase() + key.slice(1);

/** The constraint and index names the DSL derives for a table. */
export const conventionalNames = {
  primaryKey: (table: string) => objectName(table, "pkey"),
  unique: (table: string, column: string) => objectName(table, column, "key"),
  foreignKey: (table: string, column: string) =>
    objectName(table, column, "fkey"),
  check: (table: string, key: string, casing?: Casing) =>
    objectName(table, sqlKey(key, casing), "check"),
  index: (table: string, key: string, casing?: Casing) =>
    objectName(table, sqlKey(key, casing), "idx"),
  /** Automatic index on one column, named after the column's SQL name. */
  columnIndex: (table: string, column: string) =>
    objectName(table, column, "idx"),
  /** Automatic index of a junction's second key, which holds both keys. */
  junctionIndex: (table: string, second: string, first: string) =>
    objectName(table, second, first, "idx"),
  enumeration: (table: string, column: string) =>
    objectName(table, column, "enum"),
};

const unicodeEscape = (character: string): string =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

/**
 * What a template literal needs escaped (`\`, a backtick, `${`), and what it
 * would keep but should not show as it is: a carriage return, which
 * JavaScript reads as `\n`; the other control characters but the line feed
 * and the tab; U+2028 and U+2029, which editors show as line breaks; the
 * bidirectional overrides and isolates, which show text in another order.
 */
const TEMPLATE_ESCAPED =
  /[\\`\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\$\{/g;

/** Escapes text for a JavaScript template literal, whose cooked text is the text. */
export const escapeTemplate = (text: string): string =>
  text.replace(TEMPLATE_ESCAPED, (match) =>
    match === "\\" || match === "`" || match === "${"
      ? `\\${match}`
      : match === "\r"
        ? "\\r"
        : unicodeEscape(match),
  );

/** What JSON.stringify keeps as it is but a string literal should not show (see TEMPLATE_ESCAPED). */
const STRING_ESCAPED = /[\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** A double-quoted JavaScript string literal. */
export const quoteString = (text: string): string =>
  JSON.stringify(text).replace(STRING_ESCAPED, unicodeEscape);

/** `"identifier"` in SQL, for suggested fixes. */
export const quoteSql = (identifier: string): string =>
  `"${identifier.replaceAll('"', '""')}"`;

/**
 * `'text'` in SQL, for suggested fixes; text with a backslash as an escape
 * string (`E'a\\b'`), which reads the same with standard_conforming_strings off.
 */
export const sqlString = (text: string): string =>
  text.includes("\\")
    ? `E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`
    : `'${text.replaceAll("'", "''")}'`;
