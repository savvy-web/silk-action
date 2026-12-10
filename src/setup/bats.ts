/**
 * Installing BATS: bats-core in the runner's tool cache, and the helper libraries a plan names under the runner's
 * `~/.local/share`.
 *
 * @remarks
 * In this order:
 *
 * 0. **Where the libraries go.** Only for a plan that names libraries: `<HOME>/.local/share`, with `HOME` from the
 *    action's environment (`context.environment`, never `process.env`). An unset, empty or relative `HOME` fails
 *    here, before anything is downloaded: a relative root would put four libraries in whatever directory the
 *    action happened to run in, and every `bats_load_library` in the repository would then fail with nothing in the
 *    log pointing at the cause. A plan that names no library never reads `HOME`.
 * 1. **Provision bats-core.** `ToolInstaller.provisionArchive` finds the runner's tool cache entry first and
 *    downloads only on a miss. The source tarball's wrapper directory is `bats-core-<version>` and its executable
 *    is `bin/bats`, a bash script that finds its own `libexec` next to it, so the whole wrapper is the entry and
 *    its `bin` is the directory that goes on `PATH`. No `sha256` is passed (tool downloads are not
 *    checksum-verified, as for the runtimes), so the probe is the only check on what came down.
 * 2. **Probe.** `<binDir>/bats --version` runs by absolute path in a neutral directory (`setup/probe.ts`) and must
 *    print the one line `Bats <version>`, naming the version asked for. The probe keeps `PATH`, since `bin/bats`
 *    starts with `#!/usr/bin/env bash`. A failing probe ends the install before any library is downloaded.
 * 3. **Each library**, in the contract's order (`BATS_LIBRARIES`). It is provisioned through the same
 *    `provisionArchive`, under its own name in the tool cache, with `load.bash` (`stub.bash` for `bats-mock`) as the
 *    file the kit requires inside the entry (`requires`: a library ships no executable, so the kit checks the file
 *    and makes nothing executable; a release without it is the kit's `layoutUnexpected`). Then the kit's
 *    `ToolInstaller.place` puts a copy of the entry at `<root>/<name>`: the parents are made, the copy is made in a
 *    `.place-<name>-<suffix>` directory beside the target, whatever is there is moved aside whole (a link as a link,
 *    what it points at untouched) to another such name and the copy is renamed in, so the copy is never merged over
 *    what a previous install or the runner left, and every file keeps its mode. A failed copy leaves the target as it
 *    was and sweeps nothing. Only the copy can be interrupted, so an interruption cannot stop the swap after it
 *    partway; a process killed between the two renames can, and leaves no target and the old copy under its
 *    `.place-` name, which the next successful placement of the same library replaces and sweeps. A successful one
 *    removes every leftover `.place-<name>-<suffix>` name for its own target (the moved-aside old copy included) and
 *    no other name. Two placements to one target at once are not supported by the kit: this action places each
 *    library once, in order, so it never makes them. `bats-mock`
 *    (`jasonkarns/bats-mock`, a flat layout) may ship no `load.bash`, and `bats_load_library` wants one, so one is
 *    written when the copy has none, and `binstub`, which is run and not sourced, is made executable: the two things
 *    `place` does not do, since the release does not carry `binstub` executable.
 *
 * **What the commands receive.** `BATS_PATH`, the `bats` executable, always; `BATS_LIB_PATH`, the directory that
 * holds the libraries, only when at least one was installed.
 *
 * **What a failure says.** Every message is fixed text plus the names and versions the plan gave, the host and, for
 * a failed provision or placement, the kit's own `ToolInstaller.show` line for the error (`reason.ts`: the reason, the
 * subject quoted with a URL's userinfo, query and fragment removed, and the HTTP status of a download that failed; for
 * a library that could not be placed, the target path under `HOME`). It never carries a child's `stderr`, a `cause`, a
 * response body, a file system error or a child's output; the one failure the kit does not say is `bats-mock`'s
 * loader and `binstub`, a fixed message. The version a probe reported is named only when it has the shape
 * of an exact version.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/bats
 */

import type { ToolInstallerError } from "@effected/github-actions";
import { ToolInstaller } from "@effected/github-actions";
import type { Option } from "effect";
import { Effect, FileSystem, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { BatsLibraryName, SetupBats } from "../contract/setup.js";
import { BATS_LIBRARIES } from "../contract/setup.js";
import type { SetupError } from "./error.js";
import { toolsFailed as failed } from "./error.js";
import type { Host } from "./host.js";
import type { ProbeLimits } from "./probe.js";
import { DEFAULT_PROBE_LIMITS, exactVersion, linesOf, verifyVersion } from "./probe.js";
import { installerFailed, onHost } from "./reason.js";

/** The name bats-core is cached under and its executable is run as. */
const BINARY = "bats";

/** What a failure to know where the libraries go says. */
const NO_HOME = "Cannot install the BATS libraries: HOME is not an absolute path on this runner.";

/**
 * What `bats-mock` is given as `load.bash` when its release ships none: `bats_load_library` sources `load.bash`, and
 * this finds `stub.bash` beside it.
 *
 * @remarks
 * `${BASH_SOURCE[0]}` is bash for the installed file to evaluate when it is loaded, not a JavaScript placeholder, and
 * it has to reach the disk as these characters. So this is a **plain string literal**: inside one `${` is inert text.
 *
 * History, not a current fact: in the runtime action (`silk-runtime-action`) a template-literal spelling of this text
 * (``$${"{"}``) was constant-folded by its minifier into a live substitution, and that bundle then died at load with
 * `ReferenceError: BASH_SOURCE is not defined`. The minifier this repository builds with does not do that today: it
 * turns this literal into a template literal with the substitution escaped (`\${`), which is the same text. Biome's
 * `noTemplateCurlyInString` cannot tell this literal from a template that was meant to substitute, so it is
 * suppressed here instead of the text being worked around.
 *
 * What pins it now, so a different minifier cannot change it unseen: the bundle test runs the built `dist/main.js`
 * and reads the `load.bash` it writes byte for byte, and it scans `dist/main.js` for the loader and fails on a
 * substitution that is live (an unescaped `${` inside a template literal).
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell interpolation for the installed file, not a JavaScript template (see the remarks)
export const BATS_MOCK_LOADER = 'source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"\n';

/** BATS once it is installed: where it is, what the plan's commands receive and what was installed. */
export interface InstalledBats {
	readonly version: string;
	/** The directory whose executables belong on `PATH`. */
	readonly binDir: string;
	/** The libraries that were installed and their versions: `{}` for none. */
	readonly libraries: Readonly<Record<string, string>>;
	/** The variables the plan's commands receive: `BATS_PATH`, and `BATS_LIB_PATH` when a library was installed. */
	readonly environment: Readonly<Record<string, string>>;
}

/**
 * The version `bats --version` states, when it has the shape bats prints and the version is an exact one: one line,
 * `Bats <version>`, with at most a trailing newline.
 */
const reportedVersion = (text: string): Option.Option<string> => {
	const lines = linesOf(text);
	const candidate = lines.length === 1 ? /^Bats (\S+)$/u.exec(lines[0] ?? "")?.[1] : undefined;
	return exactVersion(candidate);
};

/** Where bats-core's source release is, for an exact version. The version has no character that needs encoding. */
const batsCoreArchive = (version: string) =>
	({
		url: `https://github.com/bats-core/bats-core/archive/refs/tags/v${version}.tar.gz`,
		format: "tar",
		// The wrapper is stripped and its contents cached, so the entry holds `libexec` and `lib` beside `bin`.
		subdirectory: `bats-core-${version}/bin`,
		binary: BINARY,
	}) as const;

/**
 * Where a library's source release is, for an exact version: the three the bats-core organisation maintains, and
 * `bats-mock` from `jasonkarns`. A library ships no executable, so what the kit requires inside the entry is a file,
 * not a binary: the one `bats_load_library` sources, or for `bats-mock` the one its own loader sources.
 */
const libraryArchive = (name: BatsLibraryName, version: string) =>
	({
		url: `https://github.com/${name === "bats-mock" ? "jasonkarns" : "bats-core"}/${name}/archive/refs/tags/v${version}.tar.gz`,
		format: "tar",
		subdirectory: `${name}-${version}`,
		requires: [name === "bats-mock" ? "stub.bash" : "load.bash"],
	}) as const;

/** The libraries the plan names, with their versions, in the contract's order. */
export const namedLibraries = (tool: SetupBats): ReadonlyArray<readonly [BatsLibraryName, string]> =>
	BATS_LIBRARIES.flatMap((name) => {
		const version = tool.libraries?.[name];
		return version === undefined ? [] : [[name, version] as const];
	});

/**
 * The directory every library goes under, from the action's `HOME`; fails when it is not an absolute path.
 *
 * @remarks
 * The one rule, used twice: `runSetup` asks it first, before the first runtime is downloaded, for a plan that names
 * libraries, and {@link installBats} asks it again before its own first download, so a caller that does not go through
 * the phase gets the same refusal.
 */
export const libraryRoot = (home: string | undefined): Effect.Effect<string, SetupError, Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		if (home === undefined || home === "" || !path.isAbsolute(home)) return yield* failed(NO_HOME);
		return path.join(home, ".local", "share");
	});

/**
 * Provisions one library and puts it at `<root>/<name>`, replacing what is there.
 *
 * @remarks
 * A library that cannot be provisioned or placed says what the kit's installer failed with ({@link installerFailed}:
 * for a placement, the `placeFailed` line naming the target). The two things the kit's `place` does not do can fail
 * on their own, in one fixed message naming the library and its version: `bats-mock`'s loader and the `binstub` mode.
 * That the entry holds `load.bash` is the kit's check (`requires`), and for `bats-mock` the loader is written here, so
 * no check of ours follows.
 */
const installLibrary = (
	name: BatsLibraryName,
	version: string,
	root: string,
	host: Host,
): Effect.Effect<void, SetupError, ToolInstaller | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const installer = yield* ToolInstaller;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const refused = Effect.mapError((error: ToolInstallerError) => failed(installerFailed(name, version, host, error)));
		const { directory } = yield* installer
			.provisionArchive({ tool: name, version, ...libraryArchive(name, version) })
			.pipe(refused);
		const target = path.join(root, name);
		yield* installer.place(directory, target).pipe(refused);
		if (name === "bats-mock") {
			yield* Effect.gen(function* () {
				const loader = path.join(target, "load.bash");
				if (!(yield* fs.exists(loader))) yield* fs.writeFileString(loader, BATS_MOCK_LOADER);
				yield* fs.chmod(path.join(target, "binstub"), 0o755);
			}).pipe(Effect.mapError(() => failed(`Cannot install ${name} ${version}: it could not be made loadable.`)));
		}
		yield* Effect.logDebug(`Installed ${name} ${version}`);
	});

/**
 * Installs BATS for this host: provisions bats-core in the tool cache, checks it reports the version asked for, and
 * installs the libraries the plan names.
 *
 * @remarks
 * `environment` is the action's whole environment (`ActionEnvironment`'s `all`), read once by the caller: the probe's
 * own is that with the action's inputs, state and credentials removed, and `HOME` is read from it when the plan names
 * a library. `tempDirectory` is the directory the probe runs in (the runner's temp directory, never the plan's
 * repository). Fails with a `SetupError` for the `tools` component. See the module doc for what a message may carry.
 */
export const installBats = (
	tool: SetupBats,
	context: {
		readonly host: Host;
		readonly environment: Readonly<Record<string, string>>;
		readonly tempDirectory: string;
	},
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
): Effect.Effect<
	InstalledBats,
	SetupError,
	ToolInstaller | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
		const { host, environment, tempDirectory } = context;
		const { version } = tool;
		const libraries = namedLibraries(tool);
		// Before the first download: a runner with no usable HOME cannot end anywhere but here.
		const root = libraries.length === 0 ? undefined : yield* libraryRoot(environment.HOME);
		const installer = yield* ToolInstaller;
		const { binDir } = yield* installer
			.provisionArchive({ tool: BINARY, version, ...batsCoreArchive(version) })
			.pipe(Effect.mapError((error) => failed(installerFailed(BINARY, version, host, error))));
		yield* verifyVersion(`${binDir}/${BINARY}`, {
			host,
			environment,
			cwd: tempDirectory,
			limits,
			subject: `The installed bats ${version} for ${onHost(host)}`,
			parse: reportedVersion,
			expected: version,
		}).pipe(Effect.mapError(failed));
		if (root !== undefined) {
			for (const [name, libraryVersion] of libraries) {
				yield* installLibrary(name, libraryVersion, root, host);
			}
		}
		return {
			version,
			binDir,
			libraries: Object.fromEntries(libraries),
			environment: { BATS_PATH: `${binDir}/${BINARY}`, ...(root === undefined ? {} : { BATS_LIB_PATH: root }) },
		};
	});
