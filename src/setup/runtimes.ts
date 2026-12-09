/**
 * Installing one runtime: resolve where it comes from, provision it in the
 * runner's tool cache, and prove the binary answers with the version asked for.
 *
 * @remarks
 * Three steps, in order:
 *
 * 1. **Resolve.** `RuntimeDistribution.resolveResult` (from the kit's
 *    `@effected/runtimes/distribution` subpath, which carries no resolver, no
 *    HTTP code and no release data) maps the runtime, its exact version and the
 *    host to an archive: `url`, `format`, `subdirectory` and `binary`. A version
 *    or host it has no archive for fails here, before anything is provisioned.
 * 2. **Provision.** `ToolInstaller.provisionArchive` finds the runner's tool
 *    cache entry first and downloads only on a miss. A hit counts only when the
 *    binary is a regular file inside the entry, so a cache entry without it is
 *    installed again. The tool name is the runtime's name. No `sha256` is
 *    passed: runtime downloads are not checksum-verified in this build (an
 *    owner decision), and the version probe below is the only check on what
 *    came down.
 * 3. **Probe.** `<binDir>/<binary> --version` runs by absolute path with the
 *    action's inputs, state, credentials and runner command files
 *    (`GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STATE`,
 *    `GITHUB_STEP_SUMMARY`) removed from its environment, and the version it
 *    reports must be the one asked for. Whatever the cache or the network handed
 *    over, a binary that does not say it is that version is not put on `PATH`.
 *    The probe reads at most 1 KiB of what the binary prints and gives up after
 *    30 seconds. Either way its process group is sent `SIGTERM` and, 2 seconds
 *    later, `SIGKILL`, so a binary that ignores `SIGTERM` is gone too.
 *
 * **What a failure says.** Every message is fixed text plus the plan's runtime
 * name and version, the host, and the kit's reason literal. It never carries a
 * URL, a download body, an installer's `subject`, `stderr` or `cause`, or a
 * child's output. The version a probe reported is named only when it has the
 * shape of an exact version (`EXACT_VERSION`); anything else is "could not be
 * read", so a hostile `--version` cannot put its own text in the log.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/runtimes
 */

import type { WithheldEnv } from "@effected/github-actions";
import { ChildEnv, ToolInstaller } from "@effected/github-actions";
import type { DistributionError } from "@effected/runtimes/distribution";
import { RuntimeDistribution } from "@effected/runtimes/distribution";
import { Duration, Effect, Option, Result, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { RuntimeName, SetupRuntime } from "../contract/setup.js";
import { EXACT_VERSION } from "../contract/setup.js";
import { SetupError } from "./error.js";
import type { Host } from "./host.js";

/** A runtime that was installed, and where its executable is. */
export interface InstalledRuntime {
	readonly name: RuntimeName;
	readonly version: string;
	/** The directory whose executables belong on `PATH`. */
	readonly binDir: string;
}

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

const DEFAULT_LIMITS: ProbeLimits = { timeout: PROBE_TIMEOUT, killGrace: PROBE_KILL_GRACE };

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
type Probe =
	| { readonly _tag: "Reported"; readonly text: string }
	| { readonly _tag: "TooLong" }
	| { readonly _tag: "Failed"; readonly code: number }
	| { readonly _tag: "Signaled" }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "CouldNotRun" };

/** The runtime's name and exact version, as the messages name it. */
const named = (runtime: SetupRuntime): string => `${runtime.name} ${runtime.version}`;

/** The host, as the messages name it. */
const onHost = (host: Host): string => `${host.platform} ${host.arch}`;

/** A failed install, as the setup phase reports it. */
const failed = (message: string): SetupError => new SetupError({ component: "runtimes", message });

/** Why a distribution could not be resolved: the version or the host is the problem, and which one. */
const unresolvable = (runtime: SetupRuntime, host: Host, error: DistributionError): SetupError => {
	const subject = `Cannot install ${named(runtime)} on ${onHost(host)}`;
	switch (error._tag) {
		case "InvalidVersionError":
			return failed(`${subject}: the version is not valid.`);
		case "UnsupportedVersionError":
			return failed(`${subject}: the version is not supported (${error.reason}).`);
		case "UnsupportedHostError":
			return failed(`${subject}: the host is not supported for this version.`);
	}
};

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
const probe = (file: string, env: WithheldEnv, killGrace: Duration.Duration) =>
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
 * The version a runtime's `--version` output states, when it has the shape that
 * runtime prints and the version is an exact one.
 *
 * @remarks
 * `node` prints `v<version>` and nothing else; `bun` prints `<version>` and
 * nothing else; `deno` prints `deno <version> (...)` on its first line and more
 * lines after it. One trailing newline is allowed. Anything else, including a
 * version followed by text, is `None`.
 */
const reportedVersion = (name: RuntimeName, text: string): Option.Option<string> => {
	const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
	const first = lines[0] ?? "";
	const candidate = ((): string | undefined => {
		switch (name) {
			case "node":
				return lines.length === 1 && first.startsWith("v") ? first.slice(1) : undefined;
			case "bun":
				return lines.length === 1 ? first : undefined;
			case "deno":
				return /^deno (\S+)(?: \(.*\))?$/u.exec(first)?.[1];
		}
	})();
	return candidate !== undefined && EXACT_VERSION.test(candidate) ? Option.some(candidate) : Option.none();
};

/**
 * Asks the installed binary its version, and fails unless it is the one the
 * plan asked for.
 */
const verifyVersion = (
	runtime: SetupRuntime,
	host: Host,
	file: string,
	environment: Readonly<Record<string, string>>,
	limits: ProbeLimits,
): Effect.Effect<void, SetupError, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const env = ChildEnv.withhold(environment, { ...PROBE_WITHHELD, platform: host.platform });
		const outcome = yield* probe(file, env, limits.killGrace).pipe(
			Effect.timeoutOption(limits.timeout),
			Effect.map((finished) => Option.getOrElse(finished, (): Probe => ({ _tag: "TimedOut" }))),
			Effect.orElseSucceed((): Probe => ({ _tag: "CouldNotRun" })),
		);
		const subject = `The installed ${named(runtime)} for ${onHost(host)}`;
		const unreadable = `${subject} reported a version that could not be read.`;
		switch (outcome._tag) {
			case "CouldNotRun":
				return yield* Effect.fail(failed(`${subject} could not be run to check its version.`));
			case "TimedOut":
				return yield* Effect.fail(
					failed(
						`${subject} did not answer within ${Duration.toSeconds(limits.timeout)} seconds when asked for its version.`,
					),
				);
			case "Signaled":
				return yield* Effect.fail(failed(`${subject} was stopped by a signal when asked for its version.`));
			case "Failed":
				return yield* Effect.fail(
					failed(`${subject} failed with exit code ${outcome.code} when asked for its version.`),
				);
			case "TooLong":
				return yield* Effect.fail(failed(unreadable));
			case "Reported": {
				const reported = reportedVersion(runtime.name, outcome.text);
				if (Option.isNone(reported)) {
					return yield* Effect.fail(failed(unreadable));
				}
				if (reported.value !== runtime.version) {
					return yield* Effect.fail(
						failed(`${subject} reported version ${reported.value}, not the ${runtime.version} that was asked for.`),
					);
				}
				return;
			}
		}
	});

/**
 * Installs one runtime for this host: resolves its archive, provisions it in
 * the tool cache, and checks the binary reports the version asked for.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s
 * `all`), read once by the caller: the probe's own environment is that, with
 * the action's inputs, state and credentials removed. Fails with a
 * `SetupError` for the `runtimes` component. See the module doc for what a
 * message may carry.
 */
export const installRuntime = (
	runtime: SetupRuntime,
	host: Host,
	environment: Readonly<Record<string, string>>,
	limits: ProbeLimits = DEFAULT_LIMITS,
): Effect.Effect<InstalledRuntime, SetupError, ToolInstaller | ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const distribution = yield* Result.match(
			RuntimeDistribution.resolveResult(runtime.name, { version: runtime.version, os: host.platform, arch: host.arch }),
			{
				onFailure: (error) => Effect.fail(unresolvable(runtime, host, error)),
				onSuccess: Effect.succeed,
			},
		);
		const installer = yield* ToolInstaller;
		const { binDir } = yield* installer
			.provisionArchive({ tool: runtime.name, version: runtime.version, ...distribution })
			.pipe(
				Effect.mapError((error) =>
					failed(`Cannot install ${named(runtime)} on ${onHost(host)}: the installer failed (${error.reason}).`),
				),
			);
		yield* verifyVersion(runtime, host, `${binDir}/${distribution.binary}`, environment, limits);
		return { name: runtime.name, version: runtime.version, binDir };
	});
