import { chmodSync, closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Logger, Option, References } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RunOperation } from "../../../src/contract/plan.js";
import type { OperationContext } from "../../../src/operations/run.js";
import { runOperation } from "../../../src/operations/run.js";
import { expectShared, recording } from "../../utils/spawner.js";

/**
 * `runOperation` against real `bash` and the real Node services.
 *
 * @remarks
 * These run real processes, so they use `it.live`: the timeouts must fire on
 * the real clock, which `it.effect`'s `TestClock` would hold still. Each case
 * gets a fresh temp directory (a workspace and a runner temp beside it) that
 * the test's scope removes.
 */

/** The action's environment, small: what a command may legitimately see. */
/** A distinctive operation id: no fragment of English, a path or a flag contains it. */
const ID = "op-7q";

const base: Readonly<Record<string, string>> = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: process.env.HOME ?? "/tmp",
	GITHUB_REPOSITORY: "savvy-web/example",
	GITHUB_STEP_SUMMARY: "/dev/null",
};

interface LogLine {
	readonly level: string;
	readonly message: string;
}

interface Arrange {
	readonly command: string;
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly timeoutSeconds?: number;
	/** Added to (and overriding) {@link base} as the action's environment. */
	readonly environment?: Record<string, string>;
	/** Overrides the runner temp directory the context names. */
	readonly tempDirectory?: (root: string) => string;
	/** Lowers the minimum log level to `Debug`, as step debugging does. */
	readonly debug?: boolean;
}

/** Runs one operation in a fresh temp tree; answers its result, the log, the tree and the elapsed wall time. */
const run = (arrange: Arrange) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-run-" });
		const workspace = `${root}/workspace`;
		const temp = `${root}/temp`;
		yield* fs.makeDirectory(`${workspace}/sub`, { recursive: true });
		yield* fs.makeDirectory(temp);
		yield* fs.writeFileString(`${root}/file`, "");
		const operation = new RunOperation({
			kind: "run",
			id: ID,
			name: "Operation",
			command: arrange.command,
			...(arrange.cwd === undefined ? {} : { cwd: arrange.cwd }),
			...(arrange.env === undefined ? {} : { env: arrange.env }),
			...(arrange.timeoutSeconds === undefined ? {} : { timeoutSeconds: arrange.timeoutSeconds }),
		});
		const context: OperationContext = {
			workspace,
			tempDirectory: arrange.tempDirectory?.(root) ?? temp,
			environment: { ...base, PIDFILE: `${root}/pid`, ...arrange.environment },
			os: process.platform === "darwin" ? "macOS" : "Linux",
			pathPrepends: [],
			setupEnvironment: {},
		};
		const log: Array<LogLine> = [];
		const recorder = Logger.make<unknown, void>(({ logLevel, message }) => {
			log.push({ level: logLevel, message: Array.isArray(message) ? message.join(" ") : String(message) });
		});
		const started = yield* Clock.currentTimeMillis;
		const result = yield* runOperation(operation, context).pipe(
			Effect.provide(Logger.layer([recorder])),
			Effect.provideService(References.MinimumLogLevel, arrange.debug === true ? "Debug" : "Info"),
		);
		const elapsed = (yield* Clock.currentTimeMillis) - started;
		return { result, log, root, temp, elapsed };
	});

/**
 * The one `Error` line a command that cannot start logs. It must lead with the
 * operation id: the reason may carry the id too (the runner files' path does),
 * so finding it anywhere in the line would not prove the line names it.
 */
const cannotStartReason = (log: ReadonlyArray<LogLine>): string => {
	const errors = log.filter((line) => line.level === "Error");
	assert.strictEqual(errors.length, 1);
	const message = errors[0]?.message ?? "";
	const prefix = `Operation ${ID} `;
	assert.isTrue(message.startsWith(prefix), `"${message}" does not start with "${prefix}"`);
	return message.slice(prefix.length);
};

/** Whether a process exists, by a signal-0 probe. */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The pid a command wrote to `$PIDFILE`, with a finalizer that kills it if the operation left it running. */
const recordedPid = (root: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const pid = Number((yield* fs.readFileString(`${root}/pid`)).trim());
		assert.isAbove(pid, 1);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				if (isAlive(pid)) process.kill(pid, "SIGKILL");
			}),
		);
		return pid;
	});

/** Polls until `pid` is gone, for at most two seconds; answers whether it is gone. */
const goneSoon = (pid: number) =>
	Effect.gen(function* () {
		for (let attempt = 0; attempt < 40; attempt++) {
			if (!isAlive(pid)) return true;
			yield* Effect.sleep("50 millis");
		}
		return !isAlive(pid);
	});

const live = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(NodeServices.layer));

describe("runOperation", () => {
	it.live("a zero exit is success", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: "true" });
				assert.strictEqual(result.id, ID);
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(result.exitCode, 0);
				assert.isAtLeast(result.durationMs, 0);
			}),
		),
	);

	it.live(
		"measures the duration on the monotonic clock: a wall clock that runs backwards cannot make it negative",
		() =>
			live(
				Effect.gen(function* () {
					// Real bash needs the real clock for its timers, so `TestClock` cannot stage this. The wall
					// clock is replaced instead: every read of it is ten seconds earlier than the last, and
					// everything else (sleeping, the monotonic read) is the real clock's. A duration taken from
					// two wall-clock reads would be -10000 here.
					const real = yield* Clock.Clock;
					let wall = 1_000_000_000;
					const nextWall = () => {
						wall -= 10_000;
						return wall;
					};
					const backwards: Clock.Clock = {
						currentTimeMillisUnsafe: nextWall,
						currentTimeMillis: Effect.sync(nextWall),
						currentTimeNanosUnsafe: () => BigInt(nextWall()) * 1_000_000n,
						currentTimeNanos: Effect.sync(() => BigInt(nextWall()) * 1_000_000n),
						monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
						monotonicTimeNanos: real.monotonicTimeNanos,
						sleep: (duration) => real.sleep(duration),
					};
					const { result } = yield* run({ command: "sleep 0.05" }).pipe(Effect.provideService(Clock.Clock, backwards));
					assert.strictEqual(result.conclusion, "success");
					assert.isAtLeast(result.durationMs, 40);
					assert.isBelow(result.durationMs, 10_000);
				}),
			),
	);

	it.live("hands the spawner stdin ignored, output inherited and a kill grace", () =>
		live(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-spawn-" });
				yield* fs.makeDirectory(`${root}/workspace`);
				const commands: Array<ChildProcess.Command> = [];
				const result = yield* recording(
					runOperation(new RunOperation({ kind: "run", id: "one", name: "One", command: "true" }), {
						workspace: `${root}/workspace`,
						tempDirectory: root,
						environment: { PATH: "/usr/bin:/bin" },
						os: "Linux",
						pathPrepends: [],
						setupEnvironment: {},
					}),
					commands,
				);
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(commands.length, 1);
				expectShared(commands[0] as ChildProcess.Command);
			}),
		),
	);

	it.live("a non-zero exit is failure with its code", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: "exit 3" });
				assert.strictEqual(result.conclusion, "failure");
				assert.strictEqual(result.exitCode, 3);
			}),
		),
	);

	it.live("a failing pipeline stage fails the command", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: "false | true" });
				assert.strictEqual(result.conclusion, "failure");
				assert.strictEqual(result.exitCode, 1);
			}),
		),
	);

	it.live("an unset variable does not fail the command", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: 'echo "$NOPE" >/dev/null' });
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("runs in cwd relative to the workspace", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: 'test "$(basename "$PWD")" = sub', cwd: "sub" });
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("a missing cwd is failure with no exit code", () =>
		live(
			Effect.gen(function* () {
				const { result, log } = yield* run({
					command: "true",
					cwd: "nope",
					environment: { CANARY: "canary-value-7f3a" },
				});
				assert.strictEqual(result.conclusion, "failure");
				assert.isUndefined(result.exitCode);
				const reason = cannotStartReason(log);
				assert.notInclude(reason, "canary-value-7f3a");
			}),
		),
	);

	it.live("a command killed by a signal is failure with no exit code, and says which signal", () =>
		live(
			Effect.gen(function* () {
				const { result, log } = yield* run({ command: "kill -KILL $$" });
				assert.strictEqual(result.conclusion, "failure");
				assert.isUndefined(result.exitCode);
				assert.deepStrictEqual(
					log.filter((line) => line.message.includes("terminated")),
					[{ level: "Info", message: `Operation ${ID} was terminated by SIGKILL` }],
				);
			}),
		),
	);

	it.live("a command that cannot start logs its cause at Debug, and only under step debugging", () =>
		live(
			Effect.gen(function* () {
				const quiet = yield* run({ command: "true", cwd: "nope" });
				assert.isFalse(quiet.log.some((line) => line.level === "Debug"));
				const { log } = yield* run({
					command: "true",
					cwd: "nope",
					debug: true,
					environment: { CANARY: "canary-value-7f3a" },
				});
				const debug = log.filter((line) => line.level === "Debug");
				assert.strictEqual(debug.length, 1);
				assert.isTrue(debug[0]?.message.startsWith(`Operation ${ID} could not run, cause:`), debug[0]?.message);
				assert.notInclude(debug[0]?.message ?? "", "canary-value-7f3a");
			}),
		),
	);

	it.live("a missing bash is failure with no exit code", () =>
		live(
			Effect.gen(function* () {
				const { result, log } = yield* run({ command: "true", environment: { PATH: "/nonexistent" } });
				assert.strictEqual(result.conclusion, "failure");
				assert.isUndefined(result.exitCode);
				cannotStartReason(log);
			}),
		),
	);

	it.live("runner files that cannot be created are failure with no exit code", () =>
		live(
			Effect.gen(function* () {
				// The runner temp directory names a regular file, so nothing can be created under it.
				const { result, log } = yield* run({ command: "true", tempDirectory: (root) => `${root}/file` });
				assert.strictEqual(result.conclusion, "failure");
				assert.isUndefined(result.exitCode);
				cannotStartReason(log);
			}),
		),
	);

	it.live("a runner-file directory the command made unremovable does not change how the command ended", () =>
		live(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-locked-" });
				const temp = `${root}/temp`;
				yield* fs.makeDirectory(temp);
				// The command removes its throwaway directory's write permission, so the end of the operation cannot remove it.
				// Unlock it afterwards so the test's own temp directory can go.
				const unlock = Effect.sync(() => {
					const holder = `${temp}/silk/${ID}`;
					if (!existsSync(holder)) return;
					for (const entry of readdirSync(holder)) chmodSync(`${holder}/${entry}`, 0o755);
				});
				const { result, log } = yield* run({
					command: 'chmod 555 "$(dirname "$GITHUB_OUTPUT")"',
					tempDirectory: () => temp,
					debug: true,
				}).pipe(Effect.ensuring(unlock));
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(result.exitCode, 0);
				assert.deepStrictEqual(
					log.filter((line) => line.level === "Error"),
					[],
				);
				// The failed removal is the kit's one Debug line (its wording is the kit's, not pinned here): exactly one, at
				// Debug, and it names no path.
				const removal = log.filter((line) => line.message.includes("could not be removed"));
				assert.deepStrictEqual(
					removal.map((line) => line.level),
					["Debug"],
				);
				const text = removal.map((line) => line.message).join("\n");
				assert.notInclude(text, root);
				assert.notInclude(text, "runner-files-");
				// No path and no platform error text either: the line holds no `/` at all.
				assert.notInclude(text, "/");
			}),
		),
	);

	it.live("the command receives the job's own summary file, not a throwaway one", () =>
		live(
			Effect.gen(function* () {
				// The context's environment names `/dev/null`; the kit's throwaway stand-in would be a path in the holder.
				const { result } = yield* run({
					command: 'test "$GITHUB_STEP_SUMMARY" = /dev/null && test -z "$(printenv GITHUB_ARTIFACTS)"',
				});
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("an operation that sets the summary file itself receives its own value, and the others still the job's", () =>
		live(
			Effect.gen(function* () {
				// The plan wins over everything, a shared runner file included. In the kit a shared name is the step's own
				// whatever `set` says, so the name is left out of the shared list for this spawn.
				const { result } = yield* run({
					command: 'test "$GITHUB_STEP_SUMMARY" = /own/summary && test "$GITHUB_ARTIFACTS" = /job/artifacts',
					env: { GITHUB_STEP_SUMMARY: "/own/summary" },
					environment: { GITHUB_ARTIFACTS: "/job/artifacts" },
				});
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("an operation that sets none of the shared files receives all of the job's", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({
					command: 'test "$GITHUB_STEP_SUMMARY" = /dev/null && test "$GITHUB_ARTIFACTS" = /job/artifacts',
					env: { OTHER: "x" },
					environment: { GITHUB_ARTIFACTS: "/job/artifacts" },
				});
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("passes the plan's env", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({ command: 'test "$GREETING" = hi', env: { GREETING: "hi" } });
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("the command sees none of the action's inputs, state or credentials", () =>
		live(
			Effect.gen(function* () {
				const { result } = yield* run({
					command:
						"if env | grep -q -E '^(INPUT_|STATE_|ACTIONS_RUNTIME_TOKEN=|ACTIONS_ID_TOKEN_REQUEST_)'; then exit 1; fi",
					environment: {
						INPUT_PLAN: "{}",
						"INPUT_PLAN-ID": "pln_1",
						STATE_startTime: "1765238400000",
						ACTIONS_RUNTIME_TOKEN: "runtime-token",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
					},
				});
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("the command does not inherit this process's environment", () =>
		live(
			Effect.gen(function* () {
				assert.isDefined(process.env.VITEST);
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a bash parameter expansion, not a JS template
				const { result } = yield* run({ command: 'test -z "${VITEST+x}"' });
				assert.strictEqual(result.conclusion, "success");
			}),
		),
	);

	it.live("the command cannot write the action's output file", () =>
		live(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const actionOutput = "/nonexistent/action/output";
				// The command's runner files are throwaway ones that the end of the operation removes, so it copies what
				// they hold, beside the pid file, to be read after it ended.
				const { result, root, temp } = yield* run({
					command: [
						'test "$GITHUB_OUTPUT" != /nonexistent/action/output',
						'echo conclusion=success >> "$GITHUB_OUTPUT"',
						'copies="$(dirname "$PIDFILE")"',
						'for name in GITHUB_OUTPUT GITHUB_ENV GITHUB_PATH GITHUB_STATE; do cp "$(printenv "$name")" "$copies/copy-$name"; done',
					].join("\n"),
					environment: { GITHUB_OUTPUT: actionOutput },
				});
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(yield* fs.readFileString(`${root}/copy-GITHUB_OUTPUT`), "conclusion=success\n");
				for (const name of ["GITHUB_ENV", "GITHUB_PATH", "GITHUB_STATE"]) {
					assert.strictEqual(yield* fs.readFileString(`${root}/copy-${name}`), "");
				}
				// Lifetime: nothing the operation made in its runner-file directory outlives it.
				assert.deepStrictEqual(yield* fs.readDirectory(`${temp}/silk/${ID}`), []);
			}),
		),
	);

	it.live(
		"a timeout concludes timed_out",
		() =>
			live(
				Effect.gen(function* () {
					const { result, elapsed } = yield* run({ command: "sleep 30", timeoutSeconds: 1 });
					assert.strictEqual(result.conclusion, "timed_out");
					assert.isUndefined(result.exitCode);
					assert.isBelow(elapsed, 5_000);
				}),
			),
		20_000,
	);

	it.live(
		"a timeout reaches the command's children",
		() =>
			live(
				Effect.gen(function* () {
					const { result, root, elapsed } = yield* run({
						command: 'sleep 30 & echo $! > "$PIDFILE"; wait',
						timeoutSeconds: 1,
					});
					assert.strictEqual(result.conclusion, "timed_out");
					assert.isBelow(elapsed, 5_000);
					const pid = yield* recordedPid(root);
					assert.isTrue(yield* goneSoon(pid), `sleep (pid ${pid}) is still running`);
				}),
			),
		20_000,
	);

	it.live(
		"a command that ignores SIGTERM is still killed at its timeout",
		() =>
			live(
				Effect.gen(function* () {
					const { result, elapsed } = yield* run({ command: "trap '' TERM; sleep 30", timeoutSeconds: 1 });
					assert.strictEqual(result.conclusion, "timed_out");
					assert.isUndefined(result.exitCode);
					assert.isBelow(elapsed, 10_000);
				}),
			),
		20_000,
	);

	it.live(
		"a timeout longer than a 32-bit timer does not fire at once",
		() =>
			live(
				Effect.gen(function* () {
					const { result } = yield* run({ command: "sleep 1", timeoutSeconds: 4_000_000 });
					assert.strictEqual(result.conclusion, "success");
				}),
			),
		20_000,
	);

	it.live(
		"a background process holding the pipes does not hang the operation",
		() =>
			live(
				Effect.gen(function* () {
					const { result, root, elapsed } = yield* run({
						command: 'sleep 600 & echo $! > "$PIDFILE"; echo started >/dev/null',
					});
					assert.strictEqual(result.conclusion, "success");
					assert.strictEqual(result.exitCode, 0);
					assert.isBelow(elapsed, 15_000);
					// The stray is reaped with the command's process group.
					const pid = yield* recordedPid(root);
					assert.isTrue(yield* goneSoon(pid), `sleep (pid ${pid}) is still running`);
				}),
			),
		30_000,
	);
});

/** The repository root: where the driver below resolves `effect` and the sources from. */
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * A driver that runs one operation in its own Node process, the way an action
 * does, then lets the event loop end on its own (`Action.run` never calls
 * `process.exit`). It loads the TypeScript sources through Node's type
 * stripping, with a resolve hook that maps the sources' `.js` specifiers to
 * their `.ts` files, so it needs no loader package.
 */
const DRIVER = `
import { registerHooks } from "node:module";
registerHooks({
	resolve(specifier, context, nextResolve) {
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			if (specifier.startsWith(".") && specifier.endsWith(".js")) {
				return nextResolve(specifier.slice(0, -3) + ".ts", context);
			}
			throw error;
		}
	},
});
const { writeFileSync } = await import("node:fs");
const { NodeServices } = await import("@effect/platform-node");
const { Effect, Logger } = await import("effect");
const { RunOperation } = await import("./src/contract/plan.js");
const { runOperation } = await import("./src/operations/run.js");
const input = JSON.parse(process.env.SILK_DRIVER_INPUT);
const result = await Effect.runPromise(
	runOperation(new RunOperation(input.operation), input.context).pipe(
		Effect.provide(NodeServices.layer),
		Effect.provide(Logger.layer([])),
	),
);
writeFileSync(input.resultFile, JSON.stringify(result));
`;

describe("runOperation in an action process", () => {
	it.live(
		"a stray that leaves the process group does not keep the action alive",
		() =>
			live(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
					const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-driver-" });
					yield* fs.makeDirectory(`${root}/workspace`);
					yield* fs.makeDirectory(`${root}/temp`);
					const input = {
						operation: {
							kind: "run",
							id: ID,
							name: "Stray",
							// The stray starts a new session, so it is outside the command's process
							// group and outlives the group's termination by 30 seconds. It records its
							// pid only once it has left the group, and the command waits for that.
							command: [
								`perl -e 'use POSIX; POSIX::setsid(); open(my $f, ">", $ENV{PIDFILE}) or die; print $f "$$\\n"; close $f; exec "sleep", "30"' &`,
								'until [ -s "$PIDFILE" ]; do sleep 0.1; done',
								"echo started",
							].join("\n"),
						},
						context: {
							workspace: `${root}/workspace`,
							tempDirectory: `${root}/temp`,
							environment: { ...base, PIDFILE: `${root}/pid` },
							os: process.platform === "darwin" ? "macOS" : "Linux",
							pathPrepends: [],
							setupEnvironment: {},
						},
						resultFile: `${root}/result.json`,
					};
					const stderr = openSync(`${root}/stderr`, "w");
					yield* Effect.addFinalizer(() => Effect.sync(() => closeSync(stderr)));
					const started = yield* Clock.currentTimeMillis;
					const exited = yield* Effect.scoped(
						Effect.gen(function* () {
							const driver = yield* spawner.spawn(
								ChildProcess.make(process.execPath, ["--input-type=module", "-e", DRIVER], {
									cwd: repositoryRoot,
									env: { PATH: base.PATH, HOME: base.HOME, SILK_DRIVER_INPUT: JSON.stringify(input) },
									extendEnv: false,
									stdin: "ignore",
									stdout: "ignore",
									stderr,
								}),
							);
							return yield* Effect.timeoutOption(driver.exitCode, "15 seconds");
						}),
					);
					const elapsed = (yield* Clock.currentTimeMillis) - started;
					const pid = yield* recordedPid(root);
					const diagnostics = yield* fs.readFileString(`${root}/stderr`);
					assert.isTrue(Option.isSome(exited), `the action process was still running after ${elapsed} ms`);
					assert.strictEqual(Option.getOrThrow(exited), 0, diagnostics);
					assert.isBelow(elapsed, 10_000);
					const result = JSON.parse(yield* fs.readFileString(`${root}/result.json`)) as { conclusion: string };
					assert.strictEqual(result.conclusion, "success");
					// The stray really left the group: it is still running, and only the finalizer ends it.
					assert.isTrue(isAlive(pid), "the stray did not outlive the operation, so it proves nothing");
				}),
			),
		30_000,
	);
});
