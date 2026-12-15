import { appSchema } from "./schema";

// authorId reads posts.author_id. No users JOIN is needed for the key.
const postKeys = appSchema.posts(({ title, authorId }) => ({
  title,
  authorId,
}));

export const recentPosts = (db: typeof appSchema) =>
  db.posts(
    ({ id, title, authorId, author, editor, views }) => ({
      id,
      title,
      authorId,
      authorName: author.name,
      editorName: editor.name,
      views,
    }),
    {
      where: ({ state }) => state.is.published,
      orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
    },
  );

// From users, posts(...) follows the same key in reverse: users.id = posts.author_id.
export const authorFeed = (db: typeof appSchema) =>
  db.users(
    ({ name, posts }) => ({
      name,
      posts: posts(
        ({ title, tags }) => ({
          title,
          tags: tags(({ label }) => ({ label })),
        }),
        {
          where: ({ state }) => state.is.published,
          orderBy: ({ id }) => id.descending,
          limit: 3,
        },
      ),
    }),
    { where: ({ posts }) => posts.some(({ state }) => state.is.published) },
  );

if (import.meta.main) {
  console.log("Post → author ID", postKeys.toSQL());
  console.log(
    "Post → author and editor",
    recentPosts(appSchema)({ limit: 5 }).toSQL(),
  );
  console.log("Author → posts", authorFeed(appSchema).toSQL());
}
