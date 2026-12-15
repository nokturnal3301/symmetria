import { connect } from "./database";

const db = connect();

try {
  const ranked = db
    .posts(({ title, authorId, views, id }, { rowNumber }) => ({
      title,
      authorId,
      position: rowNumber().over({
        partitionBy: [authorId],
        orderBy: [views.descending, id.ascending],
      }),
    }))
    .cte("ranked_posts");

  console.log(await ranked({ where: ({ position }) => position.atMost(2) }));
} finally {
  await db.$close();
}
