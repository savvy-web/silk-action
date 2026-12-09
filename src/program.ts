/**
 * The main-phase program: pure composition.
 *
 * @remarks
 * This module holds ONLY the pipeline: inputs, the three phases in order, the
 * result fold and the closing report. No I/O of its own, no formatting (that is
 * `format.ts`), no step bodies (those are `steps/*`). It is exported so tests
 * can run it against test layers without module-level execution; the entry
 * points (`main.ts`) do nothing but guard and run it.
 *
 * The logging contract: every skipped step says `Step: X — SKIPPED: <reason>`,
 * each phase logs a detect-headline, and the suite asserts on the captured log
 * stream, so the log IS the decision record.
 *
 * @module program
 */

import type {
	ActionEnvironmentError,
	ActionOutputError,
	ActionOutputs,
	ActionServices,
	ActionStateError,
	Checkout,
} from "@effected/github-actions";
import { ActionEnvironment, ActionLogger, ActionState } from "@effected/github-actions";
import type { Config, FileSystem, Layer, Path } from "effect";
import { Clock, Data, Effect, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { PlanSourceError } from "./bot/plan-source.js";
import { PlanSource } from "./bot/plan-source.js";
import type { Reporter } from "./bot/reporter.js";
import { ResultIdentity } from "./contract/identity.js";
import type { OperationResult } from "./contract/result.js";
import { PhaseResult, RunResult, emptyResult } from "./contract/result.js";
import { formatCheckedOut, formatDecodedInputs, formatPlanResolved, formatRunFailed, formatSkipped } from "./format.js";
import { makeAppLayer } from "./layers/app.js";
import type { InputError, Inputs, PlanInput } from "./schema/inputs.js";
import { readInputs } from "./schema/inputs.js";
import { emitOutputs } from "./schema/outputs.js";
import { withStepDebug } from "./shims/step-debug.js";
import { STATE_KEYS, StartTimeState } from "./state.js";
import type { CheckoutStepError } from "./steps/checkout.js";
import { runCheckout } from "./steps/checkout.js";
import type { UnsupportedRunnerError } from "./steps/operations.js";
import { runOperations, skipAll } from "./steps/operations.js";
import { report, reportPlanFailure } from "./steps/report.js";

/**
 * Raised when the operations ran and some did not succeed.
 *
 * @remarks
 * Only that: a run that never got as far as running the operations fails with
 * the error of the phase that stopped it. `failed` lists the ids whose
 * conclusion is `failure` or `timed_out`, in plan order; a skipped operation is
 * not listed.
 */
export class RunFailedError extends Data.TaggedError("RunFailedError")<{
	readonly failed: ReadonlyArray<string>;
	readonly message: string;
}> {}

/** What a phase did: how it ended, and how long it took on the `Clock`. */
interface Timed<A, E> {
	readonly outcome: Result.Result<A, E>;
	readonly durationMs: number;
}

/**
 * Runs `effect` to its typed outcome and times it.
 *
 * @remarks
 * Catches only the typed failure: a defect and an interruption pass through, so
 * a cancelled run is still cancelled.
 */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Timed<A, E>, never, R> =>
	Effect.gen(function* () {
		const start = yield* Clock.currentTimeMillis;
		const outcome = yield* Effect.result(effect);
		const end = yield* Clock.currentTimeMillis;
		return { outcome, durationMs: end - start };
	});

const phaseOf = (name: PhaseResult["name"], conclusion: PhaseResult["conclusion"], durationMs: number): PhaseResult =>
	new PhaseResult({ name, conclusion, durationMs });

/** The run result for what happened so far: the conclusion follows from the phases and operations. */
const buildResult = (params: {
	readonly planId: string;
	readonly phases: ReadonlyArray<PhaseResult>;
	readonly checkout?: { readonly ref: string; readonly sha: string };
	readonly operations: ReadonlyArray<OperationResult>;
}): RunResult => {
	const failed =
		params.phases.some((phase) => phase.conclusion === "failure") ||
		params.operations.some((operation) => operation.conclusion === "failure" || operation.conclusion === "timed_out");
	return new RunResult({
		$schema: ResultIdentity.$id,
		planId: params.planId,
		conclusion: failed ? "failure" : "success",
		phases: params.phases,
		...(params.checkout === undefined ? {} : { checkout: params.checkout }),
		operations: params.operations,
	});
};

/** Everything the phases need that `Action.run` supplies, besides what the app layer adds. */
type RuntimeServices =
	| ActionEnvironment
	| ActionLogger
	| ActionOutputs
	| ActionState
	| ChildProcessSpawner.ChildProcessSpawner
	| FileSystem.FileSystem
	| Path.Path;

/** Every way the program can fail. */
type ProgramError =
	| InputError
	| Config.ConfigError
	| ActionStateError
	| ActionOutputError
	| ActionEnvironmentError
	| PlanSourceError
	| CheckoutStepError
	| UnsupportedRunnerError
	| RunFailedError;

/**
 * The phases, over the services the app layer supplied.
 *
 * @remarks
 * Every result is published with `emitOutputs` as soon as it exists, before
 * `report` tells the bot and before the program fails, and never from an error
 * handler: a handler that re-published would overwrite a result describing work
 * that actually happened.
 *
 * Nothing here is uninterruptible and no interruption is caught: `Action.run`
 * interrupts the program on `SIGINT` / `SIGTERM`, so the scopes below close and
 * a running command's process group is stopped.
 */
const runPhases = (
	inputs: Inputs,
): Effect.Effect<
	void,
	| ActionOutputError
	| ActionEnvironmentError
	| PlanSourceError
	| CheckoutStepError
	| UnsupportedRunnerError
	| RunFailedError,
	RuntimeServices | PlanSource | Reporter | Checkout
> =>
	Effect.gen(function* () {
		const logger = yield* ActionLogger;
		const environment = yield* ActionEnvironment;
		const source = yield* PlanSource;

		// Plan. With no plan there is nothing to run and nobody to report to: the
		// result says the phase failed, the job summary says why, and no event is
		// sent.
		const resolved = yield* timed(
			logger.group(
				"Plan",
				source.resolve.pipe(
					Effect.tap((resolvedPlan) =>
						Effect.logInfo(formatPlanResolved(resolvedPlan.id, resolvedPlan.operations.length)),
					),
				),
			),
		);
		if (Result.isFailure(resolved.outcome)) {
			yield* emitOutputs(
				buildResult({ planId: "", phases: [phaseOf("plan", "failure", resolved.durationMs)], operations: [] }),
			);
			yield* reportPlanFailure(resolved.outcome.failure.message);
			return yield* Effect.fail(resolved.outcome.failure);
		}
		const resolvedPlan = resolved.outcome.success;
		const planPhase = phaseOf("plan", "success", resolved.durationMs);
		// Publish a result, then tell the bot: the output is set first, so it
		// survives anything `report` does.
		const publish = (result: RunResult) =>
			emitOutputs(result).pipe(Effect.andThen(report(result, Option.some(resolvedPlan))));

		// Checkout, when the plan has one. A failure skips every operation and is
		// still reported.
		let checkedOut: { readonly ref: string; readonly sha: string } | undefined;
		const checkoutPhases: Array<PhaseResult> = [];
		if (resolvedPlan.checkout === undefined) {
			yield* Effect.logInfo(formatSkipped("Checkout", "the plan has no checkout section"));
		} else {
			const spec = resolvedPlan.checkout;
			const attempt = yield* timed(
				logger.group(
					"Checkout",
					runCheckout(spec, inputs.token).pipe(
						Effect.tap((landed) => Effect.logInfo(formatCheckedOut(landed.ref, landed.sha))),
					),
				),
			);
			if (Result.isFailure(attempt.outcome)) {
				const result = buildResult({
					planId: resolvedPlan.id,
					phases: [planPhase, phaseOf("checkout", "failure", attempt.durationMs)],
					operations: skipAll(resolvedPlan),
				});
				yield* publish(result);
				return yield* Effect.fail(attempt.outcome.failure);
			}
			checkedOut = attempt.outcome.success;
			checkoutPhases.push(phaseOf("checkout", "success", attempt.durationMs));
		}

		// Operations. Each opens its own group, and the runner cannot nest groups,
		// so the phase around them is a heading.
		const ran = yield* timed(
			logger.phase(
				"Operations",
				Effect.gen(function* () {
					// Only the variables the operations use: a runner that leaves an
					// unrelated one unset or malformed does not stop the run.
					const { workspace } = yield* environment.pickGitHub("workspace");
					const { temp, os } = yield* environment.pickRunner("temp", "os");
					const all = yield* environment.all;
					return yield* runOperations(resolvedPlan, {
						workspace,
						tempDirectory: temp,
						environment: all,
						os,
					});
				}),
			),
		);
		if (Result.isFailure(ran.outcome)) {
			const result = buildResult({
				planId: resolvedPlan.id,
				phases: [planPhase, ...checkoutPhases, phaseOf("operations", "failure", ran.durationMs)],
				...(checkedOut === undefined ? {} : { checkout: checkedOut }),
				operations: skipAll(resolvedPlan),
			});
			yield* publish(result);
			return yield* Effect.fail(ran.outcome.failure);
		}
		const operations = ran.outcome.success;
		const failed = operations
			.filter((operation) => operation.conclusion === "failure" || operation.conclusion === "timed_out")
			.map((operation) => operation.id);
		const result = buildResult({
			planId: resolvedPlan.id,
			phases: [
				planPhase,
				...checkoutPhases,
				phaseOf("operations", failed.length === 0 ? "success" : "failure", ran.durationMs),
			],
			...(checkedOut === undefined ? {} : { checkout: checkedOut }),
			operations,
		});
		yield* publish(result);
		if (result.conclusion === "failure") {
			return yield* Effect.fail(new RunFailedError({ failed, message: formatRunFailed(failed) }));
		}
	});

/**
 * Builds the main-phase program from a function that supplies the app's
 * services for a decoded plan input.
 *
 * @remarks
 * `program` below is this over {@link makeAppLayer}. A test passes its own
 * layers instead, so the real program, inputs, ordering and failure paths run
 * against doubles.
 *
 * **The output baseline is emitted FIRST, before any work** (before
 * `readInputs`, which is the earliest thing that can abort the run) so every
 * declared output has a value on every exit path. Later writes only ever refine
 * it. Emitting up front rather than from an `Effect.onError` handler is
 * deliberate: a failure handler that re-emitted the baseline would OVERWRITE a
 * result already published, a false statement about work that actually
 * happened. A failure after a result landed leaves that result standing.
 *
 * Failure still fails the effect (never `setFailed`-and-return), so the job's
 * verdict comes from the error channel, rendered by `Action.run`.
 *
 * The inputs are decoded and the start time saved OUTSIDE the app layer: the
 * layer depends on the decoded plan input, so it is provided to the phases
 * from here.
 *
 * The whole phase runs under `withStepDebug` (a tracked shim, see
 * `shims/step-debug.ts`).
 */
export const makeProgram = <R>(
	layerFor: (plan: PlanInput) => Layer.Layer<PlanSource | Reporter | Checkout, never, R>,
): Effect.Effect<void, ProgramError, RuntimeServices | R> =>
	Effect.gen(function* () {
		yield* emitOutputs(emptyResult);

		const inputs = yield* readInputs;
		const state = yield* ActionState;
		yield* Effect.logDebug(formatDecodedInputs(inputs));

		// Cross-phase state: `post` reports duration from this.
		// Through `Clock`, never `Date.now()`: time is a service, so a test can pin it.
		const startedAt = yield* Clock.currentTimeMillis;
		yield* state.save(STATE_KEYS.startTime, new StartTimeState({ startedAt }), StartTimeState);

		yield* runPhases(inputs).pipe(Effect.provide(layerFor(inputs.plan)));
	}).pipe(withStepDebug);

/**
 * The main-phase program `Action.run` executes: {@link makeProgram} over the
 * production app layer.
 */
export const program: Effect.Effect<void, ProgramError, RuntimeServices | ActionServices> = makeProgram(makeAppLayer);
