import { execFileSync } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import type { MemoryFileSystemFaultsFactory, MemoryFileSystemOptions, MemoryFileSystemSeed } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import { Cause, Effect, Exit, FileSystem, Option, PlatformError } from "effect";
import { SetupBiomeConfig, SetupBiomeVersion } from "../../../src/contract/setup.js";
import {
	BIOME_CONFIG_FILES,
	BIOME_CONFIG_MAX_BYTES,
	BIOME_VERSION_MAX_LENGTH,
	biomeDownload,
	detectBiomeVersion,
	installBiome,
} from "../../../src/setup/biome.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { ProvisionFileCall } from "../../utils/runtimes.js";
import {
	biomeVersionScript,
	printing,
	printingRaw,
	recordingFileInstaller,
	seededToolCache,
	stageBinary,
} from "../../utils/runtimes.js";

const VERSION = "2.3.14";

/** A directory that exists, for a probe that does not care where it runs. */
const CWD = tmpdir();

const HOSTS: ReadonlyArray<readonly [Host, string]> = [
	[{ platform: "linux", arch: "x64" }, "biome-linux-x64"],
	[{ platform: "linux", arch: "arm64" }, "biome-linux-arm64"],
	[{ platform: "darwin", arch: "x64" }, "biome-darwin-x64"],
	[{ platform: "darwin", arch: "arm64" }, "biome-darwin-arm64"],
];

const LINUX = HOSTS[0]?.[0] as Host;

/** The workspace the version-named tests pass: it is never read for a plan that names the version. */
const WORKSPACE = "/workspace";

const biomeOf = (version: string = VERSION) => new SetupBiomeVersion({ kind: "biome", version });

/** The error an `installBiome` run failed with; fails the test when it did not fail with a `SetupError`. */
const setupErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "tools");
	return error;
};

/** Runs `installBiome` over a recording installer that answers a staged binary running `script`. */
const install = (
	host: Host,
	options: { readonly script?: string; readonly version?: string; readonly environment?: Record<string, string> } = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const version = options.version ?? VERSION;
			const staged = yield* stageBinary("biome", options.script ?? biomeVersionScript(version));
			const calls: Array<ProvisionFileCall> = [];
			const exit = yield* Effect.exit(
				installBiome(biomeOf(version), {
					host,
					environment: options.environment ?? {},
					workspace: WORKSPACE,
					tempDirectory: CWD,
				}).pipe(Effect.provide(recordingFileInstaller(calls, () => staged))),
			);
			return { exit, calls, staged };
		}),
	).pipe(Effect.provide(NodeServices.layer));

describe("biomeDownload", () => {
	for (const [host, asset] of HOSTS) {
		it(`${host.platform} ${host.arch}: the release asset ${asset}, cached as biome`, () => {
			assert.deepStrictEqual(biomeDownload(VERSION, host), {
				url: `https://github.com/biomejs/biome/releases/download/%40biomejs%2Fbiome%40${VERSION}/${asset}`,
				binary: "biome",
			});
		});
	}

	it("puts the version in the tag and nowhere else", () => {
		const { url } = biomeDownload("2.4.0-beta.1", LINUX);
		assert.strictEqual(
			url,
			"https://github.com/biomejs/biome/releases/download/%40biomejs%2Fbiome%402.4.0-beta.1/biome-linux-x64",
		);
	});
});

describe("installBiome: what is provisioned", () => {
	for (const [host] of HOSTS) {
		it.live(
			`on ${host.platform} ${host.arch}: one provisionFile call, the tool biome, the version, the url and the binary`,
			() =>
				Effect.gen(function* () {
					const { exit, calls, staged } = yield* install(host);
					assert.deepStrictEqual(calls, [{ tool: "biome", version: VERSION, ...biomeDownload(VERSION, host) }]);
					// No checksum is passed: downloads are not checksum-verified, and the probe is the check.
					assert.isFalse("sha256" in (calls[0] ?? {}));
					assert.deepStrictEqual(exit, Exit.succeed({ version: VERSION, source: "plan", binDir: staged.binDir }));
				}),
		);
	}
});

describe("installBiome: the installer fails", () => {
	for (const reason of [
		"downloadFailed",
		"extractFailed",
		"cacheFailed",
		"integrityMismatch",
		"integrityUnverifiable",
		"layoutUnexpected",
	] as const) {
		it.live(`${reason} becomes a SetupError naming the version, the host and the reason, and nothing else`, () =>
			Effect.gen(function* () {
				const failure = new ToolInstallerError({
					reason,
					status: 503,
					expected: "EXPECTED-DIGEST",
					actual: "ACTUAL-DIGEST",
					subject: "https://user:SECRET-USERINFO@example.test/asset?token=SECRET-QUERY",
					stderr: "SECRET-STDERR",
					cause: new Error("SECRET-CAUSE"),
				});
				const exit = yield* Effect.exit(
					installBiome(biomeOf(), { host: LINUX, environment: {}, workspace: WORKSPACE, tempDirectory: CWD }).pipe(
						Effect.provide(recordingFileInstaller([], () => failure)),
					),
				);
				const error = setupErrorOf(exit);
				assert.strictEqual(
					error.message,
					`Cannot install biome ${VERSION} on linux x64: the installer failed (${ToolInstaller.show(failure)}).`,
				);
				assert.include(error.message, `(${reason}: "https://example.test/asset"`);
				// What the kit's line never holds: the address's userinfo and query, the child's stderr and the cause.
				for (const secret of ["SECRET", "user:"]) {
					assert.notInclude(error.message, secret);
				}
				assert.isUndefined(error.cause);
			}).pipe(Effect.provide(NodeServices.layer)),
		);
	}
});

describe("installBiome: the version probe", () => {
	it.live("accepts the line Version: <version>, with or without trailing newlines or empty lines", () =>
		Effect.gen(function* () {
			for (const script of [
				printing(`Version: ${VERSION}`),
				printingRaw(`Version: ${VERSION}`),
				// What matters is the first line: empty lines after it are not a second line of text.
				printingRaw(`Version: ${VERSION}\n\n`),
				printingRaw(`Version: ${VERSION}\n\n\n`),
			]) {
				const { exit } = yield* install(LINUX, { script });
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			}
		}),
	);

	for (const [label, text] of [
		["the bare version", VERSION],
		["a version with a v", `v${VERSION}`],
		["Version: and a version followed by text", `Version: ${VERSION} extra`],
		["a second line", `Version: ${VERSION}\nmore`],
		["empty lines and then text", `Version: ${VERSION}\n\nextra`],
		["text and then the version", `extra\nVersion: ${VERSION}\n`],
		["empty lines before the version", `\nVersion: ${VERSION}\n`],
		["a line of spaces after the version", `Version: ${VERSION}\n \n`],
		["no space after the colon", `Version:${VERSION}`],
		["a lower-case label", `version: ${VERSION}`],
		["a workflow command", "::error::SECRET-OUTPUT"],
		["2 KiB of text", "x".repeat(2048)],
	] as const) {
		it.live(`${label} is not the shape Biome prints: fixed message, none of the text`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(LINUX, { script: printingRaw(text) });
				const error = setupErrorOf(exit);
				assert.strictEqual(
					error.message,
					`The installed biome ${VERSION} for linux x64 reported a version that could not be read.`,
				);
			}),
		);
	}

	it.live("another version fails, naming both", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(LINUX, { script: biomeVersionScript("2.3.15") });
			assert.strictEqual(
				setupErrorOf(exit).message,
				`The installed biome ${VERSION} for linux x64 reported version 2.3.15, not the ${VERSION} that was asked for.`,
			);
		}),
	);

	it.live("a binary that exits non-zero fails and says so, without what it printed", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(LINUX, { script: printingRaw(`Version: ${VERSION}\nSECRET-OUTPUT`, 3) });
			const error = setupErrorOf(exit);
			assert.include(error.message, "exit code 3");
			assert.notInclude(error.message, "SECRET");
		}),
	);

	it.live("a binary that is not where the installer said fails as one that could not run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const empty = yield* fs.makeTempDirectoryScoped({ prefix: "silk-biome-empty-" });
				const exit = yield* Effect.exit(
					installBiome(biomeOf(), { host: LINUX, environment: {}, workspace: WORKSPACE, tempDirectory: CWD }).pipe(
						Effect.provide(recordingFileInstaller([], () => ({ directory: empty, binDir: empty }))),
					),
				);
				const error = setupErrorOf(exit);
				assert.include(error.message, "could not be run");
				assert.notInclude(error.message, empty);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("runs the probe with the action's inputs and credentials withheld, and the rest kept", () =>
		Effect.gen(function* () {
			const script = [
				"#!/bin/sh",
				'if [ -n "$INPUT_TOKEN$ACTIONS_RUNTIME_TOKEN$GITHUB_OUTPUT$GITHUB_PATH" ]; then printf "leaked\\n"; exit 0; fi',
				'if [ "$KEPT" != "yes" ]; then printf "stripped-too-much\\n"; exit 0; fi',
				`printf 'Version: ${VERSION}\\n'`,
				"",
			].join("\n");
			const { exit } = yield* install(LINUX, {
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

	it.live("runs in the directory it is given, not the action's own", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-biome-cwd-" }));
				const staged = yield* stageBinary(
					"biome",
					`#!/bin/sh\nif [ "$(pwd -P)" = '${directory}' ]; then printf 'Version: ${VERSION}\\n'; else printf 'Version: 0.0.0\\n'; fi\n`,
				);
				const run = (cwd: string) =>
					Effect.exit(
						installBiome(biomeOf(), { host: LINUX, environment: {}, workspace: WORKSPACE, tempDirectory: cwd }).pipe(
							Effect.provide(recordingFileInstaller([], () => staged)),
						),
					);
				assert.isTrue(Exit.isSuccess(yield* run(directory)));
				// Control: anywhere else the same script answers another version.
				assert.include(setupErrorOf(yield* run(CWD)).message, "0.0.0");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installBiome: the tool cache", () => {
	/**
	 * `installBiome` over a tool cache on disk whose entry holds `files` (each path mapped to its contents, so the
	 * binary runs as written), recording what is downloaded.
	 */
	const seeded = (files: Readonly<Record<string, string>>) =>
		Effect.scoped(
			Effect.gen(function* () {
				const downloads: Array<string> = [];
				const cache = yield* seededToolCache([{ tool: "biome", version: VERSION, files }], {
					download: (url) =>
						Effect.sync(() => {
							downloads.push(url);
							return "/downloaded";
						}),
				});
				const exit = yield* Effect.exit(
					installBiome(biomeOf(), { host: LINUX, environment: {}, workspace: WORKSPACE, tempDirectory: CWD }).pipe(
						Effect.provide(cache.layer),
					),
				);
				return { exit, downloads, directory: cache.directory("biome", VERSION) };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("an entry that holds the binary is a hit and downloads nothing", () =>
		Effect.gen(function* () {
			const { exit, downloads, directory } = yield* seeded({ biome: biomeVersionScript(VERSION) });
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(exit, Exit.succeed({ version: VERSION, source: "plan", binDir: directory }));
		}),
	);

	it.live("an entry without the binary is installed again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded({});
			assert.deepStrictEqual(downloads, [biomeDownload(VERSION, LINUX).url]);
		}),
	);

	it.live("an entry whose binary reports another version fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded({ biome: biomeVersionScript("2.3.13") });
			assert.include(setupErrorOf(exit).message, "reported version 2.3.13");
		}),
	);
});

/** What a message says when the workspace holds no Biome configuration. */
const NO_FILE =
	"Cannot detect the Biome version: the workspace has no biome.jsonc or biome.json. Name the version in the plan.";
const unreadable = (file: string) =>
	`Cannot detect the Biome version: ${file} could not be read. Name the version in the plan.`;
const namesNoVersion = (file: string) =>
	`Cannot detect the Biome version: ${file} names no exact version in its $schema. Name the version in the plan.`;
const tooOld = (file: string) =>
	`Cannot detect the Biome version: ${file} names a Biome older than 2, which is not supported.`;

const schemaUrl = (version: string) => `https://biomejs.dev/schemas/${version}/schema.json`;

/** A Biome configuration whose top-level `$schema` is `schema`. */
const withSchema = (schema: unknown) => JSON.stringify({ $schema: schema, linter: { enabled: true } });

const detectionExit = (seed: MemoryFileSystemSeed, options: MemoryFileSystemOptions = {}, workspace = "/ws") =>
	Effect.exit(detectBiomeVersion(workspace).pipe(Effect.provide(MemoryFileSystem.layerWithPath(seed, options))));

/** The version detection answers, failing the test with the cause when it did not answer one. */
const detected = (seed: MemoryFileSystemSeed, options?: MemoryFileSystemOptions) =>
	Effect.gen(function* () {
		const exit = yield* detectionExit(seed, options);
		if (!Exit.isSuccess(exit)) return yield* Effect.die(new Error(`expected a version: ${Cause.pretty(exit.cause)}`));
		return exit.value;
	});

/** The message detection failed with. */
const detectionFailure = (seed: MemoryFileSystemSeed, options?: MemoryFileSystemOptions) =>
	Effect.gen(function* () {
		return setupErrorOf(yield* detectionExit(seed, options)).message;
	});

describe("the configuration files", () => {
	it("are biome.jsonc and then biome.json, and the bound is one MiB", () => {
		assert.deepStrictEqual([...BIOME_CONFIG_FILES], ["biome.jsonc", "biome.json"]);
		assert.strictEqual(BIOME_CONFIG_MAX_BYTES, 1_048_576);
	});
});

describe("detectBiomeVersion: the version", () => {
	it.effect("is the one in the $schema of biome.json", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(schemaUrl("2.3.14")) }), "2.3.14");
		}),
	);

	it.effect("is read from a biome.jsonc with comments and a trailing comma, as the repository writes it", () =>
		Effect.gen(function* () {
			const text = [
				"// formatted by hand",
				"{",
				"\t/* the old one: https://biomejs.dev/schemas/1.9.4/schema.json */",
				`\t"$schema": "${schemaUrl("2.3.14")}", // the real one`,
				'\t"linter": { "enabled": true, },',
				"}",
				"",
			].join("\n");
			assert.strictEqual(yield* detected({ "/ws/biome.jsonc": text }), "2.3.14");
		}),
	);

	it.effect("does not depend on the host: a mirror gives the same version", () =>
		Effect.gen(function* () {
			const mirrored = "https://mirror.internal.example/tools/biome/schemas/2.3.14/schema.json";
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(mirrored) }), "2.3.14");
		}),
	);

	it.effect("accepts a pre-release of major version 2 or later", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(schemaUrl("2.4.0-beta.1")) }), "2.4.0-beta.1");
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(schemaUrl("3.0.0")) }), "3.0.0");
		}),
	);

	it.effect("takes the first schemas/<version>/schema.json in the $schema", () =>
		Effect.gen(function* () {
			const text = withSchema("https://x.example/schemas/2.3.14/schema.json?then=schemas/2.0.0/schema.json");
			assert.strictEqual(yield* detected({ "/ws/biome.json": text }), "2.3.14");
		}),
	);

	it.effect("reads the workspace root and nothing below it", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* detected({
					"/other/biome.json": withSchema(schemaUrl("2.0.0")),
					"/ws/biome.json": withSchema(schemaUrl("2.3.14")),
				}),
				"2.3.14",
			);
			assert.strictEqual(
				yield* detectionFailure({ "/ws/packages/app/biome.json": withSchema(schemaUrl("2.3.14")) }),
				NO_FILE,
			);
		}),
	);
});

describe("detectBiomeVersion: which file", () => {
	it.effect("fails with the fixed text when the workspace has neither", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detectionFailure({ "/ws/README.md": "# no biome here" }), NO_FILE);
			assert.strictEqual(yield* detectionFailure({}), NO_FILE);
		}),
	);

	it.effect("uses biome.jsonc when both exist", () =>
		Effect.gen(function* () {
			const both = {
				"/ws/biome.jsonc": withSchema(schemaUrl("2.3.14")),
				"/ws/biome.json": withSchema(schemaUrl("2.0.0")),
			};
			assert.strictEqual(yield* detected(both), "2.3.14");
		}),
	);

	it.effect("does not fall through to biome.json when biome.jsonc cannot be parsed", () =>
		Effect.gen(function* () {
			const seed = { "/ws/biome.jsonc": "{ SECRET-TOKEN", "/ws/biome.json": withSchema(schemaUrl("2.3.14")) };
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
		}),
	);

	it.effect("does not fall through to biome.json when biome.jsonc names no version", () =>
		Effect.gen(function* () {
			const seed = { "/ws/biome.jsonc": "{}", "/ws/biome.json": withSchema(schemaUrl("2.3.14")) };
			assert.strictEqual(yield* detectionFailure(seed), namesNoVersion("biome.jsonc"));
		}),
	);

	it.effect("does not fall through to biome.json when biome.jsonc cannot be opened", () =>
		Effect.gen(function* () {
			const seed = {
				"/ws/biome.jsonc": withSchema(schemaUrl("2.3.14")),
				"/ws/biome.json": withSchema(schemaUrl("2.0.0")),
			};
			const denied = (path: string) =>
				PlatformError.systemError({
					_tag: "PermissionDenied",
					module: "FileSystem",
					method: "open",
					pathOrDescriptor: path,
				});
			const faults = {
				open: (path: string) => (path.endsWith("biome.jsonc") ? Effect.fail(denied(path)) : undefined),
			};
			assert.strictEqual(yield* detectionFailure(seed, { faults }), unreadable("biome.jsonc"));
			// The control: the same fault on a path nobody reads changes nothing.
			const elsewhere = {
				open: (path: string) => (path.endsWith("other.json") ? Effect.fail(denied(path)) : undefined),
			};
			assert.strictEqual(yield* detected(seed, { faults: elsewhere }), "2.3.14");
		}),
	);

	it.effect("fails when biome.jsonc is a directory, without reaching biome.json", () =>
		Effect.gen(function* () {
			const seed = {
				"/ws/biome.jsonc": MemoryFileSystem.directory(),
				"/ws/biome.json": withSchema(schemaUrl("2.3.14")),
			};
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
		}),
	);

	it.effect("uses a dangling biome.jsonc symlink as the file, which then cannot be read, and not biome.json", () =>
		Effect.gen(function* () {
			const seed = {
				"/ws/biome.jsonc": MemoryFileSystem.symlink("/nowhere/biome.jsonc"),
				"/ws/biome.json": withSchema(schemaUrl("2.3.14")),
			};
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
			// The control: with no link at all, biome.json is the file.
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(schemaUrl("2.3.14")) }), "2.3.14");
		}),
	);

	it.effect("names biome.json when that is the file that failed", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": "not json at all" }), unreadable("biome.json"));
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": "{}" }), namesNoVersion("biome.json"));
		}),
	);
});

describe("detectBiomeVersion: the size bound", () => {
	/** A valid configuration padded with spaces to exactly `bytes` bytes. */
	const padded = (bytes: number) => {
		const text = withSchema(schemaUrl("2.3.14"));
		return text + " ".repeat(bytes - text.length);
	};

	it.effect("reads a file of exactly the bound", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detected({ "/ws/biome.json": padded(BIOME_CONFIG_MAX_BYTES) }), "2.3.14");
		}),
	);

	it.effect("refuses a file one byte over, as unreadable", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* detectionFailure({ "/ws/biome.json": padded(BIOME_CONFIG_MAX_BYTES + 1) }),
				unreadable("biome.json"),
			);
		}),
	);

	it.effect("refuses a large biome.jsonc without trying biome.json", () =>
		Effect.gen(function* () {
			const seed = {
				"/ws/biome.jsonc": padded(BIOME_CONFIG_MAX_BYTES + 1),
				"/ws/biome.json": withSchema(schemaUrl("2.3.14")),
			};
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
		}),
	);

	it.effect("reads no more than the bound and one byte of a file that is far larger", () =>
		Effect.gen(function* () {
			const requested: Array<number> = [];
			const faults: MemoryFileSystemFaultsFactory = (base) => ({
				open: (path, options) =>
					Effect.map(base.open(path, options), (file) =>
						MemoryFileSystem.wrapFile(file, {
							readAlloc: (size) => {
								requested.push(Number(size));
								return undefined;
							},
							read: (buffer) => {
								requested.push(buffer.length);
								return undefined;
							},
						}),
					),
			});
			const seed = { "/ws/biome.json": "x".repeat(BIOME_CONFIG_MAX_BYTES * 4) };
			assert.strictEqual(yield* detectionFailure(seed, { faults }), unreadable("biome.json"));
			assert.isAbove(requested.length, 0, "the file was read through the wrapped handle");
			assert.isAtMost(
				requested.reduce((sum, size) => sum + size, 0),
				BIOME_CONFIG_MAX_BYTES + 1,
			);
		}),
	);
});

describe("detectBiomeVersion: a file that is not a regular file", () => {
	it.effect("a directory named biome.jsonc is unreadable, and biome.json is not tried", () =>
		Effect.gen(function* () {
			const seed = {
				"/ws/biome.jsonc/inner": "x",
				"/ws/biome.json": withSchema(schemaUrl("2.3.14")),
			};
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
		}),
	);

	it.effect("a link to a regular file is followed, as before", () =>
		Effect.gen(function* () {
			const seed = {
				"/elsewhere/config": withSchema(schemaUrl("2.3.14")),
				"/ws/biome.jsonc": MemoryFileSystem.symlink("/elsewhere/config"),
			};
			assert.strictEqual(yield* detected(seed), "2.3.14");
		}),
	);

	it.effect("a link to a directory is unreadable", () =>
		Effect.gen(function* () {
			const seed = { "/elsewhere/inner": "x", "/ws/biome.jsonc": MemoryFileSystem.symlink("/elsewhere") };
			assert.strictEqual(yield* detectionFailure(seed), unreadable("biome.jsonc"));
		}),
	);

	// A real FIFO, through the real file system: a double cannot show that nothing is opened, because only a real
	// `open` of a FIFO blocks (in a libuv request nothing can abort, so no timeout could end it). The test holds the
	// FIFO open for reading and writing and has written a valid configuration into it, so that a detection that did
	// open it would not block on the open and would read a version out: the test then fails on the answer, and when the
	// read itself blocks it fails on the three-second guard instead of hanging. Closing the holder, when the test ends,
	// releases any read that was left blocked.
	it.live("a FIFO named biome.jsonc is refused at once on a real file system, and biome.json is not tried", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* fs.makeTempDirectoryScoped({ prefix: "silk-biome-fifo-" });
				const fifo = `${directory}/biome.jsonc`;
				execFileSync("mkfifo", [fifo]);
				yield* fs.writeFileString(`${directory}/biome.json`, withSchema(schemaUrl("2.3.14")));
				const holder = openSync(fifo, "r+");
				yield* Effect.addFinalizer(() => Effect.sync(() => closeSync(holder)));
				writeSync(holder, withSchema(schemaUrl("2.3.14")));
				const started = Date.now();
				const attempt = Effect.runPromise(
					detectBiomeVersion(directory).pipe(Effect.exit, Effect.provide(NodeServices.layer)),
				);
				let timer: NodeJS.Timeout | undefined;
				const outcome = yield* Effect.promise(() =>
					Promise.race([
						attempt,
						new Promise<"timeout">((resolve) => {
							timer = setTimeout(() => resolve("timeout"), 3000);
						}),
					]).finally(() => clearTimeout(timer)),
				);
				assert.notStrictEqual(outcome, "timeout", "detection did not return: it opened the FIFO and is blocked on it");
				if (outcome === "timeout") return;
				assert.strictEqual(setupErrorOf(outcome).message, unreadable("biome.jsonc"));
				assert.isBelow(Date.now() - started, 3000);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("detectBiomeVersion: a $schema that gives no version", () => {
	for (const [label, schema] of [
		["a path that climbs out of schemas", "https://x.example/schemas/../../evil/schema.json"],
		["a percent-escape", "https://x.example/schemas/2.3.%31/schema.json"],
		["a percent-encoded slash", "https://x.example/schemas%2F2.3.14%2Fschema.json"],
		["the word next", "https://biomejs.dev/schemas/next/schema.json"],
		["a version followed by text and a space", "https://biomejs.dev/schemas/2.3.14-and-text here/schema.json"],
		["a version with build metadata", "https://biomejs.dev/schemas/2.3.14+build.5/schema.json"],
		["a range", "https://biomejs.dev/schemas/^2.3.14/schema.json"],
		["a partial version", "https://biomejs.dev/schemas/2.3/schema.json"],
		["a major only", "https://biomejs.dev/schemas/2/schema.json"],
		["a version that is not a path segment", "https://biomejs.dev/schemas/2.3.14/extra/schema.json"],
		["another file name", "https://biomejs.dev/schemas/2.3.14/config.json"],
		["no schemas segment", "https://biomejs.dev/2.3.14/schema.json"],
		["the package's own schema", "./node_modules/@biomejs/biome/configuration_schema.json"],
		["an empty string", ""],
		["text with a secret and no version", "SECRET-VALUE"],
	] as const) {
		it.effect(`${label} fails with the fixed text, and the text is not in it`, () =>
			Effect.gen(function* () {
				const message = yield* detectionFailure({ "/ws/biome.json": withSchema(schema) });
				assert.strictEqual(message, namesNoVersion("biome.json"));
			}),
		);
	}

	for (const [label, schema] of [
		["an object", { $ref: "https://biomejs.dev/schemas/2.3.14/schema.json" }],
		["a number", 2314],
		["a boolean", true],
		["null", null],
		["an array", ["https://biomejs.dev/schemas/2.3.14/schema.json"]],
	] as const) {
		it.effect(`$schema as ${label} fails with the fixed text`, () =>
			Effect.gen(function* () {
				assert.strictEqual(
					yield* detectionFailure({ "/ws/biome.json": withSchema(schema) }),
					namesNoVersion("biome.json"),
				);
			}),
		);
	}

	it.effect("no $schema at all fails with the fixed text", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* detectionFailure({ "/ws/biome.json": '{ "linter": {} }' }),
				namesNoVersion("biome.json"),
			);
		}),
	);

	it.effect("a $schema only in a comment is not read", () =>
		Effect.gen(function* () {
			const text = `// "$schema": "${schemaUrl("2.3.14")}"\n/* "$schema": "${schemaUrl("2.3.14")}" */\n{ "linter": {} }`;
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.jsonc": text }), namesNoVersion("biome.jsonc"));
		}),
	);

	it.effect("a $schema only inside a nested object is not read", () =>
		Effect.gen(function* () {
			const text = JSON.stringify({
				overrides: [{ $schema: schemaUrl("2.3.14") }],
				formatter: { $schema: schemaUrl("2.3.14") },
			});
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": text }), namesNoVersion("biome.json"));
		}),
	);

	it.effect("a $schema text inside another string is not read", () =>
		Effect.gen(function* () {
			const text = JSON.stringify({ note: `"$schema": "${schemaUrl("2.3.14")}"` });
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": text }), namesNoVersion("biome.json"));
		}),
	);

	for (const [label, text] of [
		["an array", `["${schemaUrl("2.3.14")}"]`],
		["a string", `"${schemaUrl("2.3.14")}"`],
		["a number", "2314"],
		["null", "null"],
	] as const) {
		it.effect(`a top-level ${label} has no $schema`, () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": text }), namesNoVersion("biome.json"));
			}),
		);
	}
});

describe("detectBiomeVersion: the length of the version", () => {
	/** A pre-release version of exactly `length` characters. */
	const versionOfLength = (length: number) => `2.3.14-${"a".repeat(length - "2.3.14-".length)}`;

	it("is bounded at 64 characters", () => {
		assert.strictEqual(BIOME_VERSION_MAX_LENGTH, 64);
	});

	it.effect("accepts a version of exactly the bound", () =>
		Effect.gen(function* () {
			const version = versionOfLength(BIOME_VERSION_MAX_LENGTH);
			assert.strictEqual(version.length, BIOME_VERSION_MAX_LENGTH);
			assert.strictEqual(yield* detected({ "/ws/biome.json": withSchema(schemaUrl(version)) }), version);
		}),
	);

	it.effect("refuses one character more, with the fixed text and none of the version", () =>
		Effect.gen(function* () {
			const version = versionOfLength(BIOME_VERSION_MAX_LENGTH + 1);
			assert.strictEqual(
				yield* detectionFailure({ "/ws/biome.json": withSchema(schemaUrl(version)) }),
				namesNoVersion("biome.json"),
			);
		}),
	);
});

describe("detectBiomeVersion: a Biome older than 2", () => {
	for (const version of ["1.9.4", "0.0.0", "1.9.4-beta.1"]) {
		it.effect(`${version} fails with the fixed text`, () =>
			Effect.gen(function* () {
				assert.strictEqual(
					yield* detectionFailure({ "/ws/biome.json": withSchema(schemaUrl(version)) }),
					tooOld("biome.json"),
				);
			}),
		);
	}

	it.effect("names the file that held it", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* detectionFailure({ "/ws/biome.jsonc": withSchema(schemaUrl("1.9.4")) }),
				tooOld("biome.jsonc"),
			);
		}),
	);
});

describe("detectBiomeVersion: a file that cannot be read", () => {
	for (const [label, text] of [
		["unterminated text", '{ "$schema": "SECRET-SCHEMA'],
		["text that is not JSON", "SECRET-TOKEN: yes"],
		["an empty file", ""],
		["a file of comments only", "// SECRET"],
		["a missing brace", `{ "$schema": "${schemaUrl("2.3.14")}"`],
	] as const) {
		it.effect(`${label} fails with the fixed text, and none of the file`, () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": text }), unreadable("biome.json"));
			}),
		);
	}

	it.effect("bytes that are not text fail with the fixed text", () =>
		Effect.gen(function* () {
			const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x7b]);
			assert.strictEqual(yield* detectionFailure({ "/ws/biome.json": bytes }), unreadable("biome.json"));
		}),
	);

	it.effect("a file that begins with a byte order mark is read", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* detected({ "/ws/biome.json": `\uFEFF${withSchema(schemaUrl("2.3.14"))}` }), "2.3.14");
		}),
	);
});

describe("detectBiomeVersion: the error", () => {
	it.effect("is a SetupError of the tools component with no cause", () =>
		Effect.gen(function* () {
			const exit = yield* detectionExit({ "/ws/biome.json": "SECRET" });
			const error = setupErrorOf(exit);
			assert.strictEqual(error.component, "tools");
			assert.isUndefined(error.cause);
		}),
	);
});

describe("installBiome: the version the repository declares", () => {
	const config = new SetupBiomeConfig({ kind: "biome", source: "config" });

	/** `installBiome` for a `{ kind: "biome", source: "config" }` entry over a workspace seeded with `seed`, answering a staged binary printing `script`. */
	const installFromConfig = (seed: MemoryFileSystemSeed, script?: string) =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageBinary("biome", script ?? biomeVersionScript("2.3.14"));
				const calls: Array<ProvisionFileCall> = [];
				const exit = yield* Effect.exit(
					installBiome(config, { host: LINUX, environment: {}, workspace: "/ws", tempDirectory: CWD }).pipe(
						Effect.provide(recordingFileInstaller(calls, () => staged)),
						Effect.provide(MemoryFileSystem.layerWithPath(seed)),
					),
				);
				return { exit, calls, staged };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("provisions the detected version and says it came from the configuration", () =>
		Effect.gen(function* () {
			const { exit, calls, staged } = yield* installFromConfig({ "/ws/biome.jsonc": withSchema(schemaUrl("2.3.14")) });
			assert.deepStrictEqual(calls, [{ tool: "biome", version: "2.3.14", ...biomeDownload("2.3.14", LINUX) }]);
			assert.deepStrictEqual(exit, Exit.succeed({ version: "2.3.14", source: "config", binDir: staged.binDir }));
		}),
	);

	it.live("probes for the detected version: a binary that reports another one fails", () =>
		Effect.gen(function* () {
			const { exit } = yield* installFromConfig(
				{ "/ws/biome.jsonc": withSchema(schemaUrl("2.3.14")) },
				biomeVersionScript("2.3.15"),
			);
			assert.strictEqual(
				setupErrorOf(exit).message,
				"The installed biome 2.3.14 for linux x64 reported version 2.3.15, not the 2.3.14 that was asked for.",
			);
		}),
	);

	it.live("downloads nothing when detection fails, and the message is the fixed text", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* installFromConfig({
				"/ws/biome.jsonc": withSchema("https://x.example/schemas/../../evil/schema.json"),
			});
			assert.strictEqual(setupErrorOf(exit).message, namesNoVersion("biome.jsonc"));
			assert.deepStrictEqual(calls, []);
		}),
	);

	it.live("a version the plan names reads no file: the workspace is not touched", () =>
		Effect.gen(function* () {
			const { exit, staged } = yield* install(LINUX);
			assert.deepStrictEqual(exit, Exit.succeed({ version: VERSION, source: "plan", binDir: staged.binDir }));
		}),
	);
});
