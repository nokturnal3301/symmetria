import { describe, expect, test } from "bun:test";
import {
  schema,
  table,
  junction,
  uuid,
  text,
  int,
  bool,
  oneOf,
  timestamptz,
  self,
  index,
  link,
  many,
  type TableSnapshot,
} from "../../../packages/runtime/src";

const database = schema({
  users: {
    id: uuid.v7,
    email: text.unique,
    name: text.nullable,
    role: oneOf("admin", "member", "guest"),
    createdAt: timestamptz.now,
  },
  profiles: ({ users }) => ({
    id: uuid.v7,
    bio: text.nullable,
    user: users.unique,
  }),
  posts: ({ users }) => ({
    id: uuid.v7,
    title: text,
    views: int.default(0),
    published: bool.default(false),
    author: users.inverse("authored"),
    editor: users.nullable.onDelete.setNull.inverse("edited"),
    createdAt: timestamptz.now,
  }),
  tags: { id: uuid.v7, name: text.unique },
  postTags: ({ posts, tags }) =>
    junction({ post: posts, tag: tags, addedAt: timestamptz.now }),
  categories: ({ categories }) => ({
    id: uuid.v7,
    title: text,
    parent: categories.nullable.inverse("children"),
  }),
});

const snapshot = database.$snapshot();
const tablesByName = Object.fromEntries(
  snapshot.tables.map((table) => [table.name, table]),
);

const column = (tableName: string, columnName: string) => {
  const foundColumn = tablesByName[tableName]?.columns.find(
    (column) => column.name === columnName,
  );

  if (!foundColumn) {
    throw new Error(`no column ${tableName}.${columnName}`);
  }

  return foundColumn;
};

const relation = (tableName: string, relationName: string) => {
  const foundRelation = tablesByName[tableName]?.relations.find(
    (relation) => relation.name === relationName,
  );

  if (!foundRelation) {
    throw new Error(`no relation ${tableName}.${relationName}`);
  }

  return foundRelation;
};

describe("naming", () => {
  test("tables are named by their schema() keys, snake_cased", () => {
    expect(tablesByName.postTags?.sqlName).toBe("post_tags");
    expect(tablesByName.users?.sqlName).toBe("users");
    expect(database.postTags.$name).toBe("post_tags");
  });

  test("columns are snake_cased", () => {
    expect(column("users", "createdAt").sqlName).toBe("created_at");
  });
});

describe("columns", () => {
  test("id convention makes it the primary key", () => {
    expect(column("users", "id").primaryKey).toBe(true);
    expect(column("users", "email").primaryKey).toBe(false);
  });

  test("semantic defaults: uuid.v7 / timestamptz.now", () => {
    expect(column("users", "id").default).toEqual({
      kind: "sql",
      sql: "uuidv7()",
    });
    expect(column("users", "createdAt").default).toEqual({
      kind: "sql",
      sql: "now()",
    });
  });

  test("value defaults", () => {
    expect(column("posts", "views").default).toEqual({
      kind: "value",
      value: 0,
    });
    expect(column("posts", "published").default).toEqual({
      kind: "value",
      value: false,
    });
  });

  test("modifiers: unique / nullable", () => {
    expect(column("users", "email").unique).toBe(true);
    expect(column("users", "name").notNull).toBe(false);
    expect(column("users", "email").notNull).toBe(true);
  });

  test("oneOf collects enum values", () => {
    expect(column("users", "role").enumerationValues).toEqual([
      "admin",
      "member",
      "guest",
    ]);
  });
});

describe("foreign keys from table-valued columns", () => {
  test("author: users → author_id uuid NOT NULL references users(id)", () => {
    const foreignKey = column("posts", "authorId");
    expect(foreignKey.sqlName).toBe("author_id");
    expect(foreignKey.sqlType).toBe("uuid");
    expect(foreignKey.notNull).toBe(true);
    expect(foreignKey.references).toEqual({
      table: "users",
      column: "id",
      onDelete: "restrict",
    });
  });

  test("editor: users.nullable.onDelete.setNull → nullable FK with set null", () => {
    const foreignKey = column("posts", "editorId");
    expect(foreignKey.notNull).toBe(false);
    expect(foreignKey.references?.onDelete).toBe("set null");
  });

  test("user: users.unique → 1:1 unique FK", () => {
    const foreignKey = column("profiles", "userId");
    expect(foreignKey.unique).toBe(true);
    expect(foreignKey.notNull).toBe(true);
  });

  test("self reference targets own table and allows null", () => {
    const foreignKey = column("categories", "parentId");
    expect(foreignKey.references?.table).toBe("categories");
    expect(foreignKey.notNull).toBe(false);
  });
});

describe("junction()", () => {
  test("indexes the second key unless a declared index already leads with it", () => {
    const linkIndexes = (snapshot: { tables: readonly TableSnapshot[] }) =>
      snapshot.tables
        .find((table) => table.junction)!
        .indexes?.map((index) => [index.sqlName, index.keys]);

    expect(
      linkIndexes(
        schema({
          posts: { id: int.auto },
          tags: { id: int.auto },
          postTags: ({ posts, tags }) =>
            junction({ post: posts.index, tag: tags }),
        }).$snapshot(),
      ),
    ).toEqual([["post_tags_tag_id_post_id_idx", ['"tag_id"', '"post_id"']]]);
    expect(
      linkIndexes(
        schema({
          posts: { id: int.auto },
          tags: { id: int.auto },
          postTags: ({ posts, tags }) =>
            junction({ post: posts, tag: tags }).indexes((link) => ({
              byTag: index(link.tagId, link.postId),
            })),
        }).$snapshot(),
      ),
    ).toEqual([["post_tags_by_tag_idx", ['"tag_id"', '"post_id"']]]);
  });

  test("both foreign keys form the composite primary key", () => {
    expect(tablesByName.postTags?.junction).toBe(true);
    expect(column("postTags", "postId").primaryKey).toBe(true);
    expect(column("postTags", "tagId").primaryKey).toBe(true);
  });

  test("extra data columns stay ordinary columns", () => {
    expect(column("postTags", "addedAt").primaryKey).toBe(false);
  });

  test("a plain two-reference table is not a junction", () => {
    const plain = schema({
      users: { id: uuid.v7 },
      teams: { id: uuid.v7 },
      memberships: ({ users, teams }) => ({ user: users, team: teams }),
    });
    const memberships = plain
      .$snapshot()
      .tables.find((table) => table.name === "memberships");
    expect(memberships?.junction).toBe(false);
    expect(memberships?.columns.every((column) => !column.primaryKey)).toBe(
      true,
    );
    expect(
      plain
        .$snapshot()
        .tables.find((table) => table.name === "users")
        ?.relations.map((relation) => relation.name),
    ).toEqual(["memberships"]);
    expect(tablesByName.profiles?.junction).toBe(false);
  });

  test("declaration errors are reported at junction()", () => {
    const users = table({ id: uuid.v7 });
    const teams = table({ id: uuid.v7 });
    expect(() => junction({ user: users })).toThrow(/exactly two/);
    expect(() => junction({ user: users, team: teams, id: uuid.v7 })).toThrow(
      /both foreign keys/,
    );
    expect(() =>
      junction({ user: users, team: teams, code: text.primaryKey }),
    ).toThrow(/both foreign keys/);
    expect(() =>
      (
        junction({ user: users, team: teams }) as unknown as {
          primaryKey: (callback: () => never[]) => unknown;
        }
      ).primaryKey(() => []),
    ).toThrow(/both foreign keys/);
  });
});

describe("relations", () => {
  test("forward: posts.author / posts.editor", () => {
    expect(relation("posts", "author")).toMatchObject({
      kind: "one",
      target: "users",
      nullable: false,
    });
    expect(relation("posts", "editor")).toMatchObject({
      kind: "one",
      target: "users",
      nullable: true,
    });
  });

  test("reverse 1:1 is a single object relation", () => {
    expect(relation("users", "profiles")).toMatchObject({
      kind: "one",
      target: "profiles",
      reverse: true,
    });
  });

  test("ambiguous reverses use inverse() names", () => {
    expect(relation("users", "authored")).toMatchObject({
      kind: "many",
      target: "posts",
      foreignKey: "authorId",
    });
    expect(relation("users", "edited")).toMatchObject({
      kind: "many",
      target: "posts",
      foreignKey: "editorId",
    });
  });

  test("M:N through junction, both directions", () => {
    expect(relation("posts", "tags")).toMatchObject({
      kind: "through",
      target: "tags",
      junction: "postTags",
      sourceForeignKey: "postId",
      targetForeignKey: "tagId",
    });
    expect(relation("tags", "posts")).toMatchObject({
      kind: "through",
      target: "posts",
      junction: "postTags",
    });
  });

  test("junction itself stays reachable as a reverse relation", () => {
    expect(relation("posts", "postTags")).toMatchObject({
      kind: "many",
      reverse: true,
    });
  });

  test("self-reference: forward auto, reverse via inverse()", () => {
    expect(relation("categories", "parent")).toMatchObject({
      kind: "one",
      target: "categories",
      nullable: true,
    });
    expect(relation("categories", "children")).toMatchObject({
      kind: "many",
      target: "categories",
      reverse: true,
    });
  });

  test("modular self: chain carries FK actions and the named reverse relation", () => {
    const tree = schema({
      tasks: table({
        id: int.auto,
        parent: self.nullable.onDelete.cascade.inverse("subtasks"),
      }),
    }).$snapshot().tables[0]!;
    expect(
      tree.columns.find((column) => column.name === "parentId"),
    ).toMatchObject({
      notNull: false,
      references: { table: "tasks", column: "id", onDelete: "cascade" },
    });
    expect(tree.relations).toEqual([
      expect.objectContaining({ name: "parent", kind: "one", target: "tasks" }),
      expect.objectContaining({
        name: "subtasks",
        kind: "many",
        target: "tasks",
        reverse: true,
      }),
    ]);
  });
});

describe("errors", () => {
  test("ambiguous reverse without inverse() throws with guidance", () => {
    expect(() =>
      // @ts-expect-error colliding inverse names fail during type checking too
      schema({
        users: { id: uuid.v7 },
        posts: ({ users }) => ({ id: uuid.v7, author: users, editor: users }),
      }),
    ).toThrow(
      /relation name "posts" on "users" is ambiguous .*declare the relations as slots .* or name the reverse side on the reference with \.inverse\("<name>"\)/,
    );
  });

  test("two collections of one name through a junction are told to use slots", () => {
    const users = table({ id: int.auto });
    const tags = table({ id: int.auto });

    // A junction's keys take no .inverse(), so the advice must not name it.
    expect(() =>
      // @ts-expect-error both junctions give users a collection named "tags"
      schema({
        users,
        tags,
        chosen: junction({ user: users, tag: tags }),
        hidden: junction({ user: users, tag: tags }),
      }),
    ).toThrow(
      /relation name "tags" on "users" is ambiguous \(M:N through chosen vs M:N through hidden\)\. Give each collection its own name: declare them as slots of their tables and join the slots, link\(<table>\.<slot>, <table>\.<slot>\) or <slot>: many\(<table>\.<slot>\)$/,
    );

    // A table joined with itself: one slot of it cannot name the other, so
    // only link() is advised, and following the advice works.
    expect(() =>
      // @ts-expect-error both keys give users a collection named "users"
      schema({ users, follows: junction({ a: users, b: users }) }),
    ).toThrow(
      /relation name "users" on "users" is ambiguous \(M:N through follows vs M:N through follows\)\. Give each side its own name: declare two slots on "users" and join them, link\(users\.<slot>, users\.<slot>\)$/,
    );

    const people = table({ id: int.auto, following: many, followers: many });

    expect(() =>
      schema({ people, follows: link(people.following, people.followers) }),
    ).not.toThrow();
  });

  test("referencing a table outside the schema throws", () => {
    const outside = table({ id: uuid.v7 });
    const inside = table({ id: uuid.v7, reference: outside });
    // @ts-expect-error the referenced table must be part of the registry
    expect(() => schema({ inside })).toThrow(/outside this schema/);
  });

  test("referencing a table without a primary key throws", () => {
    const withoutPrimaryKey = table({ label: text });
    const other = table({ id: uuid.v7, reference: withoutPrimaryKey });
    expect(() => schema({ withoutPrimaryKey, other })).toThrow(/primary key/);
  });

  test("table names that would shadow the database's own members are reserved", () => {
    for (const name of [
      "$scope",
      "$batch",
      "$snapshot",
      "$close",
      "$transaction",
      "$createIndexes",
      "then",
    ]) {
      expect(() => schema({ [name]: { id: uuid.v7 } } as never)).toThrow(
        `symmetria: reserved table name "${name}"`,
      );
    }
  });
});

describe("snapshot is plain data", () => {
  test("round-trips through JSON", () => {
    const json = JSON.parse(JSON.stringify(snapshot));
    expect(json).toEqual(snapshot);
  });

  test("tables are sorted for stable diffs", () => {
    const names = snapshot.tables.map((table) => table.name);
    expect(names).toEqual([...names].sort());
  });
});
