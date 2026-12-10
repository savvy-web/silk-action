/**
 * A fake Actions cache service on a loopback port: the kit's `TestActionCacheService` (the runner's results backend
 * and the blob storage its signed urls point at, in memory) behind a real HTTP server, so the action's cache runs end
 * to end in the real bundles with no network.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * The protocol, the signed urls, the bearer check (`401`), the `409` on a second reserve and the entry bookkeeping are
 * the kit's. This file only converts a request and a response between Node's shapes and the web's, which is what the
 * kit's `handle` is written for, and starts the server. It proves the action's wiring across `main` and `post`, which
 * a unit test over `ActionCache.layerTest` cannot, and says nothing about the real service. No body is ever printed.
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { TestActionCacheService } from "@effected/github-actions";
import { Effect } from "effect";
import { toHeaders } from "./http.js";

/** One entry the service holds. */
export interface FakeCacheEntry {
	readonly key: string;
	readonly version: string;
	readonly finalized: boolean;
	readonly bytes: number;
}

/** A running fake cache service. */
export interface FakeCache {
	/** `ACTIONS_RESULTS_URL` and `ACTIONS_RUNTIME_TOKEN`: pass as the runner's environment. */
	readonly runnerEnv: Readonly<Record<string, string>>;
	/** Every entry, in creation order. */
	readonly entries: () => ReadonlyArray<FakeCacheEntry>;
	/** Every Twirp method called, in arrival order. */
	readonly calls: () => ReadonlyArray<string>;
	/** Answers the next `count` lookups as a miss whatever it holds: another job writing between a restore and a save. */
	readonly missNextLookups: (count: number) => void;
	/** Stops the server. */
	readonly close: () => Promise<void>;
}

/** Starts the service on a free loopback port. */
export const startFakeCache = async (): Promise<FakeCache> => {
	const service = await Effect.runPromise(TestActionCacheService.make());
	let origin = "";

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const method = request.method ?? "GET";
		const init: RequestInit = { method, headers: toHeaders(request) };
		if (method !== "GET" && method !== "HEAD") init.body = new Uint8Array(await buffer(request));
		const answered = await Effect.runPromise(service.handle(new Request(`${origin}${request.url ?? "/"}`, init)));
		const headers: Record<string, string> = {};
		answered.headers.forEach((value, name) => {
			headers[name] = value;
		});
		response.writeHead(answered.status, headers).end(Buffer.from(await answered.arrayBuffer()));
	};

	const server: Server = createServer((request, response) => {
		handle(request, response).catch(() => {
			if (!response.headersSent) response.writeHead(500).end();
			else response.destroy();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the fake cache has no port");
	origin = `http://127.0.0.1:${address.port}`;

	return {
		runnerEnv: service.envFor(origin),
		entries: () =>
			service.entries().map((entry) => ({
				key: entry.key,
				version: entry.version,
				finalized: entry.finalized,
				bytes: entry.size,
			})),
		calls: () => service.calls(),
		missNextLookups: service.missNextLookups,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
};
