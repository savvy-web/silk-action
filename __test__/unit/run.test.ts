import { assert, describe, it } from "@effect/vitest";
import { Cause, Duration, Effect, Exit, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { OperationResult, PhaseResult } from "../../src/contract/result.js";
import type { RunState } from "../../src/run.js";
import { emptyRun, timedPhase, toResult, withPhase } from "../../src/run.js";

const phase = (name: PhaseResult["name"], conclusion: PhaseResult["conclusion"]): PhaseResult =>
	new PhaseResult({ name, conclusion, durationMs: 1 });

const operation = (id: string, conclusion: OperationResult["conclusion"]): OperationResult =>
	new OperationResult({ id, conclusion, durationMs: 1 });

const succeeded: RunState = {
	...emptyRun,
	planId: "pln_1",
	phases: [phase("plan", "success"), phase("operations", "success")],
	operations: [operation("a", "success"), operation("b", "skipped")],
};

describe("emptyRun and withPhase", () => {
	it("starts with nothing", () => {
		assert.deepStrictEqual(emptyRun, { planId: "", phases: [], operations: [] });
	});

	it("appends a phase and leaves the rest of the state alone", () => {
		const next = withPhase(succeeded, phase("setup", "success"));
		assert.deepStrictEqual(
			next.phases.map((entry) => entry.name),
			["plan", "operations", "setup"],
		);
		assert.strictEqual(next.planId, "pln_1");
		assert.strictEqual(next.operations, succeeded.operations);
		assert.strictEqual(succeeded.phases.length, 2);
	});
});

describe("toResult", () => {
	it("an interim result never claims success", () => {
		assert.strictEqual(toResult(succeeded, { final: false }).conclusion, "failure");
		assert.strictEqual(toResult(emptyRun, { final: false }).conclusion, "failure");
	});

	it("a final result of a state that succeeded is success", () => {
		assert.strictEqual(toResult(succeeded, { final: true }).conclusion, "success");
	});

	it("a final result is a failure when a phase failed", () => {
		const state = { ...succeeded, phases: [phase("plan", "success"), phase("checkout", "failure")] };
		assert.strictEqual(toResult(state, { final: true }).conclusion, "failure");
	});

	for (const conclusion of ["failure", "timed_out"] as const) {
		it(`a final result is a failure when an operation is ${conclusion}`, () => {
			const state = { ...succeeded, operations: [operation("a", "success"), operation("b", conclusion)] };
			assert.strictEqual(toResult(state, { final: true }).conclusion, "failure");
		});
	}

	it("carries every field of the state, and the checkout only when there is one", () => {
		const result = toResult(succeeded, { final: true });
		assert.strictEqual(result.planId, "pln_1");
		assert.deepStrictEqual(result.phases, succeeded.phases);
		assert.deepStrictEqual(result.operations, succeeded.operations);
		assert.isFalse("checkout" in result);
		const landed = toResult({ ...succeeded, checkout: { ref: "refs/heads/x", sha: "abc" } }, { final: true });
		assert.deepStrictEqual(landed.checkout, { ref: "refs/heads/x", sha: "abc" });
	});
});

describe("timedPhase", () => {
	it.effect("measures a phase on the clock and names it", () =>
		Effect.gen(function* () {
			const fiber = yield* timedPhase("checkout", Effect.sleep(Duration.millis(1500)).pipe(Effect.as("done"))).pipe(
				Effect.forkChild,
			);
			yield* TestClock.adjust(Duration.millis(1500));
			const timed = yield* Fiber.join(fiber);
			assert.deepStrictEqual(timed.outcome, Result.succeed("done"));
			const result = timed.phase("success");
			assert.strictEqual(result.name, "checkout");
			assert.strictEqual(result.conclusion, "success");
			assert.strictEqual(result.durationMs, 1500);
		}),
	);

	it.effect("is not moved by a wall clock set back during the phase", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(10_000);
			// `setTime` backwards moves the wall clock and leaves the monotonic one where it was: a
			// duration read from the wall clock would be -8000 here.
			const timed = yield* timedPhase("operations", TestClock.setTime(2_000));
			assert.strictEqual(timed.phase("success").durationMs, 0);
		}),
	);

	it.effect("rounds to whole milliseconds", () =>
		Effect.gen(function* () {
			const up = yield* timedPhase("plan", TestClock.setTime(1_500.6));
			assert.strictEqual(up.phase("success").durationMs, 1501);
			const down = yield* timedPhase("plan", TestClock.setTime(3_000.4));
			assert.strictEqual(down.phase("success").durationMs, 1500);
		}),
	);

	it.effect("catches only the typed failure", () =>
		Effect.gen(function* () {
			const timed = yield* timedPhase("plan", Effect.fail("boom"));
			assert.deepStrictEqual(timed.outcome, Result.fail("boom"));
			assert.strictEqual(timed.phase("failure").conclusion, "failure");
		}),
	);
});

describe("timedPhase passes a defect and an interruption through", () => {
	it.effect("a defect reaches the exit as a defect, not as a failed outcome", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(timedPhase("plan", Effect.die(new Error("a bug"))));
			assert.isTrue(Exit.isFailure(exit));
			if (Exit.isFailure(exit)) {
				assert.isTrue(Cause.hasDies(exit.cause));
				assert.isFalse(Cause.hasFails(exit.cause));
			}
		}),
	);

	it.effect("an interruption stays an interruption, so a cancelled run is still cancelled", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(timedPhase("operations", Effect.never));
			yield* Effect.yieldNow;
			yield* Fiber.interrupt(fiber);
			const exit = yield* Fiber.await(fiber);
			assert.isTrue(Exit.isFailure(exit));
			if (Exit.isFailure(exit)) assert.isTrue(Cause.hasInterrupts(exit.cause));
			// Interrupted from inside the effect too: it is not turned into a typed outcome.
			const inside = yield* Effect.exit(timedPhase("operations", Effect.interrupt));
			assert.isTrue(Exit.isFailure(inside));
			if (Exit.isFailure(inside)) assert.isTrue(Cause.hasInterrupts(inside.cause));
		}),
	);
});

describe("the setup report", () => {
	const report = { runtimes: [{ name: "node" as const, version: "22.11.0" }] };

	it("is in the result when the state has one", () => {
		const result = toResult({ ...succeeded, setup: report }, { final: true });
		assert.deepStrictEqual(result.setup, report);
		assert.deepStrictEqual(toResult({ ...succeeded, setup: report }, { final: false }).setup, report);
	});

	it("is left out of the result when the state has none", () => {
		assert.isFalse("setup" in toResult(succeeded, { final: true }));
		assert.isFalse("setup" in toResult(succeeded, { final: false }));
	});
});
