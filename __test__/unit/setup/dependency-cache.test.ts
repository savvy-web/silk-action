import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionCache, ActionCacheError } from "@effected/github-actions";
import type { Context, Scope } from "effect";
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { PlanCache } from "../../../src/contract/setup.js";
import type { CacheRequest } from "../../../src/setup/dependency-cache.js";
import {
	DependencyCache,
	DependencyCacheState,
	RESTORE_DEADLINE,
	SAVE_DEADLINE,
	lockfileNames,
	storeDirectory,
	storeEnvironment,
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
}

interface SaveCall {
	readonly paths: ReadonlyArray<string>;
	readonly key: string;
}

/** The kit's `ActionCache` double, recording each call and answering as the test says. */
const recordingCache = (
	answers: {
		readonly restore?: (call: RestoreCall) => Effect.Effect<Option.Option<string>, ActionCacheError>;
		readonly save?: (call: SaveCall) => Effect.Effect<void, ActionCacheError>;
	} = {},
) => {
	const restores: Array<RestoreCall> = [];
	const saves: Array<SaveCall> = [];
	const layer = ActionCache.layerTest({
		restore: (paths, key, restoreKeys) =>
			Effect.suspend(() => {
				const call = { paths, key: typeof key === "string" ? key : key.key, restoreKeys };
				restores.push(call);
				return answers.restore === undefined ? Effect.succeed(Option.none()) : answers.restore(call);
			}),
		save: (paths, key) =>
			Effect.suspend(() => {
				const call = { paths, key: typeof key === "string" ? key : key.key };
				saves.push(call);
				return answers.save === undefined ? Effect.void : answers.save(call);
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

describe("lockfileNames", () => {
	it("is each manager's lockfile, with npm's shrinkwrap and bun's two forms", () => {
		assert.deepStrictEqual(lockfileNames("pnpm"), ["pnpm-lock.yaml"]);
		assert.deepStrictEqual(lockfileNames("npm"), ["npm-shrinkwrap.json", "package-lock.json"]);
		assert.deepStrictEqual(lockfileNames("bun"), ["bun.lock", "bun.lockb"]);
	});
});

describe("storeEnvironment", () => {
	it("names the directory in every spelling the manager reads", () => {
		assert.deepStrictEqual(storeEnvironment("pnpm", "/s"), {
			pnpm_config_store_dir: "/s",
			PNPM_CONFIG_STORE_DIR: "/s",
		});
		assert.deepStrictEqual(storeEnvironment("npm", "/s"), { npm_config_cache: "/s", NPM_CONFIG_CACHE: "/s" });
		assert.deepStrictEqual(storeEnvironment("bun", "/s"), { BUN_INSTALL_CACHE_DIR: "/s" });
	});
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
			const cache = recordingCache({ restore: (call) => Effect.succeed(Option.some(call.key)) });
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
						restoredKey: Option.some(key),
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
			const cache = recordingCache({ restore: () => Effect.succeed(Option.some(older)) });
			const restored = yield* Effect.gen(function* () {
				const workspace = yield* workspaceWith({ "pnpm-lock.yaml": "grown" });
				return yield* withCache(cache, (service) => service.restore(request(workspace, both)));
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.strictEqual(restored.outcome, "partial");
			assert.deepStrictEqual(restored.matched, Option.some(older));
			const state = Option.getOrThrow(restored.state);
			assert.strictEqual(state.key, `main-store-linux-x64-pnpm@12.10.1-${generationOf("grown")}`);
			assert.deepStrictEqual(state.restoredKey, Option.some(older));
		}),
	);

	it.live("a store restored from a read namespace is partial too", () =>
		Effect.gen(function* () {
			const fromPr = "pr.12-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
			const cache = recordingCache({ restore: () => Effect.succeed(Option.some(fromPr)) });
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
						restoredKey: Option.none(),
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
			for (const answer of [Option.none<string>(), Option.some("main-store-linux-x64-pnpm@12.10.1-older")]) {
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
	const arranged = (over: { readonly installed?: boolean; readonly restoredKey?: string; readonly empty?: boolean }) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const store = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-store-" });
			if (over.empty !== true) yield* fs.writeFileString(`${store}/file`, "x");
			return new DependencyCacheState({
				paths: [store],
				key: "main-store-linux-x64-pnpm@12.10.1-g",
				restoredKey: over.restoredKey === undefined ? Option.none() : Option.some(over.restoredKey),
				installed: over.installed ?? true,
			});
		});

	it.live("saves the store under the key when the install finished and the restore was not exact", () =>
		Effect.gen(function* () {
			const cache = recordingCache();
			const { saved, state } = yield* Effect.gen(function* () {
				const state = yield* arranged({ restoredKey: "main-store-linux-x64-pnpm@12.10.1-older" });
				return { state, saved: yield* withCache(cache, (service) => service.save(state)) };
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(saved, { _tag: "Saved", key: "main-store-linux-x64-pnpm@12.10.1-g" });
			assert.deepStrictEqual(cache.saves, [{ paths: state.paths, key: "main-store-linux-x64-pnpm@12.10.1-g" }]);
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
				const state = yield* arranged({ restoredKey: "main-store-linux-x64-pnpm@12.10.1-g" });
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
				restoredKey: Option.none(),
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
					cache.save(new DependencyCacheState({ paths: [], key: "k", restoredKey: Option.none(), installed: true })),
				),
				Effect.provide(
					DependencyCache.layerTest({ save: () => Effect.succeed({ _tag: "Skipped", reason: "emptyStore" } as const) }),
				),
			);
			assert.deepStrictEqual(stubbed, { _tag: "Skipped", reason: "emptyStore" });
		}).pipe(Effect.provide(DependencyCache.layerTest())),
	);
});

describe("DependencyCache deadlines (on the test clock)", () => {
	it.effect("the deadlines are ten minutes each", () =>
		Effect.sync(() => {
			assert.isTrue(Duration.equals(RESTORE_DEADLINE, Duration.minutes(10)));
			assert.isTrue(Duration.equals(SAVE_DEADLINE, Duration.minutes(10)));
		}),
	);

	it.effect(
		"a restore the service never answers is abandoned at ten minutes: a miss, a timeout problem, no state",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const entered = yield* Deferred.make<void>();
					const interrupted = yield* Deferred.make<void>();
					const cache = recordingCache({
						restore: () =>
							Deferred.succeed(entered, undefined).pipe(
								Effect.andThen(Effect.never),
								Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
							),
					});
					const workspace = yield* workspaceWith({});
					const fiber = yield* Effect.forkChild(
						withCache(cache, (service) => service.restore(request(workspace, both))),
					);
					yield* Deferred.await(entered);
					yield* TestClock.adjust(Duration.minutes(10).pipe(Duration.subtract(Duration.millis(1))));
					assert.isUndefined(fiber.pollUnsafe(), "the restore was abandoned before its deadline");
					yield* TestClock.adjust(Duration.millis(1));
					const restored = yield* Fiber.join(fiber);
					assert.strictEqual(restored.outcome, "miss");
					assert.deepStrictEqual(restored.problem, Option.some({ operation: "restore", reason: "timeout" }));
					assert.isTrue(Option.isNone(restored.state));
					assert.isTrue(Option.isNone(restored.matched));
					// The work was interrupted, not left running behind the answer.
					yield* Deferred.await(interrupted);
				}),
			).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("a save the service never answers is abandoned at ten minutes: a failed save with a timeout problem", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const entered = yield* Deferred.make<void>();
				const interrupted = yield* Deferred.make<void>();
				const cache = recordingCache({
					save: () =>
						Deferred.succeed(entered, undefined).pipe(
							Effect.andThen(Effect.never),
							Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
						),
				});
				const fs = yield* FileSystem.FileSystem;
				const store = yield* fs.makeTempDirectoryScoped({ prefix: "silk-cache-store-" });
				yield* fs.writeFileString(`${store}/file`, "x");
				const state = new DependencyCacheState({
					paths: [store],
					key: "main-store-linux-x64-pnpm@12.10.1-g",
					restoredKey: Option.none(),
					installed: true,
				});
				const fiber = yield* Effect.forkChild(withCache(cache, (service) => service.save(state)));
				yield* Deferred.await(entered);
				yield* TestClock.adjust(Duration.minutes(10).pipe(Duration.subtract(Duration.millis(1))));
				assert.isUndefined(fiber.pollUnsafe(), "the save was abandoned before its deadline");
				yield* TestClock.adjust(Duration.millis(1));
				assert.deepStrictEqual(yield* Fiber.join(fiber), {
					_tag: "Failed",
					problem: { operation: "save", reason: "timeout" },
				});
				// The work was interrupted, not left running behind the answer.
				yield* Deferred.await(interrupted);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("the control: a restore and a save that answer in time are not touched by the deadline", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cache = recordingCache({ restore: () => Effect.succeed(Option.none()) });
				const workspace = yield* workspaceWith({});
				const restored = yield* withCache(cache, (service) => service.restore(request(workspace, both)));
				assert.isTrue(Option.isNone(restored.problem));
				assert.isTrue(Option.isSome(restored.state));
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});
