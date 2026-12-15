export const schema = `import { schema, table, int, text, many, one, bool, bigint } from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  posts: many,
});

const posts = table({
  id: int.auto,
  author: one(users.posts),
  title: text,
  published: bool.default(false),
  views: bigint.default(0n),
});

const db = schema({ users, posts });

`;

export type Step = readonly [source: string, sql: string, explanation: string];
type Example = {
  name: string;
  symbol: "join" | "nested" | "aggregate" | "insert";
  code: string;
  steps: Step[];
};

export const samples: Example[] = [
  {
    name: "Join & filter",
    symbol: "join",
    steps: [
      [
        "author.name",
        "INNER JOIN",
        "Reading the required author’s name adds an INNER JOIN to users.",
      ],
      [
        "published: true",
        "WHERE",
        "The filter binds true to $1 instead of putting it in the SQL text.",
      ],
      ["orderBy:", "ORDER BY", "Sort posts by ID, highest first."],
      [
        "limit: 10",
        "LIMIT 10",
        "Return at most ten posts after filtering and sorting.",
      ],
      [
        "title,",
        '"posts"."title"',
        "Select the post title under its original name.",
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
      ],
      [
        "published: true",
        '"published" = $1',
        "Filter the nested posts without excluding users who have none.",
      ],
      [
        "limit: 3",
        "LIMIT 3",
        "The inner limit applies separately to each user.",
      ],
      [
        "limit: 20",
        "LIMIT 20",
        "Read up to twenty users, regardless of how many posts they have.",
      ],
    ],
    code: `const query = db.users(({ name, posts }) => ({
  name,
  posts: posts(({ title, views }) => ({ title, views }), {
    where: { published: true },
    orderBy: { id: "desc" },
    limit: 3,
  }),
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
      ],
      [
        "name,",
        '"users"."name"',
        "Return the user’s name alongside the total.",
      ],
      [
        "db.users",
        'FROM "users"',
        "Start from users, including those without any posts.",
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
      [".insert(", "INSERT INTO", "Insert one row into the users table."],
      ["name:", "VALUES", "Bind the name to $1 and the email to $2."],
      [
        ".returning(",
        "RETURNING",
        "Read back the generated ID in the same statement.",
      ],
    ],
    code: `const query = db.users.insert({
  name: "Ada",
  email: "ada@example.com",
}).returning("id");`,
  },
];
