/**
 * Asking an installed binary its version, with a bound on what it may print,
 * a deadline and a hard stop.
 *
 * @remarks
 * The one probe the setup phase's components share (a runtime's and a package
 * manager's). `<file> --version` runs by absolute path with the action's
 * inputs, state, credentials and runner command files (`GITHUB_OUTPUT`,
 * `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY`) removed
 * from its environment. It reads at most 1 KiB of what the binary prints and
 * gives up after 30 seconds. Either way its process group is sent `SIGTERM`
 * and, 2 seconds later, `SIGKILL`, so a binary that ignores `SIGTERM` is gone
 * too: without `forceKillAfter` the spawner waits for the exit with no limit.
 *
 * A probe never fails: how it ended is its answer ({@link Probe}), and the
 * caller words the failure. Nothing the child printed leaves this module
 * except the text of a report that ended inside the limit.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/probe
 */

import type { WithheldEnv } from "@effected/github-actions";
import { ChildEnv } from "@effected/github-actions";
import { Duration, Effect, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Host } from "./host.js";

/** The most a version probe's stdout may hold, in bytes. The longest real report (Deno's) is about 120. */
const PROBE_LIMIT_BYTES = 1024;

/** How long a version probe may take before it is given up on and stopped. */
const PROBE_TIMEOUT = Duration.seconds(30);

/**
 * How long a probe that was sent `SIGTERM` has to exit before its process group is sent `SIGKILL`.
 *
 * @remarks
 * Without it the spawner waits for the exit with no limit, so a binary that ignores `SIGTERM` would
 * hold the setup phase (and, past the job's end, outlive it) however short the deadline.
 */
const PROBE_KILL_GRACE = Duration.seconds(2);

/** The two time bounds of a version probe; a test passes shorter ones. */
export interface ProbeLimits {
	/** How long the probe may take before it is given up on. */
	readonly timeout: Duration.Duration;
	/** How long a stopped probe has to exit on `SIGTERM` before it is killed. */
	readonly killGrace: Duration.Duration;
}

/** The limits a real install uses. */
export const DEFAULT_PROBE_LIMITS: ProbeLimits = { timeout: PROBE_TIMEOUT, killGrace: PROBE_KILL_GRACE };

/**
 * What a probe's environment must not hold: the action's inputs, state and credentials
 * (`ChildEnv.actionPrivate`) and the five runner command files (`ChildEnv.runnerFiles`).
 *
 * @remarks
 * A plan's command is given throwaway runner files (`operations/child-env.ts`). A probe runs a
 * binary that has not yet been vouched for and has no business with the step's outputs, state,
 * environment or `PATH`, so it is given none at all, not throwaway ones.
 */
const PROBE_WITHHELD = {
	names: [...ChildEnv.actionPrivate.names, ...ChildEnv.runnerFiles],
	prefixes: ChildEnv.actionPrivate.prefixes,
} as const;

/** How a version probe ended, before its output is judged. */
export type Probe =
	| { readonly _tag: "Reported"; readonly text: string }
	| { readonly _tag: "TooLong" }
	| { readonly _tag: "Failed"; readonly code: number }
	| { readonly _tag: "Signaled" }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "CouldNotRun" };

/**
 * Runs `<file> --version` with `env` and reads at most {@link PROBE_LIMIT_BYTES} of its stdout.
 *
 * @remarks
 * Stdin and stderr are ignored. The read stops one chunk past the limit, so a
 * binary that never stops printing costs a bounded amount of memory, and the
 * scope that holds the process ends it: `SIGTERM` to its process group, then `SIGKILL` after
 * `killGrace` if anything in the group is still alive. The process's exit status is read only
 * when its output ended inside the limit.
 */
const spawnProbe = (file: string, env: WithheldEnv, killGrace: Duration.Duration) =>
	Effect.scoped(
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const handle = yield* spawner.spawn(
				ChildProcess.make(file, ["--version"], {
					...env,
					stdin: "ignore",
					stderr: "ignore",
					forceKillAfter: killGrace,
				}),
			);
			const read = yield* handle.stdout.pipe(
				Stream.mapAccum(
					() => 0,
					(total: number, chunk: Uint8Array) => [total + chunk.length, [{ chunk, total: total + chunk.length }]],
				),
				Stream.takeUntil(({ total }) => total > PROBE_LIMIT_BYTES),
				Stream.runCollect,
			);
			const total = read.at(-1)?.total ?? 0;
			if (total > PROBE_LIMIT_BYTES) {
				return { _tag: "TooLong" } as const;
			}
			const status = yield* handle.exitStatus;
			if (status._tag === "Signaled") {
				return { _tag: "Signaled" } as const;
			}
			if (status.code !== 0) {
				return { _tag: "Failed", code: status.code } as const;
			}
			const bytes = new Uint8Array(total);
			let offset = 0;
			for (const { chunk } of read) {
				bytes.set(chunk, offset);
				offset += chunk.length;
			}
			return { _tag: "Reported", text: new TextDecoder().decode(bytes) } as const;
		}),
	);

/**
 * Asks `file` its version and answers how that ended.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s `all`), read once by the
 * caller: the child's own is that with the action's inputs, state and credentials removed, and
 * `pathPrepends` (a package manager's `node` is found there) in front of its `PATH`.
 */
export const probeVersion = (
	file: string,
	options: {
		readonly host: Host;
		readonly environment: Readonly<Record<string, string>>;
		readonly pathPrepends?: ReadonlyArray<string>;
		readonly limits: ProbeLimits;
	},
): Effect.Effect<Probe, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const { host, limits } = options;
		const [first, ...rest] = options.pathPrepends ?? [];
		const prepended =
			first === undefined
				? {}
				: ChildEnv.prependPath([first, ...rest], { base: options.environment, platform: host.platform }).env;
		const env = ChildEnv.withhold(options.environment, { ...PROBE_WITHHELD, platform: host.platform, set: prepended });
		return yield* spawnProbe(file, env, limits.killGrace).pipe(
			Effect.timeoutOption(limits.timeout),
			Effect.map((finished) => Option.getOrElse(finished, (): Probe => ({ _tag: "TimedOut" }))),
			Effect.orElseSucceed((): Probe => ({ _tag: "CouldNotRun" })),
		);
	});

/**
 * The sentence for a probe that did not report, or `None` when it did.
 *
 * @remarks
 * `subject` is the binary as the message names it ("The installed node 26.14.0 for linux x64").
 * Fixed text and the exit code only, never the child's output.
 */
export const probeFailure = (subject: string, limits: ProbeLimits, outcome: Probe): Option.Option<string> => {
	switch (outcome._tag) {
		case "CouldNotRun":
			return Option.some(`${subject} could not be run to check its version.`);
		case "TimedOut":
			return Option.some(
				`${subject} did not answer within ${Duration.toSeconds(limits.timeout)} seconds when asked for its version.`,
			);
		case "Signaled":
			return Option.some(`${subject} was stopped by a signal when asked for its version.`);
		case "Failed":
			return Option.some(`${subject} failed with exit code ${outcome.code} when asked for its version.`);
		case "TooLong":
			return Option.some(`${subject} reported a version that could not be read.`);
		case "Reported":
			return Option.none();
	}
};

/** The lines of a report, allowing one trailing newline. */
export const linesOf = (text: string): ReadonlyArray<string> =>
	(text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
