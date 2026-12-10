/**
 * Doubles for the two ends of a request to the bot: a fake `HttpClient`
 * answering from a queue and recording each request, and an `OidcTokenIssuer`
 * recording the audience of each token it mints.
 *
 * Helper code only, shared by the `PlanSource` and `Reporter` suites.
 */

import { OidcTokenIssuer } from "@effected/github-actions";
import { Context, Effect, Layer, Redacted } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

/** The token the issuer double mints, so a suite can look for it where it must not appear. */
export const ISSUED = "oidc-jwt-secret-value";

/** What the fake bot answers with, in order. */
export type Answer =
	| { readonly kind: "json"; readonly status: number; readonly body: unknown }
	| { readonly kind: "text"; readonly status: number; readonly body: string }
	| { readonly kind: "transport" }
	| { readonly kind: "defect" }
	| { readonly kind: "never" };

/** An answer carrying this JSON body with status 200. */
export const okJson = (body: unknown): Answer => ({ kind: "json", status: 200, body });

/** An answer with this status and a text body (none by default). */
export const status = (code: number, body = ""): Answer => ({ kind: "text", status: code, body });

/** One request the fake bot received. */
export interface SentRequest {
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	/** The request body as text, when it carried one. */
	readonly body: string | undefined;
	/** The `redirect` mode the fetch client would have been given for this request. */
	readonly redirect: string | undefined;
}

/**
 * A fake `HttpClient` answering from a queue and recording each request.
 *
 * @remarks
 * An empty queue is a defect, so a request nobody expected cannot pass
 * silently. A `defect` answer dies with a message carrying the token, to prove
 * the message never reaches a log.
 */
export const fakeBot = (
	answers: ReadonlyArray<Answer>,
	sent: Array<SentRequest>,
): Layer.Layer<HttpClient.HttpClient> => {
	const queue = [...answers];
	return Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request, url, _signal, fiber) => {
			sent.push({
				method: request.method,
				url: url.toString(),
				headers: { ...request.headers },
				body: request.body._tag === "Uint8Array" ? request.body.text : undefined,
				redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
			});
			const answer = queue.shift();
			if (answer === undefined) {
				return Effect.die(new Error("fake bot: no answer queued"));
			}
			switch (answer.kind) {
				case "never":
					return Effect.never;
				case "defect":
					return Effect.die(new Error(`fake bot: crashed while sending Bearer ${ISSUED}`));
				case "transport":
					return Effect.fail(
						new HttpClientError.HttpClientError({
							reason: new HttpClientError.TransportError({
								request,
								cause: new Error(`connect ECONNREFUSED while sending Bearer ${ISSUED}`),
							}),
						}),
					);
				case "text":
					// A null-body status (204, 304) refuses a body, even an empty one.
					return Effect.succeed(
						HttpClientResponse.fromWeb(
							request,
							new Response(answer.body === "" ? null : answer.body, { status: answer.status }),
						),
					);
				case "json":
					return Effect.succeed(
						HttpClientResponse.fromWeb(
							request,
							new Response(JSON.stringify(answer.body), {
								status: answer.status,
								headers: { "content-type": "application/json" },
							}),
						),
					);
			}
		}),
	);
};

/** An issuer that mints {@link ISSUED}, recording the audience of each call. */
export const recordingIssuer = (audiences: Array<string | undefined>): Layer.Layer<OidcTokenIssuer> =>
	OidcTokenIssuer.layerTest({
		token: (audience) =>
			Effect.sync(() => {
				audiences.push(audience);
				return Redacted.make(ISSUED);
			}),
	});
