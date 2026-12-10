import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import type { MemoryFileSystemFaults, MemoryFileSystemSeed } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import { Cause, Effect, Exit, FileSystem, Option, PlatformError } from "effect";
import { BATS_LIBRARIES, SetupBats, SetupBatsLibraries } from "../../../src/contract/setup.js";
import type { InstalledBats } from "../../../src/setup/bats.js";
import { BATS_MOCK_LOADER, installBats } from "../../../src/setup/bats.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { ProvisionCall } from "../../utils/runtimes.js";
import { batsVersionScript, printing, printingRaw, recordingInstaller, stageBats } from "../../utils/runtimes.js";

const VERSION = "1.14.0";

const LIBRARY_VERSIONS = {
	"bats-support": "0.3.0",
	"bats-assert": "2.2.4",
	"bats-file": "0.4.0",
	"bats-mock": "1.2.5",
} as const;

type LibraryName = keyof typeof LIBRARY_VERSIONS;

/** A directory that exists, for a probe that does not care where it runs. */
const CWD = tmpdir();

const LINUX: Host = { platform: "linux", arch: "x64" };

const HOME = "/home/runner";
const LIBRARY_ROOT = `${HOME}/.local/share`;

/** What a failure to know where the libraries go says. */
const NO_HOME = "Cannot install the BATS libraries: HOME is not an absolute path on this runner.";

const batsOf = (libraries?: Partial<Record<LibraryName, string>>, version: string = VERSION) =>
	new SetupBats({ version, ...(libraries === undefined ? {} : { libraries: new SetupBatsLibraries(libraries) }) });

/** Every library, at the versions the job in `act-test.yml` uses. */
const ALL = batsOf(LIBRARY_VERSIONS);

/** Where the tool cache keeps a library, in the in-memory volume the installer double answers with. */
const entryOf = (name: string, version: string): string => `/toolcache/${name}/${version}/x64`;

/** What an extracted library holds, as the in-memory volume's seed: a `load.bash` and a source file, or `bats-mock`'s flat layout. */
const librarySeed = (
	name: LibraryName,
	version: string = LIBRARY_VERSIONS[name],
	extra: MemoryFileSystemSeed = {},
): MemoryFileSystemSeed => {
	const root = entryOf(name, version);
	return name === "bats-mock"
		? {
				[`${root}/stub.bash`]: `# ${name} ${version} stub\n`,
				[`${root}/binstub`]: MemoryFileSystem.file("#!/usr/bin/env bash\n# binstub\n", { mode: 0o644 }),
				...extra,
			}
		: {
				[`${root}/load.bash`]: `# ${name} ${version} loader\n`,
				[`${root}/src/${name}.bash`]: `# ${name} ${version} source\n`,
				...extra,
			};
};

/** Every library's entry, as the tool cache would hold them after a download. */
const allLibraries = (): MemoryFileSystemSeed => Object.assign({}, ...BATS_LIBRARIES.map((name) => librarySeed(name)));

/** The error an `installBats` run failed with; fails the test when it did not fail with a `SetupError`. */
const setupErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "tools");
	assert.isUndefined(error.cause);
	return error;
};

/** What a successful install answered, failing the test with the cause when it did not. */
const installedOf = (exit: Exit.Exit<InstalledBats, SetupError>): InstalledBats => {
	if (!Exit.isSuccess(exit)) {
		throw new Error(`expected the install to succeed: ${Cause.pretty(exit.cause)}`);
	}
	return exit.value;
};

interface Run {
	readonly script?: string;
	readonly environment?: Record<string, string>;
	/** Added to the volume, over the libraries' cache entries. */
	readonly seed?: MemoryFileSystemSeed;
	/** What the libraries' cache entries hold, in place of every library's usual entry. */
	readonly entries?: MemoryFileSystemSeed;
	readonly faults?: MemoryFileSystemFaults;
	/** What `provisionArchive` answers for a tool, before the default: a staged entry, or the failure. */
	readonly failing?: { readonly tool: string; readonly error: ToolInstallerError };
}

/**
 * `installBats` over a recording installer, a staged bats-core (a real script, since the probe spawns it) and an
 * in-memory volume holding the libraries' cache entries and whatever else `seed` says. The volume is kept, so a test
 * can read what the install left in it.
 */
const install = (tool: SetupBats, options: Run = {}) =>
	Effect.scoped(
		Effect.gen(function* () {
			const core = yield* stageBats(options.script ?? batsVersionScript(tool.version));
			const handle = yield* MemoryFileSystem.makeHandle(
				{ ...(options.entries ?? allLibraries()), ...options.seed },
				options.faults === undefined ? {} : { faults: options.faults },
			);
			const calls: Array<ProvisionCall> = [];
			const exit = yield* Effect.exit(
				installBats(tool, {
					host: LINUX,
					environment: options.environment ?? { HOME },
					tempDirectory: CWD,
				}).pipe(
					Effect.provide(
						recordingInstaller(calls, (call) =>
							options.failing?.tool === call.tool
								? options.failing.error
								: call.tool === "bats"
									? core
									: { directory: entryOf(call.tool, call.version), binDir: entryOf(call.tool, call.version) },
						),
					),
					Effect.provide(handle.layer),
				),
			);
			return { exit, calls, core, handle };
		}),
	).pipe(Effect.provide(NodeServices.layer));

/** A `PlatformError` a file operation fails with, whose own message holds a secret that must never be shown. */
const diskError = (method: string) =>
	PlatformError.systemError({
		_tag: "PermissionDenied",
		module: "FileSystem",
		method,
		pathOrDescriptor: "/secret/SECRET-PATH",
		description: "SECRET-FS-MESSAGE",
	});

describe("installBats: what is provisioned", () => {
	it.live("bats-core alone: one provisionArchive call, the tool bats, its bin directory and no checksum", () =>
		Effect.gen(function* () {
			const { exit, calls, core } = yield* install(batsOf(), { environment: {} });
			assert.deepStrictEqual(calls, [
				{
					tool: "bats",
					version: VERSION,
					url: "https://github.com/bats-core/bats-core/archive/refs/tags/v1.14.0.tar.gz",
					format: "tar",
					subdirectory: "bats-core-1.14.0/bin",
					binary: "bats",
				},
			]);
			assert.isFalse("sha256" in (calls[0] ?? {}));
			assert.deepStrictEqual(installedOf(exit), {
				version: VERSION,
				binDir: core.binDir,
				libraries: {},
				environment: { BATS_PATH: `${core.binDir}/bats` },
			});
		}),
	);

	it.live(
		"each library: its own release, the wrapper directory, and load.bash (stub.bash for bats-mock) as the binary",
		() =>
			Effect.gen(function* () {
				const { exit, calls, core } = yield* install(ALL);
				// bats-core first, then the libraries in the order the contract names them.
				assert.deepStrictEqual(
					calls.map((call) => call.tool),
					["bats", "bats-support", "bats-assert", "bats-file", "bats-mock"],
				);
				assert.deepStrictEqual(calls.slice(1), [
					{
						tool: "bats-support",
						version: "0.3.0",
						url: "https://github.com/bats-core/bats-support/archive/refs/tags/v0.3.0.tar.gz",
						format: "tar",
						subdirectory: "bats-support-0.3.0",
						binary: "load.bash",
					},
					{
						tool: "bats-assert",
						version: "2.2.4",
						url: "https://github.com/bats-core/bats-assert/archive/refs/tags/v2.2.4.tar.gz",
						format: "tar",
						subdirectory: "bats-assert-2.2.4",
						binary: "load.bash",
					},
					{
						tool: "bats-file",
						version: "0.4.0",
						url: "https://github.com/bats-core/bats-file/archive/refs/tags/v0.4.0.tar.gz",
						format: "tar",
						subdirectory: "bats-file-0.4.0",
						binary: "load.bash",
					},
					{
						tool: "bats-mock",
						version: "1.2.5",
						url: "https://github.com/jasonkarns/bats-mock/archive/refs/tags/v1.2.5.tar.gz",
						format: "tar",
						subdirectory: "bats-mock-1.2.5",
						binary: "stub.bash",
					},
				]);
				for (const call of calls) assert.isFalse("sha256" in call);
				assert.deepStrictEqual(installedOf(exit).libraries, LIBRARY_VERSIONS);
				assert.strictEqual(installedOf(exit).binDir, core.binDir);
			}),
	);

	it.live("only the libraries the plan names are provisioned, and in the contract's order whatever the plan's", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* install(batsOf({ "bats-mock": "1.2.5", "bats-support": "0.3.0" }));
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["bats", "bats-support", "bats-mock"],
			);
			assert.deepStrictEqual(installedOf(exit).libraries, { "bats-support": "0.3.0", "bats-mock": "1.2.5" });
		}),
	);

	it.live("a pre-release is passed on as it is", () =>
		Effect.gen(function* () {
			const { calls } = yield* install(batsOf({ "bats-mock": "1.2.6-beta.1" }, "1.15.0-rc.1"));
			assert.strictEqual(calls[0]?.version, "1.15.0-rc.1");
			assert.strictEqual(calls[0]?.url, "https://github.com/bats-core/bats-core/archive/refs/tags/v1.15.0-rc.1.tar.gz");
			assert.strictEqual(calls[0]?.subdirectory, "bats-core-1.15.0-rc.1/bin");
			assert.strictEqual(
				calls[1]?.url,
				"https://github.com/jasonkarns/bats-mock/archive/refs/tags/v1.2.6-beta.1.tar.gz",
			);
		}),
	);
});

describe("installBats: the installer fails", () => {
	for (const reason of [
		"downloadFailed",
		"extractFailed",
		"cacheFailed",
		"integrityMismatch",
		"integrityUnverifiable",
		"layoutUnexpected",
	] as const) {
		const failure = new ToolInstallerError({
			reason,
			status: 503,
			expected: "EXPECTED-DIGEST",
			actual: "ACTUAL-DIGEST",
			subject: "https://user:SECRET-USERINFO@example.test/asset?token=SECRET-QUERY",
			stderr: "SECRET-STDERR",
			cause: new Error("SECRET-CAUSE"),
		});
		// What the kit's `show` line never holds: the address's userinfo and query, the child's stderr and the cause.
		const SECRETS = ["SECRET", "user:"];

		it.live(`${reason} for bats-core: names the version, the host and the reason, and nothing else`, () =>
			Effect.gen(function* () {
				const { exit, calls } = yield* install(ALL, { failing: { tool: "bats", error: failure } });
				const error = setupErrorOf(exit);
				assert.strictEqual(
					error.message,
					`Cannot install bats ${VERSION} on linux x64: the installer failed (${ToolInstaller.show(failure)}).`,
				);
				for (const secret of SECRETS) assert.notInclude(error.message, secret);
				// The libraries are not asked for once bats-core failed.
				assert.deepStrictEqual(
					calls.map((call) => call.tool),
					["bats"],
				);
			}),
		);

		it.live(`${reason} for a library: names the library, its version, the host and the reason, and nothing else`, () =>
			Effect.gen(function* () {
				const { exit, calls } = yield* install(ALL, { failing: { tool: "bats-assert", error: failure } });
				const error = setupErrorOf(exit);
				assert.strictEqual(
					error.message,
					`Cannot install bats-assert 2.2.4 on linux x64: the installer failed (${ToolInstaller.show(failure)}).`,
				);
				for (const secret of SECRETS) assert.notInclude(error.message, secret);
				// The libraries after it are not asked for.
				assert.deepStrictEqual(
					calls.map((call) => call.tool),
					["bats", "bats-support", "bats-assert"],
				);
			}),
		);
	}
});

describe("installBats: the version probe", () => {
	it.live("accepts the line Bats <version>, with or without a trailing newline", () =>
		Effect.gen(function* () {
			for (const script of [printing(`Bats ${VERSION}`), printingRaw(`Bats ${VERSION}`)]) {
				const { exit } = yield* install(batsOf(), { script });
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			}
		}),
	);

	const UNREADABLE = `The installed bats ${VERSION} for linux x64 reported a version that could not be read.`;

	for (const [label, text] of [
		["the bare version", VERSION],
		["a version with a v", `v${VERSION}`],
		["a version with a v after the name", `Bats v${VERSION}`],
		["the name and a version followed by text", `Bats ${VERSION} extra`],
		["a second line", `Bats ${VERSION}\nmore`],
		["an empty line and then text", `Bats ${VERSION}\n\nextra`],
		["text and then the version", `extra\nBats ${VERSION}\n`],
		["an empty line before the version", `\nBats ${VERSION}\n`],
		["a lower-case name", `bats ${VERSION}`],
		["the name of the library's repository", `bats-core ${VERSION}`],
		["no space", `Bats${VERSION}`],
		["two spaces", `Bats  ${VERSION}`],
		["a version that is not exact", "Bats 1.14"],
		["a version that is a tag", "Bats latest"],
		["a workflow command", "::error::SECRET-OUTPUT"],
		["2 KiB of text", "x".repeat(2048)],
		["nothing", ""],
	] as const) {
		it.live(`${label} is not the shape bats prints: fixed message, none of the text`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(batsOf(), { script: printingRaw(text) });
				const error = setupErrorOf(exit);
				assert.strictEqual(error.message, UNREADABLE);
				assert.notInclude(error.message, "SECRET");
			}),
		);
	}

	it.live("another version fails, naming both, and no library is provisioned", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* install(ALL, { script: batsVersionScript("1.13.0") });
			assert.strictEqual(
				setupErrorOf(exit).message,
				`The installed bats ${VERSION} for linux x64 reported version 1.13.0, not the ${VERSION} that was asked for.`,
			);
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["bats"],
			);
		}),
	);

	it.live("a binary that exits non-zero fails and says so, without what it printed", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(batsOf(), { script: printingRaw(`Bats ${VERSION}\nSECRET-OUTPUT`, 3) });
			const error = setupErrorOf(exit);
			assert.include(error.message, "exit code 3");
			assert.notInclude(error.message, "SECRET");
		}),
	);

	it.live("runs the probe with the action's inputs and credentials withheld, and the rest kept", () =>
		Effect.gen(function* () {
			const script = [
				"#!/bin/sh",
				'if [ -n "$INPUT_TOKEN$ACTIONS_RUNTIME_TOKEN$GITHUB_OUTPUT$GITHUB_PATH" ]; then printf "leaked\\n"; exit 0; fi',
				'if [ "$KEPT" != "yes" ]; then printf "stripped-too-much\\n"; exit 0; fi',
				`printf 'Bats ${VERSION}\\n'`,
				"",
			].join("\n");
			const { exit } = yield* install(batsOf(), {
				script,
				environment: {
					INPUT_TOKEN: "SECRET-INPUT",
					ACTIONS_RUNTIME_TOKEN: "SECRET-RUNTIME",
					GITHUB_OUTPUT: "/runner/output",
					GITHUB_PATH: "/runner/path",
					KEPT: "yes",
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
		}),
	);

	// bin/bats is `#!/usr/bin/env bash`: the probe's `PATH` is the runner's, so `env` finds bash.
	it.live("keeps PATH, so a script that starts with /usr/bin/env bash finds bash", () =>
		Effect.gen(function* () {
			const script = `#!/usr/bin/env bash\nprintf 'Bats ${VERSION}\\n'\n`;
			const found = yield* install(batsOf(), { script, environment: { PATH: "/usr/bin:/bin" } });
			assert.isTrue(Exit.isSuccess(found.exit), Exit.isFailure(found.exit) ? Cause.pretty(found.exit.cause) : "");
			// Control: with a PATH that holds no bash the same script cannot run.
			const lost = yield* install(batsOf(), { script, environment: { PATH: "/nonexistent" } });
			assert.include(setupErrorOf(lost.exit).message, "exit code 127");
		}),
	);

	it.live("a binary that is not where the installer said fails as one that could not run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const empty = yield* fs.makeTempDirectoryScoped({ prefix: "silk-bats-empty-" });
				const exit = yield* Effect.exit(
					installBats(batsOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(
						Effect.provide(recordingInstaller([], () => ({ directory: empty, binDir: `${empty}/bin` }))),
					),
				);
				const error = setupErrorOf(exit);
				assert.include(error.message, "could not be run");
				assert.notInclude(error.message, empty);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installBats: the tool cache", () => {
	/** `installBats` over a seeded tool cache whose bats entry holds `files` and whose binary prints `script`. */
	const seeded = (files: ReadonlyArray<string>, script: string) =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageBats(script);
				const downloads: Array<string> = [];
				const installer = ToolInstaller.layerTest(
					{
						cachePath: () => staged.directory,
						download: (url) =>
							Effect.sync(() => {
								downloads.push(url);
								return "/downloaded";
							}),
					},
					{ cached: [{ tool: "bats", version: VERSION, files }] },
				);
				const exit = yield* Effect.exit(
					installBats(batsOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(Effect.provide(installer)),
				);
				return { exit, downloads, staged };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("an entry that holds bin/bats is a hit and downloads nothing", () =>
		Effect.gen(function* () {
			const { exit, downloads, staged } = yield* seeded(["bin/bats"], batsVersionScript(VERSION));
			assert.deepStrictEqual(downloads, []);
			assert.strictEqual(installedOf(exit).binDir, staged.binDir);
		}),
	);

	it.live("an entry without it is installed again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded([], batsVersionScript(VERSION));
			assert.deepStrictEqual(downloads, ["https://github.com/bats-core/bats-core/archive/refs/tags/v1.14.0.tar.gz"]);
		}),
	);

	it.live("an entry whose binary reports another version fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded(["bin/bats"], batsVersionScript("1.13.0"));
			assert.include(setupErrorOf(exit).message, "reported version 1.13.0");
		}),
	);

	it.live("an entry whose binary cannot run fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded(["bin/bats"], printingRaw("", 126));
			assert.include(setupErrorOf(exit).message, "exit code 126");
		}),
	);
});

describe("installBats: where the libraries go", () => {
	for (const [label, environment] of [
		["unset", {}],
		["empty", { HOME: "" }],
		["relative", { HOME: "home/runner" }],
		["a dot", { HOME: "." }],
		["a tilde", { HOME: "~" }],
	] as const) {
		it.live(`a HOME that is ${label} fails with the fixed message, before anything is provisioned`, () =>
			Effect.gen(function* () {
				const { exit, calls, handle } = yield* install(ALL, { environment });
				assert.strictEqual(setupErrorOf(exit).message, NO_HOME);
				assert.deepStrictEqual(calls, []);
				// Nothing was written either: the volume holds only the libraries' cache entries.
				assert.isFalse(handle.volume.has(LIBRARY_ROOT));
			}),
		);
	}

	it.live("the message names no path and nothing of the HOME it was given", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(ALL, { environment: { HOME: "SECRET/relative" } });
			assert.strictEqual(setupErrorOf(exit).message, NO_HOME);
		}),
	);

	it.live("an absolute HOME is used as it is: the libraries go under <HOME>/.local/share", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				environment: { HOME: "/users/ci" },
			});
			assert.isTrue(Exit.isSuccess(exit));
			assert.strictEqual(
				handle.volume.text("/users/ci/.local/share/bats-support/load.bash"),
				"# bats-support 0.3.0 loader\n",
			);
			assert.strictEqual(installedOf(exit).environment.BATS_LIB_PATH, "/users/ci/.local/share");
		}),
	);

	it.live("a plan with no libraries needs no HOME, touches no file and answers no BATS_LIB_PATH", () =>
		Effect.gen(function* () {
			for (const environment of [{}, { HOME: "" }, { HOME: "relative" }, { HOME }]) {
				const { exit, handle } = yield* install(batsOf(), { environment, seed: { "/untouched": "x" } });
				const installed = installedOf(exit);
				assert.deepStrictEqual(Object.keys(installed.environment), ["BATS_PATH"]);
				assert.deepStrictEqual(installed.libraries, {});
				assert.isFalse(handle.volume.has(LIBRARY_ROOT));
				assert.isFalse(handle.volume.has(HOME));
			}
		}),
	);
});

describe("installBats: placing a library", () => {
	it.live("copies the cached entry under <root>/<name>, whole", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(ALL);
			assert.isTrue(Exit.isSuccess(exit));
			for (const name of ["bats-support", "bats-assert", "bats-file"] as const) {
				assert.strictEqual(
					handle.volume.text(`${LIBRARY_ROOT}/${name}/load.bash`),
					`# ${name} ${LIBRARY_VERSIONS[name]} loader\n`,
				);
				assert.strictEqual(
					handle.volume.text(`${LIBRARY_ROOT}/${name}/src/${name}.bash`),
					`# ${name} ${LIBRARY_VERSIONS[name]} source\n`,
				);
			}
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/bats-mock/stub.bash`), "# bats-mock 1.2.5 stub\n");
			// The cache's own entry is left as it was.
			assert.isTrue(handle.volume.has(`${entryOf("bats-support", "0.3.0")}/load.bash`));
		}),
	);

	it.live("replaces what is already there: the stale file is gone, the new one is in", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(ALL, {
				seed: {
					[`${LIBRARY_ROOT}/bats-support/load.bash`]: "# STALE loader\n",
					[`${LIBRARY_ROOT}/bats-support/stale.bash`]: "# stale\n",
					[`${LIBRARY_ROOT}/bats-support/old/deep/stale.bash`]: "# stale\n",
					[`${LIBRARY_ROOT}/bats-mock/leftover`]: "# leftover\n",
				},
			});
			assert.isTrue(Exit.isSuccess(exit));
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/bats-support/load.bash`), "# bats-support 0.3.0 loader\n");
			assert.isFalse(handle.volume.has(`${LIBRARY_ROOT}/bats-support/stale.bash`));
			assert.isFalse(handle.volume.has(`${LIBRARY_ROOT}/bats-support/old`));
			assert.isFalse(handle.volume.has(`${LIBRARY_ROOT}/bats-mock/leftover`));
		}),
	);

	it.live("leaves a library the plan did not name alone", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				seed: {
					[`${LIBRARY_ROOT}/bats-assert/load.bash`]: "# the runner's own\n",
					[`${LIBRARY_ROOT}/other/file`]: "x",
				},
			});
			assert.isTrue(Exit.isSuccess(exit));
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/bats-assert/load.bash`), "# the runner's own\n");
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/other/file`), "x");
		}),
	);

	it.live("a link where the library goes is removed as a link, and what it pointed at is not touched", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				seed: {
					"/elsewhere/precious": "keep",
					[`${LIBRARY_ROOT}/bats-support`]: MemoryFileSystem.symlink("/elsewhere"),
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(handle.volume.text("/elsewhere/precious"), "keep");
			assert.isFalse(handle.volume.has("/elsewhere/load.bash"));
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/bats-support/load.bash`), "# bats-support 0.3.0 loader\n");
		}),
	);

	it.live("a second install over the first leaves the same files", () =>
		Effect.gen(function* () {
			const first = yield* install(ALL);
			const second = yield* install(ALL, { seed: first.handle.volume.snapshot() });
			assert.isTrue(Exit.isSuccess(second.exit));
			assert.deepStrictEqual(
				Object.keys(second.handle.volume.snapshot()).filter((path) => path.startsWith(LIBRARY_ROOT)),
				Object.keys(first.handle.volume.snapshot()).filter((path) => path.startsWith(LIBRARY_ROOT)),
			);
		}),
	);
});

/**
 * What `bats-mock`'s `load.bash` must hold, spelled out here on purpose and not imported: the test is the
 * independent statement of the bytes. The `${...}` is bash for the installed file, not a template.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell interpolation for the installed file, not a JavaScript template
const LOADER_BYTES = 'source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"\n';

describe("installBats: bats-mock's loader", () => {
	const only = batsOf({ "bats-mock": "1.2.5" });
	const loader = `${LIBRARY_ROOT}/bats-mock/load.bash`;

	it("the loader text is a shell line that finds stub.bash beside it", () => {
		assert.strictEqual(BATS_MOCK_LOADER, LOADER_BYTES);
	});

	it.live("is written when the archive has none, byte for byte", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(only);
			assert.isTrue(Exit.isSuccess(exit));
			assert.strictEqual(handle.volume.text(loader), LOADER_BYTES);
			assert.deepStrictEqual([...(handle.volume.bytes(loader) ?? [])], [...new TextEncoder().encode(LOADER_BYTES)]);
		}),
	);

	it.live("is not written over a load.bash the archive ships", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(only, {
				seed: librarySeed("bats-mock", "1.2.5", {
					[`${entryOf("bats-mock", "1.2.5")}/load.bash`]: "# the library's own\n",
				}),
			});
			assert.isTrue(Exit.isSuccess(exit));
			assert.strictEqual(handle.volume.text(loader), "# the library's own\n");
		}),
	);

	it.live("makes binstub executable", () =>
		Effect.gen(function* () {
			const { exit, handle } = yield* install(only);
			assert.isTrue(Exit.isSuccess(exit));
			const info = yield* handle.fileSystem.stat(`${LIBRARY_ROOT}/bats-mock/binstub`);
			assert.strictEqual(info.mode & 0o777, 0o755);
			// Control: the seed was not executable, so the mode is the install's doing.
			const before = yield* handle.fileSystem.stat(`${entryOf("bats-mock", "1.2.5")}/binstub`);
			assert.strictEqual(before.mode & 0o777, 0o644);
		}),
	);

	it.live("a library that ships its own load.bash gets no loader written and no binstub touched", () =>
		Effect.gen(function* () {
			const { handle } = yield* install(batsOf({ "bats-support": "0.3.0" }));
			assert.isFalse(handle.volume.has(`${LIBRARY_ROOT}/bats-support/binstub`));
			assert.strictEqual(handle.volume.text(`${LIBRARY_ROOT}/bats-support/load.bash`), "# bats-support 0.3.0 loader\n");
		}),
	);
});

describe("installBats: a library that cannot be placed", () => {
	const support = batsOf({ "bats-support": "0.3.0" });
	const mock = batsOf({ "bats-mock": "1.2.5" });

	const COPY = (name: string, version: string) =>
		`Cannot install ${name} ${version}: it could not be copied into the BATS library directory.`;

	for (const method of ["makeDirectory", "remove", "copy"] as const) {
		it.live(`a failing ${method} fails with fixed text, and none of the file system's own`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(support, {
					faults: { [method]: () => Effect.fail(diskError(method)) } as MemoryFileSystemFaults,
				});
				const error = setupErrorOf(exit);
				assert.strictEqual(error.message, COPY("bats-support", "0.3.0"));
				assert.notInclude(error.message, "SECRET");
			}),
		);
	}

	for (const method of ["writeFileString", "writeFile"] as const) {
		it.live(`a failing ${method} for the loader fails with fixed text`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(mock, {
					faults: { [method]: () => Effect.fail(diskError(method)) } as MemoryFileSystemFaults,
				});
				const error = setupErrorOf(exit);
				// Whichever of the two writes the loader, the message is one and holds nothing of the failure.
				assert.strictEqual(error.message, "Cannot install bats-mock 1.2.5: it could not be made loadable.");
			}),
		);
	}

	it.live("a failing chmod of binstub fails with fixed text", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(mock, {
				faults: { chmod: () => Effect.fail(diskError("chmod")) },
			});
			const error = setupErrorOf(exit);
			assert.strictEqual(error.message, "Cannot install bats-mock 1.2.5: it could not be made loadable.");
			assert.notInclude(error.message, "SECRET");
		}),
	);

	it.live("a bats-mock without binstub cannot be made loadable", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(mock, {
				entries: { [`${entryOf("bats-mock", "1.2.5")}/stub.bash`]: "# stub\n" },
			});
			assert.strictEqual(setupErrorOf(exit).message, "Cannot install bats-mock 1.2.5: it could not be made loadable.");
		}),
	);

	it.live("an entry with no load.bash is refused, naming the library and its version", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(support, {
				entries: { [`${entryOf("bats-support", "0.3.0")}/src/bats-support.bash`]: "# source\n" },
			});
			assert.strictEqual(setupErrorOf(exit).message, "Cannot install bats-support 0.3.0: it has no load.bash.");
		}),
	);
});
