import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ResultIdentity } from "../../../src/contract/identity.js";
import { OperationResult, PhaseResult, RunResult, emptyResult } from "../../../src/contract/result.js";

/**
 * The run result, spec section 7.4. What the kit owns (the identity's URL
 * derivation, the document `effected schema build` writes, drift and
 * freshness) is `pnpm schema:check` in CI and is not re-tested here.
 */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

/** The spec's example result, with a skipped operation added. */
const example: Json = {
	$schema: ResultIdentity.$id,
	planId: "pln_01JEXAMPLE",
	conclusion: "failure",
	phases: [
		{ name: "plan", conclusion: "success", durationMs: 310 },
		{ name: "checkout", conclusion: "success", durationMs: 2140 },
		{ name: "operations", conclusion: "failure", durationMs: 48260 },
	],
	checkout: { ref: "refs/pull/128/head", sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51" },
	operations: [
		{ id: "test-fast", conclusion: "failure", exitCode: 1, durationMs: 48210 },
		{ id: "lint", conclusion: "skipped", durationMs: 0 },
	],
};

describe("RunResult", () => {
	it.effect("encodes to plain JSON and decodes back", () =>
		Effect.gen(function* () {
			const decoded = yield* Schema.decodeUnknownEffect(RunResult)(example);
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
			const wire = JSON.parse(JSON.stringify(encoded));
			assert.deepStrictEqual(wire, example);
			const again = yield* Schema.decodeUnknownEffect(RunResult)(wire);
			assert.deepStrictEqual(again, decoded);
		}),
	);

	it("names its hosted document", () => {
		assert.strictEqual(emptyResult.$schema, ResultIdentity.$id);
	});

	it.effect("says nothing ran in the baseline", () =>
		Effect.gen(function* () {
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(emptyResult);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), {
				$schema: ResultIdentity.$id,
				planId: "",
				conclusion: "failure",
				phases: [],
				operations: [],
			});
		}),
	);

	it.effect("refuses a conclusion of cancelled", () =>
		Effect.gen(function* () {
			const operation = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					operations: [{ id: "x", conclusion: "cancelled", durationMs: 1 }],
				}),
			);
			assert.strictEqual(operation._tag, "Failure");
			const run = yield* Effect.exit(Schema.decodeUnknownEffect(RunResult)({ ...example, conclusion: "cancelled" }));
			assert.strictEqual(run._tag, "Failure");
		}),
	);

	it.effect("refuses a run or phase conclusion the operations do not have", () =>
		Effect.gen(function* () {
			// A run is a success or a failure; skipped and timed_out belong to operations.
			const run = yield* Effect.exit(Schema.decodeUnknownEffect(RunResult)({ ...example, conclusion: "skipped" }));
			assert.strictEqual(run._tag, "Failure");
			const phase = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					phases: [{ name: "plan", conclusion: "timed_out", durationMs: 1 }],
				}),
			);
			assert.strictEqual(phase._tag, "Failure");
		}),
	);

	it.effect("refuses an unknown phase name and a payload naming any other document", () =>
		Effect.gen(function* () {
			const phase = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					phases: [{ name: "install", conclusion: "success", durationMs: 1 }],
				}),
			);
			assert.strictEqual(phase._tag, "Failure");
			const other = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({ ...example, $schema: "https://example.com/other.json" }),
			);
			assert.strictEqual(other._tag, "Failure");
		}),
	);

	it.effect("omits exitCode when absent", () =>
		Effect.gen(function* () {
			const skipped = new OperationResult({ id: "lint", conclusion: "skipped", durationMs: 0 });
			const encoded = yield* Schema.encodeUnknownEffect(OperationResult)(skipped);
			assert.deepStrictEqual(Object.keys(JSON.parse(JSON.stringify(encoded))).sort(), [
				"conclusion",
				"durationMs",
				"id",
			]);
		}),
	);
});

describe("durations", () => {
	// The published description of a duration must say what the code measures: elapsed time on a
	// monotonic clock, never the wall clock (`runOperation` and `timedPhase` use `Effect.timed`).
	for (const [name, schema] of [
		["an operation", OperationResult],
		["a phase", PhaseResult],
	] as const) {
		it(`${name} describes durationMs as monotonic elapsed time`, () => {
			const document = JSON.stringify(Schema.toJsonSchemaDocument(schema));
			assert.include(document, "monotonic clock");
		});
	}

	it("no description in the whole result document says wall clock", () => {
		assert.notMatch(JSON.stringify(Schema.toJsonSchemaDocument(RunResult)), /wall[- ]clock/i);
	});
});
