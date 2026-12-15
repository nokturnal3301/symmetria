import { prepare, text } from "symmetria";
import { connect } from "./database";
import { authorFeed } from "./queries";

const db = connect();

try {
  console.log(await authorFeed(db));

  const feed = db.posts(
    ({ id, title, views, createdAt }) => ({
      id,
      title,
      views,
      createdAt,
    }),
    {
      where: ({ state }) => state.is.published,
      orderBy: ({ createdAt, id }) => [createdAt.descending, id.descending],
    },
  );

  const firstPage = await feed.page({ size: 2 });
  console.log(firstPage);

  if (firstPage.nextCursor) {
    console.log(
      await feed.page({
        size: 2,
        after: firstPage.nextCursor,
      }),
    );
  }

  const lookup = prepare({ slug: text }, ({ slug }) =>
    db.posts.by.slug(slug)(({ title, views }) => ({
      title,
      views,
    })),
  );
  console.log(await lookup({ slug: "typed-sql" }));
} finally {
  await db.$close();
}
