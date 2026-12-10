import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ToolInstaller, ToolInstallerError } from "@effected/github-actions";
import { RuntimeDistribution } from "@effected/runtimes/distribution";
import { Cause, Duration, Effect, Exit, Fiber, FileSystem, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { SetupRuntime } from "../../../src/contract/setup.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { ProbeLimits } from "../../../src/setup/probe.js";
import { installRuntime } from "../../../src/setup/runtimes.js";
import type { ProvisionCall } from "../../utils/runtimes.js";
import {
	printing,
	printingRaw,
	recordingInstaller,
	seededToolCache,
	stageRuntime,
	versionLines,
	versionScript,
} from "../../utils/runtimes.js";

const LINUX: Host = { platform: "linux", arch: "x64" };

/** A directory that exists, for a probe that does not care where it runs. */
const CWD = tmpdir();
const MAC: Host = { platform: "darwin", arch: "arm64" };

const VERSIONS = { node: "26.14.0", bun: "1.4.5", deno: "2.9.9" } as const;

const runtimeOf = (name: keyof typeof VERSIONS, version: string = VERSIONS[name]) =>
	new SetupRuntime({ name, version });

/** The error an `installRuntime` run failed with; fails the test when it did not fail with a `SetupError`. */
const setupErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "runtimes");
	return error;
};

/** Runs `installRuntime` over a recording installer that answers the runtime the call is for. */
const install = (
	runtime: SetupRuntime,
	host: Host,
	options: {
		readonly script?: string;
		readonly environment?: Readonly<Record<string, string>>;
		readonly limits?: ProbeLimits;
	} = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const staged = yield* stageRuntime(runtime.name, options.script ?? versionScript(runtime.name, runtime.version));
			const calls: Array<ProvisionCall> = [];
			const exit = yield* Effect.exit(
				installRuntime(runtime, host, options.environment ?? {}, CWD, options.limits).pipe(
					Effect.provide(recordingInstaller(calls, () => staged)),
				),
			);
			return { exit, calls, staged };
		}),
	).pipe(Effect.provide(NodeServices.layer));

describe("installRuntime: what is provisioned", () => {
	for (const host of [LINUX, MAC]) {
		for (const name of ["node", "bun", "deno"] as const) {
			it.live(
				`${name} on ${host.platform}/${host.arch}: the distribution's own url, format, binary and subdirectory`,
				() =>
					Effect.gen(function* () {
						const runtime = runtimeOf(name);
						const { exit, calls, staged } = yield* install(runtime, host);
						const distribution = Result.getOrThrow(
							RuntimeDistribution.resolveResult(name, { version: runtime.version, os: host.platform, arch: host.arch }),
						);
						assert.deepStrictEqual(calls, [
							{
								tool: name,
								version: runtime.version,
								url: distribution.url,
								format: distribution.format,
								binary: distribution.binary,
								...(distribution.subdirectory === undefined ? {} : { subdirectory: distribution.subdirectory }),
							},
						]);
						// Deno's archive is flat: the key is absent, not `undefined`.
						assert.strictEqual("subdirectory" in (calls[0] ?? {}), name !== "deno");
						assert.deepStrictEqual(exit, Exit.succeed({ name, version: runtime.version, binDir: staged.binDir }));
					}),
			);
		}
	}

	it.live("the two hosts resolve to different archives", () =>
		Effect.gen(function* () {
			const linux = yield* install(runtimeOf("node"), LINUX);
			const mac = yield* install(runtimeOf("node"), MAC);
			assert.notStrictEqual(linux.calls[0]?.url, mac.calls[0]?.url);
		}),
	);
});

describe("installRuntime: a distribution that cannot be resolved", () => {
	for (const [name, runtime, host, says] of [
		["a version below the kit's minimum", runtimeOf("node", "15.0.0"), LINUX, "version is not supported"],
		["a prerelease the publisher does not carry", runtimeOf("node", "26.14.0-rc.1"), LINUX, "version is not supported"],
		// Does not decode as a plan any more (a leading zero is refused there); the class is built with its checks off.
		[
			"a version that is not a valid semantic version",
			new SetupRuntime({ name: "node", version: "01.2.3" }, { disableChecks: true }),
			LINUX,
			"version is not valid",
		],
		[
			"a host the runtime has no build for at that version",
			runtimeOf("node", "27.0.0"),
			{ platform: "darwin", arch: "x64" } as const,
			"host is not supported",
		],
	] as const) {
		it.live(`${name} fails before anything is provisioned, naming the runtime, the version and the host`, () =>
			Effect.gen(function* () {
				const { exit, calls } = yield* install(runtime, host);
				const error = setupErrorOf(exit);
				assert.deepStrictEqual(calls, []);
				assert.include(error.message, says);
				assert.include(error.message, runtime.name);
				assert.include(error.message, runtime.version);
				assert.include(error.message, `${host.platform} ${host.arch}`);
			}),
		);
	}

	it.live("a version problem does not blame the host and a host problem does not blame the version", () =>
		Effect.gen(function* () {
			const version = setupErrorOf((yield* install(runtimeOf("node", "15.0.0"), LINUX)).exit);
			const hostile = setupErrorOf(
				(yield* install(runtimeOf("node", "27.0.0"), { platform: "darwin", arch: "x64" })).exit,
			);
			assert.notInclude(version.message, "host is not supported");
			assert.notInclude(hostile.message, "version is not supported");
		}),
	);
});

describe("installRuntime: the installer fails", () => {
	for (const reason of [
		"downloadFailed",
		"extractFailed",
		"cacheFailed",
		"integrityMismatch",
		"integrityUnverifiable",
		"layoutUnexpected",
	] as const) {
		it.live(
			`${reason} becomes a SetupError naming the runtime, the version, the host and the reason, and nothing else`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const failure = new ToolInstallerError({
							reason,
							status: 503,
							expected: "EXPECTED-DIGEST",
							actual: "ACTUAL-DIGEST",
							subject: "https://user:SECRET-USERINFO@example.test/archive?token=SECRET-QUERY",
							stderr: "SECRET-STDERR tar: this is not gzip",
							cause: new Error("SECRET-CAUSE"),
						});
						const exit = yield* Effect.exit(
							installRuntime(runtimeOf("bun"), LINUX, {}, CWD).pipe(
								Effect.provide(recordingInstaller([], () => failure)),
							),
						);
						const error = setupErrorOf(exit);
						assert.include(error.message, "bun");
						assert.include(error.message, VERSIONS.bun);
						assert.include(error.message, "linux x64");
						// The tail is the kit's own line for the error, and nothing else the error holds.
						assert.include(error.message, `(${ToolInstaller.show(failure)}).`);
						assert.include(error.message, `(${reason}: "https://example.test/archive"`);
						for (const secret of ["SECRET", "user:", "gzip"]) {
							assert.notInclude(error.message, secret);
						}
						assert.isUndefined(error.cause);
					}),
				).pipe(Effect.provide(NodeServices.layer)),
		);
	}
});

describe("installRuntime: the cache", () => {
	/**
	 * `installRuntime` for node over the kit's on-disk tool-cache double, seeded with one entry that holds `files`
	 * (a listed path is an empty file, a record maps it to its contents), recording what is downloaded. What an
	 * install leaves is declared in `installs`: the script that answers `--version`, at the path the call checks.
	 */
	const seeded = (files: ReadonlyArray<string> | Readonly<Record<string, string>>) =>
		Effect.scoped(
			Effect.gen(function* () {
				const downloads: Array<string> = [];
				const script = versionScript("node", VERSIONS.node);
				const cache = yield* seededToolCache(
					[{ tool: "node", version: VERSIONS.node, files }],
					{
						download: (url) =>
							Effect.sync(() => {
								downloads.push(url);
								return "/downloaded";
							}),
					},
					[{ tool: "node", version: VERSIONS.node, files: { "bin/node": script } }],
				);
				const exit = yield* Effect.exit(
					installRuntime(runtimeOf("node"), LINUX, {}, CWD).pipe(Effect.provide(cache.layer)),
				);
				return { exit, downloads, entry: cache.directory("node", VERSIONS.node) };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live("a tool-cache entry without the binary is installed again, then probed", () =>
		Effect.gen(function* () {
			const { exit, downloads, entry } = yield* seeded([]);
			const distribution = Result.getOrThrow(
				RuntimeDistribution.resolveResult("node", { version: VERSIONS.node, os: "linux", arch: "x64" }),
			);
			assert.deepStrictEqual(downloads, [distribution.url]);
			// The binary that was probed is the one the install left, at the path the call checks.
			assert.deepStrictEqual(exit, Exit.succeed({ name: "node", version: VERSIONS.node, binDir: `${entry}/bin` }));
		}),
	);

	it.live("control: an entry that holds the binary is a hit and downloads nothing", () =>
		Effect.gen(function* () {
			const { exit, downloads, entry } = yield* seeded({ "bin/node": versionScript("node", VERSIONS.node) });
			assert.deepStrictEqual(downloads, []);
			assert.deepStrictEqual(exit, Exit.succeed({ name: "node", version: VERSIONS.node, binDir: `${entry}/bin` }));
		}),
	);

	it.live("an install that leaves no declared binary leaves an empty file, which is no runtime, and setup fails", () =>
		Effect.scoped(
			Effect.gen(function* () {
				// The double's changed behaviour: an install nothing declared records an empty file at each checked path.
				const cache = yield* seededToolCache([{ tool: "node", version: VERSIONS.node, files: [] }], {
					download: () => Effect.succeed("/downloaded"),
				});
				const exit = yield* Effect.exit(
					installRuntime(runtimeOf("node"), LINUX, {}, CWD).pipe(Effect.provide(cache.layer)),
				);
				// An empty file with the executable bit is not a program, and what happens to it depends on the host.
				// macOS refuses the spawn. On Linux the C library hands the file to `sh`, which exits 0 having printed
				// nothing. Either way the probe fails setup, with one of its two fixed sentences.
				assert.match(
					setupErrorOf(exit).message,
					/^The installed node .+ (could not be run to check its version|reported a version that could not be read)\.$/,
				);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installRuntime: the version probe", () => {
	for (const name of ["node", "bun", "deno"] as const) {
		it.live(`${name}: its own --version shape is the version asked for`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(runtimeOf(name), LINUX);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			}),
		);
	}

	it.live("deno: only the first line is read, and the rest of its report is allowed", () =>
		Effect.gen(function* () {
			assert.isAbove(versionLines("deno", VERSIONS.deno).length, 1);
			const { exit } = yield* install(runtimeOf("deno"), LINUX, {
				script: printing(`deno ${VERSIONS.deno}`, "anything", "else"),
			});
			assert.isTrue(Exit.isSuccess(exit));
		}),
	);

	for (const [name, runtime, printed] of [
		["node, without the v", runtimeOf("node"), VERSIONS.node],
		["bun, with a v", runtimeOf("bun"), `v${VERSIONS.bun}`],
		["deno, without its name", runtimeOf("deno"), VERSIONS.deno],
		["node, with a second line", runtimeOf("node"), `v${VERSIONS.node}\nextra`],
	] as const) {
		it.live(`${name}, is not the shape the runtime prints`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(runtime, LINUX, { script: printingRaw(printed) });
				const error = setupErrorOf(exit);
				assert.include(error.message, "could not be read");
			}),
		);
	}

	it.live("a probe that prints another version fails and names it", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(runtimeOf("node", "24.11.0"), LINUX, { script: printing("v24.10.0") });
			const error = setupErrorOf(exit);
			assert.include(error.message, "24.10.0");
			assert.include(error.message, "24.11.0");
			assert.include(error.message, "node");
		}),
	);

	for (const [name, text] of [
		["a version followed by a command", "v24.11.0; rm -rf /"],
		["2 KiB of text", "x".repeat(2048)],
		["a workflow command", "::error::SECRET-OUTPUT"],
		["a version with a build suffix", "v24.11.0+SECRET-OUTPUT"],
	] as const) {
		it.live(`${name}: fails, and the message carries none of it`, () =>
			Effect.gen(function* () {
				const { exit } = yield* install(runtimeOf("node", "24.11.0"), LINUX, { script: printing(text) });
				const error = setupErrorOf(exit);
				assert.include(error.message, "could not be read");
				assert.notInclude(error.message, text.slice(0, 12));
				assert.notInclude(error.message, "rm -rf");
				assert.notInclude(error.message, "SECRET");
				assert.isBelow(error.message.length, 300);
			}),
		);
	}

	it.live("a valid first line cannot hide a long report: more than 1 KiB is refused", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(runtimeOf("deno"), LINUX, {
				script: printing(`deno ${VERSIONS.deno} (stable)`, "y".repeat(2048)),
			});
			assert.include(setupErrorOf(exit).message, "could not be read");
		}),
	);

	it.live("a probe that never stops printing is cut off and stopped, not read to the end", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const marker = yield* fs.makeTempDirectoryScoped({ prefix: "silk-runtime-spew-" });
				const script = `#!/bin/sh\nprintf '%s' "$$" > '${marker}/pid'\nwhile :; do printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; done\n`;
				const staged = yield* stageRuntime("node", script);
				const exit = yield* Effect.exit(
					installRuntime(runtimeOf("node"), LINUX, {}, CWD).pipe(Effect.provide(recordingInstaller([], () => staged))),
				);
				assert.include(setupErrorOf(exit).message, "could not be read");
				const pid = Number(yield* fs.readFileString(`${marker}/pid`));
				for (let attempt = 0; attempt < 200 && isAlive(pid); attempt++) {
					yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
				}
				assert.isFalse(isAlive(pid), "the probe was left running");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("a probe that exits non-zero fails and says so, without what it printed", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(runtimeOf("node"), LINUX, {
				script: printingRaw(`v${VERSIONS.node}\nSECRET-OUTPUT`, 3),
			});
			const error = setupErrorOf(exit);
			assert.include(error.message, "exit code 3");
			assert.notInclude(error.message, "SECRET");
		}),
	);

	it.live("a probe stopped by a signal fails and says so", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(runtimeOf("node"), LINUX, { script: "#!/bin/sh\nkill -KILL $$\n" });
			assert.include(setupErrorOf(exit).message, "signal");
		}),
	);

	it.live("a binary that is not where the installer said fails as one that could not run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const empty = yield* fs.makeTempDirectoryScoped({ prefix: "silk-runtime-empty-" });
				const exit = yield* Effect.exit(
					installRuntime(runtimeOf("node"), LINUX, {}, CWD).pipe(
						Effect.provide(recordingInstaller([], () => ({ directory: empty, binDir: empty }))),
					),
				);
				const error = setupErrorOf(exit);
				assert.include(error.message, "could not be run");
				assert.notInclude(error.message, empty);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("runs the binary by its absolute path: no PATH is needed to find it", () =>
		Effect.gen(function* () {
			// The scripts use shell builtins only, and the environment has no `PATH`.
			const { exit } = yield* install(runtimeOf("node"), LINUX, { environment: {} });
			assert.isTrue(Exit.isSuccess(exit));
		}),
	);

	it.live(
		"the probe's environment has the action's inputs, state, credentials and runner files removed, and keeps the rest",
		() =>
			Effect.gen(function* () {
				const script = [
					"#!/bin/sh",
					'if [ -n "$INPUT_TOKEN$STATE_startTime$ACTIONS_ID_TOKEN_REQUEST_TOKEN$ACTIONS_RUNTIME_TOKEN" ]; then printf "leaked\\n"; exit 0; fi',
					// The runner's command files are the step's own: a binary that is still being vouched for may write none of them.
					'if [ -n "$GITHUB_OUTPUT$GITHUB_ENV$GITHUB_PATH$GITHUB_STATE$GITHUB_STEP_SUMMARY" ]; then printf "leaked-runner-file\\n"; exit 0; fi',
					'if [ "$KEPT" != "yes" ]; then printf "stripped-too-much\\n"; exit 0; fi',
					`printf 'v${VERSIONS.node}\\n'`,
					"",
				].join("\n");
				const { exit } = yield* install(runtimeOf("node"), LINUX, {
					script,
					environment: {
						INPUT_TOKEN: "SECRET-INPUT",
						STATE_startTime: "1",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "SECRET-OIDC",
						ACTIONS_RUNTIME_TOKEN: "SECRET-RUNTIME",
						GITHUB_OUTPUT: "/runner/output",
						GITHUB_ENV: "/runner/env",
						GITHUB_PATH: "/runner/path",
						GITHUB_STATE: "/runner/state",
						GITHUB_STEP_SUMMARY: "/runner/summary",
						KEPT: "yes",
					},
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			}),
	);

	it.effect("a probe that never answers is given up on after 30 seconds, and stopped", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const marker = yield* fs.makeTempDirectoryScoped({ prefix: "silk-runtime-hang-" });
				// Writes its own pid, then spins on builtins forever.
				const script = `#!/bin/sh\nprintf '%s' "$$" > '${marker}/pid'\nwhile :; do :; done\n`;
				const staged = yield* stageRuntime("node", script);
				const fiber = yield* Effect.forkChild(
					Effect.exit(
						installRuntime(runtimeOf("node"), LINUX, {}, CWD).pipe(
							Effect.provide(recordingInstaller([], () => staged)),
						),
					),
				);
				// The process is real and the clock is not: wait for the script to have started.
				for (let attempt = 0; attempt < 200 && !(yield* fs.exists(`${marker}/pid`)); attempt++) {
					yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
				}
				const pid = Number(yield* fs.readFileString(`${marker}/pid`));
				assert.isTrue(Number.isInteger(pid) && pid > 0);
				yield* TestClock.adjust("29 seconds");
				assert.isUndefined(fiber.pollUnsafe(), "the probe gave up before its time");
				yield* TestClock.adjust("2 seconds");
				const error = setupErrorOf(yield* Fiber.join(fiber));
				assert.include(error.message, "30 seconds");
				// The scope that held the probe is closed: the spinning script is gone.
				for (let attempt = 0; attempt < 200 && isAlive(pid); attempt++) {
					yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
				}
				assert.isFalse(isAlive(pid), "the probe was left running");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

/** A real deadline and a real grace short enough for a test, in place of the 30 seconds and the 2 the action uses. */
const QUICK: ProbeLimits = { timeout: Duration.millis(300), killGrace: Duration.millis(200) };

describe("installRuntime: where the probe runs", () => {
	/** A node whose `--version` is right only when it runs in `expected`. */
	const onlyIn = (expected: string) =>
		`#!/bin/sh\nif [ "$(pwd -P)" = '${expected}' ]; then printf 'v26.14.0\\n'; else printf 'v0.0.0\\n'; fi\n`;

	it.live("in the directory it is given, not the action's own", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-probe-cwd-" }));
				const staged = yield* stageRuntime("node", onlyIn(directory));
				const run = (cwd: string) =>
					Effect.exit(
						installRuntime(runtimeOf("node"), LINUX, {}, cwd).pipe(
							Effect.provide(recordingInstaller([], () => staged)),
						),
					);
				assert.isTrue(Exit.isSuccess(yield* run(directory)));
				// Control: anywhere else the same script answers another version.
				assert.include(setupErrorOf(yield* run(CWD)).message, "0.0.0");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installRuntime: a probe that ignores SIGTERM", () => {
	/**
	 * Installs node from a script that ignores `SIGTERM` and then does `body`, and answers how
	 * long that took, the error, and whether the script is still running afterwards. A survivor is
	 * killed before the test ends, so a failure cannot leave a spinning process behind.
	 */
	const stubborn = (body: string, limits: ProbeLimits = QUICK) =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const marker = yield* fs.makeTempDirectoryScoped({ prefix: "silk-runtime-term-" });
				const script = `#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > '${marker}/pid'\n${body}\n`;
				const staged = yield* stageRuntime("node", script);
				const started = Date.now();
				const exit = yield* Effect.exit(
					installRuntime(runtimeOf("node"), LINUX, {}, CWD, limits).pipe(
						Effect.provide(recordingInstaller([], () => staged)),
					),
				);
				const elapsed = Date.now() - started;
				const pid = Number(yield* fs.readFileString(`${marker}/pid`));
				for (let attempt = 0; attempt < 200 && isAlive(pid); attempt++) {
					yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
				}
				const survived = isAlive(pid);
				if (survived) {
					process.kill(pid, "SIGKILL");
				}
				return { exit, elapsed, survived };
			}),
		).pipe(Effect.provide(NodeServices.layer));

	it.live(
		"one that never answers is given up on at the deadline and killed after the grace",
		() =>
			Effect.gen(function* () {
				// The deadline is long enough that the script has written its pid file before it fires, even on a
				// loaded machine; the short grace is what is under test.
				const { exit, elapsed, survived } = yield* stubborn("while :; do :; done", {
					timeout: Duration.seconds(3),
					killGrace: QUICK.killGrace,
				});
				assert.include(setupErrorOf(exit).message, "did not answer");
				assert.isBelow(elapsed, 10_000, "the deadline did not bound the probe");
				assert.isFalse(survived, "the probe was left running");
			}),
		20_000,
	);

	it.live(
		"one that never stops printing is cut off at the cap and killed after the grace",
		() =>
			Effect.gen(function* () {
				// The cap is what ends this one, so the deadline is far past anything a loaded machine needs to reach
				// it; the short grace is what is under test. With the short deadline the outcome could be a timeout.
				const { exit, elapsed, survived } = yield* stubborn(
					"while :; do printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; done",
					{
						timeout: Duration.seconds(10),
						killGrace: QUICK.killGrace,
					},
				);
				assert.include(setupErrorOf(exit).message, "could not be read");
				assert.isBelow(elapsed, 5_000, "the cap did not bound the probe");
				assert.isFalse(survived, "the probe was left running");
			}),
		20_000,
	);
});

/** Whether a process with this id is running. */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
