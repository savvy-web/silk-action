/**
 * Step: set up what the plan's operations run against.
 *
 * @remarks
 * Failure posture: fail-the-job, the checkout's. A plan that asked for a
 * runtime, a package manager or an install and cannot have it has nothing
 * trustworthy to run, so the first component that fails ends the phase. The
 * failure carries the report of what finished before it ({@link SetupStepError}),
 * and the program publishes that report with the failed phase.
 *
 * The action owns the order: runtimes, then the package manager, then the
 * install. The plan never states it. A part the plan leaves out is not set up.
 *
 * The runtimes component installs each runtime in plan order through
 * `installRuntime` (`setup/runtimes.ts`): the tool cache first, a download on a
 * miss, and a check that the binary reports the version asked for. The package
 * manager follows through `installPackageManager` (`setup/package-manager.ts`),
 * with the runtimes' directories on the `PATH` of its version check. The install
 * runs last through `installDependencies` (`setup/install.ts`), in the workspace,
 * with the setup directories in front of its `PATH`. A plan with a cache is not
 * supported by this build yet: the phase fails, before the install runs, with
 * what finished in the report ({@link runSetup}).
 *
 * A failure message is fixed text and the names and versions the plan gave; a
 * host failure also carries the runner's own `RUNNER_OS` or `RUNNER_ARCH` text,
 * or the name of the variable it could not read. It never carries a download
 * body or a child process's output.
 *
 * @module steps/setup
 */

import type { PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { ActionEnvironment } from "@effected/github-actions";
import type { FileSystem, Path } from "effect";
import { Data, Effect, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { RunResult } from "../contract/result.js";
import type { PlanCache, PlanSetup, SetupInstall } from "../contract/setup.js";
import { formatCommandLine } from "../format.js";
import { SetupError } from "../setup/error.js";
import type { Host } from "../setup/host.js";
import { hostOf } from "../setup/host.js";
import { installCommand, installDependencies } from "../setup/install.js";
import type { InstalledPackageManager } from "../setup/package-manager.js";
import { installPackageManager } from "../setup/package-manager.js";
import type { InstalledRuntime } from "../setup/runtimes.js";
import { installRuntime } from "../setup/runtimes.js";

/** What the setup phase finished: the report the result carries. */
type SetupReport = NonNullable<RunResult["setup"]>;

/** What a setup phase that finished hands on. */
export interface SetupOutcome {
	/** What was set up, for the result. */
	readonly report: SetupReport;
	/** Directories to put in front of a command's `PATH`, first wins: the package manager's, then each runtime's in plan order. */
	readonly pathPrepends: ReadonlyArray<string>;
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
	/** The plan's `cache` section, when it has one. This build cannot honour it, so it fails the phase. */
	readonly cache?: PlanCache;
	/** The runner's machine. */
	readonly host: Host;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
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
 * manager's first, then each runtime's in the order given.
 *
 * @remarks
 * The first directory wins a name collision, so a package manager's shims beat
 * a runtime of the same name.
 */
export const pathPrependsOf = (directories: {
	readonly packageManager?: string;
	readonly runtimes: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
	...(directories.packageManager === undefined ? [] : [directories.packageManager]),
	...directories.runtimes,
];

/** The package manager once it is installed, with the integrity the plan gave for it. */
interface PackageManagerState {
	readonly installed: InstalledPackageManager;
	readonly integrity: string | undefined;
}

/** The report of what finished: the runtimes, the package manager when it did (with the integrity the plan gave) and the install when it did. */
const reportOf = (
	installed: ReadonlyArray<InstalledRuntime>,
	packageManager?: PackageManagerState,
	install?: SetupInstall,
): SetupReport => ({
	runtimes: installed.map(({ name, version }) => ({ name, version })),
	...(packageManager === undefined
		? {}
		: {
				packageManager: {
					name: packageManager.installed.name,
					version: packageManager.installed.version,
					...(packageManager.integrity === undefined ? {} : { integrity: packageManager.integrity }),
				},
			}),
	// The cache is off in this build: nothing is restored or saved.
	...(install === undefined
		? {}
		: { install: { mode: install.mode, ignoreScripts: install.ignoreScripts, cache: "off" } }),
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
 * The install runs last, through `installDependencies`, in `context.workspace`, with the
 * directories this phase built in front of its `PATH`; the report then carries it (`cache` is
 * always `"off"` in this build). A failed install leaves it out of the report.
 *
 * PLACEHOLDER: a plan with a `cache` is not supported by this build yet. The phase fails with
 * `component: "install"`, after the runtimes and the package manager and before the install
 * runs, with a report that lists what finished. The task that adds the cache replaces this one failure.
 */
export const runSetup = (
	setup: PlanSetup,
	context: SetupContext,
): Effect.Effect<
	SetupOutcome,
	SetupStepError,
	ToolInstaller | PackageManagerInstaller | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const installed: Array<InstalledRuntime> = [];
		// The report is read when the error is made, so it holds what finished by then.
		const stopped = (cause: SetupError, packageManager?: PackageManagerState) =>
			new SetupStepError({ cause, report: reportOf(installed, packageManager) });
		for (const runtime of setup.runtimes ?? []) {
			installed.push(
				yield* installRuntime(runtime, context.host, context.environment, context.tempDirectory).pipe(
					Effect.mapError(stopped),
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
						).pipe(Effect.mapError(stopped)),
						integrity: wanted.integrity,
					};
		if (context.cache !== undefined) {
			return yield* Effect.fail(
				new SetupStepError({
					cause: new SetupError({ component: "install", message: "this build cannot cache dependencies yet" }),
					report: reportOf(installed, manager),
				}),
			);
		}
		const packageManagerDirectory = manager === undefined ? undefined : Option.getOrUndefined(manager.installed.binDir);
		const pathPrepends = pathPrependsOf({
			...(packageManagerDirectory === undefined ? {} : { packageManager: packageManagerDirectory }),
			runtimes: installed.map(({ binDir }) => binDir),
		});
		if (setup.install !== undefined) {
			if (manager === undefined) {
				// The decoder refuses an install without a package manager; this is the invariant for a caller that did not decode.
				return yield* Effect.fail(
					stopped(new SetupError({ component: "install", message: "an install needs a package manager" })),
				);
			}
			yield* Effect.logInfo(formatCommandLine(installCommand(manager.installed.name, setup.install).join(" ")));
			yield* installDependencies({
				manager: manager.installed,
				runtimes: installed,
				install: setup.install,
				workspace: context.workspace,
				tempDirectory: context.tempDirectory,
				environment: context.environment,
				platform: context.host.platform,
				pathPrepends,
			}).pipe(Effect.mapError((cause) => stopped(cause, manager)));
		}
		return { report: reportOf(installed, manager, setup.install), pathPrepends };
	});
