/**
 * Step: run the plan's operations, in order, and tell the bot about each.
 *
 * @remarks
 * Failure posture: this step never fails for an operation. A command that
 * fails, times out or cannot start is an {@link OperationResult} (see
 * `runOperation`) and the run goes on, unless the plan said `failFast`. It
 * never fails. The runner is vetted before this step, and before the checkout,
 * by {@link requireSupportedRunner}, so a refused runner has had no side effect.
 *
 * Each operation runs inside the logger's `group`, not a `step`: the command
 * writes straight to the action's stdout, so only a group's `::group::` /
 * `::endgroup::` bracket can fold its output in the runner's log. A step would
 * hold and neutralize only the action's own lines. `operationLine` is logged
 * after the group closes, so the verdict stays visible with the group folded.
 * An operation that is skipped opens no group.
 *
 * Events are emitted one at a time, in execution order, so their sequence
 * numbers follow it.
 *
 * @module steps/operations
 */

import { ActionLogger } from "@effected/github-actions";
import type { FileSystem, Path } from "effect";
import { Data, Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Reporter } from "../bot/reporter.js";
import type { PlanEvent } from "../contract/event.js";
import type { Plan } from "../contract/plan.js";
import { OperationResult } from "../contract/result.js";
import { operationLine } from "../format.js";
import type { OperationContext } from "../operations/run.js";
import { runOperation } from "../operations/run.js";

/**
 * Raised when the action is asked to run on a runner it does not support,
 * before any operation starts.
 */
export class UnsupportedRunnerError extends Data.TaggedError("UnsupportedRunnerError")<{
	readonly os: string;
	readonly message: string;
}> {}

/**
 * Fails with {@link UnsupportedRunnerError} on a runner the action does not
 * support (Windows), and succeeds otherwise.
 *
 * @remarks
 * The program calls it right after the plan phase, before the checkout, so no
 * event has been emitted, no process spawned and nothing fetched.
 */
export const requireSupportedRunner = (os: string): Effect.Effect<void, UnsupportedRunnerError> =>
	os === "Windows"
		? Effect.fail(new UnsupportedRunnerError({ os, message: "silk-action does not support Windows runners yet." }))
		: Effect.void;

/** The result of an operation that never started. */
const skipped = (id: string): OperationResult => new OperationResult({ id, conclusion: "skipped", durationMs: 0 });

/**
 * Every operation of the plan, skipped: what a run reports when it ended
 * before any operation could start.
 */
export const skipAll = (plan: Plan): ReadonlyArray<OperationResult> =>
	plan.operations.map((operation) => skipped(operation.id));

/** The `operation-finished` event for a result. */
const finishedEvent = (result: OperationResult): PlanEvent => ({
	type: "operation-finished",
	operationId: result.id,
	conclusion: result.conclusion,
	...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
	durationMs: result.durationMs,
});

/**
 * Runs the plan's operations in order and returns one result for each.
 *
 * @remarks
 * With `failFast` true, an operation that follows any operation which did not
 * conclude `success` is `skipped`: it emits `operation-finished` only. Unset or
 * false, every operation runs whatever came before it.
 */
export const runOperations = (
	plan: Plan,
	context: OperationContext,
): Effect.Effect<
	ReadonlyArray<OperationResult>,
	never,
	Reporter | ActionLogger | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const reporter = yield* Reporter;
		const logger = yield* ActionLogger;
		const results: Array<OperationResult> = [];
		for (const operation of plan.operations) {
			const halted = plan.failFast === true && results.some((earlier) => earlier.conclusion !== "success");
			if (!halted) {
				yield* reporter.emit({ type: "operation-started", operationId: operation.id });
			}
			const result = halted
				? skipped(operation.id)
				: yield* logger.group(operation.name, runOperation(operation, context));
			yield* Effect.logInfo(operationLine(result, operation.name));
			yield* reporter.emit(finishedEvent(result));
			results.push(result);
		}
		return results;
	});
