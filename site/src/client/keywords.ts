// A reader may paste a method call rather than the title of its section.
export const normalizeQuery = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^(?:db)?\./, "")
    .replace(/\(\)$/, "");

// Shared by the topic filter and full-text search. Use the original heading
// IDs so moving a section to another chapter keeps its methods with it.
export const methods: Record<string, string> = {
  "schema-and-connection": "schema table createdatabase",
  "tables-without-row-level-security": "rowsecurity rls policy count",
  "types-in-your-own-code":
    "infer inferinsert inferupdate infershape infersource inferoptions declaration d.ts ts7056",
  "query-options":
    "where orderby groupby having offset limit distinct forupdate forshare",
  "local-joins": "join innerjoin leftjoin crossjoin",
  "filtered-to-one-fields":
    "filtered relations relation filter editor where left join",
  "symmetria-kit": "cli migrations inspect profile advise",
  performance: "benchmarks drizzle kysely prisma bun.sql",
  "read-the-sql": "tosql",
  "how-many-rows-do-you-expect": "first one maybeone execute",
  "unique-key-lookups": "byid get find",
  "filter-related-rows": "some none every",
  "conditional-filters-and-narrowing": "when",
  "combine-conditions": "and or",
  "return-only-rows-with-an-editor": "wherenotnull",
  "several-reads-in-one-statement": "$batch",
  "cursor-pages": "page pages nextcursor previouscursor keyset union",
  "streaming-rows": "stream",
  "scoped-databases": "$scope",
  "prepared-queries": "prepare",
  "insert-update-delete": "insert update delete",
  "handle-conflicts-with-onconflict": "onconflict donothing doupdate",
  "connect-or-create-related-rows": "connectorcreate",
  transactions: "$transaction",
  "return-a-single-aggregate": "aggregate count sum average minimum maximum",
  "text-methods":
    "startswith endswith includes tolowercase touppercase trim trimstart trimend concat replaceall ignorecase lower upper",
  "current-time-and-intervals": "now today plus minus interval current_date",
  "error-classes":
    "valueerror queryerror uniqueviolation notfounderror columns parameters callsites symmetria_call_sites stack",
  "batching-child-rows": "nested insert order create connect",
  "read-and-filter-json": "json jsonb path",
  "index-a-json-key": "json index path gin contains partial",
  "update-a-json-key": "set",
  "enum-types": "oneof typename",
  "full-text-search": "searchdocument tsvector",
  "word-and-vector-indexes": "fulltext bm25",
  "rank-and-highlight-matches": "searchrank searchheadline",
  "close-the-connection-pool": "$close",
  "rules-for-coding-agents":
    "agents ai agents.md claude cursor copilot windsurf llms",
  "lint-saved-sql": "lint reviewed backfill widening",
  "detect-schema-drift": "drift unmanaged row-security note",
  "renames-and-using-conversions": "rename using diff",
};
