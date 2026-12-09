import { assert, describe, it } from "@effect/vitest";
import {
	Checkout,
	CheckoutAuthError,
	CheckoutCommitMismatchError,
	CheckoutPathError,
	CheckoutRef,
	CheckoutRefNotFoundError,
	CheckoutResult,
} from "@effected/github-actions";
import { Effect, Option, Redacted } from "effect";
import { PlanCheckout } from "../../../src/contract/plan.js";
import { runCheckout, toCheckoutOptions, toCheckoutStepError } from "../../../src/steps/checkout.js";

const sha = "0123456789abcdef0123456789abcdef01234567";
const secret = "ghs_this-is-the-token-value";
const token = Redacted.make(secret);

const spec = new PlanCheckout({ ref: "refs/pull/128/head", sha });

/** What the kit answers when the checkout lands on the plan's commit. */
const landed = new CheckoutResult({
	ref: spec.ref,
	commit: spec.sha,
	path: ".",
	repository: { owner: "o", name: "r" },
});

describe("toCheckoutOptions", () => {
	it("pins the ref to the plan's sha", () => {
		const options = toCheckoutOptions(spec, token);
		assert.deepStrictEqual(options.ref, CheckoutRef.cases.Ref.make({ ref: "refs/pull/128/head", commit: sha }));
	});

	it("leaves no credentials behind", () => {
		assert.strictEqual(toCheckoutOptions(spec, token).credentials, "none");
	});

	it("defaults the depth to 1, maps 0 to full and passes others through", () => {
		assert.strictEqual(toCheckoutOptions(spec, token).depth, 1);
		assert.strictEqual(toCheckoutOptions(new PlanCheckout({ ...spec, depth: 0 }), token).depth, "full");
		assert.strictEqual(toCheckoutOptions(new PlanCheckout({ ...spec, depth: 50 }), token).depth, 50);
	});

	it("authenticates with the token and sets nothing else", () => {
		const options = toCheckoutOptions(spec, token);
		assert.deepStrictEqual(Object.keys(options).sort(), ["auth", "credentials", "depth", "ref"]);
		assert.strictEqual(options.auth._tag, "Token");
		const sameToken = Redacted.makeEquivalence((a: string, b: string) => a === b);
		assert.isTrue(options.auth._tag === "Token" && sameToken(options.auth.token, token));
		assert.isFalse(options.auth._tag === "Token" && sameToken(options.auth.token, Redacted.make("another")));
	});
});

describe("toCheckoutStepError", () => {
	for (const [tag, reason] of [
		["CheckoutRefNotFoundError", "ref-not-found"],
		["CheckoutCommitMismatchError", "commit-mismatch"],
		["CheckoutAuthError", "auth"],
		["GitCommandError", "git"],
		["SomethingNew", "git"],
		["toString", "git"],
	] as const) {
		it(`maps ${tag} to ${reason}`, () => {
			assert.strictEqual(toCheckoutStepError({ _tag: tag, message: "m" }).reason, reason);
		});
	}

	it("passes the kit error's own message through", () => {
		const error = new CheckoutRefNotFoundError({ ref: spec.ref });
		assert.strictEqual(toCheckoutStepError(error).message, error.message);
	});

	it("still answers for a value that is not a tagged error", () => {
		const mapped = toCheckoutStepError("boom");
		assert.strictEqual(mapped.reason, "git");
		assert.isString(mapped.message);
	});
});

describe("runCheckout", () => {
	it.effect("checks out the plan's ref and answers the kit's ref and commit", () =>
		Effect.gen(function* () {
			const recording = Checkout.recording(landed);
			const result = yield* runCheckout(spec, Option.some(token)).pipe(Effect.provide(recording.layer));
			assert.deepStrictEqual(result, { ref: spec.ref, sha: spec.sha });
			const calls = recording.checkouts();
			assert.strictEqual(calls.length, 1);
			const expected = toCheckoutOptions(spec, token);
			assert.deepStrictEqual(calls[0]?.ref, expected.ref);
			assert.strictEqual(calls[0]?.credentials, expected.credentials);
			assert.strictEqual(calls[0]?.depth, expected.depth);
		}),
	);

	it.effect("an empty token fails no-token without calling the kit", () =>
		Effect.gen(function* () {
			const recording = Checkout.recording(landed);
			const error = yield* runCheckout(spec, Option.none()).pipe(Effect.provide(recording.layer), Effect.flip);
			assert.strictEqual(error._tag, "CheckoutStepError");
			assert.strictEqual(error.reason, "no-token");
			assert.strictEqual(error.message, "The `token` input is empty, so the checkout has no credentials.");
			assert.strictEqual(recording.checkouts().length, 0);
		}),
	);

	it.effect("a kit failure is mapped", () =>
		Effect.gen(function* () {
			const kitError = new CheckoutRefNotFoundError({ ref: spec.ref });
			const error = yield* runCheckout(spec, Option.some(token)).pipe(
				Effect.provide(Checkout.layerTest({ checkout: () => Effect.fail(kitError) })),
				Effect.flip,
			);
			assert.strictEqual(error.reason, "ref-not-found");
			assert.strictEqual(error.message, kitError.message);
		}),
	);

	it.effect("a kit failure outside the named three is a git failure", () =>
		Effect.gen(function* () {
			const error = yield* runCheckout(spec, Option.some(token)).pipe(
				Effect.provide(
					Checkout.layerTest({ checkout: () => Effect.fail(new CheckoutPathError({ path: "..", workspace: "/w" })) }),
				),
				Effect.flip,
			);
			assert.strictEqual(error.reason, "git");
		}),
	);

	it.effect("a commit other than the plan's is commit-mismatch", () =>
		Effect.gen(function* () {
			const elsewhere = "0".repeat(40);
			const recording = Checkout.recording(new CheckoutResult({ ...landed, commit: elsewhere }));
			const error = yield* runCheckout(spec, Option.some(token)).pipe(Effect.provide(recording.layer), Effect.flip);
			assert.strictEqual(error.reason, "commit-mismatch");
			assert.strictEqual(error.message, `The checkout landed on ${elsewhere}, not the plan's ${sha}.`);
		}),
	);

	it.effect("the token is not in the error", () =>
		Effect.gen(function* () {
			const failures = [
				runCheckout(spec, Option.none()).pipe(Effect.provide(Checkout.recording(landed).layer)),
				runCheckout(spec, Option.some(token)).pipe(
					Effect.provide(Checkout.recording(new CheckoutResult({ ...landed, commit: "0".repeat(40) })).layer),
				),
				...[
					new CheckoutRefNotFoundError({ ref: spec.ref }),
					new CheckoutCommitMismatchError({ ref: spec.ref, expected: sha }),
					new CheckoutAuthError({ repository: "o/r", detail: "Authentication failed" }),
				].map((kitError) =>
					runCheckout(spec, Option.some(token)).pipe(
						Effect.provide(Checkout.layerTest({ checkout: () => Effect.fail(kitError) })),
					),
				),
			];
			for (const failure of failures) {
				const error = yield* Effect.flip(failure);
				assert.notInclude(String(error), secret);
				assert.notInclude(error.message, secret);
			}
		}),
	);
});

describe("the token", () => {
	it("stays redacted in the options", () => {
		assert.notInclude(String(toCheckoutOptions(spec, token)), secret);
		assert.notInclude(JSON.stringify(toCheckoutOptions(spec, token)), secret);
	});
});
