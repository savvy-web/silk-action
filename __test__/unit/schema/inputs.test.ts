import { assert, describe, it } from "@effect/vitest";
import { ActionInput } from "@effected/github-actions";
import { Effect, Option, Redacted } from "effect";
import { INPUT_NAMES, InputError, readInputs } from "../../../src/schema/inputs.js";
import { readManifest, runnerInputs } from "../../utils/manifest.js";

/**
 * An `ActionInput` environment that records every input name looked up.
 *
 * @remarks
 * Every value reads as absent while the set of names asked for is captured.
 * The provider is dual-accept (`INPUT_`-mangled first, then verbatim), so
 * repeated prefixes are stripped rather than counted: the assertion is about
 * which INPUTS are read, not how many spellings the provider tries.
 */
const recordingEnv = (seen: Set<string>): Record<string, string> =>
	new Proxy({} as Record<string, string>, {
		get: (_target, property) => {
			if (typeof property === "string" && property.startsWith("INPUT_")) {
				seen.add(property.replace(/^(?:INPUT_)+/, "").toLowerCase());
			}
			return undefined;
		},
	});

/**
 * Inputs whose manifest default is a workflow expression (`${{ ... }}`).
 *
 * @remarks
 * The runner resolves an expression before the action starts, so the code
 * cannot mirror it: these names are skipped by the defaults comparison, and a
 * separate assertion pins each one's text.
 */
const EXPRESSION_DEFAULTS = ["token"] as const;

/** `readInputs` over a runner-shaped environment with `supplied` overrides. */
const readAsRunner = (supplied: Readonly<Record<string, string>> = {}) =>
	readInputs.pipe(Effect.provide(ActionInput.layer(runnerInputs(supplied))));

/** Why `readInputs` refused, for an environment that must be refused. */
const refusal = (supplied: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(readAsRunner(supplied));
		assert.instanceOf(error, InputError);
		return error instanceof InputError ? error.reason : undefined;
	});

describe("readInputs", () => {
	it.effect("plan-id with an https api-url is Remote", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ "plan-id": "pln_1", "api-url": "https://bot.example" });
			assert.deepStrictEqual(inputs.plan, { _tag: "Remote", planId: "pln_1", apiUrl: "https://bot.example" });
		}),
	);

	it.effect("the api-url is the normalized one parseApiUrl returns", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ "plan-id": "pln_1", "api-url": "https://bot.example/base///" });
			assert.deepStrictEqual(inputs.plan, { _tag: "Remote", planId: "pln_1", apiUrl: "https://bot.example/base" });
		}),
	);

	it.effect("plain http is accepted for a loopback host", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ "plan-id": "pln_1", "api-url": "http://localhost:8787" });
			assert.deepStrictEqual(inputs.plan, { _tag: "Remote", planId: "pln_1", apiUrl: "http://localhost:8787" });
		}),
	);

	it.effect("an inline plan is Inline and ignores api-url", () =>
		Effect.gen(function* () {
			const json = '{"id":"pln_1"}';
			const inputs = yield* readAsRunner({ plan: json, "api-url": "http://not-allowed.example" });
			assert.deepStrictEqual(inputs.plan, { _tag: "Inline", json });
		}),
	);

	for (const [supplied, reason] of [
		[{}, "no-plan"],
		[{ "plan-id": "p", plan: "{}", "api-url": "https://b.example" }, "two-plans"],
		[{ "plan-id": "p" }, "missing-api-url"],
		[{ "plan-id": "p", "api-url": "http://b.example" }, "bad-api-url"],
	] as const) {
		it.effect(`fails ${reason}`, () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* refusal(supplied), reason);
			}),
		);
	}

	it.effect("an empty plan-id is unset, as the runner publishes it", () =>
		Effect.gen(function* () {
			// The runner supplies "" for an input a workflow did not give: it must
			// not count as a second plan.
			const inputs = yield* readAsRunner({ "plan-id": "", plan: "{}" });
			assert.strictEqual(inputs.plan._tag, "Inline");
		}),
	);

	it.effect("a whitespace-only plan-id is unset, so it neither counts as a second plan nor as a plan", () =>
		Effect.gen(function* () {
			const inline = yield* readAsRunner({ "plan-id": "  \n\t ", plan: "{}" });
			assert.strictEqual(inline.plan._tag, "Inline");
			assert.strictEqual(yield* refusal({ "plan-id": "   " }), "no-plan");
		}),
	);

	it.effect("surrounding whitespace is not part of the plan id or the api-url", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ "plan-id": "  pln_x  \n", "api-url": "\t https://bot.example/ " });
			assert.deepStrictEqual(inputs.plan, { _tag: "Remote", planId: "pln_x", apiUrl: "https://bot.example" });
		}),
	);

	it.effect("a whitespace-only api-url is unset", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* refusal({ "plan-id": "pln_1", "api-url": "  " }), "missing-api-url");
		}),
	);

	it.effect("a whitespace-only plan is unset: the plan id decides", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ plan: " \n ", "plan-id": "pln_1", "api-url": "https://bot.example" });
			assert.strictEqual(inputs.plan._tag, "Remote");
			assert.strictEqual(yield* refusal({ plan: " \n " }), "no-plan");
		}),
	);

	it.effect("an inline plan is the document without its surrounding whitespace", () =>
		Effect.gen(function* () {
			const inputs = yield* readAsRunner({ plan: '\n  {"id":"pln_1"}\n' });
			assert.deepStrictEqual(inputs.plan, { _tag: "Inline", json: '{"id":"pln_1"}' });
		}),
	);

	it.effect("a whitespace-only token is unset", () =>
		Effect.gen(function* () {
			for (const blank of ["   ", "\t", "\n  \n"]) {
				const inputs = yield* readAsRunner({ plan: "{}", token: blank });
				assert.isTrue(Option.isNone(inputs.token), `a token of ${JSON.stringify(blank)} was read as set`);
			}
		}),
	);

	it.effect("a token with surrounding whitespace is used trimmed, and stays redacted", () =>
		Effect.gen(function* () {
			const secret = "ghs_distinctive-token-value";
			const inputs = yield* readAsRunner({ plan: "{}", token: `\n  ${secret}  \n` });
			assert.isTrue(Option.isSome(inputs.token));
			if (Option.isSome(inputs.token)) {
				assert.strictEqual(Redacted.value(inputs.token.value), secret);
			}
			assert.notInclude(String(inputs.token), secret);
		}),
	);

	it.effect("an empty token is None and a set token is Some, redacted", () =>
		Effect.gen(function* () {
			const none = yield* readAsRunner({ plan: "{}", token: "" });
			assert.isTrue(Option.isNone(none.token));
			const secret = "ghs_distinctive-token-value";
			const some = yield* readAsRunner({ plan: "{}", token: secret });
			assert.isTrue(Option.isSome(some.token));
			if (Option.isSome(some.token)) {
				assert.strictEqual(Redacted.value(some.token.value), secret);
			}
			// Printing the whole decoded value never shows the secret.
			assert.notInclude(String(some.token), secret);
			assert.notInclude(JSON.stringify(some), secret);
		}),
	);

	it.effect("reads the runner-mangled variable, dashes kept", () =>
		Effect.gen(function* () {
			// Spelled the way the runner publishes it — `INPUT_PLAN-ID` — rather than
			// keyed by input name. An underscore would read as absent on a real runner.
			const inputs = yield* readInputs.pipe(
				Effect.provide(ActionInput.layer({ "INPUT_PLAN-ID": "pln_1", "INPUT_API-URL": "https://bot.example" })),
			);
			assert.deepStrictEqual(inputs.plan, { _tag: "Remote", planId: "pln_1", apiUrl: "https://bot.example" });
			assert.strictEqual(ActionInput.variable("plan-id"), "INPUT_PLAN-ID");
		}),
	);
});

describe("action.yml mirror", () => {
	it("INPUT_NAMES matches the inputs action.yml declares", () => {
		const declared = readManifest().inputs.map((input) => input.name);
		assert.deepStrictEqual([...INPUT_NAMES].sort(), [...declared].sort());
	});

	it.effect("INPUT_NAMES is exactly the set readInputs reads", () =>
		Effect.gen(function* () {
			const seen = new Set<string>();
			yield* Effect.exit(readInputs.pipe(Effect.provide(ActionInput.layer(recordingEnv(seen)))));
			// Guard against the spread/ownKeys false green: an empty recording
			// compared with an empty expectation proves nothing.
			assert.isAbove(seen.size, 0, "the recorder saw no reads");
			assert.deepStrictEqual([...seen].sort(), [...INPUT_NAMES].sort());
		}),
	);

	it.effect("the code's defaults ARE the manifest's defaults", () =>
		Effect.gen(function* () {
			// Two decodes that must agree: the runner-shaped environment (every
			// input carrying its action.yml default, or "") and one where only the
			// named input is present, so the code's own fallbacks apply to the rest.
			// `plan` is supplied to both because no plan at all is itself an error.
			// A name in EXPRESSION_DEFAULTS is the runner's to resolve: it is given
			// the code's own default (absent) on the manifest side, and pinned below.
			const expression = Object.fromEntries(EXPRESSION_DEFAULTS.map((name) => [name, ""]));
			const fromManifest = yield* readAsRunner({ plan: "{}", ...expression });
			const fromCode = yield* readInputs.pipe(
				Effect.provide(ActionInput.layer({ [ActionInput.variable("plan")]: "{}" })),
			);
			assert.deepStrictEqual(fromCode, fromManifest);
		}),
	);

	it("every manifest default outside EXPRESSION_DEFAULTS is none, so the comparison above covers it", () => {
		const withDefault = readManifest()
			.inputs.filter((input) => input.hasDefault)
			.map((input) => input.name);
		assert.deepStrictEqual(withDefault, [...EXPRESSION_DEFAULTS]);
	});

	it("token's manifest default is exactly the workflow expression", () => {
		const token = readManifest().inputs.find((input) => input.name === "token");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the manifest's literal workflow expression, not a template
		assert.strictEqual(token?.default, "${{ github.token }}");
	});
});
