/**
 * Installing the plan's dependencies: the package manager's own install command, run in the workspace.
 *
 * @remarks
 * **The command** is the kit's fixed table (`PackageManagerPin.installArguments`), never built from the plan's text.
 * The plan chooses a `mode` and `ignoreScripts`; the kit owns the words ({@link installCommand}). It runs as an argument vector, not
 * through a shell, and its first word is resolved to the installed manager's own binary by absolute path
 * (`<binDir>/<name>` for `npm` and `pnpm`, the installed runtime's directory for `bun`), so a `pnpm` the
 * checked-out repository or the runner puts on `PATH` is never the one that runs.
 *
 * **The installed pnpm stays in charge.** The path does not stop pnpm 12 handing the command to another
 * version: it reads the project's `packageManager` or `devEngines.packageManager` and, when they name a
 * different version, may download that pnpm and run it. So a pnpm install also gets
 * `pnpm_config_pm_on_fail=error` and its uppercase spelling (the kit's `PackageManagerPin.keepInstalledEnvironment`,
 * which is empty for `npm` and `bun`): a mismatch fails the install with `ERR_PNPM_BAD_PM_VERSION` and nothing is
 * downloaded, and a repository whose pin agrees with the plan, or has none, installs as before. `npm` and `bun` do
 * not switch versions (`npm` only checks `devEngines` and warns or fails). The kit probed both spellings against
 * pnpm 12 and the action's own real-runner steps (`act-test.yml`) prove the mismatch end to end. This covers the
 * install only: a plan's own commands run `pnpm` in the repository's context.
 *
 * **No lockfile check of its own.** In `frozen` mode the manager refuses a missing or stale lockfile, and its
 * exit code is the failure.
 *
 * **What the child is.** The repository's own code: lifecycle scripts run unless the plan says
 * `ignoreScripts`, so the install is trusted exactly as a plan's command is. It gets the environment a
 * command gets (`childOptions`: the action's inputs, state and credentials withheld, throwaway runner command
 * files, the setup phase's directories in front of `PATH`) plus `NPM_CONFIG_UPDATE_NOTIFIER=false`,
 * `NPM_CONFIG_FUND=false` and `HUSKY=0` (and, for pnpm, the setting above). Its output goes to the log unchanged and the action reads none of it.
 * It has no deadline of its own (the plan has no field for one); a cancelled run closes the scope that holds it,
 * which sends its process group `SIGTERM` and `SIGKILL` after five seconds (`ChildSpawn.defaultKillGrace`), so a manager that ignores
 * `SIGTERM` cannot outlive the action. Its throwaway runner files are in a directory of their own under `<temp>/silk/_install/`, a name no
 * operation id can have, removed when the install ends.
 *
 * **What a failure says.** Fixed text, the command line from the table and the exit code or signal, or that it could not be run. Never
 * the child's output, and no path.
 *
 * Imports from `src/setup/`, `src/contract/` and `operations/child-env.ts` only (a structure
 * test enforces the allowlist), so these move together.
 *
 * @module setup/install
 */

import { ChildSpawn } from "@effected/github-actions";
import { PackageManagerCache, PackageManagerPin } from "@effected/npm";
import type { Duration, FileSystem } from "effect";
import { Effect, Option, Path, Result } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PackageManagerName, SetupInstall } from "../contract/setup.js";
import { SHARED_RUNNER_FILES, childOptions } from "../operations/child-env.js";
import { SetupError } from "./error.js";
import type { InstalledPackageManager } from "./package-manager.js";
import type { InstalledRuntime } from "./runtimes.js";

/** What the install adds to the child's environment: no update notice, no funding notice, no git hooks. */
const INSTALL_ENVIRONMENT = {
	NPM_CONFIG_UPDATE_NOTIFIER: "false",
	NPM_CONFIG_FUND: "false",
	HUSKY: "0",
} as const;

/** The install's runner files go here under the temp directory, a name no operation id (`^[a-z0-9]`) can have. */
const RUNNER_FILES_DIRECTORY = "_install";

/** A failed install, as the setup phase reports it. */
const failed = (message: string): SetupError => new SetupError({ component: "install", message });

/**
 * The install command for a package manager, as an argument vector with the manager's name first.
 *
 * @remarks
 * The arguments are the kit's table, `PackageManagerPin.installArguments`, and the action adds the name in front:
 *
 * | Manager | `frozen` | `update` |
 * | --- | --- | --- |
 * | `npm` | `npm ci` | `npm install` |
 * | `pnpm` | `pnpm install --frozen-lockfile` | `pnpm install --no-frozen-lockfile` |
 * | `bun` | `bun install --frozen-lockfile` | `bun install` |
 *
 * `--ignore-scripts` is appended when the plan says `ignoreScripts`. The words are the logged line and the failure
 * message's, so the tests pin all twelve cells.
 */
export const installCommand = (manager: PackageManagerName, install: SetupInstall): ReadonlyArray<string> => [
	manager,
	...PackageManagerPin.installArguments(manager, { mode: install.mode, ignoreScripts: install.ignoreScripts }),
];

/**
 * The absolute path of the manager's own binary: its directory's for `npm` and `pnpm`, the installed `bun`
 * runtime's for `bun`. A manager the setup phase installed always has one; the failure is the invariant.
 */
const executableOf = (
	manager: InstalledPackageManager,
	runtimes: ReadonlyArray<InstalledRuntime>,
): Result.Result<string, SetupError> => {
	if (manager.name === "bun") {
		const runtime = runtimes.find((candidate) => candidate.name === "bun");
		return runtime === undefined
			? Result.fail(failed("Cannot install dependencies: bun needs the bun runtime, and none was installed."))
			: Result.succeed(`${runtime.binDir}/bun`);
	}
	return Option.match(manager.binDir, {
		onNone: () =>
			Result.fail(failed(`Cannot install dependencies: the package manager ${manager.name} has no installed binary.`)),
		onSome: (directory) => Result.succeed(`${directory}/${manager.name}`),
	});
};

/** How the install ended, before it is ruled on. */
type Ended =
	| { readonly _tag: "Exited"; readonly code: number }
	| { readonly _tag: "Signaled"; readonly signal: string }
	| { readonly _tag: "CouldNotRun" };

/**
 * Installs the plan's dependencies with the package manager that was set up.
 *
 * @remarks
 * `runtimes` are the ones the setup phase installed (`bun`'s binary is the runtime's). `environment` is the
 * action's whole environment (`ActionEnvironment`'s `all`), read once by the caller; `platform` is the Node-style
 * name of the runner's (`linux`, `darwin`); `pathPrepends` are the setup phase's directories, first wins.
 * `workspace` is where it runs and `tempDirectory` is where its throwaway runner files go. `store` is the directory the
 * manager is told to keep its store in, in every spelling it reads (`PackageManagerCache.environment`), so the path the dependency
 * cache saves is the path the install writes; a plan with no cache passes none and the manager keeps its own. `killGrace` is the
 * time a stopped install has to exit on `SIGTERM` before it is killed (a test passes a short one).
 *
 * Fails with a `SetupError` for the `install` component: a non-zero exit, a signal, or an install that could
 * not be started (a workspace that is not there). Interruption is not a failure; it stops the install.
 */
export const installDependencies = (params: {
	readonly manager: InstalledPackageManager;
	readonly runtimes: ReadonlyArray<InstalledRuntime>;
	readonly install: SetupInstall;
	readonly workspace: string;
	readonly tempDirectory: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly platform: string;
	readonly pathPrepends: ReadonlyArray<string>;
	readonly store?: string;
	readonly killGrace?: Duration.Duration;
}): Effect.Effect<void, SetupError, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const argv = installCommand(params.manager.name, params.install);
		const line = argv.join(" ");
		const executable = yield* Effect.fromResult(executableOf(params.manager, params.runtimes));
		// The same line `formatCommandLine` makes for a command (`src/setup/` may not import `format.ts`).
		yield* Effect.logInfo(`$ ${line}`);
		const path = yield* Path.Path;
		const ended: Ended = yield* Effect.scoped(
			Effect.gen(function* () {
				const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
				// Removed when this scope closes, after the child's own release; the kit's removal never decides the outcome.
				const files = yield* ChildSpawn.isolateRunnerFiles(
					path.join(params.tempDirectory, "silk", RUNNER_FILES_DIRECTORY),
					{ share: SHARED_RUNNER_FILES },
				);
				const handle = yield* spawner.spawn(
					ChildProcess.make(
						executable,
						argv.slice(1),
						childOptions({
							base: params.environment,
							platform: params.platform,
							files,
							extra: {
								...INSTALL_ENVIRONMENT,
								...PackageManagerPin.keepInstalledEnvironment(params.manager.name),
								...(params.store === undefined
									? {}
									: PackageManagerCache.environment(params.manager.name, params.store)),
							},
							pathPrepends: params.pathPrepends,
							cwd: params.workspace,
							...(params.killGrace === undefined ? {} : { killGrace: params.killGrace }),
						}),
					),
				);
				const status = yield* handle.exitStatus;
				return status._tag === "Signaled"
					? ({ _tag: "Signaled", signal: status.signal } as const)
					: ({ _tag: "Exited", code: status.code } as const);
			}),
		).pipe(
			// Only what the platform raised: a spawn that failed or a file that could not be written.
			// Interruption is not an error here and passes through.
			Effect.catch((error) =>
				Effect.as(Effect.logDebug(`The install could not be run: ${String(error)}`), {
					_tag: "CouldNotRun",
				} as const),
			),
		);
		switch (ended._tag) {
			case "Exited":
				return ended.code === 0
					? undefined
					: yield* Effect.fail(
							failed(`Installing dependencies failed: \`${line}\` exited with exit code ${ended.code}.`),
						);
			case "Signaled":
				return yield* Effect.fail(
					failed(`Installing dependencies failed: \`${line}\` was ended by the signal ${ended.signal}.`),
				);
			case "CouldNotRun":
				return yield* Effect.fail(failed(`Installing dependencies failed: \`${line}\` could not be run.`));
		}
	});
