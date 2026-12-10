import { assert, describe, it } from "@effect/vitest";
import { Action, ActionEnvironment, ActionState, ActionStateError } from "@effected/github-actions";
import { Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { post } from "../../src/post.js";
import type { CacheSaved } from "../../src/setup/dependency-cache.js";
import { DependencyCache, DependencyCacheState } from "../../src/setup/dependency-cache.js";
import { STATE_KEYS, StartTimeState } from "../../src/state.js";
import type { ActionStateRecording, LogLine } from "../utils/doubles.js";
import { actionStateTestLayer, captureLogger } from "../utils/doubles.js";

/** The runner `seedCache`'s state was written on: Linux, X64, and the home its store directory is under. */
const runnerEnvironment = (over: Readonly<Record<string, string>> = {}) =>
	ActionEnvironment.layerTest({ RUNNER_OS: "Linux", RUNNER_ARCH: "X64", HOME: "/home/runner", ...over });

/**
 * `debug`: run at the `Debug` minimum level, as `Action.run` does under `RUNNER_DEBUG=1`. `cache` is the dependency
 * cache; left out it is the double that dies on any call, so a test that does not mean to save proves it did not.
 */
const runPost = (
	state: Layer.Layer<ActionState>,
	debug = false,
	cache: Layer.Layer<DependencyCache> = DependencyCache.layerTest(),
	environment: Layer.Layer<ActionEnvironment> = runnerEnvironment(),
) =>
	Effect.gen(function* () {
		const lines: Array<LogLine> = [];
		const exit = yield* Effect.exit(
			post.pipe(
				Effect.provide(
					Layer.mergeAll(state, cache, environment, captureLogger(lines), debug ? Action.layerStepDebug : Layer.empty),
				),
			),
		);
		return { exit, lines };
	});

/** The state `main` leaves, as the runner would republish it: the schema's encoded JSON. */
const seedCache = (recording: ActionStateRecording, installed = true) =>
	Effect.gen(function* () {
		const value = new DependencyCacheState({
			paths: ["/home/runner/.local/share/pnpm/store"],
			key: "deps-store-linux-x64-pnpm@12.10.1-new",
			exact: false,
			installed,
		});
		const encoded = yield* Schema.encodeUnknownEffect(DependencyCacheState)(value);
		recording.entries.set(STATE_KEYS.dependencyCache, JSON.stringify(encoded));
		return value;
	});

describe("post", () => {
	it.effect("reports duration from the state main saved", () =>
		Effect.gen(function* () {
			const recording: ActionStateRecording = { entries: new Map() };
			// Seed the store the way main writes it: the schema's encoded JSON.
			// `main` read the clock at the epoch; post runs 1.5s later.
			const encoded = yield* Schema.encodeUnknownEffect(StartTimeState)(StartTimeState.make({ startedAt: 0 }));
			recording.entries.set("startTime", JSON.stringify(encoded));
			yield* TestClock.adjust("1500 millis");
			const { exit, lines } = yield* runPost(actionStateTestLayer(recording));
			assert.isTrue(Exit.isSuccess(exit));
			assert.isTrue(lines.some((line) => line.message === "Action completed in 1.50s"));
		}),
	);

	it.effect("completes quietly when main saved nothing", () =>
		Effect.gen(function* () {
			const { exit, lines } = yield* runPost(actionStateTestLayer({ entries: new Map() }));
			assert.isTrue(Exit.isSuccess(exit));
			assert.isFalse(lines.some((line) => line.message.includes("Action completed in")));
		}),
	);

	// The runner's switch (`RUNNER_DEBUG=1` lowering the level) is `Action.run`'s: this drives `post`
	// directly, so it sets the level itself, and the bundle test proves the switch on the real `dist/`.
	it.effect("logs its progress at Debug: present at the Debug level, filtered at the default", () =>
		Effect.gen(function* () {
			const isPostDebug = (line: LogLine) => line.level === "Debug" && line.message === "Running post-action script";
			const debug = yield* runPost(actionStateTestLayer({ entries: new Map() }), true);
			assert.isTrue(debug.lines.some(isPostDebug));
			const quiet = yield* runPost(actionStateTestLayer({ entries: new Map() }));
			assert.isFalse(quiet.lines.some(isPostDebug));
		}),
	);

	it.effect("never fails the workflow: a defect demotes to a warning", () =>
		Effect.gen(function* () {
			const dying = ActionState.layerTest({
				getOptional: () => Effect.die(new Error("state exploded")),
			});
			const { exit, lines } = yield* runPost(dying);
			// The double net: post's exit is SUCCESS even when state dies.
			assert.isTrue(Exit.isSuccess(exit));
			assert.isTrue(lines.some((line) => line.level === "Warn" && line.message.includes("Post-action warning")));
		}),
	);

	describe("the dependency cache", () => {
		/** A cache that records what it was asked to save and answers `answer`. */
		const saving = (saves: Array<DependencyCacheState>, answer: CacheSaved) =>
			DependencyCache.layerTest({
				save: (saved) =>
					Effect.sync(() => {
						saves.push(saved);
						return answer;
					}),
			});

		it.effect("saves with the paths and key main stored, and logs where the store went", () =>
			Effect.gen(function* () {
				const recording: ActionStateRecording = { entries: new Map() };
				const stored = yield* seedCache(recording);
				const saves: Array<DependencyCacheState> = [];
				const { exit, lines } = yield* runPost(
					actionStateTestLayer(recording),
					false,
					saving(saves, { _tag: "Saved", key: stored.key, result: "written" }),
				);
				assert.isTrue(Exit.isSuccess(exit));
				assert.deepStrictEqual(saves, [stored]);
				assert.isTrue(
					lines.some(
						(line) =>
							line.level === "Info" &&
							line.message === "Dependency cache: wrote the store under deps-store-linux-x64-pnpm@12.10.1-new",
					),
				);
			}),
		);

		it.effect("says why nothing was saved when the cache skipped it", () =>
			Effect.gen(function* () {
				const recording: ActionStateRecording = { entries: new Map() };
				yield* seedCache(recording, false);
				const { exit, lines } = yield* runPost(
					actionStateTestLayer(recording),
					false,
					saving([], { _tag: "Skipped", reason: "notInstalled" }),
				);
				assert.isTrue(Exit.isSuccess(exit));
				assert.isTrue(
					lines.some(
						(line) =>
							line.level === "Info" && line.message === "Dependency cache: not saved, the install did not finish",
					),
				);
			}),
		);

		it.effect("a save the backend refused is one warning and the job is not failed", () =>
			Effect.gen(function* () {
				const recording: ActionStateRecording = { entries: new Map() };
				yield* seedCache(recording);
				const { exit, lines } = yield* runPost(
					actionStateTestLayer(recording),
					false,
					saving([], { _tag: "Failed", problem: { operation: "save", reason: "refused", status: 429 } }),
				);
				assert.isTrue(Exit.isSuccess(exit));
				const warnings = lines.filter((line) => line.level === "Warn");
				assert.deepStrictEqual(
					warnings.map((line) => line.message),
					[
						"Dependency cache: could not save the store (refused with status 429). The next run will not find this store.",
					],
				);
			}),
		);

		it.effect("with no state (the run was cancelled before the restore, or the plan has no cache) saves nothing", () =>
			Effect.gen(function* () {
				// The default cache dies on any call: a save here would be a defect, so the quiet success is the proof.
				const { exit, lines } = yield* runPost(actionStateTestLayer({ entries: new Map() }));
				assert.isTrue(Exit.isSuccess(exit));
				assert.isFalse(lines.some((line) => line.message.startsWith("Dependency cache")));
				assert.isFalse(lines.some((line) => line.level === "Warn"));
			}),
		);

		it.effect("state it cannot decode is a warning, the duration is still reported and the job is not failed", () =>
			Effect.gen(function* () {
				const recording: ActionStateRecording = { entries: new Map() };
				const encoded = yield* Schema.encodeUnknownEffect(StartTimeState)(StartTimeState.make({ startedAt: 0 }));
				recording.entries.set(STATE_KEYS.startTime, JSON.stringify(encoded));
				recording.entries.set(STATE_KEYS.dependencyCache, JSON.stringify({ installed: "yes" }));
				yield* TestClock.adjust("1500 millis");
				const readable = actionStateTestLayer(recording);
				// The recording double decodes with `orDie`; the real service fails typed. Stand in for it.
				const typed = ActionState.layerTest({
					getOptional: (key, schema) =>
						key === STATE_KEYS.dependencyCache
							? Effect.fail(new ActionStateError({ reason: "malformed", key }))
							: Effect.flatMap(ActionState, (state) => state.getOptional(key, schema)).pipe(Effect.provide(readable)),
				});
				const { exit, lines } = yield* runPost(typed);
				assert.isTrue(Exit.isSuccess(exit));
				assert.isTrue(lines.some((line) => line.message === "Action completed in 1.50s"));
				assert.isTrue(lines.some((line) => line.level === "Warn" && line.message.includes("Post-action warning")));
			}),
		);

		it.effect("a defect inside the cache is a warning and the job is not failed", () =>
			Effect.gen(function* () {
				const recording: ActionStateRecording = { entries: new Map() };
				yield* seedCache(recording);
				const { exit, lines } = yield* runPost(
					actionStateTestLayer(recording),
					false,
					DependencyCache.layerTest({ save: () => Effect.die(new Error("cache exploded")) }),
				);
				assert.isTrue(Exit.isSuccess(exit));
				assert.isTrue(lines.some((line) => line.level === "Warn" && line.message.includes("Post-action warning")));
			}),
		);

		// What a plan's command can reach: it can print `::save-state` or write the step's state file, so the state `post`
		// reads is only trusted when it is the shape `main` writes for this runner. Anything else is one warning and no save.
		describe("state main did not write", () => {
			const FOREIGN =
				"Dependency cache: not saved, the recorded state is not one this action wrote. Nothing was saved.";

			/** `main`'s state with fields replaced, as a command could have republished it. */
			const forge = (recording: ActionStateRecording, fields: Record<string, unknown>) =>
				Effect.gen(function* () {
					const genuine = yield* Schema.encodeUnknownEffect(DependencyCacheState)(
						new DependencyCacheState({
							paths: ["/home/runner/.local/share/pnpm/store"],
							key: "deps-store-linux-x64-pnpm@12.10.1-new",
							exact: false,
							installed: true,
						}),
					);
					recording.entries.set(STATE_KEYS.dependencyCache, JSON.stringify({ ...genuine, ...fields }));
				});

			/** Runs `post` over the recorded state with a cache that records what it is asked to save. */
			const refused = (recording: ActionStateRecording, environment = runnerEnvironment()) =>
				Effect.gen(function* () {
					const saves: Array<DependencyCacheState> = [];
					const result = yield* runPost(
						actionStateTestLayer(recording),
						false,
						DependencyCache.layerTest({
							save: (saved) =>
								Effect.sync(() => {
									saves.push(saved);
									return { _tag: "Saved", key: saved.key, result: "written" } as const;
								}),
						}),
						environment,
					);
					return { ...result, saves };
				});

			for (const [name, fields] of [
				["another directory under another key", { paths: ["/home/runner/.ssh"], key: "setup-node-linux-x64-anything" }],
				["the real store under a key that is not a store key", { key: "setup-node-linux-x64-anything" }],
				["another directory under a store key", { paths: ["/home/runner/work"] }],
				["a second path beside the store", { paths: ["/home/runner/.local/share/pnpm/store", "/home/runner/.ssh"] }],
				["another architecture's key", { key: "deps-store-linux-arm64-pnpm@12.10.1-new" }],
			] as const) {
				it.effect(`${name} is one warning and no save`, () =>
					Effect.gen(function* () {
						const recording: ActionStateRecording = { entries: new Map() };
						yield* forge(recording, fields);
						const { exit, lines, saves } = yield* refused(recording);
						assert.isTrue(Exit.isSuccess(exit));
						assert.deepStrictEqual(saves, []);
						assert.deepStrictEqual(
							lines.filter((line) => line.level === "Warn").map((line) => line.message),
							[FOREIGN],
						);
						// Foreign text is not echoed.
						for (const line of lines) {
							assert.notInclude(line.message, ".ssh");
							assert.notInclude(line.message, "anything");
						}
					}),
				);
			}

			it.effect("the control: the state main wrote on this runner is saved, with no warning", () =>
				Effect.gen(function* () {
					const recording: ActionStateRecording = { entries: new Map() };
					yield* forge(recording, {});
					const { exit, lines, saves } = yield* refused(recording);
					assert.isTrue(Exit.isSuccess(exit));
					assert.strictEqual(saves.length, 1);
					assert.isFalse(lines.some((line) => line.level === "Warn"));
				}),
			);

			for (const [name, environment] of [
				["no HOME", runnerEnvironment({ HOME: "" })],
				["an unsupported RUNNER_OS", runnerEnvironment({ RUNNER_OS: "Windows" })],
				["an unsupported RUNNER_ARCH", runnerEnvironment({ RUNNER_ARCH: "ARM" })],
			] as const) {
				it.effect(`${name}: nothing can be checked, so nothing is saved, with one warning`, () =>
					Effect.gen(function* () {
						const recording: ActionStateRecording = { entries: new Map() };
						yield* forge(recording, {});
						const { exit, lines, saves } = yield* refused(recording, environment);
						assert.isTrue(Exit.isSuccess(exit));
						assert.deepStrictEqual(saves, []);
						assert.deepStrictEqual(
							lines.filter((line) => line.level === "Warn").map((line) => line.message),
							[
								"Dependency cache: not saved, the runner or its HOME could not be read, so the recorded state could not be checked.",
							],
						);
					}),
				);
			}
		});
	});
});
