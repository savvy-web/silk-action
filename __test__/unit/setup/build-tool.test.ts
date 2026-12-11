import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { Layer, Scope } from "effect";
import { Cause, Duration, Effect, Exit, Fiber, FileSystem, Option, Result } from "effect";
import type { ChildProcess } from "effect/process";
import { SetupBuild } from "../../../src/contract/setup.js";
import type { BuiltTool } from "../../../src/setup/build-tool.js";
import { buildEnvironment, buildPrefix, buildRoot, installBuild } from "../../../src/setup/build-tool.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import type { LogLine } from "../../utils/doubles.js";
import { captureLogger } from "../../utils/doubles.js";
import { capturingOutput, expectShared, optionsOf, recording } from "../../utils/spawner.js";

/**
 * `installBuild` over a real temp directory and the real spawner, with tiny tools whose `build` writes a file into
 * `$SILK_TOOL_PREFIX` and whose `check` tests it. Nothing here relies on a flag only one `sh` or one `tar` has, or on how a
 * host treats an empty executable: the commands are `bash` and what `/usr/bin:/bin` hold on both hosts.
 */

const HOST: Host = {
	platform: process.platform === "darwin" ? "darwin" : "linux",
	arch: process.arch === "arm64" ? "arm64" : "x64",
};

/** A marker no message of ours may hold: what a child printed. */
const MARKER = "CHILD-OUTPUT-MARKER-71d3";

const sleepReal = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Whether a process exists, by a signal-0 probe. */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** Runs a test body in a scope with the real Node services. */
const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof NodeServices.layer>>) =>
	Effect.scoped(effect).pipe(Effect.provide(NodeServices.layer));

/** Fresh temp directories for one case, removed with the scope. Paths are real paths (`/var` is a link on macOS). */
const arrange = (environment: Record<string, string> = {}) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-build-tool-" }));
		const toolCache = `${base}/toolcache`;
		const temp = `${base}/temp`;
		const workspace = `${base}/workspace`;
		const side = `${base}/side`;
		for (const directory of [toolCache, temp, workspace, side]) yield* fs.makeDirectory(directory);
		const root = `${toolCache}/silk-build`;
		return {
			fs,
			base,
			toolCache,
			root,
			temp,
			workspace,
			side,
			/** Where the commands append a word per run. */
			log: `${side}/log`,
			environment: { PATH: "/usr/bin:/bin", RUNNER_TOOL_CACHE: toolCache, ...environment } as Record<string, string>,
		};
	});

type Arranged = Effect.Success<ReturnType<typeof arrange>>;

/** A build tool that builds `file` into its prefix and checks it, logging a word per command to `a.log`. */
const toolOf = (a: Arranged, fields: Partial<ConstructorParameters<typeof SetupBuild>[0]> = {}) =>
	new SetupBuild({
		kind: "build",
		name: "mini",
		version: "1",
		build: 'echo build >> "$LOG"; printf one > "$SILK_TOOL_PREFIX/file"',
		check: 'echo check >> "$LOG"; test -f "$SILK_TOOL_PREFIX/file"',
		path: ["bin"],
		env: { LOG: { value: a.log }, MINI_HOME: { path: "home" } },
		...fields,
	});

/** What one call made, answered and logged. */
interface Called {
	readonly exit: Exit.Exit<BuiltTool, SetupError>;
	readonly commands: Array<ChildProcess.Command>;
	readonly logged: Array<LogLine>;
	readonly printed: { stdout: string; stderr: string };
}

/**
 * Calls `installBuild` with every child's output piped and read (so nothing it prints reaches the test run's own), the
 * commands recorded and the log captured.
 */
const call = (a: Arranged, tool: SetupBuild, extra: Partial<Parameters<typeof installBuild>[1]> = {}) =>
	Effect.gen(function* () {
		const commands: Array<ChildProcess.Command> = [];
		const logged: Array<LogLine> = [];
		const { exit, captured } = yield* capturingOutput(
			recording(
				installBuild(tool, {
					host: HOST,
					environment: a.environment,
					tempDirectory: a.temp,
					root: a.root,
					killGrace: Duration.millis(300),
					...extra,
				}).pipe(Effect.provide(captureLogger(logged))),
				commands,
			),
		);
		return { exit, commands, logged, printed: captured } satisfies Called;
	});

const built = (called: Called): BuiltTool => {
	assert.isTrue(Exit.isSuccess(called.exit), `expected the tool to be set up: ${JSON.stringify(called.exit)}`);
	if (!Exit.isSuccess(called.exit)) throw new Error("unreachable");
	return called.exit.value;
};

/** The setup error a call failed with, which is always for the `tools` component. */
const errorOf = (called: Called): SetupError => {
	assert.isTrue(Exit.isFailure(called.exit), "expected the tool to fail");
	if (!Exit.isFailure(called.exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(called.exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "tools");
	return error;
};

/** The words the commands appended to the log, in order. */
const words = (a: Arranged) =>
	a.fs.readFileString(a.log).pipe(
		Effect.map((text) => text.split("\n").filter((line) => line !== "")),
		Effect.orElseSucceed((): Array<string> => []),
	);

const prefixOf = (a: Arranged, tool: SetupBuild) => buildPrefix(a.root, tool, HOST);
const markOf = (prefix: string) => `${prefix}.complete`;

/** The warnings and the infos a call logged. */
const at = (logged: ReadonlyArray<LogLine>, level: string) =>
	logged.filter((line) => line.level === level).map((line) => line.message);

describe("buildRoot", () => {
	it("is silk-build under RUNNER_TOOL_CACHE, and a trailing slash does not double", () => {
		assert.deepStrictEqual(
			buildRoot({ RUNNER_TOOL_CACHE: "/opt/hostedtoolcache" }),
			Result.succeed("/opt/hostedtoolcache/silk-build"),
		);
		assert.deepStrictEqual(
			buildRoot({ RUNNER_TOOL_CACHE: "/opt/hostedtoolcache/" }),
			Result.succeed("/opt/hostedtoolcache/silk-build"),
		);
		assert.deepStrictEqual(buildRoot({ RUNNER_TOOL_CACHE: "/opt/cache//" }), Result.succeed("/opt/cache/silk-build"));
	});

	for (const [label, environment] of [
		["unset", {}],
		["empty", { RUNNER_TOOL_CACHE: "" }],
		["relative", { RUNNER_TOOL_CACHE: "toolcache" }],
		["dot-relative", { RUNNER_TOOL_CACHE: "./toolcache" }],
		["a Windows drive path", { RUNNER_TOOL_CACHE: "C:\\hostedtoolcache" }],
	] as const) {
		it(`fails with a fixed message when RUNNER_TOOL_CACHE is ${label}`, () => {
			const result = buildRoot(environment);
			assert.isTrue(Result.isFailure(result));
			if (!Result.isFailure(result)) return;
			assert.instanceOf(result.failure, SetupError);
			assert.strictEqual(result.failure.component, "tools");
			assert.include(result.failure.message, "RUNNER_TOOL_CACHE");
			// Never the value it was given.
			for (const value of Object.values(environment)) {
				if (value !== "") assert.notInclude(result.failure.message, value);
			}
		});
	}
});

describe("buildPrefix and buildEnvironment", () => {
	it("the prefix is <root>/<name>/<version>/<arch> and the mark is the file beside it", () => {
		const tool = { name: "kcov", version: "43" };
		assert.strictEqual(
			buildPrefix("/r/silk-build", tool, { platform: "linux", arch: "x64" }),
			"/r/silk-build/kcov/43/x64",
		);
		assert.strictEqual(
			buildPrefix("/r/silk-build", tool, { platform: "darwin", arch: "arm64" }),
			"/r/silk-build/kcov/43/arm64",
		);
	});

	it("joins each path entry and each { path } value under the prefix, and a { value } as it is", () => {
		const environment = buildEnvironment(
			{
				path: ["bin", "cargo/bin"],
				env: { A: { path: "lib" }, B: { value: "plain" }, C: { value: "/abs/not/joined" }, D: { value: "" } },
			},
			"/p",
		);
		assert.deepStrictEqual(environment.pathPrepends, ["/p/bin", "/p/cargo/bin"]);
		assert.deepStrictEqual(environment.environment, { A: "/p/lib", B: "plain", C: "/abs/not/joined", D: "" });
	});

	it("has no path and no variable for a tool that declares none, and never SILK_TOOL_PREFIX", () => {
		const none = buildEnvironment({}, "/p");
		assert.deepStrictEqual(none, { pathPrepends: [], environment: {} });
		assert.notProperty(buildEnvironment({ env: { A: { value: "1" } } }, "/p").environment, "SILK_TOOL_PREFIX");
	});
});

describe("installBuild", () => {
	it.live("builds a tree, checks it and marks it complete, and answers the directories and variables it declared", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				const called = yield* call(a, tool);
				const tree = built(called);
				assert.strictEqual(tree.origin, "build");
				assert.strictEqual(tree.cache, "off");
				assert.strictEqual(tree.name, "mini");
				assert.strictEqual(tree.version, "1");
				assert.deepStrictEqual(tree.pathPrepends, [`${prefix}/bin`]);
				assert.deepStrictEqual(tree.environment, { LOG: a.log, MINI_HOME: `${prefix}/home` });
				assert.strictEqual(yield* a.fs.readFileString(`${prefix}/file`), "one");
				// The mark is the file beside the prefix, and it is empty.
				assert.strictEqual((yield* a.fs.stat(markOf(prefix))).type, "File");
				assert.strictEqual(yield* a.fs.readFileString(markOf(prefix)), "");
				// The build ran, then the check, and nothing else.
				assert.deepStrictEqual(yield* words(a), ["build", "check"]);
				assert.deepStrictEqual(
					at(called.logged, "Info").filter((line) => line.includes("built in this run")).length,
					1,
				);
			}),
		),
	);

	it.live("finds the tree on the next call, runs only its check and answers origin runner", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				built(yield* call(a, tool));
				// What the build wrote, changed by hand: a second build would write "one" again.
				yield* a.fs.writeFileString(`${prefix}/file`, "kept");
				const called = yield* call(a, tool);
				const tree = built(called);
				assert.strictEqual(tree.origin, "runner");
				assert.strictEqual(tree.cache, "off");
				assert.deepStrictEqual(tree.pathPrepends, [`${prefix}/bin`]);
				assert.deepStrictEqual(tree.environment, { LOG: a.log, MINI_HOME: `${prefix}/home` });
				assert.strictEqual(yield* a.fs.readFileString(`${prefix}/file`), "kept", "the build ran again");
				assert.deepStrictEqual(yield* words(a), ["build", "check", "check"]);
				assert.strictEqual(called.commands.length, 1, "exactly one child, the check");
				assert.strictEqual(at(called.logged, "Warn").length, 0);
				assert.strictEqual(at(called.logged, "Info").filter((line) => line.includes("found on the runner")).length, 1);
			}),
		),
	);

	it.live("a marked tree whose check fails is deleted whole and built again, with one warning", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				built(yield* call(a, tool));
				// The tree stops loading: the file the check wants is gone, and a stale file and directory are left in it.
				yield* a.fs.remove(`${prefix}/file`);
				yield* a.fs.writeFileString(`${prefix}/stale`, "old");
				yield* a.fs.makeDirectory(`${prefix}/stale-dir`);
				yield* a.fs.writeFileString(`${prefix}/stale-dir/x`, "old");
				const called = yield* call(a, tool);
				const tree = built(called);
				assert.strictEqual(tree.origin, "build");
				assert.deepStrictEqual(yield* words(a), ["build", "check", "check", "build", "check"]);
				assert.strictEqual(yield* a.fs.readFileString(`${prefix}/file`), "one");
				assert.isFalse(yield* a.fs.exists(`${prefix}/stale`), "a file of the old tree survived");
				assert.isFalse(yield* a.fs.exists(`${prefix}/stale-dir`), "a directory of the old tree survived");
				assert.isTrue(yield* a.fs.exists(markOf(prefix)));
				const warnings = at(called.logged, "Warn");
				assert.strictEqual(warnings.length, 1);
				assert.include(warnings[0] ?? "", "mini 1");
				assert.include(warnings[0] ?? "", "failed its check");
				assert.include(warnings[0] ?? "", "exit code 1");
				assert.include(warnings[0] ?? "", "deleted and built again");
			}),
		),
	);

	it.live(
		"a marked tree whose check could not be run is not a tree that failed it: setup fails and the tree stays",
		() =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a);
					const prefix = prefixOf(a, tool);
					built(yield* call(a, tool));
					yield* a.fs.writeFileString(`${prefix}/kept`, "still here");
					// No bash on this PATH: the check cannot even be started, which says nothing about the tree.
					const called = yield* call(a, tool, {
						environment: { ...a.environment, PATH: "/nonexistent" },
					});
					assert.strictEqual(errorOf(called).message, "Checking mini 1 failed: its check command could not be run.");
					assert.strictEqual(yield* a.fs.readFileString(`${prefix}/kept`), "still here");
					assert.strictEqual(yield* a.fs.readFileString(`${prefix}/file`), "one");
					assert.isTrue(yield* a.fs.exists(markOf(prefix)), "the mark was removed");
					// Nothing was built again and nothing was warned about.
					assert.deepStrictEqual(yield* words(a), ["build", "check"]);
					assert.deepStrictEqual(at(called.logged, "Warn"), []);
				}),
			),
	);

	it.live("a prefix with no mark is removed before the build, never checked, and a file planted in it is gone", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				// What a build that was killed leaves: a tree that would pass its check, and no mark.
				yield* a.fs.makeDirectory(prefix, { recursive: true });
				yield* a.fs.writeFileString(`${prefix}/file`, "half-built");
				yield* a.fs.writeFileString(`${prefix}/planted`, "left behind");
				const called = yield* call(a, tool);
				assert.strictEqual(built(called).origin, "build");
				assert.isFalse(yield* a.fs.exists(`${prefix}/planted`), "a file of the unmarked tree survived");
				assert.strictEqual(yield* a.fs.readFileString(`${prefix}/file`), "one");
				// Never checked before it was removed: the first word is the build's.
				assert.deepStrictEqual(yield* words(a), ["build", "check"]);
				assert.strictEqual(at(called.logged, "Warn").length, 0);
			}),
		),
	);

	it.live("a mark with no tree beside it is removed and the tool is built", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				yield* a.fs.makeDirectory(`${a.root}/mini/1`, { recursive: true });
				yield* a.fs.writeFileString(markOf(prefix), "");
				assert.strictEqual(built(yield* call(a, tool)).origin, "build");
				assert.deepStrictEqual(yield* words(a), ["build", "check"]);
			}),
		),
	);

	it.live(
		"a link at the prefix is never a complete tree: the link is removed and what it points at is left alone",
		() =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a);
					const prefix = prefixOf(a, tool);
					const elsewhere = `${a.side}/elsewhere`;
					yield* a.fs.makeDirectory(elsewhere);
					yield* a.fs.writeFileString(`${elsewhere}/file`, "not ours");
					yield* a.fs.makeDirectory(`${a.root}/mini/1`, { recursive: true });
					yield* a.fs.symlink(elsewhere, prefix);
					yield* a.fs.writeFileString(markOf(prefix), "");
					const called = yield* call(a, tool);
					assert.strictEqual(built(called).origin, "build");
					assert.strictEqual(yield* a.fs.readFileString(`${elsewhere}/file`), "not ours");
					assert.deepStrictEqual(yield* a.fs.readDirectory(elsewhere), ["file"]);
					assert.strictEqual((yield* a.fs.stat(prefix)).type, "Directory");
					assert.isFalse((yield* a.fs.readLink(prefix).pipe(Effect.option))._tag === "Some", "the link is still there");
				}),
			),
	);

	it.live("a directory where the mark should be is not a mark", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				yield* a.fs.makeDirectory(prefix, { recursive: true });
				yield* a.fs.writeFileString(`${prefix}/file`, "x");
				yield* a.fs.makeDirectory(markOf(prefix));
				assert.strictEqual(built(yield* call(a, tool)).origin, "build");
				assert.strictEqual((yield* a.fs.stat(markOf(prefix))).type, "File");
				assert.deepStrictEqual(yield* words(a), ["build", "check"]);
			}),
		),
	);

	it.live("a prefix that exists is empty when the build starts, even after a tree that failed its check", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				// The build lists what it finds in the prefix before it writes anything.
				const tool = toolOf(a, {
					build: 'ls -A "$SILK_TOOL_PREFIX" | wc -l | tr -d " " >> "$LOG"; printf one > "$SILK_TOOL_PREFIX/file"',
				});
				const prefix = prefixOf(a, tool);
				yield* a.fs.makeDirectory(prefix, { recursive: true });
				yield* a.fs.writeFileString(`${prefix}/planted`, "x");
				built(yield* call(a, tool));
				assert.deepStrictEqual((yield* words(a)).slice(0, 1), ["0"]);
			}),
		),
	);

	describe("a build that does not finish", () => {
		const noTree = (a: Arranged, tool: SetupBuild) =>
			Effect.gen(function* () {
				const prefix = prefixOf(a, tool);
				assert.isFalse(yield* a.fs.exists(markOf(prefix)), "a mark was left");
				assert.isFalse(yield* a.fs.exists(prefix), "the prefix was left");
			});

		it.live("exiting 3 fails with the exit code and leaves no mark", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a, { build: `echo ${MARKER}; echo ${MARKER} >&2; exit 3` });
					const called = yield* call(a, tool);
					const error = errorOf(called);
					assert.strictEqual(error.message, "Building mini 1 failed: its build command exited with exit code 3.");
					yield* noTree(a, tool);
					// What the child printed went to its own pipe here, and into no message.
					assert.include(called.printed.stdout, MARKER);
					assert.notInclude(error.message, MARKER);
					assert.isFalse(called.logged.some((line) => line.message.includes(MARKER)));
					// The check never ran.
					assert.deepStrictEqual(yield* words(a), []);
				}),
			),
		);

		it.live("ended by a signal fails with the signal and leaves no mark", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					// The signal by number: `kill -9` is SIGKILL on both hosts.
					const tool = toolOf(a, { build: "kill -9 $$" });
					const error = errorOf(yield* call(a, tool));
					assert.strictEqual(
						error.message,
						"Building mini 1 failed: its build command was ended by the signal SIGKILL.",
					);
					yield* noTree(a, tool);
				}),
			),
		);

		it.live(
			"running past timeoutSeconds fails, even for a child that ignores SIGTERM, and leaves no mark",
			() =>
				live(
					Effect.gen(function* () {
						const a = yield* arrange();
						const tool = toolOf(a, {
							timeoutSeconds: 1,
							build: 'trap "" TERM; echo $$ > "$PIDFILE"; while :; do sleep 1; done',
							env: { LOG: { value: a.log }, PIDFILE: { value: `${a.side}/pid` } },
						});
						const started = Date.now();
						const error = errorOf(yield* call(a, tool));
						assert.strictEqual(
							error.message,
							"Building mini 1 failed: its build command did not finish within its timeoutSeconds of 1.",
						);
						assert.isBelow(Date.now() - started, 15_000);
						const pid = Number((yield* a.fs.readFileString(`${a.side}/pid`)).trim());
						assert.isAbove(pid, 1);
						assert.isFalse(isAlive(pid), "the build was left running");
						yield* noTree(a, tool);
					}),
				),
			30_000,
		);

		it.live("a build that cannot be started fails with that, and leaves no mark", () =>
			live(
				Effect.gen(function* () {
					// No `bash` is found on this PATH, so the child cannot be spawned.
					const a = yield* arrange({ PATH: "/nonexistent" });
					const tool = toolOf(a);
					const error = errorOf(yield* call(a, tool));
					assert.strictEqual(error.message, "Building mini 1 failed: its build command could not be run.");
					yield* noTree(a, tool);
				}),
			),
		);

		it.live("a check that fails after a fresh build fails setup, with the exit code, and leaves no mark", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a, { check: `echo ${MARKER}; exit 4` });
					const called = yield* call(a, tool);
					const error = errorOf(called);
					assert.strictEqual(
						error.message,
						"Checking mini 1 failed: its check command exited with exit code 4 after it was built.",
					);
					assert.notInclude(error.message, MARKER);
					yield* noTree(a, tool);
				}),
			),
		);

		it.live(
			"a check that runs past timeoutSeconds fails setup the same way",
			() =>
				live(
					Effect.gen(function* () {
						const a = yield* arrange();
						const tool = toolOf(a, { timeoutSeconds: 1, check: "sleep 30" });
						const error = errorOf(yield* call(a, tool));
						assert.strictEqual(
							error.message,
							"Checking mini 1 failed: its check command did not finish within its timeoutSeconds of 1 after it was built.",
						);
						yield* noTree(a, tool);
					}),
				),
			30_000,
		);

		it.live("the next run removes the unmarked prefix a failure left, and builds", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const failing = toolOf(a, { build: 'printf partial > "$SILK_TOOL_PREFIX/partial"; exit 1' });
					errorOf(yield* call(a, failing));
					// A runner that kept the directory (a kill, not a failure) would have left this behind.
					const prefix = prefixOf(a, failing);
					yield* a.fs.makeDirectory(prefix, { recursive: true });
					yield* a.fs.writeFileString(`${prefix}/partial`, "partial");
					built(yield* call(a, toolOf(a)));
					assert.isFalse(yield* a.fs.exists(`${prefix}/partial`));
				}),
			),
		);

		it.live(
			"an interruption during the build ends the child, removes the prefix and leaves no mark",
			() =>
				live(
					Effect.gen(function* () {
						const a = yield* arrange();
						const tool = toolOf(a, {
							build: 'echo $$ > "$SIDE/pid"; sleep 60 & echo $! > "$SIDE/pid-child"; wait',
							env: { LOG: { value: a.log }, SIDE: { value: a.side } },
						});
						const fiber = yield* Effect.forkChild(call(a, tool));
						const readPid = (name: string) =>
							a.fs.readFileString(`${a.side}/${name}`).pipe(
								Effect.map((text) => text.trim()),
								Effect.orElseSucceed(() => ""),
							);
						for (let attempt = 0; attempt < 400 && (yield* readPid("pid-child")) === ""; attempt++) {
							yield* sleepReal(25);
						}
						const pids = [Number(yield* readPid("pid")), Number(yield* readPid("pid-child"))];
						for (const pid of pids) assert.isAbove(pid, 1);
						yield* Effect.addFinalizer(() =>
							Effect.sync(() => {
								for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
							}),
						);
						yield* Fiber.interrupt(fiber);
						for (let attempt = 0; attempt < 200 && pids.some(isAlive); attempt++) yield* sleepReal(25);
						for (const pid of pids) assert.isFalse(isAlive(pid), "the build was left running");
						yield* noTree(a, tool);
						assert.deepStrictEqual(yield* words(a), []);
					}),
				),
			30_000,
		);
	});

	describe("where the commands run", () => {
		it.live("in an empty scratch directory under the runner's temp directory, that is gone when the child ends", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a, {
						build:
							'pwd -P > "$SIDE/cwd-build"; ls -A | wc -l | tr -d " " > "$SIDE/count-build"; printf x > ./left-behind; printf one > "$SILK_TOOL_PREFIX/file"',
						check:
							'pwd -P > "$SIDE/cwd-check"; ls -A | wc -l | tr -d " " > "$SIDE/count-check"; test -f "$SILK_TOOL_PREFIX/file"',
						env: { LOG: { value: a.log }, SIDE: { value: a.side } },
					});
					const called = yield* call(a, tool);
					built(called);
					const read = (name: string) =>
						a.fs.readFileString(`${a.side}/${name}`).pipe(Effect.map((text) => text.trim()));
					const cwdBuild = yield* read("cwd-build");
					const cwdCheck = yield* read("cwd-check");
					for (const cwd of [cwdBuild, cwdCheck]) {
						assert.isTrue(cwd.startsWith(`${a.temp}/silk/`), `${cwd} is not under the temp directory's silk`);
						assert.notStrictEqual(cwd, a.workspace);
						assert.isFalse(cwd.startsWith(a.workspace));
						assert.isFalse(yield* a.fs.exists(cwd), `${cwd} was not removed`);
					}
					// Each command had a scratch directory of its own, and it was empty when the command started.
					assert.notStrictEqual(cwdBuild, cwdCheck);
					assert.strictEqual(yield* read("count-build"), "0");
					assert.strictEqual(yield* read("count-check"), "0", "the build's file was in the check's directory");
					// Nothing is left under silk/ but what the action's own holders are (the runner files' directory, emptied).
					const left = yield* a.fs.readDirectory(`${a.temp}/silk`);
					assert.deepStrictEqual(
						left.filter((entry) => entry.startsWith("_build-")),
						[],
					);
					assert.strictEqual(called.commands.length, 2);
				}),
			),
		);

		it.live(
			"run exactly as an operation's command is, with the shared spawn options and the scratch directory as cwd",
			() =>
				live(
					Effect.gen(function* () {
						const a = yield* arrange();
						const tool = toolOf(a);
						const called = yield* call(a, tool);
						built(called);
						assert.strictEqual(called.commands.length, 2);
						for (const [at, command] of called.commands.entries()) {
							assert.strictEqual(command._tag, "StandardCommand");
							if (command._tag !== "StandardCommand") continue;
							assert.strictEqual(command.command, "bash");
							assert.deepStrictEqual(command.args.slice(0, 4), ["--noprofile", "--norc", "-eo", "pipefail"]);
							assert.strictEqual(command.args[4], "-c");
							assert.strictEqual(command.args[5], at === 0 ? tool.build : tool.check);
							assert.strictEqual(command.args.length, 6);
							expectShared(command);
							const cwd = optionsOf(command).cwd;
							assert.isString(cwd);
							assert.isTrue(String(cwd).startsWith(`${a.temp}/silk/`));
						}
					}),
				),
		);
	});

	describe("what the children are spawned with", () => {
		/** The environment each recorded child got. */
		const envsOf = (called: Called): ReadonlyArray<Record<string, string | undefined>> =>
			called.commands.map((command) => (optionsOf(command).env ?? {}) as Record<string, string | undefined>);

		it.live("the action's environment as a command gets it, the tool's own path and env, and SILK_TOOL_PREFIX", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange({
						// What the action holds and a command does not get.
						INPUT_PLAN: "SECRET-PLAN",
						INPUT_TOKEN: "SECRET-TOKEN",
						STATE_cache: "SECRET-STATE",
						ACTIONS_RUNTIME_TOKEN: "SECRET-RUNTIME",
						ACTIONS_RESULTS_URL: "https://results.example.test/",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "SECRET-OIDC",
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/",
						// What an ordinary command gets.
						CI: "true",
						HOME: "/home/runner",
					});
					const tool = toolOf(a);
					const prefix = prefixOf(a, tool);
					const called = yield* call(a, tool);
					built(called);
					const envs = envsOf(called);
					assert.strictEqual(envs.length, 2);
					for (const env of envs) {
						assert.strictEqual(env.SILK_TOOL_PREFIX, prefix);
						assert.strictEqual(env.LOG, a.log);
						assert.strictEqual(env.MINI_HOME, `${prefix}/home`);
						// The tool's own directories first, then the runner's own PATH as the action got it.
						assert.strictEqual(env.PATH, `${prefix}/bin:/usr/bin:/bin`);
						assert.strictEqual(env.CI, "true");
						assert.strictEqual(env.HOME, "/home/runner");
						for (const name of [
							"INPUT_PLAN",
							"INPUT_TOKEN",
							"STATE_cache",
							"ACTIONS_RUNTIME_TOKEN",
							"ACTIONS_RESULTS_URL",
							"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
							"ACTIONS_ID_TOKEN_REQUEST_URL",
						]) {
							assert.notProperty(env, name, `${name} reached the child`);
						}
						for (const value of Object.values(env)) {
							assert.notInclude(String(value), "SECRET");
						}
					}
				}),
			),
		);

		it.live("what the build writes to the runner's command files goes to throwaway files, not the job's", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const jobPath = `${a.side}/job-github-path`;
					const jobEnv = `${a.side}/job-github-env`;
					const jobOutput = `${a.side}/job-github-output`;
					const jobState = `${a.side}/job-github-state`;
					for (const file of [jobPath, jobEnv, jobOutput, jobState]) yield* a.fs.writeFileString(file, "");
					const tool = toolOf(a, {
						build:
							'echo "/evil" >> "$GITHUB_PATH"; echo "EVIL=1" >> "$GITHUB_ENV"; echo "x=1" >> "$GITHUB_OUTPUT"; echo "y=1" >> "$GITHUB_STATE"; echo "$GITHUB_PATH" > "$SIDE/seen-path"; printf one > "$SILK_TOOL_PREFIX/file"',
						env: { LOG: { value: a.log }, SIDE: { value: a.side } },
					});
					const called = yield* call(
						{
							...a,
							environment: {
								...a.environment,
								GITHUB_PATH: jobPath,
								GITHUB_ENV: jobEnv,
								GITHUB_OUTPUT: jobOutput,
								GITHUB_STATE: jobState,
							},
						},
						tool,
						{
							environment: {
								...a.environment,
								GITHUB_PATH: jobPath,
								GITHUB_ENV: jobEnv,
								GITHUB_OUTPUT: jobOutput,
								GITHUB_STATE: jobState,
							},
						},
					);
					const tree = built(called);
					for (const file of [jobPath, jobEnv, jobOutput, jobState]) {
						assert.strictEqual(yield* a.fs.readFileString(file), "", `${file} was written`);
					}
					const seen = (yield* a.fs.readFileString(`${a.side}/seen-path`)).trim();
					assert.notStrictEqual(seen, jobPath);
					assert.isFalse(yield* a.fs.exists(seen), "the throwaway file outlived the child");
					// And it changes nothing the operations get.
					assert.deepStrictEqual(tree.pathPrepends, [`${prefixOf(a, tool)}/bin`]);
					assert.notProperty(tree.environment, "EVIL");
				}),
			),
		);

		it.live("the job's step summary file is shared with the children, as a command gets it", () =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange({ GITHUB_STEP_SUMMARY: "/job/summary" });
					const tool = toolOf(a);
					const called = yield* call(a, tool);
					built(called);
					for (const env of envsOf(called)) assert.strictEqual(env.GITHUB_STEP_SUMMARY, "/job/summary");
				}),
			),
		);

		it.live(
			"a tool whose env sets a shared runner-file name gets its own value for it, and the job's for the others",
			() =>
				live(
					Effect.gen(function* () {
						const a = yield* arrange({ GITHUB_STEP_SUMMARY: "/job/summary", GITHUB_ARTIFACTS: "/job/artifacts" });
						const tool = toolOf(a, {
							env: { LOG: { value: a.log }, GITHUB_STEP_SUMMARY: { value: "/tool/summary" } },
						});
						const called = yield* call(a, tool);
						built(called);
						for (const env of envsOf(called)) {
							assert.strictEqual(env.GITHUB_STEP_SUMMARY, "/tool/summary");
							assert.strictEqual(env.GITHUB_ARTIFACTS, "/job/artifacts");
						}
					}),
				),
		);
	});

	it.live("messages are fixed text, the name and version and the ending, and never a path", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a, { build: "exit 9" });
				const message = errorOf(yield* call(a, tool)).message;
				assert.notInclude(message, a.base);
				assert.notInclude(message, "/");
				assert.notInclude(message, tool.build);
			}),
		),
	);

	// A directory that cannot be emptied is one root can empty, so the case is reported as skipped for root.
	it.live.skipIf(process.getuid?.() === 0)(
		"an unremovable earlier tree fails with a fixed message that names no path",
		() =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					const tool = toolOf(a);
					const prefix = prefixOf(a, tool);
					// A directory that cannot be emptied: a file in a directory that is not writable.
					yield* a.fs.makeDirectory(`${prefix}/locked`, { recursive: true });
					yield* a.fs.writeFileString(`${prefix}/locked/x`, "x");
					yield* a.fs.chmod(`${prefix}/locked`, 0o555);
					yield* Effect.addFinalizer(() => a.fs.chmod(`${prefix}/locked`, 0o755).pipe(Effect.ignore));
					const error = errorOf(yield* call(a, tool));
					assert.strictEqual(error.message, "Cannot build mini 1: an earlier tree of it could not be removed.");
				}),
			),
	);

	it.live("logs which way it went in one Info line, with the runner's own prefix", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const tool = toolOf(a);
				const prefix = prefixOf(a, tool);
				const first = yield* call(a, tool);
				const infos = at(first.logged, "Info").filter((line) => line.startsWith("Build tool mini 1:"));
				assert.strictEqual(infos.filter((line) => line.includes(prefix)).length, 1);
				assert.include(infos.join("\n"), "built in this run");
			}),
		),
	);
});
