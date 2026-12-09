/**
 * What every request to the bot has in common: where a plan's routes live, and
 * how a request is sent with a freshly minted OIDC token.
 *
 * @remarks
 * Shared by `PlanSource` and `Reporter` so the two cannot disagree on how a
 * token is minted, on the redirect refusal, or on what a failure may carry.
 *
 * @module bot/request
 */

import type { OidcTokenError, OidcTokenIssuer } from "@effected/github-actions";
import type { Context } from "effect";
import { Data, Effect } from "effect";
import type { HttpClient, HttpClientResponse } from "effect/http";
import { FetchHttpClient, HttpClientRequest } from "effect/http";

/**
 * The issuer's reason for a job with no token service: the runner published no
 * request variables, which almost always means `permissions: id-token: write`
 * is missing.
 *
 * @remarks
 * `satisfies` checks the spelling against the kit's reason union, so a rename
 * upstream fails to compile here rather than turning a comparison dead.
 */
export const OIDC_UNAVAILABLE = "unavailable" satisfies OidcTokenError["reason"];

/**
 * A 429 or a 5xx: the bot may answer differently a moment later.
 *
 * @remarks
 * Core's `HttpClient.retryTransient` is not used for this rule, because it
 * cannot express it exactly (checked against effect 4.2.1 by probe). Its
 * status set is fixed at 408, 429, 500, 502, 503 and 504, so it retries a 408
 * and does not retry a 501. It always honours a `Retry-After` header as a
 * minimum wait, with no way to turn that off, so a 429 asking for 60 seconds
 * would end the plan request as a timeout instead of a retry one second
 * later. It wraps only the HTTP call, while a retry here must also cover a
 * failed token request (not an HTTP response) and a body that cannot be read,
 * and must mint a fresh token inside each attempt. The retry therefore stays
 * with `PlanSource` and `Reporter`, on `Effect.retry`.
 */
export const isTransientStatus = (status: number): boolean => status === 429 || status >= 500;

/**
 * What a failed token request tells the caller, as `[detail, transient]`.
 *
 * @remarks
 * `transient` is the rule the action applies to the bot itself: no answer, a
 * 429 or a 5xx are worth another attempt, and any other refusal is permanent.
 * The switch has no default over the kit's reason union, so a reason added or
 * renamed upstream fails to compile here instead of falling through a string
 * comparison. `detail` is the reason literal, with the status after `refused`:
 * never text from the token service.
 */
const classifyToken = (error: OidcTokenError): readonly [detail: string, transient: boolean] => {
	switch (error.reason) {
		case "unreachable":
			return [error.reason, true];
		case "refused":
			return error.status === undefined
				? [error.reason, false]
				: [`${error.reason} ${error.status}`, isTransientStatus(error.status)];
		case "unavailable":
		case "malformedResponse":
		case "malformedToken":
		case "missingClaims":
			return [error.reason, false];
	}
};

/**
 * Raised when a request to the bot gets no answer.
 *
 * @remarks
 * - `oidc`: the runner issued no token. `detail` is the issuer's own reason
 *   (`unavailable` is a job without `id-token: write`; `refused` carries the
 *   token service's status after it).
 * - `transport`: the request never got an answer.
 *
 * `transient` says whether another attempt could succeed: a transport failure
 * and a token request that got no answer, or a 429 or 5xx, are; the rest are
 * permanent. A caller that does not retry ignores it.
 *
 * **There is no `cause`, and `detail` is never free text.** A transport error
 * from core's `HttpClient` holds the request it was sending, bearer token
 * included, so it is dropped here rather than trusted not to be logged later.
 */
export class BotRequestError extends Data.TaggedError("BotRequestError")<{
	readonly reason: "oidc" | "transport";
	readonly detail?: string;
	readonly transient: boolean;
}> {}

/** The plan ids a URL parser would read as navigation rather than as a name. */
const DOT_SEGMENTS: ReadonlySet<string> = new Set([".", ".."]);

/**
 * The URL of a route under one plan: `{apiUrl}/plans/{planId}{tail}`, or
 * `undefined` when the plan id is a dot segment.
 *
 * @remarks
 * `encodeURIComponent` leaves dots alone and a URL parser resolves a `.` or
 * `..` segment, so either would request a route nobody asked for. The bot
 * cannot have such a plan: the caller refuses before a token is minted or a
 * request sent.
 *
 * @param apiUrl - what `parseApiUrl` returned
 * @param planId - the plan the route belongs to
 * @param tail - the rest of the path, with its leading slash
 */
export const planRoute = (apiUrl: string, planId: string, tail = ""): string | undefined =>
	DOT_SEGMENTS.has(planId) ? undefined : `${apiUrl}/plans/${encodeURIComponent(planId)}${tail}`;

/**
 * Sends a request with a bearer token minted now for this audience, and hands
 * the response back whatever its status.
 *
 * @remarks
 * The token is minted on each call, so a retried request never reuses the
 * earlier one, and goes straight from the issuer's `Redacted` to the bearer
 * helper.
 *
 * A redirect is never followed: the runtime's client is fetch, which follows
 * one by default, and the token would go with it to a host this action was not
 * pointed at. `manual` hands the 3xx back as it is, for the caller to treat as
 * a refusal.
 *
 * @param issuer - mints the OIDC token
 * @param client - sends the request
 * @param audience - the token's audience: the bot's `apiUrl`
 * @param request - the request to authenticate and send
 */
export const sendWithToken = (
	issuer: Context.Service.Shape<typeof OidcTokenIssuer>,
	client: HttpClient.HttpClient,
	audience: string,
	request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientResponse.HttpClientResponse, BotRequestError> =>
	Effect.gen(function* () {
		const token = yield* issuer.token(audience).pipe(
			Effect.mapError((error) => {
				const [detail, transient] = classifyToken(error);
				return new BotRequestError({ reason: "oidc", detail, transient });
			}),
		);
		return yield* client.execute(HttpClientRequest.bearerToken(request, token)).pipe(
			Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
			Effect.mapError(() => new BotRequestError({ reason: "transport", transient: true })),
		);
	});
