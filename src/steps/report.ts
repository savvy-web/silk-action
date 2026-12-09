/**
 * Step: report the run: the job summary, then `run-finished`; or, when the
 * plan could not be resolved, the job summary alone.
 *
 * @remarks
 * Failure posture: degrade-to-warning. The summary is a
 * report about work that already happened, so a summary the runner refuses to
 * take is one warning (`formatSummaryDegraded`) and the step goes on to tell
 * the bot. `Reporter.emit` never fails, so neither does this step.
 *
 * The step sets no outputs: the program publishes the `result` output as soon
 * as the result is known, ahead of this step, so it survives a failure here.
 *
 * @module steps/report
 */

import { ActionOutputs } from "@effected/github-actions";
import { Data, Effect, Option } from "effect";
import { Reporter } from "../bot/reporter.js";
import type { Plan } from "../contract/plan.js";
import type { RunResult } from "../contract/result.js";
import type { PlanFailure } from "../format.js";
import { buildPlanFailedSummary, buildRunSummary, formatSummaryDegraded } from "../format.js";

/**
 * Raised (shaped, then logged, never raised past this module) when the runner
 * refuses the `GITHUB_STEP_SUMMARY` write.
 */
class SummaryWriteError extends Data.TaggedError("SummaryWriteError")<{
	readonly reason: "write-failed";
	readonly message: string;
	readonly cause?: unknown;
}> {}

/** Appends markdown to the job summary, shaping a refusal from the runner as a {@link SummaryWriteError}. */
const appendSummary = (content: string): Effect.Effect<void, SummaryWriteError, ActionOutputs> =>
	Effect.gen(function* () {
		const outputs = yield* ActionOutputs;
		yield* outputs
			.summary(content)
			.pipe(
				Effect.mapError((cause) => new SummaryWriteError({ reason: "write-failed", message: String(cause), cause })),
			);
	});

/** Appends to the job summary, degrading a refusal to one warning. Never fails. */
const writeSummary = (content: string): Effect.Effect<void, never, ActionOutputs> =>
	appendSummary(content).pipe(Effect.catch((error) => Effect.logWarning(formatSummaryDegraded(error.message))));

/**
 * Writes the job summary of a run whose plan could not be resolved: why, from
 * the error (see `buildPlanFailedSummary`). Never fails, and tells the bot nothing: with no
 * plan there is nothing to report on.
 */
export const reportPlanFailure = (failure: PlanFailure): Effect.Effect<void, never, ActionOutputs> =>
	writeSummary(buildPlanFailedSummary(failure));

/**
 * Writes the run summary to the job summary, then emits `run-finished` with
 * `result`. Never fails.
 *
 * @remarks
 * Operation names come from the plan; with `Option.none()` (the plan was never
 * obtained) the summary names operations by id.
 */
export const report = (
	result: RunResult,
	plan: Option.Option<Plan>,
): Effect.Effect<void, never, ActionOutputs | Reporter> =>
	Effect.gen(function* () {
		const reporter = yield* Reporter;
		const names = Object.fromEntries(
			Option.match(plan, {
				onNone: () => [],
				onSome: (value) => value.operations.map((operation) => [operation.id, operation.name] as const),
			}),
		);
		yield* writeSummary(buildRunSummary(result, names));
		yield* reporter.emit({ type: "run-finished", result });
	});
