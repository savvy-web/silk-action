import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Cause, Duration, Effect, Exit, Option } from "effect";
import type { Host } from "../../../src/setup/host.js";
import type { Probe, ProbeLimits } from "../../../src/setup/probe.js";
import { checkVersion, linesOf, probeVersion } from "../../../src/setup/probe.js";
import { stageRuntime } from "../../utils/runtimes.js";

const LIMITS: ProbeLimits = { timeout: Duration.seconds(30), killGrace: Duration.seconds(2) };

/** Parses the way a bare `--version` report does: one line, taken as it is. */
const bare = (text: string): Option.Option<string> => {
	const lines = linesOf(text);
	return lines.length === 1 ? Option.some(lines[0] ?? "") : Option.none();
};

const check = (outcome: Probe, expected = "1.2.3") =>
	Effect.exit(checkVersion("The installed thing", LIMITS, bare, expected, outcome));

const messageOf = (exit: Exit.Exit<void, string>): string => {
	assert.isTrue(Exit.isFailure(exit), "expected the check to fail");
	return Exit.isFailure(exit) ? Option.getOrThrow(Cause.findErrorOption(exit.cause)) : "";
};

/**
 * Every outcome a probe can have. `checkVersion` must rule on each of them, so a variant added to `Probe` has to
 * be added here too, and this fails to compile until it is (and `checkVersion` fails to compile until it rules on it).
 */
type MutuallyExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : A) : B;
const _everyOutcomeIsListed: MutuallyExact<
	Probe["_tag"],
	"Reported" | "TooLong" | "Failed" | "Signaled" | "TimedOut" | "CouldNotRun"
> = true;

describe("checkVersion", () => {
	it("every outcome of a probe is ruled on", () => {
		assert.isTrue(_everyOutcomeIsListed);
	});

	it.effect("passes the version asked for", () =>
		Effect.gen(function* () {
			assert.isTrue(Exit.isSuccess(yield* check({ _tag: "Reported", text: "1.2.3\n" })));
		}),
	);

	it.effect("refuses a report that cannot be read, without echoing it", () =>
		Effect.gen(function* () {
			const message = messageOf(yield* check({ _tag: "Reported", text: "1.2.3\nHOSTILE\n" }));
			assert.include(message, "could not be read");
			assert.notInclude(message, "HOSTILE");
		}),
	);

	it.effect("refuses another version, naming both", () =>
		Effect.gen(function* () {
			const message = messageOf(yield* check({ _tag: "Reported", text: "1.2.4\n" }));
			assert.include(message, "1.2.4");
			assert.include(message, "1.2.3");
		}),
	);

	for (const [outcome, says] of [
		[{ _tag: "TooLong" }, "could not be read"],
		[{ _tag: "Failed", code: 7 }, "exit code 7"],
		[{ _tag: "Signaled" }, "stopped by a signal"],
		[{ _tag: "TimedOut" }, "did not answer within 30 seconds"],
		[{ _tag: "CouldNotRun" }, "could not be run"],
	] as const satisfies ReadonlyArray<readonly [Probe, string]>) {
		it.effect(`refuses ${outcome._tag}: ${says}`, () =>
			Effect.gen(function* () {
				const message = messageOf(yield* check(outcome));
				assert.include(message, "The installed thing");
				assert.include(message, says);
			}),
		);
	}
});

/** The probe over a real child: the bounds of what it reads and what it ignores, through the kit's `Run.collect`. */
describe("probeVersion", () => {
	const HOST: Host = { platform: "linux", arch: "x64" };

	/** Runs a staged script as the probe and answers how it ended. The script's own shell builtins only: the environment is empty. */
	const probed = (body: string, limits: ProbeLimits = LIMITS) =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageRuntime("node", `#!/bin/sh\n${body}\n`);
				return yield* probeVersion(`${staged.binDir}/node`, { host: HOST, environment: {}, cwd: tmpdir(), limits });
			}),
		).pipe(Effect.provide(NodeServices.layer));

	/** The shell spelling of writing `count` bytes of `byte` to a stream. */
	const bytes = (count: number, target = "") => `printf '%${count}s' ''${target}`;

	it.live("a report of exactly 1024 bytes is read in full", () =>
		Effect.gen(function* () {
			const outcome = yield* probed(bytes(1024));
			assert.strictEqual(outcome._tag, "Reported");
			assert.strictEqual(outcome._tag === "Reported" ? outcome.text.length : -1, 1024);
		}),
	);

	it.live("a report of 1025 bytes is too long, with nothing of it kept", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed(bytes(1025)), { _tag: "TooLong" });
		}),
	);

	it.live("stderr is ignored and not counted: 200 KB of it beside a short report is still the report", () =>
		Effect.gen(function* () {
			const noise = `i=0; while [ $i -lt 2000 ]; do ${bytes(100, " >&2")}; i=$((i+1)); done`;
			assert.deepStrictEqual(yield* probed(`${noise}\nprintf 'v1.2.3\\n'`), { _tag: "Reported", text: "v1.2.3\n" });
		}),
	);

	it.live("a non-zero exit is Failed with its code, and what it printed is not in the answer", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed("printf 'SECRET'; printf 'SECRET' >&2; exit 7"), {
				_tag: "Failed",
				code: 7,
			});
		}),
	);

	it.live("a child ended by a signal it sent itself is Signaled", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed("kill -KILL $$"), { _tag: "Signaled" });
		}),
	);

	it.live("a binary that is not there could not be run", () =>
		Effect.gen(function* () {
			const outcome = yield* probeVersion("/nonexistent/silk-probe/bin", {
				host: HOST,
				environment: {},
				cwd: tmpdir(),
				limits: LIMITS,
			}).pipe(Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(outcome, { _tag: "CouldNotRun" });
		}),
	);

	it.live("a child that outlives the deadline is TimedOut", () =>
		Effect.gen(function* () {
			const limits = { timeout: Duration.millis(300), killGrace: Duration.millis(200) };
			assert.deepStrictEqual(yield* probed("while :; do :; done", limits), { _tag: "TimedOut" });
		}),
	);
});
