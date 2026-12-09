/**
 * A fake Actions cache service: one loopback HTTP server that plays the runner's results backend (the Twirp
 * `CacheService`) and the blob storage its signed urls point at, so the action's cache runs end to end in the real
 * bundles with no network.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * It speaks exactly what the kit's `ActionCache` sends and reads, and nothing more: `CreateCacheEntry` (a key and
 * version that already exist answer `409`, as the real service does), a blob `PUT`, `FinalizeCacheEntryUpload`, and
 * `GetCacheEntryDownloadURL` (the exact key first, then each restore key as a prefix, newest entry first, and the
 * entry's key as `matchedKey`, which is what the kit reads to say a hit is exact) with a blob `GET`. It is the kit's protocol as the kit reads it, not GitHub's: it proves the action's wiring across `main` and
 * `post`, which a unit test over `ActionCache.layerTest` cannot, and says nothing about the real service. The bearer
 * is checked (`401` otherwise). No body is ever printed.
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { buffer, json } from "node:stream/consumers";

/** One entry the fake holds. */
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

/** The runtime token the fake accepts. Any string would do for the kit; the fake checks it is the one it handed out. */
const TOKEN = "fake-cache-runtime-token";

const SERVICE = "/twirp/github.actions.results.api.v1.CacheService/";

interface StoredEntry {
	readonly id: number;
	readonly key: string;
	readonly version: string;
	data: Buffer | undefined;
	finalized: boolean;
}

const send = (response: ServerResponse, status: number, body?: unknown): void => {
	response.statusCode = status;
	if (body === undefined) {
		response.end();
		return;
	}
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify(body));
};

/** Starts the fake on a free loopback port. */
export const startFakeCache = async (): Promise<FakeCache> => {
	const stored: Array<StoredEntry> = [];
	const calls: Array<string> = [];
	let origin = "";
	let lookupMisses = 0;

	const lookup = (key: string, restoreKeys: ReadonlyArray<string>, version: string) => {
		const live = stored.filter((entry) => entry.finalized && entry.version === version);
		const exact = live.find((entry) => entry.key === key);
		if (exact !== undefined) return exact;
		for (const rung of restoreKeys) {
			const found = live.filter((entry) => entry.key.startsWith(rung)).at(-1);
			if (found !== undefined) return found;
		}
		return undefined;
	};

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = request.url ?? "";
		if (url.startsWith("/blob/")) {
			const entry = stored.find((candidate) => candidate.id === Number(url.slice("/blob/".length).split("?")[0]));
			if (entry === undefined) return send(response, 404);
			if (request.method === "PUT") {
				entry.data = await buffer(request);
				return send(response, 201);
			}
			if (request.method === "GET" && entry.data !== undefined) {
				response.statusCode = 200;
				response.setHeader("content-type", "application/octet-stream");
				response.end(entry.data);
				return;
			}
			return send(response, 404);
		}
		if (request.method !== "POST" || !url.startsWith(SERVICE)) return send(response, 404);
		if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(response, 401);
		const method = url.slice(SERVICE.length);
		calls.push(method);
		const body = (await json(request)) as {
			readonly key: string;
			readonly version: string;
			readonly restore_keys?: ReadonlyArray<string>;
		};
		switch (method) {
			case "CreateCacheEntry": {
				if (stored.some((entry) => entry.key === body.key && entry.version === body.version)) {
					return send(response, 409);
				}
				const entry: StoredEntry = {
					id: stored.length + 1,
					key: body.key,
					version: body.version,
					data: undefined,
					finalized: false,
				};
				stored.push(entry);
				return send(response, 200, { ok: true, signedUploadUrl: `${origin}/blob/${entry.id}` });
			}
			case "FinalizeCacheEntryUpload": {
				const entry = stored.find((candidate) => candidate.key === body.key && candidate.version === body.version);
				if (entry === undefined || entry.data === undefined) return send(response, 200, { ok: false });
				entry.finalized = true;
				return send(response, 200, { ok: true, entryId: String(entry.id) });
			}
			case "GetCacheEntryDownloadURL": {
				const missed = lookupMisses > 0;
				if (missed) lookupMisses -= 1;
				const found = missed ? undefined : lookup(body.key, body.restore_keys ?? [], body.version);
				return found === undefined
					? send(response, 200, { ok: false })
					: send(response, 200, { ok: true, signedDownloadUrl: `${origin}/blob/${found.id}`, matchedKey: found.key });
			}
			default:
				return send(response, 404);
		}
	};

	const server: Server = createServer((request, response) => {
		handle(request, response).catch(() => {
			if (!response.headersSent) send(response, 500);
			else response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the fake cache has no port");
	origin = `http://127.0.0.1:${address.port}`;

	return {
		runnerEnv: { ACTIONS_RESULTS_URL: origin, ACTIONS_RUNTIME_TOKEN: TOKEN },
		entries: () =>
			stored.map((entry) => ({
				key: entry.key,
				version: entry.version,
				finalized: entry.finalized,
				bytes: entry.data?.byteLength ?? 0,
			})),
		calls: () => [...calls],
		missNextLookups: (count) => {
			lookupMisses = count;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
};
