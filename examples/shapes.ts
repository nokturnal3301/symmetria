import { connect } from "./database";
import { appSchema } from "./schema";

const db = process.env.DATABASE_URL ? connect() : appSchema;

try {
  const userCard = db.users.shape(({ name }) => ({ name }));

  const feed = db.users(
    ({ name, posts }) => {
      const published = posts({
        where: ({ state }) => state.is.published,
      });

      return {
        name,
        publications: published.count(),
        totalViews: published.sum.views,
        latestPost: published.maximum.createdAt,
        posts: published(
          ({ title, views, state, author, editor, tags }) => ({
            title,
            views,
            status: state.match({
              draft: "Draft",
              published: "Published",
            }),
            author: author(userCard),
            editor: editor(userCard),
            tags: tags(({ label }) => ({ label })),
          }),
          {
            orderBy: ({ createdAt, id }) => [
              createdAt.descending,
              id.descending,
            ],
            limit: 3,
          },
        ),
      };
    },
    {
      where: ({ posts }) => posts.some(({ state }) => state.is.published),
      orderBy: { id: "asc" },
      limit: 20,
    },
  );

  const reviewed = db.posts(
    ({ title, author, authorId, editor }) => ({
      title,
      author: author.name,
      editor: editor({ where: ({ id }) => id.isNot(authorId) }).name,
    }),
    {
      where: { state: "published" },
      orderBy: { id: "asc" },
    },
  );

  const repeated = db.posts(
    ({ title, authorId, editorId }, { join }) => {
      const author = join(authorId);
      const editor = join(editorId);
      const sameAuthor = join(authorId);

      return {
        title,
        author: author.name,
        editor: editor.name,
        sameAuthor: sameAuthor.name,
      };
    },
    { orderBy: { id: "asc" }, limit: 3 },
  );

  const ranked = db
    .posts(
      ({ authorId, title, views, id }, { rowNumber }) => ({
        authorId,
        title,
        views,
        position: rowNumber().over({
          partitionBy: [authorId],
          orderBy: [views.descending, id.ascending],
        }),
      }),
      { where: { state: "published" } },
    )
    .cte("ranked_posts");

  const topPosts = ranked(
    ({ authorId, title, views, position }) => ({
      authorId,
      title,
      views,
      position,
    }),
    { where: ({ position }) => position.atMost(2) },
  ).cte("top_posts");

  const totals = db
    .posts(
      ({ authorId }, { count }) => ({
        authorId,
        publications: count(),
      }),
      {
        where: { state: "published" },
        groupBy: ({ authorId }) => [authorId],
        having: (_, { selected }) => selected.publications.above(0),
      },
    )
    .cte("post_totals");

  const analytics = db.users(
    ({ id: userId, name }, { leftJoin, coalesce }) => {
      const total = leftJoin(totals, ({ authorId }) => authorId.is(userId));

      return {
        name,
        publications: coalesce(total.publications, 0),
        best: topPosts(
          ({ title, views, position }) => ({
            title,
            views,
            position,
          }),
          {
            where: ({ authorId }) => authorId.is(userId),
            orderBy: ({ position }) => position.ascending,
          },
        ),
      };
    },
    { orderBy: { id: "asc" } },
  );

  for (const [name, query] of Object.entries({
    feed,
    reviewed,
    repeated,
    analytics,
  })) {
    console.log(name, query.toSQL());

    if (process.env.DATABASE_URL) {
      console.log(await query);
    }
  }
} finally {
  await db.$close();
}
