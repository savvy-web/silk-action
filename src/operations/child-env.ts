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
 * Everything here is pure (no service, nothing read from the ambient process) but `isolatedChild`, which makes the
 * throwaway runner files: the kit's `ChildSpawn.isolated`, so the files and the options come from one `share` list.
 *
 * @module operations/child-env
 */

import type { RunnerFileName } from "@effected/github-actions";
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
 * kit's `ChildSpawn` withholds all three by default. A name the operation itself sets is left out of the list for
 * that spawn ({@link sharedFor}): in the kit a shared name is the step's own whatever `set` says.
 */
const SHARED_RUNNER_FILES: ReadonlyArray<RunnerFileName> = [
	"GITHUB_STEP_SUMMARY",
	"GITHUB_ARTIFACTS",
	"GITHUB_ARTIFACTS_LIST",
];

/**
 * The runner files to share with a child that is given `extra` as its own entries: the job's summary and attestation
 * files, less any name `extra` sets.
 *
 * @remarks
 * The plan is the bot's statement of what to run, so an operation's own `env` wins over everything, a shared runner
 * file included. In the kit's `ChildSpawn` an entry in `set` for a shared name is overridden by the step's own value,
 * so the name has to be left out of the list: it then gets a throwaway stand-in (or stays withheld, as the
 * attestation list does), and the operation's entry replaces that through `set`. On `win32` a name matches in any
 * casing, as the kit's overlay does; elsewhere a differently cased name is another variable and shares nothing.
 */
const sharedFor = (extra: Readonly<Record<string, string>>, platform: string): ReadonlyArray<RunnerFileName> => {
	const set = new Set(Object.keys(extra).map((name) => (platform === "win32" ? name.toUpperCase() : name)));
	return SHARED_RUNNER_FILES.filter((name) => !set.has(platform === "win32" ? name.toUpperCase() : name));
};

/**
 * What a child is spawned with, and the throwaway runner files it writes instead of the step's own: the kit's
 * `ChildSpawn.isolated`, made from one `share` list so the files and the environment cannot be paired apart.
 *
 * @remarks
 * The files go in a directory of their own under `directory`, removed when the enclosing scope closes (after the
 * child's own release, if the child was spawned in that scope); the kit's removal is best-effort and never decides
 * how the work ended. The options are the kit's `ChildSpawn.options` over `base` without
 * `ChildEnv.actionAndStepPrivate`'s variables, then in the kit's order: `PATH` with `pathPrepends` in front of it (the
 * setup phase's directories, first wins; none leaves `PATH` as it was, absent included; the kit's `prependBasePath`),
 * the throwaway files, `extra` (what setup added with the operation's own `env` laid over it, see
 * {@link mergeCommandEnvironment}) as `set`, then the job's own summary and attestation files ({@link sharedFor}). A
 * `PATH` in `extra` replaces the prepended one whole, by design. An operation's entries win over everything else, the
 * runner files included: the plan is the bot's statement of what to run, and an entry in `set` may re-grant a
 * withheld name, so an operation's `env` can too. On `win32` the overlay matches a name in any casing and writes it
 * under the spelling `base` already holds, so an operation's `PATH` replaces `Path` rather than sitting beside it;
 * elsewhere a differently-cased name `base` holds stays.
 *
 * The `options` are a whole `ChildProcess` options value: `extendEnv: false` (the parent's own block stays out), stdin
 * ignored, stdout and stderr inherited, `forceKillAfter` at `killGrace` (five seconds when none is given), the
 * process group of its own the spawner makes on POSIX, and `cwd` when one is given. `files` maps each replaced
 * runner file's variable to its throwaway file's path.
 */
export const isolatedChild = (
	directory: string,
	params: {
		readonly base: Readonly<Record<string, string>>;
		readonly platform: string;
		readonly extra: Readonly<Record<string, string>>;
		readonly pathPrepends: ReadonlyArray<string>;
		readonly cwd?: string;
		readonly killGrace?: Duration.Input;
	},
) =>
	ChildSpawn.isolated(directory, {
		base: params.base,
		platform: params.platform,
		prependBasePath: params.pathPrepends,
		share: sharedFor(params.extra, params.platform),
		set: params.extra,
		...(params.cwd === undefined ? {} : { cwd: params.cwd }),
		...(params.killGrace === undefined ? {} : { killGrace: params.killGrace }),
	});
