/**
 * Asking an installed binary its version, with a bound on what it may print,
 * a deadline and a hard stop.
 *
 * @remarks
 * The one probe the setup phase's components share (a runtime's, a package
 * manager's and a tool's: Biome's and BATS's). `<file> --version` runs by absolute path with the action's
 * inputs, state, credentials and runner command files (the kit's
 * `ChildEnv.runnerFiles`: the output, environment, path, state, step summary and attestation files) removed
 * from its environment (the kit's `ChildEnv.actionAndStepPrivate`). A binary that
 * has not yet been vouched for has no business with the step's outputs, state,
 * environment or `PATH`, so it is given none at all, not throwaway ones (a plan's
 * command is, in `operations/child-env.ts`). It reads at most 1 KiB of what the
 * binary prints and gives up after 30 seconds. Either way its process group is
 * sent `SIGTERM` and, 2 seconds later, `SIGKILL`, so a binary that ignores
 * `SIGTERM` is gone too: without `forceKillAfter` the spawner waits for the exit with
 * no limit.
 *
 * It runs in a directory the caller names, never the action's own: after a
 * checkout that is the plan's repository, whose `packageManager`, `devEngines`
 * and `.npmrc` a package manager's `--version` could act on, so the answer
 * would depend on the repository and not on the binary.
 *
 * A probe never fails: how it ended is its answer ({@link Probe}), and
 * {@link checkVersion} rules on it, for every component alike. Nothing the child
 * printed leaves this module except the text of a report that ended inside the
 * limit.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/probe
 */

import type { WithheldEnv } from "@effected/github-actions";
import { ChildEnv } from "@effected/github-actions";
import { Duration, Effect, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { EXACT_VERSION } from "../contract/setup.js";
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
const spawnProbe = (file: string, env: WithheldEnv, cwd: string, killGrace: Duration.Duration) =>
	Effect.scoped(
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const handle = yield* spawner.spawn(
				ChildProcess.make(file, ["--version"], {
					...env,
					cwd,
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

/** What a probe runs with. */
export interface ProbeOptions {
	readonly host: Host;
	readonly environment: Readonly<Record<string, string>>;
	/** The directory the binary runs in. */
	readonly cwd: string;
	readonly pathPrepends?: ReadonlyArray<string>;
	readonly limits: ProbeLimits;
}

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
	options: ProbeOptions,
): Effect.Effect<Probe, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const { host, limits } = options;
		const env = ChildEnv.withhold(options.environment, {
			...ChildEnv.actionAndStepPrivate,
			platform: host.platform,
			prependPath: options.pathPrepends ?? [],
		});
		return yield* spawnProbe(file, env, options.cwd, limits.killGrace).pipe(
			Effect.timeoutOption(limits.timeout),
			Effect.map((finished) => Option.getOrElse(finished, (): Probe => ({ _tag: "TimedOut" }))),
			Effect.orElseSucceed((): Probe => ({ _tag: "CouldNotRun" })),
		);
	});

/**
 * Rules on how a probe ended: succeeds only when the binary reported the version asked for.
 *
 * @remarks
 * Every outcome is ruled on here and nowhere else, so a variant added to {@link Probe} fails to compile in
 * this switch and cannot pass a version check by being unhandled. `subject` is the binary as the message
 * names it ("The installed node 26.14.0 for linux x64"); `parse` reads the version out of a report, or
 * `None` when it does not have the shape that binary prints. The failure is fixed text, the exit code and a
 * version only when `parse` read one, never the child's output; each component turns it into its own error.
 */
export const checkVersion = (
	subject: string,
	limits: ProbeLimits,
	parse: (text: string) => Option.Option<string>,
	expected: string,
	outcome: Probe,
): Effect.Effect<void, string> => {
	const unreadable = Effect.fail(`${subject} reported a version that could not be read.`);
	switch (outcome._tag) {
		case "Reported": {
			const reported = parse(outcome.text);
			if (Option.isNone(reported)) {
				return unreadable;
			}
			return reported.value === expected
				? Effect.void
				: Effect.fail(`${subject} reported version ${reported.value}, not the ${expected} that was asked for.`);
		}
		case "TooLong":
			return unreadable;
		case "Failed":
			return Effect.fail(`${subject} failed with exit code ${outcome.code} when asked for its version.`);
		case "Signaled":
			return Effect.fail(`${subject} was stopped by a signal when asked for its version.`);
		case "TimedOut":
			return Effect.fail(
				`${subject} did not answer within ${Duration.toSeconds(limits.timeout)} seconds when asked for its version.`,
			);
		case "CouldNotRun":
			return Effect.fail(`${subject} could not be run to check its version.`);
		default:
			return outcome satisfies never;
	}
};

/**
 * Asks `file` its version and fails, with fixed text, unless it reports `expected`: the probe and the ruling on it,
 * which every component runs one after the other.
 *
 * @remarks
 * `subject` and `parse` are {@link checkVersion}'s; the rest are {@link probeVersion}'s. The failure is the message,
 * and each component makes its own error from it.
 */
export const verifyVersion = (
	file: string,
	options: ProbeOptions & {
		readonly subject: string;
		readonly parse: (text: string) => Option.Option<string>;
		readonly expected: string;
	},
): Effect.Effect<void, string, ChildProcessSpawner.ChildProcessSpawner> => {
	const { subject, parse, expected, ...probe } = options;
	return probeVersion(file, probe).pipe(
		Effect.flatMap((outcome) => checkVersion(subject, probe.limits, parse, expected, outcome)),
	);
};

/** `Some` of `candidate` when it has the shape of an exact version, `None` for anything else, including no candidate. */
export const exactVersion = (candidate: string | undefined): Option.Option<string> =>
	candidate !== undefined && EXACT_VERSION.test(candidate) ? Option.some(candidate) : Option.none();

/** The lines of a report, allowing one trailing newline. */
export const linesOf = (text: string): ReadonlyArray<string> =>
	(text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
