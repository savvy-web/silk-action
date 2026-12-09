import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Logger } from "effect";
import { RunOperation } from "../../../src/contract/plan.js";
import type { OperationContext } from "../../../src/operations/run.js";
import { runOperation } from "../../../src/operations/run.js";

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
	/** Drop every log line instead of recording it (the 40 MB case). */
	readonly quiet?: boolean;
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
			id: "op",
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
		};
		const log: Array<LogLine> = [];
		const recorder = Logger.make<unknown, void>(({ logLevel, message }) => {
			log.push({ level: logLevel, message: Array.isArray(message) ? message.join(" ") : String(message) });
		});
		const started = yield* Clock.currentTimeMillis;
		const result = yield* runOperation(operation, context).pipe(
			Effect.provide(Logger.layer(arrange.quiet === true ? [] : [recorder])),
		);
		const elapsed = (yield* Clock.currentTimeMillis) - started;
		return { result, log, root, temp, elapsed };
	});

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
				assert.strictEqual(result.id, "op");
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(result.exitCode, 0);
				assert.isAtLeast(result.durationMs, 0);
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
				const { result } = yield* run({ command: 'echo "$NOPE"' });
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
				const errors = log.filter((line) => line.level === "Error");
				assert.strictEqual(errors.length, 1);
				assert.include(errors[0]?.message, "op");
				assert.notInclude(errors[0]?.message, "canary-value-7f3a");
			}),
		),
	);

	it.live("a missing bash is failure with no exit code", () =>
		live(
			Effect.gen(function* () {
				const { result, log } = yield* run({ command: "true", environment: { PATH: "/nonexistent" } });
				assert.strictEqual(result.conclusion, "failure");
				assert.isUndefined(result.exitCode);
				const errors = log.filter((line) => line.level === "Error");
				assert.strictEqual(errors.length, 1);
				assert.include(errors[0]?.message, "op");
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
				assert.strictEqual(log.filter((line) => line.level === "Error").length, 1);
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
				const { result, temp } = yield* run({
					command: 'test "$GITHUB_OUTPUT" != /nonexistent/action/output; echo conclusion=success >> "$GITHUB_OUTPUT"',
					environment: { GITHUB_OUTPUT: actionOutput },
				});
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(yield* fs.readFileString(`${temp}/silk/op/output`), "conclusion=success\n");
				for (const name of ["env", "path", "state"]) {
					assert.strictEqual(yield* fs.readFileString(`${temp}/silk/op/${name}`), "");
				}
			}),
		),
	);

	it.live("streams the command's output to the log", () =>
		live(
			Effect.gen(function* () {
				const { log } = yield* run({ command: "echo to-stdout; echo to-stderr >&2" });
				const messages = log.map((line) => line.message);
				assert.include(messages, "to-stdout");
				assert.include(messages, "to-stderr");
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
						command: 'sleep 600 & echo $! > "$PIDFILE"; echo started',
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

	it.live(
		"a command printing 40 MB completes",
		() =>
			live(
				Effect.gen(function* () {
					const { result } = yield* run({
						command: "head -c 40000000 /dev/zero | tr '\\0' 'x' | fold -w 200",
						quiet: true,
					});
					assert.strictEqual(result.conclusion, "success");
				}),
			),
		60_000,
	);
});
