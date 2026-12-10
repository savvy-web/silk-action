import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { ActionCacheHit, ActionCacheOptions } from "@effected/github-actions";
import { ActionCache, ActionCacheError, CacheKey } from "@effected/github-actions";
import type { Context, Scope } from "effect";
import { Duration, Effect, FileSystem, Layer, Option } from "effect";
import { PlanCache } from "../../../src/contract/setup.js";
import type { CacheRequest } from "../../../src/setup/dependency-cache.js";
import {
	DependencyCache,
	DependencyCacheState,
	RESTORE_DEADLINE,
	SAVE_DEADLINE,
	isOwnState,
	storeDirectory,
	storeKey,
	storeRung,
} from "../../../src/setup/dependency-cache.js";

const linux = { platform: "linux", arch: "x64" } as const;

/** The first 16 characters of what `@actions/glob`'s `hashFiles` computes for one file: sha256 of the file's sha256 digest. */
const generationOf = (content: string): string =>
	createHash("sha256").update(createHash("sha256").update(content).digest()).digest("hex").slice(0, 16);

interface RestoreCall {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
	readonly restoreKeys: ReadonlyArray<string> | undefined;
	readonly options: ActionCacheOptions | undefined;
}

interface SaveCall {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
	readonly options: ActionCacheOptions | undefined;
}

/** What the kit answers for a hit: the key the service named (or none) and whether it was the primary key. */
const hit = (matchedKey: string | undefined, exact: boolean): Option.Option<ActionCacheHit> =>
	Option.some({ matchedKey: matchedKey === undefined ? Option.none() : Option.some(matchedKey), exact });

/** The kit's `ActionCache` double, recording each call and answering as the test says. */
const recordingCache = (
	answers: {
		readonly restore?: (call: RestoreCall) => Effect.Effect<Option.Option<ActionCacheHit>, ActionCacheError>;
		readonly save?: (call: SaveCall) => Effect.Effect<"written" | "exists", ActionCacheError>;
	} = {},
) => {
	const restores: Array<RestoreCall> = [];
	const saves: Array<SaveCall> = [];
	const layer = ActionCache.layerTest({
		restore: (paths, key, restoreKeys, options) =>
			Effect.suspend(() => {
				const call = { paths, key: typeof key === "string" ? key : key.key, restoreKeys, options };
				restores.push(call);
				return answers.restore === undefined ? Effect.succeed(Option.none()) : answers.restore(call);
			}),
		save: (paths, key, options) =>
			Effect.suspend(() => {
				const call = { paths, key: typeof key === "string" ? key : key.key, options };
				saves.push(call);
				return answers.save === undefined ? Effect.succeed("written" as const) : answers.save(call);
			}),
	});
	return { layer, restores, saves };
};

/** The cache service over a recording `ActionCache` and the real Node file system. */
const withCache = <A, E>(
	cache: ReturnType<typeof recordingCache>,
	use: (
		service: Context.Service.Shape<typeof DependencyCache>,
	) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) =>
	Effect.scoped(Effect.flatMap(DependencyCache, use)).pipe(
		Effect.provide(DependencyCache.layerActions.pipe(Layer.provide(cache.layer))),
		Effect.provide(NodeServices.layer),
	);

/** A workspace, with `lockfile` written into it under `name` when given. */
const workspaceWith = (files: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-workspace-" });
		for (const [name, content] of Object.entries(files)) {
			yield* fs.writeFileString(`${workspace}/${name}`, content);
		}
		return workspace;
	});

const request = (workspace: string, cache: PlanCache, over: Partial<CacheRequest> = {}): CacheRequest => ({
	cache,
	manager: { name: "pnpm", version: "12.10.1", binDir: Option.none(), verified: false },
	workspace,
	host: linux,
	store: "/home/runner/.local/share/pnpm/store",
	...over,
});

const both = new PlanCache({ write: "main", read: ["main", "pr.12"] });

describe("storeDirectory", () => {
	// Verified against the real managers on 2026-12-09 (see docs/04-contract.md): in a clean environment the
	// kit's default is where each one puts its store, on macOS; the Linux rows are the kit's and the managers' documentation.
	for (const [manager, host, home, expected] of [
		["pnpm", linux, "/home/runner", "/home/runner/.local/share/pnpm/store"],
		["pnpm", { platform: "darwin", arch: "arm64" }, "/Users/runner", "/Users/runner/Library/pnpm/store"],
		["npm", linux, "/home/runner", "/home/runner/.npm"],
		["npm", { platform: "darwin", arch: "arm64" }, "/Users/runner", "/Users/runner/.npm"],
		["bun", linux, "/home/runner", "/home/runner/.bun/install/cache"],
		["bun", { platform: "darwin", arch: "x64" }, "/Users/runner", "/Users/runner/.bun/install/cache"],
	] as const) {
		it(`${manager} on ${host.platform} is ${expected}`, () => {
			assert.strictEqual(storeDirectory(manager, host, home), expected);
		});
	}
});

// The names the generation hashes are the kit's table (`PackageManagerLockfile.filenames`), so what is pinned here is
// what the key does with each: a lockfile of the manager under any of its spellings names the generation, and a file
// only another manager writes does not. The hash is `@actions/glob`'s, computed here with `node:crypto`.
describe("the lockfiles that name a generation", () => {
	/** `hashFiles` over several files: sha256 of the sha256 digests of each, in path order. */
	const generationOfFiles = (contents: ReadonlyArray<string>): string => {
		const hash = createHash("sha256");
		for (const content of contents) hash.update(createHash("sha256").update(content).digest());
		return hash.digest("hex").slice(0, 16);
	};

	const generationFor = (manager: "npm" | "pnpm" | "bun", files: Readonly<Record<string, string>>) =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith(files);
				return yield* withCache(cache, (service) =>
					service.restore(
						request(workspace, both, {
							manager: { name: manager, version: "1.2.3", binDir: Option.none(), verified: false },
						}),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			return cache.restores[0]?.key.split("-").at(-1);
		});

	for (const [manager, file] of [
		["pnpm", "pnpm-lock.yaml"],
		["npm", "package-lock.json"],
		["npm", "npm-shrinkwrap.json"],
		["bun", "bun.lock"],
		["bun", "bun.lockb"],
	] as const) {
		it.live(`${file} names ${manager}'s generation`, () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* generationFor(manager, { [file]: "contents" }), generationOf("contents"));
			}),
		);
	}

	it.live("a file only another manager writes names nothing", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* generationFor("pnpm", { "package-lock.json": "n", "bun.lock": "b" }), "nolock");
			assert.strictEqual(yield* generationFor("npm", { "pnpm-lock.yaml": "p", "bun.lockb": "b" }), "nolock");
			assert.strictEqual(yield* generationFor("bun", { "pnpm-lock.yaml": "p", "npm-shrinkwrap.json": "n" }), "nolock");
		}),
	);

	// npm reads the shrinkwrap in place of the lockfile when both exist, so both count, and the answer is the hash of
	// both in path order whatever order the kit's table lists them in.
	it.live("both of npm's and both of bun's count together, in path order", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* generationFor("npm", { "package-lock.json": "lock", "npm-shrinkwrap.json": "wrap" }),
				generationOfFiles(["wrap", "lock"]),
			);
			assert.strictEqual(
				yield* generationFor("bun", { "bun.lockb": "binary", "bun.lock": "text" }),
				generationOfFiles(["text", "binary"]),
			);
		}),
	);
});

describe("the key", () => {
	const identity = { namespace: "main", platform: "linux", arch: "x64", manager: "pnpm", version: "12.10.1" } as const;

	it("is the namespace, store, platform, architecture, manager at version and generation, in that order", () => {
		assert.strictEqual(storeKey(identity, "abc"), "main-store-linux-x64-pnpm@12.10.1-abc");
		assert.strictEqual(storeRung(identity), "main-store-linux-x64-pnpm@12.10.1-");
	});

	it("every part of the identity is in the key, and no branch is", () => {
		const base = storeKey(identity, "g");
		for (const changed of [
			{ ...identity, namespace: "pr.12" },
			{ ...identity, platform: "darwin" },
			{ ...identity, arch: "arm64" },
			{ ...identity, manager: "npm" },
			{ ...identity, version: "12.10.2" },
		] as const) {
			assert.notStrictEqual(storeKey(changed, "g"), base);
		}
		assert.deepStrictEqual(Object.keys(identity).sort(), ["arch", "manager", "namespace", "platform", "version"]);
	});

	it("a pre-release's key is not under the release's rung, so a prefix match cannot cross versions", () => {
		const release = storeRung(identity);
		const prerelease = storeKey({ ...identity, version: "12.10.1-beta.1" }, "g");
		assert.isFalse(prerelease.startsWith(release), `${prerelease} starts with ${release}`);
		assert.isFalse(storeKey(identity, "g").startsWith(storeRung({ ...identity, version: "12.10.1-beta.1" })));
	});

	it("a pre-release's `-` is written with the kit's encodeSegment, and nothing else about the key moves", () => {
		assert.strictEqual(
			storeKey({ ...identity, version: "12.10.1-beta.1" }, "g"),
			"main-store-linux-x64-pnpm@12.10.1%2Dbeta.1-g",
		);
		assert.strictEqual(CacheKey.encodeSegment("pnpm@12.10.1-beta.1"), "pnpm@12.10.1%2Dbeta.1");
		// The common case has nothing to encode, so the key stays readable.
		assert.strictEqual(CacheKey.encodeSegment("pnpm@12.10.1"), "pnpm@12.10.1");
		// One to one: a version that already holds the escape cannot be confused with a pre-release.
		assert.notStrictEqual(
			storeKey({ ...identity, version: "12.10.1%2Dbeta.1" }, "g"),
			storeKey({ ...identity, version: "12.10.1-beta.1" }, "g"),
		);
	});

	it("the segments that are not encoded cannot hold a character encodeSegment would change", () => {
		for (const closed of ["store", "linux", "darwin", "x64", "arm64", "nolock", "0123456789abcdef"]) {
			assert.strictEqual(CacheKey.encodeSegment(closed), closed);
		}
		// The namespace is encoded too; its pattern keeps it unchanged today.
		assert.strictEqual(CacheKey.encodeSegment("pr.12_a"), "pr.12_a");
	});

	it("one namespace's rung is not under another's", () => {
		assert.isFalse(storeKey({ ...identity, namespace: "main.x" }, "g").startsWith(storeRung(identity)));
	});
});

describe("DependencyCache restore over the Actions cache", () => {
	it.live(
		"asks for the write key and, as restore keys, each namespace's newest store: write first, then the reads",
		() =>
			Effect.gen(function* () {
				const cache = recordingCache();
				const lock = "lockfileVersion: '9.0'\n";
				const restored = yield* Effect.gen(function* () {
					const workspace = yield* workspaceWith({ "pnpm-lock.yaml": lock });
					return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
				const generation = generationOf(lock);
				assert.deepStrictEqual(cache.restores, [
					{
						paths: ["/home/runner/.local/share/pnpm/store"],
						key: `main-store-linux-x64-pnpm@12.10.1-${generation}`,
						restoreKeys: ["main-store-linux-x64-pnpm@12.10.1-", "pr.12-store-linux-x64-pnpm@12.10.1-"],
						options: { timeout: RESTORE_DEADLINE },
					},
				]);
				assert.strictEqual(restored.outcome, "miss");
			}),
	);

	it.live("a restore key never carries the generation", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "a" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			const [call] = cache.restores;
			const generation = generationOf("a");
			assert.isDefined(call);
			assert.include(call?.key ?? "", generation);
			for (const rung of call?.restoreKeys ?? []) {
				assert.notInclude(rung, generation);
				assert.isTrue(rung.endsWith("-"));
			}
		}),
	);

	it.live("an unchanged lockfile is an exact hit, which is the key itself", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ restore: (call) => Effect.succeed(hit(call.key, true)) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "same" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "exact");
			const key = `main-store-linux-x64-pnpm@12.10.1-${generationOf("same")}`;
			assert.deepStrictEqual(restored.matched, Option.some(key));
			assert.deepStrictEqual(
				restored.state,
				Option.some(
					new DependencyCacheState({
						paths: ["/home/runner/.local/share/pnpm/store"],
						key,
						exact: true,
						installed: false,
					}),
				),
			);
			assert.isTrue(Option.isNone(restored.problem));
		}),
	);

	it.live("a changed lockfile restores the same identity's older store: partial, and the state keeps the new key", () =>
		Effect.gen(function* () {
			const older = "main-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
			const cache = recordingCache({ restore: () => Effect.succeed(hit(older, false)) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "grown" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "partial");
			assert.deepStrictEqual(restored.matched, Option.some(older));
			const state = Option.getOrThrow(restored.state);
			assert.strictEqual(state.key, `main-store-linux-x64-pnpm@12.10.1-${generationOf("grown")}`);
			assert.isFalse(state.exact);
		}),
	);

	// The kit says `exact`; the key's text is not compared here. A double that names the primary key but says
	// `exact: false` is partial (the kit's word wins), and one that says `exact: true` is exact whatever it named.
	it.live("exact is the kit's word, not a comparison of the matched key with the primary key", () =>
		Effect.gen(function* () {
			for (const [named, exact, outcome] of [
				["primary", false, "partial"],
				["other", true, "exact"],
			] as const) {
				const cache = recordingCache({
					restore: (call) => Effect.succeed(hit(named === "primary" ? call.key : `${call.key}x`, exact)),
				});
				const restored = yield* Effect.gen(function* () {
					const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "k" });
					return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
				assert.strictEqual(restored.outcome, outcome);
				assert.strictEqual(Option.getOrThrow(restored.state).exact, exact);
			}
		}),
	);

	it.live("a hit the service did not name is partial with no matched key, and the state is not exact", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ restore: () => Effect.succeed(hit(undefined, false)) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "k" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "partial");
			assert.deepStrictEqual(restored.matched, Option.none());
			assert.isFalse(Option.getOrThrow(restored.state).exact);
		}),
	);

	it.live("a store restored from a read namespace is partial too", () =>
		Effect.gen(function* () {
			const fromPr = "pr.12-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
			const cache = recordingCache({ restore: () => Effect.succeed(hit(fromPr, false)) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "x" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "partial");
		}),
	);

	it.live("no lockfile gives the generation nolock", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(cache.restores[0]?.key, "main-store-linux-x64-pnpm@12.10.1-nolock");
		}),
	);

	it.live("only the manager's own lockfile counts: a pnpm lockfile does not name an npm store's generation", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "p", "package-lock.json": "n" });
				return yield* withCache(cache, (service) =>
					service.restore(
						request(workspace, both, {
							manager: { name: "npm", version: "11.2.0", binDir: Option.none(), verified: false },
						}),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(cache.restores[0]?.key, `main-store-linux-x64-npm@11.2.0-${generationOf("n")}`);
		}),
	);

	// The real-runner cache chain checks this repository out under `action/` in the same workspace, so lockfiles sit
	// below the root. The name is matched at the root only (probed with the kit's `CacheKey.hashMatching`).
	it.live("only the workspace root's lockfile counts: one nested below it changes nothing", () =>
		Effect.gen(function* () {
			const keyFor = (files: Readonly<Record<string, string>>) =>
				Effect.gen(function* () {
					const cache = recordingCache();
					yield* Effect.gen(function* () {
						const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "root" });
						const fs = yield* FileSystem.FileSystem;
						for (const [name, content] of Object.entries(files)) {
							yield* fs.makeDirectory(`${workspace}/${name.split("/").slice(0, -1).join("/")}`, { recursive: true });
							yield* fs.writeFileString(`${workspace}/${name}`, content);
						}
						return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
					}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
					return cache.restores[0]?.key;
				});
			const alone = yield* keyFor({});
			assert.strictEqual(alone, `main-store-linux-x64-pnpm@12.10.1-${generationOf("root")}`);
			assert.strictEqual(yield* keyFor({ "sub/pnpm-lock.yaml": "nested" }), alone);
			assert.strictEqual(yield* keyFor({ "sub/pnpm-lock.yaml": "another nested" }), alone);
			assert.strictEqual(yield* keyFor({ "action/sub/deeper/pnpm-lock.yaml": "deep" }), alone);
		}),
	);

	it.live("a read-only plan restores from its reads, in order, and keeps no state to save", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) =>
					service.restore(request(workspace, new PlanCache({ read: ["main", "pr.12"] }))),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(cache.restores[0]?.restoreKeys, [
				"main-store-linux-x64-pnpm@12.10.1-",
				"pr.12-store-linux-x64-pnpm@12.10.1-",
			]);
			assert.strictEqual(cache.restores[0]?.key, "main-store-linux-x64-pnpm@12.10.1-nolock");
			assert.isTrue(Option.isNone(restored.state));
			assert.strictEqual(restored.outcome, "miss");
		}),
	);

	it.live("a write with no reads restores the write namespace's newest store alone", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) =>
					service.restore(request(workspace, new PlanCache({ write: "deps", read: [] }))),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(cache.restores[0]?.restoreKeys, ["deps-store-linux-x64-pnpm@12.10.1-"]);
		}),
	);

	it.live("a read that is also the write is asked for once", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) =>
					service.restore(request(workspace, new PlanCache({ write: "main", read: ["pr.12", "main", "other"] }))),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(cache.restores[0]?.restoreKeys, [
				"main-store-linux-x64-pnpm@12.10.1-",
				"pr.12-store-linux-x64-pnpm@12.10.1-",
				"other-store-linux-x64-pnpm@12.10.1-",
			]);
		}),
	);

	it.live("a miss keeps the state a save needs, with nothing restored and nothing installed", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(
				restored.state,
				Option.some(
					new DependencyCacheState({
						paths: ["/home/runner/.local/share/pnpm/store"],
						key: "main-store-linux-x64-pnpm@12.10.1-nolock",
						exact: false,
						installed: false,
					}),
				),
			);
			assert.deepStrictEqual(restored.matched, Option.none());
		}),
	);

	// A restore that did not complete may have left a store half extracted (`archiveFailed`), and the install then
	// runs on top of it: `post` must not save that under a key that can never be replaced. So no failure of any
	// kind leaves state, even though this plan has a `write` namespace and a clean miss would.
	for (const [reason, status] of [
		["archiveFailed", undefined],
		["unreachable", undefined],
		["refused", 503],
		["transferFailed", undefined],
		["misconfigured", undefined],
		["timedOut", undefined],
	] as const) {
		it.live(`a restore that fails as ${reason} is a problem and a miss, and keeps no state`, () =>
			Effect.gen(function* () {
				const cache = recordingCache({
					restore: () =>
						Effect.fail(
							new ActionCacheError({ reason, ...(status === undefined ? {} : { status }), detail: "secret-body" }),
						),
				});
				const restored = yield* Effect.gen(function* () {
					const workspace = yield* workspaceWith({});
					return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
				assert.strictEqual(restored.outcome, "miss");
				assert.deepStrictEqual(
					restored.problem,
					Option.some({ operation: "restore", reason, ...(status === undefined ? {} : { status }) }),
				);
				assert.isTrue(Option.isNone(restored.state));
				// The problem is a closed set: nothing the backend said is in it.
				assert.notInclude(JSON.stringify(restored.problem), "secret-body");
			}),
		);
	}

	it.live("the control: a clean miss and a clean hit keep their state", () =>
		Effect.gen(function* () {
			for (const answer of [Option.none<ActionCacheHit>(), hit("main-store-linux-x64-pnpm@12.10.1-older", false)]) {
				const cache = recordingCache({ restore: () => Effect.succeed(answer) });
				const restored = yield* Effect.gen(function* () {
					const workspace = yield* workspaceWith({});
					return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
				assert.isTrue(Option.isSome(restored.state));
			}
		}),
	);

	it.live("a workspace that cannot be read is a problem and a miss, with no backend call and no state", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const restored = yield* withCache(cache, (service) => service.restore(request("/silk/no/such/workspace", both)));
			assert.strictEqual(restored.outcome, "miss");
			assert.deepStrictEqual(restored.problem, Option.some({ operation: "key", reason: "lockfile" }));
			assert.deepStrictEqual(cache.restores, []);
			assert.isTrue(Option.isNone(restored.state));
		}),
	);
});

describe("DependencyCache save over the Actions cache", () => {
	/** A store directory holding one file, and the state a main run would have left for it. */
	const arranged = (over: { readonly installed?: boolean; readonly exact?: boolean; readonly empty?: boolean }) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const store = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-store-" });
			if (over.empty !== true) yield* fs.writeFileString(`${store}/file`, "x");
			return new DependencyCacheState({
				paths: [store],
				key: "main-store-linux-x64-pnpm@12.10.1-g",
				exact: over.exact ?? false,
				installed: over.installed ?? true,
			});
		});

	it.live("saves the store under the key when the install finished and the restore was not exact", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const { saved, state } = yield* Effect.gen(function* () {
				const state = yield* arranged({});
				return { state, saved: yield* withCache(cache, (service) => service.save(state)) };
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, {
				_tag: "Saved",
				key: "main-store-linux-x64-pnpm@12.10.1-g",
				result: "written",
			});
			assert.deepStrictEqual(cache.saves, [
				{
					paths: state.paths.map(ActionCache.literalPath),
					key: "main-store-linux-x64-pnpm@12.10.1-g",
					options: { timeout: SAVE_DEADLINE },
				},
			]);
		}),
	);

	it.live("a key the service already holds is saved as exists, and says so", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ save: () => Effect.succeed("exists") });
			const saved = yield* Effect.gen(function* () {
				const state = yield* arranged({});
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, {
				_tag: "Saved",
				key: "main-store-linux-x64-pnpm@12.10.1-g",
				result: "exists",
			});
		}),
	);

	it.live("saves after a miss too", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const saved = yield* Effect.gen(function* () {
				const state = yield* arranged({});
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(saved._tag, "Saved");
			assert.strictEqual(cache.saves.length, 1);
		}),
	);

	it.live("does not save when the install did not finish", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const saved = yield* Effect.gen(function* () {
				const state = yield* arranged({ installed: false });
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, { _tag: "Skipped", reason: "notInstalled" });
			assert.deepStrictEqual(cache.saves, []);
		}),
	);

	it.live("does not save after an exact hit: the entry is the store already", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const saved = yield* Effect.gen(function* () {
				const state = yield* arranged({ exact: true });
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, { _tag: "Skipped", reason: "restoredExactly" });
			assert.deepStrictEqual(cache.saves, []);
		}),
	);

	it.live("does not save a store directory that is not there or is empty", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const missing = new DependencyCacheState({
				paths: ["/silk/no/such/store"],
				key: "k",
				exact: false,
				installed: true,
			});
			const savedMissing = yield* withCache(cache, (service) => service.save(missing));
			assert.deepStrictEqual(savedMissing, { _tag: "Skipped", reason: "emptyStore" });
			const savedEmpty = yield* Effect.gen(function* () {
				const state = yield* arranged({ empty: true });
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(savedEmpty, { _tag: "Skipped", reason: "emptyStore" });
			assert.deepStrictEqual(cache.saves, []);
		}),
	);

	it.live("a save the backend refuses is a problem, not a failure", () =>
		Effect.gen(function* () {
			const cache = recordingCache({
				save: () => Effect.fail(new ActionCacheError({ reason: "unreachable", detail: "secret-detail" })),
			});
			const saved = yield* Effect.gen(function* () {
				const state = yield* arranged({});
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, { _tag: "Failed", problem: { operation: "save", reason: "unreachable" } });
			assert.notInclude(JSON.stringify(saved), "secret-detail");
		}),
	);
});

describe("DependencyCache.makeTest", () => {
	it.effect("a member nobody stubbed dies loudly instead of answering", () =>
		Effect.gen(function* () {
			const service = yield* DependencyCache;
			const restored = yield* Effect.exit(service.restore(request("/w", both)));
			assert.isTrue(restored._tag === "Failure");
			const stubbed = yield* DependencyCache.pipe(
				Effect.flatMap((cache) =>
					cache.save(new DependencyCacheState({ paths: [], key: "k", exact: false, installed: true })),
				),
				Effect.provide(
					DependencyCache.layerTest({ save: () => Effect.succeed({ _tag: "Skipped", reason: "emptyStore" } as const) }),
				),
			);
			assert.deepStrictEqual(stubbed, { _tag: "Skipped", reason: "emptyStore" });
		}).pipe(Effect.provide(DependencyCache.layerTest())),
	);
});

describe("DependencyCache deadlines (the kit's timeout)", () => {
	it.effect("the deadlines are ten minutes each", () =>
		Effect.sync(() => {
			assert.isTrue(Duration.equals(RESTORE_DEADLINE, Duration.minutes(10)));
			assert.isTrue(Duration.equals(SAVE_DEADLINE, Duration.minutes(10)));
		}),
	);

	it.live("both calls are given the ten minutes as the kit's own timeout, and nothing else", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				const fs = yield* FileSystem.FileSystem;
				const store = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-store-" });
				yield* fs.writeFileString(`${store}/file`, "x");
				yield* withCache(cache, (service) =>
					service.save(new DependencyCacheState({ paths: [store], key: "k", exact: false, installed: true })),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			// `requestTimeout` and `stallTimeout` stay the kit's defaults: they are not in the options at all.
			assert.deepStrictEqual(cache.restores[0]?.options, { timeout: RESTORE_DEADLINE });
			assert.deepStrictEqual(cache.saves[0]?.options, { timeout: SAVE_DEADLINE });
		}),
	);

	it.live("a restore that fails timedOut is one problem, a miss and no state, like any other failure", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ restore: () => Effect.fail(new ActionCacheError({ reason: "timedOut" })) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "miss");
			assert.deepStrictEqual(restored.problem, Option.some({ operation: "restore", reason: "timedOut" }));
			assert.isTrue(Option.isNone(restored.state));
			assert.isTrue(Option.isNone(restored.matched));
		}),
	);

	it.live("a save that fails timedOut is a failed save with that problem, not a failure", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ save: () => Effect.fail(new ActionCacheError({ reason: "timedOut" })) });
			const saved = yield* Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const store = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-store-" });
				yield* fs.writeFileString(`${store}/file`, "x");
				const state = new DependencyCacheState({ paths: [store], key: "k", exact: false, installed: true });
				return yield* withCache(cache, (service) => service.save(state));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, { _tag: "Failed", problem: { operation: "save", reason: "timedOut" } });
		}),
	);

	it.live("the control: a restore and a save that answer are not touched by the deadline", () =>
		Effect.gen(function* () {
			const cache = recordingCache({ restore: () => Effect.succeed(Option.none()) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.isTrue(Option.isNone(restored.problem));
			assert.isTrue(Option.isSome(restored.state));
		}),
	);
});

describe("DependencyCache paths", () => {
	// A directory with glob characters in its name is cached as written, not globbed: both calls get it escaped,
	// and the state keeps the plain directory (the empty-store check reads it).
	const odd = "/home/ru[nn]er/.local/share/pnpm/store";

	it.live(
		"restore and save are given the store escaped with ActionCache.literalPath, so the entry versions agree",
		() =>
			Effect.gen(function* () {
				const cache = recordingCache();
				const state = yield* Effect.gen(function* () {
					const workspace = yield* workspaceWith({});
					const restored = yield* withCache(cache, (service) =>
						service.restore(request(workspace, both, { store: odd })),
					);
					return Option.getOrThrow(restored.state);
				}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
				assert.deepStrictEqual(state.paths, [odd]);
				assert.deepStrictEqual(cache.restores[0]?.paths, [ActionCache.literalPath(odd)]);
				assert.notStrictEqual(ActionCache.literalPath(odd), odd);
				const fs = yield* FileSystem.FileSystem;
				const real = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-[store]-" });
				yield* fs.writeFileString(`${real}/file`, "x");
				yield* withCache(cache, (service) =>
					service.save(new DependencyCacheState({ paths: [real], key: "k", exact: false, installed: true })),
				);
				assert.deepStrictEqual(cache.saves[0]?.paths, [ActionCache.literalPath(real)]);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);
});

describe("isOwnState", () => {
	const home = "/home/runner";

	/** The state `main` writes, derived by running the code that writes it, not by hand. */
	const writtenBy = (cache: PlanCache, over: Partial<CacheRequest> = {}) =>
		Effect.gen(function* () {
			const recording = recordingCache();
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({});
				return yield* withCache(recording, (service) =>
					service.restore(request(workspace, cache, { store: storeDirectory("pnpm", linux, home), ...over })),
				);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			return yield* Option.match(restored.state, {
				onNone: () => Effect.die(new Error("the restore left no state")),
				onSome: Effect.succeed,
			});
		});

	const changed = (state: DependencyCacheState, over: Partial<ConstructorParameters<typeof DependencyCacheState>[0]>) =>
		new DependencyCacheState({ ...state, ...over });

	it.live("the state main writes passes, for each manager, host and a pre-release version", () =>
		Effect.gen(function* () {
			for (const [manager, host, version] of [
				["pnpm", linux, "12.10.1"],
				["npm", linux, "11.1.0"],
				["bun", linux, "1.2.3"],
				["pnpm", { platform: "darwin", arch: "arm64" }, "12.10.1"],
				["pnpm", linux, "12.10.1-beta.1"],
			] as const) {
				const state = yield* writtenBy(both, {
					host,
					manager: { name: manager, version, binDir: Option.none(), verified: false },
					store: storeDirectory(manager, host, home),
				});
				assert.isTrue(isOwnState(state, host, home), `${manager} ${version} on ${host.platform}: ${state.key}`);
			}
		}),
	);

	it("a namespace that holds a `-` is written encoded, and the state main wrote for it passes", () => {
		// The plan's own pattern has no `-`; the key function accepts one, writing it with `encodeSegment`.
		const key = storeKey(
			{ namespace: "a-b", platform: "linux", arch: "x64", manager: "pnpm", version: "12.10.1" },
			"nolock",
		);
		assert.strictEqual(key, "a%2Db-store-linux-x64-pnpm@12.10.1-nolock");
		const state = new DependencyCacheState({
			paths: [storeDirectory("pnpm", linux, home)],
			key,
			exact: false,
			installed: true,
		});
		assert.isTrue(isOwnState(state, linux, home));
		// The raw spelling is not the one main writes: a `-` in the namespace would add a segment.
		assert.isFalse(isOwnState(changed(state, { key: "a-b-store-linux-x64-pnpm@12.10.1-nolock" }), linux, home));
	});

	it.live("refuses what main does not write", () =>
		Effect.gen(function* () {
			const state = yield* writtenBy(both);
			const store = storeDirectory("pnpm", linux, home);
			const refused: ReadonlyArray<
				readonly [string, DependencyCacheState, typeof linux | { platform: "darwin"; arch: "x64" }, string]
			> = [
				["a second path", changed(state, { paths: [store, "/home/runner/.ssh"] }), linux, home],
				["a path that is not the store", changed(state, { paths: ["/home/runner/.ssh"] }), linux, home],
				["the store of the home it does not run in", state, linux, "/home/other"],
				["no path", changed(state, { paths: [] }), linux, home],
				["another platform", changed(state, { key: state.key.replace("-linux-", "-darwin-") }), linux, home],
				["another architecture", changed(state, { key: state.key.replace("-x64-", "-arm64-") }), linux, home],
				["a host that is not the key's", state, { platform: "darwin", arch: "x64" }, home],
				["an unknown manager", changed(state, { key: state.key.replace("pnpm@", "yarn@") }), linux, home],
				[
					"a manager other than the one whose store the path is",
					changed(state, { key: state.key.replace("pnpm@", "npm@") }),
					linux,
					home,
				],
				["a key with no -store- segment", changed(state, { key: "setup-node-linux-x64-anything" }), linux, home],
				["a key with an extra segment", changed(state, { key: `${state.key}-more` }), linux, home],
				["a key with no generation", changed(state, { key: state.key.replace(/-[^-]+$/u, "-") }), linux, home],
				[
					"a key with no manager version",
					changed(state, { key: state.key.replace("pnpm@12.10.1", "pnpm@") }),
					linux,
					home,
				],
				["a key with no namespace", changed(state, { key: state.key.replace(/^[^-]+/u, "") }), linux, home],
				[
					"a key with a comma in its namespace",
					changed(state, { key: state.key.replace(/^[^-]+/u, "a,b") }),
					linux,
					home,
				],
				[
					"an encoding spelt in lower case",
					changed(state, { key: "a%2db-store-linux-x64-pnpm@12.10.1-nolock" }),
					linux,
					home,
				],
				[
					"a manager with no version separator",
					changed(state, { key: state.key.replace("pnpm@12.10.1", "pnpmX") }),
					linux,
					home,
				],
				[
					"a key too long for the kit to build",
					changed(state, { key: `${"x".repeat(600)}${state.key.slice(state.key.indexOf("-store-"))}` }),
					linux,
					home,
				],
				["an empty key", changed(state, { key: "" }), linux, home],
			];
			for (const [name, forged, host, directory] of refused) {
				assert.isFalse(isOwnState(forged, host, directory), name);
			}
		}),
	);
});
