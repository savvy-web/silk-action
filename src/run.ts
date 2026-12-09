/**
 * The run so far: one accumulator the phases fold their results into.
 *
 * @remarks
 * `RunState` holds what has happened, and {@link toResult} renders it as the
 * published {@link RunResult}. The program folds a phase in, publishes
 * `toResult(state, { final: false })` as an interim result, and publishes the
 * final one exactly once, when the run ends. An interim result never claims
 * success: the run is not over, so a job cancelled or killed after it must not
 * leave an output saying it worked.
 *
 * Phase durations come from `Effect.timed`, which reads the clock's monotonic
 * time (`process.hrtime` on the live clock), so a wall clock that is set back
 * mid-phase cannot make a duration negative.
 *
 * @module run
 */

import type { Result } from "effect";
import { Duration, Effect } from "effect";
import { ResultIdentity } from "./contract/identity.js";
import type { OperationResult } from "./contract/result.js";
import { PhaseResult, RunResult } from "./contract/result.js";

/** What a run has done so far. */
export interface RunState {
	/** The plan's id; empty until a plan is resolved. */
	readonly planId: string;
	/** The phases that have finished, in order. */
	readonly phases: ReadonlyArray<PhaseResult>;
	/** What the checkout landed on; absent when there was no checkout or it did not happen. */
	readonly checkout?: { readonly ref: string; readonly sha: string };
	/** What the setup phase finished; absent when the plan named no setup or the run stopped before it. After a failed setup it holds what finished. */
	readonly setup?: NonNullable<RunResult["setup"]>;
	/** One result per operation, in plan order; empty until the operations phase ends or the run stops short. */
	readonly operations: ReadonlyArray<OperationResult>;
}

/** The run before anything has happened. */
export const emptyRun: RunState = { planId: "", phases: [], operations: [] };

/** The state with `phase` appended. */
export const withPhase = (state: RunState, phase: PhaseResult): RunState => ({
	...state,
	phases: [...state.phases, phase],
});

/**
 * The published result for a state.
 *
 * @remarks
 * With `final` true the conclusion follows from the state: `failure` when any
 * phase failed or any operation is `failure` or `timed_out`, otherwise
 * `success`. With `final` false it is always `failure`: an interim result
 * never claims success. The rest of the document is the state as it is.
 */
export const toResult = (state: RunState, options: { readonly final: boolean }): RunResult => {
	const failed =
		state.phases.some((phase) => phase.conclusion === "failure") ||
		state.operations.some((operation) => operation.conclusion === "failure" || operation.conclusion === "timed_out");
	return new RunResult({
		...state,
		$schema: ResultIdentity.$id,
		conclusion: options.final && !failed ? "success" : "failure",
	});
};

/** How a phase ended and, once its conclusion is known, the result to fold in. */
interface TimedPhase<A, E> {
	readonly outcome: Result.Result<A, E>;
	readonly phase: (conclusion: PhaseResult["conclusion"]) => PhaseResult;
}

/**
 * Runs `effect` to its typed outcome and times it as phase `name`.
 *
 * @remarks
 * Catches only the typed failure: a defect and an interruption pass through,
 * so a cancelled run is still cancelled. The duration is whole milliseconds on
 * the clock's monotonic read.
 */
export const timedPhase = <A, E, R>(
	name: PhaseResult["name"],
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<TimedPhase<A, E>, never, R> =>
	Effect.timed(Effect.result(effect)).pipe(
		Effect.map(([duration, outcome]) => ({
			outcome,
			phase: (conclusion) => new PhaseResult({ name, conclusion, durationMs: Math.round(Duration.toMillis(duration)) }),
		})),
	);
