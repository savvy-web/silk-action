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
	ToolInstallerShape,
	ToolInstallerTestEntry,
	ToolInstallerTestOverrides,
	ToolInstallerTestProvisionArchive,
	ToolInstallerTestProvisionFile,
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
 * What a staged tool is: where its entry is and the directory holding its executable. The kit's `ToolEntry` also
 * carries the binary's path and whether the call hit the cache (a recorder fills those in from the call), and a
 * `ProvisionedFile` whether it replaced an entry (the double sets that itself), so a staged answer is the two
 * directories, and, for a test that needs the kit's `verified` to differ from what the call implies, that answer.
 */
export interface StagedTool {
	readonly directory: string;
	readonly binDir: string;
	/**
	 * What the kit answers for `verified`. Left out, a recorder answers what a fresh install answers: `true` for a call
	 * that gave a `sha256` (the download was hashed against it) and `false` for one that gave none.
	 */
	readonly verified?: boolean;
}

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
		return { directory, binDir } satisfies StagedTool;
	});

/**
 * One `provisionArchive` call a recording installer saw: the call's options without `verify`, which is what the kit's
 * double hands an override (it runs `verify` itself, over the answer).
 */
export type ProvisionCall = Omit<ProvisionArchiveOptions, "verify">;

/** One `provisionFile` call a recording installer saw (without `verify`, for the same reason as {@link ProvisionCall}). */
export type ProvisionFileCall = Omit<ProvisionFileOptions, "verify">;

/** What a recording installer answers a call with: a staged tool, or the error to fail with. */
export type ProvisionAnswer = StagedTool | ToolInstallerError;

/** What a recording installer answers `provisionFile` with, and where it records the calls. */
export interface FileProvisioning {
	readonly calls: Array<ProvisionFileCall>;
	readonly answer: (options: ProvisionFileCall) => ProvisionAnswer;
}

/**
 * A `provisionFile` override that records its options and answers `answer(options)`: a fresh install (`hit: false`),
 * `verified` as the kit answers it for one (`true` when the call gave a `sha256`, unless the staged answer says otherwise).
 *
 * @remarks
 * A plain function, which the kit's double accepts (`ToolInstallerTestOverrides`). The double runs a call's `verify`
 * over the answer and sets `replaced` itself, so this one never sees `verify` and nothing in `src/` passes one. A suite
 * that needs a hit answers one with a seeded tool cache (`seededToolCache`), where the double's own model does.
 */
const recordingFile =
	(calls: Array<ProvisionFileCall>, answer: FileProvisioning["answer"]): ToolInstallerTestProvisionFile =>
	(options) =>
		Effect.suspend(() => {
			calls.push(options);
			const staged = answer(options);
			return staged instanceof ToolInstallerError
				? Effect.fail(staged)
				: Effect.succeed({
						...staged,
						binary: `${staged.binDir}/${options.binary}`,
						hit: false,
						verified: staged.verified ?? options.sha256 !== undefined,
					});
		});

/**
 * A `provisionArchive` override that records its options and answers `answer(options)`: a fresh install (`hit: false`),
 * its `binary` following the call's (`undefined` for a call that named only `requires`).
 *
 * @remarks
 * A plain function, like {@link recordingFile}: the kit's double runs `verify` and sets `replaced`.
 */
const recordingArchive =
	(
		calls: Array<ProvisionCall>,
		answer: (options: ProvisionCall) => ProvisionAnswer,
	): ToolInstallerTestProvisionArchive =>
	(options) =>
		Effect.suspend(() => {
			calls.push(options);
			const staged = answer(options);
			return staged instanceof ToolInstallerError
				? Effect.fail(staged)
				: Effect.succeed({
						...staged,
						binary: options.binary === undefined ? undefined : `${staged.binDir}/${options.binary}`,
						hit: false,
						verified: staged.verified ?? options.sha256 !== undefined,
					});
		});

/**
 * A `ToolInstaller` whose `provisionArchive` records its options and answers
 * `answer(options)`: a staged runtime, or the error to fail with. `files` does the same for `provisionFile`, so one
 * installer serves a setup phase that provisions both. `place` is the member a test hands in (a recording one, or a
 * kit double's own, which copies on a real disk). Every other member dies, as the kit's double does.
 */
export const recordingInstaller = (
	calls: Array<ProvisionCall>,
	answer: (options: ProvisionCall) => ProvisionAnswer,
	files?: FileProvisioning,
	place?: ToolInstallerShape["place"],
): Layer.Layer<ToolInstaller> =>
	ToolInstaller.layerTest({
		provisionArchive: recordingArchive(calls, answer),
		...(files === undefined ? {} : { provisionFile: recordingFile(files.calls, files.answer) }),
		...(place === undefined ? {} : { place }),
	});

/**
 * {@link recordingInstaller} over the kit's `ToolInstaller.recording`, for a suite that asserts which `place` calls were
 * made or refused: `places()` is every call with its entry, target and exit, whatever answered it (the `place` handed in
 * included, which replaces the double's model-checked one and is still recorded).
 */
export const recordingPlacingInstaller = (
	calls: Array<ProvisionCall>,
	answer: (options: ProvisionCall) => ProvisionAnswer,
	place: ToolInstallerShape["place"],
) => {
	const recording = ToolInstaller.recording({ provisionArchive: recordingArchive(calls, answer), place });
	return { layer: recording.layer, places: recording.calls };
};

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
		return { directory, binDir: directory } satisfies StagedTool;
	});

/** What `biome --version` prints. */
export const biomeVersionScript = (version: string): string => printing(`Version: ${version}`);

/** A `ToolInstaller` that only provisions single binaries: every other member dies, as the kit's double does. */
export const recordingFileInstaller = (
	calls: Array<ProvisionFileCall>,
	answer: FileProvisioning["answer"],
): Layer.Layer<ToolInstaller> => ToolInstaller.layerTest({ provisionFile: recordingFile(calls, answer) });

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
		return { directory, binDir } satisfies StagedTool;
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
		return { directory, binDir: directory } satisfies StagedTool;
	});

/**
 * A tool cache on disk: the kit's `ToolInstaller.layerTestOnDisk` over a temp root (removed with the scope), seeded
 * with `entries`, whose `files` map each path to its contents so a seeded binary runs as written. `directory(tool,
 * version)` is where an entry is, the path the double's `cachePath` names. A call that takes the install path (an entry
 * without the binary) runs the double's `download`, which `overrides` stubs to record it, and then leaves the files
 * `installs` declares for its tool and version, as the kit's `installs` option says: a binary that runs as written, or,
 * for a tool with no entry there, an empty file at each path the call checks.
 */
export const seededToolCache = (
	entries: ReadonlyArray<ToolInstallerTestEntry>,
	overrides: ToolInstallerTestOverrides = {},
	installs: ReadonlyArray<ToolInstallerTestEntry> = [],
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-seeded-tools-" });
		return {
			// A seeding that cannot be written is the test's own setup failing, not an install: it dies.
			layer: Layer.orDie(ToolInstaller.layerTestOnDisk(overrides, { cached: entries, installs, root })),
			directory: (tool: string, version: string): string =>
				ToolInstaller.cachePath({ root, tool, version, arch: process.arch }),
		};
	});
