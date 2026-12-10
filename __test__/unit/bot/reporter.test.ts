import { assert, describe, it } from "@effect/vitest";
import { OidcTokenError, OidcTokenIssuer } from "@effected/github-actions";
import { Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Reporter } from "../../../src/bot/reporter.js";
import type { PlanEvent } from "../../../src/contract/event.js";
import { EventEnvelope } from "../../../src/contract/event.js";
import { EventIdentity } from "../../../src/contract/identity.js";
import { emptyResult } from "../../../src/contract/result.js";
import type { Answer, SentRequest } from "../../utils/bot.js";
import { ISSUED, fakeBot, recordingIssuer, status } from "../../utils/bot.js";
import type { LogLine } from "../../utils/doubles.js";
import { captureLogger, reporterRecordingLayer } from "../../utils/doubles.js";

/**
 * `Reporter`, spec sections 6.4, 7.4, 7.5 and 10: the noop layer does nothing,
 * the remote layer posts each event as an `EventEnvelope` with a fresh OIDC
 * token, and every way delivery can fail ends as one warning while `emit`
 * succeeds, with a reason that is a status or a literal and never text from
 * the far side.
 */

const API_URL = "https://bot.example/api";
const T0 = 1765238400000;

const started = (operationId = "test"): PlanEvent => ({ type: "operation-started", operationId });
const finished: PlanEvent = {
	type: "operation-finished",
	operationId: "test",
	conclusion: "failure",
	exitCode: 1,
	durationMs: 48210,
};

const runFinished: PlanEvent = { type: "run-finished", result: emptyResult };

const noContent = (): Answer => status(204);

/** What the warning that trips the breaker adds after the event's own reason. */
const DEGRADED = ". Events are not reaching the bot. Further operation events will be tried once each.";

/** The same warning when the event that trips the breaker is `run-finished`: no operation event can follow it. */
const DEGRADED_AT_THE_END = ". Events are not reaching the bot.";

/** The envelope a request carried, decoded through the contract's own schema. */
const envelopeOf = (request: SentRequest | undefined) =>
	Effect.gen(function* () {
		assert.isDefined(request?.body, "the request carried no body");
		return yield* Schema.decodeUnknownEffect(EventEnvelope)(JSON.parse(request?.body ?? ""));
	});

/** The remote layer wired to a fake bot and an issuer, with the log captured. */
const remoteHarness = (
	answers: ReadonlyArray<Answer>,
	options: { readonly planId?: string; readonly issuer?: Layer.Layer<OidcTokenIssuer> } = {},
) => {
	const sent: Array<SentRequest> = [];
	const audiences: Array<string | undefined> = [];
	const lines: Array<LogLine> = [];
	const layer = Reporter.layerRemote({ apiUrl: API_URL, planId: options.planId ?? "pln_1" }).pipe(
		Layer.provide(Layer.mergeAll(fakeBot(answers, sent), options.issuer ?? recordingIssuer(audiences))),
		Layer.provideMerge(captureLogger(lines)),
	);
	return { sent, audiences, lines, layer };
};

/**
 * Emits these events in order from the remote layer, each exit kept, with the
 * clock pinned at {@link T0} and then advanced far enough to settle every
 * retry wait and budget (they run on the `TestClock`).
 */
const emitAll = (
	events: ReadonlyArray<PlanEvent>,
	answers: ReadonlyArray<Answer>,
	options: { readonly planId?: string; readonly issuer?: Layer.Layer<OidcTokenIssuer> } = {},
) =>
	Effect.gen(function* () {
		const harness = remoteHarness(answers, options);
		yield* TestClock.setTime(T0);
		const fiber = yield* Effect.gen(function* () {
			const reporter = yield* Reporter;
			const exits = [];
			for (const event of events) {
				exits.push(yield* Effect.exit(reporter.emit(event)));
			}
			return exits;
		}).pipe(Effect.provide(harness.layer), Effect.forkChild);
		yield* TestClock.adjust("30 seconds");
		const exits = yield* Fiber.join(fiber);
		return { exits, ...harness };
	});

/** The one warning a failed delivery leaves, or a test failure when it left anything else. */
const warningOf = (lines: ReadonlyArray<LogLine>): string => {
	assert.strictEqual(lines.length, 1, `expected exactly one log line, got ${JSON.stringify(lines)}`);
	assert.strictEqual(lines[0]?.level, "Warn");
	return lines[0]?.message ?? "";
};

describe("Reporter.layerNoop", () => {
	it.effect("noop: emit succeeds and sends nothing", () =>
		Effect.gen(function* () {
			const lines: Array<LogLine> = [];
			const exit = yield* Effect.gen(function* () {
				const reporter = yield* Reporter;
				return yield* Effect.exit(reporter.emit(started()));
			}).pipe(Effect.provide(Reporter.layerNoop), Effect.provide(captureLogger(lines)));
			assert.strictEqual(exit._tag, "Success");
			assert.deepStrictEqual(lines, []);
		}),
	);
});

describe("Reporter.layerRemote", () => {
	it.effect("remote: posts the envelope with sequence 0, the plan id and the clock time", () =>
		Effect.gen(function* () {
			const { exits, sent, audiences, lines } = yield* emitAll([finished], [noContent()]);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 1);
			assert.strictEqual(sent[0]?.method, "POST");
			assert.strictEqual(sent[0]?.url, `${API_URL}/plans/pln_1/events`);
			assert.strictEqual(sent[0]?.headers.authorization, `Bearer ${ISSUED}`);
			assert.strictEqual(sent[0]?.headers["content-type"], "application/json");
			assert.deepStrictEqual(audiences, [API_URL]);
			const envelope = yield* envelopeOf(sent[0]);
			assert.strictEqual(envelope.$schema, EventIdentity.$id);
			assert.strictEqual(envelope.planId, "pln_1");
			assert.strictEqual(envelope.sequence, 0);
			assert.strictEqual(envelope.at, T0);
			assert.deepStrictEqual(envelope.event, finished);
			assert.deepStrictEqual(lines, []);
		}),
	);

	it.effect("remote: never follows a redirect, so the token stays with the host it was minted for", () =>
		Effect.gen(function* () {
			const { sent } = yield* emitAll([started()], [noContent()]);
			assert.strictEqual(sent[0]?.redirect, "manual");
		}),
	);

	it.effect("remote: a plan id is one path segment", () =>
		Effect.gen(function* () {
			const { sent } = yield* emitAll([started()], [noContent()], { planId: "a/b?c" });
			assert.strictEqual(sent[0]?.url, `${API_URL}/plans/a%2Fb%3Fc/events`);
			assert.strictEqual((yield* envelopeOf(sent[0])).planId, "a/b?c");
		}),
	);

	it.effect("remote: sequences increase by one per emit", () =>
		Effect.gen(function* () {
			const { sent } = yield* emitAll(
				[started("a"), started("b"), started("c")],
				[noContent(), noContent(), noContent()],
			);
			const envelopes = yield* Effect.forEach(sent, envelopeOf);
			assert.deepStrictEqual(
				envelopes.map((e) => e.sequence),
				[0, 1, 2],
			);
		}),
	);

	it.effect("remote: a sequence is consumed even when delivery fails", () =>
		Effect.gen(function* () {
			const { sent, lines } = yield* emitAll(
				[started("a"), started("b")],
				[status(500), status(500), status(500), noContent()],
			);
			const envelopes = yield* Effect.forEach(sent, envelopeOf);
			assert.deepStrictEqual(
				envelopes.map((e) => e.sequence),
				[0, 0, 0, 1],
			);
			assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: 500");
		}),
	);

	it.effect("remote: mints a token per attempt for the api-url audience", () =>
		Effect.gen(function* () {
			const { exits, sent, audiences } = yield* emitAll([started()], [status(503), noContent()]);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 2);
			assert.deepStrictEqual(audiences, [API_URL, API_URL]);
		}),
	);

	it.effect("remote: retries a transport failure and a 429, then delivers without a warning", () =>
		Effect.gen(function* () {
			const { sent, lines } = yield* emitAll([started()], [{ kind: "transport" }, status(429), noContent()]);
			assert.strictEqual(sent.length, 3);
			assert.deepStrictEqual(lines, []);
		}),
	);

	it.effect("remote: waits one second between attempts and gives up after three", () =>
		Effect.gen(function* () {
			const harness = remoteHarness([status(503), status(503), status(503), noContent()]);
			const { sent, lines } = harness;
			const fiber = yield* Effect.gen(function* () {
				return yield* (yield* Reporter).emit(started());
			}).pipe(Effect.provide(harness.layer), Effect.forkChild);
			yield* TestClock.adjust("0 millis");
			assert.strictEqual(sent.length, 1);
			yield* TestClock.adjust("999 millis");
			assert.strictEqual(sent.length, 1);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("999 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 3);
			yield* Fiber.join(fiber);
			assert.strictEqual(sent.length, 3);
			assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: 503");
		}),
	);

	it.effect("remote: retries every 5xx, a 501 included, and does not retry a 408", () =>
		Effect.gen(function* () {
			// Core's transient set stops at 500, 502, 503 and 504 and adds 408; the rule here is any 5xx, and not 408.
			const retried = yield* emitAll([started()], [status(501), status(599), noContent()]);
			assert.strictEqual(retried.sent.length, 3);
			assert.deepStrictEqual(retried.lines, []);
			const refused = yield* emitAll([started()], [status(408), noContent()]);
			assert.strictEqual(refused.sent.length, 1);
			assert.strictEqual(warningOf(refused.lines), "Event not delivered [operation-started #0]: 408");
		}),
	);

	it.effect("remote: a refused event becomes one warning and emit still succeeds", () =>
		Effect.gen(function* () {
			const { exits, sent, lines } = yield* emitAll([started()], [status(403, "secret reason"), noContent()]);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 1);
			const warning = warningOf(lines);
			assert.strictEqual(warning, "Event not delivered [operation-started #0]: 403");
			assert.notInclude(warning, "secret");
		}),
	);

	it.effect("remote: a redirect is a refusal with its status, and is not followed or retried", () =>
		Effect.gen(function* () {
			const { exits, sent, lines } = yield* emitAll([started()], [status(302), noContent()]);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 1);
			assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: 302");
		}),
	);

	it.effect("remote: a transport failure that persists is transport, without its cause", () =>
		Effect.gen(function* () {
			const { exits, sent, lines } = yield* emitAll(
				[started()],
				[{ kind: "transport" }, { kind: "transport" }, { kind: "transport" }],
			);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 3);
			const warning = warningOf(lines);
			assert.strictEqual(warning, `Event not delivered [operation-started #0]: transport${DEGRADED}`);
			assert.notInclude(warning, ISSUED);
		}),
	);

	it.effect("remote: no OIDC token is oidc, nothing is sent, and the issuer's text is not logged", () =>
		Effect.gen(function* () {
			const { exits, sent, lines } = yield* emitAll([started()], [noContent()], {
				issuer: OidcTokenIssuer.layerTest({
					token: () =>
						Effect.fail(
							new OidcTokenError({
								reason: "unavailable",
								detail: `no token for ${ISSUED}`,
								cause: new Error(ISSUED),
							}),
						),
				}),
			});
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 0);
			assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: oidc");
		}),
	);

	// A plan request retries a token request that a 5xx or no answer failed; an
	// event does not, and a token failure is no sign the bot has stopped answering.
	for (const [label, failure] of [
		["unreachable", new OidcTokenError({ reason: "unreachable" })],
		["refused with 503", new OidcTokenError({ reason: "refused", status: 503 })],
		["refused with 429", new OidcTokenError({ reason: "refused", status: 429 })],
	] as const) {
		it.effect(`remote: a token request that is ${label} is not retried, and does not trip the breaker`, () =>
			Effect.gen(function* () {
				const calls = { count: 0 };
				const { exits, sent, lines } = yield* emitAll([started()], [noContent()], {
					issuer: OidcTokenIssuer.layerTest({
						token: () =>
							Effect.suspend(() => {
								calls.count += 1;
								return Effect.fail(failure);
							}),
					}),
				});
				assert.strictEqual(exits[0]?._tag, "Success");
				assert.strictEqual(calls.count, 1);
				assert.strictEqual(sent.length, 0);
				assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: oidc");
			}),
		);
	}

	it.effect("remote: a hung bot costs at most 10 seconds", () =>
		Effect.gen(function* () {
			const harness = remoteHarness([{ kind: "never" }]);
			const fiber = yield* Effect.gen(function* () {
				return yield* Effect.exit((yield* Reporter).emit(started()));
			}).pipe(Effect.provide(harness.layer), Effect.forkChild);
			yield* TestClock.adjust("9 seconds");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 second");
			assert.strictEqual((yield* Fiber.join(fiber))._tag, "Success");
			assert.strictEqual(warningOf(harness.lines), `Event not delivered [operation-started #0]: timeout${DEGRADED}`);
		}),
	);

	it.effect("remote: the budget covers the retries as a whole", () =>
		Effect.gen(function* () {
			const harness = remoteHarness([status(503), status(503), { kind: "never" }]);
			const fiber = yield* Effect.gen(function* () {
				return yield* Effect.exit((yield* Reporter).emit(started()));
			}).pipe(Effect.provide(harness.layer), Effect.forkChild);
			yield* TestClock.adjust("9 seconds");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 second");
			yield* Fiber.join(fiber);
			assert.strictEqual(harness.sent.length, 3);
			assert.strictEqual(warningOf(harness.lines), `Event not delivered [operation-started #0]: timeout${DEGRADED}`);
		}),
	);

	it.effect("remote: a defect in the client does not escape emit", () =>
		Effect.gen(function* () {
			const { exits, sent, lines } = yield* emitAll([started()], [{ kind: "defect" }]);
			assert.strictEqual(exits[0]?._tag, "Success");
			assert.strictEqual(sent.length, 1);
			const warning = warningOf(lines);
			assert.strictEqual(warning, "Event not delivered [operation-started #0]: transport");
			assert.notInclude(warning, ISSUED);
		}),
	);

	it.effect("remote: an event the contract cannot encode is a warning, and sends nothing", () =>
		Effect.gen(function* () {
			const { exits, sent, audiences, lines } = yield* emitAll(
				[{ ...finished, durationMs: Number.NaN }, started()],
				[noContent()],
			);
			assert.deepStrictEqual(
				exits.map((e) => e._tag),
				["Success", "Success"],
			);
			assert.strictEqual(sent.length, 1);
			assert.strictEqual(audiences.length, 1);
			assert.strictEqual(warningOf(lines), "Event not delivered [operation-finished #0]: transport");
			assert.strictEqual((yield* envelopeOf(sent[0])).sequence, 1);
		}),
	);

	for (const planId of [".", ".."]) {
		it.effect(`remote: a plan id of "${planId}" is a warning, with no token minted and no request sent`, () =>
			Effect.gen(function* () {
				const { exits, sent, audiences, lines } = yield* emitAll([started()], [noContent()], { planId });
				assert.strictEqual(exits[0]?._tag, "Success");
				assert.strictEqual(sent.length, 0);
				assert.strictEqual(audiences.length, 0);
				assert.strictEqual(warningOf(lines), "Event not delivered [operation-started #0]: transport");
			}),
		);
	}
});

describe("Reporter.layerRemote: the breaker", () => {
	/** Emits these events in order from a fresh remote layer, forked, so a test can step the clock. */
	const forkEmits = (events: ReadonlyArray<PlanEvent>, answers: ReadonlyArray<Answer>) =>
		Effect.gen(function* () {
			const harness = remoteHarness(answers);
			const fiber = yield* Effect.gen(function* () {
				const reporter = yield* Reporter;
				for (const event of events) {
					yield* reporter.emit(event);
				}
			}).pipe(Effect.provide(harness.layer), Effect.forkChild);
			return { fiber, ...harness };
		});

	const levels = (lines: ReadonlyArray<LogLine>) => lines.map((line) => line.level);

	it.effect("breaker: three events to a hung bot cost 10 + 2 + 2 seconds and warn once", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[started("a"), finished, started("b")],
				[{ kind: "never" }, { kind: "never" }, { kind: "never" }],
			);
			yield* TestClock.adjust("9999 millis");
			assert.strictEqual(sent.length, 1);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("1999 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 3);
			yield* TestClock.adjust("1999 millis");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 millis");
			yield* Fiber.join(fiber);
			assert.deepStrictEqual(levels(lines), ["Warn", "Info", "Info"]);
			assert.deepStrictEqual(
				lines.map((line) => line.message),
				[
					`Event not delivered [operation-started #0]: timeout${DEGRADED}`,
					"Event not delivered [operation-finished #1]: timeout",
					"Event not delivered [operation-started #2]: timeout",
				],
			);
		}),
	);

	it.effect("breaker: while degraded an operation event gets one attempt, even on a transient status", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[started("a"), started("b")],
				[{ kind: "transport" }, { kind: "transport" }, { kind: "transport" }, status(503), noContent()],
			);
			yield* TestClock.adjust("30 seconds");
			yield* Fiber.join(fiber);
			assert.strictEqual(sent.length, 4);
			assert.deepStrictEqual(levels(lines), ["Warn", "Info"]);
			assert.strictEqual(lines[1]?.message, "Event not delivered [operation-started #1]: 503");
		}),
	);

	it.effect("breaker: a delivered event clears it, so the next failure has the full budget and warns again", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[started("a"), started("b"), started("c")],
				[{ kind: "never" }, noContent(), { kind: "transport" }, { kind: "transport" }, { kind: "transport" }],
			);
			yield* TestClock.adjust("30 seconds");
			yield* Fiber.join(fiber);
			assert.strictEqual(sent.length, 5);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[
					`Warn Event not delivered [operation-started #0]: timeout${DEGRADED}`,
					`Warn Event not delivered [operation-started #2]: transport${DEGRADED}`,
				],
			);
		}),
	);

	it.effect("breaker: run-finished keeps three attempts and the 10-second budget while degraded", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[started("a"), runFinished],
				[{ kind: "never" }, status(503), status(503), { kind: "never" }],
			);
			yield* TestClock.adjust("10 seconds");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("2 seconds");
			assert.strictEqual(sent.length, 4);
			yield* TestClock.adjust("7999 millis");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 millis");
			yield* Fiber.join(fiber);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[
					`Warn Event not delivered [operation-started #0]: timeout${DEGRADED}`,
					"Warn Event not delivered [run-finished #1]: timeout",
				],
			);
		}),
	);

	it.effect("breaker: a run-finished that fails while degraded warns; only operation events are quietened", () =>
		Effect.gen(function* () {
			const { fiber, lines } = yield* forkEmits(
				[started("a"), started("b"), runFinished],
				[{ kind: "never" }, status(503), status(503), status(503), status(503)],
			);
			yield* TestClock.adjust("30 seconds");
			yield* Fiber.join(fiber);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[
					`Warn Event not delivered [operation-started #0]: timeout${DEGRADED}`,
					"Info Event not delivered [operation-started #1]: 503",
					"Warn Event not delivered [run-finished #2]: 503",
				],
			);
		}),
	);

	it.effect("breaker: a run-finished that trips it says so without promising more operation events", () =>
		Effect.gen(function* () {
			const { fiber, lines } = yield* forkEmits([runFinished], [{ kind: "never" }]);
			yield* TestClock.adjust("30 seconds");
			yield* Fiber.join(fiber);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[`Warn Event not delivered [run-finished #0]: timeout${DEGRADED_AT_THE_END}`],
			);
		}),
	);

	it.effect("breaker: an answer from the bot does not trip it, a refusal or a 5xx after three attempts alike", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[started("a"), started("b"), started("c")],
				[status(500), status(500), status(500), status(403), { kind: "never" }],
			);
			// Two seconds of retry waits for "a", then "c" still has its full budget.
			yield* TestClock.adjust("11999 millis");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 millis");
			yield* Fiber.join(fiber);
			assert.strictEqual(sent.length, 5);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[
					"Warn Event not delivered [operation-started #0]: 500",
					"Warn Event not delivered [operation-started #1]: 403",
					`Warn Event not delivered [operation-started #2]: timeout${DEGRADED}`,
				],
			);
		}),
	);

	it.effect("breaker: an event that never reached the network does not trip it", () =>
		Effect.gen(function* () {
			const { fiber, sent, lines } = yield* forkEmits(
				[{ ...finished, durationMs: Number.NaN }, started("b")],
				[{ kind: "never" }],
			);
			yield* TestClock.adjust("9999 millis");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 millis");
			yield* Fiber.join(fiber);
			assert.strictEqual(sent.length, 1);
			assert.deepStrictEqual(
				lines.map((line) => `${line.level} ${line.message}`),
				[
					"Warn Event not delivered [operation-finished #0]: transport",
					`Warn Event not delivered [operation-started #1]: timeout${DEGRADED}`,
				],
			);
		}),
	);
});

describe("reporterRecordingLayer", () => {
	it.effect("records events in order, only when asked to emit", () =>
		Effect.gen(function* () {
			const events: Array<PlanEvent> = [];
			const layer = reporterRecordingLayer(events);
			yield* Effect.gen(function* () {
				yield* Reporter;
			}).pipe(Effect.provide(layer));
			assert.deepStrictEqual(events, []);
			yield* Effect.gen(function* () {
				const reporter = yield* Reporter;
				yield* reporter.emit(started("a"));
				yield* reporter.emit(finished);
			}).pipe(Effect.provide(layer));
			assert.deepStrictEqual(events, [started("a"), finished]);
		}),
	);
});
