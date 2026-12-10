/**
 * The environment one operation's command receives.
 *
 * @remarks
 * What a workflow `run:` step would see, minus what belongs to this action
 * alone: its inputs and saved state (`INPUT_*`, `STATE_*`), the Actions
 * runtime credentials and the OIDC request credentials. Those are removed,
 * not blanked, so a command asking whether a name is set does not find it.
 * The runner's file commands point at the operation's own throwaway files, so
 * the command cannot write this action's outputs or the state `post` reads.
 * `GITHUB_STEP_SUMMARY` is carried, so a command can add to the job summary as
 * a `run:` step can.
 *
 * This is hygiene, not a boundary: a process on the same runner, as the same
 * user, can read the action's environment by other means.
 *
 * Pure: no service, nothing read from the ambient process.
 *
 * @module operations/child-env
 */

import { ChildEnv } from "@effected/github-actions";

/** The runner files one operation's command writes to instead of the action's own. */
export interface RunnerFiles {
	readonly GITHUB_OUTPUT: string;
	readonly GITHUB_ENV: string;
	readonly GITHUB_PATH: string;
	readonly GITHUB_STATE: string;
}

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
 * A command's whole environment.
 *
 * @remarks
 * One {@link ChildEnv.withhold} call: `base` without
 * {@link ChildEnv.actionPrivate}'s variables, then the kit's `set` overlay
 * applied after the removal and in order: `PATH` with `pathPrepends` in front
 * of it (the setup phase's directories, first wins; none leaves `PATH` as it
 * was, absent included), the four runner files, then `extra` (what setup
 * added with the operation's own `env` laid over it, see
 * {@link mergeCommandEnvironment}) on top. An operation that sets `PATH`
 * therefore replaces the prepended one. An operation's entries win over
 * everything else, the runner files included: the plan is the bot's statement
 * of what to run, and an entry in `set` may re-grant a withheld name, so an
 * operation's `env` can too. On `win32` the overlay matches a name in any
 * casing and writes it under the spelling `base` already holds, so an
 * operation's `PATH` replaces `Path` rather than sitting beside it; elsewhere
 * a differently-cased name `base` holds stays. Pass the answer to the spawn as a pair; `extendEnv: false` keeps the
 * parent's own block out.
 */
export const buildChildEnv = (params: {
	readonly base: Readonly<Record<string, string>>;
	readonly platform: string;
	readonly files: RunnerFiles;
	readonly extra: Readonly<Record<string, string>>;
	readonly pathPrepends: ReadonlyArray<string>;
}): { readonly env: Readonly<Record<string, string>>; readonly extendEnv: false } => {
	const [first, ...rest] = params.pathPrepends;
	const prepended =
		first === undefined
			? {}
			: ChildEnv.prependPath([first, ...rest], { base: params.base, platform: params.platform }).env;
	return ChildEnv.withhold(params.base, {
		...ChildEnv.actionPrivate,
		platform: params.platform,
		set: { ...prepended, ...params.files, ...params.extra },
	});
};
