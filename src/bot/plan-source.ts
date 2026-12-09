/**
 * Where a plan comes from: an inline JSON string, or the bot over HTTP.
 *
 * @remarks
 * **Failure posture: fail-the-job.** A run without its plan has nothing to do,
 * so every {@link PlanSourceError} is meant to reach the job's error channel.
 *
 * @module bot/plan-source
 */

import { OidcTokenIssuer } from "@effected/github-actions";
import { Context, Data, Effect, Layer, Predicate, Schedule } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { PLAN_VERSION, PlanIdentity } from "../contract/identity.js";
import type { Plan } from "../contract/plan.js";
import { decodePlan, issuePaths } from "../contract/plan.js";
import type { BotRequestError } from "./request.js";
import { OIDC_UNAVAILABLE, isTransientStatus, planRoute, sendWithToken } from "./request.js";

/**
 * Raised when a plan cannot be resolved.
 *
 * @remarks
 * A closed `reason` union, since every reason carries the same fields:
 *
 * - `oidc`: the runner issued no token. `detail` is the issuer's own reason
 *   (`unavailable` is a job without `id-token: write`; `unreachable` is a token
 *   service that gave no answer; `refused 503` is one that answered with that
 *   status). The request is retried when the token service gave no answer or
 *   answered 429 or 5xx, and not otherwise.
 * - `refused`: the bot answered outside 2xx (and not 404 or 409). `detail` is
 *   the status.
 * - `not-found`: the bot has no such plan (404).
 * - `unsupported-version`: the bot cannot serve this contract version (409), or
 *   sent a plan whose `$schema` names another one.
 * - `timeout`: resolving took longer than 30 seconds in total.
 * - `transport`: the request never got an answer.
 * - `malformed`: an answer that is not a plan, or an inline plan that is not.
 *   `paths` names where the plan failed to decode, when it was JSON.
 * - `id-mismatch`: a plan for a different id than the one asked for.
 *
 * **There is no `cause`, and `detail` is never free text.** A transport error
 * from core's `HttpClient` holds the request it was sending, bearer token
 * included; a refusal's body is whatever the far side chose to write; a schema
 * error echoes the values it rejected. So `detail` is only ever a status code
 * or one of the issuer's reason literals (a refusal's status follows it), and
 * everything else about a failure is dropped here rather than trusted not to
 * be logged later. `paths` is built by `issuePaths`, which keeps only the
 * contract's own key names and array indexes.
 */
export class PlanSourceError extends Data.TaggedError("PlanSourceError")<{
	readonly reason:
		| "oidc"
		| "refused"
		| "not-found"
		| "unsupported-version"
		| "timeout"
		| "transport"
		| "malformed"
		| "id-mismatch";
	readonly detail?: string;
	readonly paths?: ReadonlyArray<string>;
}> {
	override get message(): string {
		return describe(this.reason, this.detail, this.paths);
	}
}

/** The most paths a `malformed` message lists. */
const MAX_PATHS = 5;

/** Where a plan failed, bounded: `a, b and 3 more`. */
const listPaths = (paths: ReadonlyArray<string>): string => {
	const shown = paths.slice(0, MAX_PATHS).join(", ");
	return paths.length > MAX_PATHS ? `${shown} and ${paths.length - MAX_PATHS} more` : shown;
};

/** The sentence for a failure: fixed text, plus the status or issuer literal, or the plan's failing paths. */
const describe = (
	reason: PlanSourceError["reason"],
	detail: string | undefined,
	paths: ReadonlyArray<string> | undefined,
): string => {
	switch (reason) {
		case "oidc":
			return `Could not get a GitHub OIDC token to ask the bot for the plan${detail === undefined ? "" : ` (${detail})`}.${detail === OIDC_UNAVAILABLE ? ' The job needs "permissions: id-token: write".' : ""}`;
		case "refused":
			return `The bot refused the plan request${detail === undefined ? "" : ` (HTTP ${detail})`}.`;
		case "not-found":
			return "The bot has no such plan.";
		case "unsupported-version":
			return `The plan is for a contract version this build of silk-action cannot read. It reads plans whose $schema is ${PlanIdentity.$id}. Update the action to read a newer plan.`;
		case "timeout":
			return "The bot did not answer within 30 seconds.";
		case "transport":
			return "Could not reach the bot.";
		case "malformed":
			return paths === undefined || paths.length === 0
				? "The plan is not valid."
				: `The plan is not valid at ${listPaths(paths)}.`;
		case "id-mismatch":
			return "The bot sent a different plan than the one requested.";
	}
};

/** The shape of the {@link PlanSource} service. */
interface PlanSourceShape {
	/** Resolves the plan this run executes. */
	readonly resolve: Effect.Effect<Plan, PlanSourceError>;
}

/**
 * Resolves the plan a run executes, from an inline JSON string or from the
 * bot.
 *
 * @remarks
 * Both layers decode through `decodePlan`, so an unknown key anywhere is
 * `malformed`.
 */
export class PlanSource extends Context.Service<PlanSource, PlanSourceShape>()("silk-action/PlanSource") {
	/**
	 * A source that decodes a plan from this JSON string. Nothing is fetched.
	 *
	 * @param json - the plan, as JSON text
	 */
	static layerInline(json: string): Layer.Layer<PlanSource> {
		return Layer.succeed(PlanSource, { resolve: parsePlan(json) });
	}

	/**
	 * A source that fetches `GET {apiUrl}/plans/{planId}` from the bot with a
	 * GitHub OIDC token minted for audience `apiUrl`.
	 *
	 * @remarks
	 * `apiUrl` is what `parseApiUrl` returned; this layer does not re-check it.
	 *
	 * The token is minted inside each attempt, so a retried request never
	 * reuses the earlier one. A transport failure, a 429 and a 5xx are retried,
	 * and so is a failed token request when the token service gave no answer
	 * (`unreachable`) or refused with a 429 or a 5xx: the rule the action applies
	 * to the bot itself. Any other refusal of the token request is permanent, as
	 * is a job without `id-token: write` (`unavailable`). Retries are three
	 * attempts, one second then two apart. One 30-second timeout covers the
	 * whole resolve, every attempt and wait included, and runs on the `Clock`.
	 *
	 * @param options - the bot's base URL and the plan to ask for
	 */
	static layerRemote(options: {
		readonly apiUrl: string;
		readonly planId: string;
	}): Layer.Layer<PlanSource, never, OidcTokenIssuer | HttpClient.HttpClient> {
		return Layer.effect(
			PlanSource,
			Effect.gen(function* () {
				const issuer = yield* OidcTokenIssuer;
				const client = yield* HttpClient.HttpClient;
				return { resolve: resolveRemote(issuer, client, options) };
			}),
		);
	}
}

/** How long the whole resolve may take: every attempt and every wait. */
const RESOLVE_TIMEOUT = "30 seconds";

/** The wait before the first retry; each one after doubles it. */
const RETRY_BASE = "1 second";

/** Retries after the first attempt: three attempts in all. */
const RETRIES = 2;

const refusal = (status: number): PlanSourceError => {
	switch (status) {
		case 404:
			return new PlanSourceError({ reason: "not-found" });
		case 409:
			return new PlanSourceError({ reason: "unsupported-version" });
		default:
			return new PlanSourceError({ reason: "refused", detail: String(status) });
	}
};

/**
 * A failure worth another attempt: no answer from the bot, a transient status
 * from it, or a token request that the issuer's rule marks transient (see
 * `BotRequestError`). The token request's verdict is carried as data, not read
 * back from a string.
 */
const isTransient = (error: PlanSourceError | BotRequestError): boolean =>
	error._tag === "BotRequestError"
		? error.transient
		: error.reason === "transport" ||
			(error.reason === "refused" && error.detail !== undefined && isTransientStatus(Number(error.detail)));

/**
 * Reads plan text into a {@link Plan}.
 *
 * @remarks
 * A `$schema` that is a string other than the plan identity's `$id` is a newer
 * or foreign contract, and is told apart from a plan that is merely wrong
 * before the strict decode can fold both into `malformed`.
 */
const parsePlan = (text: string): Effect.Effect<Plan, PlanSourceError> =>
	Effect.gen(function* () {
		const raw = yield* Effect.try({
			try: (): unknown => JSON.parse(text),
			catch: () => new PlanSourceError({ reason: "malformed" }),
		});
		const declared = Predicate.hasProperty(raw, "$schema") ? raw.$schema : undefined;
		if (typeof declared === "string" && declared !== PlanIdentity.$id) {
			return yield* new PlanSourceError({ reason: "unsupported-version" });
		}
		return yield* decodePlan(raw).pipe(
			Effect.mapError((error) => new PlanSourceError({ reason: "malformed", paths: issuePaths(error) })),
		);
	});

const resolveRemote = (
	issuer: Context.Service.Shape<typeof OidcTokenIssuer>,
	client: HttpClient.HttpClient,
	options: { readonly apiUrl: string; readonly planId: string },
): Effect.Effect<Plan, PlanSourceError> => {
	const url = planRoute(options.apiUrl, options.planId);
	// A plan id the bot cannot have: refuse before a token is minted or a
	// request sent.
	if (url === undefined) {
		return Effect.fail(new PlanSourceError({ reason: "not-found" }));
	}

	const attempt = Effect.gen(function* () {
		const response = yield* sendWithToken(
			issuer,
			client,
			options.apiUrl,
			HttpClientRequest.get(url).pipe(
				HttpClientRequest.setHeaders({ accept: "application/json", "silk-plan-version": PLAN_VERSION }),
			),
		);
		if (response.status < 200 || response.status >= 300) {
			return yield* refusal(response.status);
		}

		const text = yield* response.text.pipe(Effect.mapError(() => new PlanSourceError({ reason: "transport" })));
		const plan = yield* parsePlan(text);
		if (plan.id !== options.planId) {
			return yield* new PlanSourceError({ reason: "id-mismatch" });
		}
		return plan;
	});

	return attempt.pipe(
		Effect.retry({ schedule: Schedule.exponential(RETRY_BASE), times: RETRIES, while: isTransient }),
		Effect.mapError((error) =>
			error._tag === "PlanSourceError"
				? error
				: error.detail === undefined
					? new PlanSourceError({ reason: error.reason })
					: new PlanSourceError({ reason: error.reason, detail: error.detail }),
		),
		Effect.timeoutOrElse({
			duration: RESOLVE_TIMEOUT,
			orElse: () => Effect.fail(new PlanSourceError({ reason: "timeout" })),
		}),
	);
};
