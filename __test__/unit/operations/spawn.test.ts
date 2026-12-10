import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, FileSystem, Option } from "effect";
import type { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process";
import { RunOperation } from "../../../src/contract/plan.js";
import { SetupInstall } from "../../../src/contract/setup.js";
import { buildChildEnv } from "../../../src/operations/child-env.js";
import { runOperation } from "../../../src/operations/run.js";
import { KILL_GRACE, inheritedCommand } from "../../../src/operations/spawn.js";
import { installDependencies } from "../../../src/setup/install.js";
import { stageManager } from "../../utils/package-manager.js";

/**
 * The spawn options a command and the setup phase's install share (`operations/spawn.ts`).
 *
 * @remarks
 * A test cannot tell `stdin: "ignore"` from an inherited stdin by watching a child: when the test
 * process's own stdin is `/dev/null` (a CI job, an agent) both read end-of-file at once. So these
 * tests read the command each caller hands the spawner, through a spawner that records it and
 * spawns for real.
 */

const files = {
	GITHUB_OUTPUT: "/o",
	GITHUB_ENV: "/e",
	GITHUB_PATH: "/p",
	GITHUB_STATE: "/s",
};

/** The options of a standard command; fails the test for a piped one. */
const optionsOf = (command: ChildProcess.Command): ChildProcess.CommandOptions => {
	assert.strictEqual(command._tag, "StandardCommand");
	if (command._tag !== "StandardCommand") throw new Error("unreachable");
	return command.options;
};

/** Every command spawned inside `effect` is recorded, and spawned for real. */
const recording = <A, E, R>(effect: Effect.Effect<A, E, R>, commands: Array<ChildProcess.Command>) =>
	Effect.gen(function* () {
		const real = yield* ChildProcessSpawner.ChildProcessSpawner;
		const spawner = ChildProcessSpawner.make((command) => {
			commands.push(command);
			return real.spawn(command);
		});
		return yield* effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
	});

describe("inheritedCommand", () => {
	const environment = buildChildEnv({
		base: { PATH: "/usr/bin" },
		platform: "linux",
		files,
		extra: {},
		pathPrepends: [],
	});

	it("ignores stdin, inherits stdout and stderr, and force-kills after the grace", () => {
		const options = optionsOf(inheritedCommand("tool", ["a"], { environment, cwd: "/work" }));
		assert.strictEqual(options.stdin, "ignore");
		assert.strictEqual(options.stdout, "inherit");
		assert.strictEqual(options.stderr, "inherit");
		assert.strictEqual(options.cwd, "/work");
		assert.strictEqual(options.extendEnv, false);
		assert.isTrue(Duration.equals(options.forceKillAfter as Duration.Duration, KILL_GRACE));
		assert.isTrue(Duration.equals(KILL_GRACE, Duration.seconds(5)));
	});

	it("takes a shorter grace when it is given one", () => {
		const options = optionsOf(
			inheritedCommand("tool", [], { environment, cwd: "/work", killGrace: Duration.millis(300) }),
		);
		assert.isTrue(Duration.equals(options.forceKillAfter as Duration.Duration, Duration.millis(300)));
	});
});

describe("what a command and the install hand the spawner", () => {
	const expectShared = (command: ChildProcess.Command) => {
		const options = optionsOf(command);
		assert.strictEqual(options.stdin, "ignore", "stdin is not ignored");
		assert.strictEqual(options.stdout, "inherit");
		assert.strictEqual(options.stderr, "inherit");
		assert.strictEqual(options.extendEnv, false);
		assert.isDefined(options.forceKillAfter, "no forceKillAfter: a child that ignores SIGTERM would hold the action");
	};

	it.live("a plan's command", () =>
		Effect.scoped(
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
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("the install", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-spawn-" });
				yield* fs.makeDirectory(`${root}/workspace`);
				const staged = yield* stageManager("pnpm", "#!/bin/sh\nexit 0\n");
				const commands: Array<ChildProcess.Command> = [];
				yield* recording(
					installDependencies({
						manager: { name: "pnpm", version: "1.0.0", binDir: Option.some(staged.binDir), verified: false },
						runtimes: [],
						install: new SetupInstall({ mode: "frozen", ignoreScripts: false }),
						workspace: `${root}/workspace`,
						tempDirectory: root,
						environment: { PATH: "/usr/bin:/bin" },
						platform: "linux",
						pathPrepends: [],
					}),
					commands,
				);
				assert.strictEqual(commands.length, 1);
				expectShared(commands[0] as ChildProcess.Command);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});
