/**
 * Keeps the `@example` blocks of the public API's JSDoc true: a hover or a
 * `.d.ts` shows them where a signature is looked up, so each one is compiled
 * against the cheat sheet's schema, built, and compared with the SQL it
 * says it makes. tests/support/jsdoc-examples.ts says how an example is read.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as symmetria from "../../../packages/runtime/src";
import { createDatabase } from "../../../packages/runtime/src";
import { emptyDriver } from "../../support/agent-guide";
import {
  checkExamples,
  collectExamples,
  examplePage,
  examplesOf,
  kindOf,
  runExamples,
  type CheckedExamples,
  type Example,
} from "../../support/jsdoc-examples";

let examples: Example[];
let checked: CheckedExamples;

beforeAll(async () => {
  examples = await collectExamples();
  checked = await checkExamples(examples, Object.keys(symmetria));
});

afterAll(async () => {
  await checked?.checked.remove();
});

test("every @example of the packages' JSDoc type-checks against the cheat sheet's schema", () => {
  // The public API is documented: fewer examples means they are not found.
  expect(examples.length).toBeGreaterThan(150);
  expect(checked.typeErrors).toEqual([]);
});

test("the examples that need no rows build, and their SQL ends as their `// =>` says", async () => {
  const outcome = await runExamples(checked, standIn);

  expect(outcome.thrown).toBeUndefined();
  expect(outcome.mismatches).toEqual([]);
  expect(checked.page.kinds.sql).toBeGreaterThan(20);
  expect(checked.page.kinds.built).toBeGreaterThan(40);
});

test("an example is read from its comment with its place, and sorted by what can be done with it", () => {
  const read = examplesOf(
    [
      "/**",
      " * Rows above a value.",
      " *",
      " * @example",
      " * db.posts({ where: ({ views }) => views.above(10) }); // => > $1",
      " * @returns a query",
      " */",
      "export const first = 1;",
      "type Members = {",
      "  /**",
      "   * @example",
      "   * const page = await db.posts({ limit: 1 });",
      "   * void page;",
      "   */",
      "  readonly second: 2;",
      "  /** @example table({ id: int.auto }); */",
      "  readonly third: 3;",
      "};",
    ].join("\n"),
    "source.ts",
  );

  expect(read).toEqual([
    {
      file: "source.ts",
      line: 5,
      code: ["db.posts({ where: ({ views }) => views.above(10) }); // => > $1"],
    },
    {
      file: "source.ts",
      line: 12,
      code: ["const page = await db.posts({ limit: 1 });", "void page;"],
    },
    { file: "source.ts", line: 16, code: ["table({ id: int.auto });"] },
  ]);
  expect(read.map(kindOf)).toEqual(["sql", "typed", "built"]);
});

test("a mark that would not be compared, and a name the library does not export, are refused", async () => {
  const refused = async (...code: string[]) => {
    try {
      await examplePage(
        [{ file: "source.ts", line: 3, code }],
        Object.keys(symmetria),
      );

      return "accepted";
    } catch (error) {
      return (error as Error).message;
    }
  };

  // The cheat sheet's helper compares expression statements only.
  expect(
    await refused("const drafts = db.posts({ limit: 1 }); // => LIMIT 1"),
  ).toStartWith('source.ts:3: write "// =>" after a statement');
  expect(
    await refused(
      "db.posts({ limit: 1 }); // => LIMIT 1",
      "await db.posts.count();",
    ),
  ).toStartWith("source.ts:4: an example with");
  expect(
    await refused('import { eq } from "symmetria";', "db.posts({ limit: 1 });"),
  ).toBe("source.ts:3: symmetria does not export eq");
  expect(await refused("db.posts({ limit: 1 }); // => LIMIT 1")).toBe(
    "accepted",
  );
});

const standIn = (loaded: { readonly appSchema: unknown }) =>
  createDatabase({ schema: loaded.appSchema as never, driver: emptyDriver() });

test("an example that stops compiling fails with its source line", async () => {
  // Another library's operator object, which this one refuses.
  const result = await checkExamples(
    [
      {
        file: "source.ts",
        line: 7,
        code: ["db.posts({ where: { views: { gt: 10 } } });"],
      },
    ],
    Object.keys(symmetria),
  );

  try {
    expect(result.typeErrors).toHaveLength(1);
    expect(result.typeErrors[0]).toStartWith("source.ts:7: TS");
  } finally {
    await result.checked.remove();
  }
});

test("an example whose SQL ends otherwise, or that cannot be built, fails with its source line", async () => {
  const result = await checkExamples(
    [
      {
        file: "source.ts",
        line: 20,
        code: [
          'db.posts({ where: ({ views }) => views.above(10) }); // => "views" < $1',
        ],
      },
      // Another library's operator object, forced past the types: refused
      // when the query is built.
      {
        file: "other.ts",
        line: 30,
        code: ["db.posts({ where: { views: { gt: 10 } as never } });"],
      },
    ],
    Object.keys(symmetria),
  );

  try {
    expect(result.typeErrors).toEqual([]);

    const outcome = await runExamples(result, standIn);

    expect(outcome.mismatches).toHaveLength(1);
    expect(outcome.mismatches[0]).toStartWith('source.ts:20: expected "… ');
    expect(outcome.thrown).toStartWith("other.ts:30: ");
  } finally {
    await result.checked.remove();
  }
});
