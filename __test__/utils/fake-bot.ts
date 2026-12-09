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
 * - The runner's token route (the path and query of the kit's
 *   `ACTIONS_ID_TOKEN_REQUEST_URL`, `GET ...?api-version=2.0&audience=<aud>`)
 *   is the kit's `TestOidcRunner.handle`, a web-standard handler mounted on this
 *   server's own port. The kit checks the bearer (401 otherwise), applies the
 *   audience (the repository owner's URL when there is none), mints a token
 *   with its own `jti` and signs it as GitHub's issuer would, with a fresh key
 *   pair whose discovery document and JWKS are served in memory. This file only
 *   converts the request and the response between Node's and the web's shapes,
 *   and keeps each token the route minted (`tokensMinted`, `mintedTokens`).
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
 * `ActionsOidc.verify` accepts, served in memory, so nothing here reaches the
 * real GitHub.
 *
 * No request body or token is ever printed.
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { ActionsOidc } from "@effected/github";
import { TestOidcRunner } from "@effected/github-actions";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";

/** A running fake bot. */
export interface FakeBot {
	/** The bot's origin, `http://127.0.0.1:<port>`: the action's `api-url` and the token audience. */
	readonly apiUrl: string;
	/** `ACTIONS_ID_TOKEN_REQUEST_URL` and `_TOKEN`: pass as the runner's environment. */
	readonly runnerEnv: Readonly<Record<string, string>>;
	/** How many tokens the runner endpoint has issued. */
	readonly tokensMinted: () => number;
	/** Every token the runner endpoint has issued, in order: what no line of the action's output may carry. */
	readonly mintedTokens: () => ReadonlyArray<string>;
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

/** What the runner's token route answers with a 200. */
const TokenEnvelope = Schema.Struct({ value: Schema.String });

/** A Node request's headers as a web `Headers`. */
const toHeaders = (request: IncomingMessage): Headers => {
	const headers = new Headers();
	for (const [name, value] of Object.entries(request.headers)) {
		if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
	}
	return headers;
};

/**
 * Starts the fake bot on a free loopback port.
 *
 * @param options - the plans it serves and, optionally, the statuses it answers the bot routes with
 */
export const startFakeBot = async (options: FakeBotOptions): Promise<FakeBot> => {
	const runner = await Effect.runPromise(TestOidcRunner.make().pipe(Effect.provide(CryptoLive)));
	// One runtime for verifying, so the resolver (and its key cache) is built once.
	const runtime = ManagedRuntime.make(Layer.mergeAll(CryptoLive, runner.issuer.resolverLayer));
	const tokenRoute = new URL(runner.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "");
	const minted: Array<string> = [];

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

		if (url.pathname === tokenRoute.pathname) {
			// The runner's route is the kit's handler; this is the socket in front of it.
			const answered = await Effect.runPromise(
				runner.handle(new Request(`${apiUrl}${request.url ?? "/"}`, { method, headers: toHeaders(request) })),
			);
			const body = await answered.text();
			if (answered.status === 200) minted.push(Schema.decodeUnknownSync(TokenEnvelope)(JSON.parse(body)).value);
			response.writeHead(answered.status, { "content-type": "application/json" }).end(body);
			return;
		}

		const planRoute = /^\/plans\/([^/]+)(\/events)?$/.exec(url.pathname);
		if (planRoute === null) return send(response, 404);
		const planId = decodeURIComponent(planRoute[1] ?? "");
		const isEvents = planRoute[2] !== undefined;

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
			// The kit appends `&audience=`, so the URL must already carry a query string:
			// this server's origin with the path and query of the kit's own URL.
			ACTIONS_ID_TOKEN_REQUEST_URL: `${apiUrl}${tokenRoute.pathname}${tokenRoute.search}`,
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: runner.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "",
		},
		tokensMinted: () => runner.audiences().length,
		mintedTokens: () => [...minted],
		planRequests: () => [...planRequests],
		events: () => [...events],
		elsewhereRequests: () => elsewhere,
		close: async () => {
			await Promise.all([shut(server), shut(other)]);
			await runtime.dispose();
		},
	};
};
