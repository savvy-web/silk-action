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

import type { PackageManagerInstallOptions } from "@effected/github-actions";
import { CachedPackageManager, PackageManagerInstaller, PackageManagerInstallerError } from "@effected/github-actions";
import type { PackageManagerPin } from "@effected/npm";
import type { Layer } from "effect";
import { Effect, FileSystem } from "effect";
import type { PackageManagerName } from "../../src/contract/setup.js";

/** A manager the kit would have installed: where it is and how to run it. */
export interface StagedManager {
	readonly directory: string;
	readonly binDir: string;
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
	readonly options: PackageManagerInstallOptions | undefined;
}

/** What `install` answers: a staged manager, or the kit's failure. */
export type InstallAnswer = StagedManager | PackageManagerInstallerError;

/**
 * A `PackageManagerInstaller` whose `install` records the pin and options and
 * answers `answer(pin)`. Used with `ambient` it answers the runner's own copy.
 */
export const recordingManagerInstaller = (
	calls: Array<InstallCall>,
	answer: (pin: PackageManagerPin) => InstallAnswer,
): Layer.Layer<PackageManagerInstaller> =>
	PackageManagerInstaller.layerTest({
		install: (pin, options) =>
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
							}),
						);
			}),
	});
