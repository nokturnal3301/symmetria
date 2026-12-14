export const schema = `import { schema, table, int, text, many, one, bool, bigint } from "symmetria";

const users = table({
  id: int.auto, name: text, email: text.unique, posts: many,
});
const posts = table({
  id: int.auto, author: one(users.posts), title: text,
  published: bool.default(false), views: bigint.default(0n),
});
const db = schema({ users, posts });

`;

export const samples = [
  {
    name: "Join & filter",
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
    code: `const query = db.users(({ name, posts }) => ({
  name,
  totalViews: posts.sum.views,
}));`,
  },
  {
    name: "Insert",
    code: `const query = db.users.insert({
  name: "Ada",
  email: "ada@example.com",
}).returning("id");`,
  },
];
