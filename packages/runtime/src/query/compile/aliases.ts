/**
 * The names a statement shows for the sources Symmetria names itself.
 *
 * A plan knows such a source by a reserved name (`__symmetria_path_0`), which
 * nothing an application writes can be. A statement shows a readable one
 * instead (`assignee`, `comments`, `tasks_labels`) where that is provably the
 * same statement. Two things make it so:
 *
 * 1. Every reference Symmetria writes to a source is written from the source
 *    itself, never from its name, so a source and its references always
 *    agree.
 * 2. A readable name belongs to one source of the statement and is a name
 *    nothing else in the statement has or could mean:
 *    - no other source at any depth (tables read under their own name,
 *      aliases chosen with `.as()`, derived tables), no CTE, no other
 *      readable name;
 *    - no table of the schema other than the table the source reads;
 *    - no text of a sql`` template of the statement, compared without case
 *      as a substring: a template may read a table or name an alias of its
 *      own, and a readable name next to it must not be the one it means;
 *    - nothing reserved: `excluded`, the alias of nested rows, `__symmetria…`.
 *
 * A name that is taken gets a number (`comments_2`); a source for which no
 * such name is free keeps its reserved name. Names are given in the order
 * the statement is rendered, so a statement always gets the same ones. What
 * the names were checked against before rendering (the aliases and templates
 * the plan holds) is checked again against what was rendered, and a statement
 * that fails the second check is compiled with reserved names throughout.
 *
 * Nested rows are another matter: their alias is read as a whole row, and
 * PostgreSQL reads an unqualified name as a column first, of any query
 * around it, also a column the schema does not declare. So the readable
 * alias `row` is always written qualified, `json_agg("row".*)`, which names
 * a source and nothing else, the nearest one first: the rows themselves.
 */
import type { SchemaSnapshot, TableSnapshot } from "../../schema/assembly";
import type { ValueNode } from "../expressions";
import { numberedAlias, type TableBinding } from "../plan/types";

/**
 * Internal switch, not an option: with `reserved` set, statements are written
 * as before readable names, `"__symmetria_path_0"` and `FROM "t" AS "t"`.
 * Tests set it to compare a query's rows under both namings.
 */
export const aliasNaming = { reserved: false };

/** The alias of nested rows; read as `"row".*`, which no column can be meant by. */
export const ROW_ALIAS = "row";

/** How every reserved name starts. */
const RESERVED = "__symmetria";
/** Names with a meaning of their own: the row an upsert proposes, and nested rows. */
const SPECIAL: ReadonlySet<string> = new Set(["excluded", ROW_ALIAS]);
/** How many names in a row may be taken before a source keeps its reserved one. */
const TRIES = 16;
/** From this many aliases on, a statement's aliases are looked up in a set. */
const INDEXED = 48;

/** For each table of a schema, the SQL names of all the schema's tables. */
const schemaTables = new WeakMap<TableSnapshot, ReadonlySet<string>>();

/** Tells the compiler which tables a schema has. */
export const registerSchema = (snapshot: SchemaSnapshot): void => {
  const names = new Set(snapshot.tables.map((table) => table.sqlName));

  for (const table of snapshot.tables) {
    schemaTables.set(table, names);
  }
};

/** Whether `name` is the SQL name of a table of the schema other than `table`; true for a table of no known schema. */
const otherTable = (table: TableSnapshot, name: string): boolean =>
  name !== table.sqlName && (schemaTables.get(table)?.has(name) ?? true);

const usableNames = new Map<string, boolean>();

/**
 * Whether a relation's or junction's name can be an alias at all: letters,
 * digits, `_` and `$` within PostgreSQL's 63 bytes (a longer name would be
 * cut, and two long names could become one), and nothing reserved.
 */
const usable = (name: string): boolean => {
  let known = usableNames.get(name);

  if (known === undefined) {
    known =
      /^[\p{L}_][\p{L}\p{N}_$]*$/u.test(name) &&
      Buffer.byteLength(name) <= 63 &&
      !name.startsWith(RESERVED) &&
      !SPECIAL.has(name.toLowerCase());

    // Relation and table names form a small set; keep it bounded anyway.
    if (usableNames.size < 4096) {
      usableNames.set(name, known);
    }
  }

  return known;
};

/**
 * The text of a sql`` template as its literal parts stand in the statement.
 * A template interpolated into it continues the text, so a name put together
 * from two templates is read as one; anything else interrupts it.
 */
export const templateText = (
  node: Extract<ValueNode, { kind: "raw" }>,
): string => {
  let text = "";

  for (const part of node.parts) {
    text +=
      typeof part === "string"
        ? part
        : part.kind === "raw" && part.template
          ? templateText(part)
          : "\0";
  }

  return text;
};

/** Hand-written SQL as PostgreSQL compares unquoted names, or undefined when a name could hide in it. */
const comparable = (text: readonly string[]): string | undefined => {
  const lowered = text.join("\n").toLowerCase();

  // U&"\0061" spells a name without containing it.
  return lowered.includes('u&"') ? undefined : lowered;
};

/** `name_2`, cut to PostgreSQL's 63 bytes when the name is long. */
const numbered = (name: string, ordinal: number): string => {
  const candidate = `${name}_${ordinal}`;

  // 21 UTF-16 units are at most 63 bytes of UTF-8.
  return candidate.length <= 21 || Buffer.byteLength(candidate) <= 63
    ? candidate
    : numberedAlias(name, ordinal);
};

/** What the compiler asks of the names of a statement, or of a part of it rendered again. */
export type SourceNames = {
  /** The readable name of a source; undefined when it keeps its reserved name. */
  name(binding: TableBinding): string | undefined;
  /** Whether a readable name is this alias: another source takes a number past it. */
  isGiven(alias: string): boolean;
  /** The alias of a source rendered outside the SELECT that names it. */
  outside(binding: TableBinding): string;
  /** Records an alias as rendered for a source. */
  declare(alias: string, binding: TableBinding): void;
  /** Records the text of a rendered sql`` template. */
  wrote(template: Extract<ValueNode, { kind: "raw" }>): void;
  /** How many times a name was asked for so far. */
  readonly asked: number;
  /** Whether the statement as rendered holds what the names were given on. */
  holds(): boolean;
};

/** The readable names of one statement. */
export class ReadableNames implements SourceNames {
  /**
   * The alias of every source the plan holds, and of every source rendered
   * since: no readable name is one of them. A statement of many sources (a
   * `$batch()` of hundreds of reads) looks them up in a set.
   */
  private readonly aliases: string[];
  private index: Set<string> | undefined;
  private readonly commonTables: ReadonlyMap<string, unknown>;
  /** The plan's sql`` templates; "" without any, undefined when no name is safe beside them. */
  private readonly text: string | undefined;
  /** The readable names given so far, each with its source. */
  private readonly given = new Map<string, TableBinding>();
  /**
   * The sources that did not get their name as it is: a numbered name, or
   * none (null). A source called by its name as it is, is found in `given`.
   */
  private others: Map<TableBinding, string | null> | undefined;
  /** The number to try next for a name that is taken. */
  private ordinals: Map<string, number> | undefined;
  /** Every answer of `name()`, in order: a part rendered again is named from them. */
  private readonly answers: (string | null)[] = [];
  /** The templates rendered, to check the names against once more. */
  private written: string[] | undefined;
  private broken = false;

  private constructor(
    aliases: string[],
    commonTables: ReadonlyMap<string, unknown>,
    text: string | undefined,
  ) {
    this.aliases = aliases;
    this.commonTables = commonTables;
    this.text = text;

    if (aliases.length > INDEXED) {
      this.index = new Set(aliases);
    }
  }

  /** The names for a plan with these aliases, CTEs and templates. */
  static of(
    aliases: string[],
    commonTables: ReadonlyMap<string, unknown>,
    templates: readonly string[] | undefined,
  ): ReadableNames {
    return new ReadableNames(
      aliases,
      commonTables,
      templates ? comparable(templates) : "",
    );
  }

  get asked(): number {
    return this.answers.length;
  }

  /**
   * The names of one part of the statement (a `$scope()` filter), to render
   * the part again at an execution: its sources are then other objects, and
   * take, in order, the names the part's sources took here (`from` and `to`
   * are `asked` before and after the part). Equal SQL is then equal text.
   */
  replay(from: number, to: number): SourceNames {
    return new ReplayedNames(this.given, this.answers, from, to);
  }

  private took(alias: string): void {
    if (this.index) {
      this.index.add(alias);
    } else if (this.aliases.push(alias) > INDEXED) {
      this.index = new Set(this.aliases);
    }
  }

  isGiven(alias: string): boolean {
    return this.given.has(alias);
  }

  /** The first number to try for a name: past the last one given, so a `$batch()` of many reads of one relation does not count from 2 each time. */
  private next(readable: string): number {
    return this.ordinals?.get(readable) ?? 2;
  }

  /** The name of a source, given on first use: its own, a numbered one, or none (null). */
  private give(binding: TableBinding, readable: string): string | null {
    const owner = this.given.get(readable);

    if (owner === binding) {
      return readable;
    }

    const known = this.others?.get(binding);

    if (known !== undefined) {
      return known;
    }

    const { text } = this;

    // A template that spells the reserved name out keeps reading it (a
    // reserved name is in lower case, as the template's text is compared).
    if (
      text !== undefined &&
      usable(readable) &&
      (text === "" || !text.includes(binding.alias))
    ) {
      // The name as it is, unless another source has it (a name that is a
      // table's is still free for that table's own source), then the next
      // number no source was given yet.
      let ordinal = owner === undefined ? 1 : this.next(readable);

      for (let tries = 0; tries < TRIES; tries += 1) {
        const candidate =
          ordinal === 1 ? readable : numbered(readable, ordinal);

        if (
          !this.given.has(candidate) &&
          !(this.index?.has(candidate) ?? this.aliases.includes(candidate)) &&
          !(this.commonTables.size && this.commonTables.has(candidate)) &&
          !otherTable(binding.table, candidate) &&
          (text === "" || !text.includes(candidate.toLowerCase()))
        ) {
          this.given.set(candidate, binding);

          if (ordinal > 1) {
            (this.others ??= new Map()).set(binding, candidate);
            (this.ordinals ??= new Map()).set(readable, ordinal + 1);
          }

          return candidate;
        }

        ordinal = ordinal === 1 ? this.next(readable) : ordinal + 1;
      }
    }

    (this.others ??= new Map()).set(binding, null);

    return null;
  }

  name(binding: TableBinding): string | undefined {
    const readable = binding.readable;

    if (readable === undefined) {
      return undefined;
    }

    const name = this.give(binding, readable);

    this.answers.push(name);

    return name ?? undefined;
  }

  /**
   * Its readable name is still the one to write; a source that has none yet
   * was written before it was named, and the statement cannot be trusted.
   */
  outside(binding: TableBinding): string {
    const readable = binding.readable!;

    if (this.given.get(readable) === binding) {
      return readable;
    }

    const known = this.others?.get(binding);

    if (known === undefined) {
      this.broken = true;
    }

    return known ?? binding.alias;
  }

  /** Two sources under one readable name break the statement. */
  declare(alias: string, binding: TableBinding): void {
    const owner = this.given.get(alias);

    if (owner === undefined) {
      this.took(alias);
    } else if (owner !== binding) {
      this.broken = true;
    }
  }

  wrote(template: Extract<ValueNode, { kind: "raw" }>): void {
    (this.written ??= []).push(templateText(template));
  }

  /**
   * No readable name was rendered for two sources or before its source was
   * named, and no rendered template contains a readable name or the reserved
   * name of a source that got one.
   */
  holds(): boolean {
    if (this.broken) {
      return false;
    }

    if (!this.written || !this.given.size) {
      return true;
    }

    const text = comparable(this.written);

    if (text === undefined) {
      return false;
    }

    for (const [name, binding] of this.given) {
      if (text.includes(name.toLowerCase()) || text.includes(binding.alias)) {
        return false;
      }
    }

    return true;
  }
}

/**
 * The names of a part of a compiled statement rendered again: each source is
 * given, in the order asked, the name the part's sources were given when the
 * statement was compiled. A part that asks otherwise renders other SQL, and
 * the statement is compiled again; nothing is checked here, since SQL equal
 * to the compiled statement's is that statement.
 */
class ReplayedNames implements SourceNames {
  private readonly given: ReadonlyMap<string, TableBinding>;
  private readonly answers: readonly (string | null)[];
  private position: number;
  private readonly end: number;

  constructor(
    given: ReadonlyMap<string, TableBinding>,
    answers: readonly (string | null)[],
    from: number,
    to: number,
  ) {
    this.given = given;
    this.answers = answers;
    this.position = from;
    this.end = to;
  }

  get asked(): number {
    return this.position;
  }

  name(binding: TableBinding): string | undefined {
    if (binding.readable === undefined) {
      return undefined;
    }

    return (
      (this.position < this.end ? this.answers[this.position++] : null) ??
      undefined
    );
  }

  /**
   * By the names of the whole statement: a source without a readable name
   * never ends up with an alias that is given to another source later, so
   * the answer is the one the compilation got at this place.
   */
  isGiven(alias: string): boolean {
    return this.given.has(alias);
  }

  outside(binding: TableBinding): string {
    return binding.alias;
  }

  declare(): void {}

  wrote(): void {}

  holds(): boolean {
    return true;
  }
}
