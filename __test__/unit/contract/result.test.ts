import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ResultIdentity } from "../../../src/contract/identity.js";
import { OperationResult, PhaseResult, RunResult, emptyResult } from "../../../src/contract/result.js";

/**
 * The run result, spec section 7.4. What the kit owns (the identity's URL
 * derivation, the document `effected schema build` writes, drift and
 * freshness) is `pnpm schema:check` in CI and is not re-tested here.
 */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

/** The spec's example result, with a skipped operation added. */
const example: Json = {
	$schema: ResultIdentity.$id,
	planId: "pln_01JEXAMPLE",
	conclusion: "failure",
	phases: [
		{ name: "plan", conclusion: "success", durationMs: 310 },
		{ name: "checkout", conclusion: "success", durationMs: 2140 },
		{ name: "operations", conclusion: "failure", durationMs: 48260 },
	],
	checkout: { ref: "refs/pull/128/head", sha: "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51" },
	operations: [
		{ id: "test-fast", conclusion: "failure", exitCode: 1, durationMs: 48210 },
		{ id: "lint", conclusion: "skipped", durationMs: 0 },
	],
};

describe("RunResult", () => {
	it.effect("encodes to plain JSON and decodes back", () =>
		Effect.gen(function* () {
			const decoded = yield* Schema.decodeUnknownEffect(RunResult)(example);
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
			const wire = JSON.parse(JSON.stringify(encoded));
			assert.deepStrictEqual(wire, example);
			const again = yield* Schema.decodeUnknownEffect(RunResult)(wire);
			assert.deepStrictEqual(again, decoded);
		}),
	);

	it("names its hosted document", () => {
		assert.strictEqual(emptyResult.$schema, ResultIdentity.$id);
	});

	it.effect("says nothing ran in the baseline", () =>
		Effect.gen(function* () {
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(emptyResult);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), {
				$schema: ResultIdentity.$id,
				planId: "",
				conclusion: "failure",
				phases: [],
				operations: [],
			});
		}),
	);

	it.effect("refuses a conclusion of cancelled", () =>
		Effect.gen(function* () {
			const operation = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					operations: [{ id: "x", conclusion: "cancelled", durationMs: 1 }],
				}),
			);
			assert.strictEqual(operation._tag, "Failure");
			const run = yield* Effect.exit(Schema.decodeUnknownEffect(RunResult)({ ...example, conclusion: "cancelled" }));
			assert.strictEqual(run._tag, "Failure");
		}),
	);

	it.effect("refuses a run or phase conclusion the operations do not have", () =>
		Effect.gen(function* () {
			// A run is a success or a failure; skipped and timed_out belong to operations.
			const run = yield* Effect.exit(Schema.decodeUnknownEffect(RunResult)({ ...example, conclusion: "skipped" }));
			assert.strictEqual(run._tag, "Failure");
			const phase = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					phases: [{ name: "plan", conclusion: "timed_out", durationMs: 1 }],
				}),
			);
			assert.strictEqual(phase._tag, "Failure");
		}),
	);

	it.effect("refuses an unknown phase name and a payload naming any other document", () =>
		Effect.gen(function* () {
			const phase = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({
					...example,
					phases: [{ name: "install", conclusion: "success", durationMs: 1 }],
				}),
			);
			assert.strictEqual(phase._tag, "Failure");
			const other = yield* Effect.exit(
				Schema.decodeUnknownEffect(RunResult)({ ...example, $schema: "https://example.com/other.json" }),
			);
			assert.strictEqual(other._tag, "Failure");
		}),
	);

	it.effect("omits exitCode when absent", () =>
		Effect.gen(function* () {
			const skipped = new OperationResult({ id: "lint", conclusion: "skipped", durationMs: 0 });
			const encoded = yield* Schema.encodeUnknownEffect(OperationResult)(skipped);
			assert.deepStrictEqual(Object.keys(JSON.parse(JSON.stringify(encoded))).sort(), [
				"conclusion",
				"durationMs",
				"id",
			]);
		}),
	);
});

/** What a run that set up node, pnpm and an install carries. */
const setupExample: Json = {
	runtimes: [{ name: "node", version: "24.11.0" }],
	packageManager: { name: "pnpm", version: "10.20.0", integrity: `sha512.${"a".repeat(128)}`, verified: true },
	install: { mode: "frozen", ignoreScripts: true, cache: "exact" },
};

describe("RunResult setup", () => {
	const decodeStrict = Schema.decodeUnknownEffect(RunResult, { onExcessProperty: "error" });
	const refuse = (setup: Json) =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(decodeStrict({ ...example, setup }));
			assert.strictEqual(exit._tag, "Failure");
		});

	it.effect("round-trips through JSON", () =>
		Effect.gen(function* () {
			const withSetup = { ...example, setup: setupExample };
			const decoded = yield* decodeStrict(withSetup);
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withSetup);
		}),
	);

	it.effect("is absent when the plan named no setup, and the baseline has none", () =>
		Effect.gen(function* () {
			assert.isUndefined((yield* decodeStrict(example)).setup);
			assert.isUndefined(emptyResult.setup);
		}),
	);

	it.effect("holds what finished: no runtimes yet, and no package manager or install", () =>
		Effect.gen(function* () {
			const partial = (yield* decodeStrict({ ...example, setup: { runtimes: [] } })).setup;
			assert.deepStrictEqual(partial?.runtimes, []);
			assert.isUndefined(partial?.packageManager);
			assert.isUndefined(partial?.install);
		}),
	);

	it.effect("carries the tools that finished, in plan order, each with where its version came from", () =>
		Effect.gen(function* () {
			const withTools = {
				...example,
				setup: { runtimes: [], tools: [{ kind: "biome", version: "2.3.14", source: "plan" }] },
			};
			const decoded = yield* decodeStrict(withTools);
			assert.deepStrictEqual(decoded.setup?.tools, [{ kind: "biome", version: "2.3.14", source: "plan" }]);
			const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withTools);
			yield* decodeStrict({
				...example,
				setup: { runtimes: [], tools: [{ kind: "biome", version: "2.3.14", source: "config" }] },
			});
		}),
	);

	it.effect("carries bats with the libraries that were installed, an empty record for none", () =>
		Effect.gen(function* () {
			for (const libraries of [
				{},
				{ "bats-mock": "1.2.5" },
				{ "bats-support": "0.3.0", "bats-assert": "2.2.4", "bats-file": "0.4.0", "bats-mock": "1.2.5" },
			]) {
				const withBats = {
					...example,
					setup: { runtimes: [], tools: [{ kind: "bats", version: "1.14.0", libraries }] },
				};
				const decoded = yield* decodeStrict(withBats);
				assert.strictEqual(decoded.setup?.tools?.[0]?.kind, "bats");
				const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withBats);
			}
		}),
	);

	it.effect("reports Biome and bats side by side, in the order they finished, either way round", () =>
		Effect.gen(function* () {
			const biome = { kind: "biome", version: "2.3.14", source: "plan" };
			const bats = { kind: "bats", version: "1.14.0", libraries: {} };
			for (const tools of [
				[biome, bats],
				[bats, biome],
			]) {
				const withBoth = { ...example, setup: { runtimes: [], tools } };
				const decoded = yield* decodeStrict(withBoth);
				assert.deepStrictEqual(
					decoded.setup?.tools?.map((tool) => tool.kind),
					tools.map((tool) => tool.kind),
				);
				const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withBoth);
			}
		}),
	);

	it.effect("reports a download by its name and version, in the order it finished among the other tools", () =>
		Effect.gen(function* () {
			const download = { kind: "download", name: "actionlint", version: "1.7.9", verified: true };
			const biome = { kind: "biome", version: "2.3.14", source: "plan" };
			for (const tools of [
				[download],
				[biome, download],
				[download, biome, { kind: "bats", version: "1.14.0", libraries: {} }],
			]) {
				const withTools = { ...example, setup: { runtimes: [], tools } };
				const decoded = yield* decodeStrict(withTools);
				assert.deepStrictEqual(
					decoded.setup?.tools?.map((tool) => tool.kind),
					tools.map((tool) => tool.kind),
				);
				const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withTools);
			}
		}),
	);

	it.effect("refuses a download report that says more, less or something else", () =>
		Effect.gen(function* () {
			const download = (fields: Record<string, unknown>) => ({
				runtimes: [],
				tools: [{ kind: "download", ...fields }],
			});
			yield* refuse(download({ name: "actionlint", verified: false }));
			yield* refuse(download({ version: "1.7.9", verified: false }));
			yield* refuse(download({ name: "ActionLint", version: "1.7.9", verified: false }));
			yield* refuse(download({ name: "a/b", version: "1.7.9", verified: false }));
			yield* refuse(download({ name: "actionlint", version: "1/9", verified: false }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9\n", verified: false }));
			yield* refuse(download({ name: "actionlint", version: 1, verified: false }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9", verified: false, url: "https://example.test/a" }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9", verified: false, binary: "actionlint" }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9", verified: false, source: "plan" }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9", verified: false, output: "x" }));
			yield* refuse(download({ name: "actionlint", version: "1.7.9", verified: false, sha256: "ab".repeat(32) }));
		}),
	);

	it.effect("reports a build by its name, version, origin and cache, in the order it finished", () =>
		Effect.gen(function* () {
			const biome = { kind: "biome", version: "2.3.14", source: "plan" };
			for (const built of [
				{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "off" },
				{ kind: "build", name: "kcov", version: "43", origin: "runner", cache: "off" },
				{ kind: "build", name: "kcov", version: "43", origin: "cache", cache: "hit" },
				{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "miss" },
				{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "hit" },
			]) {
				for (const tools of [[built], [biome, built], [built, biome]]) {
					const withTools = { ...example, setup: { runtimes: [], tools } };
					const decoded = yield* decodeStrict(withTools);
					assert.deepStrictEqual(
						decoded.setup?.tools?.map((tool) => tool.kind),
						tools.map((tool) => tool.kind),
					);
					const encoded = yield* Schema.encodeUnknownEffect(RunResult)(decoded);
					assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), withTools);
				}
			}
		}),
	);

	it.effect("refuses a build report that says more, less or something else", () =>
		Effect.gen(function* () {
			const build = (fields: Record<string, unknown>) => ({
				...setupExample,
				tools: [{ kind: "build", ...fields }],
			});
			const complete: Record<string, string> = { name: "kcov", version: "43", origin: "build", cache: "off" };
			yield* decodeStrict({ ...example, setup: build(complete) });
			for (const missing of ["name", "version", "origin", "cache"]) {
				const { [missing]: _left, ...rest } = complete;
				yield* refuse(build(rest));
			}
			yield* refuse(build({ ...complete, origin: "auto" }));
			yield* refuse(build({ ...complete, origin: "restored" }));
			yield* refuse(build({ ...complete, origin: "Build" }));
			yield* refuse(build({ ...complete, cache: "exact" }));
			yield* refuse(build({ ...complete, cache: "partial" }));
			yield* refuse(build({ ...complete, cache: true }));
			yield* refuse(build({ ...complete, name: "KCOV" }));
			yield* refuse(build({ ...complete, name: "a/b" }));
			yield* refuse(build({ ...complete, version: "4 3" }));
			// Nothing a command or a build wrote, and nothing of what the plan carried.
			yield* refuse(build({ ...complete, verified: false }));
			yield* refuse(build({ ...complete, output: "x" }));
			yield* refuse(build({ ...complete, build: "make" }));
			yield* refuse(build({ ...complete, prefix: "/opt/x" }));
			yield* refuse(build({ ...complete, path: ["bin"] }));
		}),
	);

	it.effect("says whether a download was verified: a boolean, and nothing else is accepted in its place", () =>
		Effect.gen(function* () {
			const download = (fields: Record<string, unknown>) => ({
				runtimes: [],
				tools: [{ kind: "download", name: "actionlint", version: "1.7.9", ...fields }],
			});
			for (const verified of [true, false]) {
				const decoded = yield* decodeStrict({ ...example, setup: download({ verified }) });
				assert.deepStrictEqual(decoded.setup?.tools, [
					{ kind: "download", name: "actionlint", version: "1.7.9", verified },
				]);
			}
			// Absent says nothing, which is a different statement from `false`: the field is required.
			yield* refuse(download({}));
			for (const verified of ["true", "false", 1, 0, null, "verified"]) yield* refuse(download({ verified }));
		}),
	);

	it.effect("gives verified to no other kind of tool", () =>
		Effect.gen(function* () {
			yield* refuse({
				runtimes: [],
				tools: [{ kind: "biome", version: "2.3.14", source: "plan", verified: false }],
			});
			yield* refuse({
				runtimes: [],
				tools: [{ kind: "bats", version: "1.14.0", libraries: {}, verified: false }],
			});
		}),
	);

	it.effect("refuses the object form of the tools report", () =>
		Effect.gen(function* () {
			yield* refuse({ runtimes: [], tools: { biome: { version: "2.3.14", source: "plan" } } });
			yield* refuse({ runtimes: [], tools: { bats: { version: "1.14.0", libraries: {} } } });
			yield* refuse({ runtimes: [], tools: {} });
		}),
	);

	it.effect("refuses a bats report that says more, less or something else", () =>
		Effect.gen(function* () {
			const bats = (fields: Record<string, unknown>) => ({ runtimes: [], tools: [{ kind: "bats", ...fields }] });
			yield* refuse(bats({ version: "1.14.0" }));
			yield* refuse(bats({ libraries: {} }));
			yield* refuse(bats({ version: "latest", libraries: {} }));
			yield* refuse(bats({ version: "1.14.0", libraries: {}, source: "plan" }));
			yield* refuse(bats({ version: "1.14.0", libraries: { "bats-detik": "1.0.0" } }));
			yield* refuse(bats({ version: "1.14.0", libraries: { "bats-support": "latest" } }));
			yield* refuse(bats({ version: "1.14.0", libraries: { "bats-support": 3 } }));
			yield* refuse(bats({ version: "1.14.0", libraries: [] }));
		}),
	);

	it.effect("has no tools when none finished, and refuses a tool report that says more or less", () =>
		Effect.gen(function* () {
			assert.isUndefined((yield* decodeStrict({ ...example, setup: setupExample })).setup?.tools);
			const biome = (fields: Record<string, unknown>) => ({ runtimes: [], tools: [{ kind: "biome", ...fields }] });
			yield* refuse(biome({ version: "2.3.14", source: "auto" }));
			yield* refuse(biome({ version: "2.3.14" }));
			yield* refuse(biome({ source: "plan" }));
			yield* refuse(biome({ version: "latest", source: "plan" }));
			yield* refuse(biome({ version: "2.3.14", source: "plan", output: "x" }));
			// An empty list says nothing finished, which is an absent field.
			yield* refuse({ runtimes: [], tools: [] });
			// An entry with no kind, another tool's kind, a kind that is not offered.
			yield* refuse({ runtimes: [], tools: [{ version: "2.3.14", source: "plan" }] });
			yield* refuse({ runtimes: [], tools: [{ kind: "kcov", version: "43.0.0", source: "plan" }] });
			yield* refuse({ runtimes: [], tools: [{ kind: "bats", version: "2.3.14", source: "plan" }] });
		}),
	);

	it.effect("requires the runtimes: a setup report without them is refused", () =>
		Effect.gen(function* () {
			yield* refuse({});
			yield* refuse({ packageManager: { name: "npm", version: "11.0.0", verified: false } });
		}),
	);

	it.effect("takes a package manager without an integrity", () =>
		Effect.gen(function* () {
			const decoded = yield* decodeStrict({
				...example,
				setup: { runtimes: [], packageManager: { name: "npm", version: "11.0.0", verified: false } },
			});
			assert.isUndefined(decoded.setup?.packageManager?.integrity);
		}),
	);

	it.effect("says whether the package manager was checked: verified is required and a boolean", () =>
		Effect.gen(function* () {
			for (const verified of [true, false]) {
				const decoded = yield* decodeStrict({
					...example,
					setup: { ...setupExample, packageManager: { name: "npm", version: "11.0.0", verified } },
				});
				assert.strictEqual(decoded.setup?.packageManager?.verified, verified);
			}
			yield* refuse({ ...setupExample, packageManager: { name: "npm", version: "11.0.0" } });
			yield* refuse({ ...setupExample, packageManager: { name: "npm", version: "11.0.0", verified: "yes" } });
			yield* refuse({ ...setupExample, packageManager: { name: "npm", version: "11.0.0", verified: null } });
		}),
	);

	it("describes each verified (the package manager's and a download's) as a note of what was checked, not a re-hash", () => {
		const text = JSON.stringify(Schema.toJsonSchemaDocument(RunResult));
		// Each description is found by its own first words, and must itself hold the phrase.
		for (const start of [
			"True only when the plan gave an integrity and the package was checked against it",
			"True only when the plan gave a sha256 and the download was checked against it",
		]) {
			const found = new RegExp(`${start}[^"]*`, "u").exec(text);
			assert.isNotNull(found, start);
			assert.include(found?.[0] ?? "", "not a re-hash", start);
		}
		assert.include(text, "False when the plan gave none.");
	});

	it.effect("takes each cache outcome and no other", () =>
		Effect.gen(function* () {
			for (const cache of ["exact", "partial", "miss", "off"]) {
				yield* decodeStrict({ ...example, setup: { ...setupExample, install: { ...setupExample.install, cache } } });
			}
			yield* refuse({ ...setupExample, install: { ...setupExample.install, cache: "hit" } });
			yield* refuse({ ...setupExample, install: { mode: "frozen", ignoreScripts: true } });
		}),
	);

	it.effect("has no free-text field: a version or integrity that is not a pinned one is refused", () =>
		Effect.gen(function* () {
			yield* refuse({ ...setupExample, runtimes: [{ name: "node", version: "24.11.0\n::error::x" }] });
			yield* refuse({ ...setupExample, runtimes: [{ name: "node", version: "^24.11.0" }] });
			yield* refuse({ ...setupExample, runtimes: [{ name: "go", version: "1.25.0" }] });
			yield* refuse({ ...setupExample, packageManager: { name: "pnpm", version: "latest", verified: false } });
			yield* refuse({
				...setupExample,
				packageManager: { name: "pnpm", version: "10.20.0", integrity: "see log", verified: false },
			});
			yield* refuse({
				...setupExample,
				packageManager: { name: "pnpm", version: "10.20.0", integrity: `sha512-${"A".repeat(86)}==`, verified: false },
			});
			yield* refuse({ ...setupExample, install: { ...setupExample.install, mode: "anything" } });
		}),
	);

	it.effect("refuses an output field smuggled in under any name, at every depth", () =>
		Effect.gen(function* () {
			yield* refuse({ ...setupExample, stdout: "x" });
			yield* refuse({ ...setupExample, runtimes: [{ name: "node", version: "24.11.0", log: "x" }] });
			yield* refuse({
				...setupExample,
				packageManager: { name: "pnpm", version: "10.20.0", verified: false, output: "x" },
			});
			yield* refuse({ ...setupExample, install: { ...setupExample.install, stderr: "x" } });
		}),
	);

	it("every string in the setup part of the document is a closed set or a pattern", () => {
		// JSON Schema keys by definition name here, so find the setup property and follow its references.
		const document: Json = Schema.toJsonSchemaDocument(RunResult);
		const defs: Json = document.definitions;
		const resolve = (node: Json): Json => {
			const ref = node.$ref as string | undefined;
			return ref === undefined ? node : resolve(defs[ref.slice(ref.lastIndexOf("/") + 1)]);
		};
		const root = resolve(document.schema);
		const strings: Array<string> = [];
		const walk = (node: Json, at: string): void => {
			const schema = resolve(node);
			if (schema.type === "string") {
				strings.push(at);
				assert.isTrue(schema.enum !== undefined || schema.const !== undefined || schema.pattern !== undefined, at);
			}
			for (const [name, child] of Object.entries<Json>(schema.properties ?? {})) walk(child, `${at}.${name}`);
			if (schema.items !== undefined) walk(schema.items, `${at}[]`);
			for (const part of schema.allOf ?? []) walk(part, at);
			for (const part of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) walk(part, at);
		};
		walk(root.properties.setup, "setup");
		// A control: the walk reached the strings it should have, so it cannot pass by finding none.
		// Each kind of entry has its own `kind` and `version`, so a name can be reached twice.
		assert.deepStrictEqual([...new Set(strings)].sort(), [
			"setup.install.cache",
			"setup.install.mode",
			"setup.packageManager.integrity",
			"setup.packageManager.name",
			"setup.packageManager.version",
			"setup.runtimes[].name",
			"setup.runtimes[].version",
			"setup.tools[].cache",
			"setup.tools[].kind",
			"setup.tools[].libraries.bats-assert",
			"setup.tools[].libraries.bats-file",
			"setup.tools[].libraries.bats-mock",
			"setup.tools[].libraries.bats-support",
			"setup.tools[].name",
			"setup.tools[].origin",
			"setup.tools[].source",
			"setup.tools[].version",
		]);
		assert.notInclude(root.required, "setup");
	});
});

describe("durations", () => {
	// The published description of a duration must say what the code measures: elapsed time on a
	// monotonic clock, never the wall clock (`runOperation` and `timedPhase` use `Effect.timed`).
	for (const [name, schema] of [
		["an operation", OperationResult],
		["a phase", PhaseResult],
	] as const) {
		it(`${name} describes durationMs as monotonic elapsed time`, () => {
			const document = JSON.stringify(Schema.toJsonSchemaDocument(schema));
			assert.include(document, "monotonic clock");
		});
	}

	it("no description in the whole result document says wall clock", () => {
		assert.notMatch(JSON.stringify(Schema.toJsonSchemaDocument(RunResult)), /wall[- ]clock/i);
	});
});
