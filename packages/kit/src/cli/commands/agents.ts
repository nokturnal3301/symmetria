import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  agentFileLines,
  agentFilesFailed,
  agentTargets,
  planAgentFiles,
  writeAgentFiles,
} from "../agents";
import { formatAgentFiles } from "../ui/format";
import type { CliContext } from "../context";

/**
 * `agents [directory]`: write the Symmetria rules into the project's agent
 * files, or bring the block they hold up to date after an upgrade. A file
 * that cannot take the rules is reported with the reason after the others
 * are written, and the exit code is 1.
 */
export const agents = async (
  context: CliContext,
  name: string | undefined,
): Promise<void> => {
  const directory = resolve(name ?? ".");
  const found = await stat(directory).catch(() => undefined);

  if (!found?.isDirectory()) {
    throw new Error(
      `symmetria: agents writes into a project directory, and "${name}" is not one`,
    );
  }

  const files = await writeAgentFiles(
    await planAgentFiles(directory, agentTargets(context.values.ai)),
  );

  context.emit({
    json: { directory, files },
    pretty: () => formatAgentFiles(files, context.color),
    plain: () => `Agent rules\n${agentFileLines(files).join("\n")}`,
  });

  if (agentFilesFailed(files)) {
    process.exitCode = 1;
  }
};
