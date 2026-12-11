import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PlanIdentity } from "../../../src/contract/identity.js";
import type { IssuePath } from "../../../src/contract/plan.js";
import * as planContract from "../../../src/contract/plan.js";
import {
	KEY_ELLIPSIS,
	KNOWN_KEYS,
	MAX_KEY_LENGTH,
	Plan,
	boundKey,
	decodePlan,
	issuePaths,
} from "../../../src/contract/plan.js";
import * as setupContract from "../../../src/contract/setup.js";
import { EXACT_VERSION, INTEGRITY, MAX_TOOLS, NAMESPACE } from "../../../src/contract/setup.js";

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
	["an unknown top-level key", (p) => ({ ...p, tools: [] })],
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

/** A setup that names everything: both the runtime and the package manager it needs, and an install. */
const setupFull: Json = {
	runtimes: [{ name: "node", version: "24.11.0" }],
	packageManager: { name: "pnpm", version: "12.10.1", integrity: `sha512.${"a".repeat(128)}` },
	install: { mode: "frozen", ignoreScripts: true },
};

/** The paths a plan refused for `plan` decodes to. */
const refusedAt = (plan: Json) =>
	Effect.map(Effect.flip(decodePlan(plan)), (error) => {
		assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
		return issuePaths(error);
	});

describe("setup and cache", () => {
	const withSetup = (setup: Json): Json => ({ ...valid, setup });
	/** A download entry that decodes, with `fields` laid over it. */
	const download = (fields: Json): Json => ({
		kind: "download",
		name: "tool",
		version: "1.0.0",
		format: "tar",
		url: "https://example.test/tool.tar.gz",
		binary: "tool",
		...fields,
	});
	/** A build entry that decodes, with `fields` laid over it. */
	const build = (fields: Json): Json => ({
		kind: "build",
		name: "kcov",
		version: "43",
		build: "make install",
		check: '"$SILK_TOOL_PREFIX/bin/kcov" --version',
		...fields,
	});
	const withCache = (cache: Json, setup: Json = setupFull): Json => ({ ...valid, setup, cache });
	const key = (name: string) => ({ _tag: "Key", name }) as const;
	const index = (at: number) => ({ _tag: "Index", index: at }) as const;
	const other = (name: string) => ({ _tag: "Other", name }) as const;

	it.effect("decodes a plan with a full setup and a cache", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withCache({ write: "deps", read: ["deps", "main"] }));
			assert.strictEqual(plan.setup?.runtimes?.[0]?.version, "24.11.0");
			assert.strictEqual(plan.setup?.packageManager?.name, "pnpm");
			assert.strictEqual(plan.setup?.install?.ignoreScripts, true);
			assert.strictEqual(plan.cache?.write, "deps");
			assert.deepStrictEqual([...(plan.cache?.read ?? [])], ["deps", "main"]);
		}),
	);

	it.effect("decodes tools as a list, each entry its own class, and refuses the object form", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [
						{ kind: "bats", version: "1.14.0" },
						{ kind: "biome", source: "config" },
					],
				}),
			);
			assert.deepStrictEqual(
				plan.setup?.tools?.map((tool) => tool.kind),
				["bats", "biome"],
			);
			yield* refusedAt(withSetup({ tools: { biome: { version: "2.3.14" } } }));
		}),
	);

	it.effect("leaves both absent when the plan names neither: left out means not set up", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(valid);
			assert.isUndefined(plan.setup);
			assert.isUndefined(plan.cache);
		}),
	);

	it.effect("decodes a setup of runtimes alone", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(withSetup({ runtimes: [{ name: "deno", version: "2.5.0" }] }));
			assert.isUndefined(plan.setup?.packageManager);
			assert.isUndefined(plan.setup?.install);
		}),
	);

	it("shares the version, integrity and namespace patterns with the plan document", () => {
		const document = JSON.stringify(Schema.toJsonSchemaDocument(Plan));
		// The pattern text as JSON writes it, so a drifted pattern in the document is a failure here.
		for (const pattern of [EXACT_VERSION, INTEGRITY, NAMESPACE]) {
			assert.include(document, JSON.stringify(pattern.source).slice(1, -1));
		}
		assert.include(document, '"setup"');
		assert.include(document, '"cache"');
		assert.notMatch(document, /wall[- ]clock/i);
	});

	const refusalsAt: ReadonlyArray<readonly [string, Json, ReadonlyArray<ReadonlyArray<unknown>>]> = [
		// The rules about setup's own fields report at `setup`.
		["an empty setup", withSetup({}), [[key("setup")]]],
		[
			"an install without a package manager",
			withSetup({ runtimes: setupFull.runtimes, install: setupFull.install }),
			[[key("setup")]],
		],
		[
			"a pnpm package manager without a node runtime",
			withSetup({ ...setupFull, runtimes: [{ name: "bun", version: "1.3.0" }] }),
			[[key("setup")]],
		],
		[
			"an npm package manager with no runtimes",
			withSetup({ packageManager: { name: "npm", version: "11.0.0" } }),
			[[key("setup")]],
		],
		[
			"a bun package manager without the bun runtime",
			withSetup({ ...setupFull, packageManager: { name: "bun", version: "1.3.0" } }),
			[[key("setup")]],
		],
		[
			"a bun package manager at another version than the bun runtime",
			withSetup({
				runtimes: [{ name: "bun", version: "1.3.1" }],
				packageManager: { name: "bun", version: "1.3.0" },
			}),
			[[key("setup")]],
		],
		[
			"a bun package manager with an integrity",
			withSetup({
				runtimes: [{ name: "bun", version: "1.3.0" }],
				packageManager: { name: "bun", version: "1.3.0", integrity: `sha512.${"a".repeat(128)}` },
			}),
			[[key("setup")]],
		],
		[
			"two runtimes of one name",
			withSetup({
				runtimes: [
					{ name: "node", version: "24.11.0" },
					{ name: "node", version: "22.0.0" },
				],
			}),
			[[key("setup"), key("runtimes")]],
		],
		["an empty runtimes list", withSetup({ runtimes: [] }), [[key("setup"), key("runtimes")]]],
		// The rules about the cache report at `cache`.
		[
			"a cache with no install to cache",
			withCache({ write: "deps", read: [] }, { runtimes: setupFull.runtimes }),
			[[key("cache")]],
		],
		["a cache and no setup at all", { ...valid, cache: { write: "deps", read: [] } }, [[key("cache")]]],
		["a cache that can do nothing", withCache({ read: [] }), [[key("cache")]]],
		// Field-level refusals carry their own path, down to the field.
		[
			"a version range in a runtime",
			withSetup({ runtimes: [{ name: "node", version: "^24.11.0" }] }),
			[[key("setup"), key("runtimes"), index(0), key("version")]],
		],
		[
			"auto as the package manager",
			withSetup({ ...setupFull, packageManager: "auto" }),
			[[key("setup"), key("packageManager")]],
		],
		[
			"a wrong integrity",
			withSetup({ ...setupFull, packageManager: { name: "pnpm", version: "12.10.1", integrity: "sha256-x" } }),
			[[key("setup"), key("packageManager"), key("integrity")]],
		],
		[
			"an integrity in the registry's SRI form",
			withSetup({
				...setupFull,
				packageManager: { name: "pnpm", version: "12.10.1", integrity: `sha512-${"A".repeat(86)}==` },
			}),
			[[key("setup"), key("packageManager"), key("integrity")]],
		],
		[
			"an install mode that is not one",
			withSetup({ ...setupFull, install: { mode: "clean", ignoreScripts: true } }),
			[[key("setup"), key("install"), key("mode")]],
		],
		[
			"an install that leaves ignoreScripts out",
			withSetup({ ...setupFull, install: { mode: "frozen" } }),
			[[key("setup"), key("install"), key("ignoreScripts")]],
		],
		// The tool names and `kind` are the contract's own words, so they are shown as fields and not quoted as plan text.
		[
			"a Biome below the floor",
			withSetup({ tools: [{ kind: "biome", version: "1.9.4" }] }),
			// The version member's rule fails at the entry; the config member, tried too, finds a `version` it does not know.
			[
				[key("setup"), key("tools"), index(0)],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome with a version that is not exact",
			withSetup({ tools: [{ kind: "biome", version: "latest" }] }),
			[[key("setup"), key("tools"), index(0), key("version")]],
		],
		// A union's members hold `version` and `source`; the contract's own names stay fields, never quoted plan text.
		[
			"a Biome that names a version and a source",
			withSetup({ tools: [{ kind: "biome", version: "2.3.14", source: "config" }] }),
			[
				[key("setup"), key("tools"), index(0), key("source")],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome that names neither",
			withSetup({ tools: [{ kind: "biome" }] }),
			[
				[key("setup"), key("tools"), index(0), key("version")],
				[key("setup"), key("tools"), index(0), key("source")],
			],
		],
		[
			"a Biome with a source that is not offered",
			withSetup({ tools: [{ kind: "biome", source: "plan" }] }),
			[[key("setup"), key("tools"), index(0), key("source")]],
		],
		[
			"bats that names no version",
			withSetup({ tools: [{ kind: "bats" }] }),
			[[key("setup"), key("tools"), index(0), key("version")]],
		],
		[
			"bats libraries that name none",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: {} }] }),
			[[key("setup"), key("tools"), index(0), key("libraries")]],
		],
		// A library's name has a `-` in it and is the contract's own word, so it is a field and not quoted plan text.
		[
			"a library version that is not exact",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "latest" } }] }),
			[[key("setup"), key("tools"), index(0), key("libraries"), key("bats-support")]],
		],
		[
			"bats-assert without bats-support",
			withSetup({ tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-assert": "2.2.4" } }] }),
			[[key("setup"), key("tools"), index(0), key("libraries")]],
		],
		[
			"a library the plan does not offer",
			withSetup({
				tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0", "bats-detik": "1.0.0" } }],
			}),
			[[key("setup"), key("tools"), index(0), key("libraries"), other("bats-detik")]],
		],
		["tools that name nothing", withSetup({ tools: [] }), [[key("setup"), key("tools")]]],
		[
			"the object form of tools",
			withSetup({ tools: { biome: { version: "2.3.14" } } }),
			[[key("setup"), key("tools")]],
		],
		["a tool with no kind", withSetup({ tools: [{ version: "2.3.14" }] }), [[key("setup"), key("tools"), index(0)]]],
		[
			"a kind the plan does not offer",
			withSetup({
				tools: [
					{ kind: "biome", version: "2.3.14" },
					{ kind: "kcov", version: "43.0.0" },
				],
			}),
			[[key("setup"), key("tools"), index(1)]],
		],
		[
			"a tool with an unknown key",
			withSetup({ tools: [{ kind: "biome", version: "2.3.14", kcov: true }] }),
			// The key the plan wrote is named, as plan text (bounded and quoted by each sink); the config member, tried too, adds `version`.
			[
				[key("setup"), key("tools"), index(0), other("kcov")],
				[key("setup"), key("tools"), index(0), key("version")],
			],
		],
		[
			"a Biome named twice",
			withSetup({
				tools: [
					{ kind: "biome", version: "2.3.14" },
					{ kind: "bats", version: "1.14.0" },
					{ kind: "biome", source: "config" },
				],
			}),
			// The entry that repeats, at its `kind`: the third, not the list.
			[[key("setup"), key("tools"), index(2), key("kind")]],
		],
		[
			"bats named twice",
			withSetup({
				tools: [
					{ kind: "bats", version: "1.14.0" },
					{ kind: "bats", version: "1.13.0" },
				],
			}),
			[[key("setup"), key("tools"), index(1), key("kind")]],
		],
		// A download, through the whole plan: the path names the entry's field, so the message points at the part that is wrong.
		[
			"a download with an http address",
			withSetup({ tools: [download({ url: "http://example.test/tool.tar.gz" })] }),
			[[key("setup"), key("tools"), index(0), key("url")]],
		],
		[
			"a download whose address holds a user",
			withSetup({
				tools: [{ kind: "bats", version: "1.14.0" }, download({ url: "https://user:secret@example.test/t.tar.gz" })],
			}),
			[[key("setup"), key("tools"), index(1), key("url")]],
		],
		[
			"a download with a .. segment in the middle of its subdirectory",
			withSetup({ tools: [download({ subdirectory: "pkg/../bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a line break in its subdirectory",
			withSetup({ tools: [download({ subdirectory: "pkg\nbin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with an absolute subdirectory",
			withSetup({ tools: [download({ subdirectory: "/usr/bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a subdirectory beside the file format",
			withSetup({ tools: [download({ format: "file", subdirectory: "bin" })] }),
			[[key("setup"), key("tools"), index(0), key("subdirectory")]],
		],
		[
			"a download with a binary that is a path",
			withSetup({ tools: [download({ binary: "bin/tool" })] }),
			[[key("setup"), key("tools"), index(0), key("binary")]],
		],
		[
			"a download with a format that is not offered",
			withSetup({ tools: [download({ format: "xz" })] }),
			[[key("setup"), key("tools"), index(0), key("format")]],
		],
		[
			"a download with a sha256 in the wrong form",
			withSetup({ tools: [download({ sha256: "ABC" })] }),
			[[key("setup"), key("tools"), index(0), key("sha256")]],
		],
		[
			"a download with an unknown key",
			withSetup({ tools: [download({ probe: "tool --version" })] }),
			[[key("setup"), key("tools"), index(0), other("probe")]],
		],
		[
			// `check` is a build's field, so the contract spells it and it is shown as a key, but a download has none.
			"a download with a build's check",
			withSetup({ tools: [download({ check: "tool --version" })] }),
			[[key("setup"), key("tools"), index(0), key("check")]],
		],
		[
			"a download named twice",
			withSetup({ tools: [download({}), { kind: "biome", version: "2.3.14" }, download({ version: "2.0.0" })] }),
			// The second entry with the name, at its `name`.
			[[key("setup"), key("tools"), index(2), key("name")]],
		],
		// A build, through the whole plan (Review Focus 1): the path names the field that is wrong.
		[
			"a build whose path climbs out of its directory",
			withSetup({ tools: [build({ path: ["../x"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose path is absolute",
			withSetup({ tools: [build({ path: ["bin", "/usr/bin"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(1)]],
		],
		[
			"a build whose path holds a line break in the middle",
			withSetup({ tools: [build({ path: ["a\nb"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose path has a .. segment in the middle",
			withSetup({ tools: [build({ path: ["a/../b"] })] }),
			[[key("setup"), key("tools"), index(0), key("path"), index(0)]],
		],
		[
			"a build whose env path climbs out",
			withSetup({ tools: [build({ env: { HOME_OF: { path: "../x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("HOME_OF"), key("path")]],
		],
		[
			"a build whose env path holds a line break in the middle",
			withSetup({ tools: [build({ env: { HOME_OF: { path: "a\nb" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("HOME_OF"), key("path")]],
		],
		[
			"a build whose env names PATH",
			withSetup({ tools: [build({ env: { PATH: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("PATH")]],
		],
		[
			"a build whose env names __proto__ (an own key, parsed from text)",
			withSetup({ tools: [build({ env: JSON.parse('{"__proto__":{"value":"x"}}') })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("__proto__")]],
		],
		[
			"a build whose env names path in lower case",
			withSetup({ tools: [build({ env: { path: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), key("path")]],
		],
		[
			"a build whose env names the prefix variable",
			withSetup({ tools: [build({ env: { SILK_TOOL_PREFIX: { value: "/x" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("SILK_TOOL_PREFIX")]],
		],
		[
			"a build whose env has two names that differ only by case",
			withSetup({ tools: [build({ env: { Foo: { value: "1" }, FOO: { value: "2" } } })] }),
			[[key("setup"), key("tools"), index(0), key("env"), other("FOO")]],
		],
		[
			"a build with an empty build",
			withSetup({ tools: [build({ build: "" })] }),
			[[key("setup"), key("tools"), index(0), key("build")]],
		],
		[
			"a build with no check",
			withSetup({ tools: [{ kind: "build", name: "a", version: "1", build: "true" }] }),
			[[key("setup"), key("tools"), index(0), key("check")]],
		],
		[
			"a build with a timeout of 0",
			withSetup({ tools: [build({ timeoutSeconds: 0 })] }),
			[[key("setup"), key("tools"), index(0), key("timeoutSeconds")]],
		],
		[
			"a build with an unknown key",
			withSetup({ tools: [build({ output: "tail" })] }),
			[[key("setup"), key("tools"), index(0), other("output")]],
		],
		[
			"a build and a download that share a name",
			withSetup({ tools: [download({ name: "zig" }), build({ name: "zig" })] }),
			[[key("setup"), key("tools"), index(1), key("name")]],
		],
		[
			"a build named twice",
			withSetup({ tools: [build({}), build({ version: "44" })] }),
			[[key("setup"), key("tools"), index(1), key("name")]],
		],
		[
			"more tools than the list may hold",
			withSetup({ tools: Array.from({ length: MAX_TOOLS + 1 }, () => ({ kind: "biome", version: "2.3.14" })) }),
			[[key("setup"), key("tools")]],
		],
		["a write namespace in upper case", withCache({ write: "Main", read: [] }), [[key("cache"), key("write")]]],
		["a namespace read twice", withCache({ read: ["a", "a"] }), [[key("cache"), key("read")]]],
		// An unknown key is data: carried as Other, at the depth it was written.
		["an unknown key in setup", withSetup({ ...setupFull, linters: [] }), [[key("setup"), other("linters")]]],
		[
			"an unknown key in a runtime",
			withSetup({ runtimes: [{ name: "node", version: "24.11.0", arch: "arm64" }] }),
			[[key("setup"), key("runtimes"), index(0), other("arch")]],
		],
		[
			"an unknown key in the package manager",
			withSetup({ ...setupFull, packageManager: { name: "pnpm", version: "12.10.1", registry: "x" } }),
			[[key("setup"), key("packageManager"), other("registry")]],
		],
		[
			"an unknown key in install",
			withSetup({ ...setupFull, install: { mode: "frozen", ignoreScripts: true, args: [] } }),
			[[key("setup"), key("install"), other("args")]],
		],
		["an unknown key in cache", withCache({ write: "deps", read: [], ttl: 1 }), [[key("cache"), other("ttl")]]],
	];

	for (const [label, plan, expected] of refusalsAt) {
		it.effect(`refuses ${label}, at the path it names`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(plan), expected);
			}),
		);
	}

	// The path is the entry that repeats and the decoder's message names the kind.
	for (const [kind, tools, position] of [
		[
			"biome",
			[
				{ kind: "biome", version: "2.3.14" },
				{ kind: "bats", version: "1.14.0" },
				{ kind: "biome", source: "config" },
			],
			2,
		],
		[
			"bats",
			[
				{ kind: "bats", version: "1.14.0" },
				{ kind: "bats", version: "1.13.0" },
			],
			1,
		],
	] as const) {
		it.effect(
			`a plan that names ${kind} twice is refused at the kind of the second entry, with the rule's message`,
			() =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(decodePlan(withSetup({ tools })));
					assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
					assert.deepStrictEqual(issuePaths(error), [[key("setup"), key("tools"), index(position), key("kind")]]);
					assert.include(String(error), `tools names ${kind} more than once`);
				}),
		);
	}

	it.effect(
		"a plan that names a download twice is refused at the name of the second entry, with the rule's message",
		() =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(
					decodePlan(withSetup({ tools: [download({}), download({ version: "2.0.0" })] })),
				);
				assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
				assert.deepStrictEqual(issuePaths(error), [[key("setup"), key("tools"), index(1), key("name")]]);
				assert.include(String(error), 'tool "tool" appears more than once');
			}),
	);

	it.effect("a download beside the file format and a subdirectory says what is wrong", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodePlan(withSetup({ tools: [download({ format: "file", subdirectory: "bin" })] })),
			);
			assert.include(String(error), "subdirectory needs format tar or zip");
		}),
	);

	it.effect("decodes a plan with a download among the other tools", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [{ kind: "biome", version: "2.3.14" }, download({ name: "actionlint", binary: "actionlint" })],
				}),
			);
			assert.strictEqual(plan.setup?.tools?.[1]?.kind, "download");
		}),
	);

	it.effect("decodes a plan with a build among the other three kinds, in the order given", () =>
		Effect.gen(function* () {
			const plan = yield* decodePlan(
				withSetup({
					tools: [
						build({ path: ["bin"], env: { KCOV_PATH: { path: "bin/kcov" } } }),
						{ kind: "biome", version: "2.3.14" },
						download({ name: "actionlint", binary: "actionlint" }),
						{ kind: "bats", version: "1.14.0" },
					],
				}),
			);
			assert.deepStrictEqual(
				plan.setup?.tools?.map((tool) => tool.kind),
				["build", "biome", "download", "bats"],
			);
		}),
	);

	it.effect("names a refused env's rule in the message, whatever the variable is called", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodePlan(withSetup({ tools: [build({ env: { SILK_TOOL_PREFIX: { value: "/x" } } })] })),
			);
			assert.include(String(error), "SILK_TOOL_PREFIX");
		}),
	);

	it.effect("names the fields of the new sections as contract keys, not as plan text", () =>
		Effect.gen(function* () {
			// `ignoreScripts`, `integrity`, `mode`, `read` and `write` are Key at any depth, like every other field.
			for (const name of ["setup", "cache", "runtimes", "packageManager", "install", "version", "integrity"]) {
				assert.deepStrictEqual(
					issuePaths(yield* Effect.flip(decodePlan({ ...valid, [name]: 1 })))[0]?.at(-1),
					key(name),
					name,
				);
			}
		}),
	);

	it.effect("refuses auto in runtimes and in packageManager: there is no auto", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* refusedAt(withSetup({ runtimes: "auto" })), [[key("setup"), key("runtimes")]]);
			assert.deepStrictEqual(yield* refusedAt(withSetup({ runtimes: ["auto"] })), [
				[key("setup"), key("runtimes"), index(0)],
			]);
		}),
	);
});

describe("package manager version floors", () => {
	const withManager = (name: string, version: string): Json => ({
		...valid,
		setup: {
			runtimes: [
				{ name: "node", version: "24.11.0" },
				{ name: "bun", version: "1.3.0" },
			],
			packageManager: { name, version },
		},
	});
	const message = (plan: Json) => Effect.map(Effect.flip(decodePlan(plan)), (error) => String(error.message));

	for (const [name, version, accepted] of [
		["pnpm", "11.29.0", false],
		["pnpm", "10.34.9", false],
		["pnpm", "9.15.9", false],
		["pnpm", "12.0.0", true],
		["pnpm", "12.10.1", true],
		["npm", "10.9.9", false],
		["npm", "11.0.0", true],
		["npm", "12.2.3", true],
	] as const) {
		it.effect(`${accepted ? "accepts" : "refuses"} ${name} ${version}`, () =>
			Effect.gen(function* () {
				if (accepted) {
					const plan = yield* decodePlan(withManager(name, version));
					assert.strictEqual(plan.setup?.packageManager?.version, version);
				} else {
					assert.deepStrictEqual(yield* refusedAt(withManager(name, version)), [[{ _tag: "Key", name: "setup" }]]);
				}
			}),
		);
	}

	// A leading zero must not read as the floor's major: `012.0.0` is 12 to `Number`, and the kit's pin parser
	// refuses it, so it would otherwise decode and fail only after the runtimes were downloaded.
	for (const version of ["012.0.0", "12.01.0", "12.0.00", "12.0.0-rc.01", "12.0.0-01", "12.0.0-0.01"]) {
		it.effect(`refuses pnpm ${version} at the version, for a manager and for a runtime`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* refusedAt(withManager("pnpm", version)), [
					[
						{ _tag: "Key", name: "setup" },
						{ _tag: "Key", name: "packageManager" },
						{ _tag: "Key", name: "version" },
					],
				]);
				const runtime = yield* refusedAt({
					...valid,
					setup: { runtimes: [{ name: "node", version }] },
				});
				assert.deepStrictEqual(runtime, [
					[
						{ _tag: "Key", name: "setup" },
						{ _tag: "Key", name: "runtimes" },
						{ _tag: "Index", index: 0 },
						{ _tag: "Key", name: "version" },
					],
				]);
			}),
		);
	}

	it.effect("refuses npm 011.0.0, which would read as the floor", () =>
		Effect.gen(function* () {
			assert.isAbove((yield* refusedAt(withManager("npm", "011.0.0"))).length, 0);
		}),
	);

	it.effect("still accepts 0.0.0, 10.0.0 and the valid pre-releases, for a manager and for a runtime", () =>
		Effect.gen(function* () {
			yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version: "0.0.0" }] } });
			yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version: "10.0.0" }] } });
			for (const version of ["12.0.0-rc.1", "12.0.0-0", "12.0.0-0a", "12.0.0-0.3.7", "12.0.0-beta", "12.0.0-x-y"]) {
				const plan = yield* decodePlan(withManager("pnpm", version));
				assert.strictEqual(plan.setup?.packageManager?.version, version);
				yield* decodePlan({ ...valid, setup: { runtimes: [{ name: "node", version }] } });
			}
		}),
	);

	it.effect("puts no floor on bun, at any version", () =>
		Effect.gen(function* () {
			for (const version of ["0.1.0", "1.3.0"]) {
				yield* decodePlan({
					...valid,
					setup: {
						runtimes: [{ name: "bun", version }],
						packageManager: { name: "bun", version },
					},
				});
			}
		}),
	);

	it.effect("an integrity is refused for bun, which installs nothing, and says why", () =>
		Effect.gen(function* () {
			const integrity = `sha512.${"a".repeat(128)}`;
			const bun = (packageManager: Record<string, string>): Json => ({
				...valid,
				setup: { runtimes: [{ name: "bun", version: "1.3.0" }], packageManager },
			});
			const refused = yield* message(bun({ name: "bun", version: "1.3.0", integrity }));
			assert.include(refused, "a bun package manager takes no integrity");
			// The controls: bun without one, and npm and pnpm with one, decode.
			const plain = yield* decodePlan(bun({ name: "bun", version: "1.3.0" }));
			assert.isUndefined(plain.setup?.packageManager?.integrity);
			for (const [name, version] of [
				["pnpm", "12.10.1"],
				["npm", "11.0.0"],
			] as const) {
				const plan = yield* decodePlan({
					...valid,
					setup: {
						runtimes: [{ name: "node", version: "24.11.0" }],
						packageManager: { name, version, integrity },
					},
				});
				assert.strictEqual(plan.setup?.packageManager?.integrity, integrity);
			}
		}),
	);

	it.effect("a pre-release of the floor's major decodes: the rule is on the major number", () =>
		Effect.gen(function* () {
			yield* decodePlan(withManager("pnpm", "12.0.0-rc.1"));
			yield* decodePlan(withManager("npm", "11.0.0-beta.1"));
		}),
	);

	it.effect("says the manager, the version given and the floor, in its own words", () =>
		Effect.gen(function* () {
			const pnpm = yield* message(withManager("pnpm", "11.29.0"));
			assert.include(pnpm, "pnpm 11.29.0");
			assert.include(pnpm, "pnpm from major version 12");
			const npm = yield* message(withManager("npm", "10.9.9"));
			assert.include(npm, "npm 10.9.9");
			assert.include(npm, "npm from major version 11");
		}),
	);

	it.effect("checks the version before anything else is built: a floor refusal needs no other fault", () =>
		Effect.gen(function* () {
			// Valid in every other respect (node runtime present, install named): only the floor refuses it.
			const plan = {
				...valid,
				setup: {
					runtimes: [{ name: "node", version: "24.11.0" }],
					packageManager: { name: "pnpm", version: "11.29.0" },
					install: { mode: "frozen", ignoreScripts: true },
				},
			};
			assert.deepStrictEqual(yield* refusedAt(plan), [[{ _tag: "Key", name: "setup" }]]);
			yield* decodePlan({ ...plan, setup: { ...plan.setup, packageManager: { name: "pnpm", version: "12.0.0" } } });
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

describe("the keys the contract defines", () => {
	/** The field names of every class (or struct) a contract module exports, by export name. */
	const fieldsOf = (module: Record<string, unknown>): ReadonlyArray<readonly [string, ReadonlyArray<string>]> =>
		Object.entries(module).flatMap(([name, exported]) => {
			const fields = (exported as { readonly fields?: unknown } | null)?.fields;
			return typeof fields === "object" && fields !== null ? [[name, Object.keys(fields)] as const] : [];
		});

	const classes = [...fieldsOf(planContract), ...fieldsOf(setupContract)];

	it("the walk reaches the classes it must, so it cannot pass by finding none", () => {
		const names = classes.map(([name]) => name);
		for (const expected of [
			"Plan",
			"PlanCheckout",
			"RunOperation",
			"PlanSetup",
			"SetupBiomeVersion",
			"SetupBiomeConfig",
			"SetupBats",
			"SetupBatsLibraries",
			"SetupDownload",
			"SetupBuild",
			"BuildEnvPath",
			"BuildEnvLiteral",
			"PlanCache",
		]) {
			assert.include(names, expected);
		}
	});

	// A key missing from the set is shown quoted, as if it were the plan's own text (`setup.tools."biome"`), so a class
	// added to either module without its fields known here fails this.
	for (const [name, keys] of classes) {
		it(`${name}: every field is a known key`, () => {
			for (const key of keys) {
				assert.isTrue(KNOWN_KEYS.has(key), `${name}.${key} is not in KNOWN_KEYS`);
			}
		});
	}
});
