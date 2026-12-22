/**
 * Splits PostgreSQL scripts into statements the way psql does: quoted strings,
 * comments, dollar bodies, parenthesized lists (CREATE RULE … DO (…; …)) and
 * SQL-standard function bodies (BEGIN ATOMIC … END) never end a statement.
 */
/** A `--` comment of a script: its text from `--` to the end of its line, and where it starts. */
export type ScriptComment = {
  readonly text: string;
  /** The position of its `--` in the script. */
  readonly offset: number;
};

export type ParsedStatement = {
  /**
   * The statement as written, comments included. A comment at the end of the
   * line the statement ends on (after its `;`) stands above it here, so the
   * text is still one statement and the comment stays with it.
   */
  sql: string;
  /** Keywords and unquoted identifiers, upper-cased, outside comments and literals. */
  words: string[];
  /** The statement with comments removed and every string literal or dollar body replaced by ''. */
  code: string;
  /**
   * Its `--` comments, each from `--` to the end of its line: those on a
   * line of their own between the statement before and this one, those that
   * start a line inside it, and one at the end of the line it ends on. Never
   * text inside a string, a quoted name or a dollar body, and never the
   * comment at the end of the line an earlier statement ends on: that one is
   * the earlier statement's.
   */
  lineComments: string[];
  /**
   * The comments written for this statement alone, which is where a note
   * that silences a finding has to stand: on lines of their own directly
   * above it, or at the end of the line it ends on. Directly above: only
   * comment lines of the kinds generate writes there (see GENERATED_COMMENT)
   * stand between a comment and the statement. An empty line or any other
   * comment, a block comment included (a statement that was commented out,
   * say), parts what is above it from the statement.
   */
  notes: ScriptComment[];
  /** Its string literals and dollar bodies as written, in order: each is one '' in `code`. */
  literals: string[];
};

/** A script's statements, and the `--` comments that are no statement's note. */
export type ParsedScript = {
  readonly statements: ParsedStatement[];
  /**
   * Every `--` comment that is in no statement's `notes`: one inside a
   * statement, one with an empty line or another comment between it and the
   * statement below, one before a `;` that ends nothing, one at the end of
   * the script.
   */
  readonly unplaced: ScriptComment[];
};

const TRANSACTION_CONTROL = [
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "ABORT",
  "SAVEPOINT",
  "RELEASE",
];

/**
 * The comment lines generate writes above a statement: a `-- symmetria: …`
 * note and the `-- Backfill …` marker of a NOT NULL column. Only these may
 * stand between a note and the statement it marks.
 */
const GENERATED_COMMENT = /^--\s*(?:symmetria:|Backfill\s)/;

/** CREATE [OR REPLACE] FUNCTION|PROCEDURE: the statements whose BEGIN … END blocks psql tracks. */
const routineDefinition = (words: readonly string[]): boolean =>
  words[0] === "CREATE" &&
  (["FUNCTION", "PROCEDURE"].includes(words[1] ?? "") ||
    (words[1] === "OR" &&
      words[2] === "REPLACE" &&
      ["FUNCTION", "PROCEDURE"].includes(words[3] ?? "")));

export const parseMigrationScript = (script: string): ParsedScript => {
  const statements: ParsedStatement[] = [];
  const unplaced: ScriptComment[] = [];
  let start = 0;
  let position = 0;
  let hasCode = false;
  let words: string[] = [];
  let code = "";
  let lineComments: string[] = [];
  let literals: string[] = [];
  // The comments on lines of their own directly above the statement that
  // starts next (see ParsedStatement.notes): its notes.
  let above: ScriptComment[] = [];
  let notes: ScriptComment[] = [];
  // Whether the line being read holds anything but whitespace so far, and the
  // statement that ended on it, while nothing but comments followed.
  let lineUsed = false;
  let ended: ParsedStatement | undefined;
  // Semicolons inside parentheses or a BEGIN ATOMIC body belong to the statement.
  let parentheses = 0;
  let blocks = 0;

  const finish = (end: number): void => {
    if (hasCode) {
      const first = words[0];

      if (
        TRANSACTION_CONTROL.includes(first ?? "") ||
        (first === "START" && words[1] === "TRANSACTION") ||
        (first === "PREPARE" && words[1] === "TRANSACTION")
      ) {
        throw new Error(
          "symmetria: migration transaction boundaries are managed by the runner",
        );
      }

      if (first === "COPY" && words.includes("STDIN")) {
        throw new Error(
          "symmetria: COPY FROM STDIN is not supported in migration SQL files",
        );
      }

      if (first === "SET" && words.includes("STANDARD_CONFORMING_STRINGS")) {
        throw new Error(
          "symmetria: migration scripts use standard_conforming_strings=on",
        );
      }

      ended = {
        sql: script.slice(start, end).trim(),
        words,
        code: code.trim(),
        lineComments,
        notes,
        literals,
      };
      statements.push(ended);
    } else {
      // A `;` that ends nothing, or the end of the script: the comments
      // above it are no statement's.
      unplaced.push(...above);
      ended = undefined;
    }

    hasCode = false;
    words = [];
    code = "";
    lineComments = [];
    literals = [];
    above = [];
    notes = [];
    parentheses = 0;
    blocks = 0;
    start = end + 1;
  };
  /** A line ends: an empty one parts the comments above it from the statement below. */
  const endLine = (): void => {
    if (!lineUsed && !hasCode) {
      unplaced.push(...above);
      above = [];
    }

    lineUsed = false;
    ended = undefined;
  };

  while (position < script.length) {
    const character = script[position]!;

    if (/\s/.test(character)) {
      // A line feed after a carriage return is the same line break.
      if (
        character === "\r" ||
        (character === "\n" && script[position - 1] !== "\r")
      ) {
        endLine();
      }

      code += character;
      position += 1;
      continue;
    }

    // Like PostgreSQL, a carriage return ends the comment too: what follows
    // one is SQL, and it is split and linted as SQL.
    if (script.startsWith("--", position)) {
      const opening = position;
      position += 2;

      while (
        position < script.length &&
        script[position] !== "\n" &&
        script[position] !== "\r"
      ) {
        position += 1;
      }

      const comment = {
        text: script.slice(opening, position),
        offset: opening,
      };

      if (hasCode) {
        // Inside a statement: its comment when it starts a line, and never a
        // note, which marks one whole statement from outside it.
        if (/[\n\r]/.test(script[opening - 1] ?? "\n")) {
          lineComments.push(comment.text);
        }

        unplaced.push(comment);
      } else if (!lineUsed) {
        // On a line of its own before the next statement. A comment of
        // another kind parts those above it from that statement.
        if (!GENERATED_COMMENT.test(comment.text)) {
          unplaced.push(...above);
          above = [];
        }

        lineComments.push(comment.text);
        above.push(comment);
      } else if (ended) {
        // At the end of the line a statement ends on: that statement's, in
        // its text too, and no part of the statement below.
        ended.lineComments.push(comment.text);
        ended.notes.push(comment);
        ended.sql = `${comment.text}\n${ended.sql}`;
        start = position;
      } else {
        unplaced.push(comment);
      }

      lineUsed = true;

      // The comment's line break, of which a line feed may be the second half.
      if (position < script.length) {
        endLine();
      }

      position = Math.min(position + 1, script.length);
      code += " ";
      continue;
    }

    lineUsed = true;

    if (script.startsWith("/*", position)) {
      const opening = position;
      let depth = 1;
      position += 2;

      while (position < script.length && depth) {
        if (script.startsWith("/*", position)) {
          depth += 1;
          position += 2;
        } else if (script.startsWith("*/", position)) {
          depth -= 1;
          position += 2;
        } else {
          position += 1;
        }
      }

      if (depth) {
        throw new Error("symmetria: unterminated SQL block comment");
      }

      // One that runs over a line break ends on another line than the
      // statement before it did.
      if (/[\n\r]/.test(script.slice(opening, position))) {
        ended = undefined;
      }

      // Before a statement it parts the comments above it from that
      // statement, as a line comment of another kind does: it may hold a
      // statement that was commented out.
      if (!hasCode) {
        unplaced.push(...above);
        above = [];
      }

      code += " ";
      continue;
    }

    if (character === ";" && !parentheses && !blocks) {
      finish(position);
      position += 1;
      continue;
    }

    if (!hasCode) {
      hasCode = true;
      ended = undefined;
      notes = above;
      above = [];
    }

    if (character === "'" || character === '"') {
      const escaped =
        character === "'" &&
        /[eE]/.test(script[position - 1] ?? "") &&
        !/[\w$]/.test(script[position - 2] ?? "");
      const opening = position;
      position += 1;
      let closed = false;

      while (position < script.length) {
        if (escaped && script[position] === "\\") {
          position += 2;
          continue;
        }

        if (script[position] === character) {
          if (script[position + 1] === character) {
            position += 2;
            continue;
          }

          position += 1;
          closed = true;
          break;
        }

        position += 1;
      }

      if (!closed) {
        throw new Error("symmetria: unterminated SQL quote");
      }

      // Identifiers stay as written; literals never take part in classification.
      if (character === "'") {
        literals.push(script.slice(opening, position));
      }

      code += character === '"' ? script.slice(opening, position) : "''";
      continue;
    }

    if (character === "$") {
      const tag = script
        .slice(position)
        .match(/^\$(?:[A-Za-z_\u0080-￿][A-Za-z_0-9\u0080-￿]*)?\$/)?.[0];

      if (tag) {
        const end = script.indexOf(tag, position + tag.length);

        if (end < 0) {
          throw new Error("symmetria: unterminated SQL dollar quote");
        }

        literals.push(script.slice(position, end + tag.length));
        position = end + tag.length;
        code += "''";
        continue;
      }
    }

    const word = script.slice(position).match(/^[A-Za-z_][A-Za-z_0-9$]*/)?.[0];

    if (word) {
      const keyword = word.toUpperCase();
      words.push(keyword);
      code += word;
      position += word.length;

      // psql's heuristic: inside CREATE FUNCTION/PROCEDURE, BEGIN opens a block,
      // CASE nests within one and END closes the innermost.
      if (!parentheses && routineDefinition(words)) {
        if (keyword === "BEGIN") {
          blocks += 1;
        } else if (keyword === "CASE" && blocks) {
          blocks += 1;
        } else if (keyword === "END" && blocks) {
          blocks -= 1;
        }
      }

      continue;
    }

    if (character === "(") {
      parentheses += 1;
    } else if (character === ")" && parentheses) {
      parentheses -= 1;
    }

    code += character;
    position += 1;
  }

  finish(script.length);

  return { statements, unplaced };
};

export const parseMigrationSQL = (script: string): ParsedStatement[] =>
  parseMigrationScript(script).statements;

export const splitMigrationSQL = (script: string): string[] =>
  parseMigrationSQL(script).map((statement) => statement.sql);

/**
 * Whether a statement of a plan runs SQL: not one that is a comment alone
 * (an extension that is kept), while a statement with a note above it is.
 */
export const runsSQL = (statement: string): boolean =>
  statement.split("\n").some((line) => !line.startsWith("--"));

export const formatMigrationSQL = (statements: readonly string[]): string =>
  statements.length
    ? `${statements.join(";\n\n")};\n`
    : "-- No schema changes.\n";
