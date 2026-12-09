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
 * but the kit error's own words or the fixed phrases below.
 *
 * The words are the kit's `Checkout.show`, for every member of
 * `CheckoutFailure`. A `GitCommandError`'s `message` carries git's stderr, its
 * working directory and its argument values, so `show` prints its `display`
 * instead: `git <subcommand> failed (exit <n>)` and git's own reading of the
 * refusal, nothing git said. A `NotARepositoryError` and an `UnknownRefError`
 * are fixed lines that name no directory. Every other member is its `message`.
 * Line breaks become spaces and the line is neutralized, so text a remote wrote
 * (`CheckoutDefaultBranchError.detail` is git's text) cannot become a workflow
 * command in the log or in the failure line. The kit also removes the token and
 * its base64 credential from a failed checkout's errors before it fails. The
 * token never reaches a git command line (a credentials file, no userinfo in
 * the URL, redacted config values). The kit registers the token and its
 * credential header as masks before any git runs, and the checkout runs before
 * any plan command, so the runner masks them on every line after. The bundle
 * test "a plan with a checkout has the kit register the token ..."
 * (`bundle.int.test.ts`) pins that ordering. The kit's own checkout transcript
 * is the kit's and is not touched here.
 *
 * The message goes to the log and to the failure line. The job summary
 * (`buildRunSummary`) is built from the result and shows none of it. A line from
 * `Checkout.show` is still live Markdown, so anything that ever puts one in a
 * summary must wrap it in `GitHubMarkdown.code` or `GitHubMarkdown.text`.
 *
 * @module steps/checkout
 */

import type { CheckoutFailure, CheckoutFailureKind, CheckoutOptions } from "@effected/github-actions";
import { Checkout, CheckoutAuth, CheckoutRef } from "@effected/github-actions";
import type { Redacted } from "effect";
import { Data, Effect, Option } from "effect";
import type { PlanCheckout } from "../contract/plan.js";
import { DEFAULT_CHECKOUT_DEPTH } from "../contract/plan.js";

/**
 * Raised when the checkout cannot land on the plan's commit.
 */
export class CheckoutStepError extends Data.TaggedError("CheckoutStepError")<{
	readonly reason: "no-token" | "ref-not-found" | "commit-mismatch" | "auth" | "options" | "runner" | "git";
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

/**
 * The reason each of the kit's {@link CheckoutFailureKind}s becomes.
 *
 * @remarks
 * `options` and `runner` are their own reasons, not `git`: neither is a
 * failure of the remote or of the plan's commit. `options` is the kit refusing
 * the request before any git ran, and a plan can reach it (a pull request head
 * under a privileged event is `CheckoutUnsafePullRequestError`), so its fix is
 * in the plan or the workflow. `runner` is the machine: its git is too old, or
 * a runner variable, the action's state or the filesystem failed; nothing the
 * plan's author wrote could change it.
 */
const REASONS: Record<CheckoutFailureKind, Exclude<CheckoutStepError["reason"], "no-token">> = {
	notFound: "ref-not-found",
	commitMismatch: "commit-mismatch",
	auth: "auth",
	options: "options",
	runner: "runner",
	git: "git",
};

/**
 * Shapes any failure of the kit's `checkout` as a {@link CheckoutStepError}.
 *
 * @remarks
 * The kit's own {@link Checkout.classify} sorts the failure and
 * {@link Checkout.show} words it; this only names the sort in this action's
 * reasons and takes the kit's line as the message (see the module remarks).
 *
 * `classify` reads a `CheckoutDefaultBranchError` by its `reason`: `noHead`
 * (the remote names no default branch) is `notFound`, and `listingFailed` (the
 * listing itself failed, a TLS error or a timeout) is `git`, unless git's own
 * reading of the refusal (`access`) decides. A `CheckoutServerUrlError` is
 * `options` when the caller passed the URL and `runner` when it came from
 * `GITHUB_SERVER_URL`. The first cannot happen here: a plan's `sha` is a full
 * commit and its `ref` is fully qualified, so the kit settles the object
 * format from the commit's length and lists nothing, and the default branch is
 * never asked for. The pin is kept honest by `toCheckoutOptions`, which always
 * builds a `Ref` carrying the plan's `sha`. The second can only be the runner's
 * (`runner`), since this action passes no `serverUrl`.
 */
const toCheckoutStepError = (error: CheckoutFailure): CheckoutStepError =>
	new CheckoutStepError({
		reason: REASONS[Checkout.classify(error)],
		message: Checkout.show(error),
	});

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
