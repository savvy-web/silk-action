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

import type { OidcTokenIssuer } from "@effected/github-actions";
import type { Context } from "effect";
import { Data, Effect } from "effect";
import type { HttpClient, HttpClientResponse } from "effect/http";
import { FetchHttpClient, HttpClientRequest } from "effect/http";

/**
 * Raised when a request to the bot gets no answer.
 *
 * @remarks
 * - `oidc`: the runner issued no token. `detail` is the issuer's own reason
 *   (`unavailable` is a job without `id-token: write`).
 * - `transport`: the request never got an answer.
 *
 * **There is no `cause`, and `detail` is never free text.** A transport error
 * from core's `HttpClient` holds the request it was sending, bearer token
 * included, so it is dropped here rather than trusted not to be logged later.
 */
export class BotRequestError extends Data.TaggedError("BotRequestError")<{
	readonly reason: "oidc" | "transport";
	readonly detail?: string;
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

/** A 429 or a 5xx: the bot may answer differently a moment later. */
export const isTransientStatus = (status: number): boolean => status === 429 || status >= 500;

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
		const token = yield* issuer
			.token(audience)
			.pipe(Effect.mapError((error) => new BotRequestError({ reason: "oidc", detail: error.reason })));
		return yield* client.execute(HttpClientRequest.bearerToken(request, token)).pipe(
			Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
			Effect.mapError(() => new BotRequestError({ reason: "transport" })),
		);
	});
