import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PlanIdentity } from "../../../src/contract/identity.js";
import type { IssuePath } from "../../../src/contract/plan.js";
import { KEY_ELLIPSIS, MAX_KEY_LENGTH, Plan, boundKey, decodePlan, issuePaths } from "../../../src/contract/plan.js";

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

	const key = (name: string) => ({ _tag: "Key", name }) as const;
	const index = (at: number) => ({ _tag: "Index", index: at }) as const;
	const other = (name: string) => ({ _tag: "Other", name }) as const;

	/** The paths a plan with this extra top-level key decodes to. */
	const pathsOfExcess = (name: string) =>
		Effect.map(Effect.flip(decodePlan({ ...valid, [name]: 1 })), (error) => issuePaths(error));

	it.effect("names the failing path as structure, never the value", () =>
		Effect.gen(function* () {
			const paths = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { timeoutSeconds: 4.25 }))));
			assert.deepStrictEqual(paths, [[key("operations"), index(0), key("timeoutSeconds")]]);
			assert.notInclude(JSON.stringify(paths), "4.25");
		}),
	);

	it.effect("carries a key the contract does not define as data, as written", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* pathsOfExcess("nme"), [[other("nme")]]);
			const envKey = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { env: { SECRET_NAME: 7 } }))));
			assert.deepStrictEqual(envKey, [[key("operations"), index(0), key("env"), other("SECRET_NAME")]]);
		}),
	);

	it.effect("carries a hostile key verbatim: it is data, and each sink makes it inert", () =>
		Effect.gen(function* () {
			for (const name of [
				"a\n::error::x",
				"::stop-commands::x",
				"%0A::warning::x",
				"`b`",
				"<script>",
				"a|b",
				"@mention",
				"",
			]) {
				assert.deepStrictEqual(yield* pathsOfExcess(name), [[other(name)]], JSON.stringify(name));
			}
		}),
	);

	it.effect("tests a key by name, not by depth: a contract name out of place is a Key", () =>
		Effect.gen(function* () {
			// Documented behaviour: `command` is a field of an operation, `id` of the plan and the operation.
			assert.deepStrictEqual(yield* pathsOfExcess("command"), [[key("command")]]);
			const envId = issuePaths(yield* Effect.flip(decodePlan(withOp(valid, { env: { id: 7 } }))));
			assert.deepStrictEqual(envId, [[key("operations"), index(0), key("env"), key("id")]]);
			// A name no contract field spells is Other at every depth.
			assert.deepStrictEqual(yield* pathsOfExcess("Command"), [[other("Command")]]);
		}),
	);

	it.effect("a document that is not an object is the plan itself: the empty path", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(issuePaths(yield* Effect.flip(decodePlan("a string"))), [[]]);
		}),
	);

	it.effect("lists every distinct path, in order, once", () =>
		Effect.gen(function* () {
			const paths = issuePaths(
				yield* issuesOf(withCheckout(withOp({ ...valid, id: "" }, { kind: "x", name: 3 }), { depth: -1 })),
			);
			assert.deepStrictEqual(paths, [
				[key("id")],
				[key("checkout"), key("depth")],
				[key("operations"), index(0), key("kind")],
				[key("operations"), index(0), key("name")],
			]);
			// Two keys that bound to the same text are one location.
			const longer = issuePaths(
				yield* issuesOf({
					...valid,
					[`${"k".repeat(MAX_KEY_LENGTH + 5)}1`]: 1,
					[`${"k".repeat(MAX_KEY_LENGTH + 5)}2`]: 1,
				}),
			);
			assert.deepStrictEqual(longer, [
				[other(`${"k".repeat(MAX_KEY_LENGTH)}${KEY_ELLIPSIS}`)],
			] satisfies ReadonlyArray<IssuePath>);
		}),
	);

	it.effect("bounds an unknown key, so a 10 kB key is one short segment", () =>
		Effect.gen(function* () {
			const paths = yield* pathsOfExcess("x".repeat(10_000));
			assert.deepStrictEqual(paths, [[other(`${"x".repeat(MAX_KEY_LENGTH)}${KEY_ELLIPSIS}`)]]);
			assert.isBelow(JSON.stringify(paths).length, 200);
		}),
	);
});

describe("boundKey", () => {
	it("keeps a key of up to 64 characters and cuts a longer one to 64 then an ellipsis", () => {
		assert.strictEqual(MAX_KEY_LENGTH, 64);
		assert.strictEqual(KEY_ELLIPSIS, "\u2026");
		assert.strictEqual(boundKey(""), "");
		assert.strictEqual(boundKey("a".repeat(63)), "a".repeat(63));
		assert.strictEqual(boundKey("a".repeat(64)), "a".repeat(64));
		assert.strictEqual(boundKey("a".repeat(65)), `${"a".repeat(64)}\u2026`);
	});

	it("counts characters, not UTF-16 units, so a surrogate pair is never cut in two", () => {
		const pair = "\u{1F600}";
		assert.strictEqual(boundKey(pair.repeat(64)), pair.repeat(64));
		assert.strictEqual(boundKey(pair.repeat(65)), `${pair.repeat(64)}\u2026`);
		// The cut falls between whole code points: re-encoding is lossless.
		assert.strictEqual(Array.from(boundKey(pair.repeat(70))).length, 65);
	});
});
