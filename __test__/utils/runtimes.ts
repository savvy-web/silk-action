/**
 * Doubles for the setup phase's runtimes: a staged runtime on disk and a tool
 * installer that hands it back.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * A staged runtime is a real directory holding an executable `#!/bin/sh`
 * script named for the runtime, so the version probe spawns a real process by
 * its absolute path. The scripts use only the shell's own builtins (`printf`,
 * `[`), so they run with an empty environment, `PATH` included.
 */

import type { ProvisionArchiveOptions, ProvisionedFile } from "@effected/github-actions";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import type { Layer } from "effect";
import { Effect, FileSystem } from "effect";
import type { RuntimeName } from "../../src/contract/setup.js";

/** A string as one shell word, in single quotes. */
const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A script that prints each line followed by a newline, and exits 0. */
export const printing = (...lines: ReadonlyArray<string>): string =>
	`#!/bin/sh\nprintf '%s\\n' ${lines.map(shellQuote).join(" ")}\n`;

/** A script that prints `text` exactly (no newline added), and exits with `code`. */
export const printingRaw = (text: string, code = 0): string =>
	`#!/bin/sh\nprintf '%s' ${shellQuote(text)}\nexit ${code}\n`;

/** What `<runtime> --version` prints, as each runtime prints it. */
export const versionLines = (name: RuntimeName, version: string): ReadonlyArray<string> => {
	switch (name) {
		case "node":
			return [`v${version}`];
		case "bun":
			return [version];
		case "deno":
			return [`deno ${version} (stable, release, x86_64-unknown-linux-gnu)`, "v8 14.0.0", "typescript 5.9.0"];
	}
};

/** A script that answers `--version` the way the runtime does. */
export const versionScript = (name: RuntimeName, version: string): string => printing(...versionLines(name, version));

/**
 * A staged runtime: a temp directory (removed with the scope) holding
 * `<directory>/bin/<name>`, executable, with `script` as its content.
 */
export const stageRuntime = (name: RuntimeName, script: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped({ prefix: `silk-runtime-${name}-` });
		const binDir = `${directory}/bin`;
		yield* fs.makeDirectory(binDir);
		yield* fs.writeFileString(`${binDir}/${name}`, script, { mode: 0o755 });
		yield* fs.chmod(`${binDir}/${name}`, 0o755);
		return { directory, binDir } satisfies ProvisionedFile;
	});

/** One call a recording installer saw. */
export type ProvisionCall = ProvisionArchiveOptions;

/**
 * A `ToolInstaller` whose `provisionArchive` records its options and answers
 * `answer(options)`: a staged runtime, or the error to fail with. Every other
 * member dies, as the kit's double does.
 */
export const recordingInstaller = (
	calls: Array<ProvisionCall>,
	answer: (options: ProvisionArchiveOptions) => ProvisionedFile | ToolInstallerError,
): Layer.Layer<ToolInstaller> =>
	ToolInstaller.layerTest({
		provisionArchive: (options) =>
			Effect.suspend(() => {
				calls.push(options);
				const result = answer(options);
				return result instanceof ToolInstallerError ? Effect.fail(result) : Effect.succeed(result);
			}),
	});
