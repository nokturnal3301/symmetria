import {
  schema,
  table,
  int,
  text,
  bool,
  many,
  maybe,
  bigint,
  jsonb,
} from "symmetria";

const users = table({
  id: int,
  name: text,
  active: bool.default(true),
  edited: many,
});

const posts = table({
  id: int,
  title: text,
  views: bigint,
  editor: maybe(users.edited),
  metadata: jsonb<{ theme?: string | null }>(),
});

export const db = schema({ users, posts });
