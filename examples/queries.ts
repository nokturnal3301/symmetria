import { appSchema } from "./schema";

// authorId reads posts.author_id. No users JOIN is needed for the key.
const postKeys = appSchema.posts((post) => ({
  title: post.title,
  authorId: post.authorId,
}));

export const recentPosts = (db: typeof appSchema) =>
  db.posts(
    (post) => ({
      id: post.id,
      title: post.title,
      authorId: post.authorId,
      authorName: post.author.name,
      editorName: post.editor.name,
      views: post.views,
    }),
    {
      where: (post) => post.state.is.published,
      orderBy: (post) => [post.createdAt.descending, post.id.descending],
    },
  );

// user.posts follows the same key in reverse: users.id = posts.author_id.
export const authorFeed = (db: typeof appSchema) =>
  db.users(
    (user) => ({
      name: user.name,
      posts: user.posts(
        (post) => ({
          title: post.title,
          tags: post.tags((tag) => ({ label: tag.label })),
        }),
        {
          where: (post) => post.state.is.published,
          orderBy: (post) => post.id.descending,
          limit: 3,
        },
      ),
    }),
    { where: (user) => user.posts.some((post) => post.state.is.published) },
  );

if (import.meta.main) {
  console.log("Post → author ID", postKeys.toSQL());
  console.log(
    "Post → author and editor",
    recentPosts(appSchema)({ limit: 5 }).toSQL(),
  );
  console.log("Author → posts", authorFeed(appSchema).toSQL());
}
