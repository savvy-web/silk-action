/**
 * Step: check out the plan's exact commit through the kit's `Checkout`.
 *
 * @remarks
 * A thin mapping from the plan's `checkout` section onto the kit's
 * {@link Checkout} service; there is no wrapper service, so the program
 * requires `Checkout` directly and a test substitutes it with
 * `Checkout.recording(answer)` or `Checkout.layerTest({ checkout })`.
 *
 * Failure posture: fail-the-job. A plan that cannot be checked out at its
 * commit has nothing to run against, and the commit pin is what makes the
 * plan's commands trustworthy: a ref that resolved elsewhere means the head
 * moved and the run is stale. The kit already enforces the pin; `runCheckout`
 * repeats the comparison on the result because it is the one fact the plan's
 * trust rests on.
 *
 * The token stays `Redacted` throughout: this module hands it to the kit and
 * never unwraps it, and no `CheckoutStepError` message is built from anything
 * but the kit error's own message (made of refs, commits and a fixed-phrase
 * detail, never a credential) or the fixed phrases below.
 *
 * @module steps/checkout
 */

import type { CheckoutOptions } from "@effected/github-actions";
import { Checkout, CheckoutAuth, CheckoutRef } from "@effected/github-actions";
import type { Redacted } from "effect";
import { Data, Effect, Option } from "effect";
import type { PlanCheckout } from "../contract/plan.js";
import { DEFAULT_CHECKOUT_DEPTH } from "../contract/plan.js";

/**
 * Raised when the checkout cannot land on the plan's commit.
 */
export class CheckoutStepError extends Data.TaggedError("CheckoutStepError")<{
	readonly reason: "no-token" | "ref-not-found" | "commit-mismatch" | "auth" | "git";
	readonly message: string;
}> {}

/**
 * Maps the plan's checkout section onto the kit's options.
 *
 * @remarks
 * The ref is pinned to the plan's sha, the credential is not persisted
 * (`credentials: "none"`), and `depth` defaults to {@link DEFAULT_CHECKOUT_DEPTH}
 * with `0` meaning full history. Nothing else is set.
 */
export const toCheckoutOptions = (spec: PlanCheckout, token: Redacted.Redacted<string>): CheckoutOptions => {
	const depth = spec.depth ?? DEFAULT_CHECKOUT_DEPTH;
	return {
		ref: CheckoutRef.cases.Ref.make({ ref: spec.ref, commit: spec.sha }),
		auth: CheckoutAuth.cases.Token.make({ token }),
		credentials: "none",
		depth: depth === 0 ? "full" : depth,
	};
};

const tagOf = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
		? error._tag
		: undefined;

const reasonOf = (tag: string | undefined): CheckoutStepError["reason"] => {
	switch (tag) {
		case "CheckoutRefNotFoundError":
			return "ref-not-found";
		case "CheckoutCommitMismatchError":
			return "commit-mismatch";
		case "CheckoutAuthError":
			return "auth";
		default:
			return "git";
	}
};

const messageOf = (error: unknown): string =>
	typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
		? error.message
		: "The checkout failed.";

/**
 * Shapes any failure of the kit's `checkout` as a {@link CheckoutStepError}.
 *
 * @remarks
 * Pure and keyed on `_tag`, so it accepts every member of the kit's error
 * union without naming it: the three the plan can act on map to their own
 * reason and everything else (git failures, a path, a server URL, a state key)
 * is `git`. The message is the error's own.
 */
export const toCheckoutStepError = (error: unknown): CheckoutStepError =>
	new CheckoutStepError({ reason: reasonOf(tagOf(error)), message: messageOf(error) });

/**
 * Checks out the plan's ref at its sha and answers the ref and commit the kit
 * landed on.
 *
 * @remarks
 * An absent token fails `no-token` without calling the service. A result whose
 * commit is not the plan's sha fails `commit-mismatch`. A defect stays a
 * defect.
 */
export const runCheckout = (
	spec: PlanCheckout,
	token: Option.Option<Redacted.Redacted<string>>,
): Effect.Effect<{ readonly ref: string; readonly sha: string }, CheckoutStepError, Checkout> =>
	Option.match(token, {
		onNone: () =>
			Effect.fail(
				new CheckoutStepError({
					reason: "no-token",
					message: "The `token` input is empty, so the checkout has no credentials.",
				}),
			),
		onSome: (token) =>
			Effect.gen(function* () {
				const checkout = yield* Checkout;
				const result = yield* checkout
					.checkout(toCheckoutOptions(spec, token))
					.pipe(Effect.mapError(toCheckoutStepError));
				if (result.commit !== spec.sha) {
					return yield* Effect.fail(
						new CheckoutStepError({
							reason: "commit-mismatch",
							message: `The checkout landed on ${result.commit}, not the plan's ${spec.sha}.`,
						}),
					);
				}
				return { ref: result.ref, sha: result.commit };
			}).pipe(Effect.scoped),
	});
