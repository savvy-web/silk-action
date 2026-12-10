/**
 * What a plan's command and the setup phase's dependency install share when
 * they spawn a child: its throwaway runner files and how the process is made.
 *
 * @remarks
 * Both are the repository's own code run with the action's environment
 * (`buildChildEnv`), so both get the same process: no stdin, the action's own
 * stdout and stderr (the output is unfiltered by design and the action reads
 * none of it), a process group of its own (the spawner's default on POSIX), and
 * `forceKillAfter`, without which the spawner waits for a group that ignores
 * `SIGTERM` with no limit.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module operations/spawn
 */

import { Duration, Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import type { RunnerFiles, buildChildEnv } from "./child-env.js";

/** How long a group that was sent `SIGTERM` has to exit before it is sent `SIGKILL`. */
export const KILL_GRACE = Duration.seconds(5);

/** Creates `directory` holding the four runner files, each empty, and answers their paths. */
export const createRunnerFiles = (directory: string) =>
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

/**
 * The command to spawn: `file` with `args` in `cwd`, with `environment` as its whole environment.
 *
 * @remarks
 * Spawn it inside a scope: closing the scope (interruption included) sends the
 * process group `SIGTERM` and, `killGrace` later, `SIGKILL`.
 */
export const inheritedCommand = (
	file: string,
	args: ReadonlyArray<string>,
	options: {
		readonly environment: ReturnType<typeof buildChildEnv>;
		readonly cwd: string;
		readonly killGrace?: Duration.Duration;
	},
) =>
	ChildProcess.make(file, args, {
		...options.environment,
		cwd: options.cwd,
		stdin: "ignore",
		stdout: "inherit",
		stderr: "inherit",
		forceKillAfter: options.killGrace ?? KILL_GRACE,
	});
