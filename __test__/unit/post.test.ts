import { assert, describe, it } from "@effect/vitest";
import { Action, ActionState } from "@effected/github-actions";
import { Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { post } from "../../src/post.js";
import { StartTimeState } from "../../src/state.js";
import type { ActionStateRecording, LogLine } from "../utils/doubles.js";
import { actionStateTestLayer, captureLogger } from "../utils/doubles.js";

/** `debug`: run at the `Debug` minimum level, as `Action.run` does under `RUNNER_DEBUG=1`. */
const runPost = (state: Layer.Layer<ActionState>, debug = false) =>
	Effect.gen(function* () {
		const lines: Array<LogLine> = [];
		const exit = yield* Effect.exit(
			post.pipe(
				Effect.provide(Layer.mergeAll(state, captureLogger(lines), debug ? Action.layerStepDebug : Layer.empty)),
			),
		);
		return { exit, lines };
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
});
