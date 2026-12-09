import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { ResultIdentity } from "../../../src/contract/identity.js";
import { OperationResult, RunResult, emptyResult } from "../../../src/contract/result.js";
import { OUTPUT_NAMES, emitOutputs } from "../../../src/schema/outputs.js";
import type { ActionOutputsRecording } from "../../utils/doubles.js";
import { actionOutputsTestLayer } from "../../utils/doubles.js";
import { readManifest } from "../../utils/manifest.js";

/** The `result` output as the runner sees it: the baseline that says nothing ran. */
const emptyResultPayload = {
	$schema: ResultIdentity.$id,
	planId: "",
	conclusion: "failure",
	phases: [],
	operations: [],
};

const emit = (result: RunResult) =>
	Effect.gen(function* () {
		const recording: ActionOutputsRecording = { sets: [], summaries: [] };
		yield* emitOutputs(result).pipe(Effect.provide(actionOutputsTestLayer(recording)));
		return recording;
	});

describe("OUTPUT_NAMES", () => {
	it("matches the outputs action.yml declares", () => {
		assert.deepStrictEqual([...OUTPUT_NAMES].sort(), [...readManifest().outputs].sort());
	});
});

describe("emitOutputs", () => {
	it.effect("writes every declared output exactly once", () =>
		Effect.gen(function* () {
			const recording = yield* emit(emptyResult);
			assert.deepStrictEqual(recording.sets.map((entry) => entry.name).sort(), [...OUTPUT_NAMES].sort());
			assert.strictEqual(recording.sets.length, OUTPUT_NAMES.length);
		}),
	);

	it.effect("writes the conclusion before the result", () =>
		Effect.gen(function* () {
			const recording = yield* emit(emptyResult);
			assert.deepStrictEqual(
				recording.sets.map((entry) => entry.name),
				["conclusion", "result"],
			);
		}),
	);

	it.effect("publishes the baseline that says nothing ran", () =>
		Effect.gen(function* () {
			const byName = new Map((yield* emit(emptyResult)).sets.map((entry) => [entry.name, entry.value]));
			assert.strictEqual(byName.get("conclusion"), "failure");
			// The structured output is recorded ENCODED, exactly as the runner
			// would see it — a JSON string, not the in-memory object.
			assert.deepStrictEqual(JSON.parse(byName.get("result") ?? "null"), emptyResultPayload);
		}),
	);

	it.effect("publishes the result it is given, conclusion included", () =>
		Effect.gen(function* () {
			const result = new RunResult({
				$schema: ResultIdentity.$id,
				planId: "pln_1",
				conclusion: "success",
				phases: [{ name: "operations", conclusion: "success", durationMs: 12 }],
				operations: [new OperationResult({ id: "a", conclusion: "success", exitCode: 0, durationMs: 12 })],
			});
			const byName = new Map((yield* emit(result)).sets.map((entry) => [entry.name, entry.value]));
			assert.strictEqual(byName.get("conclusion"), "success");
			const payload = JSON.parse(byName.get("result") ?? "null");
			assert.strictEqual(payload.planId, "pln_1");
			assert.strictEqual(payload.conclusion, "success");
			assert.deepStrictEqual(payload.operations, [{ id: "a", conclusion: "success", exitCode: 0, durationMs: 12 }]);
		}),
	);
});
