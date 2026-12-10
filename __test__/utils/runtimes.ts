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

import type {
	ProvisionArchiveOptions,
	ProvisionFileOptions,
	ProvisionedFile,
	ToolInstallerShape,
	ToolInstallerTestEntry,
} from "@effected/github-actions";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import { Effect, FileSystem, Layer } from "effect";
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

/** A `provisionArchive` or `provisionFile` member that records its options and answers `answer(options)`. */
const recorded =
	<O>(calls: Array<O>, answer: (options: O) => ProvisionedFile | ToolInstallerError) =>
	(options: O) =>
		Effect.suspend(() => {
			calls.push(options);
			const result = answer(options);
			return result instanceof ToolInstallerError ? Effect.fail(result) : Effect.succeed(result);
		});

/** One `provisionFile` call a recording installer saw. */
export type ProvisionFileCall = ProvisionFileOptions;

/** What a recording installer answers `provisionFile` with, and where it records the calls. */
export interface FileProvisioning {
	readonly calls: Array<ProvisionFileCall>;
	readonly answer: (options: ProvisionFileOptions) => ProvisionedFile | ToolInstallerError;
}

/**
 * A `ToolInstaller` whose `provisionArchive` records its options and answers
 * `answer(options)`: a staged runtime, or the error to fail with. `files` does the same for `provisionFile`, so one
 * installer serves a setup phase that provisions both. Every other member dies, as the kit's double does.
 */
export const recordingInstaller = (
	calls: Array<ProvisionCall>,
	answer: (options: ProvisionArchiveOptions) => ProvisionedFile | ToolInstallerError,
	files?: FileProvisioning,
): Layer.Layer<ToolInstaller> =>
	ToolInstaller.layerTest({
		provisionArchive: recorded(calls, answer),
		...(files === undefined ? {} : { provisionFile: recorded(files.calls, files.answer) }),
	});

/**
 * A staged single-binary tool: a temp directory (removed with the scope) holding `<directory>/<name>`, executable,
 * with `script` as its content. The directory is both the cached entry and its `binDir`, as the kit's
 * `provisionFile` answers for a bare executable.
 */
export const stageBinary = (name: string, script: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped({ prefix: `silk-tool-${name}-` });
		yield* fs.writeFileString(`${directory}/${name}`, script, { mode: 0o755 });
		yield* fs.chmod(`${directory}/${name}`, 0o755);
		return { directory, binDir: directory } satisfies ProvisionedFile;
	});

/** What `biome --version` prints. */
export const biomeVersionScript = (version: string): string => printing(`Version: ${version}`);

/** A `ToolInstaller` that only provisions single binaries: every other member dies, as the kit's double does. */
export const recordingFileInstaller = (
	calls: Array<ProvisionFileCall>,
	answer: FileProvisioning["answer"],
): Layer.Layer<ToolInstaller> => ToolInstaller.layerTest({ provisionFile: recorded(calls, answer) });

/** What `bats --version` prints. */
export const batsVersionScript = (version: string): string => printing(`Bats ${version}`);

/**
 * A staged bats-core: a temp directory (removed with the scope) holding `<directory>/bin/bats`, executable, with
 * `script` as its content. The directory is the cached entry and `<directory>/bin` its `binDir`, as the kit's
 * `provisionArchive` answers for `bats-core-<version>/bin`.
 */
export const stageBats = (script: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped({ prefix: "silk-tool-bats-" });
		const binDir = `${directory}/bin`;
		yield* fs.makeDirectory(binDir);
		yield* fs.writeFileString(`${binDir}/bats`, script, { mode: 0o755 });
		yield* fs.chmod(`${binDir}/bats`, 0o755);
		return { directory, binDir } satisfies ProvisionedFile;
	});

/**
 * A staged BATS library: a temp directory (removed with the scope) holding what the library's release holds once its
 * wrapper is stripped. The directory is the cached entry and its own `binDir`, as the kit's `provisionArchive`
 * answers for `<name>-<version>`. `bats-mock` ships `stub.bash` and `binstub` and no `load.bash`.
 */
export const stageLibrary = (name: string, version: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const directory = yield* fs.makeTempDirectoryScoped({ prefix: `silk-lib-${name}-` });
		if (name === "bats-mock") {
			yield* fs.writeFileString(`${directory}/stub.bash`, `# ${name} ${version} stub\n`);
			yield* fs.writeFileString(`${directory}/binstub`, "#!/usr/bin/env bash\n# binstub\n", { mode: 0o644 });
		} else {
			yield* fs.makeDirectory(`${directory}/src`);
			yield* fs.writeFileString(`${directory}/load.bash`, `# ${name} ${version} loader\n`);
			yield* fs.writeFileString(`${directory}/src/${name}.bash`, `# ${name} ${version} source\n`);
		}
		return { directory, binDir: directory } satisfies ProvisionedFile;
	});

/**
 * A tool cache on disk: the kit's `ToolInstaller.layerTestOnDisk` over a temp root (removed with the scope), seeded
 * with `entries`, whose `files` map each path to its contents so a seeded binary runs as written. `directory(tool,
 * version)` is where an entry is, the path the double's `cachePath` names. A call that takes the install path (an entry
 * without the binary) writes nothing: it is the double's `download`, which `overrides` stubs to record it.
 */
export const seededToolCache = (
	entries: ReadonlyArray<ToolInstallerTestEntry>,
	overrides: Partial<ToolInstallerShape> = {},
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-seeded-tools-" });
		return {
			// A seeding that cannot be written is the test's own setup failing, not an install: it dies.
			layer: Layer.orDie(ToolInstaller.layerTestOnDisk(overrides, { cached: entries, root })),
			directory: (tool: string, version: string): string =>
				ToolInstaller.cachePath({ root, tool, version, arch: process.arch }),
		};
	});
