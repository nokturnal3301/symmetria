export const schemaFor = (author: "one" | "maybe") =>
  `import { schema, table, int, text, many, ${author}, bool, bigint } from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  posts: many,
});

const posts = table({
  id: int.auto,
  author: ${author}(users.posts),
  title: text,
  published: bool.default(false),
  views: bigint.default(0n),
});

const db = schema({ users, posts });

`;

export const schema = schemaFor("one");
export type Step = readonly [
  source: string,
  sql: string,
  explanation: string,
  ...fields: string[],
];
type Example = {
  name: string;
  symbol: "join" | "nested" | "aggregate" | "insert";
  code: string;
  steps: Step[];
  optionalAuthor?: Step;
};

const authorJoin = (optional: boolean): Step => [
  "author.name",
  optional ? "LEFT JOIN" : "INNER JOIN",
  optional
    ? "With maybe(), posts without an author stay in the result. Their author is null."
    : "With one(), every post needs an author. Reading author.name adds an INNER JOIN.",
  "posts.author",
  "users.posts",
];

export const samples: Example[] = [
  {
    name: "Join & filter",
    symbol: "join",
    optionalAuthor: authorJoin(true),
    steps: [
      authorJoin(false),
      [
        "author.name",
        '"author_id" =',
        "PostgreSQL matches the post’s author_id to the user’s id.",
        "users.id",
      ],
      [
        "author.name",
        '"name" AS "author"',
        "Return the user’s name under the key author.",
        "users.name",
      ],
      [
        "published: true",
        "WHERE",
        "The filter binds true to $1 instead of putting it in the SQL text.",
        "posts.published",
      ],
      ["orderBy:", "ORDER BY", "Sort posts by ID, highest first.", "posts.id"],
      [
        "limit: 10",
        "LIMIT 10",
        "Return at most ten posts after filtering and sorting.",
        "posts",
      ],
      [
        "title,",
        '"posts"."title"',
        "Select the post title under its original name.",
        "posts.title",
      ],
    ],
    code: `const query = db.posts(
  ({ title, author }) => ({
    title,
    author: author.name,
  }),
  {
    where: { published: true },
    orderBy: { id: "desc" },
    limit: 10,
  },
);`,
  },
  {
    name: "Nested read",
    symbol: "nested",
    steps: [
      [
        "posts: posts",
        "json_agg",
        "Collect each user’s posts into an array inside the same query.",
        "users.posts",
        "posts.author",
      ],
      [
        "posts: posts",
        'WHERE "users"."id"',
        "Only collect posts whose author_id matches this user’s id.",
        "users.id",
      ],
      [
        "title, views",
        '"title" AS "title"',
        "Include the title of each post in the nested array.",
        "posts.title",
      ],
      [
        "title, views",
        '"views")::text',
        "Read views as text inside JSON so Symmetria can restore the exact bigint.",
        "posts.views",
      ],
      [
        "published: true",
        '"published" = $1',
        "Filter the nested posts without excluding users who have none.",
        "posts.published",
      ],
      [
        'orderBy: { id: "desc" }',
        '"id" DESC',
        "Sort each author’s posts by ID, highest first.",
        "posts.id",
      ],
      [
        "limit: 3",
        "LIMIT 3",
        "The inner limit applies separately to each user.",
        "posts",
      ],
      [
        "limit: 20",
        "LIMIT 20",
        "Read up to twenty users, regardless of how many posts they have.",
        "users",
      ],
      [
        "name,",
        '"users"."name"',
        "Include the user’s name even if their list of posts is empty.",
        "users.name",
      ],
    ],
    code: `const query = db.users(({ name, posts }) => ({
  name,
  posts: posts(
    ({ title, views }) => ({ title, views }),
    {
      where: { published: true },
      orderBy: { id: "desc" },
      limit: 3,
    },
  ),
}), { orderBy: { id: "asc" }, limit: 20 });`,
  },
  {
    name: "Aggregate",
    symbol: "aggregate",
    steps: [
      [
        "posts.sum.views",
        "SUM(",
        "PostgreSQL totals each user’s post views without loading the posts.",
        "posts.views",
      ],
      [
        "posts.sum.views",
        'WHERE "users"."id"',
        "Match author_id to the current user’s id before adding up views.",
        "users.posts",
        "posts.author",
        "users.id",
      ],
      [
        "name,",
        '"users"."name"',
        "Return the user’s name alongside the total.",
        "users.name",
      ],
      [
        "db.users",
        'FROM "users"',
        "Start from users, including those without any posts.",
        "users",
      ],
    ],
    code: `const query = db.users(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
}));`,
  },
  {
    name: "Insert",
    symbol: "insert",
    steps: [
      [
        ".insert(",
        "INSERT INTO",
        "Insert one row into the users table.",
        "users",
      ],
      ["name:", "$1", "Bind the name to $1.", "users.name"],
      ["email:", "$2", "Bind the unique email address to $2.", "users.email"],
      [
        ".returning(",
        "RETURNING",
        "Read back the generated ID in the same statement.",
        "users.id",
      ],
    ],
    code: `const query = db.users.insert({
  name: "Ada",
  email: "ada@example.com",
}).returning("id");`,
  },
];
