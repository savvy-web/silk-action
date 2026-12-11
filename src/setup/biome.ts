/**
 * Installing Biome: provision the release binary in the runner's tool cache and
 * prove it answers with the version asked for.
 *
 * @remarks
 * Three steps, in order (the first only for a plan that asks for it):
 *
 * 0. **Detect.** A plan whose `biome` entry says `{ "kind": "biome", "source": "config" }` names no version:
 *    {@link chooseBiome} has {@link detectBiomeVersion} read the workspace's own
 *    `biome.jsonc` (or, when there is none, `biome.json`) and take the version
 *    from the top-level `$schema`. The setup phase does this first, before it
 *    downloads anything, and installs the choice later ({@link installBiomeAt});
 *    {@link installBiome} is the two together. That file belongs to the
 *    repository under test, so only a version of the exact shape ever leaves
 *    it: every failure is fixed text naming one of the two constant file names,
 *    never a path, a value or a parser message from the file. Only a regular
 *    file is read (a link is followed): a FIFO, a device, a socket or a
 *    directory is "could not be read" and is never opened.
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
 * plan named (or the file declared, once it has the shape of an exact version), the host and, for a failed
 * provision, the kit's own `ToolInstaller.show` line for the error (`reason.ts`: the reason, the subject quoted with
 * a URL's userinfo, query and fragment removed, and the HTTP status of a download that failed). It never carries a
 * child's `stderr`, a `cause`, a response body or a child's output. The version a probe reported is named only when it has the shape of
 * an exact version (`EXACT_VERSION`); anything else is "could not be read".
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/biome
 */

import { ToolInstaller } from "@effected/github-actions";
import { Jsonc } from "@effected/jsonc";
import { Effect, FileSystem, Option, Path, Predicate, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { SetupBiome } from "../contract/setup.js";
import { BIOME_MAJOR_FLOOR, EXACT_VERSION } from "../contract/setup.js";
import type { SetupError } from "./error.js";
import { toolsFailed as failed } from "./error.js";
import type { Host } from "./host.js";
import type { ProbeLimits } from "./probe.js";
import { DEFAULT_PROBE_LIMITS, exactVersion, verifyVersion } from "./probe.js";
import { installerFailed, onHost } from "./reason.js";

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
 * The version `biome --version` states, when it has the shape Biome prints and the version is an exact one.
 *
 * @remarks
 * Biome prints `Version: <version>` and a newline, and then a blank line (observed on the Linux and macOS runners: the
 * bytes are `Version: 2.6.9\n\n`, with nothing on stderr). The first line must be that and every line
 * after it must be empty. Anything else, including a version followed by text, is `None`.
 */
const reportedVersion = (text: string): Option.Option<string> => {
	const [first, ...rest] = text.split("\n");
	const candidate = rest.every((line) => line === "") ? /^Version: (\S+)$/u.exec(first ?? "")?.[1] : undefined;
	return exactVersion(candidate);
};

/** The longest version a repository's configuration may name: a stranger's file must not put a megabyte in a log, a result or an address. */
export const BIOME_VERSION_MAX_LENGTH = 64;

/** The files a repository's Biome configuration may be in, in the order they are looked for at the workspace root. */
export const BIOME_CONFIG_FILES = ["biome.jsonc", "biome.json"] as const;

/** The largest configuration file that is read: one MiB. A larger one is refused without being parsed. */
export const BIOME_CONFIG_MAX_BYTES = 1_048_576;

/** What the version in a `$schema` looks like: Biome publishes its schema at `schemas/<version>/schema.json`. */
const SCHEMA_VERSION = /schemas\/([^/]+)\/schema\.json/u;

/** The one failure message that names no file. */
const NO_CONFIG = `Cannot detect the Biome version: the workspace has no ${BIOME_CONFIG_FILES.join(" or ")}. Name the version in the plan.`;

/** What a failure to read, to size or to parse a file says. `file` is one of {@link BIOME_CONFIG_FILES}. */
const unreadable = (file: string): SetupError =>
	failed(`Cannot detect the Biome version: ${file} could not be read. Name the version in the plan.`);

/** What a `$schema` that gives no exact version says. */
const namesNoVersion = (file: string): SetupError =>
	failed(
		`Cannot detect the Biome version: ${file} names no exact version in its $schema. Name the version in the plan.`,
	);

/** What a `$schema` that names a Biome below the floor says. */
const tooOld = (file: string): SetupError =>
	failed(
		`Cannot detect the Biome version: ${file} names a Biome older than ${BIOME_MAJOR_FLOOR}, which is not supported.`,
	);

/**
 * What a `NotFound` means for a file: there is none, or there is a symbolic link to nothing. A link is still an entry,
 * so it is the file used and cannot be read; only no entry at all moves on to the next file.
 */
const absentOrDangling = (
	fs: FileSystem.FileSystem,
	path: string,
	file: string,
): Effect.Effect<Option.Option<string>, SetupError> =>
	fs.readLink(path).pipe(
		Effect.matchEffect({
			onFailure: () => Effect.succeed(Option.none()),
			onSuccess: () => Effect.fail(unreadable(file)),
		}),
	);

/** The bytes of a file already known to be a regular file, capped at the bound and a byte, decoded as strict UTF-8. */
const readRegularFile = (
	fs: FileSystem.FileSystem,
	path: string,
	file: string,
): Effect.Effect<Option.Option<string>, SetupError> =>
	fs.stream(path, { bytesToRead: BIOME_CONFIG_MAX_BYTES + 1 }).pipe(
		Stream.runCollect,
		Effect.map((chunks) => Buffer.concat(chunks)),
		Effect.matchEffect({
			onFailure: (error) =>
				error.reason._tag === "NotFound" ? absentOrDangling(fs, path, file) : Effect.fail(unreadable(file)),
			onSuccess: (bytes) =>
				bytes.length > BIOME_CONFIG_MAX_BYTES
					? Effect.fail(unreadable(file))
					: Effect.try({
							try: () => Option.some(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
							catch: () => unreadable(file),
						}),
		}),
	);

/**
 * At most {@link BIOME_CONFIG_MAX_BYTES} and one byte of a file, as text. `None` when there is no such file, so the
 * caller can look for the next; any other failure, a file that is not a regular file and a file over the bound are
 * `unreadable`.
 *
 * @remarks
 * What the path is, is settled before it is opened, following links (a link to a regular file is the file read). Only
 * a regular file is opened: a FIFO or a device the checked-out repository links to can block an `open` or a `read` in
 * a request nothing can abort, which no deadline could end and which would hold the process open past its exit, so it
 * is refused without an open. A path that is not there is `NotFound` here, which {@link absentOrDangling} sorts into
 * "no file" and "a link to nothing". The read is still capped, not the file measured first: a file that grows cannot
 * make the action read more than the bound and a byte.
 */
const readConfig = (
	fs: FileSystem.FileSystem,
	path: string,
	file: string,
): Effect.Effect<Option.Option<string>, SetupError> =>
	fs.stat(path).pipe(
		Effect.matchEffect({
			onFailure: (error) =>
				error.reason._tag === "NotFound" ? absentOrDangling(fs, path, file) : Effect.fail(unreadable(file)),
			onSuccess: (info) => (info.type === "File" ? readRegularFile(fs, path, file) : Effect.fail(unreadable(file))),
		}),
	);

/**
 * The version a repository's own Biome configuration declares, from the top-level `$schema` of its `biome.jsonc` or,
 * when that does not exist, its `biome.json`, at the workspace root.
 *
 * @remarks
 * The first file that exists is the one used, even when it then cannot be read: it never falls through to the second.
 * The version is the capture of `schemas/<version>/schema.json` in the `$schema` string, accepted only when it is an
 * exact version (`EXACT_VERSION`) of major version 2 or later. A `$schema` in a comment, in a nested object or that is
 * not a string is not read. The file is the repository's, and on a fork pull request a stranger's, so a failure is
 * one of four fixed messages (no file, could not be read, names no exact version, older than 2) that name a constant
 * file name and nothing from the file, and the one value that leaves it is a version of the exact shape.
 */
export const detectBiomeVersion = (
	workspace: string,
): Effect.Effect<string, SetupError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		for (const file of BIOME_CONFIG_FILES) {
			const text = yield* readConfig(fs, path.join(workspace, file), file);
			if (Option.isNone(text)) continue;
			const parsed = yield* Jsonc.parse(text.value).pipe(Effect.mapError(() => unreadable(file)));
			const schema = Predicate.isObject(parsed) ? parsed.$schema : undefined;
			const candidate = typeof schema === "string" ? SCHEMA_VERSION.exec(schema)?.[1] : undefined;
			if (candidate === undefined || candidate.length > BIOME_VERSION_MAX_LENGTH || !EXACT_VERSION.test(candidate)) {
				return yield* namesNoVersion(file);
			}
			if (Number(candidate.split(".")[0]) < BIOME_MAJOR_FLOOR) return yield* tooOld(file);
			return candidate;
		}
		return yield* failed(NO_CONFIG);
	});

/** The Biome a plan asked for, with its version settled: named by the plan, or detected from the repository's configuration. */
export interface BiomeChoice {
	readonly version: string;
	/** Where the version came from: the plan named it, or the repository's own configuration did. */
	readonly source: "plan" | "config";
}

/**
 * Settles which Biome a plan asks for: the version it names, or, for an entry of `{ kind: "biome", source: "config" }`, the one the repository's
 * own configuration declares ({@link detectBiomeVersion}).
 *
 * @remarks
 * A plan that names the version reads nothing from the workspace. The setup phase calls this first, before it
 * downloads anything, so a plan that cannot be satisfied fails before the work and the version is the one the
 * checked-out commit declares, before a lifecycle script of the install could rewrite the file; it then installs the
 * choice ({@link installBiomeAt}) in its place in the order.
 */
export const chooseBiome = (
	tool: SetupBiome,
	workspace: string,
): Effect.Effect<BiomeChoice, SetupError, FileSystem.FileSystem | Path.Path> =>
	"version" in tool
		? Effect.succeed({ version: tool.version, source: "plan" })
		: Effect.map(detectBiomeVersion(workspace), (version) => ({ version, source: "config" }));

/** Where and for whom Biome is installed. */
export interface BiomeContext {
	readonly host: Host;
	readonly environment: Readonly<Record<string, string>>;
	readonly tempDirectory: string;
}

/**
 * Installs a Biome whose version is settled: provisions the release binary in the tool cache and checks it reports
 * that version.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s `all`), read once by the caller: the probe's
 * own environment is that, with the action's inputs, state and credentials removed, and `tempDirectory` is the
 * directory it runs in (the runner's temp directory, never the plan's repository). Fails with a `SetupError` for the
 * `tools` component. See the module doc for what a message may carry.
 */
export const installBiomeAt = (
	choice: BiomeChoice,
	context: BiomeContext,
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
): Effect.Effect<InstalledBiome, SetupError, ToolInstaller | ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const { host, environment, tempDirectory } = context;
		const { version, source } = choice;
		const installer = yield* ToolInstaller;
		const { binDir } = yield* installer
			.provisionFile({ tool: BINARY, version, ...biomeDownload(version, host) })
			.pipe(Effect.mapError((error) => failed(installerFailed(BINARY, version, host, error))));
		yield* verifyVersion(`${binDir}/${BINARY}`, {
			host,
			environment,
			cwd: tempDirectory,
			limits,
			subject: `The installed biome ${version} for ${onHost(host)}`,
			parse: reportedVersion,
			expected: version,
		}).pipe(Effect.mapError(failed));
		return { version, source, binDir };
	});

/**
 * Installs Biome for this host: settles the version ({@link chooseBiome}), provisions the release binary in the tool
 * cache and checks it reports that version.
 *
 * @remarks
 * A plan that names the version (`{ kind: "biome", version }`) reads nothing from the workspace. One that says `{ kind: "biome", source: "config" }`
 * has it detected from the repository's own configuration first, and what comes back says `source: "config"`. The
 * setup phase does not call this: it settles the choice at the start and installs it later ({@link installBiomeAt}).
 *
 * `workspace` is the repository's root; the rest is {@link installBiomeAt}'s.
 */
export const installBiome = (
	tool: SetupBiome,
	context: BiomeContext & { readonly workspace: string },
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
): Effect.Effect<
	InstalledBiome,
	SetupError,
	ToolInstaller | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> => chooseBiome(tool, context.workspace).pipe(Effect.flatMap((choice) => installBiomeAt(choice, context, limits)));
