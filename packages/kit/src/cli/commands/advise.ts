import { readFile } from "node:fs/promises";
import type { ProfiledRequest } from "symmetria";
import { adviceLines, advisePlan, rankQueries } from "../../advice";
import type { CliContext, Project } from "../context";
import { profilerEndpoint, profilerHttpError } from "../screens/profiler";
import { terminalText } from "../ui/style";
import { profiledRequests } from "./profile";

/** Saved plans work offline. Live advice asks for estimates, never ANALYZE. */
export const advise = async (
  context: CliContext,
  project: Project,
  file?: string,
) => {
  const schema = project.snapshot();
  const show = (plan: unknown) => advisePlan(plan, schema);
  const render = (candidates: ReturnType<typeof show>) =>
    candidates.length
      ? adviceLines(candidates).map(terminalText).join("\n")
      : "No additional index identified for this plan.";
  if (file) {
    const text = await readFile(file, "utf8");
    let plan: unknown;
    try {
      plan = JSON.parse(text);
    } catch {
      throw new Error(`symmetria: ${file} is not a JSON plan`);
    }
    const candidates = show(plan);
    context.emit({
      json: { candidates },
      indent: 2,
      plain: () => render(candidates),
    });
    return;
  }

  const address = context.values["profile-url"] ?? "http://127.0.0.1:7331";
  const token =
    context.values["profile-token"] ?? process.env.SYMMETRIA_PROFILE_TOKEN;
  if (!token)
    throw new Error(
      "symmetria: advise needs a plan.json file or a profiler token (--profile-token or SYMMETRIA_PROFILE_TOKEN)",
    );
  const requests = await profiledRequests(address, token);
  if (
    !Array.isArray(requests) ||
    requests.some(
      (request) =>
        !Array.isArray(request?.queries) ||
        request.queries.some(
          (query: Partial<ProfiledRequest["queries"][number]> | null) =>
            !query ||
            !Number.isSafeInteger(query.id) ||
            typeof query.sql !== "string" ||
            !Number.isFinite(query.databaseMs),
        ),
    )
  )
    throw new Error("symmetria: invalid profiler response");
  const top = rankQueries(requests as ProfiledRequest[]).slice(0, 5);
  const queries: ((typeof top)[number] & {
    candidates: ReturnType<typeof show>;
  })[] = [];
  for (const row of top) {
    const response = await fetch(
      profilerEndpoint(address, `explain?id=${row.id}&analyze=false`),
      {
        method: "POST",
        headers: { "x-symmetria-token": token },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw new Error(profilerHttpError(response.status));
    queries.push({ ...row, candidates: show(await response.json()) });
  }
  context.emit({
    json: { queries },
    indent: 2,
    plain: () =>
      queries.length
        ? queries
            .map(
              (q) =>
                `SELECT #${q.id}: ${q.databaseMs.toFixed(2)} ms across ${q.calls} ${q.calls === 1 ? "call" : "calls"}; slowest ${q.slowestMs.toFixed(2)} ms.\n${render(q.candidates)}`,
            )
            .join("\n\n")
        : "No completed SELECT queries retained.",
  });
};
