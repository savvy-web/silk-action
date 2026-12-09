import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { EventEnvelope } from "../../../src/contract/event.js";
import { EventIdentity, ResultIdentity } from "../../../src/contract/identity.js";

/** The events a bot receives, spec section 7.4. */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

const envelope = (sequence: number, event: Json): Json => ({
	$schema: EventIdentity.$id,
	planId: "pln_01JEXAMPLE",
	sequence,
	at: 1765238400000,
	event,
});

const started: Json = { type: "operation-started", operationId: "test-fast" };
const finished: Json = {
	type: "operation-finished",
	operationId: "test-fast",
	conclusion: "failure",
	exitCode: 1,
	durationMs: 48210,
};
const runFinished: Json = {
	type: "run-finished",
	result: {
		$schema: ResultIdentity.$id,
		planId: "pln_01JEXAMPLE",
		conclusion: "failure",
		phases: [{ name: "operations", conclusion: "failure", durationMs: 48260 }],
		operations: [{ id: "test-fast", conclusion: "failure", exitCode: 1, durationMs: 48210 }],
	},
};

describe("EventEnvelope", () => {
	it.effect("round-trips each event type inside an envelope", () =>
		Effect.gen(function* () {
			for (const [sequence, event] of [started, finished, runFinished].entries()) {
				const wire = envelope(sequence, event);
				const decoded = yield* Schema.decodeUnknownEffect(EventEnvelope)(wire);
				const encoded = yield* Schema.encodeUnknownEffect(EventEnvelope)(decoded);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), wire);
			}
		}),
	);

	it.effect("refuses a negative sequence and an unknown event type", () =>
		Effect.gen(function* () {
			const negative = yield* Effect.exit(Schema.decodeUnknownEffect(EventEnvelope)(envelope(-1, started)));
			assert.strictEqual(negative._tag, "Failure");
			const fractional = yield* Effect.exit(Schema.decodeUnknownEffect(EventEnvelope)(envelope(0.5, started)));
			assert.strictEqual(fractional._tag, "Failure");
			const unknown = yield* Effect.exit(
				Schema.decodeUnknownEffect(EventEnvelope)(envelope(0, { type: "operation-output", operationId: "x" })),
			);
			assert.strictEqual(unknown._tag, "Failure");
		}),
	);

	it.effect("refuses an envelope naming any other document", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				Schema.decodeUnknownEffect(EventEnvelope)({ ...envelope(0, started), $schema: "https://example.com/e.json" }),
			);
			assert.strictEqual(exit._tag, "Failure");
		}),
	);

	it.effect("has no field that could carry command output", () =>
		Effect.gen(function* () {
			const decoded = yield* Schema.decodeUnknownEffect(EventEnvelope)(envelope(1, finished));
			const encoded = JSON.parse(JSON.stringify(yield* Schema.encodeUnknownEffect(EventEnvelope)(decoded)));
			assert.deepStrictEqual(Object.keys(encoded.event).sort(), [
				"conclusion",
				"durationMs",
				"exitCode",
				"operationId",
				"type",
			]);
			// An output field smuggled in under any name is refused, not dropped.
			const strict = yield* Effect.exit(
				Schema.decodeUnknownEffect(EventEnvelope, { onExcessProperty: "error" })(
					envelope(1, { ...finished, stdout: "secret" }),
				),
			);
			assert.strictEqual(strict._tag, "Failure");
		}),
	);
});

describe("durations", () => {
	// `operation-finished` carries the same operation duration the result does, measured by
	// `runOperation` on a monotonic clock, so no description in the event document may say wall clock.
	it("no description in the whole event document says wall clock, and the operation duration says monotonic", () => {
		const document = JSON.stringify(Schema.toJsonSchemaDocument(EventEnvelope));
		assert.notMatch(document, /wall[- ]clock/i);
		assert.include(document, "measured on a monotonic clock");
	});
});
