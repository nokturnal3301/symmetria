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
  "cursor-pages": "page pages nextcursor previouscursor",
  "streaming-rows": "stream",
  "scoped-databases": "$scope",
  "prepared-queries": "prepare",
  "insert-update-delete": "insert update delete",
  "handle-conflicts-with-onconflict": "onconflict donothing doupdate",
  "connect-or-create-related-rows": "connectorcreate",
  transactions: "$transaction",
  "return-a-single-aggregate": "aggregate count sum average minimum maximum",
  "read-and-filter-json": "json jsonb path",
  "update-a-json-key": "set",
  "enum-types": "oneof typename",
  "full-text-search": "searchdocument tsvector",
  "word-and-vector-indexes": "fulltext bm25",
  "rank-and-highlight-matches": "searchrank searchheadline",
  "close-the-connection-pool": "$close",
};
