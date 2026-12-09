import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PlanIdentity } from "../../../src/contract/identity.js";
import { OTHER_KEY, Plan, decodePlan, issuePaths } from "../../../src/contract/plan.js";

/**
 * The plan contract, spec section 7.1: every rule has a refusal below that
 * fails without it. The decoder is strict, so an unknown key anywhere is one
 * of those refusals.
 */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

const valid: Json = {
	$schema: PlanIdentity.$id,
	id: "pln_01JEXAMPLE",
	checkout: {
		ref: "refs/pull/128/head",
		sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51",
		depth: 1,
	},
	failFast: false,
	operations: [
		{
			kind: "run",
			id: "test-fast",
			name: "Tests (fast tier)",
			command: "pnpm run ci:test",
			timeoutSeconds: 900,
		},
	],
};

/** Overrides fields on the first operation. */
const withOp = (plan: Json, fields: Json): Json => ({
	...plan,
	operations: [{ ...plan.operations[0], ...fields }, ...plan.operations.slice(1)],
});

/** Overrides fields on the checkout. */
const withCheckout = (plan: Json, fields: Json): Json => ({
	...plan,
	checkout: { ...plan.checkout, ...fields },
});

const refusals: ReadonlyArray<readonly [string, (plan: Json) => Json]> = [
	["an unknown top-level key", (p) => ({ ...p, setup: {} })],
	["an unknown key inside an operation", (p) => withOp(p, { output: "tail" })],
	["an unknown key inside checkout", (p) => ({ ...p, checkout: { ...p.checkout, token: "x" } })],
	["a $schema that is not PlanIdentity.$id", (p) => ({ ...p, $schema: "https://example.com/plan.json" })],
	["an empty id", (p) => ({ ...p, id: "" })],
	["a ref that is not fully qualified", (p) => withCheckout(p, { ref: "main" })],
	["a sha of 39 characters", (p) => withCheckout(p, { sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a5" })],
	["an upper-case sha", (p) => withCheckout(p, { sha: "9F2C1E0B6C8D4A7F9E3B5D1C2A4F6E8B0D9C7A51" })],
	["a negative depth", (p) => withCheckout(p, { depth: -1 })],
	["a fractional depth", (p) => withCheckout(p, { depth: 1.5 })],
	["an operation id with an upper-case letter", (p) => withOp(p, { id: "Test" })],
	["an operation id starting with a dash", (p) => withOp(p, { id: "-x" })],
	["two operations with the same id", (p) => ({ ...p, operations: [p.operations[0], p.operations[0]] })],
	["an operation kind other than run", (p) => withOp(p, { kind: "sync" })],
	["an empty command", (p) => withOp(p, { command: "" })],
	["an empty name", (p) => withOp(p, { name: "" })],
	["an absolute cwd", (p) => withOp(p, { cwd: "/etc" })],
	["a cwd that climbs out", (p) => withOp(p, { cwd: "packages/../../x" })],
	["a bare .. cwd", (p) => withOp(p, { cwd: ".." })],
	["a cwd ending in a .. segment", (p) => withOp(p, { cwd: "a/.." })],
	["a cwd starting with a .. segment", (p) => withOp(p, { cwd: "../x" })],
	["a cwd that climbs out behind a newline", (p) => withOp(p, { cwd: "a\nb/../../x" })],
	["a cwd with a newline before a .. segment", (p) => withOp(p, { cwd: "a\n../x" })],
	["a cwd with a newline before a slash and a .. segment", (p) => withOp(p, { cwd: "x\n/../y" })],
	["a zero timeout", (p) => withOp(p, { timeoutSeconds: 0 })],
	["a non-string env value", (p) => withOp(p, { env: { CI: true } })],
];

describe("decodePlan", () => {
	it.effect("decodes the spec's example plan", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(valid);
			assert.strictEqual(plan.operations[0]?.id, "test-fast");
			assert.strictEqual(plan.checkout?.ref, "refs/pull/128/head");
			assert.strictEqual(plan.failFast, false);
		}),
	);

	it.effect("accepts a plan with no checkout and no operations", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan({ $schema: PlanIdentity.$id, id: "p", operations: [] });
			assert.strictEqual(plan.id, "p");
			assert.isUndefined(plan.checkout);
			assert.strictEqual(plan.operations.length, 0);
		}),
	);

	for (const [label, mutate] of refusals) {
		it.effect(`refuses ${label}`, () =>
			Effect.gen(function* () {
				// Flipped, so a defect fails the test instead of passing as a refusal.
				const error = yield* Effect.flip(decodePlan(mutate(valid)));
				assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
			}),
		);
	}

	for (const cwd of ["a..b", "..a", "a/...", ".github", "packages/a", "a/."]) {
		it.effect(`accepts the cwd ${JSON.stringify(cwd)}`, () =>
			Effect.gen(function* () {
				const plan = yield* decodePlan(withOp(valid, { cwd }));
				assert.strictEqual(plan.operations[0]?.cwd, cwd);
			}),
		);
	}

	it.effect("accepts depth 0, a nested relative cwd and a string env", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withOp(withCheckout(valid, { depth: 0 }), { cwd: "packages/a", env: { CI: "true" } }),
			);
			assert.strictEqual(plan.checkout?.depth, 0);
			assert.strictEqual(plan.operations[0]?.cwd, "packages/a");
			assert.deepStrictEqual(plan.operations[0]?.env, { CI: "true" });
		}),
	);
});

describe("issuePaths", () => {
	/** Decodes with every issue collected, so a test can see more than the first. */
	const issuesOf = (plan: Json) =>
		Effect.flip(Schema.decodeUnknownEffect(Plan, { onExcessProperty: "error", errors: "all" })(plan));

	it.effect("names the failing path, never the value", () =>
		Effect.gen(function* () {
			const paths = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { timeoutSeconds: 4.25 }))));
			assert.deepStrictEqual(paths, ["operations.0.timeoutSeconds"]);
		}),
	);

	it.effect("shows a key the contract does not define as a placeholder, never as written", () =>
		Effect.gen(function* () {
			const excess = issuePaths(yield* Effect.flip(decodePlan({ ...valid, "::error::evil": 1 })));
			assert.deepStrictEqual(excess, [OTHER_KEY]);
			const envKey = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { env: { SECRET_NAME: 7 } }))));
			assert.deepStrictEqual(envKey, [`operations.0.env.${OTHER_KEY}`]);
		}),
	);

	it.effect("a document that is not an object is the plan itself", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(issuePaths(yield* Effect.flip(decodePlan("a string"))), ["the plan itself"]);
		}),
	);

	it.effect("lists every distinct path, in order", () =>
		Effect.gen(function* () {
			const paths = issuePaths(
				yield* issuesOf(withCheckout(withOp({ ...valid, id: "" }, { kind: "x", name: 3 }), { depth: -1 })),
			);
			assert.deepStrictEqual(paths, ["id", "checkout.depth", "operations.0.kind", "operations.0.name"]);
		}),
	);
});
