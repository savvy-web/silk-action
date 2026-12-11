import {
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import type { Path, Scope } from "effect";
import { Cause, Effect, Exit, FileSystem, Option, PlatformError } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { BATS_LIBRARIES, SetupBats, SetupBatsLibraries } from "../../../src/contract/setup.js";
import type { InstalledBats } from "../../../src/setup/bats.js";
import { BATS_MOCK_LOADER, installBats } from "../../../src/setup/bats.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { ProvisionCall, StagedTool } from "../../utils/runtimes.js";
import {
	batsVersionScript,
	printing,
	printingRaw,
	recordingInstaller,
	recordingPlacingInstaller,
	seededToolCache,
	stageBats,
	stageLibrary,
} from "../../utils/runtimes.js";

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

/**
 * A test over the real platform services in a scope of its own, closed after the body: the run's temp directories
 * (`HOME`, the staged releases) are there for the body to read what the install left, and gone after it.
 */
const live = (
	name: string,
	body: () => Effect.Effect<
		void,
		unknown,
		FileSystem.FileSystem | Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | Path.Path
	>,
	timeout?: number,
) => it.live(name, () => Effect.scoped(body()).pipe(Effect.provide(NodeServices.layer)), timeout);

const LINUX: Host = { platform: "linux", arch: "x64" };

/** What a failure to know where the libraries go says. */
const NO_HOME = "Cannot install the BATS libraries: HOME is not an absolute path on this runner.";

const batsOf = (libraries?: Partial<Record<LibraryName, string>>, version: string = VERSION) =>
	new SetupBats({
		kind: "bats",
		version,
		...(libraries === undefined ? {} : { libraries: new SetupBatsLibraries(libraries) }),
	});

/** Every library, at the versions the job in `act-test.yml` uses. */
const ALL = batsOf(LIBRARY_VERSIONS);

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

/** A `PlatformError` a file operation fails with, whose own message holds a secret that must never be shown. */
const diskError = (method: string) =>
	PlatformError.systemError({
		_tag: "PermissionDenied",
		module: "FileSystem",
		method,
		pathOrDescriptor: "/secret/SECRET-PATH",
		description: "SECRET-FS-MESSAGE",
	});

interface Run {
	readonly script?: string;
	/** The action's environment; `{ HOME: <the run's own home> }` when absent. */
	readonly environment?: (home: string) => Record<string, string>;
	/** Changes what is on disk before the install: the run's `HOME` and each library's staged release. */
	readonly arrange?: (disk: {
		readonly home: string;
		readonly libraries: Readonly<Record<string, StagedTool>>;
	}) => void;
	/** Fails the file operations the install itself makes (not the kit's `place`), as the platform would. */
	readonly faults?: ReadonlyArray<"writeFileString" | "chmod">;
	/** What `provisionArchive` answers for a tool, before the default: a staged entry, or the failure. */
	readonly failing?: { readonly tool: string; readonly error: ToolInstallerError };
	/** Replaces the kit's `place`, which copies on the real disk; it is handed the kit's own to call, and the call is recorded either way. */
	readonly place?: (
		entry: string,
		target: string,
		kit: ToolInstaller["Service"]["place"],
	) => Effect.Effect<void, ToolInstallerError>;
}

/**
 * `installBats` over a recording installer, a staged bats-core (a real script, since the probe spawns it), each
 * library's staged release (a real directory, with `bats-mock`'s `binstub` not executable as a release ships it) and the
 * kit's own `place`, which copies on the real disk into a `HOME` of the run's own. Answers the exit, what the
 * installer was asked for and the places it was asked to put, and the run's `home`.
 */
const install = (tool: SetupBats, options: Run = {}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const core = yield* stageBats(options.script ?? batsVersionScript(tool.version));
		const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-bats-home-" }));
		const libraries: Record<string, StagedTool> = {};
		for (const name of BATS_LIBRARIES) {
			libraries[name] = yield* stageLibrary(name, LIBRARY_VERSIONS[name]);
		}
		options.arrange?.({ home, libraries });
		// The kit's double over a scratch root: its `place` is the live one's, on this disk.
		const disk = yield* seededToolCache([]);
		const kit = yield* ToolInstaller.pipe(Effect.provide(disk.layer));
		const calls: Array<ProvisionCall> = [];
		const place = (entry: string, target: string) =>
			options.place === undefined ? kit.place(entry, target) : options.place(entry, target, kit.place);
		// The kit's recording double lists every `place` call with its outcome, the refused and the overridden included.
		const recorded = recordingPlacingInstaller(
			calls,
			(call) =>
				options.failing?.tool === call.tool
					? options.failing.error
					: call.tool === "bats"
						? core
						: (libraries[call.tool] as StagedTool),
			place,
		);
		const faulted = options.faults ?? [];
		const failing = (method: string) => () => Effect.fail(diskError(method));
		const fileSystem = {
			...fs,
			...(faulted.includes("writeFileString") ? { writeFileString: failing("writeFileString") } : {}),
			...(faulted.includes("chmod") ? { chmod: failing("chmod") } : {}),
		};
		const exit = yield* Effect.exit(
			installBats(tool, {
				host: LINUX,
				environment: options.environment?.(home) ?? { HOME: home },
				tempDirectory: CWD,
			}).pipe(Effect.provide(recorded.layer), Effect.provideService(FileSystem.FileSystem, fileSystem)),
		);
		return { exit, calls, places: recorded.places(), core, home, libraries };
	});

describe("installBats: what is provisioned", () => {
	live("bats-core alone: one provisionArchive call, the tool bats, its bin directory and no checksum", () =>
		Effect.gen(function* () {
			const { exit, calls, core } = yield* install(batsOf(), { environment: () => ({}) });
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

	live(
		"each library: its own release, the wrapper directory, and load.bash (stub.bash for bats-mock) as the required file, with no binary",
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
						requires: ["load.bash"],
					},
					{
						tool: "bats-assert",
						version: "2.2.4",
						url: "https://github.com/bats-core/bats-assert/archive/refs/tags/v2.2.4.tar.gz",
						format: "tar",
						subdirectory: "bats-assert-2.2.4",
						requires: ["load.bash"],
					},
					{
						tool: "bats-file",
						version: "0.4.0",
						url: "https://github.com/bats-core/bats-file/archive/refs/tags/v0.4.0.tar.gz",
						format: "tar",
						subdirectory: "bats-file-0.4.0",
						requires: ["load.bash"],
					},
					{
						tool: "bats-mock",
						version: "1.2.5",
						url: "https://github.com/jasonkarns/bats-mock/archive/refs/tags/v1.2.5.tar.gz",
						format: "tar",
						subdirectory: "bats-mock-1.2.5",
						requires: ["stub.bash"],
					},
				]);
				for (const call of calls) assert.isFalse("sha256" in call);
				// A library ships no executable: nothing is named as a binary, so the kit makes nothing executable.
				for (const call of calls.slice(1)) assert.isFalse("binary" in call);
				assert.deepStrictEqual(installedOf(exit).libraries, LIBRARY_VERSIONS);
				assert.strictEqual(installedOf(exit).binDir, core.binDir);
			}),
	);

	live("only the libraries the plan names are provisioned, and in the contract's order whatever the plan's", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* install(batsOf({ "bats-mock": "1.2.5", "bats-support": "0.3.0" }));
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["bats", "bats-support", "bats-mock"],
			);
			assert.deepStrictEqual(installedOf(exit).libraries, { "bats-support": "0.3.0", "bats-mock": "1.2.5" });
		}),
	);

	live("a pre-release is passed on as it is", () =>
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

		live(`${reason} for bats-core: names the version, the host and the reason, and nothing else`, () =>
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

		live(`${reason} for a library: names the library, its version, the host and the reason, and nothing else`, () =>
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
	live("accepts the line Bats <version>, with or without a trailing newline", () =>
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
		live(`${label} is not the shape bats prints: fixed message, none of the text`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(batsOf(), { script: printingRaw(text) });
				const error = setupErrorOf(exit);
				assert.strictEqual(error.message, UNREADABLE);
				assert.notInclude(error.message, "SECRET");
			}),
		);
	}

	live("another version fails, naming both, and no library is provisioned", () =>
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

	live("a binary that exits non-zero fails and says so, without what it printed", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(batsOf(), { script: printingRaw(`Bats ${VERSION}\nSECRET-OUTPUT`, 3) });
			const error = setupErrorOf(exit);
			assert.include(error.message, "exit code 3");
			assert.notInclude(error.message, "SECRET");
		}),
	);

	live("runs the probe with the action's inputs and credentials withheld, and the rest kept", () =>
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
				environment: () => ({
					INPUT_TOKEN: "SECRET-INPUT",
					ACTIONS_RUNTIME_TOKEN: "SECRET-RUNTIME",
					GITHUB_OUTPUT: "/runner/output",
					GITHUB_PATH: "/runner/path",
					KEPT: "yes",
				}),
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
		}),
	);

	// bin/bats is `#!/usr/bin/env bash`: the probe's `PATH` is the runner's, so `env` finds bash.
	live("keeps PATH, so a script that starts with /usr/bin/env bash finds bash", () =>
		Effect.gen(function* () {
			const script = `#!/usr/bin/env bash\nprintf 'Bats ${VERSION}\\n'\n`;
			const found = yield* install(batsOf(), { script, environment: () => ({ PATH: "/usr/bin:/bin" }) });
			assert.isTrue(Exit.isSuccess(found.exit), Exit.isFailure(found.exit) ? Cause.pretty(found.exit.cause) : "");
			// Control: with a PATH that holds no bash the same script cannot run.
			const lost = yield* install(batsOf(), { script, environment: () => ({ PATH: "/nonexistent" }) });
			assert.include(setupErrorOf(lost.exit).message, "exit code 127");
		}),
	);

	live("a binary that is not where the installer said fails as one that could not run", () =>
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
	/** `installBats` over a tool cache on disk whose bats entry holds `files` (each path mapped to its contents). */
	const seeded = (files: Readonly<Record<string, string>>) =>
		Effect.scoped(
			Effect.gen(function* () {
				const downloads: Array<string> = [];
				const cache = yield* seededToolCache([{ tool: "bats", version: VERSION, files }], {
					download: (url) =>
						Effect.sync(() => {
							downloads.push(url);
							return "/downloaded";
						}),
				});
				const exit = yield* Effect.exit(
					installBats(batsOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(Effect.provide(cache.layer)),
				);
				return { exit, downloads, directory: cache.directory("bats", VERSION) };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	live("an entry that holds bin/bats is a hit and downloads nothing", () =>
		Effect.gen(function* () {
			const { exit, downloads, directory } = yield* seeded({ "bin/bats": batsVersionScript(VERSION) });
			assert.deepStrictEqual(downloads, []);
			assert.strictEqual(installedOf(exit).binDir, `${directory}/bin`);
		}),
	);

	live("an entry without it is installed again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded({});
			assert.deepStrictEqual(downloads, ["https://github.com/bats-core/bats-core/archive/refs/tags/v1.14.0.tar.gz"]);
		}),
	);

	live("an entry whose binary reports another version fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded({ "bin/bats": batsVersionScript("1.13.0") });
			assert.include(setupErrorOf(exit).message, "reported version 1.13.0");
		}),
	);

	live("an entry whose binary cannot run fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded({ "bin/bats": printingRaw("", 126) });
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
		live(`a HOME that is ${label} fails with the fixed message, before anything is provisioned`, () =>
			Effect.gen(function* () {
				const { exit, calls, places, home } = yield* install(ALL, { environment: () => environment });
				assert.strictEqual(setupErrorOf(exit).message, NO_HOME);
				assert.deepStrictEqual(calls, []);
				// Nothing was placed or written either: the run's own home is as it was made.
				assert.deepStrictEqual(places, []);
				assert.isFalse(lstatExists(join(home, ".local")));
			}),
		);
	}

	live("the message names no path and nothing of the HOME it was given", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(ALL, { environment: () => ({ HOME: "SECRET/relative" }) });
			assert.strictEqual(setupErrorOf(exit).message, NO_HOME);
		}),
	);

	live("an absolute HOME is used as it is: the libraries go under <HOME>/.local/share", () =>
		Effect.gen(function* () {
			const { exit, home, places } = yield* install(batsOf({ "bats-support": "0.3.0" }));
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(
				readFileSync(join(home, ".local", "share", "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
			assert.strictEqual(installedOf(exit).environment.BATS_LIB_PATH, join(home, ".local", "share"));
			// The kit is asked to put the entry at exactly that target.
			assert.deepStrictEqual(
				places.map((call) => call.target),
				[join(home, ".local", "share", "bats-support")],
			);
		}),
	);

	live("a plan with no libraries needs no HOME, touches no file and answers no BATS_LIB_PATH", () =>
		Effect.gen(function* () {
			for (const environment of [{}, { HOME: "" }, { HOME: "relative" }]) {
				const { exit, home, places } = yield* install(batsOf(), { environment: () => environment });
				const installed = installedOf(exit);
				assert.deepStrictEqual(Object.keys(installed.environment), ["BATS_PATH"]);
				assert.deepStrictEqual(installed.libraries, {});
				assert.deepStrictEqual(places, []);
				assert.isFalse(lstatExists(join(home, ".local")));
			}
		}),
	);
});

/** Whether anything, a dangling link included, is at `path`. */
const lstatExists = (path: string): boolean => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

/** The permission bits of the file at `path`. */
const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

describe("installBats: placing a library, on the real disk with the kit's own place", () => {
	const root = (home: string) => join(home, ".local", "share");

	live("puts a copy of the entry under <root>/<name>, whole, and makes the parents", () =>
		Effect.gen(function* () {
			const { exit, home, libraries } = yield* install(ALL, {
				arrange: ({ home }) => {
					// `.local` does not exist: the kit makes the parents.
					assert.isFalse(lstatExists(join(home, ".local")));
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			for (const name of ["bats-support", "bats-assert", "bats-file"] as const) {
				assert.strictEqual(
					readFileSync(join(root(home), name, "load.bash"), "utf8"),
					`# ${name} ${LIBRARY_VERSIONS[name]} loader\n`,
				);
				assert.strictEqual(
					readFileSync(join(root(home), name, "src", `${name}.bash`), "utf8"),
					`# ${name} ${LIBRARY_VERSIONS[name]} source\n`,
				);
			}
			assert.strictEqual(readFileSync(join(root(home), "bats-mock", "stub.bash"), "utf8"), "# bats-mock 1.2.5 stub\n");
			// The cache's own entry is left as it was: a copy, not a move.
			assert.strictEqual(
				readFileSync(join(libraries["bats-support"]?.directory ?? "", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
		}),
	);

	live("replaces what is already there: the stale file is gone, the new one is in", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(ALL, {
				arrange: ({ home }) => {
					const share = root(home);
					mkdirSync(join(share, "bats-support", "old", "deep"), { recursive: true });
					mkdirSync(join(share, "bats-mock"), { recursive: true });
					writeFileSync(join(share, "bats-support", "load.bash"), "# STALE loader\n");
					writeFileSync(join(share, "bats-support", "stale.bash"), "# stale\n");
					writeFileSync(join(share, "bats-support", "old", "deep", "stale.bash"), "# stale\n");
					writeFileSync(join(share, "bats-mock", "leftover"), "# leftover\n");
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(
				readFileSync(join(root(home), "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
			assert.isFalse(lstatExists(join(root(home), "bats-support", "stale.bash")));
			assert.isFalse(lstatExists(join(root(home), "bats-support", "old")));
			assert.isFalse(lstatExists(join(root(home), "bats-mock", "leftover")));
		}),
	);

	live("leaves a library the plan did not name alone", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				arrange: ({ home }) => {
					mkdirSync(join(root(home), "bats-assert"), { recursive: true });
					mkdirSync(join(root(home), "other"), { recursive: true });
					writeFileSync(join(root(home), "bats-assert", "load.bash"), "# the runner's own\n");
					writeFileSync(join(root(home), "other", "file"), "x");
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(readFileSync(join(root(home), "bats-assert", "load.bash"), "utf8"), "# the runner's own\n");
			assert.strictEqual(readFileSync(join(root(home), "other", "file"), "utf8"), "x");
		}),
	);

	live("a successful placement sweeps the .place-<name>-<suffix> leftovers of its own target and no other name", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				arrange: ({ home }) => {
					const share = root(home);
					mkdirSync(join(share, ".place-bats-support-Stale1", "deep"), { recursive: true });
					writeFileSync(join(share, ".place-bats-support-Stale1", "deep", "load.bash"), "# stale\n");
					writeFileSync(join(share, ".place-bats-support-Stale2"), "a stale file\n");
					// What a plan that named the other libraries earlier, an unrelated name and two near misses leave beside it.
					mkdirSync(join(share, ".place-bats-assert-Other1"), { recursive: true });
					mkdirSync(join(share, ".place-bats-support"), { recursive: true });
					mkdirSync(join(share, ".place-bats-support-not-a-suffix"), { recursive: true });
					mkdirSync(join(share, "unrelated"), { recursive: true });
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.deepStrictEqual(readdirSync(root(home)).sort(), [
				".place-bats-assert-Other1",
				".place-bats-support",
				".place-bats-support-not-a-suffix",
				"bats-support",
				"unrelated",
			]);
			assert.strictEqual(
				readFileSync(join(root(home), "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
		}),
	);

	live("the old copy a replacement moves aside is gone when the placement succeeds", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				arrange: ({ home }) => {
					mkdirSync(join(root(home), "bats-support"), { recursive: true });
					writeFileSync(join(root(home), "bats-support", "load.bash"), "# OLD\n");
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.deepStrictEqual(readdirSync(root(home)), ["bats-support"]);
		}),
	);

	live("a link where the library goes is removed as a link, and what it pointed at is not touched", () =>
		Effect.gen(function* () {
			let elsewhere = "";
			const { exit, home } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				arrange: ({ home }) => {
					elsewhere = join(home, "elsewhere");
					mkdirSync(elsewhere);
					writeFileSync(join(elsewhere, "precious"), "keep");
					mkdirSync(root(home), { recursive: true });
					symlinkSync(elsewhere, join(root(home), "bats-support"));
					assert.strictEqual(readlinkSync(join(root(home), "bats-support")), elsewhere);
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(readFileSync(join(elsewhere, "precious"), "utf8"), "keep");
			assert.isFalse(lstatExists(join(elsewhere, "load.bash")));
			// The library is a real directory now, not a link.
			assert.isTrue(lstatSync(join(root(home), "bats-support")).isDirectory());
			assert.strictEqual(
				readFileSync(join(root(home), "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
		}),
	);

	live("a second install over the first leaves the same files", () =>
		Effect.gen(function* () {
			const first = yield* install(ALL);
			const before = execListing(root(first.home));
			const second = yield* install(ALL, { environment: () => ({ HOME: first.home }) });
			assert.isTrue(Exit.isSuccess(second.exit), Exit.isFailure(second.exit) ? Cause.pretty(second.exit.cause) : "");
			assert.isAbove(before.length, 0);
			assert.deepStrictEqual(execListing(root(first.home)), before);
		}),
	);

	live("a library that ships its own load.bash gets no binstub and no loader written", () =>
		Effect.gen(function* () {
			const { home } = yield* install(batsOf({ "bats-support": "0.3.0" }));
			assert.isFalse(lstatExists(join(root(home), "bats-support", "binstub")));
			assert.strictEqual(
				readFileSync(join(root(home), "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
		}),
	);
});

/** What a directory holds, every path relative to it, sorted. */
const execListing = (dir: string): ReadonlyArray<string> => {
	const found: Array<string> = [];
	const walk = (current: string, prefix: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			found.push(relative);
			if (entry.isDirectory()) walk(join(current, entry.name), relative);
		}
	};
	walk(dir, "");
	return found.sort();
};

/**
 * What `bats-mock`'s `load.bash` must hold, spelled out here on purpose and not imported: the test is the
 * independent statement of the bytes. The `${...}` is bash for the installed file, not a template.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell interpolation for the installed file, not a JavaScript template
const LOADER_BYTES = 'source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"\n';

describe("installBats: bats-mock's loader and binstub", () => {
	const only = batsOf({ "bats-mock": "1.2.5" });
	const loader = (home: string) => join(home, ".local", "share", "bats-mock", "load.bash");
	const binstub = (home: string) => join(home, ".local", "share", "bats-mock", "binstub");

	it("the loader text is a shell line that finds stub.bash beside it", () => {
		assert.strictEqual(BATS_MOCK_LOADER, LOADER_BYTES);
	});

	live("the loader is written when the archive has none, byte for byte", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(only);
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(readFileSync(loader(home), "utf8"), LOADER_BYTES);
			assert.deepStrictEqual([...readFileSync(loader(home))], [...new TextEncoder().encode(LOADER_BYTES)]);
		}),
	);

	live("the loader is not written over a load.bash the archive ships", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(only, {
				arrange: ({ libraries }) => {
					writeFileSync(join(libraries["bats-mock"]?.directory ?? "", "load.bash"), "# the library's own\n");
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(readFileSync(loader(home), "utf8"), "# the library's own\n");
		}),
	);

	live("binstub is executable after the copy, though the release ships it as 0644", () =>
		Effect.gen(function* () {
			const { exit, home, libraries } = yield* install(only);
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			// Control: the release's own file is not executable, and `place` keeps modes, so the mode is the install's doing.
			assert.strictEqual(modeOf(join(libraries["bats-mock"]?.directory ?? "", "binstub")), 0o644);
			assert.strictEqual(modeOf(binstub(home)), 0o755);
		}),
	);

	live("the kit's place keeps the mode of every file it copies (an executable stays executable)", () =>
		Effect.gen(function* () {
			const { exit, home } = yield* install(batsOf({ "bats-support": "0.3.0" }), {
				arrange: ({ libraries }) => {
					const directory = libraries["bats-support"]?.directory ?? "";
					writeFileSync(join(directory, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
					writeFileSync(join(directory, "plain.bash"), "# plain\n", { mode: 0o640 });
				},
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			assert.strictEqual(modeOf(join(home, ".local", "share", "bats-support", "run.sh")), 0o755);
			assert.strictEqual(modeOf(join(home, ".local", "share", "bats-support", "plain.bash")), 0o640);
		}),
	);
});

describe("installBats: a library that cannot be placed", () => {
	const support = batsOf({ "bats-support": "0.3.0" });
	const mock = batsOf({ "bats-mock": "1.2.5" });
	const LOADABLE = "Cannot install bats-mock 1.2.5: it could not be made loadable.";

	live("a placement the kit refuses is one sentence ending in its placeFailed line, and nothing of the failure", () =>
		Effect.gen(function* () {
			let seenTarget = "";
			const { exit } = yield* install(support, {
				place: (_entry, to) => {
					seenTarget = to;
					return Effect.fail(
						new ToolInstallerError({
							reason: "placeFailed",
							subject: to,
							stderr: "SECRET-STDERR",
							cause: diskError("rename"),
						}),
					);
				},
			});
			const error = setupErrorOf(exit);
			assert.match(seenTarget, /\/\.local\/share\/bats-support$/);
			assert.strictEqual(
				error.message,
				`Cannot install bats-support 0.3.0 on linux x64: the installer failed (placeFailed: "${seenTarget}").`,
			);
			for (const hidden of ["SECRET", "rename"]) assert.notInclude(error.message, hidden);
		}),
	);

	live("a real placement that fails: the parent of the target is a file, so the kit cannot make it", () =>
		Effect.gen(function* () {
			let home = "";
			const { exit } = yield* install(support, {
				arrange: (disk) => {
					home = disk.home;
					// `.local` is a regular file, so `.local/share` cannot be made.
					writeFileSync(join(disk.home, ".local"), "not a directory");
				},
			});
			const error = setupErrorOf(exit);
			assert.strictEqual(
				error.message,
				`Cannot install bats-support 0.3.0 on linux x64: the installer failed (placeFailed: "${join(home, ".local", "share", "bats-support")}").`,
			);
			assert.notInclude(error.message, "ENOTDIR");
			// The file that was in the way is untouched.
			assert.strictEqual(readFileSync(join(home, ".local"), "utf8"), "not a directory");
		}),
	);

	live("a library the kit placed before the failure stays, the ones after are not provisioned", () =>
		Effect.gen(function* () {
			let placements = 0;
			const {
				exit,
				calls: provisioned,
				places,
				home,
			} = yield* install(ALL, {
				// The second placement is refused; the first, and every one before the refusal, is the kit's own.
				place: (entry, target, kit) => {
					placements += 1;
					return placements === 2
						? Effect.fail(new ToolInstallerError({ reason: "placeFailed", subject: target }))
						: kit(entry, target);
				},
			});
			assert.include(setupErrorOf(exit).message, "bats-assert 2.2.4");
			assert.deepStrictEqual(
				provisioned.map((call) => call.tool),
				["bats", "bats-support", "bats-assert"],
			);
			const share = join(home, ".local", "share");
			// The kit's recording lists the refused call too: the second placement was asked for and failed, and nothing followed.
			assert.deepStrictEqual(
				places.map((call) => [call.target, Exit.isSuccess(call.exit)]),
				[
					[join(share, "bats-support"), true],
					[join(share, "bats-assert"), false],
				],
			);
			assert.strictEqual(
				readFileSync(join(share, "bats-support", "load.bash"), "utf8"),
				"# bats-support 0.3.0 loader\n",
			);
			assert.isFalse(lstatExists(join(share, "bats-assert")));
		}),
	);

	live("a failing write of bats-mock's loader fails with fixed text", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(mock, { faults: ["writeFileString"] });
			assert.strictEqual(setupErrorOf(exit).message, LOADABLE);
		}),
	);

	live("a failing chmod of binstub fails with fixed text", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(mock, { faults: ["chmod"] });
			const error = setupErrorOf(exit);
			assert.strictEqual(error.message, LOADABLE);
			assert.notInclude(error.message, "SECRET");
		}),
	);

	live("a bats-mock without binstub cannot be made loadable", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(mock, {
				arrange: ({ libraries }) => {
					rmSync(join(libraries["bats-mock"]?.directory ?? "", "binstub"));
				},
			});
			assert.strictEqual(setupErrorOf(exit).message, LOADABLE);
		}),
	);
});
