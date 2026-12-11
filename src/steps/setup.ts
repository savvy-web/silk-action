/**
 * Step: set up what the plan's operations run against.
 *
 * @remarks
 * Failure posture: fail-the-job, the checkout's. A plan that asked for a
 * runtime, a package manager, an install or a tool and cannot have it has nothing
 * trustworthy to run, so the first component that fails ends the phase. The
 * failure carries the report of what finished before it ({@link SetupStepError}),
 * and the program publishes that report with the failed phase.
 *
 * The action owns the order of the components: runtimes, then the package manager, then the
 * install, then the tools. The plan never states it. Within the tools the plan's list is the order, for setting up
 * and for the `PATH`. A part the plan leaves out is not set up. Three things a
 * plan can fail on with nothing downloaded are settled before the first runtime, in this fixed order whatever the
 * list's: the `HOME` for BATS libraries, then the version of a `biome` entry that says `{ kind: "biome", source: "config" }`, which is read
 * from the commit as checked out and installed later, in its place in the list, then the `RUNNER_TOOL_CACHE` a `build`
 * tool is built under (`buildRoot`, asked only for a plan that has one).
 *
 * The runtimes component installs each runtime in plan order through
 * `installRuntime` (`setup/runtimes.ts`): the tool cache first, a download on a
 * miss, and a check that the binary reports the version asked for. The package
 * manager follows through `installPackageManager` (`setup/package-manager.ts`),
 * with the runtimes' directories on the `PATH` of its version check. The install
 * runs through `installDependencies` (`setup/install.ts`), in the workspace,
 * with the setup directories in front of its `PATH`. A plan with a `cache` has the
 * package manager's store restored first (`setup/dependency-cache.ts`) and the install
 * told where the store is ({@link runSetup}); `post` saves it afterwards. The tools
 * follow the install, one at a time in the plan's order (Biome through `setup/biome.ts`, BATS through
 * `setup/bats.ts`, a download through `setup/download.ts`, a build through `setup/build-tool.ts`), so a tool is never on the `PATH` of the install itself.
 *
 * **The cache degrades to a warning and never fails the phase.** A backend that cannot
 * be reached, a lockfile that cannot be read, a `HOME` that is not set and state that
 * cannot be written each log one warning, read as a miss, and the install runs as it
 * would without a cache.
 *
 * A failure message is fixed text, the names and versions the plan gave, the host
 * and, for a failed install of a tool, the kit's own `show` line for the error
 * (`setup/reason.ts`, `setup/package-manager.ts`); a host failure also carries the
 * runner's own `RUNNER_OS` or `RUNNER_ARCH` text, or the name of the variable it
 * could not read. It never carries a child's `stderr`, a `cause`, a response body
 * or a child process's output.
 *
 * @module steps/setup
 */

import type { PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { ActionEnvironment, ActionState } from "@effected/github-actions";
import { PackageManagerCache } from "@effected/npm";
import type { FileSystem, Path } from "effect";
import { Data, Effect, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { RunResult } from "../contract/result.js";
import type { PlanCache, PlanSetup, SetupBats, SetupBuild, SetupDownload, SetupInstall } from "../contract/setup.js";
import { formatCacheProblem, formatCacheRestored, formatCacheStateUnsaved, formatCacheUnlocated } from "../format.js";
import type { InstalledBats } from "../setup/bats.js";
import { installBats, libraryRoot, namedLibraries } from "../setup/bats.js";
import type { BiomeChoice, InstalledBiome } from "../setup/biome.js";
import { chooseBiome, installBiomeAt } from "../setup/biome.js";
import type { BuiltTool } from "../setup/build-tool.js";
import { buildRoot, installBuild } from "../setup/build-tool.js";
import type { CacheOutcome } from "../setup/dependency-cache.js";
import { DependencyCache, DependencyCacheState, storeDirectory } from "../setup/dependency-cache.js";
import type { InstalledDownload } from "../setup/download.js";
import { installDownload } from "../setup/download.js";
import { SetupError } from "../setup/error.js";
import type { Host } from "../setup/host.js";
import { hostOf } from "../setup/host.js";
import { installDependencies } from "../setup/install.js";
import type { InstalledPackageManager } from "../setup/package-manager.js";
import { installPackageManager } from "../setup/package-manager.js";
import type { InstalledRuntime } from "../setup/runtimes.js";
import { installRuntime } from "../setup/runtimes.js";
import { STATE_KEYS } from "../state.js";

/** What the setup phase finished: the report the result carries. */
type SetupReport = NonNullable<RunResult["setup"]>;

/** What a setup phase that finished hands on. */
export interface SetupOutcome {
	/** What was set up, for the result. */
	readonly report: SetupReport;
	/** Directories to put in front of a command's `PATH`, first wins: the package manager's, then each runtime's in plan order, then each tool's in the order of the plan's list. */
	readonly pathPrepends: ReadonlyArray<string>;
	/**
	 * Variables to add to a command's environment, under its own `env`: the store directory the install was told, in
	 * every spelling the manager reads, so a `pnpm install` or `pnpm add` a command runs opens the store the install
	 * wrote and the cache saves, not a second one (none for a plan whose install was told no store); and BATS's
	 * `BATS_PATH`, with `BATS_LIB_PATH` when it installed a library. Empty when neither applies.
	 */
	readonly environment: Readonly<Record<string, string>>;
}

/**
 * Raised when a setup component fails, with the report of what had finished
 * before it.
 *
 * @remarks
 * `message` is the cause's own, so the job fails with one sentence naming the
 * component.
 */
export class SetupStepError extends Data.TaggedError("SetupStepError")<{
	readonly cause: SetupError;
	readonly report: SetupReport;
}> {
	/** The failed component's own message. */
	override get message(): string {
		return this.cause.message;
	}
}

/** Where and for whom the setup runs. */
export interface SetupContext {
	/** The plan's repository on the runner: where the install runs. */
	readonly workspace: string;
	/**
	 * A directory outside the plan's repository that a version check runs in, and that the install's throwaway
	 * runner files go under: the runner's temp directory.
	 */
	readonly tempDirectory: string;
	/** The plan's `cache` section, when it has one: the namespaces the install's store is restored from and saved under. */
	readonly cache?: PlanCache;
	/** The runner's machine. */
	readonly host: Host;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
}

/** What the cache did before the install: how it served it, the store directory the install is told, and the state `post` needs. */
interface RestoredStore {
	readonly outcome: CacheOutcome;
	readonly store: string | undefined;
	readonly state: Option.Option<DependencyCacheState>;
}

/** The report of a setup that finished nothing. */
const NOTHING_FINISHED: SetupReport = { runtimes: [] };

/**
 * The host the runner is, from `RUNNER_ARCH` and the `RUNNER_OS` the caller already read.
 *
 * @remarks
 * Only a plan with a `setup` section calls this, so a plan without one is not
 * refused for its `RUNNER_ARCH` (the kit's tool installers read it optionally when
 * the layer is built, whatever the plan, and never fail on it). An unreadable
 * `RUNNER_ARCH` and an unsupported host both fail
 * as `component: "host"`, with nothing finished.
 */
export const detectHost = (os: string): Effect.Effect<Host, SetupStepError, ActionEnvironment> =>
	Effect.gen(function* () {
		const environment = yield* ActionEnvironment;
		const failed = (message: string) =>
			new SetupStepError({ cause: new SetupError({ component: "host", message }), report: NOTHING_FINISHED });
		const { arch } = yield* environment.pickRunner("arch").pipe(Effect.mapError((error) => failed(error.message)));
		return yield* Result.match(hostOf(os, arch), {
			onFailure: (message) => Effect.fail(failed(message)),
			onSuccess: Effect.succeed,
		});
	});

/**
 * The directories that go in front of a command's `PATH`: the package
 * manager's first, then each runtime's in the order given, then each tool's.
 *
 * @remarks
 * The first directory wins a name collision, so a package manager's shims beat
 * a runtime of the same name, and a tool never shadows either.
 */
export const pathPrependsOf = (directories: {
	readonly packageManager?: string;
	readonly runtimes: ReadonlyArray<string>;
	readonly tools: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
	...(directories.packageManager === undefined ? [] : [directories.packageManager]),
	...directories.runtimes,
	...directories.tools,
];

/** The package manager once it is installed, with the integrity the plan gave for it. */
interface PackageManagerState {
	readonly installed: InstalledPackageManager;
	readonly integrity: string | undefined;
}

/** The install once it finished, and how the cache served it. */
interface InstallState {
	readonly install: SetupInstall;
	readonly cache: CacheOutcome;
}

/** A tool that finished, with its kind. */
type InstalledTool =
	| ({ readonly kind: "biome" } & InstalledBiome)
	| ({ readonly kind: "bats" } & InstalledBats)
	| ({ readonly kind: "download" } & InstalledDownload)
	| ({ readonly kind: "build" } & BuiltTool);

/** A tool of the plan's list with whatever had to be settled before anything was downloaded: Biome's version. */
type PreparedTool =
	| { readonly kind: "biome"; readonly choice: BiomeChoice }
	| { readonly kind: "bats"; readonly tool: SetupBats }
	| { readonly kind: "download"; readonly tool: SetupDownload }
	| { readonly kind: "build"; readonly tool: SetupBuild; readonly root: string };

/** A tool of the list before the place a build tool is built in has been settled. */
type UnrootedTool =
	| Exclude<PreparedTool, { readonly kind: "build" }>
	| { readonly kind: "build"; readonly tool: SetupBuild };

/** The directories a finished tool puts on the `PATH` of the commands, in its own order: its `binDir`, or each `path` a build tool declared. */
const pathsOfTool = (tool: InstalledTool): ReadonlyArray<string> =>
	tool.kind === "build" ? tool.pathPrepends : [tool.binDir];

/** What a finished tool says in the report: its kind and what the plan can check it by, never where it is. */
const reportOfTool = (tool: InstalledTool): NonNullable<SetupReport["tools"]>[number] => {
	switch (tool.kind) {
		case "biome":
			return { kind: "biome", version: tool.version, source: tool.source };
		case "bats":
			return { kind: "bats", version: tool.version, libraries: tool.libraries };
		case "download":
			return { kind: "download", name: tool.name, version: tool.version, verified: tool.verified };
		case "build":
			return { kind: "build", name: tool.name, version: tool.version, origin: tool.origin, cache: tool.cache };
	}
};

/** What had finished when a component failed, beyond the runtimes: each part is there only once it finished. */
interface Progress {
	readonly packageManager?: PackageManagerState | undefined;
	readonly install?: InstallState | undefined;
	readonly tools?: ReadonlyArray<InstalledTool> | undefined;
}

/** The report of what finished: the runtimes, the package manager when it did (with the integrity the plan gave), the install when it did and the tools that did. */
const reportOf = (
	installed: ReadonlyArray<InstalledRuntime>,
	packageManager?: PackageManagerState,
	install?: InstallState,
	tools: ReadonlyArray<InstalledTool> = [],
): SetupReport => ({
	runtimes: installed.map(({ name, version }) => ({ name, version })),
	...(packageManager === undefined
		? {}
		: {
				packageManager: {
					name: packageManager.installed.name,
					version: packageManager.installed.version,
					verified: packageManager.installed.verified,
					...(packageManager.integrity === undefined ? {} : { integrity: packageManager.integrity }),
				},
			}),
	...(install === undefined
		? {}
		: {
				install: { mode: install.install.mode, ignoreScripts: install.install.ignoreScripts, cache: install.cache },
			}),
	...(tools.length === 0 ? {} : { tools: tools.map(reportOfTool) }),
});

/** Writes the state `post` saves from. A failure is one warning: without the state nothing is saved. */
const saveState = (state: DependencyCacheState): Effect.Effect<void, never, ActionState> =>
	Effect.flatMap(ActionState, (service) => service.save(STATE_KEYS.dependencyCache, state, DependencyCacheState)).pipe(
		Effect.catch(() => Effect.logWarning(formatCacheStateUnsaved())),
	);

/**
 * Restores the package manager's store before the install, logs how it went and leaves the state `post` needs.
 *
 * @remarks
 * Never fails. The store directory is the kit's default for the manager, host and `HOME` from the action's
 * environment (read through `ActionEnvironment` by the caller, never `process.env`); without a `HOME` it cannot be
 * placed and the cache is skipped with one warning. The service's own problems (a backend, a lockfile) come back as
 * data and are logged here, one warning, and read as a miss.
 */
const restoreStore = (
	cache: PlanCache,
	manager: InstalledPackageManager,
	context: SetupContext,
): Effect.Effect<RestoredStore, never, DependencyCache | ActionState> =>
	Effect.gen(function* () {
		const home = context.environment.HOME;
		if (home === undefined || home === "") {
			yield* Effect.logWarning(formatCacheUnlocated());
			return { outcome: "miss", store: undefined, state: Option.none() };
		}
		const store = storeDirectory(manager.name, context.host, home);
		const service = yield* DependencyCache;
		const restored = yield* service.restore({
			cache,
			manager,
			workspace: context.workspace,
			host: context.host,
			store,
		});
		yield* Option.match(restored.problem, {
			onNone: () => Effect.logInfo(formatCacheRestored(restored)),
			onSome: (problem) => Effect.logWarning(formatCacheProblem(problem)),
		});
		if (Option.isSome(restored.state)) yield* saveState(restored.state.value);
		return { outcome: restored.outcome, store, state: restored.state };
	});

/**
 * Sets up what the plan's `setup` section names, in the action's own order,
 * and answers the report and the `PATH` directories.
 *
 * @remarks
 * A component that fails ends the phase with a {@link SetupStepError} whose
 * `report` is what finished before it. The runtimes install one at a time, in
 * plan order, each probed with `context.environment` (the action's, with its
 * inputs, state and credentials removed). The package manager follows, and its
 * directory (none for `bun`, which is the runtime) goes first on `PATH`.
 *
 * The install runs through `installDependencies`, in `context.workspace`, with the
 * directories this phase built in front of its `PATH`; the report then carries it, with how the
 * cache served it (`off` for a plan with no `cache`). A failed install leaves it out of the report.
 *
 * The tools follow, after the install (or after the package manager when the plan has no install), one at a time in
 * the order of the plan's list. Their directories go after the runtimes' on the `PATH` the operations get, in that
 * order. BATS also answers the variables the commands receive (`BATS_PATH`, and `BATS_LIB_PATH` when it installed a
 * library), which go into `environment` beside the store variables. A tool that fails ends the phase with a report that
 * holds everything that finished before it, the install and the tools listed before it included, and no entry for the
 * tool that failed (BATS is reported only when its libraries finished too).
 *
 * A plan with a `cache` has the store restored just before the install ({@link restoreStore}), and
 * the install is told the store directory. The state `post` saves from is written twice: after the
 * restore with `installed` false, and again with it true once the install succeeded, so a run that
 * failed or was cancelled in between saves nothing. A `cache` with no install (a plan that was not
 * decoded) does nothing, since the cache belongs to the install.
 */
export const runSetup = (
	setup: PlanSetup,
	context: SetupContext,
): Effect.Effect<
	SetupOutcome,
	SetupStepError,
	| ToolInstaller
	| PackageManagerInstaller
	| DependencyCache
	| ActionState
	| ChildProcessSpawner.ChildProcessSpawner
	| FileSystem.FileSystem
	| Path.Path
> =>
	Effect.gen(function* () {
		const installed: Array<InstalledRuntime> = [];
		// The report is read when the error is made, so it holds what finished by then.
		const stopped = (cause: SetupError, progress: Progress = {}) =>
			new SetupStepError({
				cause,
				report: reportOf(installed, progress.packageManager, progress.install, progress.tools),
			});
		// Two checks come before anything is downloaded, in this order whatever the order of the plan's list. A plan that
		// names BATS libraries needs a place for them: settled first, so a runner without a usable `HOME` fails before a
		// runtime is downloaded or the install runs, not after minutes of work.
		const wantsLibraries = (setup.tools ?? []).some((tool) => tool.kind === "bats" && namedLibraries(tool).length > 0);
		if (wantsLibraries) {
			yield* libraryRoot(context.environment.HOME).pipe(Effect.mapError((cause) => stopped(cause)));
		}
		// A plan that asks for the version its repository declares gets it read now, before anything is downloaded:
		// it fails here when it cannot be satisfied, and it is the version the checked-out commit holds, not one a
		// lifecycle script of the install has rewritten. Biome is still installed in its place in the list.
		const unrooted: ReadonlyArray<UnrootedTool> = yield* Effect.forEach(
			setup.tools ?? [],
			(tool): Effect.Effect<UnrootedTool, SetupStepError, FileSystem.FileSystem | Path.Path> => {
				switch (tool.kind) {
					case "bats":
						return Effect.succeed({ kind: "bats", tool });
					case "download":
						return Effect.succeed({ kind: "download", tool });
					case "build":
						return Effect.succeed({ kind: "build", tool });
					case "biome":
						return chooseBiome(tool, context.workspace).pipe(
							Effect.map((choice): UnrootedTool => ({ kind: "biome", choice })),
							Effect.mapError((cause) => stopped(cause)),
						);
				}
			},
		);
		// The third and last of the early checks: a plan that builds a tool needs a tool cache to build it in, settled
		// before a runtime is downloaded, and carried on each build entry.
		const prepared: ReadonlyArray<PreparedTool> = yield* Effect.forEach(unrooted, (step) =>
			step.kind === "build"
				? Effect.fromResult(buildRoot(context.environment)).pipe(
						Effect.map((root): PreparedTool => ({ ...step, root })),
						Effect.mapError((cause) => stopped(cause)),
					)
				: Effect.succeed<PreparedTool>(step),
		);
		for (const runtime of setup.runtimes ?? []) {
			installed.push(
				yield* installRuntime(runtime, context.host, context.environment, context.tempDirectory).pipe(
					Effect.mapError((cause) => stopped(cause)),
				),
			);
		}
		const wanted = setup.packageManager;
		const manager: PackageManagerState | undefined =
			wanted === undefined
				? undefined
				: {
						installed: yield* installPackageManager(
							wanted,
							installed,
							context.host,
							context.environment,
							context.tempDirectory,
						).pipe(Effect.mapError((cause) => stopped(cause))),
						integrity: wanted.integrity,
					};
		const packageManagerDirectory = manager === undefined ? undefined : Option.getOrUndefined(manager.installed.binDir);
		const withTools = (tools: ReadonlyArray<string>) =>
			pathPrependsOf({
				...(packageManagerDirectory === undefined ? {} : { packageManager: packageManagerDirectory }),
				runtimes: installed.map(({ binDir }) => binDir),
				tools,
			});
		// The install's own `PATH` has no tool on it: the tools are set up after it.
		const installPath = withTools([]);
		const runInstall = (
			wantedInstall: SetupInstall,
		): Effect.Effect<
			{ readonly finished: InstallState; readonly environment: Readonly<Record<string, string>> },
			SetupStepError,
			DependencyCache | ActionState | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
		> =>
			Effect.gen(function* () {
				if (manager === undefined) {
					// The decoder refuses an install without a package manager; this is the invariant for a caller that did not decode.
					return yield* Effect.fail(
						stopped(new SetupError({ component: "install", message: "an install needs a package manager" })),
					);
				}
				const restored =
					context.cache === undefined ? undefined : yield* restoreStore(context.cache, manager.installed, context);
				yield* installDependencies({
					manager: manager.installed,
					runtimes: installed,
					install: wantedInstall,
					workspace: context.workspace,
					tempDirectory: context.tempDirectory,
					environment: context.environment,
					platform: context.host.platform,
					pathPrepends: installPath,
					...(restored?.store === undefined ? {} : { store: restored.store }),
				}).pipe(Effect.mapError((cause) => stopped(cause, { packageManager: manager })));
				if (restored !== undefined && Option.isSome(restored.state)) {
					yield* saveState(new DependencyCacheState({ ...restored.state.value, installed: true }));
				}
				return {
					finished: { install: wantedInstall, cache: restored?.outcome ?? "off" },
					environment:
						restored?.store === undefined
							? {}
							: PackageManagerCache.environment(manager.installed.name, restored.store),
				};
			});
		const afterInstall = setup.install === undefined ? undefined : yield* runInstall(setup.install);
		const finishedInstall = afterInstall?.finished;
		const toolContext = {
			host: context.host,
			environment: context.environment,
			tempDirectory: context.tempDirectory,
		};
		// The tools one at a time, in the plan's order. The report of a failure is read when the error is made, so it holds
		// the tools listed before the one that failed and nothing of it.
		const tools: Array<InstalledTool> = [];
		for (const step of prepared) {
			const failedWith = (cause: SetupError) =>
				stopped(cause, { packageManager: manager, install: finishedInstall, tools });
			switch (step.kind) {
				case "biome":
					tools.push({
						kind: "biome",
						...(yield* installBiomeAt(step.choice, toolContext).pipe(Effect.mapError(failedWith))),
					});
					break;
				case "bats":
					tools.push({
						kind: "bats",
						...(yield* installBats(step.tool, toolContext).pipe(Effect.mapError(failedWith))),
					});
					break;
				case "download":
					tools.push({
						kind: "download",
						...(yield* installDownload(step.tool, toolContext).pipe(Effect.mapError(failedWith))),
					});
					break;
				case "build":
					tools.push({
						kind: "build",
						...(yield* installBuild(step.tool, { ...toolContext, root: step.root }).pipe(Effect.mapError(failedWith))),
					});
					break;
			}
		}
		// In the order of the plan's list, so a later tool's variable wins over an earlier one's.
		const environment: Record<string, string> = { ...afterInstall?.environment };
		for (const tool of tools) {
			if (tool.kind === "bats" || tool.kind === "build") Object.assign(environment, tool.environment);
		}
		return {
			report: reportOf(installed, manager, finishedInstall, tools),
			pathPrepends: withTools(tools.flatMap(pathsOfTool)),
			environment,
		};
	});
