/**
 * The environment one operation's command receives.
 *
 * @remarks
 * What a workflow `run:` step would see, minus what belongs to this action
 * alone: its inputs and saved state (`INPUT_*`, `STATE_*`), the Actions
 * runtime credentials and the OIDC request credentials. Those are removed,
 * not blanked, so a command asking whether a name is set does not find it.
 * The runner's file commands point at the operation's own throwaway files (the
 * kit's `ChildSpawn.isolateRunnerFiles`), so the command cannot write this
 * action's outputs or the state `post` reads. `GITHUB_STEP_SUMMARY` and the
 * attestation files are carried, so a command can add to the job summary and
 * to the step's attestation subjects as a `run:` step can.
 *
 * This is hygiene, not a boundary: a process on the same runner, as the same
 * user, can read the action's environment by other means.
 *
 * `childOptions` and the rest are pure: no service, nothing read from the ambient process. `withRunnerFiles` is the one
 * effect here, over the kit's `ChildSpawn.isolateRunnerFiles`.
 *
 * @module operations/child-env
 */

import type { ChildSpawnCommandOptions } from "@effected/github-actions";
import { ChildEnv, ChildSpawn } from "@effected/github-actions";
import type { Duration, FileSystem, Path, PlatformError } from "effect";
import { Effect, Scope } from "effect";

/** `RUNNER_OS` values and the Node platform each names. */
const PLATFORMS: ReadonlyMap<string, string> = new Map([
	["Linux", "linux"],
	["macOS", "darwin"],
	["Windows", "win32"],
]);

/**
 * The Node-style platform for a runner's `RUNNER_OS` value: `Linux` is
 * `linux`, `macOS` is `darwin`, `Windows` is `win32`, and anything else is
 * `linux`.
 */
export const platformOf = (os: string): string => PLATFORMS.get(os) ?? "linux";

/**
 * What setup adds to a command's environment, with the operation's own `env` on top.
 *
 * @remarks
 * A name in `own` removes every name in `setup` that equals it ignoring case,
 * then `own`'s entries are applied. Setup gives the store variable in two
 * spellings (`pnpm_config_store_dir` and `PNPM_CONFIG_STORE_DIR`) and the
 * package managers prefer the upper-case one, so an operation that names the
 * variable in either spelling replaces both of setup's, and a plain spread
 * would let the other one win over it. The operation's own names are never
 * removed by one another. Pure.
 */
export const mergeCommandEnvironment = (
	setup: Readonly<Record<string, string>>,
	own: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> => {
	if (own === undefined) {
		return setup;
	}
	const named = new Set(Object.keys(own).map((name) => name.toLowerCase()));
	return {
		...Object.fromEntries(Object.entries(setup).filter(([name]) => !named.has(name.toLowerCase()))),
		...own,
	};
};

/**
 * The runner files a child is not given stand-ins for: the job's own, shared on purpose.
 *
 * @remarks
 * The job summary and the step's attestation subjects (`GITHUB_ARTIFACTS`, and `GITHUB_ARTIFACTS_LIST`, the read-only
 * view of those declared so far), so a command can add to the summary and to the subjects as a `run:` step can. The
 * kit's `ChildSpawn` withholds all three by default and `ChildSpawn.isolateRunnerFiles` would replace the first two
 * with empty files; each is given back the action's own value, and none at all when the action has none.
 */
const SHARED_RUNNER_FILES: ReadonlyArray<string> = ["GITHUB_STEP_SUMMARY", "GITHUB_ARTIFACTS", "GITHUB_ARTIFACTS_LIST"];

/**
 * What a child is spawned with: its whole environment and the kit's action defaults for the rest.
 *
 * @remarks
 * The kit's `ChildSpawn.options` over `base` without {@link ChildEnv.actionAndStepPrivate}'s variables, then the
 * overlay applied after the removal and in order: `PATH` with `pathPrepends` in front of it (the setup phase's
 * directories, first wins; none leaves `PATH` as it was, absent included), the throwaway runner files `files`
 * (`ChildSpawn.isolateRunnerFiles`' answer), the job's own summary and attestation files (shared on purpose, see
 * `SHARED_RUNNER_FILES`), then `extra` (what setup added with the operation's own `env` laid over it, see
 * {@link mergeCommandEnvironment}) on top. The prepended `PATH` is computed here and not given to the kit as
 * `prependPath`, because the kit prepends to a `PATH` in the overlay, and an operation that sets `PATH` replaces the
 * prepended one by design. An operation's entries win over everything else, the runner files included: the plan is
 * the bot's statement of what to run, and an entry in `set` may re-grant a withheld name, so an operation's `env` can
 * too. On `win32` the overlay matches a name in any casing and writes it under the spelling `base` already holds, so
 * an operation's `PATH` replaces `Path` rather than sitting beside it; elsewhere a differently-cased name `base`
 * holds stays.
 *
 * The answer is a whole `ChildProcess` options value: `extendEnv: false` (the parent's own block stays out), stdin
 * ignored, stdout and stderr inherited, `forceKillAfter` at `killGrace` (five seconds when none is given), the
 * process group of its own the spawner makes on POSIX, and `cwd` when one is given.
 */
export const childOptions = (params: {
	readonly base: Readonly<Record<string, string>>;
	readonly platform: string;
	readonly files: Readonly<Record<string, string>>;
	readonly extra: Readonly<Record<string, string>>;
	readonly pathPrepends: ReadonlyArray<string>;
	readonly cwd?: string;
	readonly killGrace?: Duration.Input;
}): ChildSpawnCommandOptions => {
	const [first, ...rest] = params.pathPrepends;
	const prepended =
		first === undefined
			? {}
			: ChildEnv.prependPath([first, ...rest], { base: params.base, platform: params.platform }).env;
	const shared = Object.fromEntries(SHARED_RUNNER_FILES.map((name) => [name, params.base[name]]));
	return ChildSpawn.options({
		base: params.base,
		platform: params.platform,
		set: { ...prepended, ...params.files, ...shared, ...params.extra },
		...(params.cwd === undefined ? {} : { cwd: params.cwd }),
		...(params.killGrace === undefined ? {} : { killGrace: params.killGrace }),
	});
};

/**
 * Runs `use` with throwaway runner files in a directory of their own (the kit's `ChildSpawn.isolateRunnerFiles`) and
 * removes the directory when `use` has ended.
 *
 * @remarks
 * The kit's removal is core's, which dies when it cannot remove what it made: a child that took the directory's write
 * permission away, or a process left behind writing into it, would turn a command that ran to the end into a failure.
 * The files belong to a scope of their own that closes after `use`, so the child is already stopped, and a removal that
 * fails is swallowed and logged at `Debug` as one fixed line (no path and no error text): cleaning up cannot decide how
 * the work ended. `use` holds the child's own scope, so the process group is gone before the directory is removed.
 */
export const withRunnerFiles = <A, E, R>(
	directory: string,
	use: (files: Readonly<Record<string, string>>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PlatformError.PlatformError, R | FileSystem.FileSystem | Path.Path> =>
	Effect.acquireUseRelease(
		Scope.make(),
		(scope) => ChildSpawn.isolateRunnerFiles(directory).pipe(Scope.provide(scope), Effect.flatMap(use)),
		(scope, exit) =>
			Scope.close(scope, exit).pipe(
				Effect.catchCause(() => Effect.logDebug("The throwaway runner files could not be removed")),
			),
	);
