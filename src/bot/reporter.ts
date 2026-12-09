/**
 * Where a run's events go: nowhere, or to the bot over HTTP.
 *
 * @remarks
 * **Failure posture: degrade-to-warning.** An event is a courtesy: the outputs
 * and the job summary carry the same data, and the conclusion still reaches
 * the bot through `workflow_run`. So `emit` never fails and never dies. After
 * a short bounded retry, anything that goes wrong (a refusal, no answer, a
 * timeout, no token, a defect) ends as one warning in the log.
 *
 * @module bot/reporter
 */

import { OidcTokenIssuer } from "@effected/github-actions";
import { Clock, Context, Data, Effect, Layer, Ref, Schedule } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { PlanEvent } from "../contract/event.js";
import { EventEnvelope } from "../contract/event.js";
import { EventIdentity } from "../contract/identity.js";
import { isTransientStatus, planRoute, sendWithToken } from "./request.js";

/** The shape of the {@link Reporter} service. */
interface ReporterShape {
	/**
	 * Reports one event. Never fails and never dies: a delivery that did not
	 * happen is a warning in the log, nothing more.
	 */
	readonly emit: (event: PlanEvent) => Effect.Effect<void>;
}

/**
 * Reports the events of a run: an event is posted to the bot as work happens,
 * so the bot can move a check while the run is still going.
 */
export class Reporter extends Context.Service<Reporter, ReporterShape>()("silk-action/Reporter") {
	/** A reporter that reports nothing: a local run, where there is no bot. */
	static readonly layerNoop: Layer.Layer<Reporter> = Layer.succeed(Reporter, { emit: () => Effect.void });

	/**
	 * A reporter that posts `POST {apiUrl}/plans/{planId}/events` to the bot,
	 * with a GitHub OIDC token minted for audience `apiUrl`.
	 *
	 * @remarks
	 * `apiUrl` is what `parseApiUrl` returned; this layer does not re-check it.
	 *
	 * The body is the `EventEnvelope`, encoded through its schema. `sequence`
	 * starts at 0 for this layer instance and is consumed when `emit` is called,
	 * so a lost event leaves a gap the bot can see. `at` is the clock when `emit`
	 * was called. The token is minted inside each attempt. A transport failure,
	 * a 429 and a 5xx are retried: three attempts, one second apart, all inside
	 * a 10-second budget on the `Clock`.
	 *
	 * A delivery that fails logs `Event not delivered [<type> #<sequence>]:
	 * <reason>` at `Warn`, where `<reason>` is an HTTP status code, or `oidc`,
	 * `timeout` or `transport` (which also covers a defect and an event the
	 * contract cannot encode). It is never a response body, a header or the
	 * token.
	 *
	 * @param options - the bot's base URL and the plan the events belong to
	 */
	static layerRemote(options: {
		readonly apiUrl: string;
		readonly planId: string;
	}): Layer.Layer<Reporter, never, OidcTokenIssuer | HttpClient.HttpClient> {
		return Layer.effect(
			Reporter,
			Effect.gen(function* () {
				const issuer = yield* OidcTokenIssuer;
				const client = yield* HttpClient.HttpClient;
				const counter = yield* Ref.make(0);
				return {
					emit: (event) =>
						Effect.gen(function* () {
							const sequence = yield* Ref.getAndUpdate(counter, (n) => n + 1);
							yield* deliver(issuer, client, options, sequence, event).pipe(
								Effect.catch((error) =>
									Effect.logWarning(`Event not delivered [${event.type} #${sequence}]: ${error.reason}`),
								),
							);
						}),
				};
			}),
		);
	}
}

/** How long one event may take: every attempt and every wait. */
const DELIVERY_BUDGET = "10 seconds";

/** The wait between attempts. */
const RETRY_SPACING = "1 second";

/** Retries after the first attempt: three attempts in all. */
const RETRIES = 2;

/**
 * Why an event was not delivered: an HTTP status code, or `oidc`, `timeout` or
 * `transport`. Never text from the far side, and no `cause`: a transport error
 * from core's `HttpClient` holds the request it was sending, bearer token
 * included.
 */
class Undelivered extends Data.TaggedError("Undelivered")<{ readonly reason: string }> {}

/** A failure worth another attempt: no answer at all, or a transient status. */
const isTransient = (error: Undelivered): boolean =>
	error.reason === "transport" || isTransientStatus(Number(error.reason));

const deliver = (
	issuer: Context.Service.Shape<typeof OidcTokenIssuer>,
	client: HttpClient.HttpClient,
	options: { readonly apiUrl: string; readonly planId: string },
	sequence: number,
	event: PlanEvent,
): Effect.Effect<void, Undelivered> =>
	Effect.gen(function* () {
		const url = planRoute(options.apiUrl, options.planId, "/events");
		// A plan id the bot cannot have: refuse before a token is minted or a
		// request sent.
		if (url === undefined) {
			return yield* new Undelivered({ reason: "transport" });
		}
		const at = yield* Clock.currentTimeMillis;
		// Encoded once: every attempt sends the same envelope, with a new token.
		const request = yield* HttpClientRequest.schemaBodyJson(EventEnvelope)(
			HttpClientRequest.post(url),
			new EventEnvelope({ $schema: EventIdentity.$id, planId: options.planId, sequence, at, event }),
		).pipe(Effect.orDie);

		const attempt = Effect.gen(function* () {
			const response = yield* sendWithToken(issuer, client, options.apiUrl, request).pipe(
				Effect.mapError((error) => new Undelivered({ reason: error.reason })),
			);
			if (response.status < 200 || response.status >= 300) {
				return yield* new Undelivered({ reason: String(response.status) });
			}
		});

		return yield* attempt.pipe(
			Effect.retry({ schedule: Schedule.spaced(RETRY_SPACING), times: RETRIES, while: isTransient }),
			Effect.timeoutOrElse({
				duration: DELIVERY_BUDGET,
				orElse: () => Effect.fail(new Undelivered({ reason: "timeout" })),
			}),
		);
	}).pipe(
		// A defect (the client, or an event the contract cannot encode) is a
		// delivery that did not happen like any other. Its message is dropped,
		// since it may quote the request.
		Effect.catchDefect(() => Effect.fail(new Undelivered({ reason: "transport" }))),
	);
