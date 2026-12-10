/**
 * The main-phase program: pure composition.
 *
 * @remarks
 * This module holds ONLY the pipeline: inputs, the phases in order, the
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
	PackageManagerInstaller,
	ToolInstaller,
} from "@effected/github-actions";
import { ActionEnvironment, ActionLogger, ActionState } from "@effected/github-actions";
import type { Config, FileSystem, Layer, Path } from "effect";
import { Clock, Data, Effect, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { PlanSourceError } from "./bot/plan-source.js";
import { PlanSource } from "./bot/plan-source.js";
import type { Reporter } from "./bot/reporter.js";
import type { PhaseResult, RunResult } from "./contract/result.js";
import { emptyResult } from "./contract/result.js";
import {
	formatCheckedOut,
	formatDecodedInputs,
	formatPlanResolved,
	formatRunFailed,
	formatSetUp,
	formatSkipped,
} from "./format.js";
import { makeAppLayer } from "./layers/app.js";
import type { RunState } from "./run.js";
import { emptyRun, timedPhase, toResult, withPhase } from "./run.js";
import type { InputError, Inputs, PlanInput } from "./schema/inputs.js";
import { readInputs } from "./schema/inputs.js";
import { emitOutputs } from "./schema/outputs.js";
import type { DependencyCache } from "./setup/dependency-cache.js";
import { STATE_KEYS, StartTimeState } from "./state.js";
import type { CheckoutStepError } from "./steps/checkout.js";
import { runCheckout } from "./steps/checkout.js";
import type { UnsupportedRunnerError } from "./steps/operations.js";
import { requireSupportedRunner, runOperations, skipAll } from "./steps/operations.js";
import { report, reportPlanFailure } from "./steps/report.js";
import type { SetupStepError } from "./steps/setup.js";
import { detectHost, runSetup } from "./steps/setup.js";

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
	| SetupStepError
	| UnsupportedRunnerError
	| RunFailedError;

/** What a run with no setup hands the operations: nothing in front of `PATH` and nothing added to the environment. */
const NO_SETUP: {
	readonly pathPrepends: ReadonlyArray<string>;
	readonly setupEnvironment: Readonly<Record<string, string>>;
} = { pathPrepends: [], setupEnvironment: {} };

/** A phase that ended the run: the state to publish and the error that fails the job. */
interface Stopped<E> {
	readonly state: RunState;
	readonly error: E;
}

/**
 * The phases, over the services the app layer supplied.
 *
 * @remarks
 * Each phase folds its result into one {@link RunState}, passed from phase to
 * phase explicitly (no variable is reassigned or closed over): a phase that
 * ends the run answers the state to publish and the error, and the one
 * `finish` ends it. The types do not check the wiring: every state is a
 * `RunState`, so passing an earlier phase's state where a later one is meant
 * compiles. After every phase but the last the state is published as an interim result (`final: false`, so it
 * says `failure`: the run is not over). A run ends in exactly one place,
 * `finish`, which publishes the final result with `emitOutputs`, tells the bot
 * through `report`, and fails the run when there is a failure to raise. Every
 * result is published before `report` and before the program fails, and never
 * from an error handler: a handler that re-published would overwrite a result
 * describing work that actually happened.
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
	| SetupStepError
	| UnsupportedRunnerError
	| RunFailedError,
	RuntimeServices | PlanSource | Reporter | Checkout | ToolInstaller | PackageManagerInstaller | DependencyCache
> =>
	Effect.gen(function* () {
		const logger = yield* ActionLogger;
		const environment = yield* ActionEnvironment;
		const source = yield* PlanSource;

		/**
		 * The one place a run ends: publish the final result, let `announce` tell
		 * the bot or the job summary, then fail with `failure` when there is one.
		 */
		const finish = <E>(
			state: RunState,
			announce: (result: RunResult) => Effect.Effect<void, never, ActionOutputs | Reporter>,
			failure?: E,
		) =>
			Effect.gen(function* () {
				const result = toResult(state, { final: true });
				yield* emitOutputs(result);
				yield* announce(result);
				if (failure !== undefined) {
					return yield* Effect.fail(failure);
				}
			});

		/** Publishes the state as an interim result: the run is not over. */
		const interim = (state: RunState) => emitOutputs(toResult(state, { final: false }));

		// Plan. With no plan there is nothing to run and nobody to report to: the
		// result says the phase failed, the job summary says why, and no event is
		// sent.
		const planned = yield* timedPhase(
			"plan",
			logger.group(
				"Plan",
				source.resolve.pipe(
					Effect.tap((resolvedPlan) =>
						Effect.logInfo(formatPlanResolved(resolvedPlan.id, resolvedPlan.operations.length)),
					),
				),
			),
		);
		if (Result.isFailure(planned.outcome)) {
			const failure = planned.outcome.failure;
			return yield* finish(withPhase(emptyRun, planned.phase("failure")), () => reportPlanFailure(failure), failure);
		}
		const plan = planned.outcome.success;
		const announce = (result: RunResult) => report(result, plan);
		/** The run stopped before any operation could start: every operation is skipped. */
		const stopped = (from: RunState, phase: PhaseResult): RunState => ({
			...withPhase(from, phase),
			operations: skipAll(plan),
		});
		/** A phase that ended the run: the state with the failed phase folded in, and why. */
		const stop = <E>(from: RunState, phase: PhaseResult, error: E): Result.Result<never, Stopped<E>> =>
			Result.fail({ state: stopped(from, phase), error });
		const afterPlan = withPhase({ ...emptyRun, planId: plan.id }, planned.phase("success"));
		yield* interim(afterPlan);

		// What the operations need from the runner, read, and the runner vetted,
		// before anything is fetched or run: a runner that cannot run them must
		// not have had a checkout. Only the variables the operations use: a runner
		// that leaves an unrelated one unset or malformed does not stop the run.
		const prepared = yield* timedPhase(
			"operations",
			Effect.gen(function* () {
				const { workspace } = yield* environment.pickGitHub("workspace");
				const { temp, os } = yield* environment.pickRunner("temp", "os");
				yield* requireSupportedRunner(os);
				const all = yield* environment.all;
				return { workspace, tempDirectory: temp, environment: all, os };
			}),
		);
		if (Result.isFailure(prepared.outcome)) {
			return yield* finish(stopped(afterPlan, prepared.phase("failure")), announce, prepared.outcome.failure);
		}
		const context = prepared.outcome.success;

		// Checkout, when the plan has one. A failure skips every operation and is
		// still reported.
		const checkoutPhase = (from: RunState) =>
			Effect.gen(function* () {
				const spec = plan.checkout;
				if (spec === undefined) {
					yield* Effect.logInfo(formatSkipped("Checkout", "the plan has no checkout section"));
					return Result.succeed(from);
				}
				const attempt = yield* timedPhase(
					"checkout",
					logger.group(
						"Checkout",
						runCheckout(spec, inputs.token).pipe(
							Effect.tap((landed) => Effect.logInfo(formatCheckedOut(landed.ref, landed.sha))),
						),
					),
				);
				if (Result.isFailure(attempt.outcome)) {
					return stop(from, attempt.phase("failure"), attempt.outcome.failure);
				}
				const next: RunState = { ...withPhase(from, attempt.phase("success")), checkout: attempt.outcome.success };
				yield* interim(next);
				return Result.succeed(next);
			});
		const checkedOut = yield* checkoutPhase(afterPlan);
		if (Result.isFailure(checkedOut)) {
			return yield* finish(checkedOut.failure.state, announce, checkedOut.failure.error);
		}

		// Setup, when the plan has one. The host is read and vetted here, not
		// before: a plan without a setup is not refused for its `RUNNER_ARCH`. A
		// failure skips every operation, is still reported, and leaves what finished in the result.
		const setupPhase = (from: RunState) =>
			Effect.gen(function* () {
				const spec = plan.setup;
				if (spec === undefined) {
					yield* Effect.logInfo(formatSkipped("Setup", "the plan has no setup section"));
					return Result.succeed({ state: from, ...NO_SETUP });
				}
				const attempt = yield* timedPhase(
					"setup",
					logger.group(
						"Setup",
						Effect.gen(function* () {
							const host = yield* detectHost(context.os);
							const outcome = yield* runSetup(spec, {
								workspace: context.workspace,
								tempDirectory: context.tempDirectory,
								...(plan.cache === undefined ? {} : { cache: plan.cache }),
								host,
								environment: context.environment,
							});
							yield* Effect.logInfo(formatSetUp(outcome.report));
							return outcome;
						}),
					),
				);
				if (Result.isFailure(attempt.outcome)) {
					const error = attempt.outcome.failure;
					return stop({ ...from, setup: error.report }, attempt.phase("failure"), error);
				}
				const { report: finished, pathPrepends, environment: setupEnvironment } = attempt.outcome.success;
				const next: RunState = { ...withPhase(from, attempt.phase("success")), setup: finished };
				yield* interim(next);
				return Result.succeed({ state: next, pathPrepends, setupEnvironment });
			});
		const setUp = yield* setupPhase(checkedOut.success);
		if (Result.isFailure(setUp)) {
			return yield* finish(setUp.failure.state, announce, setUp.failure.error);
		}

		// Operations. Each opens its own group, and the runner cannot nest groups,
		// so the phase around them is a heading.
		const ran = yield* timedPhase(
			"operations",
			logger.phase(
				"Operations",
				runOperations(plan, {
					...context,
					pathPrepends: setUp.success.pathPrepends,
					setupEnvironment: setUp.success.setupEnvironment,
				}),
			),
		);
		// `runOperations` has no typed failure, so the outcome is a success; `merge` reads it without a dead branch.
		const operations = Result.merge(ran.outcome);
		const failed = operations
			.filter((operation) => operation.conclusion === "failure" || operation.conclusion === "timed_out")
			.map((operation) => operation.id);
		const ended = {
			...withPhase(setUp.success.state, ran.phase(failed.length === 0 ? "success" : "failure")),
			operations,
		};
		return yield* finish(
			ended,
			announce,
			failed.length === 0 ? undefined : new RunFailedError({ failed, message: formatRunFailed(failed) }),
		);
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
 * Step debugging needs nothing here: `Action.run` lowers the minimum log level
 * to `Debug` under `RUNNER_DEBUG=1`.
 */
export const makeProgram = <R>(
	layerFor: (
		plan: PlanInput,
	) => Layer.Layer<
		PlanSource | Reporter | Checkout | ToolInstaller | PackageManagerInstaller | DependencyCache,
		never,
		R
	>,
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
	});

/**
 * The main-phase program `Action.run` executes: {@link makeProgram} over the
 * production app layer.
 */
export const program: Effect.Effect<void, ProgramError, RuntimeServices | ActionServices> = makeProgram(makeAppLayer);
