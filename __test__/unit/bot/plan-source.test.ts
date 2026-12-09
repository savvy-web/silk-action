import { assert, describe, it } from "@effect/vitest";
import { OidcTokenError, OidcTokenIssuer } from "@effected/github-actions";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { PlanSource, PlanSourceError } from "../../../src/bot/plan-source.js";
import { PlanIdentity } from "../../../src/contract/identity.js";
import { Plan, decodePlan } from "../../../src/contract/plan.js";
import type { Answer, SentRequest } from "../../utils/bot.js";
import { ISSUED, fakeBot, okJson, recordingIssuer, status } from "../../utils/bot.js";
import { planSourceLayer } from "../../utils/doubles.js";

/**
 * `PlanSource`, spec sections 6.4, 7.2, 7.5 and 10: the inline layer decodes,
 * the remote layer fetches with a fresh OIDC token per attempt, retries what
 * is transient, and turns every failure into a reason whose detail is a status
 * or an issuer literal and never text from the far side.
 */

const API_URL = "https://bot.example/api";

const planJson = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
	$schema: PlanIdentity.$id,
	id: "pln_1",
	operations: [{ kind: "run", id: "test", name: "Tests", command: "pnpm test" }],
	...fields,
});

const ok = (body: unknown = planJson()): Answer => okJson(body);

/**
 * Resolves a plan from the remote layer over a fake bot, and hands back the
 * exit beside what the doubles recorded. Retry waits run on the `TestClock`,
 * which this advances until the resolve settles.
 */
const resolveRemote = (answers: ReadonlyArray<Answer>, options: { readonly planId?: string } = {}) =>
	Effect.gen(function* () {
		const sent: Array<SentRequest> = [];
		const audiences: Array<string | undefined> = [];
		const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: options.planId ?? "pln_1" }).pipe(
			Layer.provide(Layer.mergeAll(fakeBot(answers, sent), recordingIssuer(audiences))),
		);
		const fiber = yield* Effect.gen(function* () {
			const source = yield* PlanSource;
			return yield* source.resolve;
		}).pipe(Effect.exit, Effect.provide(layer), Effect.forkChild);
		yield* TestClock.adjust("10 seconds");
		const exit = yield* Fiber.join(fiber);
		return { exit, sent, audiences };
	});

/** The failure of an exit, or a test failure when it did not fail. */
const failureOf = (exit: { readonly _tag: string }): PlanSourceError => {
	const found = exit as { readonly _tag: string; readonly cause?: { readonly reasons: ReadonlyArray<unknown> } };
	const reason = found.cause?.reasons.find((r) => (r as { _tag: string })._tag === "Fail") as
		| { readonly error: unknown }
		| undefined;
	assert.instanceOf(reason?.error, PlanSourceError, `expected a PlanSourceError failure, got ${exit._tag}`);
	return reason?.error as PlanSourceError;
};

const resolveInline = (json: string) =>
	Effect.gen(function* () {
		const source = yield* PlanSource;
		return yield* source.resolve;
	}).pipe(Effect.provide(PlanSource.layerInline(json)));

describe("PlanSource.layerInline", () => {
	it.effect("inline: decodes a valid plan", () =>
		Effect.gen(function* () {
			const plan = yield* resolveInline(JSON.stringify(planJson()));
			assert.instanceOf(plan, Plan);
			assert.strictEqual(plan.id, "pln_1");
		}),
	);

	it.effect("inline: invalid JSON and a rule violation are both malformed", () =>
		Effect.gen(function* () {
			const notJson = yield* Effect.flip(resolveInline("{ not json"));
			assert.strictEqual(notJson.reason, "malformed");
			const violation = yield* Effect.flip(resolveInline(JSON.stringify(planJson({ extra: true }))));
			assert.strictEqual(violation.reason, "malformed");
			assert.isUndefined(violation.detail);
		}),
	);

	it.effect("inline: a plan with an unknown $schema is unsupported-version, naming the document this build reads", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				resolveInline(JSON.stringify(planJson({ $schema: "https://example.test/silk-plan/2.0.0.json" }))),
			);
			assert.strictEqual(error.reason, "unsupported-version");
			assert.include(error.message, PlanIdentity.$id);
			// There may be no bot: an inline plan has none.
			assert.notInclude(error.message, "bot");
			assert.notInclude(error.message, "example.test");
		}),
	);

	it.effect("inline: a rule violation names the failing path and never the value", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				resolveInline(
					JSON.stringify(
						planJson({ operations: [{ kind: "run", id: "t", name: "T", command: "c", timeoutSeconds: 4.25 }] }),
					),
				),
			);
			assert.strictEqual(error.reason, "malformed");
			assert.strictEqual(error.message, "The plan is not valid at operations.0.timeoutSeconds.");
			assert.notInclude(error.message, "4.25");
		}),
	);

	it.effect("inline: a key the contract does not define is never echoed", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(resolveInline(JSON.stringify(planJson({ "::error::evil": 1 }))));
			assert.strictEqual(error.reason, "malformed");
			assert.notInclude(error.message, "evil");
			assert.include(error.message, "(other key)");
		}),
	);
});

describe("PlanSource.layerRemote", () => {
	it.effect("remote: sends the bearer token, the version header and the path", () =>
		Effect.gen(function* () {
			const { exit, sent, audiences } = yield* resolveRemote([ok()]);
			assert.strictEqual(exit._tag, "Success");
			assert.strictEqual(sent.length, 1);
			assert.strictEqual(sent[0]?.url, `${API_URL}/plans/pln_1`);
			assert.strictEqual(sent[0]?.headers["silk-plan-version"], "1.0");
			assert.strictEqual(sent[0]?.headers.authorization, `Bearer ${ISSUED}`);
			assert.strictEqual(sent[0]?.headers.accept, "application/json");
			assert.deepStrictEqual(audiences, [API_URL]);
		}),
	);

	it.effect("remote: never follows a redirect, so the token stays with the host it was minted for", () =>
		Effect.gen(function* () {
			const { sent } = yield* resolveRemote([ok()]);
			assert.strictEqual(sent[0]?.redirect, "manual");
		}),
	);

	it.effect("remote: a plan id is one path segment", () =>
		Effect.gen(function* () {
			const { sent } = yield* resolveRemote([ok(planJson({ id: "a/b?c" }))], { planId: "a/b?c" });
			assert.strictEqual(sent[0]?.url, `${API_URL}/plans/a%2Fb%3Fc`);
		}),
	);

	for (const planId of [".", ".."]) {
		it.effect(`remote: a plan id of "${planId}" is not-found, with no token minted and no request sent`, () =>
			Effect.gen(function* () {
				const { exit, sent, audiences } = yield* resolveRemote([ok(planJson({ id: planId }))], { planId });
				assert.strictEqual(failureOf(exit).reason, "not-found");
				assert.strictEqual(sent.length, 0);
				assert.strictEqual(audiences.length, 0);
			}),
		);
	}

	it.effect("remote: an id that spells a dot segment in percent-encoding stays one literal segment", () =>
		Effect.gen(function* () {
			const { exit, sent } = yield* resolveRemote([ok(planJson({ id: "%2e%2e" }))], { planId: "%2e%2e" });
			assert.strictEqual(exit._tag, "Success");
			assert.strictEqual(sent[0]?.url, `${API_URL}/plans/%252e%252e`);
			assert.strictEqual(new URL(sent[0]?.url ?? "").pathname, "/api/plans/%252e%252e");
		}),
	);

	it.effect("remote: mints a new token for each attempt", () =>
		Effect.gen(function* () {
			const { exit, sent, audiences } = yield* resolveRemote([status(503), ok()]);
			assert.strictEqual(exit._tag, "Success");
			assert.strictEqual(sent.length, 2);
			assert.strictEqual(audiences.length, 2);
		}),
	);

	it.effect("remote: retries a transport failure and a 429", () =>
		Effect.gen(function* () {
			const { exit, sent } = yield* resolveRemote([{ kind: "transport" }, status(429), ok()]);
			assert.strictEqual(exit._tag, "Success");
			assert.strictEqual(sent.length, 3);
		}),
	);

	it.effect("remote: waits one second, then two, between attempts", () =>
		Effect.gen(function* () {
			const sent: Array<SentRequest> = [];
			const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: "pln_1" }).pipe(
				Layer.provide(Layer.mergeAll(fakeBot([status(503), status(503), ok()], sent), recordingIssuer([]))),
			);
			const fiber = yield* Effect.gen(function* () {
				const source = yield* PlanSource;
				return yield* source.resolve;
			}).pipe(Effect.provide(layer), Effect.forkChild);
			yield* TestClock.adjust("0 millis");
			assert.strictEqual(sent.length, 1);
			yield* TestClock.adjust("999 millis");
			assert.strictEqual(sent.length, 1);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("1999 millis");
			assert.strictEqual(sent.length, 2);
			yield* TestClock.adjust("1 millis");
			assert.strictEqual(sent.length, 3);
			yield* Fiber.join(fiber);
		}),
	);

	it.effect("remote: gives up after three attempts", () =>
		Effect.gen(function* () {
			const { exit, sent } = yield* resolveRemote([status(503), status(503), status(503), ok()]);
			const error = failureOf(exit);
			assert.strictEqual(error.reason, "refused");
			assert.strictEqual(error.detail, "503");
			assert.strictEqual(sent.length, 3);
		}),
	);

	it.effect("remote: a transport failure that persists is transport, without its cause", () =>
		Effect.gen(function* () {
			const { exit, sent } = yield* resolveRemote([
				{ kind: "transport" },
				{ kind: "transport" },
				{ kind: "transport" },
			]);
			const error = failureOf(exit);
			assert.strictEqual(error.reason, "transport");
			assert.isUndefined(error.detail);
			assert.strictEqual(sent.length, 3);
			assert.notInclude(String(error), ISSUED);
			assert.notInclude(JSON.stringify(error), ISSUED);
		}),
	);

	for (const [code, reason] of [
		[401, "refused"],
		[403, "refused"],
		[404, "not-found"],
		[409, "unsupported-version"],
		[302, "refused"],
		[418, "refused"],
	] as const) {
		it.effect(`remote: ${code} is ${reason} and is not retried`, () =>
			Effect.gen(function* () {
				const { exit, sent } = yield* resolveRemote([status(code), ok()]);
				const error = failureOf(exit);
				assert.strictEqual(error.reason, reason);
				assert.strictEqual(sent.length, 1);
				if (reason === "refused") {
					assert.strictEqual(error.detail, String(code));
				}
			}),
		);
	}

	it.effect("remote: a plan with an unknown $schema is unsupported-version, with the update message", () =>
		Effect.gen(function* () {
			const { exit } = yield* resolveRemote([ok(planJson({ $schema: "https://example.test/silk-plan/2.0.0.json" }))]);
			const error = failureOf(exit);
			assert.strictEqual(error.reason, "unsupported-version");
			assert.include(error.message, PlanIdentity.$id);
			assert.include(error.message, "Update the action");
		}),
	);

	it.effect("remote: a body that is not a plan is malformed", () =>
		Effect.gen(function* () {
			for (const answer of [
				ok({ nope: true }),
				ok(planJson({ extra: 1 })),
				ok("a string"),
				status(200, "{ not json"),
			]) {
				const { exit, sent } = yield* resolveRemote([answer]);
				assert.strictEqual(failureOf(exit).reason, "malformed");
				assert.strictEqual(sent.length, 1);
			}
		}),
	);

	it.effect("remote: a plan with another id is id-mismatch", () =>
		Effect.gen(function* () {
			const { exit } = yield* resolveRemote([ok(planJson({ id: "pln_other" }))]);
			const error = failureOf(exit);
			assert.strictEqual(error.reason, "id-mismatch");
			assert.notInclude(error.message, "pln_other");
		}),
	);

	it.effect("remote: no OIDC token is oidc, and nothing is sent", () =>
		Effect.gen(function* () {
			const sent: Array<SentRequest> = [];
			const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: "pln_1" }).pipe(
				Layer.provide(
					Layer.mergeAll(
						fakeBot([ok()], sent),
						OidcTokenIssuer.layerTest({
							token: () =>
								Effect.fail(
									new OidcTokenError({
										reason: "unavailable",
										detail: `no token for ${ISSUED}`,
										cause: new Error(ISSUED),
									}),
								),
						}),
					),
				),
			);
			const error = yield* Effect.gen(function* () {
				const source = yield* PlanSource;
				return yield* source.resolve;
			}).pipe(Effect.flip, Effect.provide(layer));
			assert.strictEqual(error.reason, "oidc");
			assert.strictEqual(error.detail, "unavailable");
			assert.strictEqual(sent.length, 0);
			assert.notInclude(String(error), ISSUED);
		}),
	);

	/** An issuer answering from a queue of outcomes, counting its calls. */
	const queuedIssuer = (outcomes: ReadonlyArray<"unavailable" | "requestFailed" | "ok">, calls: { count: number }) =>
		OidcTokenIssuer.layerTest({
			token: () =>
				Effect.suspend(() => {
					const outcome = outcomes[calls.count] ?? "ok";
					calls.count += 1;
					return outcome === "ok"
						? Effect.succeed(Redacted.make(ISSUED))
						: Effect.fail(new OidcTokenError({ reason: outcome }));
				}),
		});

	const resolveWithIssuer = (issuer: Layer.Layer<OidcTokenIssuer>, answers: ReadonlyArray<Answer>) =>
		Effect.gen(function* () {
			const sent: Array<SentRequest> = [];
			const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: "pln_1" }).pipe(
				Layer.provide(Layer.mergeAll(fakeBot(answers, sent), issuer)),
			);
			const fiber = yield* Effect.gen(function* () {
				return yield* (yield* PlanSource).resolve;
			}).pipe(Effect.exit, Effect.provide(layer), Effect.forkChild);
			yield* TestClock.adjust("10 seconds");
			return { exit: yield* Fiber.join(fiber), sent };
		});

	it.effect("remote: a token request that failed is retried", () =>
		Effect.gen(function* () {
			const calls = { count: 0 };
			const { exit, sent } = yield* resolveWithIssuer(queuedIssuer(["requestFailed", "requestFailed"], calls), [ok()]);
			assert.strictEqual(exit._tag, "Success");
			assert.strictEqual(calls.count, 3);
			assert.strictEqual(sent.length, 1);
		}),
	);

	it.effect("remote: a token request that keeps failing is oidc, without the permission hint", () =>
		Effect.gen(function* () {
			const calls = { count: 0 };
			const { exit, sent } = yield* resolveWithIssuer(
				queuedIssuer(["requestFailed", "requestFailed", "requestFailed"], calls),
				[ok()],
			);
			const error = failureOf(exit);
			assert.strictEqual(error.reason, "oidc");
			assert.strictEqual(error.detail, "requestFailed");
			assert.strictEqual(calls.count, 3);
			assert.strictEqual(sent.length, 0);
			assert.notInclude(error.message, "id-token: write");
		}),
	);

	it.effect("remote: no token-service variables is oidc at once, with the permission hint", () =>
		Effect.gen(function* () {
			const calls = { count: 0 };
			const { exit } = yield* resolveWithIssuer(queuedIssuer(["unavailable"], calls), [ok()]);
			const error = failureOf(exit);
			assert.strictEqual(error.detail, "unavailable");
			assert.strictEqual(calls.count, 1);
			assert.include(error.message, '"permissions: id-token: write"');
		}),
	);

	it.effect("remote: a hung bot is timeout after 30 seconds", () =>
		Effect.gen(function* () {
			const sent: Array<SentRequest> = [];
			const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: "pln_1" }).pipe(
				Layer.provide(Layer.mergeAll(fakeBot([{ kind: "never" }], sent), recordingIssuer([]))),
			);
			const fiber = yield* Effect.gen(function* () {
				const source = yield* PlanSource;
				return yield* source.resolve;
			}).pipe(Effect.exit, Effect.provide(layer), Effect.forkChild);
			yield* TestClock.adjust("29 seconds");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 second");
			const exit = yield* Fiber.join(fiber);
			assert.strictEqual(failureOf(exit).reason, "timeout");
		}),
	);

	it.effect("remote: the timeout covers the retries as a whole", () =>
		Effect.gen(function* () {
			const sent: Array<SentRequest> = [];
			// Every attempt answers 503, but the waits are cut short by the bound only
			// if it spans them: a bot that hangs on the last attempt is the proof.
			const layer = PlanSource.layerRemote({ apiUrl: API_URL, planId: "pln_1" }).pipe(
				Layer.provide(
					Layer.mergeAll(fakeBot([status(503), status(503), { kind: "never" }], sent), recordingIssuer([])),
				),
			);
			const fiber = yield* Effect.gen(function* () {
				const source = yield* PlanSource;
				return yield* source.resolve;
			}).pipe(Effect.exit, Effect.provide(layer), Effect.forkChild);
			yield* TestClock.adjust("29 seconds");
			assert.isUndefined(fiber.pollUnsafe());
			yield* TestClock.adjust("1 second");
			assert.strictEqual(failureOf(yield* Fiber.join(fiber)).reason, "timeout");
			assert.strictEqual(sent.length, 3);
		}),
	);

	it.effect("remote: an error never carries the response body", () =>
		Effect.gen(function* () {
			const { exit } = yield* resolveRemote([status(403, "secret")]);
			const error = failureOf(exit);
			assert.notInclude(String(error), "secret");
			assert.notInclude(error.message, "secret");
			assert.notInclude(JSON.stringify(error), "secret");
			const malformed = failureOf((yield* resolveRemote([status(200, "secret")])).exit);
			assert.notInclude(String(malformed), "secret");
			assert.notInclude(JSON.stringify(malformed), "secret");
		}),
	);
});

describe("planSourceLayer", () => {
	it.effect("answers with a plan, or fails with an error", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(planJson());
			const resolved = yield* Effect.gen(function* () {
				return yield* (yield* PlanSource).resolve;
			}).pipe(Effect.provide(planSourceLayer(plan)));
			assert.strictEqual(resolved, plan);
			const error = new PlanSourceError({ reason: "timeout" });
			const failed = yield* Effect.gen(function* () {
				return yield* (yield* PlanSource).resolve;
			}).pipe(Effect.flip, Effect.provide(planSourceLayer(error)));
			assert.strictEqual(failed, error);
		}),
	);
});
