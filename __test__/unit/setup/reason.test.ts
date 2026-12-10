import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import { Effect, Exit, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Host } from "../../../src/setup/host.js";
import { installerFailed } from "../../../src/setup/reason.js";

const LINUX: Host = { platform: "linux", arch: "x64" };

/** What a failed provision says for `error`: the sentence every component uses. */
const said = (error: ToolInstallerError): string => installerFailed("tool", "1.2.3", LINUX, error);

describe("installerFailed: the kit's own line is the tail", () => {
	it("is the sentence, the host and the line `ToolInstaller.show` makes for the error", () => {
		const error = new ToolInstallerError({ reason: "downloadFailed", subject: "https://host.test/a.tgz", status: 404 });
		assert.strictEqual(
			said(error),
			`Cannot install tool 1.2.3 on linux x64: the installer failed (${ToolInstaller.show(error)}).`,
		);
		assert.strictEqual(
			said(error),
			'Cannot install tool 1.2.3 on linux x64: the installer failed (downloadFailed: "https://host.test/a.tgz" (HTTP 404)).',
		);
	});

	it("keeps the address's host and path, and drops its userinfo, query and fragment", () => {
		const message = said(
			new ToolInstallerError({
				reason: "downloadFailed",
				subject: "https://user:PASSWORD@host.test/a.tgz?X-Amz-Signature=SECRET-SIG#SECRET-FRAGMENT",
				status: 403,
			}),
		);
		assert.include(message, '"https://host.test/a.tgz" (HTTP 403)');
		for (const hidden of ["user", "PASSWORD", "SECRET-SIG", "SECRET-FRAGMENT", "X-Amz"]) {
			assert.notInclude(message, hidden);
		}
	});

	it("never holds the stderr an extraction tool wrote or the cause", () => {
		const message = said(
			new ToolInstallerError({
				reason: "extractFailed",
				subject: "/runner/_temp/archive.tgz",
				stderr: "SECRET-STDERR tar: this is not gzip",
				cause: new Error("SECRET-CAUSE"),
			}),
		);
		assert.include(message, '(extractFailed: "/runner/_temp/archive.tgz")');
		for (const hidden of ["SECRET-STDERR", "gzip", "SECRET-CAUSE"]) {
			assert.notInclude(message, hidden);
		}
	});

	it("is one visible line: a line break, a workflow command and an invisible character are spelled out", () => {
		const message = said(
			new ToolInstallerError({
				reason: "cacheFailed",
				subject: "/runner/tool\n::error::injected\u202e\u200b\r\n##[warning]more",
			}),
		);
		for (const raw of ["\n", "\r", "\u202e", "\u200b"]) {
			assert.notInclude(message, raw);
		}
		// A runner reads a command only at the start of a line, and a break is spelled `\\n`, so this is one line that
		// starts with the sentence; the `##[` that opens the other command syntax is spelled out too.
		assert.isTrue(message.startsWith("Cannot install tool"));
		assert.notInclude(message, "##[");
		assert.include(message, "\\n::error::injected\\u202e\\u200b\\r\\n");
	});

	it("says what an integrity failure expected and measured, as the plain digests", () => {
		const message = said(
			new ToolInstallerError({
				reason: "integrityMismatch",
				subject: "https://host.test/a.tgz",
				expected: "a".repeat(64),
				actual: "b".repeat(64),
			}),
		);
		assert.include(message, `expected sha256 ${"a".repeat(64)}, got ${"b".repeat(64)}`);
	});
});

/** A tarball with one wrapper directory that holds no `fake-bin`: the layout a binary asked for is missing from. */
const archiveWithoutBinary = (): Buffer => {
	const root = mkdtempSync(join(tmpdir(), "silk-layout-"));
	try {
		mkdirSync(join(root, "src", "wrapper", "bin"), { recursive: true });
		writeFileSync(join(root, "src", "wrapper", "bin", "something-else"), "#!/bin/sh\n");
		const archive = join(root, "layout.tgz");
		execFileSync("tar", ["-czf", archive, "-C", join(root, "src"), "wrapper"]);
		return readFileSync(archive);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
};

describe("installerFailed over the kit's real ToolInstaller", () => {
	/** A loopback server that serves the archive at `/ok.tgz` and nothing else; closed with the scope. */
	const server = Effect.acquireRelease(
		Effect.promise(
			() =>
				new Promise<{ readonly origin: string; readonly close: () => Promise<void> }>((resolve) => {
					const bytes = archiveWithoutBinary();
					const listening = createServer((request, response) => {
						if (request.url === "/ok.tgz") {
							response.writeHead(200, { "content-type": "application/gzip" });
							response.end(bytes);
							return;
						}
						response.writeHead(404);
						response.end("no such thing SECRET-BODY");
					});
					listening.listen(0, "127.0.0.1", () => {
						const { port } = listening.address() as AddressInfo;
						resolve({
							origin: `http://127.0.0.1:${port}`,
							close: () => new Promise((done) => listening.close(() => done())),
						});
					});
				}),
		),
		({ close }) => Effect.promise(close),
	);

	/** Runs `provision` against the real installer, over a tool cache and temp directory of its own (`root`, removed after). */
	const provisioned = <A, E>(
		provision: (installer: ToolInstaller["Service"], origin: string, root: string) => Effect.Effect<A, E>,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const { origin } = yield* server;
				const root = mkdtempSync(join(tmpdir(), "silk-real-installer-"));
				yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(root, { recursive: true, force: true })));
				const layer = ToolInstaller.layer.pipe(
					Layer.provide(
						Layer.mergeAll(
							ActionEnvironment.layerFrom({
								RUNNER_TOOL_CACHE: join(root, "toolcache"),
								RUNNER_TEMP: join(root, "temp"),
								RUNNER_OS: "Linux",
								RUNNER_ARCH: "X64",
							}),
							FetchHttpClient.layer,
						),
					),
					Layer.provide(NodeServices.layer),
				);
				return yield* Effect.exit(
					Effect.gen(function* () {
						const installer = yield* ToolInstaller;
						return yield* provision(installer, origin, root);
					}).pipe(Effect.provide(layer)),
				);
			}),
		);

	const errorOf = (exit: Exit.Exit<unknown, ToolInstallerError>): ToolInstallerError => {
		assert.isTrue(Exit.isFailure(exit), "expected the real installer to fail");
		if (!Exit.isFailure(exit)) throw new Error("unreachable");
		const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
		assert.instanceOf(failure?.error, ToolInstallerError);
		if (!(failure?.error instanceof ToolInstallerError)) throw new Error("unreachable");
		return failure.error;
	};

	// The evidence round 7 asked for: a `layoutUnexpected` raised by the real installer, not a constructed error.
	it.live("a layoutUnexpected the real installer raises: the archive holds no binary at the path asked for", () =>
		Effect.gen(function* () {
			const exit = yield* provisioned((installer, origin) =>
				installer.provisionArchive({
					tool: "fake",
					version: "1.0.0",
					url: `${origin}/ok.tgz`,
					format: "tar",
					binary: "fake-bin",
					subdirectory: "wrapper/bin",
				}),
			);
			const error = errorOf(exit);
			assert.strictEqual(error.reason, "layoutUnexpected");
			const message = said(error);
			// The line the log carries, for the record: reason, the address, then the binary and the subdirectory the layout
			// was checked for (round 8: the kit's error carries both and `show` names them).
			assert.match(
				message,
				/^Cannot install tool 1\.2\.3 on linux x64: the installer failed \(layoutUnexpected: "http:\/\/127\.0\.0\.1:\d+\/ok\.tgz": binary "fake-bin" in subdirectory "wrapper\/bin"\)\.$/,
			);
			assert.include(message, ToolInstaller.show(error));
			assert.notInclude(message, "\n");
		}),
	);

	// Round 9: a library names a file it must hold (`requires`) instead of a binary, so a release without it is a
	// `layoutUnexpected` that says which file, and nothing is made executable.
	it.live("a layoutUnexpected for a required file the real installer raises: the archive holds no load.bash", () =>
		Effect.gen(function* () {
			const exit = yield* provisioned((installer, origin) =>
				installer.provisionArchive({
					tool: "fake-lib",
					version: "1.0.0",
					url: `${origin}/ok.tgz`,
					format: "tar",
					subdirectory: "wrapper",
					requires: ["load.bash"],
				}),
			);
			const error = errorOf(exit);
			assert.strictEqual(error.reason, "layoutUnexpected");
			const message = said(error);
			assert.match(
				message,
				/^Cannot install tool 1\.2\.3 on linux x64: the installer failed \(layoutUnexpected: "http:\/\/127\.0\.0\.1:\d+\/ok\.tgz": required file "load\.bash"\)\.$/,
			);
			assert.include(message, ToolInstaller.show(error));
		}),
	);

	it.live("a placeFailed the real installer raises: the line names the target and nothing the file system said", () =>
		Effect.gen(function* () {
			// The target is under the run's own scoped directory, which is removed after: nothing is left in the temp directory.
			let target = "";
			const exit = yield* provisioned((installer, _origin, root) => {
				target = join(root, "share", "bats-support");
				return installer.place(join(root, "no-such-entry"), target);
			});
			const error = errorOf(exit);
			assert.strictEqual(error.reason, "placeFailed");
			assert.strictEqual(
				said(error),
				`Cannot install tool 1.2.3 on linux x64: the installer failed (placeFailed: "${target}").`,
			);
		}),
	);

	it.live("a downloadFailed the real installer raises: the status is in the line and the body is not", () =>
		Effect.gen(function* () {
			const exit = yield* provisioned((installer, origin) =>
				installer.provisionArchive({
					tool: "fake",
					version: "1.0.0",
					url: `${origin}/missing.tgz`,
					format: "tar",
					binary: "fake-bin",
				}),
			);
			const error = errorOf(exit);
			assert.strictEqual(error.reason, "downloadFailed");
			const message = said(error);
			assert.match(
				message,
				/^Cannot install tool 1\.2\.3 on linux x64: the installer failed \(downloadFailed: "http:\/\/127\.0\.0\.1:\d+\/missing\.tgz" \(HTTP 404\)\)\.$/,
			);
			assert.notInclude(message, "SECRET-BODY");
		}),
	);
});
