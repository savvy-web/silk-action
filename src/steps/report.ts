/**
 * Step: report the run: the job summary, then `run-finished`.
 *
 * @remarks
 * Failure posture: degrade-to-warning, like `write-summary`. The summary is a
 * report about work that already happened, so a summary the runner refuses to
 * take is one warning (`formatSummaryDegraded`) and the step goes on to tell
 * the bot. `Reporter.emit` never fails, so neither does this step.
 *
 * The step sets no outputs: the program publishes the `result` output as soon
 * as the result is known, ahead of this step, so it survives a failure here.
 *
 * @module steps/report
 */

import type { ActionOutputs } from "@effected/github-actions";
import { Effect, Option } from "effect";
import { Reporter } from "../bot/reporter.js";
import type { Plan } from "../contract/plan.js";
import type { RunResult } from "../contract/result.js";
import { buildRunSummary, formatSummaryDegraded } from "../format.js";
import { appendSummary } from "./write-summary.js";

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
		yield* appendSummary(buildRunSummary(result, names)).pipe(
			Effect.catch((error) => Effect.logWarning(formatSummaryDegraded(error.message))),
		);
		yield* reporter.emit({ type: "run-finished", result });
	});
