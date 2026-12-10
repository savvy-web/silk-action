import { assert, describe, it } from "@effect/vitest";
import { Cause, Duration, Effect, Exit, Option } from "effect";
import type { Probe, ProbeLimits } from "../../../src/setup/probe.js";
import { checkVersion, linesOf } from "../../../src/setup/probe.js";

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
