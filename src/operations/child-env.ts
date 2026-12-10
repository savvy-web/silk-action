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
 * `childOptions` and the rest are pure: no service, nothing read from the ambient process. `throwawayRunnerFiles` is the one
 * effect here, the kit's `ChildSpawn.isolateRunnerFiles` with the one `share` list, so the two calls the kit needs it in
 * cannot be applied apart.
 *
 * @module operations/child-env
 */

import type { ChildSpawnCommandOptions, RunnerFileName } from "@effected/github-actions";
import { ChildSpawn } from "@effected/github-actions";
import type { Duration } from "effect";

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
 * kit's `ChildSpawn` withholds all three by default. The one list goes to both of the kit's calls: to
 * `ChildSpawn.isolateRunnerFiles` through {@link throwawayRunnerFiles}, which makes no stand-in for a shared name, and
 * to {@link childOptions}, which hands the child the action's own value of each, and none at all when the action has
 * none. An entry in `set` beats `share`, so a files overlay made without the list would silently replace the job's own.
 */
const SHARED_RUNNER_FILES: ReadonlyArray<RunnerFileName> = [
	"GITHUB_STEP_SUMMARY",
	"GITHUB_ARTIFACTS",
	"GITHUB_ARTIFACTS_LIST",
];

/**
 * What a child is spawned with: its whole environment and the kit's action defaults for the rest.
 *
 * @remarks
 * The kit's `ChildSpawn.options` over `base` without `ChildEnv.actionAndStepPrivate`'s variables, then in the kit's
 * order: `PATH` with `pathPrepends` in front of it (the setup phase's directories, first wins; none leaves `PATH` as it
 * was, absent included; the kit's `prependBasePath`), the job's own summary and attestation files
 * ({@link SHARED_RUNNER_FILES}), then `files` (`ChildSpawn.isolateRunnerFiles`' answer, made with the same share list)
 * and `extra` (what setup added with the operation's own `env` laid over it, see {@link mergeCommandEnvironment}) as
 * `set`, on top. A `PATH` in `extra` replaces the prepended one whole, by design. An operation's entries win over
 * everything else, the runner files included: the plan is the bot's statement of what to run, and an entry in `set`
 * may re-grant a withheld name, so an operation's `env` can too. On `win32` the overlay matches a name in any casing
 * and writes it under the spelling `base` already holds, so an operation's `PATH` replaces `Path` rather than sitting
 * beside it; elsewhere a differently-cased name `base` holds stays.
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
}): ChildSpawnCommandOptions =>
	ChildSpawn.options({
		base: params.base,
		platform: params.platform,
		prependBasePath: params.pathPrepends,
		share: SHARED_RUNNER_FILES,
		set: { ...params.files, ...params.extra },
		...(params.cwd === undefined ? {} : { cwd: params.cwd }),
		...(params.killGrace === undefined ? {} : { killGrace: params.killGrace }),
	});

/**
 * Throwaway runner files for one child, in a directory of their own under `directory`, and the `set` overlay that
 * points the child at them: the kit's `ChildSpawn.isolateRunnerFiles` with {@link SHARED_RUNNER_FILES}.
 *
 * @remarks
 * Pass the answer as `files` to {@link childOptions}, which names the same list. The directory is removed when the
 * enclosing scope closes, after the child's own release if the child was spawned in that scope; the kit's removal is
 * best-effort and never decides how the work ended.
 */
export const throwawayRunnerFiles = (directory: string) =>
	ChildSpawn.isolateRunnerFiles(directory, { share: SHARED_RUNNER_FILES });
