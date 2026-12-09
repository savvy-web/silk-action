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
 * 3. **Probe.** `<binDir>/<binary> --version` runs by absolute path in a neutral directory (`setup/probe.ts`: the
 *    action's inputs, state, credentials and runner command files withheld, at most 1 KiB read,
 *    30 seconds, `SIGTERM` then `SIGKILL`), and the version it reports must be the one asked for.
 *    Whatever the cache or the network handed over, a binary that does not say it is that
 *    version is not put on `PATH`.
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

import type { ToolInstallerError } from "@effected/github-actions";
import { ToolInstaller } from "@effected/github-actions";
import type { DistributionError } from "@effected/runtimes/distribution";
import { RuntimeDistribution } from "@effected/runtimes/distribution";
import { Effect, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { RuntimeName, SetupRuntime } from "../contract/setup.js";
import { EXACT_VERSION } from "../contract/setup.js";
import { SetupError } from "./error.js";
import type { Host } from "./host.js";
import type { ProbeLimits } from "./probe.js";
import { DEFAULT_PROBE_LIMITS, checkVersion, linesOf, probeVersion } from "./probe.js";

/** A runtime that was installed, and where its executable is. */
export interface InstalledRuntime {
	readonly name: RuntimeName;
	readonly version: string;
	/** The directory whose executables belong on `PATH`. */
	readonly binDir: string;
}

/**
 * The kit's `reason` for a failed provision, as the message names it: the literal and nothing else the error holds.
 *
 * @remarks
 * No `sha256` is passed (runtime downloads are not checksum-verified in this build), so the two integrity reasons
 * cannot be raised today. The switch has no default, so a reason the kit adds fails to compile here and is decided
 * on, not printed unexamined.
 */
const reasonOf = (error: ToolInstallerError): string => {
	switch (error.reason) {
		case "downloadFailed":
		case "extractFailed":
		case "cacheFailed":
		case "integrityMismatch":
		case "integrityUnverifiable":
		case "layoutUnexpected":
			return error.reason;
		default:
			return error.reason satisfies never;
	}
};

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
	const lines = linesOf(text);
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
	cwd: string,
	limits: ProbeLimits,
): Effect.Effect<void, SetupError, ChildProcessSpawner.ChildProcessSpawner> =>
	probeVersion(file, { host, environment, cwd, limits }).pipe(
		Effect.flatMap((outcome) =>
			checkVersion(
				`The installed ${named(runtime)} for ${onHost(host)}`,
				limits,
				(text) => reportedVersion(runtime.name, text),
				runtime.version,
				outcome,
			),
		),
		Effect.mapError(failed),
	);

/**
 * Installs one runtime for this host: resolves its archive, provisions it in
 * the tool cache, and checks the binary reports the version asked for.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s
 * `all`), read once by the caller: the probe's own environment is that, with
 * the action's inputs, state and credentials removed, and `cwd` is the directory
 * it runs in (the runner's temp directory, never the plan's repository). Fails with a
 * `SetupError` for the `runtimes` component. See the module doc for what a
 * message may carry.
 */
export const installRuntime = (
	runtime: SetupRuntime,
	host: Host,
	environment: Readonly<Record<string, string>>,
	cwd: string,
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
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
					failed(`Cannot install ${named(runtime)} on ${onHost(host)}: the installer failed (${reasonOf(error)}).`),
				),
			);
		yield* verifyVersion(runtime, host, `${binDir}/${distribution.binary}`, environment, cwd, limits);
		return { name: runtime.name, version: runtime.version, binDir };
	});
