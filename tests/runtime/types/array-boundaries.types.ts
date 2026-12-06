import {
  schema,
  int,
  text,
  numeric,
  jsonb,
  type InferInsert,
} from "../../../packages/runtime/src";

type Equal<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : false
  : false;
type Assert<Condition extends true> = Condition;
const model = schema({
  plain: { primary: int.primaryKey.array, unique: text.unique.array },
  keyed: {
    key: int.array.primaryKey,
    unique: text.array.unique,
    nullable: int.array.nullable,
  },
});

// @ts-expect-error array() drops scalar primary-key constraints
model.plain.byId([1]);
// @ts-expect-error array() drops scalar uniqueness constraints
model.plain.by.unique(["value"]);
model.keyed.byId([1]);
model.keyed.by.unique(["value"]);
const lengths = model.keyed((keyed) => ({
  required: keyed.key.length(),
  nullable: keyed.nullable.length(),
}));
type Lengths = Assert<
  Equal<
    Awaited<ReturnType<typeof lengths.execute>>,
    { required: number; nullable: number | null }[]
  >
>;

{
  // A write takes no null element, as the array codec refuses one; only a
  // JSON element may be null.
  const lists = schema({
    rows: {
      id: int.auto,
      amounts: numeric(10, 2).array,
      counts: int.array,
      notes: jsonb<string | null>().array.nullable,
    },
  });
  const fromForm = "19.99" as string;
  lists.rows.insert({ amounts: ["1.50", fromForm], counts: [1] });
  lists.rows.insert({ amounts: [], counts: [], notes: ["a", null] });
  // @ts-expect-error a numeric array takes no null element
  lists.rows.insert({ amounts: ["1.50", null], counts: [1] });
  // @ts-expect-error nor in an update
  lists.rows.update({ amounts: [null] });
  const inferred: InferInsert<typeof lists.rows> = {
    // @ts-expect-error nor in the inferred insert type
    amounts: [null],
    counts: [1],
  };
  void inferred;
  // @ts-expect-error an int array takes none either
  lists.rows.insert({ amounts: [], counts: [1, null] });
}
