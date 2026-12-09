/**
 * The dependency cache: the package manager's store, restored before the install and saved after it.
 *
 * @remarks
 * **What a store is, and why the key is what it is.** The owner's reasoning, which the key follows:
 *
 * - A store is identified by the operating system and the package manager version (and the CPU, which the
 *   native packages in a store depend on), under the plan's namespace. No lockfile and no branch identify one.
 * - A store only gains what it needs. A newer lockfile adds packages to it and never takes the old ones away,
 *   so the newest store of an identity is the best place to start, and it is saved again after it grew.
 * - It eventually invalidates and rehydrates. A new manager version is a new store, and so a new start. Within
 *   one version nothing prunes: the newest store holds everything the older ones held, so it never sheds a stale
 *   package, and every lockfile change adds one more entry. This action deletes none of them. The repository's cache
 *   budget and its eviction of the least recently used entries do the pruning.
 *
 * The key is therefore `<namespace>-store-<platform>-<arch>-<manager>@<version>-<generation>`. The first five
 * segments are the {@link StoreIdentity}. **The generation is a property of this backend, not of the store**:
 * the Actions cache cannot overwrite an entry, so a store that grew needs a new entry to be saved into. The
 * generation is the hash of the manager's lockfile in the workspace (a changed lockfile is the only way a store
 * gains anything), or `nolock` when there is none. A backend that can overwrite drops it. The restore keys are
 * the identity alone, each ending in the separator, so a restore finds the newest store of the identity:
 * the write namespace's first, then each other read namespace's, in the plan's order. With `nolock` an exact
 * hit never saves again, which is accepted: a workspace with no lockfile has nothing stable to cache.
 *
 * A restore key is a prefix match, so no part of the identity may be a prefix of another's: a namespace has no
 * `-` (its pattern), and a version's `-` (a pre-release) is written `_` in the key, so the rung for `12.10.1`
 * can never match the store of `12.10.1-beta.1`.
 *
 * **What is cached.** The package manager's own store or cache directory, and nothing else: never
 * `node_modules`. The directory is {@link storeDirectory}, the kit's `PackageManagerCache.defaultDirectory`,
 * which was checked against the real managers (see `docs/04-contract.md`). The install is told the directory in
 * every spelling the manager reads ({@link storeEnvironment}), so the path cached is the path written even
 * when the runner sets `XDG_DATA_HOME` or the repository's own configuration names another.
 *
 * **Failure posture: degrade-to-warning.** Neither member fails. A backend that cannot be reached, a lockfile
 * that cannot be read and a save that is refused come back as a {@link CacheProblem} for the caller to log, and
 * a restore that went wrong reads as a miss. A restore that did not complete leaves **no state**, so `post` never
 * saves a store that may be half extracted. Each member is abandoned at its deadline ({@link RESTORE_DEADLINE},
 * {@link SAVE_DEADLINE}): the kit sets no timeout of its own on a request, so without one a hung service could
 * hold the job past its own limit. The deadline interrupts the work and the kit's `tar` is sent `SIGTERM`, which
 * ends a real `tar`; a child of the cache step that ignores `SIGTERM` is not force-killed by this build (the kit
 * spawns it with no kill grace), so the deadline cannot end it. A problem is a closed set (an operation and a reason, and the
 * HTTP status when the backend gave one): nothing the backend said is carried.
 *
 * Imports only from `src/setup/` and `src/contract/`.
 *
 * @module setup/dependency-cache
 */

import type { ActionCacheError } from "@effected/github-actions";
import { ActionCache, CacheKey } from "@effected/github-actions";
import { PackageManagerCache } from "@effected/npm";
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Result, Schema } from "effect";
import type { PackageManagerName, PlanCache } from "../contract/setup.js";
import type { Host } from "./host.js";
import type { InstalledPackageManager } from "./package-manager.js";

/** What a store IS: the namespace it is kept under, the machine it is for and the manager that wrote it. No lockfile, no branch. */
export interface StoreIdentity {
	readonly namespace: string;
	readonly platform: Host["platform"];
	readonly arch: Host["arch"];
	readonly manager: PackageManagerName;
	readonly version: string;
}

/** The generation of a store saved from a workspace with no lockfile. */
const NO_LOCKFILE = "nolock";

/** How many characters of the lockfile's hash the generation keeps. */
const GENERATION_LENGTH = 16;

/** The segments that are the identity: the number a restore key keeps. */
const IDENTITY_SEGMENTS = 5;

/** A version as a key segment: the pre-release's `-` is the separator, so it is written `_`, which no version holds. */
const versionSegment = (version: string): string => version.replaceAll("-", "_");

/** The key for a store of this identity at this generation. */
const keyOf = (identity: StoreIdentity, generation: string): CacheKey =>
	CacheKey.of(
		identity.namespace,
		"store",
		identity.platform,
		identity.arch,
		`${identity.manager}@${versionSegment(identity.version)}`,
		generation,
	);

/** The key a store of this identity is saved under, at this generation. */
export const storeKey = (identity: StoreIdentity, generation: string): string => keyOf(identity, generation).key;

/**
 * The restore key that finds the newest store of this identity, at any generation.
 *
 * @remarks
 * The identity and the separator after it, from the kit's own `CacheKey`: a prefix match on the
 * backend, so it cannot be a prefix of another identity's keys (see the module doc).
 */
export const storeRung = (identity: StoreIdentity): string => {
	const [rung] = keyOf(identity, NO_LOCKFILE).withRestoreDepths([IDENTITY_SEGMENTS]).restoreKeys;
	return rung ?? "";
};

/**
 * The directory the manager keeps its store or cache in, for a host and home directory.
 *
 * @remarks
 * The kit's `PackageManagerCache.defaultDirectory`, which agrees with the real managers in a clean
 * environment (checked on 2026-12-09, see `docs/04-contract.md`). pnpm writes a versioned directory
 * (`v11`) beneath what this names, so the whole store is under it.
 */
export const storeDirectory = (manager: PackageManagerName, host: Host, home: string): string =>
	PackageManagerCache.defaultDirectory(manager, { platform: host.platform, home });

/**
 * The environment that makes the manager write to `directory`, in every spelling it reads.
 *
 * @remarks
 * Probed with the real managers: an environment variable beats the repository's own configuration (pnpm's
 * `storeDir` in `pnpm-workspace.yaml`, npm's `cache` in `.npmrc`, bun's `install.cache.dir` in `bunfig.toml`),
 * and the runner's `XDG_DATA_HOME` and `XDG_CACHE_HOME` move the defaults. pnpm and npm read the lowercase and
 * the uppercase spelling and the uppercase one wins, so both are set; a workflow's own `env:` cannot move the store.
 */
export const storeEnvironment = (manager: PackageManagerName, directory: string): Readonly<Record<string, string>> => {
	switch (manager) {
		case "npm":
			return { npm_config_cache: directory, NPM_CONFIG_CACHE: directory };
		case "pnpm":
			return { pnpm_config_store_dir: directory, PNPM_CONFIG_STORE_DIR: directory };
		case "bun":
			return { BUN_INSTALL_CACHE_DIR: directory };
	}
};

/**
 * The names of the manager's lockfile in the workspace root, which the generation is the hash of.
 *
 * @remarks
 * A local table, a candidate for `filenamesFor` in `@effected/lockfiles` when that package is added.
 * npm uses `npm-shrinkwrap.json` in place of `package-lock.json` when both exist (and `npm ci` reads it), so
 * both count. bun writes the text `bun.lock` since 1.2 and the binary `bun.lockb` before it. Only the workspace
 * root is looked at: a lockfile of a nested package is not the install's.
 */
export const lockfileNames = (manager: PackageManagerName): ReadonlyArray<string> => {
	switch (manager) {
		case "npm":
			return ["npm-shrinkwrap.json", "package-lock.json"];
		case "pnpm":
			return ["pnpm-lock.yaml"];
		case "bun":
			return ["bun.lock", "bun.lockb"];
	}
};

/**
 * What `main` leaves for `post` to save: the paths, the key to save them under and how the restore went.
 *
 * @remarks
 * Only a plan with a `write` namespace has one. Its encoded form is plain JSON (`OptionFromNullOr`), because
 * it crosses `GITHUB_STATE` as text. `installed` is false until the install has succeeded, so a run that
 * failed or was cancelled before it saves nothing.
 */
export class DependencyCacheState extends Schema.Class<DependencyCacheState>("DependencyCacheState")({
	paths: Schema.Array(Schema.String),
	key: Schema.String,
	restoredKey: Schema.OptionFromNullOr(Schema.String),
	installed: Schema.Boolean,
}) {}

/** What the cache is asked to restore. */
export interface CacheRequest {
	/** The plan's namespaces. */
	readonly cache: PlanCache;
	/** The package manager that was installed: its name and version are in the identity. */
	readonly manager: InstalledPackageManager;
	/** The plan's repository on the runner: where the manager's lockfile is read from. */
	readonly workspace: string;
	/** The runner's machine. */
	readonly host: Host;
	/** The store directory, as {@link storeDirectory} names it. The install is told the same one. */
	readonly store: string;
}

/** How the restore served the install. `off` is a plan with no cache. */
export type CacheOutcome = "exact" | "partial" | "miss" | "off";

/**
 * A backend or key problem, as a closed set: what was being done and why it failed, and the HTTP status when
 * the backend gave one. It carries nothing the backend said.
 */
export interface CacheProblem {
	readonly operation: "key" | "restore" | "save";
	readonly reason: ActionCacheError["reason"] | "lockfile" | "timeout";
	readonly status?: number;
}

/** What a restore answered. */
export interface CacheRestored {
	readonly outcome: CacheOutcome;
	/** What `post` needs to save, when there is anything to save. */
	readonly state: Option.Option<DependencyCacheState>;
	/** The key that matched, when one did. */
	readonly matched: Option.Option<string>;
	/** What went wrong, when something did: the outcome is then a miss. */
	readonly problem: Option.Option<CacheProblem>;
}

/** What a save did. */
export type CacheSaved =
	| { readonly _tag: "Saved"; readonly key: string }
	| {
			readonly _tag: "Skipped";
			readonly reason: "notInstalled" | "restoredExactly" | "emptyStore";
	  }
	| { readonly _tag: "Failed"; readonly problem: CacheProblem };

/** The shape of the {@link DependencyCache} service. Neither member fails. */
interface DependencyCacheShape {
	/** Restores the store the plan's namespaces hold, newest first. */
	readonly restore: (request: CacheRequest) => Effect.Effect<CacheRestored>;
	/** Saves the store `main` left state for, when it should be saved. */
	readonly save: (saved: DependencyCacheState) => Effect.Effect<CacheSaved>;
}

/**
 * How long a whole restore may take before it is abandoned.
 *
 * @remarks
 * The kit's Twirp call retries a transport fault four times (about 24 seconds of backoff) and sets no timeout
 * of its own on a request, so a connection that is accepted and never answered holds one attempt for five minutes
 * (Node's `fetch`). Without a deadline a hung service could hold the job past its `timeout-minutes`, and a cache
 * failure would fail the run. Ten minutes is this action's own figure. A kit-side per-request timeout is the
 * real fix; this is the net under it.
 */
export const RESTORE_DEADLINE = Duration.minutes(10);

/** How long a whole save may take before it is abandoned: the same figure and the same reason as {@link RESTORE_DEADLINE}. */
export const SAVE_DEADLINE = Duration.minutes(10);

/** A restore that did nothing. */
const OFF: CacheRestored = {
	outcome: "off",
	state: Option.none(),
	matched: Option.none(),
	problem: Option.none(),
};

/**
 * A restore that was abandoned at its deadline. A miss, with **no state**: the extraction may have been cut
 * off partway, and `post` must not save whatever it left under a key that can never be replaced.
 */
const TIMED_OUT: CacheRestored = {
	outcome: "miss",
	state: Option.none(),
	matched: Option.none(),
	problem: Option.some({ operation: "restore", reason: "timeout" }),
};

/** A backend problem as the closed set: the reason, and the status when the backend gave one. */
const problemOf = (operation: CacheProblem["operation"], error: ActionCacheError): CacheProblem => ({
	operation,
	reason: error.reason,
	...(error.status === undefined ? {} : { status: error.status }),
});

/**
 * The dependency cache: restore the package manager's store before the install, save it after.
 *
 * @remarks
 * See the module doc for the key and the failure posture.
 */
export class DependencyCache extends Context.Service<DependencyCache, DependencyCacheShape>()(
	"silk-action/DependencyCache",
) {
	/**
	 * The cache over the Actions cache.
	 *
	 * @remarks
	 * `restore` reads the manager's lockfile in the workspace for the generation, asks the backend for the
	 * write key and, as its restore keys, each namespace's newest store, and answers `exact` when the key that
	 * matched is the write key itself, `partial` for any other, `miss` for none. With no `write` the first read
	 * namespace stands in for the primary key, and no state is kept. `save` is skipped unless the install
	 * finished, the restore was not exact and the store directory holds something.
	 */
	static readonly layerActions: Layer.Layer<DependencyCache, never, ActionCache | FileSystem.FileSystem | Path.Path> =
		Layer.effect(
			DependencyCache,
			Effect.gen(function* () {
				const cache = yield* ActionCache;
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				return {
					restore: (request) =>
						Effect.gen(function* () {
							const { write, read } = request.cache;
							const namespaces =
								write === undefined ? read : [write, ...read.filter((namespace) => namespace !== write)];
							const [primaryNamespace] = namespaces;
							if (primaryNamespace === undefined) return OFF;
							const identityOf = (namespace: string): StoreIdentity => ({
								namespace,
								platform: request.host.platform,
								arch: request.host.arch,
								manager: request.manager.name,
								version: request.manager.version,
							});
							const problem = (found: CacheProblem): CacheRestored => ({
								outcome: "miss",
								state: Option.none(),
								matched: Option.none(),
								problem: Option.some(found),
							});
							const hashed = yield* Effect.result(
								CacheKey.hashMatching({
									workspace: request.workspace,
									patterns: lockfileNames(request.manager.name),
								}).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)),
							);
							if (Result.isFailure(hashed)) return problem({ operation: "key", reason: "lockfile" });
							const generation = Option.match(hashed.success, {
								onNone: () => NO_LOCKFILE,
								onSome: (hash) => hash.slice(0, GENERATION_LENGTH),
							});
							const primary = storeKey(identityOf(primaryNamespace), generation);
							const paths = [request.store];
							const stateFor = (restoredKey: Option.Option<string>): Option.Option<DependencyCacheState> =>
								write === undefined
									? Option.none()
									: Option.some(new DependencyCacheState({ paths, key: primary, restoredKey, installed: false }));
							const answer = yield* Effect.result(
								cache.restore(
									paths,
									primary,
									namespaces.map((namespace) => storeRung(identityOf(namespace))),
								),
							);
							if (Result.isFailure(answer)) {
								// No state, whatever the reason: a restore that did not complete may have left a store half
								// extracted (`archiveFailed`), and `post` must not save it under a key that cannot be replaced.
								return {
									outcome: "miss" as const,
									state: Option.none(),
									matched: Option.none(),
									problem: Option.some(problemOf("restore", answer.failure)),
								};
							}
							return {
								outcome: Option.match(answer.success, {
									onNone: () => "miss" as const,
									onSome: (matched) => (matched === primary ? ("exact" as const) : ("partial" as const)),
								}),
								state: stateFor(answer.success),
								matched: answer.success,
								problem: Option.none(),
							};
						}).pipe(Effect.timeoutOption(RESTORE_DEADLINE), Effect.map(Option.getOrElse(() => TIMED_OUT))),
					save: (saved) =>
						Effect.gen(function* () {
							if (!saved.installed) return { _tag: "Skipped", reason: "notInstalled" } as const;
							if (Option.exists(saved.restoredKey, (matched) => matched === saved.key)) {
								return { _tag: "Skipped", reason: "restoredExactly" } as const;
							}
							// A store directory that is not there or holds nothing is not worth an entry that can never be replaced.
							const holdings = yield* Effect.forEach(saved.paths, (path) =>
								fs.readDirectory(path).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>)),
							);
							if (holdings.every((names) => names.length === 0))
								return { _tag: "Skipped", reason: "emptyStore" } as const;
							return yield* cache.save(saved.paths, saved.key).pipe(
								Effect.as({ _tag: "Saved", key: saved.key } as const),
								Effect.catch((error) => Effect.succeed({ _tag: "Failed", problem: problemOf("save", error) } as const)),
							);
						}).pipe(
							Effect.timeoutOption(SAVE_DEADLINE),
							Effect.map(
								Option.getOrElse(
									(): CacheSaved => ({ _tag: "Failed", problem: { operation: "save", reason: "timeout" } }),
								),
							),
						),
				};
			}),
		);

	/** A test double. A member nobody stubbed dies instead of answering. */
	static readonly makeTest = (overrides: Partial<DependencyCacheShape> = {}): DependencyCacheShape => ({
		restore: () => Effect.die(new Error("DependencyCache.makeTest: restore is not stubbed")),
		save: () => Effect.die(new Error("DependencyCache.makeTest: save is not stubbed")),
		...overrides,
	});

	/** {@link DependencyCache.makeTest} behind `Layer.succeed`. */
	static readonly layerTest = (overrides: Partial<DependencyCacheShape> = {}): Layer.Layer<DependencyCache> =>
		Layer.succeed(DependencyCache, DependencyCache.makeTest(overrides));
}
