/**
 * A fake bot: one loopback HTTP server that plays both the runner's OIDC
 * endpoint and the bot's API, so the action's remote path runs end to end with
 * real signed tokens.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * Three routes on one port:
 *
 * - `GET /oidc/token?...&audience=<aud>` is the runner, as far as the wire goes:
 *   it hands the request to the kit's `TestOidcRunner` (an in-process runner
 *   token service, which is an `HttpClient`, not a server) and relays the
 *   status and body it answers. The kit checks the bearer (401 otherwise),
 *   applies the audience (the repository owner's URL when there is none),
 *   mints a token with its own `jti` and signs it as GitHub's issuer would,
 *   with a fresh key pair whose discovery document and JWKS are served in
 *   memory. Everything this file adds is the socket in front of it.
 * - `GET /plans/:id` and `POST /plans/:id/events` are the bot. Each verifies
 *   the bearer JWT with `ActionsOidc.verify` against that same issuer, with
 *   `apiUrl` as the audience, over the real `JwksResolver`: a bad signature, a
 *   wrong audience or a missing token is a 401. Nothing about the verification
 *   is stubbed; only the network under it is.
 *
 * With `planRedirect` or `eventRedirect`, a second loopback listener stands
 * for another host: the route answers `307` with a `Location` on it, and the
 * listener counts every request it receives (`elsewhereRequests`), so a test
 * can prove the token never travelled there.
 *
 * The issuer is `https://token.actions.githubusercontent.com`, the one
 * `ActionsOidc.verify` accepts, served in memory (the `TestOidcRunner` never
 * opens a socket), so nothing here reaches the real GitHub.
 *
 * No request body or token is ever printed.
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { ActionsOidc } from "@effected/github";
import { TestOidcRunner } from "@effected/github-actions";
import { Effect, Layer, ManagedRuntime } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";

/** A running fake bot. */
export interface FakeBot {
	/** The bot's origin, `http://127.0.0.1:<port>`: the action's `api-url` and the token audience. */
	readonly apiUrl: string;
	/** `ACTIONS_ID_TOKEN_REQUEST_URL` and `_TOKEN`: pass as the runner's environment. */
	readonly runnerEnv: Readonly<Record<string, string>>;
	/** How many tokens the runner endpoint has issued. */
	readonly tokensMinted: () => number;
	/** Every authenticated plan request, in arrival order. */
	readonly planRequests: () => ReadonlyArray<{ readonly planId: string; readonly planVersion: string | undefined }>;
	/** Every authenticated event request body, parsed, in arrival order. */
	readonly events: () => ReadonlyArray<unknown>;
	/** How many requests the second listener (the redirect target) received. */
	readonly elsewhereRequests: () => number;
	/** Stops the server and releases the issuer's runtime. */
	readonly close: () => Promise<void>;
}

/** Options for {@link startFakeBot}. */
export interface FakeBotOptions {
	/** The plans the bot serves, by id. An id not in here is a 404. */
	readonly plans: Readonly<Record<string, unknown>>;
	/** Answer the plan route with this status instead (after authenticating). */
	readonly planStatus?: number;
	/** Answer the events route with this status instead of 204 (after authenticating). */
	readonly eventStatus?: number;
	/** Answer the plan route with a 307 to the same path on a second loopback listener (after authenticating). */
	readonly planRedirect?: boolean;
	/** Answer the events route with a 307 to the same path on a second loopback listener (after authenticating). */
	readonly eventRedirect?: boolean;
}

const CryptoLive = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

const send = (response: ServerResponse, status: number, body?: unknown): void => {
	if (body === undefined) {
		response.writeHead(status).end();
		return;
	}
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};

/** Starts a server on a free loopback port and answers its origin. */
const listen = async (server: Server): Promise<string> => {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the fake bot has no TCP address");
	return `http://127.0.0.1:${address.port}`;
};

/** Closes a server, dropping its open connections first. */
const shut = async (server: Server): Promise<void> => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
};

/** The token of an `Authorization: Bearer <token>` header, if it is one. */
const bearerOf = (request: IncomingMessage): string | undefined => {
	const header = request.headers.authorization;
	if (header === undefined) return undefined;
	const match = /^Bearer (.+)$/i.exec(header);
	return match?.[1];
};

/**
 * Starts the fake bot on a free loopback port.
 *
 * @param options - the plans it serves and, optionally, the statuses it answers the bot routes with
 */
export const startFakeBot = async (options: FakeBotOptions): Promise<FakeBot> => {
	const runner = await Effect.runPromise(TestOidcRunner.make().pipe(Effect.provide(CryptoLive)));
	// One runtime for the runner's token route and for verifying, so the resolver (and its key cache) is built once.
	const runtime = ManagedRuntime.make(Layer.mergeAll(CryptoLive, runner.issuer.resolverLayer, runner.httpClient));

	let apiUrl = "";
	const planRequests: Array<{ readonly planId: string; readonly planVersion: string | undefined }> = [];
	const events: Array<unknown> = [];
	let elsewhere = 0;
	// The redirect target: another host as far as the action can tell. It answers nothing useful.
	const other: Server = createServer((_request, response) => {
		elsewhere += 1;
		send(response, 204);
	});
	const otherUrl = await listen(other);

	/** Whether the request carries a bearer JWT that verifies for this bot's audience. */
	const authenticated = async (request: IncomingMessage): Promise<boolean> => {
		const token = bearerOf(request);
		if (token === undefined) return false;
		return runtime.runPromise(
			ActionsOidc.verify(token, { audience: apiUrl }).pipe(
				Effect.as(true),
				Effect.catch(() => Effect.succeed(false)),
			),
		);
	};

	const redirect = (response: ServerResponse, pathname: string): void => {
		response.writeHead(307, { location: `${otherUrl}${pathname}` }).end();
	};

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = new URL(request.url ?? "/", "http://fake-bot.invalid");
		const method = request.method ?? "GET";

		if (method === "GET" && url.pathname === "/oidc/token") {
			// The runner's route is the kit's: ask it for the same request this one makes,
			// with the same bearer, and relay what it answers.
			const audience = url.searchParams.get("audience");
			const tokenRequest = HttpClientRequest.get(
				`${runner.env.ACTIONS_ID_TOKEN_REQUEST_URL}${audience === null ? "" : `&audience=${encodeURIComponent(audience)}`}`,
			).pipe(HttpClientRequest.setHeader("authorization", request.headers.authorization ?? ""));
			const answered = await runtime.runPromise(
				Effect.gen(function* () {
					const response = yield* (yield* HttpClient.HttpClient).execute(tokenRequest);
					return { status: response.status, body: yield* response.text };
				}),
			);
			response.writeHead(answered.status, { "content-type": "application/json" }).end(answered.body);
			return;
		}

		const route = /^\/plans\/([^/]+)(\/events)?$/.exec(url.pathname);
		if (route === null) return send(response, 404);
		const planId = decodeURIComponent(route[1] ?? "");
		const isEvents = route[2] !== undefined;

		if (!(await authenticated(request))) return send(response, 401, { message: "unauthorized" });

		if (!isEvents && method === "GET") {
			const version = request.headers["silk-plan-version"];
			planRequests.push({ planId, planVersion: Array.isArray(version) ? version.join(",") : version });
			if (options.planRedirect === true) return redirect(response, url.pathname);
			if (options.planStatus !== undefined) return send(response, options.planStatus);
			const plan = options.plans[planId];
			return plan === undefined ? send(response, 404) : send(response, 200, plan);
		}
		if (isEvents && method === "POST") {
			events.push(JSON.parse(await text(request)));
			if (options.eventRedirect === true) return redirect(response, url.pathname);
			return send(response, options.eventStatus ?? 204);
		}
		return send(response, 405);
	};

	const server: Server = createServer((request, response) => {
		handle(request, response).catch(() => {
			if (!response.headersSent) send(response, 500);
			else response.destroy();
		});
	});
	apiUrl = await listen(server);

	return {
		apiUrl,
		runnerEnv: {
			// The kit appends `&audience=`, so the URL must already carry a query string.
			ACTIONS_ID_TOKEN_REQUEST_URL: `${apiUrl}/oidc/token?api-version=2.0`,
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: runner.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "",
		},
		tokensMinted: () => runner.audiences().length,
		planRequests: () => [...planRequests],
		events: () => [...events],
		elsewhereRequests: () => elsewhere,
		close: async () => {
			await Promise.all([shut(server), shut(other)]);
			await runtime.dispose();
		},
	};
};
