/**
 * Doubles for the setup phase's package manager: a staged manager on disk and
 * an installer that hands it back.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * A staged manager is a real directory holding an executable `#!/bin/sh`
 * script named for the manager inside `.bin`, the layout the kit's own
 * `CachedPackageManager.binDir` has, so the version probe spawns a real
 * process by its absolute path. `recordingManagerInstaller` is the kit's
 * `PackageManagerInstaller.layerTest` with `install` recording the pin it was
 * handed (as text) and its options.
 */

import type { PackageManagerInstallerTestEntry, PackageManagerInstallerTestInstall } from "@effected/github-actions";
import {
	CachedPackageManager,
	PackageManagerInstaller,
	PackageManagerInstallerError,
	ToolInstaller,
} from "@effected/github-actions";
import type { PackageManagerPin } from "@effected/npm";
import type { Layer } from "effect";
import { Effect, FileSystem } from "effect";
import type { PackageManagerName } from "../../src/contract/setup.js";

/** A manager the kit would have installed: where it is and how to run it. */
export interface StagedManager {
	readonly directory: string;
	readonly binDir: string;
	/** What the kit's answer says about the integrity check; default `false`, as the kit's own default. */
	readonly verified?: boolean;
}

/** A script that prints the version, as `npm --version` and `pnpm --version` do. */
export const managerVersionScript = (version: string): string => `#!/bin/sh\nprintf '%s\\n' '${version}'\n`;

/**
 * A script that answers `--version` with `version` and, for anything else (an install), runs `install`.
 *
 * @remarks
 * The install body runs in the child's own directory and environment, so it can record them.
 */
export const managerWithInstallScript = (version: string, install: string): string =>
	`#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${version}'; exit 0; fi\n${install}\n`;

/**
 * A staged manager: a temp directory (removed with the scope) holding
 * `<directory>/.bin/<name>`, executable, with `script` as its content.
 */
export const stageManager = (name: PackageManagerName, script: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped({ prefix: `silk-manager-${name}-` });
		const binDir = `${directory}/.bin`;
		yield* fs.makeDirectory(binDir);
		yield* fs.writeFileString(`${binDir}/${name}`, script, { mode: 0o755 });
		yield* fs.chmod(`${binDir}/${name}`, 0o755);
		return { directory, binDir } satisfies StagedManager;
	});

/** One call a recording installer saw. */
export interface InstallCall {
	/** The pin as text: `<name>@<version>` and `+<integrity>` when it carries one. */
	readonly pin: string;
	readonly options: Parameters<PackageManagerInstallerTestInstall>[1];
}

/** What `install` answers: a staged manager, or the kit's failure. */
export type InstallAnswer = StagedManager | PackageManagerInstallerError;

/**
 * A `PackageManagerInstaller` whose `install` records the pin and options and
 * answers `answer(pin)`. Used with `ambient` it answers the runner's own copy. `install` is the plain function the kit's
 * double accepts: it is handed the options without `verify`, which the double runs itself over the answer (nothing in
 * `src/` passes one), so a suite that adopts `verify` needs a seeded entry (`seedManager`), not this recorder.
 */
export const recordingManagerInstaller = (
	calls: Array<InstallCall>,
	answer: (pin: PackageManagerPin) => InstallAnswer,
): Layer.Layer<PackageManagerInstaller> =>
	PackageManagerInstaller.layerTest({
		install: ((pin, options) =>
			Effect.suspend(() => {
				calls.push({ pin: pin.toString(), options });
				const result = answer(pin);
				return result instanceof PackageManagerInstallerError
					? Effect.fail(result)
					: Effect.succeed(
							CachedPackageManager.make({
								name: pin.name,
								version: pin.version.toString(),
								directory: result.directory,
								binDir: result.binDir,
								bins: { [pin.name]: `${result.binDir}/${pin.name}` },
								verified: result.verified ?? false,
							}),
						);
			})) satisfies PackageManagerInstallerTestInstall,
	});

/**
 * A package manager already in a tool cache: the `PackageManagerInstallerTestEntry` that seeds the kit's double
 * (a manifest, the bin it names, the real `script` as `.bin/<name>`, and `record` as what the entry's install
 * verified) and the temp `root` to give `PackageManagerInstaller.layerTestOnDisk`, which writes the entry there
 * at the kit's own cache path (`directory`, the same `ToolInstaller.cachePath` names) so the version probe runs it.
 */
export const seedManager = (
	name: Exclude<PackageManagerName, "bun">,
	version: string,
	script: string,
	record?: { readonly package?: string },
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-seeded-cache-" });
		const directory = ToolInstaller.cachePath({ root, tool: name, version, arch: process.arch });
		const entry: PackageManagerInstallerTestEntry = {
			name,
			version,
			files: {
				"package.json": JSON.stringify({
					bin: { [name]: `bin/${name}.js` },
					...(name === "pnpm" ? { optionalDependencies: { "@pnpm/exe.linux-x64": version } } : {}),
				}),
				[`bin/${name}.js`]: "#!/usr/bin/env node\n",
				[`.bin/${name}`]: script,
			},
			...(record === undefined ? {} : { verified: record }),
		};
		return { root, directory, entry } as const;
	});
