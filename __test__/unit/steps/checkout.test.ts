import { assert, describe, it } from "@effect/vitest";
import { GitCommandError, NotARepositoryError, UnknownRefError } from "@effected/git";
import type { CheckoutFailure } from "@effected/github-actions";
import {
	ActionEnvironmentError,
	ActionStateError,
	Checkout,
	CheckoutAuthError,
	CheckoutCommitMismatchError,
	CheckoutDefaultBranchError,
	CheckoutGitTooOldError,
	CheckoutPathError,
	CheckoutRef,
	CheckoutRefNotFoundError,
	CheckoutResult,
	CheckoutServerUrlError,
	CheckoutStateKeyInUseError,
	CheckoutUnqualifiedRefPinError,
	CheckoutUnsafePullRequestError,
} from "@effected/github-actions";
import { Effect, Option, PlatformError, Redacted } from "effect";
import { PlanCheckout } from "../../../src/contract/plan.js";
import type { CheckoutStepError } from "../../../src/steps/checkout.js";
import { runCheckout, toCheckoutOptions } from "../../../src/steps/checkout.js";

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

/** A `GitCommandError` as the kit raises it, with git's own reading of a refusal when there is one. */
const gitFailure = (access?: "authentication" | "not-found" | "unreachable") =>
	new GitCommandError({
		kind: "failed",
		args: ["ls-remote", "--symref", "https://github.com/o/r", "HEAD"],
		cwd: "/w",
		exitCode: 128,
		stderr: "fatal: something",
		...(access === undefined ? {} : { access }),
	});

/**
 * Every member of the kit's `CheckoutFailure`, as a real error value, with the
 * reason this action gives it, and more than one row for a member whose own
 * fields decide the reason. The `MEMBERS` table after it is a compile-time
 * proof that no member is missing a row.
 */
const FAILURES: ReadonlyArray<readonly [CheckoutFailure, CheckoutStepError["reason"]]> = [
	[new CheckoutRefNotFoundError({ ref: spec.ref }), "ref-not-found"],
	// A remote that listed its refs and names no HEAD: the repository has no default branch to find.
	[
		new CheckoutDefaultBranchError({ repository: "o/r", reason: "noHead", detail: "the remote names no HEAD" }),
		"ref-not-found",
	],
	// A listing that failed with no word from git on why: nothing says the repository is missing.
	[new CheckoutDefaultBranchError({ repository: "o/r", reason: "listingFailed", detail: "timed out" }), "git"],
	[
		new CheckoutDefaultBranchError({
			repository: "o/r",
			reason: "listingFailed",
			detail: "not found",
			access: "not-found",
		}),
		"ref-not-found",
	],
	[gitFailure("not-found"), "ref-not-found"],
	[new CheckoutCommitMismatchError({ ref: spec.ref, expected: sha }), "commit-mismatch"],
	[new CheckoutAuthError({ repository: "o/r", detail: "Authentication failed" }), "auth"],
	[gitFailure("authentication"), "auth"],
	[
		new CheckoutDefaultBranchError({
			repository: "o/r",
			reason: "listingFailed",
			detail: "refused",
			access: "authentication",
		}),
		"auth",
	],
	[new CheckoutUnsafePullRequestError({ event: "pull_request_target", repository: "o/r", ref: spec.ref }), "options"],
	[new CheckoutPathError({ path: "..", workspace: "/w" }), "options"],
	[new CheckoutUnqualifiedRefPinError({ ref: "main" }), "options"],
	[new CheckoutStateKeyInUseError({ stateKey: "k", path: "p" }), "options"],
	// A server URL the caller passed is the caller's to fix; one the runner published is the machine's.
	[new CheckoutServerUrlError({ serverUrl: "ghe.example.com", origin: "option", detail: "no scheme" }), "options"],
	[new CheckoutServerUrlError({ serverUrl: "ghe.example.com", origin: "runner", detail: "no scheme" }), "runner"],
	[new CheckoutGitTooOldError({ found: "2.30.0", required: "2.39.0" }), "runner"],
	[new ActionEnvironmentError({ reason: "missing", name: "GITHUB_WORKSPACE" }), "runner"],
	[new ActionStateError({ reason: "writeFailed", key: "k" }), "runner"],
	[PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method: "remove" }), "runner"],
	[gitFailure(), "git"],
	[gitFailure("unreachable"), "git"],
	[
		new CheckoutDefaultBranchError({
			repository: "o/r",
			reason: "listingFailed",
			detail: "unreachable",
			access: "unreachable",
		}),
		"git",
	],
	[new NotARepositoryError({ cwd: "/w" }), "git"],
	[new UnknownRefError({ ref: spec.ref, cwd: "/w" }), "git"],
];

/**
 * One key per member of the kit's `CheckoutFailure`, by `_tag`. The annotation
 * is the proof: a member added upstream is a missing key, one removed an
 * excess key, and either fails to compile, so the test below can only run over
 * a complete list.
 */
const MEMBERS: Record<CheckoutFailure["_tag"], true> = {
	CheckoutGitTooOldError: true,
	CheckoutUnsafePullRequestError: true,
	CheckoutRefNotFoundError: true,
	CheckoutCommitMismatchError: true,
	CheckoutAuthError: true,
	CheckoutPathError: true,
	CheckoutDefaultBranchError: true,
	CheckoutUnqualifiedRefPinError: true,
	CheckoutStateKeyInUseError: true,
	CheckoutServerUrlError: true,
	GitCommandError: true,
	NotARepositoryError: true,
	UnknownRefError: true,
	ActionStateError: true,
	ActionEnvironmentError: true,
	PlatformError: true,
};

/** What tells two rows of one member apart, for a test name. */
const variant = (failure: CheckoutFailure): string => {
	const parts: Array<string> = [];
	if (failure._tag === "CheckoutDefaultBranchError") parts.push(`reason ${failure.reason}`);
	if (failure._tag === "CheckoutServerUrlError") parts.push(`origin ${failure.origin}`);
	if ("access" in failure && failure.access !== undefined) parts.push(`access ${failure.access}`);
	return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
};

describe("the failure a kit checkout error becomes", () => {
	const fails = (failure: CheckoutFailure) =>
		runCheckout(spec, Option.some(token)).pipe(Effect.provide(Checkout.recording(failure).layer), Effect.flip);

	for (const [failure, reason] of FAILURES) {
		it.effect(`${failure._tag}${variant(failure)} is ${reason}`, () =>
			Effect.gen(function* () {
				const error = yield* fails(failure);
				assert.strictEqual(error._tag, "CheckoutStepError");
				assert.strictEqual(error.reason, reason);
			}),
		);
	}

	it("has a row for every member of the kit's CheckoutFailure union, and every reason a failure can map to", () => {
		const covered = new Set<string>(FAILURES.map(([failure]) => failure._tag));
		for (const tag of Object.keys(MEMBERS)) {
			assert.isTrue(covered.has(tag), `no row for ${tag}`);
		}
		assert.deepStrictEqual(
			new Set(FAILURES.map(([, reason]) => reason)),
			new Set(["ref-not-found", "commit-mismatch", "auth", "options", "runner", "git"]),
		);
	});

	it.effect("shows each member as the kit's `Checkout.show` does: one line, and no checkout directory", () =>
		Effect.gen(function* () {
			for (const [failure] of FAILURES) {
				const error = yield* fails(failure);
				assert.strictEqual(error.message, Checkout.show(failure));
				assert.notMatch(error.message, /[\r\n]/, `${failure._tag} is more than one line`);
			}
			// Where the kit's own `message` names the checkout directory, `show` does not.
			for (const failure of [
				new NotARepositoryError({ cwd: "/w" }),
				new UnknownRefError({ ref: spec.ref, cwd: "/w" }),
			]) {
				assert.include(failure.message, "/w", `control: ${failure._tag}'s message names the directory`);
				assert.notInclude((yield* fails(failure)).message, "/w");
			}
		}),
	);

	it.effect("makes text from the remote inert in a log line: no line break, no workflow command", () =>
		Effect.gen(function* () {
			// The listing's detail is git's own text, which a remote can write: a `remote:` line is the remote's.
			const failure = new CheckoutDefaultBranchError({
				repository: "o/r",
				reason: "listingFailed",
				detail: "remote: no\n::add-mask::x\n##[error]y",
			});
			assert.include(failure.message, "\n", "control: the kit's own message holds the line breaks");
			const error = yield* fails(failure);
			assert.notMatch(error.message, /[\r\n]/);
			assert.notInclude(error.message, "##[");
			assert.notMatch(error.message, /^::|\n::/);
		}),
	);

	it.effect("shows git's failure without its stderr, its working directory or its argument values", () =>
		Effect.gen(function* () {
			// What `message` renders, as the kit builds a failed run: the argv, the working directory and git's own text.
			// `display` is the account safe to show; here it is derived from the fields because this error was built by hand.
			const failure = new GitCommandError({
				kind: "failed",
				args: ["ls-remote", "--symref", "https://github.com/o/r", "HEAD"],
				cwd: "/home/runner/work/r/r",
				exitCode: 128,
				stderr: `fatal: unable to access 'https://github.com/o/r/': ${secret}`,
			});
			assert.include(failure.message, secret, "control: the kit's message does carry git's stderr");
			const error = yield* fails(failure);
			assert.strictEqual(error.reason, "git");
			assert.strictEqual(error.message, "git ls-remote failed (exit 128)");
			for (const hidden of [secret, "fatal:", "/home/runner/work/r/r", "https://github.com/o/r", "--symref"]) {
				assert.notInclude(error.message, hidden);
			}
		}),
	);

	it.effect(
		"keeps a git failure's message useful: the subcommand, the exit code and git's reading of the refusal",
		() =>
			Effect.gen(function* () {
				const error = yield* fails(gitFailure("authentication"));
				assert.strictEqual(error.reason, "auth");
				assert.strictEqual(
					error.message,
					"git ls-remote failed (exit 128): the remote demanded credentials and none were usable",
				);
			}),
	);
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
