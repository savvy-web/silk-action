import { assert, describe, it } from "@effect/vitest";
import { Action, ActionState, ActionStateError } from "@effected/github-actions";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { post } from "../../src/post.js";
import type { CacheSaved } from "../../src/setup/dependency-cache.js";
import { DependencyCache, DependencyCacheState } from "../../src/setup/dependency-cache.js";
import { STATE_KEYS, StartTimeState } from "../../src/state.js";
import type { ActionStateRecording, LogLine } from "../utils/doubles.js";
import { actionStateTestLayer, captureLogger } from "../utils/doubles.js";

/**
 * `debug`: run at the `Debug` minimum level, as `Action.run` does under `RUNNER_DEBUG=1`. `cache` is the dependency
 * cache; left out it is the double that dies on any call, so a test that does not mean to save proves it did not.
 */
const runPost = (
	state: Layer.Layer<ActionState>,
	debug = false,
	cache: Layer.Layer<DependencyCache> = DependencyCache.layerTest(),
) =>
	Effect.gen(function* () {
		const lines: Array<LogLine> = [];
		const exit = yield* Effect.exit(
			post.pipe(
				Effect.provide(Layer.mergeAll(state, cache, captureLogger(lines), debug ? Action.layerStepDebug : Layer.empty)),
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
			restoredKey: Option.some("deps-store-linux-x64-pnpm@12.10.1-older"),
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
					saving(saves, { _tag: "Saved", key: stored.key }),
				);
				assert.isTrue(Exit.isSuccess(exit));
				assert.deepStrictEqual(saves, [stored]);
				assert.isTrue(
					lines.some(
						(line) =>
							line.level === "Info" &&
							line.message ===
								"Dependency cache: the store is cached under deps-store-linux-x64-pnpm@12.10.1-new, written now or already present",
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
	});
});
