import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import { Cause, Effect, Exit, FileSystem, Option } from "effect";
import { SetupBiome } from "../../../src/contract/setup.js";
import { biomeDownload, installBiome } from "../../../src/setup/biome.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { ProvisionFileCall } from "../../utils/runtimes.js";
import {
	biomeVersionScript,
	printing,
	printingRaw,
	recordingFileInstaller,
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

const biomeOf = (version: string = VERSION) => new SetupBiome({ version });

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
				installBiome(biomeOf(version), { host, environment: options.environment ?? {}, tempDirectory: CWD }).pipe(
					Effect.provide(recordingFileInstaller(calls, () => staged)),
				),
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
					installBiome(biomeOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(
						Effect.provide(recordingFileInstaller([], () => failure)),
					),
				);
				const error = setupErrorOf(exit);
				assert.strictEqual(
					error.message,
					`Cannot install biome ${VERSION} on linux x64: the installer failed (${reason}).`,
				);
				for (const secret of ["SECRET", "EXPECTED-DIGEST", "ACTUAL-DIGEST", "503", "example.test", "github.com"]) {
					assert.notInclude(error.message, secret);
				}
				assert.isUndefined(error.cause);
			}).pipe(Effect.provide(NodeServices.layer)),
		);
	}
});

describe("installBiome: the version probe", () => {
	it.live("accepts one line, Version: <version>, with or without the trailing newline", () =>
		Effect.gen(function* () {
			for (const script of [printing(`Version: ${VERSION}`), printingRaw(`Version: ${VERSION}`)]) {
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
					installBiome(biomeOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(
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
						installBiome(biomeOf(), { host: LINUX, environment: {}, tempDirectory: cwd }).pipe(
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
	/** `installBiome` over a seeded tool cache whose entry holds `files`, recording what is downloaded. */
	const seeded = (files: ReadonlyArray<string>, script: string = biomeVersionScript(VERSION)) =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageBinary("biome", script);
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
					{ cached: [{ tool: "biome", version: VERSION, files }] },
				);
				const exit = yield* Effect.exit(
					installBiome(biomeOf(), { host: LINUX, environment: {}, tempDirectory: CWD }).pipe(Effect.provide(installer)),
				);
				return { exit, downloads, staged };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("an entry that holds the binary is a hit and downloads nothing", () =>
		Effect.gen(function* () {
			const { exit, downloads, staged } = yield* seeded(["biome"]);
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(exit, Exit.succeed({ version: VERSION, source: "plan", binDir: staged.binDir }));
		}),
	);

	it.live("an entry without the binary is installed again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded([]);
			assert.deepStrictEqual(downloads, [biomeDownload(VERSION, LINUX).url]);
		}),
	);

	it.live("an entry whose binary reports another version fails at the probe", () =>
		Effect.gen(function* () {
			const { exit } = yield* seeded(["biome"], biomeVersionScript("2.3.13"));
			assert.include(setupErrorOf(exit).message, "reported version 2.3.13");
		}),
	);
});
