/**
 * A spawner that records each command it is handed and spawns it for real, and what a command and the setup phase's
 * install must hand it.
 *
 * Helper code only, never a test.
 *
 * @remarks
 * A test cannot tell `stdin: "ignore"` from an inherited stdin by watching a child: when the test process's own stdin is
 * `/dev/null` (a CI job, an agent) both read end-of-file at once. So these read the command each caller hands the
 * spawner.
 */

import { assert } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** The options of a standard command; fails the test for a piped one. */
export const optionsOf = (command: ChildProcess.Command): ChildProcess.CommandOptions => {
	assert.strictEqual(command._tag, "StandardCommand");
	if (command._tag !== "StandardCommand") throw new Error("unreachable");
	return command.options;
};

/** Every command spawned inside `effect` is recorded, and spawned for real. */
export const recording = <A, E, R>(effect: Effect.Effect<A, E, R>, commands: Array<ChildProcess.Command>) =>
	Effect.gen(function* () {
		const real = yield* ChildProcessSpawner.ChildProcessSpawner;
		const spawner = ChildProcessSpawner.make((command) => {
			commands.push(command);
			return real.spawn(command);
		});
		return yield* effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
	});

/** What a plan's command and the install share: stdin ignored, output inherited, the parent's environment out, a kill grace. */
export const expectShared = (command: ChildProcess.Command) => {
	const options = optionsOf(command);
	assert.strictEqual(options.stdin, "ignore", "stdin is not ignored");
	assert.strictEqual(options.stdout, "inherit");
	assert.strictEqual(options.stderr, "inherit");
	assert.strictEqual(options.extendEnv, false);
	assert.isDefined(options.forceKillAfter, "no forceKillAfter: a child that ignores SIGTERM would hold the action");
};

/**
 * Runs `effect` with each command it spawns having its stdout and stderr piped instead of inherited, and read: what the
 * child printed goes here and not to the test run's own output, and the test can say it was printed.
 */
export const capturingOutput = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const real = yield* ChildProcessSpawner.ChildProcessSpawner;
		// The test's own scope: the readers outlive the child's, so what it wrote just before it exited is still read.
		const outer = yield* Effect.scope;
		const captured: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
		const spawner = ChildProcessSpawner.make((command) =>
			Effect.gen(function* () {
				assert.strictEqual(command._tag, "StandardCommand");
				if (command._tag !== "StandardCommand") throw new Error("unreachable");
				const handle = yield* real.spawn(
					ChildProcess.make(command.command, command.args, { ...command.options, stdout: "pipe", stderr: "pipe" }),
				);
				const read = (stream: "stdout" | "stderr") =>
					handle[stream].pipe(
						Stream.decodeText(),
						Stream.runForEach((text) =>
							Effect.sync(() => {
								captured[stream] += text;
							}),
						),
					);
				yield* Effect.forkIn(read("stdout"), outer);
				yield* Effect.forkIn(read("stderr"), outer);
				return handle;
			}),
		);
		const exit = yield* Effect.exit(
			effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
		);
		return { exit, captured };
	});
