import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { ToolInstaller } from "@effected/github-actions";
import { ToolInstallerError } from "@effected/github-actions";
import { Cause, Effect, Exit, Option } from "effect";
import { SetupDownload } from "../../../src/contract/setup.js";
import { TOOL_CACHE_PREFIX, installDownload } from "../../../src/setup/download.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { installerFailed } from "../../../src/setup/reason.js";
import type { ProvisionCall, ProvisionFileCall } from "../../utils/runtimes.js";
import { recordingFileInstaller, recordingInstaller, seededToolCache } from "../../utils/runtimes.js";

const LINUX: Host = { platform: "linux", arch: "x64" };
const DARWIN: Host = { platform: "darwin", arch: "arm64" };

const URL = "https://github.com/rhysd/actionlint/releases/download/v1.7.9/actionlint_1.7.9_linux_amd64.tar.gz";

/** A download entry, the spec's `actionlint` with `fields` laid over it. */
const downloadOf = (fields: Partial<ConstructorParameters<typeof SetupDownload>[0]> = {}) =>
	new SetupDownload({
		kind: "download",
		name: "actionlint",
		version: "1.7.9",
		format: "tar",
		url: URL,
		binary: "actionlint",
		...fields,
	});

/** Where the recording installers say a tool is. */
const ANSWER = { directory: "/cache/entry", binDir: "/cache/entry/bin" } as const;

/** The error an `installDownload` exit failed with; fails the test when it did not fail with a tools `SetupError`. */
const setupErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "tools");
	return error;
};

/** Runs `installDownload` over a recording installer for the form the entry uses: the other form dies if it is called. */
const install = (tool: SetupDownload, options: { readonly host?: Host; readonly fail?: ToolInstallerError } = {}) =>
	Effect.gen(function* () {
		const archiveCalls: Array<ProvisionCall> = [];
		const fileCalls: Array<ProvisionFileCall> = [];
		const layer =
			tool.format === "file"
				? recordingFileInstaller(fileCalls, () => options.fail ?? ANSWER)
				: recordingInstaller(archiveCalls, () => options.fail ?? ANSWER);
		const exit = yield* Effect.exit(installDownload(tool, { host: options.host ?? LINUX }).pipe(Effect.provide(layer)));
		return { exit, archiveCalls, fileCalls };
	});

describe("installDownload: what the kit is asked for", () => {
	it("names the tool under a prefix of the action's own, so a plan's `node` is never the runtime's entry", () => {
		assert.strictEqual(TOOL_CACHE_PREFIX, "silk-tool-");
	});

	it.effect("a file is one provisionFile call with exactly the plan's values and the prefixed tool name", () =>
		Effect.gen(function* () {
			const { exit, fileCalls } = yield* install(
				downloadOf({ format: "file", url: "https://example.test/actionlint" }),
			);
			assert.deepStrictEqual(fileCalls, [
				{
					tool: "silk-tool-actionlint",
					version: "1.7.9",
					url: "https://example.test/actionlint",
					binary: "actionlint",
				},
			]);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: false }),
			);
		}),
	);

	it.effect("a tar is one provisionArchive call with the format, and no subdirectory the plan did not give", () =>
		Effect.gen(function* () {
			const { exit, archiveCalls } = yield* install(downloadOf());
			assert.deepStrictEqual(archiveCalls, [
				{ tool: "silk-tool-actionlint", version: "1.7.9", url: URL, format: "tar", binary: "actionlint" },
			]);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: false }),
			);
		}),
	);

	it.effect("a zip with a subdirectory passes both, as the plan wrote them", () =>
		Effect.gen(function* () {
			const { archiveCalls } = yield* install(
				downloadOf({ format: "zip", subdirectory: "pkg-1.7.9/bin", url: "https://example.test/a.zip" }),
			);
			assert.deepStrictEqual(archiveCalls, [
				{
					tool: "silk-tool-actionlint",
					version: "1.7.9",
					url: "https://example.test/a.zip",
					format: "zip",
					binary: "actionlint",
					subdirectory: "pkg-1.7.9/bin",
				},
			]);
		}),
	);

	it.effect("passes the sha256 to whichever form the entry uses, only when the plan gave one", () =>
		Effect.gen(function* () {
			const sha256 = "ab".repeat(32);
			const file = yield* install(downloadOf({ format: "file", sha256 }));
			assert.strictEqual(file.fileCalls[0]?.sha256, sha256);
			const archive = yield* install(downloadOf({ sha256 }));
			assert.strictEqual(archive.archiveCalls[0]?.sha256, sha256);
			// Absent means the key is not there at all: the kit reads a key that is present as a request for a check.
			const bareFile = yield* install(downloadOf({ format: "file" }));
			assert.isFalse("sha256" in (bareFile.fileCalls[0] ?? {}));
			const bareArchive = yield* install(downloadOf());
			assert.isFalse("sha256" in (bareArchive.archiveCalls[0] ?? {}));
			assert.isFalse("subdirectory" in (bareArchive.archiveCalls[0] ?? {}));
		}),
	);

	it.effect("with a sha256 the tool is still cached under the prefix and the plan's name alone, in either form", () =>
		Effect.gen(function* () {
			// The kit's record beside the entry does what a digest in the name used to: the name never holds it.
			const sha256 = "ab".repeat(32);
			const file = yield* install(downloadOf({ format: "file", sha256 }));
			assert.strictEqual(file.fileCalls[0]?.tool, "silk-tool-actionlint");
			const tar = yield* install(downloadOf({ sha256 }));
			assert.strictEqual(tar.archiveCalls[0]?.tool, "silk-tool-actionlint");
			const zip = yield* install(downloadOf({ format: "zip", subdirectory: "pkg/bin", sha256 }));
			assert.strictEqual(zip.archiveCalls[0]?.tool, "silk-tool-actionlint");
			const bare = yield* install(downloadOf({ format: "file" }));
			assert.strictEqual(bare.fileCalls[0]?.tool, "silk-tool-actionlint");
			// Nothing spells a digest into any call but the key the kit reads it from.
			for (const calls of [file.fileCalls, tar.archiveCalls, zip.archiveCalls]) {
				assert.notInclude(JSON.stringify(calls[0]?.tool), "+");
				assert.notInclude(JSON.stringify(calls[0]?.tool), sha256);
			}
		}),
	);

	it.effect("answers the kit's verified and nothing else: true for a checked answer, false for an unchecked one", () =>
		Effect.gen(function* () {
			const sha256 = "ab".repeat(32);
			const run = (tool: SetupDownload, verified: boolean) =>
				Effect.gen(function* () {
					const layer =
						tool.format === "file"
							? recordingFileInstaller([], () => ({ ...ANSWER, verified }))
							: recordingInstaller([], () => ({ ...ANSWER, verified }));
					return yield* Effect.exit(installDownload(tool, { host: LINUX }).pipe(Effect.provide(layer)));
				});
			for (const format of ["file", "tar"] as const) {
				// The plan's digest does not decide it: the kit's answer does, either way round.
				const checked = yield* run(downloadOf({ format, sha256 }), true);
				assert.deepStrictEqual(
					checked,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: true }),
				);
				const unchecked = yield* run(downloadOf({ format, sha256 }), false);
				assert.deepStrictEqual(
					unchecked,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: false }),
				);
				const free = yield* run(downloadOf({ format }), true);
				assert.deepStrictEqual(
					free,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: true }),
				);
			}
		}),
	);

	it.effect("a fresh install under a digest answers verified, one under none does not", () =>
		Effect.gen(function* () {
			// What the recorders answer for a fresh install, as the kit does: the call's digest was checked.
			const sha256 = "ab".repeat(32);
			for (const format of ["file", "tar"] as const) {
				const withDigest = yield* install(downloadOf({ format, sha256 }));
				assert.deepStrictEqual(
					withDigest.exit,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: true }),
				);
				const without = yield* install(downloadOf({ format }));
				assert.deepStrictEqual(
					without.exit,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: ANSWER.binDir, verified: false }),
				);
			}
		}),
	);

	it.effect("answers the directory the installer answered, whatever the host", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(downloadOf({ version: "2.0.0-rc.1" }), { host: DARWIN });
			assert.deepStrictEqual(
				exit,
				Exit.succeed({ name: "actionlint", version: "2.0.0-rc.1", binDir: ANSWER.binDir, verified: false }),
			);
		}),
	);
});

describe("installDownload: a failed provision", () => {
	/** One failure of each kind the kit can answer a download with. */
	const errors: ReadonlyArray<readonly [string, ToolInstallerError]> = [
		[
			"downloadFailed",
			new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/a.tar.gz", status: 404 }),
		],
		[
			"extractFailed",
			new ToolInstallerError({
				reason: "extractFailed",
				subject: "https://example.test/a.tar.gz",
				stderr: "SECRET-STDERR",
			}),
		],
		["cacheFailed", new ToolInstallerError({ reason: "cacheFailed", subject: "silk-tool-actionlint" })],
		[
			"integrityMismatch",
			new ToolInstallerError({
				reason: "integrityMismatch",
				subject: "https://example.test/a.tar.gz",
				expected: "a".repeat(64),
				actual: "b".repeat(64),
			}),
		],
		[
			"integrityUnverifiable",
			new ToolInstallerError({
				reason: "integrityUnverifiable",
				subject: "https://example.test/a.tar.gz",
				expected: "a".repeat(64),
			}),
		],
		[
			"layoutUnexpected",
			new ToolInstallerError({
				reason: "layoutUnexpected",
				subject: "https://example.test/a.tar.gz",
				binary: "actionlint",
				subdirectory: "bin",
			}),
		],
		["placeFailed", new ToolInstallerError({ reason: "placeFailed", subject: "/home/runner/.local/share/x" })],
	];

	for (const [reason, error] of errors) {
		it.effect(`${reason} becomes the one sentence the installer failures share, with the plan's name and version`, () =>
			Effect.gen(function* () {
				for (const tool of [downloadOf(), downloadOf({ format: "file" })]) {
					const { exit } = yield* install(tool, { fail: error });
					const message = setupErrorOf(exit).message;
					assert.strictEqual(message, installerFailed("actionlint", "1.7.9", LINUX, error));
					assert.include(message, "Cannot install actionlint 1.7.9 on linux x64: the installer failed (");
					assert.include(message, `(${reason}:`);
					assert.notInclude(message, "SECRET-STDERR");
				}
			}),
		);
	}

	it.effect("names the host it ran on", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(downloadOf(), { host: DARWIN, fail: errors[0]?.[1] as ToolInstallerError });
			assert.include(setupErrorOf(exit).message, "on darwin arm64");
		}),
	);

	it.effect("holds the address only as the kit's line prints it: no userinfo, no query, no fragment", () =>
		Effect.gen(function* () {
			// The plan's own address cannot hold a user (the contract refuses it), so the line's redaction is the kit's, as shown here.
			const address = "https://user:PASSWORD@example.test/a.tar.gz?X-Amz-Signature=SECRET-SIG#SECRET-FRAGMENT";
			const kit = new ToolInstallerError({ reason: "downloadFailed", subject: address, status: 403 });
			const { exit } = yield* install(downloadOf(), { fail: kit });
			const message = setupErrorOf(exit).message;
			assert.include(message, '"https://example.test/a.tar.gz" (HTTP 403)');
			for (const hidden of ["user", "PASSWORD", "SECRET-SIG", "SECRET-FRAGMENT", "X-Amz"]) {
				assert.notInclude(message, hidden);
			}
		}),
	);

	it.effect("a message of ours that is not the kit's line never quotes the address", () =>
		Effect.gen(function* () {
			// The error names a tool, not an address: whatever the plan's address was, nothing of it can be in the message.
			const kit = new ToolInstallerError({ reason: "cacheFailed", subject: "silk-tool-actionlint" });
			const { exit } = yield* install(downloadOf({ url: "https://example.test/SECRET-PATH?token=SECRET-TOKEN" }), {
				fail: kit,
			});
			const message = setupErrorOf(exit).message;
			assert.notInclude(message, "SECRET-PATH");
			assert.notInclude(message, "SECRET-TOKEN");
			assert.notInclude(message, "example.test");
		}),
	);
});

describe("installDownload: the tool cache", () => {
	/**
	 * Runs `installDownload` over the kit's double on a real temp root seeded with `entries`, recording what is
	 * downloaded: a seeded entry that holds the binary is a hit, any other call takes the install path.
	 */
	const seeded = (
		tool: SetupDownload,
		entries: ReadonlyArray<{
			readonly tool: string;
			readonly version: string;
			readonly files: Readonly<Record<string, string>>;
			/** The digest the entry's integrity record holds: what the install that wrote it checked. Absent is no record. */
			readonly sha256?: string;
		}>,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const downloads: Array<string> = [];
				const cache = yield* seededToolCache(entries, {
					download: (url) =>
						Effect.sync(() => {
							downloads.push(url);
							return "/downloaded";
						}),
				});
				const exit = yield* Effect.exit(installDownload(tool, { host: LINUX }).pipe(Effect.provide(cache.layer)));
				return { exit, downloads, directory: cache.directory };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("an entry that holds the binary is a hit: nothing is downloaded and no version is probed", () =>
		Effect.gen(function* () {
			// The binary is a file the kit counts and nothing runs it: a download never has a version check.
			const { exit, downloads, directory } = yield* seeded(downloadOf({ format: "file" }), [
				{ tool: "silk-tool-actionlint", version: "1.7.9", files: { actionlint: "not even a program" } },
			]);
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({
					name: "actionlint",
					version: "1.7.9",
					binDir: directory("silk-tool-actionlint", "1.7.9"),
					verified: false,
				}),
			);
		}),
	);

	it.live("an archive entry with a subdirectory is a hit: the wrapper is stripped and the rest is the directory", () =>
		Effect.gen(function* () {
			// The first segment of `subdirectory` is the archive's wrapper, whose contents are the entry: `bin` is under it.
			const { exit, downloads, directory } = yield* seeded(downloadOf({ subdirectory: "pkg-1.7.9/bin" }), [
				{ tool: "silk-tool-actionlint", version: "1.7.9", files: { "bin/actionlint": "x" } },
			]);
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({
					name: "actionlint",
					version: "1.7.9",
					binDir: `${directory("silk-tool-actionlint", "1.7.9")}/bin`,
					verified: false,
				}),
			);
		}),
	);

	it.live("an archive entry whose subdirectory is its wrapper alone has the entry itself as its directory", () =>
		Effect.gen(function* () {
			const { exit, downloads, directory } = yield* seeded(downloadOf({ subdirectory: "actionlint_1.7.9" }), [
				{ tool: "silk-tool-actionlint", version: "1.7.9", files: { actionlint: "x" } },
			]);
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({
					name: "actionlint",
					version: "1.7.9",
					binDir: directory("silk-tool-actionlint", "1.7.9"),
					verified: false,
				}),
			);
		}),
	);

	const DIGEST = "ab".repeat(32);
	const OTHER_DIGEST = "cd".repeat(32);

	const ENTRY = "silk-tool-actionlint";
	const FILE_URL = "https://example.test/actionlint";
	const withDigest = downloadOf({ format: "file", url: FILE_URL, sha256: DIGEST });

	it.live(
		"with a digest, an entry with no record is not a hit: it is downloaded again, checked, and ends verified",
		() =>
			Effect.gen(function* () {
				// An earlier job's entry for the same name and version with no digest: nothing says it was ever checked.
				const { exit, downloads, directory } = yield* seeded(withDigest, [
					{ tool: ENTRY, version: "1.7.9", files: { actionlint: "an earlier job's binary" } },
				]);
				assert.deepStrictEqual(downloads, [FILE_URL]);
				assert.deepStrictEqual(
					exit,
					Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: directory(ENTRY, "1.7.9"), verified: true }),
				);
			}),
	);

	it.live("with a digest, an entry whose record holds it is a hit: nothing is downloaded and it is verified", () =>
		Effect.gen(function* () {
			const { exit, downloads, directory } = yield* seeded(withDigest, [
				{ tool: ENTRY, version: "1.7.9", files: { actionlint: "checked at install" }, sha256: DIGEST },
			]);
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(
				exit,
				Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: directory(ENTRY, "1.7.9"), verified: true }),
			);
		}),
	);

	it.live("with a digest, an entry whose record holds another digest is not a hit", () =>
		Effect.gen(function* () {
			const { exit, downloads } = yield* seeded(withDigest, [
				{ tool: ENTRY, version: "1.7.9", files: { actionlint: "x" }, sha256: OTHER_DIGEST },
			]);
			assert.deepStrictEqual(downloads, [FILE_URL]);
			assert.isTrue(Exit.isSuccess(exit));
			if (Exit.isSuccess(exit)) assert.isTrue(exit.value.verified);
		}),
	);

	it.live("with a digest, the entry's own digest name is gone: an entry under it is not found", () =>
		Effect.gen(function* () {
			// The old stand-in. The tool is cached under the plain name now, so an entry under a digest's name is nobody's.
			const { downloads } = yield* seeded(withDigest, [
				{ tool: `${ENTRY}+${DIGEST}`, version: "1.7.9", files: { actionlint: "x" }, sha256: DIGEST },
			]);
			assert.deepStrictEqual(downloads, [FILE_URL]);
		}),
	);

	it.live(
		"with a digest, an archive entry whose record holds it is a hit, the wrapper stripped as for any archive",
		() =>
			Effect.gen(function* () {
				const { exit, downloads, directory } = yield* seeded(
					downloadOf({ subdirectory: "pkg-1.7.9/bin", sha256: DIGEST }),
					[{ tool: ENTRY, version: "1.7.9", files: { "bin/actionlint": "x" }, sha256: DIGEST }],
				);
				assert.deepStrictEqual(downloads, []);
				assert.deepStrictEqual(
					exit,
					Exit.succeed({
						name: "actionlint",
						version: "1.7.9",
						binDir: `${directory(ENTRY, "1.7.9")}/bin`,
						verified: true,
					}),
				);
			}),
	);

	it.live("with a digest, an archive entry with no record is downloaded again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded(downloadOf({ subdirectory: "pkg-1.7.9/bin", sha256: DIGEST }), [
				{ tool: ENTRY, version: "1.7.9", files: { "bin/actionlint": "x" } },
			]);
			assert.deepStrictEqual(downloads, [
				"https://github.com/rhysd/actionlint/releases/download/v1.7.9/actionlint_1.7.9_linux_amd64.tar.gz",
			]);
		}),
	);

	it.live(
		"with no digest, an entry under the name is used as it is, whatever its record holds, and is not verified",
		() =>
			Effect.gen(function* () {
				const bare = downloadOf({ format: "file", url: FILE_URL });
				for (const sha256 of [undefined, DIGEST]) {
					const { exit, downloads, directory } = yield* seeded(bare, [
						{ tool: ENTRY, version: "1.7.9", files: { actionlint: "x" }, ...(sha256 === undefined ? {} : { sha256 }) },
					]);
					assert.deepStrictEqual(downloads, []);
					assert.deepStrictEqual(
						exit,
						Exit.succeed({ name: "actionlint", version: "1.7.9", binDir: directory(ENTRY, "1.7.9"), verified: false }),
					);
				}
			}),
	);

	it.live(
		"a binary named for the kit's record file fails the install before any download, as the installer's sentence",
		() =>
			Effect.gen(function* () {
				// The kit refuses it, so no rule of ours is needed: the plan sees the one sentence every installer failure has.
				for (const binary of [".effected-integrity.json", ".EFFECTED-Integrity.JSON"]) {
					for (const format of ["file", "tar"] as const) {
						const { exit, downloads } = yield* seeded(
							downloadOf({ format, binary, url: FILE_URL, sha256: DIGEST }),
							[],
						);
						assert.deepStrictEqual(downloads, [], `${format} ${binary}`);
						const message = setupErrorOf(exit).message;
						assert.include(
							message,
							"Cannot install actionlint 1.7.9 on linux x64: the installer failed (layoutUnexpected:",
						);
					}
				}
			}),
	);

	it.live("an entry without the binary is installed again", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded(downloadOf({ format: "file", url: "https://example.test/actionlint" }), [
				{ tool: "silk-tool-actionlint", version: "1.7.9", files: {} },
			]);
			assert.deepStrictEqual(downloads, ["https://example.test/actionlint"]);
		}),
	);

	it.live("an entry of another version is not the one asked for", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded(downloadOf({ format: "file", url: "https://example.test/actionlint" }), [
				{ tool: "silk-tool-actionlint", version: "1.7.8", files: { actionlint: "x" } },
			]);
			assert.deepStrictEqual(downloads, ["https://example.test/actionlint"]);
		}),
	);

	it.live("a runtime's entry of the same name and version is not a hit: the cache name has a prefix", () =>
		Effect.gen(function* () {
			const { downloads } = yield* seeded(
				downloadOf({
					name: "node",
					version: "22.11.0",
					binary: "node",
					format: "file",
					url: "https://example.test/node",
				}),
				[{ tool: "node", version: "22.11.0", files: { node: "the runtime's own" } }],
			);
			assert.deepStrictEqual(downloads, ["https://example.test/node"]);
		}),
	);
});

// What it needs, at compile time: a download has no version probe, so its requirement is the tool installer and nothing
// else (no spawner, no environment). Widening it makes `true` unassignable and `pnpm types:check` fail; there is no
// runtime assertion because one would pass where this does not.
type RequirementsOfEffect<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : A) : B;
export const _installDownloadNeedsTheToolInstallerAlone: MutuallyAssignable<
	RequirementsOfEffect<ReturnType<typeof installDownload>>,
	ToolInstaller
> = true;
