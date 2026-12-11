import { existsSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
	Action,
	ActionEnvironment,
	ActionEnvironmentError,
	ActionInput,
	ActionLogger,
	Checkout,
	CheckoutAuthError,
	CheckoutRefNotFoundError,
	CheckoutResult,
	PackageManagerInstaller,
	PackageManagerInstallerError,
	ToolInstaller,
	ToolInstallerError,
} from "@effected/github-actions";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Redacted, Schema } from "effect";
import { PlanSource, PlanSourceError } from "../../src/bot/plan-source.js";
import { Reporter } from "../../src/bot/reporter.js";
import type { PlanEvent } from "../../src/contract/event.js";
import { PlanIdentity } from "../../src/contract/identity.js";
import { Plan, PlanCheckout, RunOperation } from "../../src/contract/plan.js";
import { RunResult, emptyResult } from "../../src/contract/result.js";
import {
	PlanCache,
	PlanSetup,
	SetupBats,
	SetupBiomeVersion,
	SetupBuild,
	SetupInstall,
	SetupPackageManager,
	SetupRuntime,
} from "../../src/contract/setup.js";
import { RunFailedError, makeProgram } from "../../src/program.js";
import { DependencyCache, DependencyCacheState } from "../../src/setup/dependency-cache.js";
import { STATE_KEYS } from "../../src/state.js";
import { CheckoutStepError } from "../../src/steps/checkout.js";
import { UnsupportedRunnerError } from "../../src/steps/operations.js";
import { SetupStepError } from "../../src/steps/setup.js";
import { runnerInputs } from "../utils/action-manifest.js";
import type { ActionOutputsRecording, ActionStateRecording, LogLine } from "../utils/doubles.js";
import {
	actionOutputsTestLayer,
	actionStateTestLayer,
	captureLogger,
	planSourceLayer,
	reporterRecordingLayer,
} from "../utils/doubles.js";
import type { InstallCall } from "../utils/package-manager.js";
import {
	managerVersionScript,
	managerWithInstallScript,
	recordingManagerInstaller,
	stageManager,
} from "../utils/package-manager.js";
import type { ProvisionCall, ProvisionFileCall } from "../utils/runtimes.js";
import {
	batsVersionScript,
	biomeVersionScript,
	recordingInstaller,
	stageBats,
	stageBinary,
	stageRuntime,
	versionScript,
} from "../utils/runtimes.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REF = "refs/pull/128/head";

const op = (id: string, command: string, extra: { readonly timeoutSeconds?: number } = {}): RunOperation =>
	new RunOperation({ kind: "run", id, name: `Name of ${id}`, command, ...extra });

const planOf = (
	operations: ReadonlyArray<RunOperation>,
	extra: {
		readonly checkout?: PlanCheckout;
		readonly failFast?: boolean;
		readonly setup?: PlanSetup;
		readonly cache?: PlanCache;
	} = {},
): Plan => new Plan({ $schema: PlanIdentity.$id, id: "pln_1", operations, ...extra });

const withCheckout = { checkout: new PlanCheckout({ ref: REF, sha: SHA }) };

const withSetup = { setup: new PlanSetup({ runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })] }) };

/** A tool installer whose every install fails the way a download that cannot be fetched does. */
const failingInstaller = recordingInstaller(
	[],
	() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
);

/** What the kit answers when the checkout lands on the plan's commit. */
const landed = new CheckoutResult({ ref: REF, commit: SHA, path: ".", repository: { owner: "o", name: "r" } });

/** Inputs for a run whose plan comes from the `PlanSource` double: any inline plan will do. */
const INLINE = { plan: "{}" } as const;

interface Arrangement {
	/** What the workflow supplied; runner-shaped on top of the manifest defaults. */
	readonly supplied?: Record<string, string>;
	/** Extra variables in the runner's environment (`RUNNER_OS`, ...). */
	readonly runner?: Record<string, string>;
	/** Run at the `Debug` minimum level, as `Action.run` does under `RUNNER_DEBUG=1`. */
	readonly stepDebug?: boolean;
	/** What the plan source answers with. */
	readonly plan: Plan | PlanSourceError;
	readonly checkout?: ReturnType<typeof Checkout.recording>;
	/** The tool installer; the kit's double, which dies on any call, unless a test stages a runtime. */
	readonly installer?: Layer.Layer<ToolInstaller>;
	/** The package manager installer; the kit's double, which dies on any call, unless a test stages a manager. */
	readonly managerInstaller?: Layer.Layer<PackageManagerInstaller>;
	/** The dependency cache; the double that dies on any call, unless a test answers for it. */
	readonly dependencyCache?: Layer.Layer<DependencyCache>;
	/** Called inside the plan source's `resolve`, with the outputs recorded up to that moment. */
	readonly onResolve?: (outputs: ActionOutputsRecording) => void;
}

/**
 * One full run of the real `makeProgram` over test layers, in real temp
 * directories and with real `bash`, capturing the log stream, every published
 * output, every event and every group the logger opened.
 *
 * @remarks
 * Inputs arrive RUNNER-SHAPED: every input `action.yml` declares is present,
 * carrying the workflow-supplied value or its manifest default (or `""`).
 */
const runProgram = (arrangement: Arrangement) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-" });
			yield* fs.makeDirectory(`${root}/workspace`);
			yield* fs.makeDirectory(`${root}/temp`);
			const outputs: ActionOutputsRecording = { sets: [], summaries: [] };
			const state: ActionStateRecording = { entries: new Map() };
			const lines: Array<LogLine> = [];
			const events: Array<PlanEvent> = [];
			const groups: Array<string> = [];
			const phases: Array<string> = [];
			const checkout = arrangement.checkout ?? Checkout.recording(landed);
			const logger = ActionLogger.layerTest({
				group: (name, effect) => Effect.sync(() => groups.push(name)).pipe(Effect.andThen(effect)),
				phase: (title, effect) => Effect.sync(() => phases.push(title)).pipe(Effect.andThen(effect)),
			});
			// The plan source, wrapped so a test can look at the outputs the moment
			// the plan phase starts.
			const observed = (inner: Layer.Layer<PlanSource>): Layer.Layer<PlanSource> =>
				Layer.effect(
					PlanSource,
					Effect.gen(function* () {
						const source = yield* PlanSource;
						return {
							resolve: Effect.sync(() => arrangement.onResolve?.(outputs)).pipe(Effect.andThen(source.resolve)),
						};
					}),
				).pipe(Layer.provide(inner));
			// The reporter, wrapped so each `run-finished` takes a snapshot of every
			// output written up to the moment the bot is told.
			const atRunFinished: Array<ActionOutputsRecording["sets"]> = [];
			const reported = (inner: Layer.Layer<Reporter>): Layer.Layer<Reporter> =>
				Layer.effect(
					Reporter,
					Effect.gen(function* () {
						const reporter = yield* Reporter;
						return {
							emit: (event) =>
								Effect.sync(() => {
									if (event.type === "run-finished") {
										atRunFinished.push([...outputs.sets]);
									}
								}).pipe(Effect.andThen(reporter.emit(event))),
						};
					}),
				).pipe(Layer.provide(inner));
			const program = makeProgram(
				(): Layer.Layer<PlanSource | Reporter | Checkout | ToolInstaller | PackageManagerInstaller | DependencyCache> =>
					Layer.mergeAll(
						observed(planSourceLayer(arrangement.plan)),
						reported(reporterRecordingLayer(events)),
						checkout.layer,
						arrangement.installer ?? ToolInstaller.layerTest(),
						arrangement.managerInstaller ?? PackageManagerInstaller.layerTest(),
						arrangement.dependencyCache ?? DependencyCache.layerTest(),
					),
			);
			const exit = yield* Effect.exit(
				program.pipe(
					Effect.provide(
						Layer.mergeAll(
							ActionInput.layer(runnerInputs(arrangement.supplied ?? INLINE)),
							ActionEnvironment.layerTest({
								GITHUB_WORKSPACE: `${root}/workspace`,
								RUNNER_TEMP: `${root}/temp`,
								PATH: process.env.PATH ?? "/usr/bin:/bin",
								...arrangement.runner,
							}),
							logger,
							actionOutputsTestLayer(outputs),
							actionStateTestLayer(state),
							captureLogger(lines),
							arrangement.stepDebug === true ? Action.layerStepDebug : Layer.empty,
							NodeServices.layer,
						),
					),
				),
			);
			return { exit, outputs, state, lines, events, groups, phases, checkout, root, atRunFinished };
		}),
	).pipe(Effect.provide(NodeServices.layer));

const names = (recording: ActionOutputsRecording): ReadonlyArray<string> => recording.sets.map((entry) => entry.name);

/** The decoded `result` payload from a recorded `setJson` write. */
const resultPayload = (recording: ActionOutputsRecording, index = -1) => {
	const write = recording.sets.filter((entry) => entry.name === "result").at(index);
	assert.isDefined(write, "no `result` output was published");
	return JSON.parse(write.value) as {
		readonly planId: string;
		readonly conclusion: string;
		readonly phases: ReadonlyArray<{ readonly name: string; readonly conclusion: string; readonly durationMs: number }>;
		readonly checkout?: { readonly ref: string; readonly sha: string };
		readonly setup?: {
			readonly runtimes: ReadonlyArray<{ readonly name: string; readonly version: string }>;
			readonly packageManager?: { readonly name: string; readonly version: string; readonly verified: boolean };
			readonly install?: { readonly mode: string; readonly ignoreScripts: boolean; readonly cache: string };
			readonly tools?: ReadonlyArray<{ readonly kind: string; readonly version: string; readonly source?: string }>;
		};
		readonly operations: ReadonlyArray<{ readonly id: string; readonly conclusion: string }>;
	};
};

const conclusionOutput = (recording: ActionOutputsRecording): string | undefined =>
	recording.sets.filter((entry) => entry.name === "conclusion").at(-1)?.value;

const phaseSummary = (recording: ActionOutputsRecording) =>
	resultPayload(recording).phases.map((phase) => `${phase.name}:${phase.conclusion}`);

/** The error of a failed exit; fails the test when the exit is a success or a defect. */
const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
	assert.isTrue(Exit.isFailure(exit), "expected the program to fail");
	if (!Exit.isFailure(exit)) return undefined;
	const failure = Cause.findErrorOption(exit.cause);
	assert.isTrue(Option.isSome(failure), `expected a typed failure, got ${Cause.pretty(exit.cause)}`);
	return Option.getOrUndefined(failure);
};

const isDebugInputs = (line: LogLine) => line.level === "Debug" && line.message.startsWith("Decoded inputs:");

/**
 * A run whose setup installs `node` from a runtime staged on disk (a script
 * that prints `v22.11.0`), with the temp files a command can write to for the
 * test to read back.
 */
const runStaged = (
	build: (paths: { readonly pathFile: string; readonly versionFile: string }) => Plan,
	script = versionScript("node", "22.11.0"),
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const staged = yield* stageRuntime("node", script);
			const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
			const paths = { pathFile: `${out}/path`, versionFile: `${out}/version` };
			const calls: Array<ProvisionCall> = [];
			const run = yield* runProgram({
				plan: build(paths),
				installer: recordingInstaller(calls, () => staged),
			});
			const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
			return { ...run, staged, calls, path: yield* read(paths.pathFile), version: yield* read(paths.versionFile) };
		}),
	).pipe(Effect.provide(NodeServices.layer));

/** The kit's failure for a download that does not match the plan's integrity. */
const failingManager = new PackageManagerInstallerError({
	reason: "integrityMismatch",
	artifact: "package",
	name: "pnpm",
	version: "12.10.1",
});

const SETUP_NODE = new PlanSetup({ runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })] });

/** The one operation of a staged run: records the `PATH` it ran with and what `node --version` says. */
const recordingPlan = (paths: { readonly pathFile: string; readonly versionFile: string }, extra = {}) =>
	planOf([op("a", `printf '%s' "$PATH" > '${paths.pathFile}' && node --version > '${paths.versionFile}'`)], {
		setup: SETUP_NODE,
		...extra,
	});

describe("program", () => {
	it.live("writes the baseline before any work, then the final result", () =>
		Effect.gen(function* () {
			const { exit, outputs } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(exit));
			// The ordering IS the contract. Six writes: the baseline pair first, the
			// interim pair after the plan phase, then the final pair. A program that
			// emitted the baseline from `Effect.onError` would record only the final
			// pair here, and would OVERWRITE it on a later failure with a false
			// statement about work that actually happened.
			assert.deepStrictEqual(names(outputs), ["conclusion", "result", "conclusion", "result", "conclusion", "result"]);
			assert.strictEqual(outputs.sets[0]?.value, "failure");
			assert.deepStrictEqual(
				resultPayload(outputs, 0),
				JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(emptyResult))),
			);
			assert.strictEqual(conclusionOutput(outputs), "success");
		}),
	);

	it.live("publishes an interim result after each phase, and the final one last", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, atRunFinished } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.isTrue(Exit.isSuccess(exit));
			// The baseline, one after `plan`, one after `checkout`, and the final one.
			assert.deepStrictEqual(names(outputs), [
				"conclusion",
				"result",
				"conclusion",
				"result",
				"conclusion",
				"result",
				"conclusion",
				"result",
			]);
			const writes = [0, 1, 2, 3].map((index) => resultPayload(outputs, index));
			assert.deepStrictEqual(
				writes.map((payload) => payload.phases.map((phase) => phase.name)),
				[[], ["plan"], ["plan", "checkout"], ["plan", "checkout", "operations"]],
			);
			// Every write but the last decodes as a result and says failure: the run is not over.
			for (const payload of writes.slice(0, -1)) {
				assert.strictEqual(payload.conclusion, "failure");
				Schema.decodeUnknownSync(RunResult)(payload);
			}
			assert.deepStrictEqual(
				outputs.sets.filter((entry) => entry.name === "conclusion").map((entry) => entry.value),
				["failure", "failure", "failure", "success"],
			);
			assert.deepStrictEqual(writes[1]?.operations, []);
			assert.deepStrictEqual(writes[2]?.checkout, { ref: REF, sha: SHA });
			// The bot is told once, after the final write and not before.
			assert.strictEqual(atRunFinished.length, 1);
			assert.strictEqual(atRunFinished[0]?.length, 8);
			assert.strictEqual(events.filter((event) => event.type === "run-finished").length, 1);
		}),
	);

	it.live("the baseline is already published when the plan phase starts", () =>
		Effect.gen(function* () {
			const seen: Array<ReadonlyArray<string>> = [];
			const { exit } = yield* runProgram({
				plan: planOf([]),
				onResolve: (outputs) => {
					seen.push(names(outputs));
					assert.deepStrictEqual(
						resultPayload(outputs),
						JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(emptyResult))),
					);
				},
			});
			assert.isTrue(Exit.isSuccess(exit));
			// Exactly the baseline, nothing refined yet, and the plan phase did run.
			assert.deepStrictEqual(seen, [["conclusion", "result"]]);
		}),
	);

	describe("publishes the result before it reports", () => {
		// At the moment the bot is told, the outputs must already hold the final
		// result: with a bot that is down, `run-finished` can spend its whole
		// delivery budget retrying, and a cancel in that window must not leave the
		// baseline in place of a finished result.
		// `writes` is how many outputs each path writes, a `conclusion` and a `result` per publication: the baseline, an
		// interim result after the plan (and after the checkout when it landed), and the final one. A duplicated final
		// pair would pass a lower bound.
		const paths: ReadonlyArray<readonly [string, Arrangement, number]> = [
			["a successful run", { plan: planOf([op("a", "true")], withCheckout) }, 8],
			[
				"a checkout failure",
				{
					plan: planOf([op("a", "true")], withCheckout),
					checkout: Checkout.recording(new CheckoutRefNotFoundError({ ref: REF })),
				},
				6,
			],
			["a failed operation (RunFailedError)", { plan: planOf([op("a", "exit 1")]) }, 6],
			["an unsupported runner", { plan: planOf([op("a", "true")]), runner: { RUNNER_OS: "Windows" } }, 6],
		];
		for (const [name, arrangement, writes] of paths) {
			it.live(name, () =>
				Effect.gen(function* () {
					const { events, atRunFinished, outputs } = yield* runProgram(arrangement);
					assert.strictEqual(atRunFinished.length, 1, "run-finished must be emitted exactly once");
					const written = atRunFinished[0] ?? [];
					// Pairs of `conclusion` and `result`: the baseline first, any interim
					// results, and the final pair last, all already recorded.
					assert.strictEqual(written.length, writes);
					assert.deepStrictEqual(
						written.map((entry) => entry.name),
						written.map((_, index) => (index % 2 === 0 ? "conclusion" : "result")),
					);
					const finished = events.find((event) => event.type === "run-finished");
					assert.isDefined(finished);
					if (finished?.type === "run-finished") {
						const encoded = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(finished.result)));
						assert.deepStrictEqual(JSON.parse(written.at(-1)?.value ?? "null"), encoded);
						assert.strictEqual(written.at(-2)?.value, finished.result.conclusion);
					}
					// Nothing was written after the report: the snapshot is the whole log.
					assert.strictEqual(written.length, outputs.sets.length);
				}),
			);
		}
	});

	it.live("a run that aborts in readInputs still has the baseline, and only that", () =>
		Effect.gen(function* () {
			// Neither `plan-id` nor `plan`: the earliest thing that can abort the run.
			const { exit, outputs, events } = yield* runProgram({ supplied: {}, plan: planOf([]) });
			const error = failureOf(exit);
			assert.strictEqual((error as { readonly _tag?: string })._tag, "InputError");
			assert.deepStrictEqual(names(outputs), ["conclusion", "result"]);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(resultPayload(outputs).phases, []);
			assert.deepStrictEqual(events, []);
		}),
	);

	it.live("a successful plan: phases plan, checkout, operations all success; conclusion success", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, state, checkout } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.isTrue(Exit.isSuccess(exit));
			const payload = resultPayload(outputs);
			assert.strictEqual(payload.conclusion, "success");
			assert.strictEqual(payload.planId, "pln_1");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:success", "operations:success"]);
			assert.deepStrictEqual(payload.checkout, { ref: REF, sha: SHA });
			assert.deepStrictEqual(
				payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
				["a:success", "b:success"],
			);
			// The events end with run-finished carrying the same result that was
			// written to the output.
			const last = events.at(-1);
			assert.strictEqual(last?.type, "run-finished");
			if (last?.type === "run-finished") {
				assert.deepStrictEqual(JSON.parse(JSON.stringify(Schema.encodeUnknownSync(RunResult)(last.result))), payload);
			}
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["operation-started", "operation-finished", "operation-started", "operation-finished", "run-finished"],
			);
			// The checkout was asked for the plan's commit, once.
			assert.strictEqual(checkout.checkouts().length, 1);
			// Cross-phase state was saved under the declared key.
			assert.isTrue(state.entries.has("startTime"));
		}),
	);

	it.live("phase durations come from the clock", () =>
		Effect.gen(function* () {
			const { outputs } = yield* runProgram({ plan: planOf([op("a", "sleep 0.2")], withCheckout) });
			const operations = resultPayload(outputs).phases.find((phase) => phase.name === "operations");
			assert.isAtLeast(operations?.durationMs ?? 0, 150);
		}),
	);

	it.live("writes the run summary and one run-finished through the report step", () =>
		Effect.gen(function* () {
			const { outputs, events } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.strictEqual(outputs.summaries.length, 1);
			assert.include(outputs.summaries[0] ?? "", "## Silk: success");
			assert.strictEqual(events.filter((event) => event.type === "run-finished").length, 1);
		}),
	);

	it.live("a plan with no checkout logs the SKIPPED line and never calls Checkout", () =>
		Effect.gen(function* () {
			const { exit, lines, checkout, outputs } = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(exit));
			assert.isTrue(
				lines.some((line) => line.message === "Step: Checkout — SKIPPED: the plan has no checkout section"),
			);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
			assert.isUndefined(resultPayload(outputs).checkout);
		}),
	);

	it.live("plan and checkout open groups; the operations are a phase heading, never a group", () =>
		Effect.gen(function* () {
			const { groups, phases } = yield* runProgram({ plan: planOf([op("a", "true")], withCheckout) });
			// A group cannot nest in the runner's log: each operation opens its own,
			// so the phase around them is a heading.
			assert.deepStrictEqual(groups, ["Plan", "Checkout", "Name of a"]);
			assert.deepStrictEqual(phases, ["Operations"]);
		}),
	);

	it.live("names the decisions in the log: the plan resolved, what was checked out", () =>
		Effect.gen(function* () {
			const { lines } = yield* runProgram({ plan: planOf([op("a", "true")], withCheckout) });
			assert.isTrue(lines.some((line) => line.message === "Plan resolved: pln_1 (1 operation)"));
			assert.isTrue(lines.some((line) => line.message === `Checked out ${REF} at ${SHA}`));
		}),
	);

	it.live("commands run with the action's inputs and credentials removed", () =>
		Effect.gen(function* () {
			// The environment carries the action's own input and the OIDC request
			// credential, and one ordinary variable. The first command asserts the
			// first two are not merely empty but absent; the second is the control
			// proving the ordinary variable is still there, so the first cannot pass
			// by running in an empty environment.
			const { exit, outputs } = yield* runProgram({
				runner: {
					INPUT_PLAN: "{}",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
					KEEP_ME: "kept",
				},
				plan: planOf([
					op("absent", `test -z "$(env | grep -E '^(INPUT_PLAN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)=')"`),
					op("control", `test "$KEEP_ME" = kept`),
				]),
			});
			assert.isTrue(Exit.isSuccess(exit), String(exit));
			assert.deepStrictEqual(
				resultPayload(outputs).operations.map((entry) => entry.conclusion),
				["success", "success"],
			);
		}),
	);

	it.live("a failing operation fails the job with RunFailedError naming it", () =>
		Effect.gen(function* () {
			const { exit, outputs, events } = yield* runProgram({
				plan: planOf([op("a", "true"), op("b", "exit 2"), op("c", "true")]),
			});
			const error = failureOf(exit);
			assert.instanceOf(error, RunFailedError);
			if (error instanceof RunFailedError) {
				assert.deepStrictEqual(error.failed, ["b"]);
				assert.strictEqual(error.message, "Operations failed: b");
			}
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			// The later operation still ran, and the bot was told how it all ended.
			assert.strictEqual(resultPayload(outputs).operations.at(-1)?.conclusion, "success");
			assert.strictEqual(events.at(-1)?.type, "run-finished");
		}),
	);

	it.live("RunFailedError lists failures and timeouts in plan order, never a skipped operation", () =>
		Effect.gen(function* () {
			const { exit } = yield* runProgram({
				plan: planOf([
					op("a", "exit 1"),
					op("b", "true"),
					op("c", "sleep 30", { timeoutSeconds: 1 }),
					op("d", "exit 3"),
				]),
			});
			const error = failureOf(exit);
			assert.instanceOf(error, RunFailedError);
			if (error instanceof RunFailedError) {
				assert.deepStrictEqual(error.failed, ["a", "c", "d"]);
				assert.strictEqual(error.message, "Operations failed: a, c, d");
			}
			const halted = yield* runProgram({ plan: planOf([op("a", "exit 1"), op("b", "true")], { failFast: true }) });
			const haltedError = failureOf(halted.exit);
			assert.instanceOf(haltedError, RunFailedError);
			if (haltedError instanceof RunFailedError) {
				assert.deepStrictEqual(haltedError.failed, ["a"]);
			}
			assert.strictEqual(resultPayload(halted.outputs).operations.at(-1)?.conclusion, "skipped");
		}),
	);

	it.live("a plan failure publishes the plan phase as failed, sends no events, and fails with PlanSourceError", () =>
		Effect.gen(function* () {
			const failure = new PlanSourceError({ reason: "not-found" });
			const { exit, outputs, events, checkout, lines } = yield* runProgram({ plan: failure });
			assert.strictEqual(failureOf(exit), failure);
			// The baseline, then the result that says the plan phase failed.
			assert.deepStrictEqual(names(outputs), ["conclusion", "result", "conclusion", "result"]);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:failure"]);
			assert.deepStrictEqual(resultPayload(outputs).operations, []);
			assert.deepStrictEqual(events, []);
			// The job summary says why, in the error's own fixed words.
			assert.deepStrictEqual(outputs.summaries, [`## Silk: failure\n\n${failure.message}`]);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.isFalse(lines.some((line) => line.message.startsWith("Plan resolved")));
		}),
	);

	it.live(
		"a checkout failure reports every operation skipped, emits run-finished, and fails with CheckoutStepError",
		() =>
			Effect.gen(function* () {
				const recording = Checkout.recording(new CheckoutRefNotFoundError({ ref: REF }));
				const { exit, outputs, events } = yield* runProgram({
					plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
					checkout: recording,
				});
				const error = failureOf(exit);
				assert.instanceOf(error, CheckoutStepError);
				if (error instanceof CheckoutStepError) {
					assert.strictEqual(error.reason, "ref-not-found");
				}
				// The baseline, the interim after `plan`, and the final result.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.strictEqual(conclusionOutput(outputs), "failure");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:failure"]);
				const payload = resultPayload(outputs);
				assert.deepStrictEqual(
					payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				assert.isUndefined(payload.checkout);
				// Only the report went out: no operation started.
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.strictEqual(outputs.summaries.length, 1);
			}),
	);

	// An empty token, and one that is only whitespace (a workflow expression that came out blank on
	// a line of its own), are the same absence.
	for (const [label, token] of [
		["empty", ""],
		["whitespace-only", "  \n  "],
	] as const) {
		it.live(`${label} token fails the checkout no-token and skips every operation`, () =>
			Effect.gen(function* () {
				const { exit, outputs, checkout } = yield* runProgram({
					supplied: { ...INLINE, token },
					plan: planOf([op("a", "true")], withCheckout),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, CheckoutStepError);
				if (error instanceof CheckoutStepError) {
					assert.strictEqual(error.reason, "no-token");
				}
				assert.strictEqual(checkout.checkouts().length, 0);
				assert.deepStrictEqual(
					resultPayload(outputs).operations.map((entry) => entry.conclusion),
					["skipped"],
				);
			}),
		);
	}

	it.live("a token with whitespace around it reaches the checkout trimmed", () =>
		Effect.gen(function* () {
			const { exit, checkout } = yield* runProgram({
				supplied: { ...INLINE, token: "  ghs_padded-token \n" },
				plan: planOf([op("a", "true")], withCheckout),
			});
			assert.strictEqual(exit._tag, "Success");
			const [call] = checkout.checkouts();
			assert.strictEqual(call?.auth._tag, "Token");
			if (call?.auth._tag === "Token") {
				assert.strictEqual(Redacted.value(call.auth.token), "ghs_padded-token");
			}
		}),
	);

	it.live("an unsupported runner fails the operations phase with every operation skipped", () =>
		Effect.gen(function* () {
			const { exit, outputs, events } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true")]),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			assert.deepStrictEqual(
				resultPayload(outputs).operations.map((entry) => entry.conclusion),
				["skipped"],
			);
			assert.strictEqual(conclusionOutput(outputs), "failure");
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["run-finished"],
			);
		}),
	);

	it.live("refuses a Windows runner before the checkout", () =>
		Effect.gen(function* () {
			const { exit, outputs, events, checkout } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true"), op("b", "true")], withCheckout),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			// Nothing was fetched into the workspace.
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			const payload = resultPayload(outputs);
			assert.isUndefined(payload.checkout);
			assert.deepStrictEqual(
				payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
				["a:skipped", "b:skipped"],
			);
			assert.deepStrictEqual(
				events.map((event) => event.type),
				["run-finished"],
			);
		}),
	);

	// A plan with `setup` whose run ends before the setup phase must not reach it: nothing is installed for a plan
	// that cannot run, and no phase after the failed one is recorded.
	it.live("a plan with setup whose checkout fails never reaches the setup phase: nothing is installed", () =>
		Effect.gen(function* () {
			const calls: Array<ProvisionCall> = [];
			const { exit, outputs, groups } = yield* runProgram({
				plan: planOf([op("a", "true")], { ...withCheckout, ...withSetup }),
				checkout: Checkout.recording(new CheckoutRefNotFoundError({ ref: REF })),
				installer: recordingInstaller(
					calls,
					() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
				),
			});
			assert.instanceOf(failureOf(exit), CheckoutStepError);
			assert.deepStrictEqual(calls, []);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:failure"]);
			assert.isUndefined(resultPayload(outputs).setup);
			assert.deepStrictEqual(groups, ["Plan", "Checkout"]);
		}),
	);

	it.live("a plan with setup on a refused runner never reaches the checkout or the setup phase", () =>
		Effect.gen(function* () {
			const calls: Array<ProvisionCall> = [];
			const { exit, outputs, checkout, groups } = yield* runProgram({
				runner: { RUNNER_OS: "Windows" },
				plan: planOf([op("a", "true")], { ...withCheckout, ...withSetup }),
				installer: recordingInstaller(
					calls,
					() => new ToolInstallerError({ reason: "downloadFailed", subject: "node" }),
				),
			});
			assert.instanceOf(failureOf(exit), UnsupportedRunnerError);
			assert.deepStrictEqual(calls, []);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
			assert.isUndefined(resultPayload(outputs).setup);
			assert.deepStrictEqual(groups, ["Plan"]);
		}),
	);

	for (const name of ["GITHUB_WORKSPACE", "RUNNER_TEMP"]) {
		it.live(`an unreadable ${name} fails the operations phase with every operation skipped`, () =>
			Effect.gen(function* () {
				const { exit, outputs, events, lines } = yield* runProgram({
					runner: { [name]: "" },
					plan: planOf([op("a", "true"), op("b", "true")]),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, ActionEnvironmentError);
				if (error instanceof ActionEnvironmentError) {
					assert.strictEqual(error.reason, "missing");
					assert.strictEqual(error.name, name);
				}
				// Published before the job fails, and nothing ran: the baseline, the
				// interim after `plan`, and the final result.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.strictEqual(conclusionOutput(outputs), "failure");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
				assert.deepStrictEqual(
					resultPayload(outputs).operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				// Only the report went out: no operation started.
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.isFalse(lines.some((line) => line.message.includes("Name of a")));
			}),
		);
	}

	it.live("an unreadable runner variable fails the operations phase before the checkout", () =>
		Effect.gen(function* () {
			const { exit, outputs, checkout } = yield* runProgram({
				runner: { RUNNER_TEMP: "" },
				plan: planOf([op("a", "true")], withCheckout),
			});
			assert.instanceOf(failureOf(exit), ActionEnvironmentError);
			assert.strictEqual(checkout.checkouts().length, 0);
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:failure"]);
		}),
	);

	describe("the setup phase", () => {
		it.live("a plan with setup fails the setup phase after the checkout, with every operation skipped", () =>
			Effect.gen(function* () {
				const { exit, outputs, events, checkout, groups, lines } = yield* runProgram({
					plan: planOf([op("a", "true"), op("b", "true")], { ...withCheckout, ...withSetup }),
					installer: failingInstaller,
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				assert.strictEqual(error instanceof SetupStepError ? error.cause.component : "", "runtimes");
				assert.include(error instanceof SetupStepError ? error.message : "", "downloadFailed");
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "checkout:success", "setup:failure"]);
				// The checkout ran, then the setup opened its group; no operation did.
				assert.strictEqual(checkout.checkouts().length, 1);
				assert.deepStrictEqual(groups, ["Plan", "Checkout", "Setup"]);
				const payload = resultPayload(outputs);
				assert.deepStrictEqual(payload.setup, { runtimes: [] });
				assert.deepStrictEqual(payload.checkout, { ref: REF, sha: SHA });
				assert.deepStrictEqual(
					payload.operations.map((entry) => `${entry.id}:${entry.conclusion}`),
					["a:skipped", "b:skipped"],
				);
				assert.strictEqual(payload.conclusion, "failure");
				// Published before the job fails, in order: the baseline, one after `plan`, one after
				// `checkout`, and the final result. No interim result follows the failed phase.
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
				assert.isFalse(lines.some((line) => line.message.includes("Name of a")));
			}),
		);

		it.live("a plan with setup and no checkout fails the setup phase after the plan", () =>
			Effect.gen(function* () {
				const { exit, outputs, checkout } = yield* runProgram({
					plan: planOf([op("a", "true")], withSetup),
					installer: failingInstaller,
				});
				assert.instanceOf(failureOf(exit), SetupStepError);
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
				assert.strictEqual(checkout.checkouts().length, 0);
				assert.deepStrictEqual(names(outputs), [
					"conclusion",
					"result",
					"conclusion",
					"result",
					"conclusion",
					"result",
				]);
			}),
		);

		describe("after a setup that succeeds", () => {
			it.live("the phases are plan, checkout, setup and operations, and the operations run", () =>
				Effect.gen(function* () {
					const { exit, outputs, groups, phases, lines, checkout, calls } = yield* runStaged((paths) =>
						recordingPlan(paths, withCheckout),
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(phaseSummary(outputs), [
						"plan:success",
						"checkout:success",
						"setup:success",
						"operations:success",
					]);
					assert.strictEqual(conclusionOutput(outputs), "success");
					assert.strictEqual(checkout.checkouts().length, 1);
					assert.deepStrictEqual(groups.slice(0, 3), ["Plan", "Checkout", "Setup"]);
					assert.deepStrictEqual(phases, ["Operations"]);
					assert.deepStrictEqual(
						calls.map((call) => call.tool),
						["node"],
					);
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up node 22.11.0"));
					assert.deepStrictEqual(
						resultPayload(outputs).operations.map((entry) => `${entry.id}:${entry.conclusion}`),
						["a:success"],
					);
				}),
			);

			it.live("the final result lists the runtime that was set up, and the bot is told the same", () =>
				Effect.gen(function* () {
					const { outputs, events } = yield* runStaged((paths) => recordingPlan(paths));
					const expected = { runtimes: [{ name: "node", version: "22.11.0" }] } as const;
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					const finished = events.find((event) => event.type === "run-finished");
					assert.isDefined(finished);
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
				}),
			);

			it.live("an interim result follows the setup phase: it says failure, and already carries setup", () =>
				Effect.gen(function* () {
					const { outputs } = yield* runStaged((paths) => recordingPlan(paths, withCheckout));
					// The baseline, then one per phase but the last (plan, checkout, setup), then the final.
					assert.strictEqual(outputs.sets.filter((entry) => entry.name === "result").length, 5);
					const afterCheckout = resultPayload(outputs, 2);
					const afterSetup = resultPayload(outputs, 3);
					assert.strictEqual(afterSetup.conclusion, "failure");
					assert.deepStrictEqual(
						afterSetup.phases.map((phase) => `${phase.name}:${phase.conclusion}`),
						["plan:success", "checkout:success", "setup:success"],
					);
					assert.deepStrictEqual(afterSetup.setup, { runtimes: [{ name: "node", version: "22.11.0" }] });
					assert.deepStrictEqual(afterSetup.checkout, { ref: REF, sha: SHA });
					// Control: the result before it has no setup, so the interim is what carries it.
					assert.isFalse("setup" in afterCheckout);
					assert.strictEqual(resultPayload(outputs).conclusion, "success");
				}),
			);

			it.live("the operations get the runtime's directory first on PATH", () =>
				Effect.gen(function* () {
					const { exit, staged, path } = yield* runStaged((paths) => recordingPlan(paths));
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.isDefined(path);
					assert.strictEqual(path?.split(":")[0], staged.binDir);
					// The rest of PATH is the runner's own, after it.
					assert.include(path ?? "", process.env.PATH ?? "/usr/bin");
				}),
			);

			it.live("an operation running node gets the installed runtime, not the machine's", () =>
				Effect.gen(function* () {
					const { version } = yield* runStaged((paths) => recordingPlan(paths));
					assert.strictEqual(version, "v22.11.0\n");
				}),
			);

			// `--version` alone cannot tell the staged node from a real Node 22.11.0 on the machine running the suite, so
			// the staged one answers anything else with a marker no real node prints, and the operation runs it.
			it.live("an operation that runs node (not only asks its version) runs the installed one", () =>
				Effect.gen(function* () {
					const { exit, version } = yield* runStaged(
						(paths) => planOf([op("a", `node -e 1 > '${paths.versionFile}'`)], { setup: SETUP_NODE }),
						"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'v22.11.0\\n'; else printf 'FAKE-NODE-RAN\\n'; fi\n",
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(version, "FAKE-NODE-RAN\n");
				}),
			);

			it.live("a plan without a setup puts nothing in front of PATH", () =>
				Effect.gen(function* () {
					const { path, outputs } = yield* runStaged((paths) =>
						planOf([op("a", `printf '%s' "$PATH" > '${paths.pathFile}'`)]),
					);
					assert.strictEqual(path, process.env.PATH ?? "/usr/bin:/bin");
					assert.isFalse("setup" in resultPayload(outputs));
				}),
			);
		});

		describe("with a package manager", () => {
			const INTEGRITY = `sha512.${"c".repeat(128)}`;
			const SETUP_PNPM = (integrity?: string) =>
				new PlanSetup({
					runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })],
					packageManager: new SetupPackageManager({
						name: "pnpm",
						version: "12.10.1",
						...(integrity === undefined ? {} : { integrity }),
					}),
				});

			/** A run whose setup installs a staged `node` and a staged `pnpm` (a script that prints `12.10.1`). */
			const runWithManager = (integrity?: string) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const pnpm = yield* stageManager("pnpm", managerVersionScript("12.10.1"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const calls: Array<InstallCall> = [];
						const run = yield* runProgram({
							plan: planOf(
								[
									op(
										"a",
										`printf '%s' "$PATH" > '${out}/path' && pnpm --version > '${out}/pnpm' && node --version > '${out}/node'`,
									),
								],
								{ setup: SETUP_PNPM(integrity) },
							),
							installer: recordingInstaller([], () => node),
							managerInstaller: recordingManagerInstaller(calls, () => ({
								...pnpm,
								verified: integrity !== undefined,
							})),
						});
						const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							node,
							pnpm,
							calls,
							path: yield* read(`${out}/path`),
							pnpmVersion: yield* read(`${out}/pnpm`),
							nodeVersion: yield* read(`${out}/node`),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("the operations get the manager's directory first on PATH, then the runtime's, and both run", () =>
				Effect.gen(function* () {
					const { exit, node, pnpm, path, pnpmVersion, nodeVersion, lines } = yield* runWithManager();
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(path?.split(":").slice(0, 2), [pnpm.binDir, node.binDir]);
					assert.strictEqual(pnpmVersion, "12.10.1\n");
					assert.strictEqual(nodeVersion, "v22.11.0\n");
					assert.isTrue(
						lines.some((line) => line.level === "Info" && line.message === "Set up node 22.11.0, pnpm 12.10.1"),
					);
				}),
			);

			it.live(
				"the result, the interim result after setup and the event carry the manager, with the integrity when given",
				() =>
					Effect.gen(function* () {
						for (const integrity of [undefined, INTEGRITY]) {
							const { outputs, events, calls } = yield* runWithManager(integrity);
							const expected: NonNullable<RunResult["setup"]> = {
								runtimes: [{ name: "node", version: "22.11.0" }],
								packageManager: {
									name: "pnpm",
									version: "12.10.1",
									verified: integrity !== undefined,
									...(integrity === undefined ? {} : { integrity }),
								},
							};
							assert.deepStrictEqual(resultPayload(outputs).setup, expected);
							// The baseline, the interim result after plan, then after setup, then the final.
							assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
							const finished = events.find((event) => event.type === "run-finished");
							assert.isTrue(finished?.type === "run-finished");
							if (finished?.type === "run-finished") {
								assert.deepStrictEqual(finished.result.setup, expected);
							}
							assert.deepStrictEqual(
								calls.map((call) => call.pin),
								[integrity === undefined ? "pnpm@12.10.1" : `pnpm@12.10.1+${integrity}`],
							);
						}
					}),
			);

			it.live("a manager the kit cannot install fails the setup phase with the runtimes in the result", () =>
				Effect.gen(function* () {
					const { exit, outputs, events } = yield* Effect.scoped(
						Effect.gen(function* () {
							const staged = yield* stageRuntime("node", versionScript("node", "22.11.0"));
							return yield* runProgram({
								plan: planOf([op("a", "true")], { setup: SETUP_PNPM() }),
								installer: recordingInstaller([], () => staged),
								managerInstaller: recordingManagerInstaller([], () => failingManager),
							});
						}),
					).pipe(Effect.provide(NodeServices.layer));
					const error = failureOf(exit);
					assert.instanceOf(error, SetupStepError);
					if (error instanceof SetupStepError) {
						assert.strictEqual(error.cause.component, "packageManager");
						assert.include(error.message, "integrityMismatch");
					}
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
					assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [{ name: "node", version: "22.11.0" }] });
					assert.deepStrictEqual(
						events.map((event) => event.type),
						["run-finished"],
					);
				}),
			);
		});

		describe("with tools", () => {
			const BIOME = new SetupBiomeVersion({ kind: "biome", version: "2.3.14" });
			const BATS = new SetupBats({ kind: "bats", version: "1.14.0" });
			const TOOLS = [BIOME];
			const SETUP_TOOLS = new PlanSetup({ tools: TOOLS });
			const SETUP_ALL = new PlanSetup({
				runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
				install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
				tools: TOOLS,
			});

			/**
			 * A run whose setup installs the staged tool (and, for `SETUP_ALL`, a staged `node` and `pnpm`), then one operation
			 * that records its `PATH` and what `biome --version` answers.
			 */
			const runWithTools = (setup: PlanSetup, options: { readonly failing?: ToolInstallerError } = {}) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const pnpm = yield* stageManager("pnpm", managerWithInstallScript("12.10.1", "true"));
						const tool = yield* stageBinary("biome", biomeVersionScript("2.3.14"));
						const bats = yield* stageBats(batsVersionScript("1.14.0"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const calls: Array<ProvisionFileCall> = [];
						const run = yield* runProgram({
							plan: planOf([op("a", `printf '%s' "$PATH" > '${out}/path' && biome --version > '${out}/version'`)], {
								setup,
							}),
							installer: recordingInstaller([], (call) => (call.tool === "bats" ? bats : node), {
								calls,
								answer: () => options.failing ?? tool,
							}),
							managerInstaller: recordingManagerInstaller([], () => pnpm),
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							tool,
							bats,
							node,
							pnpm,
							calls,
							path: yield* read("path"),
							version: yield* read("version"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("a tools-only plan: the tool's directory is the only prepend, and the operation runs the tool", () =>
				Effect.gen(function* () {
					const { exit, tool, path, version, outputs, calls } = yield* runWithTools(SETUP_TOOLS);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(calls.length, 1);
					assert.strictEqual(path?.split(":")[0], tool.binDir);
					assert.strictEqual(version, "Version: 2.3.14\n");
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:success", "operations:success"]);
				}),
			);

			it.live("the final result, the interim result after setup and the event carry the tool", () =>
				Effect.gen(function* () {
					const { outputs, events, lines } = yield* runWithTools(SETUP_TOOLS);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [],
						tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					// The baseline, the interim result after plan, then after setup, then the final.
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up biome 2.3.14"));
				}),
			);

			it.live("with everything else the order on PATH is the manager, the runtime, then the tool", () =>
				Effect.gen(function* () {
					const { exit, path, tool, node, pnpm } = yield* runWithTools(SETUP_ALL);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.deepStrictEqual(path?.split(":").slice(0, 3), [pnpm.binDir, node.binDir, tool.binDir]);
				}),
			);

			it.live(
				"a list of [bats, biome] hands the operations BATS's directory before Biome's, and reports them in that order",
				() =>
					Effect.gen(function* () {
						const { exit, bats, tool, path, outputs, events, lines } = yield* runWithTools(
							new PlanSetup({ tools: [BATS, BIOME] }),
						);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.deepStrictEqual(path?.split(":").slice(0, 2), [bats.binDir, tool.binDir]);
						const expected: NonNullable<RunResult["setup"]> = {
							runtimes: [],
							tools: [
								{ kind: "bats", version: "1.14.0", libraries: {} },
								{ kind: "biome", version: "2.3.14", source: "plan" },
							],
						};
						assert.deepStrictEqual(resultPayload(outputs).setup, expected);
						assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
						const finished = events.find((event) => event.type === "run-finished");
						assert.isTrue(finished?.type === "run-finished");
						if (finished?.type === "run-finished") {
							assert.deepStrictEqual(finished.result.setup, expected);
						}
						assert.isTrue(
							lines.some((line) => line.level === "Info" && line.message === "Set up bats 1.14.0, biome 2.3.14"),
						);
					}),
			);

			it.live("a tool failing after a good install fails setup: the report holds the install and no tools", () =>
				Effect.gen(function* () {
					const { exit, outputs, events, version } = yield* runWithTools(SETUP_ALL, {
						failing: new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/tool" }),
					});
					const error = failureOf(exit);
					assert.instanceOf(error, SetupStepError);
					if (error instanceof SetupStepError) {
						assert.strictEqual(error.cause.component, "tools");
						assert.include(error.message, "downloadFailed");
					}
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
					assert.deepStrictEqual(resultPayload(outputs).setup, {
						runtimes: [{ name: "node", version: "22.11.0" }],
						packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						install: { mode: "frozen", ignoreScripts: true, cache: "off" },
					});
					assert.deepStrictEqual(
						resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
						["a:skipped"],
					);
					assert.isUndefined(version);
					assert.deepStrictEqual(
						events.map((event) => event.type),
						["run-finished"],
					);
				}),
			);
		});

		describe("with a build tool", () => {
			/** A tool that builds a script into its prefix, and a check that runs it. */
			const KCOV = new SetupBuild({
				kind: "build",
				name: "kcov",
				version: "43",
				build:
					'mkdir -p "$SILK_TOOL_PREFIX/bin"; printf "#!/bin/sh\\necho kcov-43\\n" > "$SILK_TOOL_PREFIX/bin/kcov"; chmod +x "$SILK_TOOL_PREFIX/bin/kcov"',
				check: '"$SILK_TOOL_PREFIX/bin/kcov" | grep -q kcov-43',
				path: ["bin"],
				env: { KCOV_PATH: { path: "bin/kcov" } },
			});
			const SETUP_KCOV = new PlanSetup({ tools: [KCOV] });

			/** A run whose one operation records what it saw: its `PATH`, the tool's variable and what `kcov` prints. */
			const runWithBuild = (
				setup: PlanSetup,
				options: { readonly toolCache?: "empty" | "relative"; readonly operationEnv?: Record<string, string> } = {},
			) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const toolCache = yield* fs.realPath(
							yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-toolcache-" }),
						);
						const command = `printf '%s' "$PATH" > '${out}/path'; printf '%s' "\${KCOV_PATH-unset}" > '${out}/var'; printf '%s' "\${kcov_path-unset}" > '${out}/lower'; kcov > '${out}/ran'`;
						const run = yield* runProgram({
							plan: planOf(
								[
									new RunOperation({
										kind: "run",
										id: "a",
										name: "Name of a",
										command,
										...(options.operationEnv === undefined ? {} : { env: options.operationEnv }),
									}),
									op("b", "true"),
								],
								{ setup },
							),
							runner: {
								// The kit's test environment defaults the variable, and "" is how a test leaves one unset.
								RUNNER_TOOL_CACHE:
									options.toolCache === "empty" ? "" : options.toolCache === "relative" ? "toolcache" : toolCache,
							},
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							toolCache,
							path: yield* read("path"),
							variable: yield* read("var"),
							lower: yield* read("lower"),
							ran: yield* read("ran"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			it.live("builds the tool, puts its directory first on the operations' PATH and gives them its variable", () =>
				Effect.gen(function* () {
					const { exit, toolCache, path, variable, ran, outputs } = yield* runWithBuild(SETUP_KCOV);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					const prefix = `${toolCache}/silk-build/kcov/43/x64`;
					assert.strictEqual(path?.split(":")[0], `${prefix}/bin`);
					assert.strictEqual(variable, `${prefix}/bin/kcov`);
					assert.strictEqual(ran, "kcov-43\n");
					assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:success", "operations:success"]);
				}),
			);

			it.live("the final result, the interim result after setup, the event and the headline carry the tool", () =>
				Effect.gen(function* () {
					const { outputs, events, lines } = yield* runWithBuild(SETUP_KCOV);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [],
						tools: [{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "off" }],
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") assert.deepStrictEqual(finished.result.setup, expected);
					assert.isTrue(lines.some((line) => line.level === "Info" && line.message === "Set up kcov 43 (built)"));
				}),
			);

			it.live("an operation's own env wins over the tool's variable, in any case, and removes it", () =>
				Effect.gen(function* () {
					const { exit, variable, lower } = yield* runWithBuild(SETUP_KCOV, { operationEnv: { kcov_path: "mine" } });
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(
						variable,
						"unset",
						"the tool's variable stayed beside the operation's own, in another case",
					);
					assert.strictEqual(lower, "mine");
					const same = yield* runWithBuild(SETUP_KCOV, { operationEnv: { KCOV_PATH: "exact" } });
					assert.strictEqual(same.variable, "exact");
				}),
			);

			it.live(
				"a build that fails fails setup: the result is published, every operation is skipped, one event is sent",
				() =>
					Effect.gen(function* () {
						const broken = new SetupBuild({
							kind: "build",
							name: "broken",
							version: "1",
							build: "exit 3",
							check: "true",
						});
						const { exit, outputs, events, ran } = yield* runWithBuild(new PlanSetup({ tools: [broken] }));
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) {
							assert.strictEqual(error.cause.component, "tools");
							assert.strictEqual(error.message, "Building broken 1 failed: its build command exited with exit code 3.");
						}
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
						assert.deepStrictEqual(
							resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
							["a:skipped", "b:skipped"],
						);
						assert.isUndefined(ran);
						assert.deepStrictEqual(
							events.map((event) => event.type),
							["run-finished"],
						);
					}),
			);

			for (const toolCache of ["empty", "relative"] as const) {
				it.live(`a RUNNER_TOOL_CACHE that is ${toolCache} fails setup before anything is built`, () =>
					Effect.gen(function* () {
						const { exit, outputs, toolCache: unused } = yield* runWithBuild(SETUP_KCOV, { toolCache });
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) assert.include(error.message, "RUNNER_TOOL_CACHE");
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
						assert.isFalse(existsSync(`${unused}/silk-build`));
					}),
				);
			}
		});

		describe("with an install", () => {
			const SETUP_INSTALL = new PlanSetup({
				runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
				install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
			});

			/**
			 * A run whose setup installs a staged `node` and a staged `pnpm` whose install runs `installBody` in the
			 * workspace, then one operation that appends to the order file and copies what the install wrote there.
			 */
			const runWithInstall = (
				installBody: (out: string) => string,
				extra: { readonly cache?: PlanCache; readonly dependencyCache?: Layer.Layer<DependencyCache> } = {},
			) =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						const node = yield* stageRuntime("node", versionScript("node", "22.11.0"));
						const out = yield* fs.makeTempDirectoryScoped({ prefix: "silk-program-out-" });
						const pnpm = yield* stageManager("pnpm", managerWithInstallScript("12.10.1", installBody(out)));
						const run = yield* runProgram({
							plan: planOf(
								[
									op(
										"a",
										`printf 'operation\\n' >> '${out}/order' && cat marker > '${out}/seen' && pwd -P > '${out}/opcwd' && printf '%s|%s' "$PNPM_CONFIG_STORE_DIR" "$pnpm_config_store_dir" > '${out}/storeenv'`,
									),
								],
								{
									setup: SETUP_INSTALL,
									...(extra.cache === undefined ? {} : { cache: extra.cache }),
								},
							),
							installer: recordingInstaller([], () => node),
							managerInstaller: recordingManagerInstaller([], () => pnpm),
							runner: { HOME: "/home/runner" },
							...(extra.dependencyCache === undefined ? {} : { dependencyCache: extra.dependencyCache }),
						});
						const read = (file: string) =>
							fs.readFileString(`${out}/${file}`).pipe(Effect.orElseSucceed(() => undefined));
						return {
							...run,
							order: yield* read("order"),
							seen: yield* read("seen"),
							cwd: yield* read("cwd"),
							operationCwd: yield* read("opcwd"),
							storeEnv: yield* read("storeenv"),
						};
					}),
				).pipe(Effect.provide(NodeServices.layer));

			const installing = (out: string) =>
				`pwd -P > '${out}/cwd'\nprintf 'install\\n' >> '${out}/order'\nprintf 'from the install' > marker`;

			it.live(
				"the install runs in the workspace, after setup and before the first operation, which sees its work",
				() =>
					Effect.gen(function* () {
						const { exit, order, seen, cwd, operationCwd, phases, lines } = yield* runWithInstall(installing);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(order, "install\noperation\n");
						assert.strictEqual(seen, "from the install");
						// The workspace: the directory an operation runs in by default, and the runner's `GITHUB_WORKSPACE`.
						assert.strictEqual(cwd, operationCwd);
						assert.match(cwd ?? "", /silk-program-[^/]+\/workspace\n$/u);
						assert.deepStrictEqual(phases, ["Operations"]);
						const info = lines.filter((line) => line.level === "Info").map((line) => line.message);
						const command = info.indexOf("$ pnpm install --frozen-lockfile --ignore-scripts");
						assert.isAtLeast(command, 0, "the install's command line was not logged");
						assert.isAbove(info.indexOf("Set up node 22.11.0, pnpm 12.10.1, install (frozen)"), command);
					}),
			);

			it.live("the result, the interim result after setup and the event carry the install", () =>
				Effect.gen(function* () {
					const { outputs, events } = yield* runWithInstall(installing);
					const expected: NonNullable<RunResult["setup"]> = {
						runtimes: [{ name: "node", version: "22.11.0" }],
						packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						install: { mode: "frozen", ignoreScripts: true, cache: "off" },
					};
					assert.deepStrictEqual(resultPayload(outputs).setup, expected);
					// The baseline, the interim result after plan, then after setup (the interim result never claims success), then the final.
					assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
					assert.strictEqual(resultPayload(outputs, 2).conclusion, "failure");
					const finished = events.find((event) => event.type === "run-finished");
					assert.isTrue(finished?.type === "run-finished");
					if (finished?.type === "run-finished") {
						assert.deepStrictEqual(finished.result.setup, expected);
					}
				}),
			);

			it.live(
				"a failing install fails the setup phase: operations skipped, the manager in the result, no install",
				() =>
					Effect.gen(function* () {
						const { exit, outputs, events, order, seen } = yield* runWithInstall(
							(out) => `printf 'install\\n' >> '${out}/order'\nexit 1`,
						);
						const error = failureOf(exit);
						assert.instanceOf(error, SetupStepError);
						if (error instanceof SetupStepError) {
							assert.strictEqual(error.cause.component, "install");
							assert.include(error.message, "pnpm install --frozen-lockfile --ignore-scripts");
							assert.include(error.message, "exit code 1");
						}
						assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
						assert.deepStrictEqual(resultPayload(outputs).setup, {
							runtimes: [{ name: "node", version: "22.11.0" }],
							packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						});
						assert.deepStrictEqual(
							resultPayload(outputs).operations.map((operation) => `${operation.id}:${operation.conclusion}`),
							["a:skipped"],
						);
						// The install ran, and the operation never did.
						assert.strictEqual(order, "install\n");
						assert.isUndefined(seen);
						assert.deepStrictEqual(
							events.map((event) => event.type),
							["run-finished"],
						);
					}),
			);

			it.live(
				"a plan with a cache restores before the install, and the result, the interim result and the event say how",
				() =>
					Effect.gen(function* () {
						const asked: Array<string> = [];
						const older = "main-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
						const cache = DependencyCache.layerTest({
							restore: (request) =>
								Effect.sync(() => {
									asked.push(request.store);
									return {
										outcome: "partial",
										state: Option.some(
											new DependencyCacheState({
												paths: [request.store],
												key: "deps-store-linux-x64-pnpm@12.10.1-new",
												exact: false,
												installed: false,
											}),
										),
										matched: Option.some(older),
										problem: Option.none(),
									};
								}),
						});
						const { exit, outputs, events, order, state, lines } = yield* runWithInstall(installing, {
							cache: new PlanCache({ write: "deps", read: ["main"] }),
							dependencyCache: cache,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(order, "install\noperation\n");
						assert.deepStrictEqual(asked, ["/home/runner/.local/share/pnpm/store"]);
						const expected: NonNullable<RunResult["setup"]> = {
							runtimes: [{ name: "node", version: "22.11.0" }],
							packageManager: { name: "pnpm", version: "12.10.1", verified: false },
							install: { mode: "frozen", ignoreScripts: true, cache: "partial" },
						};
						assert.deepStrictEqual(resultPayload(outputs).setup, expected);
						assert.deepStrictEqual(resultPayload(outputs, 2).setup, expected);
						const finished = events.find((event) => event.type === "run-finished");
						assert.isTrue(finished?.type === "run-finished");
						if (finished?.type === "run-finished") {
							assert.deepStrictEqual(finished.result.setup, expected);
						}
						// What `post` will read: the new key, the store, how it was restored, and that the install finished.
						const saved = JSON.parse(state.entries.get(STATE_KEYS.dependencyCache) ?? "null");
						assert.deepStrictEqual(saved, {
							paths: ["/home/runner/.local/share/pnpm/store"],
							key: "deps-store-linux-x64-pnpm@12.10.1-new",
							exact: false,
							installed: true,
						});
						assert.isTrue(
							lines.some((line) => line.message === `Dependency cache: restored the newest store from ${older}`),
						);
					}),
			);

			it.live(
				"the install and the operations are told the same store: a command that runs pnpm does not open a second one",
				() =>
					Effect.gen(function* () {
						const store = "/home/runner/.local/share/pnpm/store";
						const recordsStore = (out: string) =>
							`${installing(out)}\nprintf '%s|%s' "$PNPM_CONFIG_STORE_DIR" "$pnpm_config_store_dir" > '${out}/installenv'`;
						const cache = DependencyCache.layerTest({
							restore: (request) =>
								Effect.succeed({
									outcome: "miss",
									state: Option.some(
										new DependencyCacheState({
											paths: [request.store],
											key: "deps-store-linux-x64-pnpm@12.10.1-new",
											exact: false,
											installed: false,
										}),
									),
									matched: Option.none(),
									problem: Option.none(),
								}),
						});
						const { exit, storeEnv } = yield* runWithInstall(recordsStore, {
							cache: new PlanCache({ write: "deps", read: [] }),
							dependencyCache: cache,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(storeEnv, `${store}|${store}`);
					}),
			);

			it.live("a plan with no cache tells the operations nothing about the store", () =>
				Effect.gen(function* () {
					const { exit, storeEnv } = yield* runWithInstall(installing);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(storeEnv, "|");
				}),
			);

			it.live("a restore that goes wrong is a warning and the run still succeeds", () =>
				Effect.gen(function* () {
					const cache = DependencyCache.layerTest({
						restore: () =>
							Effect.succeed({
								outcome: "miss",
								state: Option.none(),
								matched: Option.none(),
								problem: Option.some({ operation: "restore", reason: "misconfigured" }),
							}),
					});
					const { exit, outputs, lines } = yield* runWithInstall(installing, {
						cache: new PlanCache({ write: "deps", read: [] }),
						dependencyCache: cache,
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.strictEqual(resultPayload(outputs).conclusion, "success");
					assert.strictEqual(resultPayload(outputs).setup?.install?.cache, "miss");
					assert.strictEqual(lines.filter((line) => line.level === "Warn").length, 1);
				}),
			);
		});

		it.live("an unsupported RUNNER_ARCH fails the setup phase and names the value", () =>
			Effect.gen(function* () {
				const { exit, outputs, events } = yield* runProgram({
					runner: { RUNNER_ARCH: "S390X" },
					plan: planOf([op("a", "true")], withSetup),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				if (error instanceof SetupStepError) {
					assert.strictEqual(error.cause.component, "host");
					// The quoted value, which the message's fixed text ("X64 and ARM64") cannot supply.
					assert.include(error.message, '"S390X"');
				}
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
				assert.deepStrictEqual(resultPayload(outputs).setup, { runtimes: [] });
				assert.deepStrictEqual(
					events.map((event) => event.type),
					["run-finished"],
				);
			}),
		);

		it.live("an unreadable RUNNER_ARCH fails the setup phase, not the operations phase", () =>
			Effect.gen(function* () {
				const { exit, outputs } = yield* runProgram({
					runner: { RUNNER_ARCH: "" },
					plan: planOf([op("a", "true")], withSetup),
				});
				const error = failureOf(exit);
				assert.instanceOf(error, SetupStepError);
				if (error instanceof SetupStepError) {
					assert.strictEqual(error.cause.component, "host");
				}
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "setup:failure"]);
			}),
		);

		it.live("a plan without setup needs no RUNNER_ARCH, logs the skipped line and records no setup", () =>
			Effect.gen(function* () {
				const { exit, outputs, lines, groups } = yield* runProgram({
					runner: { RUNNER_ARCH: "" },
					plan: planOf([op("a", "true")]),
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.isTrue(lines.some((line) => line.message === "Step: Setup — SKIPPED: the plan has no setup section"));
				assert.isFalse(groups.includes("Setup"));
				assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
				assert.isFalse("setup" in resultPayload(outputs));
			}),
		);
	});

	it.live("reads only the variables it uses: an unrelated broken variable does not stop the run", () =>
		Effect.gen(function* () {
			// A full `github` / `runner` read would fail on either of these.
			const { exit, outputs } = yield* runProgram({
				runner: { GITHUB_RUN_ID: "x", RUNNER_ARCH: "" },
				plan: planOf([op("a", "true")]),
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(conclusionOutput(outputs), "success");
			assert.deepStrictEqual(phaseSummary(outputs), ["plan:success", "operations:success"]);
		}),
	);

	it.live("the token never appears in the log, at Debug either", () =>
		Effect.gen(function* () {
			const secret = "ghs_distinctive-token-value-1f3a9";
			const arrangements = [
				// A run that checks out and succeeds, and one whose checkout fails with
				// the kit's own error: every path that could carry the token in a line.
				{ plan: planOf([op("a", "true")], withCheckout) },
				{
					plan: planOf([op("a", "true")], withCheckout),
					checkout: Checkout.recording(new CheckoutAuthError({ repository: "o/r", detail: "credentials refused" })),
				},
			];
			for (const arrangement of arrangements) {
				const { lines, outputs, events, exit } = yield* runProgram({
					...arrangement,
					supplied: { ...INLINE, token: secret },
					stepDebug: true,
				});
				assert.isTrue(Exit.isSuccess(exit) || Exit.isFailure(exit));
				// The control: the level is at Debug and the decoded inputs were logged,
				// so an empty search proves something.
				assert.isTrue(lines.some(isDebugInputs), "level Debug: the decoded-inputs line must reach the log");
				for (const line of lines) {
					assert.notInclude(line.message, secret, `a ${line.level} line carries the token`);
				}
				assert.notInclude(JSON.stringify(outputs), secret);
				assert.notInclude(JSON.stringify(events), secret);
				assert.notInclude(String(exit), secret);
			}
		}),
	);

	// The runner's switch (`RUNNER_DEBUG=1` lowering the level) is `Action.run`'s, not the program's:
	// this suite drives `makeProgram` directly, so it sets the level itself and the bundle test proves
	// the switch on the real `dist/`. What it pins here is that the program logs these lines at Debug.
	it.live("the decoded inputs are logged at Debug: present at the Debug level, filtered at the default", () =>
		Effect.gen(function* () {
			const debug = yield* runProgram({ plan: planOf([op("a", "true")]), stepDebug: true });
			assert.isTrue(Exit.isSuccess(debug.exit));
			assert.isTrue(debug.lines.some(isDebugInputs), "level Debug: the debug line must reach the log");
			const quiet = yield* runProgram({ plan: planOf([op("a", "true")]) });
			assert.isTrue(Exit.isSuccess(quiet.exit));
			// The control: the same program, the same line, filtered at Info.
			assert.isFalse(quiet.lines.some(isDebugInputs), "default level: the debug line must be filtered");
			assert.isTrue(quiet.lines.some((line) => line.message.startsWith("Plan resolved")));
		}),
	);
});
