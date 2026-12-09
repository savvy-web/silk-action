import { assert, describe, it } from "@effect/vitest";
import { ActionOutputs, RunnerFileWriteError } from "@effected/github-actions";
import { Effect, Layer, Option } from "effect";
import type { PlanEvent } from "../../../src/contract/event.js";
import { PlanIdentity, ResultIdentity } from "../../../src/contract/identity.js";
import { Plan, RunOperation } from "../../../src/contract/plan.js";
import { OperationResult, RunResult } from "../../../src/contract/result.js";
import { report } from "../../../src/steps/report.js";
import type { ActionOutputsRecording, LogLine } from "../../utils/doubles.js";
import { actionOutputsTestLayer, captureLogger, reporterRecordingLayer } from "../../utils/doubles.js";

const result = new RunResult({
	$schema: ResultIdentity.$id,
	planId: "pln_1",
	conclusion: "failure",
	phases: [{ name: "operations", conclusion: "failure", durationMs: 5 }],
	operations: [
		new OperationResult({ id: "a", conclusion: "failure", exitCode: 3, durationMs: 1500 }),
		new OperationResult({ id: "b", conclusion: "skipped", durationMs: 0 }),
	],
});

const plan = new Plan({
	$schema: PlanIdentity.$id,
	id: "pln_1",
	operations: [
		new RunOperation({ kind: "run", id: "a", name: "Alpha check", command: "true" }),
		new RunOperation({ kind: "run", id: "b", name: "Beta check", command: "true" }),
	],
});

describe("report", () => {
	it.effect("writes the summary and emits run-finished with the result", () =>
		Effect.gen(function* () {
			const recording: ActionOutputsRecording = { sets: [], summaries: [] };
			const events: Array<PlanEvent> = [];
			yield* report(result, Option.some(plan)).pipe(
				Effect.provide(Layer.mergeAll(actionOutputsTestLayer(recording), reporterRecordingLayer(events))),
			);
			assert.strictEqual(recording.summaries.length, 1);
			const summary = recording.summaries[0] ?? "";
			assert.include(summary, "## Silk: failure");
			// The plan's names, not the ids.
			assert.include(summary, "Alpha check");
			assert.include(summary, "Beta check");
			assert.deepStrictEqual(events, [{ type: "run-finished", result }]);
			// It sets no output: the program owns those.
			assert.deepStrictEqual(recording.sets, []);
		}),
	);

	it.effect("names the operations by id when the plan was never obtained", () =>
		Effect.gen(function* () {
			const recording: ActionOutputsRecording = { sets: [], summaries: [] };
			const events: Array<PlanEvent> = [];
			yield* report(result, Option.none()).pipe(
				Effect.provide(Layer.mergeAll(actionOutputsTestLayer(recording), reporterRecordingLayer(events))),
			);
			const summary = recording.summaries[0] ?? "";
			assert.include(summary, "`a`");
			assert.include(summary, "`b`");
			assert.strictEqual(events.length, 1);
		}),
	);

	it.effect("a summary write failure is a warning and run-finished is still emitted", () =>
		Effect.gen(function* () {
			const lines: Array<LogLine> = [];
			const events: Array<PlanEvent> = [];
			const failing = ActionOutputs.layerTest({
				summary: () => Effect.fail(new RunnerFileWriteError({ file: "GITHUB_STEP_SUMMARY" })),
			});
			yield* report(result, Option.some(plan)).pipe(
				Effect.provide(Layer.mergeAll(failing, reporterRecordingLayer(events), captureLogger(lines))),
			);
			const warnings = lines.filter((line) => line.level === "Warn");
			assert.strictEqual(warnings.length, 1);
			assert.isTrue((warnings[0]?.message ?? "").startsWith("Job summary degraded to a warning: "));
			assert.include(warnings[0]?.message ?? "", "GITHUB_STEP_SUMMARY");
			assert.deepStrictEqual(events, [{ type: "run-finished", result }]);
		}),
	);

	it.effect("a summary of an empty run is the heading alone", () =>
		Effect.gen(function* () {
			const recording: ActionOutputsRecording = { sets: [], summaries: [] };
			const empty = new RunResult({ ...result, operations: [], conclusion: "failure" });
			yield* report(empty, Option.none()).pipe(
				Effect.provide(Layer.mergeAll(actionOutputsTestLayer(recording), reporterRecordingLayer([]))),
			);
			assert.deepStrictEqual(recording.summaries, ["## Silk: failure"]);
		}),
	);
});
