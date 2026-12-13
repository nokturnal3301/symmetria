import { db } from "../../../src/database/index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const users = await db.users(({ id, name }) => ({ id, name }), {
    orderBy: { id: "asc" },
    limit: 20,
  });
  return Response.json(users);
}
