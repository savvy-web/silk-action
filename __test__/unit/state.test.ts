import { NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, ActionOutputs, ActionState } from "@effected/github-actions";
import type { Schema } from "effect";
import { Effect, FileSystem, Layer, Option } from "effect";
import { DependencyCacheState, STATE_KEYS, StartTimeState } from "../../src/state.js";
import { parseRunnerFile } from "../utils/runner.js";

/**
 * `ActionState.layer` — the REAL one — pointed at a state file (the `main`
 * phase) or seeded with `STATE_*` variables (the `post` phase).
 *
 * @remarks
 * Deliberately not a test double. The two phases use different mechanisms:
 * `save` appends to `GITHUB_STATE`, `get` reads `STATE_<key>` from the
 * environment, and the value crosses between them as TEXT. An in-memory
 * double that hands the encoded object straight back round-trips schemas
 * that JSON cannot — which is exactly the bug this suite exists to catch
 * (`Schema.Option`'s encoded form does not survive; see `src/state.ts`).
 */
const realState = (env: Record<string, string>): Layer.Layer<ActionState> =>
	ActionState.layer.pipe(
		Layer.provide(ActionEnvironment.layerFrom(env)),
		Layer.provide(ActionOutputs.layerTest()),
		Layer.provide(NodeFileSystem.layer),
	);

/**
 * What the runner does between phases: parse the `GITHUB_STATE` file's
 * heredoc-framed entries (the shared runner-file parser the bundle harness
 * uses) and republish each as a `STATE_<key>` variable.
 */
const republish = (raw: string): Record<string, string> =>
	Object.fromEntries(Object.entries(parseRunnerFile(raw)).map(([key, value]) => [`STATE_${key}`, value]));

/**
 * A full `main` → runner → `post` trip: save through the real service into a
 * scoped temp state file, republish that file the way the runner does, then
 * read it back through a second, independently built service.
 */
const acrossPhases = <A, I>(key: string, value: A, schema: Schema.Codec<A, I>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped();
		const file = `${directory}/state.txt`;
		yield* fs.writeFileString(file, "");
		yield* Effect.flatMap(ActionState, (state) => state.save(key, value, schema)).pipe(
			Effect.provide(realState({ GITHUB_STATE: file })),
		);
		const written = yield* fs.readFileString(file);
		const env = republish(written);
		const restored = yield* Effect.flatMap(ActionState, (state) => state.get(key, schema)).pipe(
			Effect.provide(realState(env)),
		);
		return { restored, published: env[`STATE_${key}`] ?? "" };
	}).pipe(Effect.provide(NodeFileSystem.layer));

describe("StartTimeState", () => {
	it.effect("survives the runner state round trip", () =>
		Effect.gen(function* () {
			const value = StartTimeState.make({ startedAt: 1_722_700_000_000 });
			const { restored, published } = yield* acrossPhases(STATE_KEYS.startTime, value, StartTimeState);
			assert.strictEqual(restored.startedAt, value.startedAt);
			// The published text is the contract with the runner: JSON, one line,
			// and no class internals that only decode back to themselves.
			assert.notInclude(published, "_id");
			assert.notInclude(published, "\n");
		}),
	);

	it.effect("getOptional reports none when the earlier phase saved nothing", () =>
		Effect.gen(function* () {
			const missing = yield* Effect.flatMap(ActionState, (state) =>
				state.getOptional(STATE_KEYS.startTime, StartTimeState),
			).pipe(Effect.provide(realState({})));
			assert.isTrue(Option.isNone(missing));
		}),
	);
});

describe("DependencyCacheState", () => {
	const cases = [
		["a miss that has not installed yet", Option.none<string>(), false],
		["a partial hit that installed", Option.some("main-store-linux-x64-pnpm@12.10.1-older"), true],
	] as const;
	for (const [name, restoredKey, installed] of cases) {
		it.effect(`survives the runner state round trip: ${name}`, () =>
			Effect.gen(function* () {
				const value = new DependencyCacheState({
					paths: ["/home/runner/.local/share/pnpm/store"],
					key: "main-store-linux-x64-pnpm@12.10.1-0123456789abcdef",
					restoredKey,
					installed,
				});
				const { restored, published } = yield* acrossPhases(STATE_KEYS.dependencyCache, value, DependencyCacheState);
				assert.deepStrictEqual(restored, value);
				// One line of plain JSON: an Option's own encoding would not decode in `post`.
				assert.notInclude(published, "_id");
				assert.notInclude(published, "\n");
			}),
		);
	}

	it.effect("the second save of a key is the one `post` reads", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const directory = yield* fs.makeTempDirectoryScoped();
			const file = `${directory}/state.txt`;
			yield* fs.writeFileString(file, "");
			const make = (installed: boolean) =>
				new DependencyCacheState({ paths: ["/s"], key: "k", restoredKey: Option.none(), installed });
			yield* Effect.flatMap(ActionState, (state) =>
				Effect.andThen(
					state.save(STATE_KEYS.dependencyCache, make(false), DependencyCacheState),
					state.save(STATE_KEYS.dependencyCache, make(true), DependencyCacheState),
				),
			).pipe(Effect.provide(realState({ GITHUB_STATE: file })));
			const env = republish(yield* fs.readFileString(file));
			const restored = yield* Effect.flatMap(ActionState, (state) =>
				state.get(STATE_KEYS.dependencyCache, DependencyCacheState),
			).pipe(Effect.provide(realState(env)));
			assert.isTrue(restored.installed);
		}).pipe(Effect.provide(NodeFileSystem.layer)),
	);
});
