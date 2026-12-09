/**
 * Running one operation's command.
 *
 * @remarks
 * **Failure posture: recorded, never raised.** `runOperation` never fails and
 * never dies for an expected condition. A command that exits non-zero, runs out
 * of time or cannot start at all ends as an {@link OperationResult}; the caller
 * decides what the run does next. A command that cannot start (a missing `cwd`,
 * no `bash`, runner files that cannot be created) is `failure` with no
 * `exitCode`, plus one `Error` line naming the operation and the reason.
 *
 * The command runs as `bash --noprofile --norc -eo pipefail -c <command>`,
 * what a workflow `run:` step with `shell: bash` runs, in its own process group
 * (the spawner's default on POSIX). Its environment is built by
 * {@link buildChildEnv}, with its own throwaway runner files under
 * `<tempDirectory>/silk/<id>/`.
 *
 * Output is streamed to the log line by line and never kept: nothing a command
 * writes is retained or returned. The operation ends when `bash` exits, not
 * when its pipes close, so a background child that inherited them cannot hold
 * the operation open. What is still unread then gets {@link DRAIN} to arrive;
 * after that the process group is terminated, which also reaps a stray
 * background child.
 *
 * On `timeoutSeconds` expiry the process group is sent `SIGTERM`, then
 * `SIGKILL` if anything in it is still alive {@link KILL_GRACE} later.
 *
 * @module operations/run
 */

import { Cause, Clock, Duration, Effect, Fiber, FileSystem, Option, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { RunOperation } from "../contract/plan.js";
import { OperationResult } from "../contract/result.js";
import type { RunnerFiles } from "./child-env.js";
import { buildChildEnv, platformOf } from "./child-env.js";

/** Where and with what one operation runs. */
export interface OperationContext {
	/** The directory a relative `cwd` resolves against. */
	readonly workspace: string;
	/** The runner temp directory; each operation's runner files go under `silk/<id>/` in it. */
	readonly tempDirectory: string;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
	/** The runner context's OS name (`RUNNER_OS`). */
	readonly os: string;
}

/** How long a group that was sent `SIGTERM` has to exit before it is sent `SIGKILL`. */
const KILL_GRACE = Duration.seconds(5);

/** How long output still unread when `bash` exits has to arrive before the group is terminated. */
const DRAIN = Duration.seconds(1);

/** How an operation ended, before its duration is known. */
interface Outcome {
	readonly conclusion: "success" | "failure" | "timed_out";
	readonly exitCode?: number;
}

/** Creates `directory` holding the four runner files, each empty. */
const createRunnerFiles = (directory: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const files: RunnerFiles = {
			GITHUB_OUTPUT: path.join(directory, "output"),
			GITHUB_ENV: path.join(directory, "env"),
			GITHUB_PATH: path.join(directory, "path"),
			GITHUB_STATE: path.join(directory, "state"),
		};
		yield* fs.makeDirectory(directory, { recursive: true });
		yield* Effect.forEach(Object.values(files), (file) => fs.writeFileString(file, ""), { discard: true });
		return files;
	});

/** Writes each line of a stream to the log as it arrives, keeping none of it. */
const logLines = <E>(stream: Stream.Stream<Uint8Array, E>) =>
	Stream.decodeText(stream).pipe(
		Stream.splitLines,
		Stream.runForEach((line) => Effect.logInfo(line)),
	);

/** Spawns the command and waits for it to exit or time out. Fails only when it cannot start or be observed. */
const execute = (operation: RunOperation, context: OperationContext) =>
	Effect.scoped(
		Effect.gen(function* () {
			const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
			const path = yield* Path.Path;
			const files = yield* createRunnerFiles(path.join(context.tempDirectory, "silk", operation.id));
			const environment = buildChildEnv({
				base: context.environment,
				platform: platformOf(context.os),
				files,
				extra: operation.env ?? {},
			});
			const command = ChildProcess.make("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", operation.command], {
				...environment,
				cwd: path.resolve(context.workspace, operation.cwd ?? "."),
				stdin: "ignore",
				forceKillAfter: KILL_GRACE,
			});
			yield* Effect.logInfo(`$ ${operation.command}`);
			const handle = yield* spawner.spawn(command);
			const readers = yield* Effect.forkScoped(
				Effect.all([logLines(handle.stdout), logLines(handle.stderr)], { concurrency: "unbounded", discard: true }),
			);
			const status = yield* operation.timeoutSeconds === undefined
				? Effect.map(handle.exitStatus, Option.some)
				: Effect.timeoutOption(handle.exitStatus, Duration.seconds(operation.timeoutSeconds));
			if (Option.isNone(status)) {
				// Closing the scope terminates the process group, escalating after KILL_GRACE.
				return { conclusion: "timed_out" } satisfies Outcome;
			}
			yield* Effect.timeoutOption(Fiber.await(readers), DRAIN);
			const exit = status.value;
			if (exit._tag === "Signaled") {
				return { conclusion: "failure" } satisfies Outcome;
			}
			return { conclusion: exit.code === 0 ? "success" : "failure", exitCode: exit.code } satisfies Outcome;
		}),
	);

/**
 * Runs one `run` operation's command and reports how it ended.
 *
 * @remarks
 * Never fails. `durationMs` is measured on the `Clock`, from before the runner
 * files are created to after the process group is gone. The `Error` line
 * logged when the command cannot start names the operation id and the reason,
 * never the command's environment.
 */
export const runOperation = (
	operation: RunOperation,
	context: OperationContext,
): Effect.Effect<OperationResult, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const started = yield* Clock.currentTimeMillis;
		const outcome: Outcome = yield* execute(operation, context).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.as(Effect.logError(`Operation ${operation.id} could not run: ${Cause.squash(cause)}`), {
							conclusion: "failure",
						} satisfies Outcome),
			),
		);
		const ended = yield* Clock.currentTimeMillis;
		return new OperationResult({ id: operation.id, ...outcome, durationMs: ended - started });
	});
