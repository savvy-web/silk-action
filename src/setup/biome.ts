/**
 * Installing Biome: provision the release binary in the runner's tool cache and
 * prove it answers with the version asked for.
 *
 * @remarks
 * Two steps, in order:
 *
 * 1. **Provision.** `ToolInstaller.provisionFile` finds the runner's tool cache
 *    entry first and downloads only on a miss. Biome ships as one bare
 *    executable per host, so there is no archive: the release asset is cached
 *    under the name `biome`. A hit counts only when the entry holds that file,
 *    so a cache entry without it is installed again. No `sha256` is passed
 *    (tool downloads are not checksum-verified, as for the runtimes), so the
 *    version probe below is the only check on what came down.
 * 2. **Probe.** `<binDir>/biome --version` runs by absolute path in a neutral
 *    directory (`setup/probe.ts`), and what it prints must be one line,
 *    `Version: <version>`, naming the version asked for. Whatever the cache or
 *    the network handed over, a binary that does not say it is that version is
 *    not put on `PATH`.
 *
 * **What a failure says.** Every message is fixed text plus the version the
 * plan named, the host, and the kit's reason literal. It never carries a URL,
 * a download body, an installer's `subject`, `stderr` or `cause`, or a child's
 * output. The version a probe reported is named only when it has the shape of
 * an exact version (`EXACT_VERSION`); anything else is "could not be read".
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/biome
 */

import type { ToolInstallerError } from "@effected/github-actions";
import { ToolInstaller } from "@effected/github-actions";
import { Effect, Option } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { SetupBiome } from "../contract/setup.js";
import { EXACT_VERSION } from "../contract/setup.js";
import { SetupError } from "./error.js";
import type { Host } from "./host.js";
import type { ProbeLimits } from "./probe.js";
import { DEFAULT_PROBE_LIMITS, checkVersion, linesOf, probeVersion } from "./probe.js";

/** The name the binary is cached under and run as. */
const BINARY = "biome";

/** The release tag's npm-package prefix, percent-encoded: Biome tags releases `@biomejs/biome@<version>`. */
const TAG_PREFIX = "%40biomejs%2Fbiome%40";

/**
 * Where Biome's release binary for a version and a host comes from.
 *
 * @remarks
 * The asset is named `biome-<linux|darwin>-<x64|arm64>`, and the binary is cached under the name `biome` so it is
 * invoked as the plan's commands write it. The version is interpolated as it is: it is an exact version
 * (`EXACT_VERSION`), which holds no character that needs encoding in a path.
 */
export const biomeDownload = (
	version: string,
	host: Host,
): { readonly url: string; readonly binary: typeof BINARY } => ({
	url: `https://github.com/biomejs/biome/releases/download/${TAG_PREFIX}${version}/biome-${host.platform}-${host.arch}`,
	binary: BINARY,
});

/** Biome once it is installed, and where its executable is. */
export interface InstalledBiome {
	readonly version: string;
	/** Where the version came from: the plan named it, or the repository's own configuration did. */
	readonly source: "plan" | "config";
	/** The directory whose executables belong on `PATH`. */
	readonly binDir: string;
}

/**
 * The kit's `reason` for a failed provision, as the message names it: the literal and nothing else the error holds.
 *
 * @remarks
 * No `sha256` is passed, so the two integrity reasons cannot be raised today. The switch has no default, so a reason
 * the kit adds fails to compile here and is decided on, not printed unexamined.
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

/** The host, as the messages name it. */
const onHost = (host: Host): string => `${host.platform} ${host.arch}`;

/** A failed install, as the setup phase reports it. */
const failed = (message: string): SetupError => new SetupError({ component: "tools", message });

/**
 * The version `biome --version` states, when it has the shape Biome prints and the version is an exact one.
 *
 * @remarks
 * Biome prints `Version: <version>` and nothing else. One trailing newline is allowed. Anything else, including a
 * version followed by text, is `None`.
 */
const reportedVersion = (text: string): Option.Option<string> => {
	const lines = linesOf(text);
	const candidate = lines.length === 1 ? /^Version: (\S+)$/u.exec(lines[0] ?? "")?.[1] : undefined;
	return candidate !== undefined && EXACT_VERSION.test(candidate) ? Option.some(candidate) : Option.none();
};

/**
 * Installs Biome for this host: provisions the release binary in the tool
 * cache and checks it reports the version asked for.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s `all`), read once by the caller: the probe's
 * own environment is that, with the action's inputs, state and credentials removed, and `tempDirectory` is the
 * directory it runs in (the runner's temp directory, never the plan's repository). Fails with a `SetupError` for the
 * `tools` component. See the module doc for what a message may carry.
 */
export const installBiome = (
	tool: SetupBiome,
	context: {
		readonly host: Host;
		readonly environment: Readonly<Record<string, string>>;
		readonly tempDirectory: string;
	},
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
): Effect.Effect<InstalledBiome, SetupError, ToolInstaller | ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const { host, environment, tempDirectory } = context;
		const { version } = tool;
		const installer = yield* ToolInstaller;
		const { binDir } = yield* installer
			.provisionFile({ tool: BINARY, version, ...biomeDownload(version, host) })
			.pipe(
				Effect.mapError((error) =>
					failed(`Cannot install biome ${version} on ${onHost(host)}: the installer failed (${reasonOf(error)}).`),
				),
			);
		yield* probeVersion(`${binDir}/${BINARY}`, { host, environment, cwd: tempDirectory, limits }).pipe(
			Effect.flatMap((outcome) =>
				checkVersion(`The installed biome ${version} for ${onHost(host)}`, limits, reportedVersion, version, outcome),
			),
			Effect.mapError(failed),
		);
		return { version, source: "plan", binDir };
	});
