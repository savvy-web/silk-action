import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { boundedSpawner, withKillGrace } from "../../../src/layers/dependency-cache.js";
import { KILL_GRACE } from "../../../src/operations/spawn.js";

/**
 * The cache is built over a spawner that gives every command a kill grace, because the kit spawns `tar` with none
 * and a `tar` that ignores `SIGTERM` would hold an abandoned restore for ever (probed on 2026-12-09: a restore
 * given a deadline never returned over a `tar` that trapped `SIGTERM`).
 */

const forceKillAfterOf = (command: ChildProcess.Command): unknown => {
	assert.strictEqual(command._tag, "StandardCommand");
	return command._tag === "StandardCommand" ? command.options.forceKillAfter : undefined;
};

describe("withKillGrace", () => {
	it("gives a command with no grace the action's own", () => {
		const bounded = withKillGrace(ChildProcess.make("tar", ["xzPf", "a.tar.gz"]));
		assert.isTrue(Duration.equals(forceKillAfterOf(bounded) as Duration.Duration, KILL_GRACE));
	});

	it("keeps the command, its arguments and its other options", () => {
		const bounded = withKillGrace(ChildProcess.make("tar", ["czPf", "a.tar.gz"], { cwd: "/work", stdin: "ignore" }));
		assert.strictEqual(bounded._tag, "StandardCommand");
		if (bounded._tag !== "StandardCommand") return;
		assert.strictEqual(bounded.command, "tar");
		assert.deepStrictEqual(bounded.args, ["czPf", "a.tar.gz"]);
		assert.strictEqual(bounded.options.cwd, "/work");
		assert.strictEqual(bounded.options.stdin, "ignore");
	});

	it("leaves a grace the command already has", () => {
		const own = Duration.millis(300);
		const bounded = withKillGrace(ChildProcess.make("tar", [], { forceKillAfter: own }));
		assert.isTrue(Duration.equals(forceKillAfterOf(bounded) as Duration.Duration, own));
	});
});

describe("boundedSpawner", () => {
	it.effect("hands the runtime's spawner the command with the grace set", () =>
		Effect.gen(function* () {
			const seen: Array<ChildProcess.Command> = [];
			const base = ChildProcessSpawner.make((command) => {
				seen.push(command);
				return Effect.die("recorded");
			});
			const exit = yield* Effect.exit(
				Effect.scoped(
					Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
						spawner.spawn(ChildProcess.make("tar", ["xzPf", "a"])),
					),
				).pipe(
					Effect.provide(
						boundedSpawner.pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, base))),
					),
				),
			);
			assert.strictEqual(exit._tag, "Failure");
			assert.strictEqual(seen.length, 1);
			const [command] = seen;
			assert.isTrue(
				Duration.equals(forceKillAfterOf(command as ChildProcess.Command) as Duration.Duration, KILL_GRACE),
			);
		}),
	);
});
