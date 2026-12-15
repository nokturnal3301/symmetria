export const schemaFor = (author: "one" | "maybe") =>
  `import { schema, table, int, text, many, ${author}, bool, bigint } from "symmetria";

const users = table({
  id: int.auto,
  name: text,
  email: text.unique,
  posts: many, // Posts written by this user
});

const posts = table({
  id: int.auto,
  author: ${author}(users.posts), // authorId in TypeScript, author_id in SQL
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
  "post.author.name",
  optional ? "LEFT JOIN" : "INNER JOIN",
  optional
    ? "With maybe(), LEFT JOIN keeps posts without an author. Both authorId and authorName can be null."
    : "post.author.name joins users to read the name. In reverse, user.posts lists that author’s posts.",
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
        "post.authorId",
        '"author_id" AS "authorId"',
        "post.authorId reads posts.author_id directly. Remove authorName and the JOIN disappears.",
        "posts.authorId",
      ],
      [
        "post.author.name",
        '"author_id" =',
        "PostgreSQL matches posts.author_id to users.id to find the author.",
        "posts.authorId",
        "users.id",
      ],
      [
        "post.author.name",
        '"name" AS "authorName"',
        "Return the name from users as authorName alongside the ID from posts.",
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
        "post.title",
        '"posts"."title"',
        "Select the post title under its original name.",
        "posts.title",
      ],
    ],
    code: `const query = db.posts(
  (post) => ({
    title: post.title,
    authorId: post.authorId,
    authorName: post.author.name,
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
        "user.posts(",
        "json_agg",
        "user.posts follows post.author in reverse and collects the matching posts into an array.",
        "users.posts",
        "posts.author",
      ],
      [
        "user.posts(",
        'WHERE "users"."id"',
        "The same key works in both directions: users.id must match posts.author_id.",
        "posts.authorId",
        "users.id",
      ],
      [
        "post.title",
        '"title" AS "title"',
        "Include the title of each post in the nested array.",
        "posts.title",
      ],
      [
        "post.views",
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
        "user.name",
        '"users"."name"',
        "Include the user’s name even if their list of posts is empty.",
        "users.name",
      ],
    ],
    code: `const query = db.users((user) => ({
  name: user.name,
  posts: user.posts(
    (post) => ({
      title: post.title,
      views: post.views,
    }),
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
        "user.posts.sum.views",
        "SUM(",
        "PostgreSQL totals each user’s post views without loading the posts.",
        "posts.views",
      ],
      [
        "user.posts.sum.views",
        'WHERE "users"."id"',
        "user.posts uses posts.author_id to find the current user’s posts before adding up views.",
        "users.posts",
        "posts.author",
        "posts.authorId",
        "users.id",
      ],
      [
        "user.name",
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
    code: `const query = db.users((user) => ({
  name: user.name,
  totalViews: user.posts.sum.views,
}));`,
  },
  {
    name: "Insert",
    symbol: "insert",
    steps: [
      [
        ".insert(",
        "INSERT INTO",
        "Insert a post for an existing user. The post stores the link in author_id.",
        "posts",
      ],
      [
        "authorId:",
        "$1",
        "Write 1 to posts.author_id. This post now belongs to the user with ID 1 and appears in user.posts.",
        "posts.authorId",
        "posts.author",
        "users.posts",
        "users.id",
      ],
      ["title:", "$2", "Bind the post title to $2.", "posts.title"],
      [
        ".returning(",
        "RETURNING",
        "Return the new post’s ID, not its author’s ID.",
        "posts.id",
      ],
    ],
    code: `const query = db.posts.insert({
  authorId: 1,
  title: "Typed SQL",
}).returning("id");`,
  },
];
