/**
 * Lints migration SQL for statements that lock or rewrite large tables, anonymous constraints and
 * volatile defaults, with safer rewrites. Every ALTER TABLE action is reviewed on its own, and
 * comments, string literals and function bodies never take part in the classification.
 */
import { parseMigrationScript, type ScriptComment } from "./sql";
import type { LintFinding } from "./lint";

export type SQLFinding = LintFinding & {
  /**
   * The statement the finding is about, counted from 1; 0 for a finding
   * about a note that belongs to no statement, which has `line` instead.
   */
  readonly statement: number;
  /** The line of the file, counted from 1, of a note that marks nothing. */
  readonly line?: number;
  /**
   * The migration the statement belongs to (the name given to
   * lintMigrationSQL). `table` holds the same value, as it did before this
   * field existed; read this one.
   */
  readonly migration: string;
  /**
   * The reason of the statement's `-- symmetria: reviewed: …` note: its
   * author has checked this finding. `lint` lists such findings apart and
   * does not fail for them.
   */
  readonly reviewed?: string;
};

/**
 * The comment generate writes before a statement that loses data (a
 * narrowing type change, cleared embeddings, removed enum labels), which the
 * SQL alone does not show: lint of the saved file rates it as generate did.
 */
export const DESTRUCTIVE_NOTE = "-- symmetria: destructive:";
const DESTRUCTIVE_LINE = /^--\s*symmetria:\s*destructive:\s*(.*)/;
/**
 * The comment generate writes before a statement that SQL alone would rate
 * higher than it is: an index, constraint or type that is no longer declared
 * (dropping it loses no data), a primary key rebuilt over columns that
 * contain the key that held, a foreign key rebuilt to change only its
 * actions. Lint of the saved file rates the statement a caution, as generate
 * did; the note counts only on such statements, never on one that drops a
 * table or column or changes values. Because it lowers a rating, it counts
 * only where generate writes it or where a `reviewed` note would (see
 * REVIEWED_NOTE): directly above its statement, or at the end of the line
 * the statement ends on. One left above a statement that was commented
 * out, or above an empty line, lowers nothing.
 */
export const CAUTION_NOTE = "-- symmetria: caution:";
const CAUTION_LINE = /^--\s*symmetria:\s*caution:\s*(.*)/;
/**
 * The comment generate writes before a statement that builds a CHECK or an
 * index again only because its condition reads JSON null as NULL, which the
 * release that wrote the earlier one did not: the SQL alone does not say why
 * an unchanged declaration is rebuilt, or that rows the earlier condition
 * accepted can now be refused. Lint of the saved file says it in place of
 * what it finds in the statement, at the level it found (a caution when it
 * found nothing); the note never lowers a rating, and counts for nothing on
 * a statement lint rates destructive.
 */
/**
 * The comment an author writes for a statement whose findings they have
 * checked, with the reason: `-- symmetria: reviewed: the table is empty until
 * the launch`. Every finding of that statement is then marked reviewed (see
 * SQLFinding.reviewed) at whatever level it has; `lint` lists it apart and
 * does not fail for it. What runs is not changed by it: `rollback` still
 * lists a marked statement that removes data before it asks.
 *
 * A note marks one statement, and which one is decided by where it stands
 * and by nothing else. On a line of its own it marks the statement that
 * starts directly below it: only the comment lines generate writes above a
 * statement (other `-- symmetria:` notes, the `-- Backfill …` marker) may
 * stand between the two. At the end of a line it marks the statement that
 * ends on that line, before the note. Anywhere else (inside a statement,
 * above an empty line or a comment of another kind, such as a statement that
 * was commented out, at the end of the file) it marks nothing, and neither
 * does a note without a reason: lint reports such a note as a caution with
 * its line, so a statement is never taken for reviewed by mistake.
 */
export const REVIEWED_NOTE = "-- symmetria: reviewed:";
const REVIEWED_LINE = /^--\s*symmetria:\s*reviewed:\s*(.*)/;

/**
 * A script without its `-- symmetria: reviewed:` notes, wherever they stand:
 * a note on a line of its own goes with its line, one at the end of a line
 * with the spaces before it. Only comments are removed, as the splitter that
 * runs the script reads them (never text inside a string, a quoted name or a
 * dollar body), so what is left runs the same SQL. squash and discard use it
 * to tell a migration whose only edit is such a note from one whose SQL was
 * edited. A script that cannot be split comes back as it is.
 */
export const withoutReviewedNotes = (sql: string): string => {
  let parsed;

  try {
    parsed = parseMigrationScript(sql);
  } catch {
    return sql;
  }

  const notes = [
    ...parsed.statements.flatMap(({ notes: own }) => own),
    ...parsed.unplaced,
  ]
    .filter(({ text }) => REVIEWED_LINE.test(text))
    .sort((left, right) => right.offset - left.offset);
  let text = sql;

  // From the last note to the first, so that the places of the others hold.
  for (const note of notes) {
    const lineStart =
      Math.max(
        text.lastIndexOf("\n", note.offset - 1),
        text.lastIndexOf("\r", note.offset - 1),
      ) + 1;
    const ownLine = !text.slice(lineStart, note.offset).trim();
    const end = note.offset + note.text.length;
    const from = ownLine
      ? lineStart
      : note.offset -
        (/[ \t]*$/.exec(text.slice(lineStart, note.offset))?.[0].length ?? 0);
    const lineBreak = ownLine
      ? (/^(?:\r\n|\n|\r)/.exec(text.slice(end))?.[0].length ?? 0)
      : 0;

    text = `${text.slice(0, from)}${text.slice(end + lineBreak)}`;
  }

  return text;
};

const REVIEWED_PLACE =
  "Write it on a line of its own directly above the statement it is for, with no empty line and no other comment between them, or at the end of the line that statement ends on. A note marks one whole statement.";
export const JSON_NULL_NOTE = "-- symmetria: json null:";
const JSON_NULL_LINE = /^--\s*symmetria:\s*json null:\s*(.*)/;
/** The sentence of that note, which generate and lint of the schema print too. */
export const jsonNullMessage = (
  what: "CHECK constraint" | "Index" | "Unique index",
  name: string,
): string =>
  `${what} "${name}" is built again: its condition differs from the earlier one only in reading JSON null as NULL (NULLIF(…, 'null'::jsonb)), as is(null), isNot(), notIn(), isDistinctFrom() and range comparisons of a JSON value do since Symmetria 3.2.0 and 3.4.0. ${
    what === "CHECK constraint"
      ? "A row that holds JSON null where the earlier condition accepted it makes the migration fail."
      : what === "Unique index"
        ? "Rows that hold JSON null there enter or leave the index, and the build fails when the rows it then covers hold duplicates."
        : "Rows that hold JSON null there enter or leave the index."
  }`;
export const JSON_NULL_ADVICE =
  "Find the rows that hold JSON null there and fix them before the migration runs, or keep the earlier condition by writing it with sql.";

/**
 * The text of the first note of a kind among a statement's comment lines:
 * never one inside a string or a quoted name, whose line break and
 * `-- symmetria: …` would otherwise rate the statement.
 */
const noteText = (
  lineComments: readonly string[],
  note: RegExp,
): string | undefined => {
  for (const comment of lineComments) {
    const found = note.exec(comment);

    if (found) {
      return found[1]!;
    }
  }

  return undefined;
};

const IDENTIFIER = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const TABLE_NAME = String.raw`(${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})?)`;
// A table the statement surely creates. Not CREATE TABLE IF NOT EXISTS: where
// a table of the name is there already the statement does nothing, and the
// table keeps its rows, so nothing about it is known to be new or empty.
const CREATED_TABLE = new RegExp(
  String.raw`^\s*CREATE\s+(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)${TABLE_NAME}`,
  "i",
);
// The same with IF NOT EXISTS, which creates the table for certain only
// after this migration dropped it.
const CREATED_IF_ABSENT = new RegExp(
  String.raw`^\s*CREATE\s+(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+${TABLE_NAME}`,
  "i",
);
const DROPPED_TABLES =
  /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]*?)(?:\s+(?:CASCADE|RESTRICT))?\s*;?\s*$/i;
/** Statements that run code lint does not read, which may create anything. */
const RUNS_CODE = /^\s*(?:DO|CALL|SELECT|WITH|EXECUTE)\b/i;
const TARGET_TABLE = new RegExp(
  String.raw`^\s*(?:CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:(?:IF\s+NOT\s+EXISTS\s+)?${IDENTIFIER}\s+)?ON\s+(?:ONLY\s+)?|ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?)${TABLE_NAME}`,
  "i",
);
const ALTER_TABLE = new RegExp(
  String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE_NAME}\s*\*?\s*([\s\S]*)$`,
  "i",
);
const CREATED_INDEX = new RegExp(
  String.raw`^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${IDENTIFIER})\s+ON\b`,
  "i",
);
// A CREATE INDEX that does nothing when the name is taken: no proof that the
// index it names is new.
const IF_NOT_EXISTS_INDEX =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\b/i;
// One name, possibly qualified, as an entry of a list of names.
const OBJECT_NAME = new RegExp(String.raw`^${TABLE_NAME}$`);
// Every index a DROP INDEX names, the list included.
const DROPPED_INDEXES =
  /^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]*?)\s*(?:CASCADE|RESTRICT)?\s*$/i;
const DROPPED_INDEX = new RegExp(
  String.raw`^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})?)\s*(?:CASCADE|RESTRICT)?\s*$`,
  "i",
);
const RENAME = /^RENAME\b/i;
const RENAMED_OBJECT = new RegExp(
  String.raw`^\s*ALTER\s+(?:INDEX|TYPE)\s+(?:IF\s+EXISTS\s+)?${TABLE_NAME}\s+RENAME\b`,
  "i",
);
const NAMED_CONSTRAINT = new RegExp(
  String.raw`^ADD\s+CONSTRAINT\s+(${IDENTIFIER})`,
  "i",
);
const DROPPED_CONSTRAINT = new RegExp(
  String.raw`^DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?(${IDENTIFIER})\s*(?:CASCADE|RESTRICT)?\s*$`,
  "i",
);
const ADDED_COLUMN = new RegExp(
  String.raw`^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${IDENTIFIER})\s+([\s\S]*)$`,
  "i",
);
const ALTERED_COLUMN = new RegExp(
  String.raw`^ALTER\s+(?:COLUMN\s+)?(${IDENTIFIER})\s+([\s\S]*)$`,
  "i",
);
const KEY_COLUMNS = /\b(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\s*\(([^)]*)\)/i;
// The plain column list of a CREATE INDEX: `ON t [USING method] (a, b)`.
const INDEX_COLUMNS = new RegExp(
  String.raw`\bON\s+(?:ONLY\s+)?${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})?\s*(?:USING\s+\w+\s*)?\((\s*${IDENTIFIER}\s*(?:,\s*${IDENTIFIER}\s*)*)\)`,
  "i",
);
// An explicit cast to a length-limited string type cuts long values instead
// of failing, however the type name is spelled (quoted, in pg_catalog, as
// NATIONAL CHARACTER). `char` and `character` without a length are char(1),
// and `"char"` is PostgreSQL's one-byte type: each keeps the first character.
// `bpchar`, `varchar` and `character varying` without a length have no limit.
// A unique key that counts two NULLs as the same value (PostgreSQL 15).
const NULLS_EQUAL = /\bNULLS NOT DISTINCT\b/i;
const CHARACTER = String.raw`(?:(?:national\s+)?char(?:acter)?|nchar)`;
const TRUNCATING_CAST = new RegExp(
  String.raw`\bUSING\b[\s\S]*(?:::\s*|\bAS\s+)(?:"?pg_catalog"?\s*\.\s*)?(?:(?:(?<sized>"(?:varchar|bpchar|char)")|varchar|bpchar|${CHARACTER}(?:\s+varying)?)\s*\(\s*\d+\s*\)|(?<byte>"char")|${CHARACTER}(?!\s+varying\b|\s*\(|[\w$"]))`,
  "i",
);
/**
 * Whether a USING expression casts to a string type that cuts. A name in
 * quotes is PostgreSQL's type only in lower case: `"Char"` is a type of the
 * schema's own.
 */
const cutsStrings = (using: string): boolean => {
  const cut = TRUNCATING_CAST.exec(using);
  const quoted = cut?.groups?.sized ?? cut?.groups?.byte;

  return (
    cut !== null && (quoted === undefined || quoted === quoted.toLowerCase())
  );
};
// A type name: quoted, in pg_catalog, of several words, with a modifier or as an array.
const TYPE_NAME = String.raw`(?:"(?:[^"]|"")+"(?:\s*\.\s*"(?:[^"]|"")+")?|(?:pg_catalog\s*\.\s*)?(?:double\s+precision|character\s+varying|bit\s+varying|(?:timestamp|time)(?:\s*\(\s*\d+\s*\))?\s+with(?:out)?\s+time\s+zone|[a-z_][a-z0-9_]*))(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\s*\])*`;
// A constant: NULL, a boolean, a number, a literal (blanked to '') or a typed
// literal (`interval '1 day'`), cast or not, in parentheses or not.
const CONSTANT = String.raw`(?:NULL|TRUE|FALSE|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|(?:E|U&)?''|${TYPE_NAME}\s+'')`;
const CONSTANT_VALUE = String.raw`(?:\(\s*${CONSTANT}\s*\)|${CONSTANT}|CAST\s*\(\s*${CONSTANT}\s+AS\s+${TYPE_NAME}\s*\))(?:\s*::\s*${TYPE_NAME})*`;
// A string literal (blanked to ''), and a number or boolean: the constants
// that are not NULL, each as a whole expression.
const STRING_LITERAL = /^(?:E|U&)?''$/i;
const PLAIN_LITERAL =
  /^(?:TRUE|FALSE|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i;
// `type 'text'`: the literal read by the type's input function. The word
// before it is kept apart, since a keyword there is no type (`NULL ''`).
const TYPED_LITERAL = new RegExp(String.raw`^(${TYPE_NAME})\s+''$`, "i");
// Calls and keywords of PostgreSQL that never give NULL.
const NOT_NULL_CALL =
  /^(?:(?:pg_catalog\s*\.\s*)?(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|gen_random_uuid|uuidv4|uuidv7)\s*\(\s*\)|(?:pg_catalog\s*\.\s*)?nextval\s*\(\s*''(?:\s*::\s*regclass)?\s*\)|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIMESTAMP|LOCALTIME)$/i;
// One cast, in either spelling: its operand and its type.
const CAST_TO = new RegExp(String.raw`^([\s\S]*?)\s*::\s*(${TYPE_NAME})$`, "i");
const CAST_CALL = new RegExp(
  String.raw`^CAST\s*\(([\s\S]*)\s+AS\s+(${TYPE_NAME})\s*\)$`,
  "i",
);
// The types a number or a boolean becomes without ever becoming NULL: the
// built-in numbers, texts and boolean. A cast to any other type runs a
// function lint does not know.
const PLAIN_TYPE =
  /^(?:pg_catalog\s*\.\s*)?(?:smallint|integer|int|bigint|int2|int4|int8|numeric|decimal|real|float4|float8|double\s+precision|text|varchar|character\s+varying|boolean|bool)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?$/i;
// `USING NULL`, or any other constant as the whole expression (`USING 0`,
// `USING '{}'::jsonb`), gives every row the same value. A column compared
// with a literal (`USING at AT TIME ZONE 'UTC'`, `flag LIKE 'y%'`) is no constant.
const EMPTYING_CAST = new RegExp(
  String.raw`\bUSING\s+(?:\(\s*${CONSTANT_VALUE}\s*\)|${CONSTANT_VALUE})\s*$`,
  "i",
);
// What leaves the values of a table's existing rows as they are, so what
// lint knows of columns added earlier still holds: statements other than
// ALTER TABLE, ALTER TABLE actions, and column changes. Anything else (an
// UPDATE, INSERT, DO, a type change with USING, a function call) may write.
const KEEPS_VALUES =
  /^(?:CREATE (?:UNIQUE )?INDEX|DROP INDEX|CREATE (?:(?:GLOBAL |LOCAL )?(?:TEMP |TEMPORARY |UNLOGGED ))?TABLE(?!.* AS\b)|CREATE (?:TYPE|EXTENSION|SCHEMA|SEQUENCE)|ALTER (?:TYPE|INDEX|SEQUENCE)|DROP (?:TYPE|SEQUENCE)|COMMENT|GRANT|REVOKE|SET (?:SESSION |LOCAL )?TIME ?ZONE|RESET TIME ?ZONE|ANALYZE)\b/;
const KEEPS_TABLE_VALUES =
  /^(?:ADD|DROP|VALIDATE CONSTRAINT|RENAME|SET|RESET|ENABLE|DISABLE|OWNER TO|CLUSTER ON|REPLICA IDENTITY|NO FORCE|FORCE)\b/;
const KEEPS_COLUMN_VALUES =
  /^(?:SET DEFAULT|DROP DEFAULT|SET NOT NULL|DROP NOT NULL|SET STATISTICS|SET STORAGE|SET COMPRESSION|ADD GENERATED|SET GENERATED|SET INCREMENT|SET START|SET (?:NO )?(?:MINVALUE|MAXVALUE|CYCLE)|RESTART|DROP IDENTITY)\b/;
// `UPDATE [ONLY] table [alias] SET …`: ONLY, the table, its alias and the rest.
const UPDATED_TABLE = new RegExp(
  String.raw`^\s*UPDATE\s+(ONLY\s+)?${TABLE_NAME}\s*\*?\s+(?:(?:AS\s+)?(?!SET\s)(${IDENTIFIER})\s+)?SET\s+([\s\S]*)$`,
  "i",
);
const ASSIGNMENT = new RegExp(String.raw`^(${IDENTIFIER})\s*=\s*([\s\S]+)$`);
// What may stand after a proof that a column holds no NULL (see backfills in
// lintMigrationSQL): statements that write no row and give no relation
// another name. Everything else ends every proof: any statement that writes
// rows, and any statement lint does not know.
const KEEPS_BACKFILL =
  /^(?:CREATE (?:UNIQUE )?INDEX|DROP INDEX|CREATE (?:(?:GLOBAL |LOCAL )?(?:TEMP |TEMPORARY |UNLOGGED ))?TABLE(?!.* AS\b)|CREATE (?:TYPE|SCHEMA|SEQUENCE)|ALTER (?:INDEX|SEQUENCE)|COMMENT|GRANT|REVOKE|SET|RESET|LOCK|ANALYZE)\b/;
// Statements, and ALTER TABLE actions, after which an UPDATE may write other
// rows or other values than it says: a rule (DO INSTEAD), a trigger, a row
// security policy, created or switched on or off.
const HOOKS_WRITES =
  /^(?:CREATE (?:OR REPLACE )?(?:CONSTRAINT )?(?:TRIGGER|RULE|POLICY|EVENT TRIGGER)|ALTER (?:POLICY|TRIGGER|RULE|EVENT TRIGGER))\b/;
const HOOKS_WRITES_ACTION = /^(?:ENABLE|DISABLE|FORCE|NO FORCE)\b/;
// The ALTER TABLE actions among them. ADD, DROP and ALTER of a column end the
// proofs of columns of that name; RENAME of a constraint is the one rename.
const KEEPS_BACKFILL_ACTION =
  /^(?:ADD|DROP|ALTER|VALIDATE CONSTRAINT|RENAME CONSTRAINT|SET|RESET|ENABLE|DISABLE|OWNER TO|CLUSTER ON|REPLICA IDENTITY|NO FORCE|FORCE)\b/;
/** Functions evaluated for each row (their values may still repeat). */
export const VOLATILE_FUNCTION =
  /\b(?:CLOCK_TIMESTAMP|TIMEOFDAY|RANDOM|RANDOM_NORMAL|GEN_RANDOM_UUID|GEN_RANDOM_BYTES|UUIDV4|UUIDV7|UUID_GENERATE_V1|UUID_GENERATE_V1MC|UUID_GENERATE_V4|NEXTVAL)\b/i;
// Defaults evaluated per row: PostgreSQL 11+ stores constant and STABLE
// defaults (now(), transaction_timestamp()) without rewriting the table.
const VOLATILE_DEFAULT = new RegExp(
  String.raw`\bDEFAULT\b.*${VOLATILE_FUNCTION.source}`,
);
// Values PostgreSQL computes for every existing row of an added column.
const GENERATED_VALUES =
  /\b(?:GENERATED\b.*\b(?:IDENTITY|STORED)|(?:SMALL|BIG)?SERIAL)\b/;
const SERIAL_VALUES = /\b(?:GENERATED\b.*\bIDENTITY|(?:SMALL|BIG)?SERIAL)\b/;
// The defaults that give every row its own value: a sequence and the uuid
// generators, as the whole expression. clock_timestamp(), timeofday() and
// random() are evaluated per row too, but their values repeat (many rows fall
// within one microsecond), so a key over them can fail.
const DISTINCT_CALL = String.raw`(?:"?(?:public|pg_catalog)"?\s*\.\s*)?(?:gen_random_uuid|uuidv4|uuidv7|uuid_generate_v1|uuid_generate_v1mc|uuid_generate_v4|nextval)\s*\([^()]*\)(?:\s*::\s*[a-z_][\w ]*?)?`;
const DISTINCT_EXPRESSION = new RegExp(
  String.raw`^\s*\(?\s*${DISTINCT_CALL}\s*\)?\s*$`,
  "i",
);
const DISTINCT_DEFAULT = new RegExp(
  String.raw`\bDEFAULT\s+\(?\s*${DISTINCT_CALL}\s*\)?\s*(?:$|NOT\s+NULL\b|NULL\b|PRIMARY\s+KEY\b|UNIQUE\b|CONSTRAINT\b|CHECK\b|REFERENCES\b|COLLATE\b)`,
  "i",
);

/** A default that gives every existing row its own value (`gen_random_uuid()`, `nextval(…)`). */
export const distinctDefault = (expression: string): boolean =>
  DISTINCT_EXPRESSION.test(expression);
// The statements generate writes a caution note above, and only those: a
// drop of one index or type, and an ALTER TABLE of one action that drops a
// constraint, or adds a primary or foreign key after a constraint of the
// table was dropped earlier in the migration. A note anywhere else is a comment.
const NOTED_DROP = new RegExp(
  String.raw`^\s*DROP\s+(?:INDEX\s+(?:CONCURRENTLY\s+)?|TYPE\s+)(?:IF\s+EXISTS\s+)?${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})?\s*(?:RESTRICT\s*)?$`,
  "i",
);
const NOTED_KEY = new RegExp(
  String.raw`^ADD\s+CONSTRAINT\s+(${IDENTIFIER})\s+(?:PRIMARY\s+KEY\s*\([^()]*\)|FOREIGN\s+KEY\s*\([^()]*\)\s*REFERENCES\s+${TABLE_NAME}\s*\([^()]*\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT))*)\s*$`,
  "i",
);
const RENAMED_TABLE = new RegExp(
  String.raw`^RENAME\s+TO\s+(${IDENTIFIER})\s*$`,
  "i",
);
// A CHECK that a column is not NULL, which SET NOT NULL can use once it is
// valid instead of scanning the table (--online writes one).
const NOT_NULL_CHECK = new RegExp(
  String.raw`^ADD\s+CONSTRAINT\s+(${IDENTIFIER})\s+CHECK\s*\(\s*\(?\s*(${IDENTIFIER})\s+IS\s+NOT\s+NULL\s*\)?\s*\)\s*(NOT\s+VALID\s*)?$`,
  "i",
);
// A column renamed or dropped takes its CHECK (column IS NOT NULL) along.
const RENAMED_COLUMN = new RegExp(
  String.raw`^RENAME\s+(?:COLUMN\s+)?(?!(?:CONSTRAINT|TO)\s)(${IDENTIFIER})\s+TO\s+(${IDENTIFIER})\s*$`,
  "i",
);
const DROPPED_COLUMN = new RegExp(
  String.raw`^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!CONSTRAINT\s)(${IDENTIFIER})(?:\s+(?:CASCADE|RESTRICT))?\s*$`,
  "i",
);
const VALIDATED_CONSTRAINT = new RegExp(
  String.raw`^VALIDATE\s+CONSTRAINT\s+(${IDENTIFIER})\s*$`,
  "i",
);
const RENAMED_CONSTRAINT = new RegExp(
  String.raw`^RENAME\s+CONSTRAINT\s+(${IDENTIFIER})\s+TO\s+(${IDENTIFIER})\s*$`,
  "i",
);
// What changes where unqualified names resolve: search_path (`SET SCHEMA` is
// its other name), and the role, whose "$user" schema the default path starts
// with. A SET or RESET is read the other way round: it leaves names alone
// only when lint can read which setting it names and that is none of these.
const PATH_NAMES = new Set([
  "search_path",
  "schema",
  "role",
  "session_authorization",
  "authorization",
  "all",
]);
// SET forms that name no setting and leave name resolution alone.
const SET_OTHER =
  /^\s*(?:(?:SET|RESET)\s+(?:(?:SESSION|LOCAL)\s+)?(?:TIME\s+ZONE|NAMES|SEED|TRANSACTION|CONSTRAINTS|XML\s+OPTION)\b|SET\s+SESSION\s+CHARACTERISTICS\b)/i;
// `SET [SESSION|LOCAL] name = …`, `SET name TO …`, `RESET name`: the name of
// the setting, plain or quoted. Not a name written with Unicode escapes
// (`U&"search\005fpath"`), which lint does not read.
const SET_NAME =
  /^\s*(?:SET|RESET)\s+(?:(?:SESSION|LOCAL)\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*))\s*(?:=|TO\b|$)/i;
// Other statements that may change it: DISCARD ALL, and settings stored for
// a role or a database, which lint does not follow to the session.
const SETS_PATH =
  /^\s*(?:DISCARD\s+ALL\b|ALTER\s+(?:ROLE|USER|DATABASE|SYSTEM)\b[\s\S]*\b(?:SET|RESET)\b)/i;
const SET_CONFIG = /\bset_config\s*\(\s*((?:E|U&)\s*)?('')?/gi;
/** The settings set_config() changes name resolution with. */
const PATH_SETTINGS = new Set(["search_path", "role", "session_authorization"]);
/**
 * Statements that run code lint cannot read: a DO block, a procedure, a
 * prepared statement. They may change search_path or the role, and drop,
 * create or rename any object.
 */
const OPAQUE = /^\s*(?:DO|CALL|EXECUTE)\b/i;
/**
 * Statements that store code without running it (a view's query, a function
 * or rule body, a policy or trigger condition): a set_config() in them
 * changes no setting of this session.
 */
const STORES_CODE =
  /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY)\s+)?(?:RECURSIVE\s+)?VIEW|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|RULE|(?:CONSTRAINT\s+)?TRIGGER)|(?:CREATE|ALTER)\s+POLICY|COMMENT)\b/i;
// Statements that change which schemas qualified names reach.
const SCHEMA_CHANGE = /^\s*(?:ALTER|DROP)\s+SCHEMA\b/i;
// Relations created, renamed, moved to another schema or dropped: a table's
// name may then reach another relation, or none.
const CREATED_RELATION = new RegExp(
  String.raw`^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|FOREIGN)\s+)?(?:RECURSIVE\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?${TABLE_NAME}`,
  "i",
);
const SELECTED_INTO = new RegExp(
  String.raw`^\s*SELECT\b[\s\S]*?\bINTO\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?(?:TABLE\s+)?${TABLE_NAME}`,
  "i",
);
const MOVED_RELATION = new RegExp(
  String.raw`^\s*ALTER\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|SEQUENCE|INDEX)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE_NAME}\s*\*?\s*(?:RENAME\s+TO\s+(${IDENTIFIER})|SET\s+SCHEMA\s+${IDENTIFIER})\s*$`,
  "i",
);
const DROPPED_RELATIONS =
  /^\s*DROP\s+(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|SEQUENCE)\s+(?:IF\s+EXISTS\s+)?([\s\S]*?)\s*(?:CASCADE|RESTRICT)?\s*$/i;

/**
 * Whether a statement changes where unqualified names resolve: a SET or
 * RESET of search_path or the role, a set_config() call whose name is
 * 'search_path', 'role' or 'session_authorization', or is not a plain
 * literal, a DO block, CALL or EXECUTE, which may do either, or a schema
 * renamed or dropped. Only its code counts, not its comments, strings,
 * quoted names or function bodies, nor a view's query.
 */
const setsSearchPath = ({
  code,
  literals,
}: {
  readonly code: string;
  readonly literals: readonly string[];
}): boolean => {
  if (/^\s*(?:SET|RESET)\b/i.test(code)) {
    if (SET_OTHER.test(code)) {
      return false;
    }

    const named = SET_NAME.exec(code);

    return !named || PATH_NAMES.has((named[1] ?? named[2]!).toLowerCase());
  }

  if (SETS_PATH.test(code) || OPAQUE.test(code) || SCHEMA_CHANGE.test(code)) {
    return true;
  }

  if (STORES_CODE.test(code)) {
    return false;
  }

  // A name written with Unicode escapes may be set_config, or anything.
  if (/U&"/i.test(code)) {
    return true;
  }

  // Each literal is one '' of the code, once quoted names are blanked.
  const text = code.replace(/"(?:[^"]|"")*"/g, (name) =>
    name === '"set_config"' ? "set_config" : '""',
  );

  for (const call of text.matchAll(SET_CONFIG)) {
    if (call[2] === undefined) {
      return true;
    }

    const before = text.slice(0, call.index + call[0].length - 2);
    const literal = literals[(before.match(/''/g) ?? []).length];

    if (literal === undefined) {
      return true;
    }

    const tag = /^\$[^$]*\$/.exec(literal)?.[0];
    const value = tag
      ? literal.slice(tag.length, -tag.length)
      : literal.slice(1, -1).replaceAll("''", "'");

    if (
      PATH_SETTINGS.has(value.toLowerCase()) ||
      (call[1] !== undefined && value.includes("\\"))
    ) {
      return true;
    }
  }

  return false;
};

const KEY_USING_INDEX = new RegExp(
  String.raw`^ADD\s+(?:CONSTRAINT\s+${IDENTIFIER}\s+)?UNIQUE\s+USING\s+INDEX\s+${IDENTIFIER}(?:\s+(?:NOT\s+)?DEFERRABLE)?(?:\s+INITIALLY\s+(?:DEFERRED|IMMEDIATE))?\s*$`,
  "i",
);

const UTF8 = new TextEncoder();

/**
 * A name as PostgreSQL stores it: cut to 63 bytes of UTF-8, at the end of a
 * character. Two spellings that differ only after that are one name there.
 */
const stored = (name: string): string => {
  if (name.length <= 21 || UTF8.encode(name).length <= 63) {
    return name;
  }

  let kept = "";
  let bytes = 0;

  for (const character of name) {
    bytes += UTF8.encode(character).length;

    if (bytes > 63) {
      break;
    }

    kept += character;
  }

  return kept;
};

/**
 * An identifier the way PostgreSQL folds it: quoted names verbatim, others
 * lower-cased, either cut to the 63 bytes it stores (see stored). A dot
 * inside a quoted name is written `%2E` (and `%` as
 * `%25`), so that a key joined from several of these with dots (schema.table,
 * table.column) still says which parts it was joined from: `"a.b"` is one
 * name and `a.b` two, and the two never compare equal.
 */
const identifierKey = (name: string): string =>
  name.startsWith('"')
    ? stored(name.slice(1, -1).replaceAll('""', '"'))
        .replaceAll("%", "%25")
        .replaceAll(".", "%2E")
    : stored(name.toLowerCase());

/**
 * The words PostgreSQL does not read as a name when they stand unquoted
 * where a column or a table is named by itself: its reserved keywords and
 * those that may only name a function or a type (pg_get_keywords(), classes
 * R and T: the same 101 words in PostgreSQL 16, 17 and 18). Most are a
 * syntax error there; fifteen are a value of their own (`user`,
 * `current_date`, `true`, `null`…), so `WHERE user IS NULL` asks about the
 * session's role and not about the column "user". Every other word, the
 * keywords of the two other classes included, is the column. After a dot
 * (`accounts.user`) any word is.
 */
const NOT_A_NAME = new Set(
  "all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or order outer overlaps placing primary references returning right select session_user similar some symmetric system_user table tablesample then to trailing true union unique user using variadic verbose when where window with".split(
    " ",
  ),
);

/**
 * The name an identifier gives where a column or a table stands by itself:
 * none for an unquoted word PostgreSQL reads as something else (NOT_A_NAME).
 */
const plainName = (identifier: string): string | undefined =>
  identifier.startsWith('"') || !NOT_A_NAME.has(identifier.toLowerCase())
    ? identifierKey(identifier)
    : undefined;

// Every identifier of a name (match() starts a global search from the start).
const IDENTIFIERS = new RegExp(IDENTIFIER, "g");

/** Normalizes a possibly qualified, possibly quoted table name the way PostgreSQL folds it. */
const tableKey = (name: string): string =>
  (name.match(IDENTIFIERS) ?? []).map(identifierKey).join(".");

/** The unqualified object name, for matching drops with re-creations. */
const objectKey = (name: string): string =>
  identifierKey(name.match(IDENTIFIERS)!.at(-1)!);

/** The schema of a possibly qualified name the way PostgreSQL folds it, if it names one. */
const schemaKey = (name: string): string | undefined => {
  const parts = name.match(IDENTIFIERS) ?? [];

  return parts.length > 1 ? identifierKey(parts.at(-2)!) : undefined;
};

/**
 * Values kept by relation name and by the schema the name was written with:
 * a schema, or none, which means the schema search_path gives it (`path`:
 * how many statements before changed search_path). A name written with a
 * schema surely means what is kept under that schema and surely not what is
 * kept under another; written without one, it surely means what is kept
 * without one under the same search_path. Any other pairing may or may not
 * be the same object.
 */
const bySchema = <T>() => {
  const names = new Map<
    string,
    { named: Map<string, T>; unqualified: Map<number, T> }
  >();
  /** What the name surely means. */
  const get = (
    name: string,
    schema: string | undefined,
    path: number,
  ): T | undefined =>
    schema === undefined
      ? names.get(name)?.unqualified.get(path)
      : names.get(name)?.named.get(schema);
  const set = (
    name: string,
    schema: string | undefined,
    path: number,
    value: T,
  ): void => {
    let kept = names.get(name);

    if (kept === undefined) {
      kept = { named: new Map(), unqualified: new Map() };
      names.set(name, kept);
    }

    if (schema === undefined) {
      kept.unqualified.set(path, value);
    } else {
      kept.named.set(schema, value);
    }
  };
  /** Removes what the name surely means, and returns it. */
  const take = (
    name: string,
    schema: string | undefined,
    path: number,
  ): T | undefined => {
    const value = get(name, schema, path);

    if (schema === undefined) {
      names.get(name)?.unqualified.delete(path);
    } else {
      names.get(name)?.named.delete(schema);
    }

    return value;
  };
  /** Removes what the name may or may not mean, and returns it. */
  const takeUncertain = (
    name: string,
    schema: string | undefined,
    path: number,
  ): T[] => {
    const kept = names.get(name);
    const taken: T[] = [];

    for (const [key, value] of kept?.unqualified ?? []) {
      if (schema !== undefined || key !== path) {
        taken.push(value);
        kept!.unqualified.delete(key);
      }
    }

    if (schema === undefined) {
      for (const value of kept?.named.values() ?? []) {
        taken.push(value);
      }

      kept?.named.clear();
    }

    return taken;
  };

  return {
    get,
    set,
    take,
    takeUncertain,
    /** Removes what the name surely or may mean, and returns it. */
    takeMaybe: (
      name: string,
      schema: string | undefined,
      path: number,
    ): T[] => {
      const value = take(name, schema, path);
      const taken = takeUncertain(name, schema, path);

      return value === undefined ? taken : [value, ...taken];
    },
    /** Removes everything kept under the name, and returns it. */
    takeAll: (name: string): T[] => {
      const kept = names.get(name);

      names.delete(name);

      return kept === undefined
        ? []
        : [...kept.named.values(), ...kept.unqualified.values()];
    },
    clear: (): void => {
      names.clear();
    },
  };
};

/**
 * A set of names made of dot-separated parts (`table.column`,
 * `schema.table`) that also finds, and drops, every name with a given part
 * before one of its dots (`name.startsWith(`${part}.`)`) or, with `after`,
 * after one of them or as the whole name (`name.endsWith(`.${part}`)`),
 * without reading the others.
 */
const dottedNames = (after = false) => {
  const names = new Set<string>();
  // The names found under each part (some of them dropped since).
  const byPart = new Map<string, Set<string>>();

  return {
    has: (name: string): boolean => names.has(name),
    add: (name: string): void => {
      if (names.has(name)) {
        return;
      }

      names.add(name);

      const parts = after ? [name] : [];

      for (
        let dot = name.indexOf(".");
        dot !== -1;
        dot = name.indexOf(".", dot + 1)
      ) {
        parts.push(after ? name.slice(dot + 1) : name.slice(0, dot));
      }

      for (const part of parts) {
        const found = byPart.get(part);

        if (found === undefined) {
          byPart.set(part, new Set([name]));
        } else {
          found.add(name);
        }
      }
    },
    delete: (name: string): void => {
      names.delete(name);
    },
    /** Whether a name with this part is kept. */
    hasPart: (part: string): boolean => {
      const found = byPart.get(part);

      for (const name of found ?? []) {
        if (names.has(name)) {
          return true;
        }

        found!.delete(name);
      }

      return false;
    },
    /** Drops every name with this part. */
    deletePart: (part: string): void => {
      for (const name of byPart.get(part) ?? []) {
        names.delete(name);
      }

      byPart.delete(part);
    },
    clear: (): void => {
      names.clear();
      byPart.clear();
    },
  };
};

type NotNullCheck = {
  name: string;
  column: { readonly checks: Set<NotNullCheck> };
  valid: boolean;
  /** The statement that added it. */
  readonly since: number;
  /** Whether its table is named with its schema. */
  readonly qualified: boolean;
};
type CheckedTable = {
  key: string;
  /** The table's name without its schema. */
  object: string;
  readonly checks: Map<string, NotNullCheck>;
  readonly columns: Map<string, NotNullCheck["column"]>;
};

/**
 * The CHECK (column IS NOT NULL) constraints added in a migration, by table
 * (its key, as tableKey() spells it), name and column: whether they are valid
 * yet, where they were added and whether their table is named with its
 * schema. A table's RENAME TO takes them along, a RENAME COLUMN its column's.
 */
const notNullChecks = () => {
  const tables = new Map<string, CheckedTable>();
  const byObject = new Map<string, Set<CheckedTable>>();
  const place = (table: CheckedTable): void => {
    tables.set(table.key, table);

    const found = byObject.get(table.object);

    if (found === undefined) {
      byObject.set(table.object, new Set([table]));
    } else {
      found.add(table);
    }
  };
  const remove = (table: CheckedTable, name: string): void => {
    const check = table.checks.get(name);

    table.checks.delete(name);
    check?.column.checks.delete(check);
  };
  const add = (
    key: string,
    object: string,
    check: Omit<NotNullCheck, "column">,
    column: string,
  ): void => {
    let table = tables.get(key);

    if (table === undefined) {
      table = { key, object, checks: new Map(), columns: new Map() };
      place(table);
    }

    remove(table, check.name);

    let checks = table.columns.get(column);

    if (checks === undefined) {
      checks = { checks: new Set() };
      table.columns.set(column, checks);
    }

    const added = { ...check, column: checks };

    checks.checks.add(added);
    table.checks.set(check.name, added);
  };

  return {
    add,
    get: (key: string, name: string): NotNullCheck | undefined =>
      tables.get(key)?.checks.get(name),
    delete: (key: string, name: string): void => {
      const table = tables.get(key);

      if (table !== undefined) {
        remove(table, name);
      }
    },
    /** The checks of a column. */
    of: (key: string, column: string): Iterable<NotNullCheck> =>
      tables.get(key)?.columns.get(column)?.checks ?? [],
    renameConstraint: (key: string, from: string, to: string): void => {
      const table = tables.get(key);
      const check = table?.checks.get(from);

      if (table === undefined) {
        return;
      }

      remove(table, from);
      remove(table, to);

      if (check !== undefined) {
        check.name = to;
        check.column.checks.add(check);
        table.checks.set(to, check);
      }
    },
    renameColumn: (key: string, from: string, to: string): void => {
      const table = tables.get(key);
      const moving = table?.columns.get(from);

      if (table === undefined || moving === undefined || from === to) {
        return;
      }

      const there = table.columns.get(to);

      table.columns.delete(from);

      if (there === undefined) {
        table.columns.set(to, moving);
        return;
      }

      // The column's checks join those of the column now so named.
      const [larger, smaller] =
        there.checks.size < moving.checks.size
          ? [moving, there]
          : [there, moving];

      for (const check of smaller.checks) {
        check.column = larger;
        larger.checks.add(check);
      }

      table.columns.set(to, larger);
    },
    dropColumn: (key: string, column: string): void => {
      const table = tables.get(key);

      for (const check of table?.columns.get(column)?.checks ?? []) {
        table!.checks.delete(check.name);
      }

      table?.columns.delete(column);
    },
    /**
     * Relations of these names (without schema) created, renamed, moved or
     * dropped: tables of those names keep no checks, except the one a RENAME
     * TO renames, which keeps them under its new name.
     */
    touch: (
      objects: ReadonlySet<string>,
      renamed?: { from: string; to: string; object: string },
    ): void => {
      let moving: CheckedTable | undefined;
      const there = renamed === undefined ? undefined : tables.get(renamed.to);

      for (const object of objects) {
        for (const table of byObject.get(object) ?? []) {
          tables.delete(table.key);

          if (table.key === renamed?.from) {
            moving = table;
          }
        }

        byObject.delete(object);
      }

      if (moving !== undefined) {
        if (there !== undefined && there !== moving) {
          // Renamed onto a table that still has checks (which PostgreSQL
          // refuses): a check of a name both have proves nothing.
          tables.delete(there.key);
          byObject.get(there.object)?.delete(there);

          const [few, many] =
            there.checks.size < moving.checks.size
              ? [there, moving]
              : [moving, there];

          for (const name of [...few.checks.keys()]) {
            if (many.checks.has(name)) {
              remove(moving, name);
            }
          }
        }

        moving.key = renamed!.to;
        moving.object = renamed!.object;
        place(moving);
      }
    },
    clear: (): void => {
      tables.clear();
      byObject.clear();
    },
  };
};

/**
 * Code split where one of the keywords stands outside parentheses and quoted
 * names: the text before the first of them, then each keyword with the text
 * after it. The code's literals are already blanked.
 */
const splitClauses = (
  code: string,
  keywords: readonly string[],
): { head: string; clauses: Map<string, string> } => {
  const boundary = new RegExp(String.raw`\b(${keywords.join("|")})\b`, "iy");
  const found: { keyword: string; start: number; end: number }[] = [];
  let depth = 0;
  let quoted = false;

  for (let position = 0; position < code.length; position++) {
    const character = code[position];

    if (character === '"') {
      quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (!depth && !/[\w$]/.test(code[position - 1] ?? "")) {
      boundary.lastIndex = position;

      const keyword = boundary.exec(code);

      if (keyword) {
        found.push({
          keyword: keyword[1]!.toUpperCase(),
          start: position,
          end: position + keyword[0].length,
        });
        position += keyword[0].length - 1;
      }
    }
  }

  return {
    head: code.slice(0, found[0]?.start ?? code.length).trim(),
    clauses: new Map(
      found.map(({ keyword, end }, index) => [
        keyword,
        code.slice(end, found[index + 1]?.start ?? code.length).trim(),
      ]),
    ),
  };
};

/** Whether the parenthesis that opens the text closes at its end. */
const enclosed = (text: string): boolean => {
  if (!text.startsWith("(") || !text.endsWith(")")) {
    return false;
  }

  let depth = 0;
  let quoted = false;

  for (let position = 0; position < text.length; position++) {
    const character = text[position];

    if (character === '"') {
      quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (character === "(") {
      depth++;
    } else if (character === ")" && --depth === 0) {
      return position === text.length - 1;
    }
  }

  return false;
};

/** An expression without the parentheses around the whole of it. */
const bare = (expression: string): string => {
  const text = expression.trim();

  return enclosed(text) ? bare(text.slice(1, -1)) : text;
};

/**
 * Whether an expression (its literals blanked) cannot be NULL whatever the
 * row holds:
 *
 * - a string literal, a number, TRUE or FALSE;
 * - `type 'text'`, and a string literal under one cast (`'draft'::state`,
 *   `CAST('{}' AS jsonb)`): the type's input function reads the text, and
 *   an input function gives a value or fails;
 * - a number or boolean under one cast to a built-in number, text or
 *   boolean type (PLAIN_TYPE);
 * - a call that always gives a value (`now()`, `gen_random_uuid()`,
 *   `nextval(…)`);
 * - COALESCE with such an argument;
 * - any of these in parentheses.
 *
 * Nothing else. A cast of anything but a literal runs a conversion that may
 * give NULL for a value that is not (`'null'::jsonb::integer` is NULL in
 * PostgreSQL 18), and an expression over columns (`lower(name)`, `a + b`, a
 * CASE, a subquery, NULLIF) may be NULL as far as lint can tell, since it
 * does not know which columns hold NULL.
 */
const neverNull = (expression: string): boolean => {
  const text = bare(expression);

  if (
    STRING_LITERAL.test(text) ||
    PLAIN_LITERAL.test(text) ||
    NOT_NULL_CALL.test(text)
  ) {
    return true;
  }

  // A reserved word before a literal is no type: `NULL ''`, `NOT ''`.
  const typed = TYPED_LITERAL.exec(text)?.[1];

  if (typed !== undefined) {
    return !NOT_A_NAME.has(typed.toLowerCase());
  }

  const coalesce = /^COALESCE\s*(\([\s\S]*\))$/i.exec(text)?.[1];

  if (coalesce !== undefined && enclosed(coalesce)) {
    return splitActions(coalesce.slice(1, -1)).some(neverNull);
  }

  const called = CAST_CALL.exec(text);
  const cast =
    called && enclosed(text.slice(text.indexOf("(")))
      ? called
      : CAST_TO.exec(text);

  if (!cast) {
    return false;
  }

  const operand = bare(cast[1]!);

  return (
    STRING_LITERAL.test(operand) ||
    (PLAIN_LITERAL.test(operand) && PLAIN_TYPE.test(cast[2]!))
  );
};

/**
 * The columns a plain `UPDATE table SET column = value, …` leaves without a
 * NULL in any row, with the table by its parts: its schema, if one is
 * written, and its name.
 *
 * A column is filled when nothing lets a row keep its NULL: the UPDATE has
 * no ONLY (which leaves out the rows of partitions and child tables) and no
 * FROM (rows without a match stay as they are), it has no WHERE, or `WHERE
 * column IS NULL` on that very column, every assignment is a plain `column =
 * value` (no list of columns, field or array element), and the value cannot
 * be NULL (see neverNull). Undefined for anything else, a WITH query
 * included.
 *
 * Every name is read as PostgreSQL reads it (see plainName). The column of
 * the WHERE is the one it names only when it is quoted, when it is no word
 * PostgreSQL gives another meaning (`WHERE user IS NULL` is about the role),
 * or when it follows the name the table goes by in the statement: its alias
 * if it has one, else its own name.
 */
const filledColumns = (
  code: string,
):
  | { schema: string | undefined; name: string; columns: string[] }
  | undefined => {
  const update = code.match(UPDATED_TABLE);

  if (!update || update[1] !== undefined) {
    return undefined;
  }

  const { head, clauses } = splitClauses(update[4]!, [
    "FROM",
    "WHERE",
    "RETURNING",
  ]);
  const assignments = splitActions(head).map((assignment) =>
    assignment.match(ASSIGNMENT),
  );
  const table = (update[2]!.match(IDENTIFIERS) ?? []).map(plainName);
  const [schema, name] = table.length === 1 ? [undefined, table[0]] : table;
  const assigned = assignments.map((assignment) =>
    assignment ? plainName(assignment[1]!) : undefined,
  );
  // The name the table goes by in the statement.
  const exposed = update[3] === undefined ? name : plainName(update[3]);

  if (
    clauses.has("FROM") ||
    !assignments.length ||
    assigned.includes(undefined) ||
    table.includes(undefined) ||
    name === undefined ||
    exposed === undefined
  ) {
    return undefined;
  }

  const where = clauses.get("WHERE");
  const only =
    where === undefined
      ? undefined
      : new RegExp(
          String.raw`^\(*\s*(?:(${IDENTIFIER})\s*\.\s*)?(${IDENTIFIER})\s+IS\s+NULL\s*\)*$`,
          "i",
        ).exec(where);
  // The column the WHERE asks about, when it is one.
  const asked = !only
    ? undefined
    : only[1] === undefined
      ? plainName(only[2]!)
      : plainName(only[1]) === exposed
        ? identifierKey(only[2]!)
        : undefined;

  if (where !== undefined && asked === undefined) {
    return undefined;
  }

  return {
    schema,
    name,
    columns: assignments.flatMap((assignment, position) => {
      const column = assigned[position]!;

      return neverNull(assignment![2]!) &&
        // A column assigned twice is an error in PostgreSQL: no proof.
        assigned.indexOf(column) === assigned.lastIndexOf(column) &&
        (asked === undefined || column === asked)
        ? [column]
        : [];
    }),
  };
};

/** Keywords and unquoted identifiers of code whose literals are already blanked. */
const wordsOf = (code: string): string[] =>
  (
    code.replace(/"(?:[^"]|"")*"/g, " ").match(/[A-Za-z_][A-Za-z_0-9$]*/g) ?? []
  ).map((word) => word.toUpperCase());

/** The comma-separated actions of an ALTER TABLE, ignoring commas inside parentheses. */
const splitActions = (code: string): string[] => {
  const actions: string[] = [];
  let depth = 0;
  let start = 0;
  let quoted = false;

  for (let position = 0; position < code.length; position++) {
    const character = code[position];

    if (character === '"') {
      quoted = !quoted;
    } else if (quoted) {
      continue;
    } else if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (character === "," && !depth) {
      actions.push(code.slice(start, position).trim());
      start = position + 1;
    }
  }

  actions.push(code.slice(start).trim());

  return actions.filter(Boolean);
};

const levelOrder = { destructive: 0, blocking: 1, caution: 2 } as const;

/**
 * Reviews the SQL that will execute. Comments, strings and function bodies
 * never classify a statement, except the `-- symmetria: caution:` and
 * `-- symmetria: destructive:` notes generate writes on their own line, which
 * rate it as generate did (see CAUTION_NOTE and DESTRUCTIVE_NOTE), and the
 * `-- symmetria: reviewed:` note of an author (see REVIEWED_NOTE).
 */
export const lintMigrationSQL = (sql: string, name = "SQL"): SQLFinding[] => {
  const { statements, unplaced } = parseMigrationScript(sql);
  // Tables created earlier in the same migration are new and empty, so locks and
  // existing-row preconditions on them cannot block anything.
  const created = dottedNames(true);
  // Those of them no statement since can have written a row into: only for
  // these a SET NOT NULL cannot fail. A table created with its rows (CREATE
  // TABLE … AS) or before an INSERT is new, and may hold a NULL.
  const stillEmpty = new Set<string>();
  // Columns added earlier without a default hold only NULL, which every foreign key accepts.
  const nullColumns = dottedNames();
  // Columns added earlier whose rows each got their own value (an identity, a
  // volatile default): a unique key over one of them cannot fail.
  const distinctColumns = dottedNames();
  // Proofs that a column holds no NULL: an UPDATE earlier in the migration
  // filled it (see filledColumns) and no statement since can have put a
  // NULL back or changed what the names mean. Each keeps the table by its
  // parts (the schema, if one was written, and the name), the column and the
  // statement of the UPDATE. A proof is used only for a table whose parts
  // are the same, one by one; it ends on any doubt.
  let backfills: {
    readonly schema: string | undefined;
    readonly name: string;
    readonly column: string;
    readonly at: number;
  }[] = [];
  // Whether a statement so far created or switched a rule, a trigger or row
  // security, or ran code that may have (see HOOKS_WRITES).
  let hooked = false;
  // Columns retyped earlier: re-adding their keys and checks rebuilds what held before.
  const retyped = dottedNames();
  // Constraints and indexes dropped earlier in this migration.
  const dropped = new Set<string>();
  // Constraints dropped earlier, by table (following renames of the table).
  const droppedOn = new Map<string, Set<string>>();
  // Statements with a caution note on a shape generate writes it on.
  const cautioned = new Map<number, string>();
  // The indexes, and the constraints by table, each statement creates. An
  // index lives in the schema of its table.
  const creations = statements.map(({ code }) => {
    const index = code.match(CREATED_INDEX)?.[1];
    const target =
      index === undefined ? undefined : code.match(TARGET_TABLE)?.[1];
    const table = code.match(ALTER_TABLE);

    return {
      indexes: index
        ? [
            {
              name: objectKey(index),
              table: target === undefined ? undefined : objectKey(target),
              schema: target === undefined ? undefined : schemaKey(target),
              proof: !IF_NOT_EXISTS_INDEX.test(code),
            },
          ]
        : [],
      constraints: table
        ? splitActions(table[2]!).flatMap((action) => {
            const constraint = action.match(NAMED_CONSTRAINT)?.[1];

            return constraint
              ? [
                  {
                    table: objectKey(table[1]!),
                    schema: schemaKey(table[1]!),
                    name: objectKey(constraint),
                  },
                ]
              : [];
          })
        : [],
    };
  });
  // The indexes and constraints each statement drops: the names of all of
  // them (a DROP INDEX of a list included), the one index of a DROP INDEX
  // that names one, and the table and constraints of an ALTER TABLE.
  const drops = statements.map(({ code }) => {
    const indexes = code.match(DROPPED_INDEXES)?.[1];
    const table = code.match(ALTER_TABLE);
    const constraints = table
      ? splitActions(table[2]!).flatMap((action) => {
          const constraint = action.match(DROPPED_CONSTRAINT)?.[1];

          return constraint === undefined ? [] : [constraint];
        })
      : [];

    return {
      names: [
        ...(indexes
          ? splitActions(indexes).flatMap((name) =>
              OBJECT_NAME.test(name) ? [objectKey(name)] : [],
            )
          : []),
        ...constraints.map(objectKey),
      ],
      index: code.match(DROPPED_INDEX)?.[1],
      table: table?.[1],
      constraints,
    };
  });
  // Unqualified names resolve through search_path: once a statement changes
  // it, two of them on either side of it may name objects in different
  // schemas. pathsBefore[position] counts the statements before `position`
  // that change it, so an unqualified name written at `position` means the
  // same schema as one written at `from` (before it) when
  // pathsBefore[from + 1] equals pathsBefore[position].
  const pathsBefore = [0];

  statements.forEach((statement, position) => {
    pathsBefore.push(
      pathsBefore[position]! + (setsSearchPath(statement) ? 1 : 0),
    );
  });
  // What each statement does to relation names: those it creates, renames,
  // moves to another schema or drops (indexes and constraints included), the
  // rename of one, and whether it runs code that may do any of it.
  const relationChanges = statements.map(({ code }, position) => {
    const moved = code.match(MOVED_RELATION);
    const droppedRelations = code.match(DROPPED_RELATIONS)?.[1];
    const names = [
      code.match(CREATED_RELATION)?.[1],
      code.match(SELECTED_INTO)?.[1],
      moved?.[1],
      moved?.[2],
      ...(droppedRelations === undefined
        ? []
        : splitActions(droppedRelations).filter((name) =>
            OBJECT_NAME.test(name),
          )),
    ].flatMap((name) => (name === undefined ? [] : [name]));

    return {
      names,
      moved,
      dropped: droppedRelations !== undefined,
      opaque: OPAQUE.test(code) || SCHEMA_CHANGE.test(code),
      touched: new Set([...names.map(objectKey), ...drops[position]!.names]),
    };
  });
  const pathChangedBetween = (from: number, to: number): boolean =>
    to - from > 1 && pathsBefore[to]! > pathsBefore[from + 1]!;
  // The table each ALTER TABLE … RENAME TO renames (its schema and name), and
  // its new name.
  const tableRenames = statements.map(({ code }) => {
    const table = code.match(ALTER_TABLE);
    const actions = table ? splitActions(table[2]!) : [];
    const to =
      actions.length === 1 ? actions[0]!.match(RENAMED_TABLE)?.[1] : undefined;

    return to === undefined
      ? undefined
      : {
          schema: schemaKey(table![1]!),
          from: objectKey(table![1]!),
          to: objectKey(to),
        };
  });
  // Where each name is first dropped.
  const firstRemoval = new Map<string, number>();

  drops.forEach(({ names }, at) => {
    for (const name of names) {
      if (!firstRemoval.has(name)) {
        firstRemoval.set(name, at);
      }
    }
  });

  // The names of the indexes and constraints each statement drops that an
  // earlier statement surely created (harmless), and of those a later
  // statement creates again (rebuilt). One pass over the file finds each.
  const harmless = new Map<number, Set<string>>();
  const rebuilt = new Map<number, Set<string>>();
  const mark = (
    marks: Map<number, Set<string>>,
    position: number,
    name: string,
  ): void => {
    const names = marks.get(position);

    if (names === undefined) {
      marks.set(position, new Set([name]));
    } else {
      names.add(name);
    }
  };

  {
    /**
     * Lint follows each index the migration surely created, and each table
     * it created a constraint or an index on, by name and schema from the
     * statement after the creation on. A rename (any ALTER … RENAME TO)
     * takes what is followed under the name in its schema to the new name.
     * Everything under a name is lost once the name may reach another
     * object: a rename of it, or into it, in a schema that may be its own,
     * a relation of that name created, dropped or moved to another schema,
     * an index or constraint of that name dropped, or code lint cannot
     * read. A table moved to another schema takes its indexes along: they
     * are lost too, as are those whose table lint no longer follows.
     */
    type Index = { readonly at: number; lost: boolean };
    type Followed = {
      /** The indexes under this name, oldest first; `live`: the first not lost. */
      readonly indexes: Index[];
      live: number;
      /** The constraints created on the table of this name. */
      readonly constraints: Set<string>;
      /** The indexes created on the table of this name. */
      readonly onTable: Index[];
    };
    const followed = bySchema<Followed>();
    // Indexes whose table lint no longer follows: any table moved to
    // another schema may be theirs.
    let unplaced: Index[][] = [];
    const followedAt = (
      name: string,
      schema: string | undefined,
      path: number,
    ): Followed => {
      const found = followed.get(name, schema, path);

      if (found !== undefined) {
        return found;
      }

      const added = {
        indexes: [],
        live: 0,
        constraints: new Set<string>(),
        onTable: [],
      };

      followed.set(name, schema, path, added);

      return added;
    };
    const unfollow = (lost: readonly Followed[]): void => {
      for (const { onTable } of lost) {
        unplaced.push(onTable);
      }
    };
    const lose = (lists: readonly (readonly Index[])[]): void => {
      for (const list of lists) {
        for (const index of list) {
          index.lost = true;
        }
      }
    };

    statements.forEach((_, position) => {
      const path = pathsBefore[position]!;
      const { index, table, constraints } = drops[position]!;

      // The drops, against what the statements before this one created:
      // not a creation after the first drop of the dropped name.
      if (index !== undefined) {
        const name = objectKey(index);
        const found = followed.get(name, schemaKey(index), path);

        if (found !== undefined) {
          while (found.indexes[found.live]?.lost) {
            found.live++;
          }

          const oldest = found.indexes[found.live];

          if (
            oldest !== undefined &&
            !((firstRemoval.get(name) ?? Number.POSITIVE_INFINITY) < oldest.at)
          ) {
            mark(harmless, position, name);
          }
        }
      }

      if (table !== undefined && constraints.length > 0) {
        const found = followed.get(objectKey(table), schemaKey(table), path);

        for (const constraint of constraints) {
          if (found?.constraints.has(objectKey(constraint))) {
            mark(harmless, position, objectKey(constraint));
          }
        }
      }

      // What the statement does to the names of relations.
      const change = relationChanges[position]!;

      if (change.opaque) {
        followed.clear();
        unplaced = [];
      } else if (change.moved?.[2] !== undefined) {
        const schema = schemaKey(change.moved[1]!);
        const from = objectKey(change.moved[1]!);
        const into = objectKey(change.moved[2]);

        if (from !== into) {
          const renamed = followed.take(from, schema, path);

          unfollow(followed.takeUncertain(from, schema, path));
          unfollow(followed.takeMaybe(into, schema, path));

          if (renamed !== undefined) {
            followed.set(into, schema, path, renamed);
          }
        }
      } else {
        if (change.moved) {
          lose(unplaced);
          unplaced = [];
          lose(
            followed
              .takeMaybe(
                objectKey(change.moved[1]!),
                schemaKey(change.moved[1]!),
                path,
              )
              .map(({ onTable }) => onTable),
          );
        }

        for (const name of change.touched) {
          unfollow(followed.takeAll(name));
        }
      }

      // What it creates: an index only without IF NOT EXISTS, a constraint
      // only before the first drop of its name.
      const after = pathsBefore[position + 1]!;

      for (const created of creations[position]!.indexes) {
        if (created.proof) {
          const index = { at: position, lost: false };

          followedAt(created.name, created.schema, after).indexes.push(index);

          if (created.table === undefined) {
            unplaced.push([index]);
          } else {
            followedAt(created.table, created.schema, after).onTable.push(
              index,
            );
          }
        }
      }

      for (const created of creations[position]!.constraints) {
        if (
          !(
            (firstRemoval.get(created.name) ?? Number.POSITIVE_INFINITY) <
            position
          )
        ) {
          followedAt(created.table, created.schema, after).constraints.add(
            created.name,
          );
        }
      }
    });
  }

  {
    /**
     * Drops wait for a later creation of their name. An index's needs the
     * same schema; a constraint's, its table, which lint follows by name and
     * schema through ALTER TABLE … RENAME TO (lost when the rename may or
     * may not be of it) and loses when it may move to another schema.
     */
    type Waiting = { readonly names: Map<string, number[]>; size: number };
    const indexDrops = bySchema<number[]>();
    const constraintDrops = bySchema<Waiting>();
    const rebuild = (positions: readonly number[], name: string): void => {
      for (const at of positions) {
        mark(rebuilt, at, name);
      }
    };

    statements.forEach((_, position) => {
      const path = pathsBefore[position]!;
      const { indexes, constraints } = creations[position]!;

      for (const created of [...indexes, ...constraints]) {
        const dropped = indexDrops.take(created.name, created.schema, path);

        if (dropped !== undefined) {
          rebuild(dropped, created.name);
        }

        const waiting =
          created.table === undefined
            ? undefined
            : constraintDrops.get(created.table, created.schema, path);
        const onTable = waiting?.names.get(created.name);

        if (onTable !== undefined) {
          rebuild(onTable, created.name);
          waiting!.names.delete(created.name);
          waiting!.size -= onTable.length;
        }
      }

      const after = pathsBefore[position + 1]!;
      const { index, table, constraints: dropped } = drops[position]!;

      if (index !== undefined) {
        const name = objectKey(index);
        const schema = schemaKey(index);
        const waiting = indexDrops.get(name, schema, after);

        if (waiting === undefined) {
          indexDrops.set(name, schema, after, [position]);
        } else {
          waiting.push(position);
        }
      }

      const again = new Set(constraints.map((created) => created.name));

      for (const constraint of dropped) {
        const name = objectKey(constraint);

        // Created again in the same statement, so on the same table.
        if (again.has(name)) {
          mark(rebuilt, position, name);
          continue;
        }

        const [object, schema] = [objectKey(table!), schemaKey(table!)];
        let waiting = constraintDrops.get(object, schema, after);

        if (waiting === undefined) {
          waiting = { names: new Map(), size: 0 };
          constraintDrops.set(object, schema, after, waiting);
        }

        const positions = waiting.names.get(name);

        if (positions === undefined) {
          waiting.names.set(name, [position]);
        } else {
          positions.push(position);
        }

        waiting.size++;
      }

      const renamed = tableRenames[position];

      if (renamed !== undefined && renamed.from !== renamed.to) {
        const moving = constraintDrops.take(renamed.from, renamed.schema, path);

        constraintDrops.takeUncertain(renamed.from, renamed.schema, path);

        const there = constraintDrops.get(renamed.to, renamed.schema, path);

        if (moving !== undefined && there === undefined) {
          constraintDrops.set(renamed.to, renamed.schema, path, moving);
        } else if (moving !== undefined && there !== undefined) {
          // Both wait on the renamed table now: the smaller joins the larger.
          const [larger, smaller] =
            there.size < moving.size ? [moving, there] : [there, moving];

          for (const [name, positions] of smaller.names) {
            const joined = larger.names.get(name);

            if (joined === undefined) {
              larger.names.set(name, positions);
            } else {
              for (const at of positions) {
                joined.push(at);
              }
            }
          }

          larger.size += smaller.size;
          constraintDrops.set(renamed.to, renamed.schema, path, larger);
        }
      }

      const moved = relationChanges[position]!.moved;

      if (moved && moved[2] === undefined) {
        constraintDrops.takeMaybe(
          objectKey(moved[1]!),
          schemaKey(moved[1]!),
          path,
        );
      }
    });
  }

  /**
   * An index, or a constraint of the table, that a statement before
   * `position` created: dropping it removes nothing that was there before the
   * migration, as when --online drops the CHECK that set NOT NULL. Only a
   * creation that would fail on an existing object proves it new: not CREATE
   * INDEX IF NOT EXISTS, nor one after a drop of that name, nor one in a
   * schema that may be another, nor one lint lost track of (see above).
   */
  const createdBefore = (position: number, dropped: string): boolean =>
    harmless.get(position)?.has(objectKey(dropped)) ?? false;
  /**
   * Whether this statement or a later one creates the dropped index, or the
   * dropped constraint of the table (under the table's later names), again
   * in the same schema: dropping it first rebuilds it rather than removing it.
   */
  const createdAgain = (position: number, dropped: string): boolean =>
    rebuilt.get(position)?.has(objectKey(dropped)) ?? false;
  // CHECK (column IS NOT NULL) constraints added in this migration.
  const checks = notNullChecks();

  /** Tables dropped so far and not created again. */
  const droppedTables = new Set<string>();

  const findings = statements.flatMap(
    ({ words, code, notes }, position): SQLFinding[] => {
      const text = words.join(" ");
      // A table this migration dropped is not there: CREATE TABLE IF NOT
      // EXISTS creates it then, new and empty, as CREATE TABLE does.
      const absent = code.match(CREATED_IF_ABSENT)?.[1];
      const createdTable =
        code.match(CREATED_TABLE)?.[1] ??
        (absent !== undefined && droppedTables.has(tableKey(absent))
          ? absent
          : undefined);

      if (createdTable) {
        created.add(tableKey(createdTable));
        stillEmpty.add(tableKey(createdTable));
        droppedTables.delete(tableKey(createdTable));
      }

      const tablesDropped = code.match(DROPPED_TABLES)?.[1]?.split(",");

      if (tablesDropped) {
        for (const name of tablesDropped) {
          droppedTables.add(tableKey(name.trim()));
        }
      } else if (droppedTables.size) {
        // The name may be taken again before CREATE TABLE IF NOT EXISTS
        // comes: by a statement that names it (RENAME TO, SELECT INTO, a
        // view, an index or a sequence of that name), or by code whose text
        // lint does not read (DO, a function called from SELECT or CALL).
        if (RUNS_CODE.test(code)) {
          droppedTables.clear();
        } else {
          const named = new Set(
            (code.match(IDENTIFIERS) ?? []).map(identifierKey),
          );

          for (const key of droppedTables) {
            if (named.has(key.split(".").at(-1)!)) {
              droppedTables.delete(key);
            }
          }
        }
      }

      const target = code.match(TARGET_TABLE)?.[1];
      const table = target === undefined ? undefined : tableKey(target);
      const newTable = table !== undefined && created.has(table);
      const column = (name: string) => `${table}.${identifierKey(name)}`;

      /**
       * Forgets what lint knows of the columns added earlier (of one table, or
       * of all): a statement may have written them, as the backfill between
       * ADD COLUMN and a key does.
       */
      const forget = (prefix?: string): void => {
        for (const known of [nullColumns, distinctColumns]) {
          if (prefix === undefined) {
            known.clear();
          } else {
            known.deletePart(prefix);
          }
        }
      };

      if (!ALTER_TABLE.test(code) && !KEEPS_VALUES.test(text)) {
        forget();
        stillEmpty.clear();
      }

      /**
       * What the statement does to the proofs that a column holds no NULL.
       * They stand only after a statement that writes no row and renames
       * nothing (KEEPS_BACKFILL). A column added, dropped or changed with an
       * expression ends the proofs of columns of that name, in any table,
       * since the statement reaches child tables and partitions too.
       * Everything else ends all of them: an INSERT, UPDATE, DELETE, MERGE
       * or COPY (rows arrive or change directly, through a partition or a
       * view, or get NULL from a foreign key), a rename of a table or a
       * column, ATTACH PARTITION and INHERIT, code lint cannot read, and
       * any statement it does not know. A relation created, moved or
       * dropped ends the proofs of tables of that name. All of it is done
       * before the statement's own actions are rated: PostgreSQL does not
       * run the actions of one ALTER TABLE in the order they are written.
       */

      // A rule, a trigger or row security decides what an UPDATE writes,
      // and lint follows none of them to a table (a partition has those of
      // its parent, a view its own): from the first one this migration
      // creates, switches or may create in code lint cannot read, no UPDATE
      // of it proves anything.
      if (
        relationChanges[position]!.opaque ||
        HOOKS_WRITES.test(text) ||
        (ALTER_TABLE.test(code) &&
          splitActions(code.match(ALTER_TABLE)![2]!).some((action) =>
            HOOKS_WRITES_ACTION.test(wordsOf(action).join(" ")),
          ))
      ) {
        hooked = true;
        backfills = [];
      }

      if (backfills.length) {
        const change = relationChanges[position]!;
        const alteration = code.match(ALTER_TABLE);

        if (change.opaque || change.moved) {
          backfills = [];
        } else if (alteration) {
          for (const action of splitActions(alteration[2]!)) {
            const actionText = wordsOf(action).join(" ");
            const changed = action.match(ALTERED_COLUMN);
            const named = changed
              ? KEEPS_COLUMN_VALUES.test(wordsOf(changed[2]!).join(" "))
                ? undefined
                : changed[1]
              : /^ADD\b/.test(actionText)
                ? action.match(ADDED_COLUMN)?.[1]
                : action.match(DROPPED_COLUMN)?.[1];

            if (
              !KEEPS_BACKFILL_ACTION.test(actionText) ||
              (/^DROP\b/.test(actionText) &&
                named === undefined &&
                !DROPPED_CONSTRAINT.test(action))
            ) {
              backfills = [];
            } else if (named !== undefined) {
              backfills = backfills.filter(
                (backfill) => backfill.column !== identifierKey(named),
              );
            }
          }
        } else if (!KEEPS_BACKFILL.test(text)) {
          backfills = [];
        }

        if (change.names.length) {
          const objects = new Set(change.names.map(objectKey));

          backfills = backfills.filter(
            (backfill) => !objects.has(backfill.name),
          );
        }
      }

      // The UPDATE that fills columns starts their proofs.
      const filled = hooked ? undefined : filledColumns(code);

      for (const filledColumn of filled?.columns ?? []) {
        backfills.push({
          schema: filled!.schema,
          name: filled!.name,
          column: filledColumn,
          at: position,
        });
      }

      // A relation created, renamed, moved or dropped: a name a NOT NULL
      // proof was made under may now reach another table, or none, so the
      // proofs of tables of that name go. A table's own RENAME TO takes its
      // proofs along under the new name. A DO block, CALL or EXECUTE, or a
      // schema renamed or dropped, may have done any of it.
      const {
        names: relations,
        moved,
        dropped: dropsRelations,
        opaque,
      } = relationChanges[position]!;

      if (opaque) {
        checks.clear();
      } else if (relations.length) {
        const objects = new Set(relations.map(objectKey));
        const renamed =
          moved?.[2] !== undefined && /^\s*ALTER\s+TABLE\b/i.test(code)
            ? {
                from: tableKey(moved[1]!),
                // RENAME TO keeps the schema, as tableKey() spells it.
                to: [schemaKey(moved[1]!), objectKey(moved[2])]
                  .filter((part) => part !== undefined)
                  .join("."),
                object: objectKey(moved[2]),
              }
            : undefined;

        checks.touch(objects, renamed);

        // A table created in this migration, renamed or dropped: its name
        // no longer stands for a new, empty table, nor its added columns
        // for columns that hold only NULL or their own values.
        if (moved || dropsRelations) {
          const wasCreated = renamed !== undefined && created.has(renamed.from);
          const wasEmpty = wasCreated && stillEmpty.has(renamed!.from);

          for (const name of relations) {
            forget(tableKey(name));
            created.deletePart(objectKey(name));
            stillEmpty.delete(tableKey(name));
          }

          if (wasCreated) {
            created.add(renamed!.to);
          }

          if (wasEmpty) {
            stillEmpty.add(renamed!.to);
          }
        }
      }

      const finding = (
        level: SQLFinding["level"],
        message: string,
        advice: string,
      ): SQLFinding => ({
        level,
        table: name,
        migration: name,
        statement: position + 1,
        message: `Statement ${position + 1}: ${message}`,
        advice,
      });

      const rebuild = finding(
        "caution",
        "Rebuilds a constraint or index that this migration creates again.",
        "The rebuild scans the table under a lock; on large tables prefer a rename or a concurrent build.",
      );
      const destructive = finding(
        "destructive",
        "Removes data or a database object.",
        "Review the exact SQL and deploy dependent application changes first.",
      );
      const review = finding(
        "caution",
        "Contains a schema change, data operation or executable SQL requiring review.",
        "Verify locks, data preconditions and the upgrade against representative data. SQL lint does not analyze function bodies.",
      );
      const unique = finding(
        "blocking",
        "Requires unique existing values.",
        "Check and resolve duplicates before applying.",
      );

      /**
       * A unique key over columns added in this migration whose existing rows
       * each got their own value, or (a UNIQUE key, which accepts NULLs) hold
       * only NULL: it cannot fail. Not a key written NULLS NOT DISTINCT over
       * columns of NULLs: it counts two NULLs as the same value, so the
       * second row of the table already breaks it.
       */
      const freshKey = (
        keys: readonly string[] | undefined,
        primary: boolean,
        nullsEqual: boolean,
      ): boolean =>
        !!keys?.length &&
        (primary
          ? keys.some((key) => distinctColumns.has(column(key))) &&
            !keys.some((key) => nullColumns.has(column(key)))
          : keys.some((key) => distinctColumns.has(column(key))) ||
            (!nullsEqual && keys.every((key) => nullColumns.has(column(key)))));
      const fresh = /^CREATE UNIQUE INDEX CONCURRENTLY\b/.test(text)
        ? finding(
            "caution",
            "Builds a unique index CONCURRENTLY on columns added in this migration, whose existing rows hold distinct values or NULL; reads and writes go on while it builds.",
            "If the build fails, it leaves an invalid index: drop it before running the migration again.",
          )
        : finding(
            "caution",
            "Builds a unique index on columns added in this migration, whose existing rows hold distinct values or NULL; it blocks writes while it builds.",
            "On a large table run the migration in a quiet hour.",
          );

      /** A key or check dropped earlier and added again after its columns changed type. */
      const rebuiltAfterRetype = (
        constraint: string | undefined,
        keys: string[] | undefined,
      ): boolean =>
        constraint !== undefined &&
        dropped.has(objectKey(constraint)) &&
        (keys
          ? keys.length > 0 && keys.every((key) => retyped.has(column(key)))
          : retyped.hasPart(`${table}`));

      const alteration = code.match(ALTER_TABLE);
      const actions = alteration ? splitActions(alteration[2]!) : [];
      const note = noteText(
        notes.map(({ text: written }) => written),
        CAUTION_LINE,
      );

      if (note !== undefined) {
        const only = actions.length === 1 ? actions[0]! : undefined;
        const key = only?.match(NOTED_KEY)?.[1];
        const droppedConstraint = only?.match(DROPPED_CONSTRAINT)?.[1];
        // The key's columns may have been renamed since, and with them its
        // name: a constraint dropped earlier on the table is what counts.
        const keyDropped =
          key !== undefined && (droppedOn.get(table!)?.size ?? 0) > 0;

        if (
          alteration
            ? keyDropped ||
              (droppedConstraint !== undefined && !/\bCASCADE\b/i.test(only!))
            : NOTED_DROP.test(code)
        ) {
          cautioned.set(position + 1, note);
        }
      }

      // A renamed table keeps what was dropped on it.
      const renamedTo =
        actions.length === 1
          ? actions[0]!.match(RENAMED_TABLE)?.[1]
          : undefined;

      if (renamedTo !== undefined && droppedOn.has(table!)) {
        droppedOn.set(tableKey(renamedTo), droppedOn.get(table!)!);
        droppedOn.delete(table!);
      }

      const renamedColumn =
        actions.length === 1 ? actions[0]!.match(RENAMED_COLUMN) : undefined;

      if (renamedColumn) {
        checks.renameColumn(
          `${table}`,
          identifierKey(renamedColumn[1]!),
          identifierKey(renamedColumn[2]!),
        );
      }

      const renamedConstraint =
        actions.length === 1
          ? actions[0]!.match(RENAMED_CONSTRAINT)
          : undefined;

      if (renamedConstraint) {
        checks.renameConstraint(
          `${table}`,
          objectKey(renamedConstraint[1]!),
          objectKey(renamedConstraint[2]!),
        );
      }

      // Renames change the catalog only, under a brief ACCESS EXCLUSIVE lock. The
      // action itself has to be RENAME: a table or column may be called `rename`.
      if (
        RENAMED_OBJECT.test(code) ||
        (actions.length > 0 && actions.every((action) => RENAME.test(action)))
      ) {
        return [];
      }

      if (alteration) {
        const findings = actions.flatMap((action): SQLFinding[] => {
          const actionWords = wordsOf(action);
          const actionText = actionWords.join(" ");
          const changed = action.match(ALTERED_COLUMN);

          // A type change (its USING) or another expression may write the column.
          if (changed) {
            if (!KEEPS_COLUMN_VALUES.test(wordsOf(changed[2]!).join(" "))) {
              nullColumns.delete(column(changed[1]!));
              distinctColumns.delete(column(changed[1]!));
            }
          } else if (!KEEPS_TABLE_VALUES.test(actionText)) {
            forget(table);
          }

          const check = action.match(NOT_NULL_CHECK);
          // The column the CHECK is about: none for an unquoted word that
          // PostgreSQL reads as something else (`CHECK (user IS NOT NULL)`
          // is about the session's role).
          const checked = check ? plainName(check[2]!) : undefined;

          if (check && checked !== undefined) {
            checks.add(
              `${table}`,
              objectKey(alteration[1]!),
              {
                name: objectKey(check[1]!),
                valid: check[3] === undefined,
                since: position,
                qualified: schemaKey(alteration[1]!) !== undefined,
              },
              checked,
            );
          }

          const validated = action.match(VALIDATED_CONSTRAINT)?.[1];

          if (validated !== undefined) {
            const entry = checks.get(`${table}`, objectKey(validated));

            if (entry) {
              entry.valid = true;
            }
          }

          const droppedConstraint = action.match(DROPPED_CONSTRAINT)?.[1];

          if (
            droppedConstraint !== undefined &&
            createdBefore(position, droppedConstraint)
          ) {
            checks.delete(`${table}`, objectKey(droppedConstraint));

            return [];
          }

          if (droppedConstraint !== undefined) {
            checks.delete(`${table}`, objectKey(droppedConstraint));
            dropped.add(objectKey(droppedConstraint));
            droppedOn.set(
              table!,
              (droppedOn.get(table!) ?? new Set()).add(
                objectKey(droppedConstraint),
              ),
            );

            return createdAgain(position, droppedConstraint)
              ? [rebuild]
              : [destructive];
          }

          const droppedColumn = action.match(DROPPED_COLUMN)?.[1];

          if (droppedColumn !== undefined) {
            checks.dropColumn(`${table}`, identifierKey(droppedColumn));
          }

          if (/\bDROP(?:$| (?!DEFAULT\b|NOT\b|IDENTITY\b))/.test(actionText)) {
            return [destructive];
          }

          const altered = action.match(ALTERED_COLUMN);
          const alteredText = altered ? wordsOf(altered[2]!).join(" ") : "";
          const retypes = /^(?:SET DATA )?TYPE\b/.test(alteredText);

          if (retypes) {
            retyped.add(column(altered![1]!));
          }

          if (retypes && cutsStrings(altered![2]!)) {
            return [
              finding(
                "destructive",
                "USING casts explicitly to a length-limited string type, which cuts longer values instead of failing.",
                "Leave USING out (or cast to text) so PostgreSQL refuses values that do not fit, unless the column only gets longer.",
              ),
            ];
          }

          if (retypes && !newTable && EMPTYING_CAST.test(altered![2]!)) {
            return [
              finding(
                "destructive",
                "USING gives every row the same value (NULL or a constant): every existing value is lost.",
                "Convert the values in USING, or copy the column first if its values are no longer needed.",
              ),
            ];
          }

          if (
            newTable &&
            (!/^SET NOT NULL\b/.test(alteredText) || stillEmpty.has(table!))
          ) {
            return [];
          }

          if (/^SET NOT NULL\b/.test(alteredText)) {
            // A valid CHECK that the column is not NULL proves it: PostgreSQL
            // skips the scan, and the statement cannot fail. Not when
            // search_path changed in between and the table is unqualified.
            for (const entry of checks.of(
              `${table}`,
              identifierKey(altered![1]!),
            )) {
              if (
                entry.valid &&
                (entry.qualified || !pathChangedBetween(entry.since, position))
              ) {
                return [];
              }
            }

            // An UPDATE earlier in the migration left no NULL in the column,
            // and nothing since can have put one back: what the advice below
            // asks for. The same table, part by part (the same schema, or
            // none in both and the same search_path), and the same column,
            // each name as PostgreSQL reads it. The scan under the lock
            // stays.
            const parts = (alteration[1]!.match(IDENTIFIERS) ?? []).map(
              plainName,
            );
            const [ofSchema, ofTable] =
              parts.length === 1 ? [undefined, parts[0]] : parts;
            const notNull = plainName(altered![1]!);
            const backfill = backfills.find(
              (proof) =>
                proof.schema === ofSchema &&
                proof.name === ofTable &&
                proof.column === notNull &&
                (proof.schema !== undefined ||
                  !pathChangedBetween(proof.at, position)),
            );

            if (backfill !== undefined) {
              return [
                finding(
                  "caution",
                  `Sets NOT NULL on a column that statement ${backfill.at + 1} of this migration fills in every row; PostgreSQL scans the table under a lock that blocks reads and writes, and the statement fails if a row holds NULL after all (one that another session wrote after the backfill, or that a trigger changed).`,
                  "On a large table prove it first with CHECK (column IS NOT NULL) NOT VALID and VALIDATE CONSTRAINT, as generate --online writes it; SET NOT NULL then skips the scan.",
                ),
              ];
            }

            return [
              finding(
                "blocking",
                "Requires non-null values in existing rows.",
                "Fill the column right before this statement: an UPDATE of the whole table (no WHERE, or WHERE the column IS NULL) that sets a value which cannot be NULL (a constant, now(), COALESCE(…, constant)). Or prove it with a validated CHECK (column IS NOT NULL). A statement you have checked takes a `-- symmetria: reviewed: <reason>` line directly above it.",
              ),
            ];
          }

          if (retypes) {
            return [
              finding(
                "caution",
                "Changing a column type rewrites the table under an ACCESS EXCLUSIVE lock unless the cast is binary-coercible.",
                "Expect downtime proportional to table size; for large tables add a new column, backfill and switch.",
              ),
            ];
          }

          // A column default applies to future rows only: a catalog change.
          if (/^(?:SET|DROP) DEFAULT\b/.test(alteredText)) {
            return [];
          }

          if (/^VALIDATE CONSTRAINT\b/.test(actionText)) {
            return [
              finding(
                "caution",
                "Validates a constraint against every existing row under a SHARE UPDATE EXCLUSIVE lock, which lets reads and writes go on; the statement fails when a row violates it.",
                "Fix violating rows before the migration runs.",
              ),
            ];
          }

          if (!/^ADD\b/.test(actionText)) {
            return [review];
          }

          // Table constraints may be named (ADD CONSTRAINT …) or anonymous
          // (ADD PRIMARY KEY …); everything else adds a column.
          if (
            /^ADD (?:CONSTRAINT|PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY|EXCLUDE)\b/.test(
              actionText,
            )
          ) {
            const constraint = action.match(NAMED_CONSTRAINT)?.[1];
            const keys =
              action.match(KEY_COLUMNS)?.[1]!.match(IDENTIFIERS) ?? undefined;

            if (/\b(?:UNIQUE|PRIMARY KEY)\b/.test(actionText)) {
              if (/\bUSING INDEX\b/.test(actionText)) {
                return KEY_USING_INDEX.test(action)
                  ? [
                      finding(
                        "caution",
                        "Makes an existing unique index the UNIQUE constraint: a catalog change under a brief ACCESS EXCLUSIVE lock, with no table scan.",
                        "The index must be valid: build it with CREATE UNIQUE INDEX CONCURRENTLY first.",
                      ),
                    ]
                  : [review];
              }

              if (
                freshKey(
                  keys,
                  /\bPRIMARY KEY\b/.test(actionText),
                  NULLS_EQUAL.test(actionText),
                )
              ) {
                return [fresh];
              }

              return rebuiltAfterRetype(constraint, keys ?? [])
                ? [
                    finding(
                      "caution",
                      "Rebuilds a key dropped earlier in this migration after its columns change type.",
                      "The rebuild scans the table under an ACCESS EXCLUSIVE lock; it fails only if the conversion makes existing values collide.",
                    ),
                  ]
                : [unique];
            }

            const foreign = /\bFOREIGN KEY\b/.test(actionText);

            if (/\bNOT VALID\b/.test(actionText)) {
              return [
                finding(
                  "caution",
                  `Adds a ${foreign ? "foreign key" : /\bCHECK\b/.test(actionText) ? "CHECK constraint" : "constraint"} NOT VALID: rows written from now on are checked, existing rows only when VALIDATE CONSTRAINT runs; adding it takes a brief lock.`,
                  "Validate it in a later statement or migration; VALIDATE CONSTRAINT fails when an existing row violates it.",
                ),
              ];
            }

            if (
              foreign &&
              !!keys?.length &&
              keys.every((key) => nullColumns.has(column(key)))
            ) {
              return [review];
            }

            if (foreign || /\bCHECK\b/.test(actionText)) {
              return rebuiltAfterRetype(constraint, foreign ? keys : undefined)
                ? [rebuild]
                : [
                    finding(
                      "blocking",
                      `Adds a ${foreign ? "foreign key" : "CHECK constraint"} that validates every existing row under a lock; the statement fails when a row violates it.`,
                      "Add it NOT VALID, then run VALIDATE CONSTRAINT in a later statement or migration, which takes a lighter lock.",
                    ),
                  ];
            }

            return [review];
          }

          const added = action.match(ADDED_COLUMN);
          const definition = added ? wordsOf(added[2]!).join(" ") : actionText;
          // Existing rows get a value: a default (not NULL), an identity, a
          // serial or a stored expression. Without one they hold NULL.
          const generated = GENERATED_VALUES.test(definition);
          const filled =
            generated ||
            (/\bDEFAULT\b/.test(definition) &&
              !/\bDEFAULT NULL\b/.test(definition));
          const distinct =
            SERIAL_VALUES.test(definition) ||
            DISTINCT_DEFAULT.test(added?.[2] ?? action);
          const key = /\bPRIMARY KEY\b/.test(definition);
          const results: SQLFinding[] = [];

          if (!filled && (key || /\bNOT NULL\b/.test(definition))) {
            results.push(
              finding(
                "blocking",
                "Requires non-null values in existing rows.",
                "Backfill first, then validate the constraint.",
              ),
            );
          }

          if (filled && !distinct && (key || /\bUNIQUE\b/.test(definition))) {
            results.push(unique);
          }

          // A column-level REFERENCES or CHECK validates the value every
          // existing row gets; NULL passes both.
          for (const [word, kind] of [
            ["REFERENCES", "foreign key"],
            ["CHECK", "CHECK constraint"],
          ] as const) {
            if (filled && new RegExp(`\\b${word}\\b`).test(definition)) {
              results.push(
                finding(
                  "blocking",
                  `Adds a ${kind} that validates every existing row under a lock; the statement fails when a row violates it.`,
                  "Add the column first, then the constraint NOT VALID, and run VALIDATE CONSTRAINT in a later statement or migration.",
                ),
              );
            }
          }

          if (generated) {
            results.push(
              finding(
                "caution",
                "An identity, serial or stored generated column rewrites every existing row.",
                "Add a plain column, backfill in batches, then attach the identity or expression.",
              ),
            );
          } else if (VOLATILE_DEFAULT.test(definition)) {
            results.push(
              finding(
                "caution",
                "A volatile default rewrites every existing row.",
                "Add the column without the default, backfill in batches, then set the default.",
              ),
            );
          }

          if (added && !filled) {
            nullColumns.add(column(added[1]!));
          }

          if (added && distinct) {
            distinctColumns.add(column(added[1]!));
          }

          return results;
        });

        return findings
          .filter(
            (entry, index) =>
              findings.findIndex(
                (other) =>
                  other.level === entry.level &&
                  other.message === entry.message,
              ) === index,
          )
          .sort(
            (left, right) => levelOrder[left.level] - levelOrder[right.level],
          );
      }

      const droppedIndex = code.match(DROPPED_INDEX)?.[1];

      if (droppedIndex !== undefined && createdBefore(position, droppedIndex)) {
        return [];
      }

      if (droppedIndex !== undefined) {
        dropped.add(objectKey(droppedIndex));

        return createdAgain(position, droppedIndex) ? [rebuild] : [destructive];
      }

      if (
        /^(DROP|TRUNCATE|DELETE)\b/.test(text) ||
        /^(?:WITH|MERGE)\b.*\bDELETE\b/.test(text)
      ) {
        return [destructive];
      }

      if (newTable) {
        return [];
      }

      if (/^CREATE UNIQUE INDEX\b/.test(text)) {
        const index = code.match(CREATED_INDEX)?.[1];

        if (
          freshKey(
            code.match(INDEX_COLUMNS)?.[1]?.match(IDENTIFIERS) ?? undefined,
            false,
            NULLS_EQUAL.test(text),
          )
        ) {
          return [fresh];
        }

        return index !== undefined &&
          dropped.has(objectKey(index)) &&
          retyped.hasPart(`${table}`)
          ? [rebuild]
          : [unique];
      }

      if (/^CREATE INDEX\b/.test(text) && !words.includes("CONCURRENTLY")) {
        return [
          finding(
            "caution",
            "Index construction blocks writes.",
            "On a large table build it with CREATE INDEX CONCURRENTLY in a migration that runs outside a transaction: generate --online writes one.",
          ),
        ];
      }

      // A new enum label changes the catalog only; existing rows are untouched.
      if (/^ALTER TYPE\b.*\bADD VALUE\b/.test(text)) {
        return [];
      }

      // The session's zone, which generate sets to UTC around a conversion.
      if (
        /^(?:SET (?:SESSION |LOCAL )?TIME ?ZONE|RESET TIME ?ZONE)\b/.test(text)
      ) {
        return [];
      }

      if (
        /^(ALTER|UPDATE|INSERT|DO|CALL|WITH|SELECT|MERGE)\b/.test(text) ||
        /^CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE|TRIGGER|RULE)\b/.test(
          text,
        )
      ) {
        return [review];
      }

      if (!/^(CREATE|COMMENT|GRANT|REVOKE)\b/.test(text)) {
        return [
          finding(
            "caution",
            "SQL is outside the static migration checks.",
            "Review this statement and exercise it with verify.",
          ),
        ];
      }

      return [];
    },
  );
  const noted = statements.flatMap(
    ({ lineComments }, position): SQLFinding[] => {
      const note = noteText(lineComments, DESTRUCTIVE_LINE);

      return note !== undefined
        ? [
            {
              level: "destructive",
              table: name,
              migration: name,
              statement: position + 1,
              message: `Statement ${position + 1}: ${note}`,
              advice:
                "generate needed --allow-destructive for it; back up what it loses before it runs.",
            },
          ]
        : [];
    },
  );
  const notedStatements = new Set(noted.map((note) => note.statement));
  // A JSON null note says why its statement builds a check or an index
  // again: it stands in place of what lint finds there, at the highest level
  // found, unless that is destructive. A note without text says nothing and
  // stands in for nothing.
  const jsonNullNotes = new Map<number, string>();

  statements.forEach(({ lineComments }, position) => {
    const note = noteText(lineComments, JSON_NULL_LINE)?.trim();

    if (note) {
      jsonNullNotes.set(position + 1, note);
    }
  });

  const highest = new Map<number, SQLFinding["level"]>();

  for (const { statement, level } of jsonNullNotes.size ? findings : []) {
    if (
      jsonNullNotes.has(statement) &&
      levelOrder[level] < levelOrder[highest.get(statement) ?? "caution"]
    ) {
      highest.set(statement, level);
    }
  }

  const explained = [...jsonNullNotes].flatMap(
    ([statement, note]): SQLFinding[] =>
      highest.get(statement) === "destructive"
        ? []
        : [
            {
              level: highest.get(statement) ?? "caution",
              table: name,
              migration: name,
              statement,
              message: `Statement ${statement}: ${note}`,
              advice: JSON_NULL_ADVICE,
            },
          ],
  );
  const explainedStatements = new Set(explained.map((note) => note.statement));

  // The statements whose author marked them reviewed, with the reason given
  // (the reasons, when several notes stand on one statement), and the notes
  // that mark nothing: one without a reason, one that is no statement's.
  const reviews = new Map<number, string>();
  const unused: SQLFinding[] = [];
  const unusedNote = (
    { text, offset }: ScriptComment,
    problem: string,
    advice: string,
  ): void => {
    const line = (sql.slice(0, offset).match(/\r\n|\r|\n/g) ?? []).length + 1;

    unused.push({
      level: "caution",
      table: name,
      migration: name,
      statement: 0,
      line,
      message: `Line ${line}: the note "${text.length > 80 ? `${text.slice(0, 79)}…` : text}" ${problem}`,
      advice,
    });
  };

  statements.forEach(({ notes }, position) => {
    const reasons: string[] = [];

    for (const note of notes) {
      const reason = REVIEWED_LINE.exec(note.text)?.[1]!.trim();

      if (reason) {
        reasons.push(reason);
      } else if (reason !== undefined) {
        unusedNote(
          note,
          "gives no reason, so it marks nothing.",
          "Write the reason after the colon: -- symmetria: reviewed: <reason>.",
        );
      }
    }

    if (reasons.length) {
      reviews.set(position + 1, reasons.join("; "));
    }
  });

  for (const comment of unplaced) {
    if (REVIEWED_LINE.test(comment.text)) {
      unusedNote(
        comment,
        "belongs to no statement, so it marks nothing.",
        REVIEWED_PLACE,
      );
    }
  }

  unused.sort((left, right) => left.line! - right.line!);

  // A caution note (on a shape generate writes it on) replaces what lint finds
  // in its statement, which SQL alone would rate higher.
  const rated = [
    ...noted,
    ...[
      ...explained,
      ...findings.filter(
        (finding) =>
          !cautioned.has(finding.statement) &&
          !explainedStatements.has(finding.statement) &&
          // The note says what is lost; the statement's own rating repeats it.
          !(
            finding.level === "destructive" &&
            notedStatements.has(finding.statement)
          ),
      ),
      ...[...cautioned].map(
        ([statement, message]): SQLFinding => ({
          level: "caution",
          table: name,
          migration: name,
          statement,
          message: `Statement ${statement}: ${message}`,
          advice:
            "generate rated it so: the statement takes a lock but loses no data and cannot fail on existing rows.",
        }),
      ),
    ].sort((left, right) => left.statement - right.statement),
  ];

  return [
    ...(reviews.size
      ? rated.map((finding) =>
          reviews.has(finding.statement)
            ? { ...finding, reviewed: reviews.get(finding.statement)! }
            : finding,
        )
      : rated),
    ...unused,
  ];
};
