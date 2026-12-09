/**
 * Running one operation's command.
 *
 * @remarks
 * **Failure posture: recorded, never raised.** `runOperation` never fails and
 * never dies for an expected condition. A command that exits non-zero, runs out
 * of time or cannot start at all ends as an {@link OperationResult}; the caller
 * decides what the run does next. A command that cannot start (a missing `cwd`,
 * no `bash`, runner files that cannot be created) is `failure` with no
 * `exitCode`, plus one `Error` line naming the operation and the reason (and,
 * under step debugging, the whole cause at `Debug`). A command killed by a
 * signal is `failure` with no `exitCode`, and one `Info` line names the signal.
 *
 * The command runs as `bash --noprofile --norc -eo pipefail -c <command>`,
 * what a workflow `run:` step with `shell: bash` runs, in its own process group
 * (the spawner's default on POSIX). Its environment is built by
 * {@link buildChildEnv}, with its own throwaway runner files under
 * `<tempDirectory>/silk/<id>/`.
 *
 * **Output is inherited, and therefore unfiltered.** The command writes
 * straight to the action's own stdout and stderr, the descriptors the runner
 * reads, as a `run:` step does: workflow commands it prints (`::notice::`,
 * `::add-mask::`, ...) take effect. That is the owner's decision of
 * 2026-12-08; the plan is trusted. The action reads, keeps and returns none of
 * it, and no pipe joins it to the command.
 *
 * The operation ends when `bash` exits. On `timeoutSeconds` expiry the process
 * group is sent `SIGTERM`, then `SIGKILL` if anything in it is still alive
 * {@link KILL_GRACE} later.
 *
 * **Stray background processes.** One still inside the command's process group
 * when `bash` exits is terminated with the group, by the same `SIGTERM` then
 * `SIGKILL`. One that left the group (`setsid`, a daemon) is left running and
 * not waited for; holding no pipe of the action's, it cannot keep the action's
 * process alive.
 *
 * @module operations/run
 */

import { Cause, Duration, Effect, FileSystem, Option, Path } from "effect";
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
	/** The runner context's OS name (`RUNNER_OS`), which names the platform the command's environment is built for. */
	readonly os: string;
	/** Directories the setup phase put in front of the command's `PATH`, first wins; empty when there was no setup. */
	readonly pathPrepends: ReadonlyArray<string>;
}

/** How long a group that was sent `SIGTERM` has to exit before it is sent `SIGKILL`. */
const KILL_GRACE = Duration.seconds(5);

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
				pathPrepends: context.pathPrepends,
			});
			const command = ChildProcess.make("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", operation.command], {
				...environment,
				cwd: path.resolve(context.workspace, operation.cwd ?? "."),
				stdin: "ignore",
				stdout: "inherit",
				stderr: "inherit",
				forceKillAfter: KILL_GRACE,
			});
			yield* Effect.logInfo(`$ ${operation.command}`);
			const handle = yield* spawner.spawn(command);
			const status = yield* operation.timeoutSeconds === undefined
				? Effect.map(handle.exitStatus, Option.some)
				: Effect.timeoutOption(handle.exitStatus, Duration.seconds(operation.timeoutSeconds));
			if (Option.isNone(status)) {
				// Closing the scope terminates the process group, escalating after KILL_GRACE.
				return { conclusion: "timed_out" } satisfies Outcome;
			}
			const exit = status.value;
			if (exit._tag === "Signaled") {
				// Otherwise an out-of-memory kill is a bare `failure` with no exit code.
				yield* Effect.logInfo(`Operation ${operation.id} was terminated by ${exit.signal}`);
				return { conclusion: "failure" } satisfies Outcome;
			}
			return { conclusion: exit.code === 0 ? "success" : "failure", exitCode: exit.code } satisfies Outcome;
		}),
	);

/**
 * Runs one `run` operation's command and reports how it ended.
 *
 * @remarks
 * Never fails. `durationMs` is measured with `Effect.timed`, which reads the
 * clock's monotonic time, from before the runner files are created to after
 * the process group is gone, so a wall clock set back mid-command cannot make
 * it negative. The `Error` line logged when the command cannot start names the
 * operation id and the reason, never the command's environment.
 */
export const runOperation = (
	operation: RunOperation,
	context: OperationContext,
): Effect.Effect<OperationResult, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const [duration, outcome]: readonly [Duration.Duration, Outcome] = yield* Effect.timed(
			execute(operation, context).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.as(
								Effect.logError(`Operation ${operation.id} could not run: ${Cause.squash(cause)}`).pipe(
									Effect.andThen(
										Effect.logDebug(`Operation ${operation.id} could not run, cause:\n${Cause.pretty(cause)}`),
									),
								),
								{ conclusion: "failure" } satisfies Outcome,
							),
				),
			),
		);
		return new OperationResult({ id: operation.id, ...outcome, durationMs: Math.round(Duration.toMillis(duration)) });
	});
