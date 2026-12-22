import { sqlState, scopeViolation } from "../../driver/errors";
import {
  type TableBinding,
  type QueryExecutor,
  type MutationPlan,
  normalizeResult,
} from "../plan/types";
import { type MutationOptions } from "./types";
import type { MutationBinding } from "../select/prepared";
import { compilePlan, executeCompiled, executePlan } from "../compile";
import { duplicateKeyError, duplicateKeyProbe } from "./conflict-keys";
import { freeze } from "../plan/freeze";
import { callSite, located } from "../../call-site";

/** PostgreSQL's wire-protocol bind-parameter limit; larger multi-row INSERTs are split into atomic chunks. */
const PARAMETER_LIMIT = 65535;

/**
 * PostgreSQL's "ON CONFLICT DO UPDATE command cannot affect row a second
 * time". Its SQLSTATE 21000 also reports a subquery that returned more than
 * one row; the routine that raised it (or, without one, the untranslated
 * command name in the message) tells them apart.
 */
const conflictedTwice = (error: unknown): boolean => {
  if (sqlState(error) !== "21000") {
    return false;
  }

  const { routine, message } = error as {
    routine?: unknown;
    message?: unknown;
  };

  return typeof routine === "string"
    ? routine === "ExecOnConflictUpdate" || routine === "ExecOnConflictLockRow"
    : typeof message === "string" && message.includes("ON CONFLICT DO UPDATE");
};

export const createExecution = (
  root: TableBinding,
  executor: QueryExecutor | undefined,
  options: MutationOptions,
) => {
  const chunkPlans = new WeakMap<MutationPlan, readonly MutationPlan[]>();
  // A write is made where the application calls insert(), update() or
  // delete(): the stack of a failure leads back there. A write the library
  // makes for a query of its own has no place to record (`null`).
  const site = callSite() ?? null;

  const executeChunked = async (
    state: MutationPlan,
    binding?: MutationBinding,
  ) => {
    const limit = PARAMETER_LIMIT;
    const compiled = binding?.compile ?? compilePlan;
    let chunks = chunkPlans.get(state);

    const run = (plan: MutationPlan, execute: QueryExecutor | undefined) => {
      const result = binding
        ? executeCompiled(plan, binding.compile(plan), execute, 0, site)
        : executePlan(plan, execute, site);
      const upsert = plan.conflict?.action === "update" && plan.conflict;

      return plan.checks || upsert
        ? result.catch((error: unknown) => {
            // PostgreSQL found two rows with one key ("cannot affect row a
            // second time"): the documented refusal, whatever the spelling.
            // Both are made here, in a callback of the event loop: their
            // stacks lead back to the write as a database error's does.
            if (upsert && conflictedTwice(error)) {
              throw located(
                duplicateKeyError(root, upsert.columns, error),
                site ?? undefined,
              );
            }

            throw plan.checks
              ? located(scopeViolation(error), site ?? undefined)
              : error;
          })
        : result;
    };

    if (
      state.kind !== "insert" ||
      state.values.length < 2 ||
      !options.atomic ||
      !limit ||
      // Atomic values bind at most one parameter each, so most inserts are
      // provably under the limit without compiling; compilePlan caches otherwise.
      (state.atomicValues &&
        state.values.length * root.table.columns.length + 1000 <= limit)
    ) {
      return run(state, executor);
    }

    if (!chunks && compiled(state).parameters.length <= limit) {
      // Rows sent as one array per column fit one statement however many
      // they are. One with more values than the limit still runs in a
      // savepoint, as a split insert does, so a failure the caller catches
      // leaves the transaction usable whichever form the insert takes.
      return state.values.length * Object.keys(state.values[0]!).length > limit
        ? options.atomic((atomicExecutor) => run(state, atomicExecutor))
        : run(state, executor);
    }

    // Halve until every chunk fits; rows may bind different numbers of parameters.
    if (!chunks) {
      const plans: MutationPlan[] = [];

      const split = (values: MutationPlan["values"]): void => {
        const chunk: MutationPlan = freeze({ ...state, values });

        if (values.length > 1 && compiled(chunk).parameters.length > limit) {
          const middle = Math.ceil(values.length / 2);
          split(values.slice(0, middle));
          split(values.slice(middle));
        } else {
          plans.push(chunk);
        }
      };

      split(state.values);
      chunks = plans;
      chunkPlans.set(state, chunks);
    }

    const runChunks = async (atomicExecutor: QueryExecutor | undefined) => {
      const rows: Record<string, unknown>[] = [];
      let affectedRows = 0;

      // Split over several statements, a later row with an earlier row's key
      // would overwrite it without an error. Keys this code cannot compare
      // as their type does (inet, interval, jsonb …) are compared by
      // PostgreSQL first, in the same transaction.
      if (state.conflict?.action === "update") {
        const probe = duplicateKeyProbe(
          state.conflict.columns,
          state.values,
          binding?.bound,
        );
        const execute = atomicExecutor ?? executor;

        if (
          probe &&
          execute &&
          normalizeResult(await execute(probe)).rows.length
        ) {
          throw duplicateKeyError(root, state.conflict.columns);
        }
      }

      for (const chunk of chunks!) {
        const result = await run(chunk, atomicExecutor);
        rows.push(...result.rows);
        affectedRows += result.affectedRows;
      }

      return { rows, affectedRows };
    };

    return options.atomic(runChunks);
  };
  return executeChunked;
};
