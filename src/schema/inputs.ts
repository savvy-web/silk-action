import { ActionInput } from "@effected/github-actions";
import type { Redacted } from "effect";
import { Config, Data, Effect, Option } from "effect";
import { parseApiUrl } from "../bot/api-url.js";

/**
 * The `action.yml` input names, verbatim, as a const tuple.
 *
 * @remarks
 * Names-as-data: this tuple is what makes "the code and `action.yml` declare
 * the same inputs" a test rather than a convention. The suite parses
 * `action.yml` for real, records what {@link readInputs} actually asks the
 * config provider for, and both must equal this list.
 */
export const INPUT_NAMES = ["plan-id", "plan", "api-url", "token"] as const;

/**
 * A single `action.yml` input name.
 */
export type InputName = (typeof INPUT_NAMES)[number];

/**
 * Where the plan comes from, decided once from the inputs.
 *
 * @remarks
 * `Inline` is a whole plan as JSON text, still undecoded: decoding is the
 * `PlanSource`'s job. `Remote` carries the plan id and the bot's origin as
 * `parseApiUrl` normalized it.
 */
export type PlanInput =
	| { readonly _tag: "Inline"; readonly json: string }
	| { readonly _tag: "Remote"; readonly planId: string; readonly apiUrl: string };

/**
 * The fully decoded, typed shape of all `action.yml` inputs.
 */
export interface Inputs {
	readonly plan: PlanInput;
	/** The checkout token. `None` when the input is empty. Never printed. */
	readonly token: Option.Option<Redacted.Redacted<string>>;
}

/**
 * Raised when the decoded inputs fail cross-field validation.
 *
 * @remarks
 * Fail-the-job tier: a workflow that supplied unusable inputs should stop
 * before any work happens, with a typed error naming the problem. The message
 * never carries an input's value.
 */
export class InputError extends Data.TaggedError("InputError")<{
	readonly reason: "no-plan" | "two-plans" | "missing-api-url" | "bad-api-url";
	readonly message: string;
}> {}

/**
 * The raw read of every input, via `ActionInput` accessors so `INPUT_`
 * mangling and empty-string-is-absent semantics stay owned by
 * `@effected/github-actions`, not reimplemented here.
 *
 * @remarks
 * `plan-id`, `plan` and `api-url` declare no default in `action.yml`, so the
 * runner publishes `""` when a workflow omits them, which reads as absent:
 * `Config.option` is what makes that `None`. The three are read `trimmed`, so
 * surrounding whitespace is no part of an id or a URL and a blank value (a
 * workflow expression that came out empty on a line of its own) is unset too.
 * `plan` is JSON, where whitespace around the document means nothing, so it is
 * trimmed for the same reason: a blank `plan` must not count as a second plan,
 * or as a plan the decoder then refuses.
 *
 * `token` defaults to a workflow expression the runner resolves, so the code
 * has nothing to mirror. It is read `trimmedRedacted`: trimmed before it is
 * wrapped, so no code here unwraps a secret to trim it, and a blank value is
 * unset like an empty one (`None`, so a plan with a `checkout` fails with the
 * no-token reason). A token with whitespace around it, as a multi-line
 * workflow expression leaves, is used trimmed.
 */
const loadInputs = Config.all({
	planId: ActionInput.trimmed("plan-id").pipe(Config.option),
	plan: ActionInput.trimmed("plan").pipe(Config.option),
	apiUrl: ActionInput.trimmed("api-url").pipe(Config.option),
	token: ActionInput.trimmedRedacted("token").pipe(Config.option),
});

const fail = (reason: InputError["reason"], message: string) => Effect.fail(new InputError({ reason, message }));

/**
 * Decodes and validates all inputs, exactly once, at the top of `main`.
 *
 * @remarks
 * Exactly one of `plan-id` and `plan` must be set. `plan-id` needs an
 * `api-url` that `parseApiUrl` accepts; with an inline `plan` the `api-url` is
 * ignored, however it is spelled. `plan-id` is passed on as given: the
 * `PlanSource` refuses an unusable one.
 */
export const readInputs: Effect.Effect<Inputs, InputError | Config.ConfigError> = Effect.gen(function* () {
	const { planId, plan, apiUrl, token } = yield* loadInputs;
	if (Option.isSome(planId) && Option.isSome(plan)) {
		return yield* fail("two-plans", "Set exactly one of `plan-id` and `plan`, not both.");
	}
	if (Option.isSome(plan)) {
		return { plan: { _tag: "Inline", json: plan.value }, token } satisfies Inputs;
	}
	if (Option.isNone(planId)) {
		return yield* fail("no-plan", "Set one of `plan-id` and `plan`.");
	}
	if (Option.isNone(apiUrl)) {
		return yield* fail("missing-api-url", "`api-url` is required with `plan-id`.");
	}
	const parsed = parseApiUrl(apiUrl.value);
	if (parsed === undefined) {
		return yield* fail(
			"bad-api-url",
			"`api-url` must be an https URL with no credentials, query or fragment (plain http only for localhost, 127.0.0.1 or [::1]).",
		);
	}
	return { plan: { _tag: "Remote", planId: planId.value, apiUrl: parsed }, token } satisfies Inputs;
});
