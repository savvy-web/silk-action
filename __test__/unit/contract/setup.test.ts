import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
	BATS_LIBRARIES,
	BuildEnvValue,
	EXACT_VERSION,
	INTEGRITY,
	MAX_BINARY_LENGTH,
	MAX_COMMAND_LENGTH,
	MAX_ENV_NAME_LENGTH,
	MAX_ENV_VALUE_LENGTH,
	MAX_ENV_VARIABLES,
	MAX_PATH_ENTRIES,
	MAX_READ_NAMESPACES,
	MAX_SUBDIRECTORY_LENGTH,
	MAX_TOOLS,
	MAX_URL_LENGTH,
	NAMESPACE,
	PackageManagerName,
	PlanCache,
	PlanSetup,
	RuntimeName,
	SHA256,
	SetupBats,
	SetupBatsLibraries,
	SetupBiome,
	SetupBiomeConfig,
	SetupBiomeVersion,
	SetupBuild,
	SetupDownload,
	SetupInstall,
	SetupPackageManager,
	SetupRuntime,
	SetupTool,
	SetupTools,
	TOOL_NAME,
	TOOL_PREFIX_VARIABLE,
	TOOL_VERSION,
} from "../../../src/contract/setup.js";

/**
 * The `setup` and `cache` sections of a plan, as the contract states them:
 * every pattern, every closed set and every field rule has a refusal below that
 * fails without it. The cross-field rules are tested through the whole plan in
 * `plan.test.ts`, where the decode-failure path is part of what they promise.
 */

// biome-ignore lint/suspicious/noExplicitAny: fixtures are deliberately loose JSON
type Json = any;

/** A well-formed integrity: corepack's form, 64 bytes as 128 hex characters. */
const INTEGRITY_VALUE = `sha512.${"a".repeat(128)}`;

const decodeStrict = (schema: Schema.Top, input: unknown) =>
	Schema.decodeUnknownEffect(schema as Schema.Decoder<unknown>, { onExcessProperty: "error" })(input);

/** Asserts a decode refuses, flipping so a defect fails the test rather than passing as a refusal. */
const refuses = (schema: Schema.Top, input: unknown) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(decodeStrict(schema, input));
		assert.isTrue(Schema.isSchemaError(error), `expected a SchemaError, got ${String(error)}`);
	});

/** An entry of a kind: the input with its `kind` put in front, a value that is not an object left as it is. */
const ofKind = (kind: "biome" | "bats" | "download" | "build", input: unknown): unknown =>
	typeof input === "object" && input !== null && !Array.isArray(input) ? { kind, ...input } : input;

describe("EXACT_VERSION", () => {
	for (const version of [
		"24.11.0",
		"0.0.0",
		"10.0.0",
		"10.20.1",
		"12.0.0-rc.1",
		"1.2.3-rc.1",
		"1.2.3-beta",
		"1.0.0-0.3.7",
		"1.0.0-0",
		"1.0.0-0a",
		"1.0.0-x-y",
	]) {
		it(`accepts ${JSON.stringify(version)}`, () => {
			assert.isTrue(EXACT_VERSION.test(version));
		});
	}
	for (const version of [
		"24",
		"24.11",
		"^24.11.0",
		"~24.11.0",
		">=24.11.0",
		"24.11.0+build",
		"v24.11.0",
		"24.11.0 ",
		" 24.11.0",
		"24.11.0\n",
		"24.x.0",
		"latest",
		"auto",
		"",
		"1.2.3-",
		"1.2.3-a..b",
		// A leading zero is not a number in semver, and the package manager floor would read 012 as 12.
		"012.0.0",
		"12.01.0",
		"12.0.00",
		"00.0.0",
		"0.00.0",
		// The same rule for a pre-release identifier: a number has no leading zero, one with a letter may.
		"12.0.0-rc.01",
		"1.0.0-01",
		"1.0.0-0.01",
	]) {
		it(`refuses ${JSON.stringify(version)}`, () => {
			assert.isFalse(EXACT_VERSION.test(version));
		});
	}
	it("carries the u flag, so the JSON Schema generator emits it", () => {
		assert.strictEqual(EXACT_VERSION.flags, "u");
	});
});

describe("INTEGRITY", () => {
	it("accepts corepack's form: sha512. and 128 lower-case hex characters", () => {
		assert.isTrue(INTEGRITY.test(INTEGRITY_VALUE));
		assert.isTrue(INTEGRITY.test(`sha512.${"0123456789abcdef".repeat(8)}`));
	});
	for (const [label, value] of [
		["the registry's SRI form", `sha512-${"A".repeat(86)}==`],
		["a sha256 digest", `sha256.${"a".repeat(64)}`],
		["a sha1 digest", `sha1.${"a".repeat(40)}`],
		["127 characters", `sha512.${"a".repeat(127)}`],
		["129 characters", `sha512.${"a".repeat(129)}`],
		["upper-case hex", `sha512.${"A".repeat(128)}`],
		["a character that is not hex", `sha512.${"g".repeat(128)}`],
		["no algorithm", "a".repeat(128)],
		["a dash for the dot", `sha512-${"a".repeat(128)}`],
		["a trailing newline", `${INTEGRITY_VALUE}\n`],
		["a leading space", ` ${INTEGRITY_VALUE}`],
		["a second digest", `${INTEGRITY_VALUE} ${INTEGRITY_VALUE}`],
		["an empty string", ""],
	] as const) {
		it(`refuses ${label}`, () => {
			assert.isFalse(INTEGRITY.test(value));
		});
	}
});

describe("NAMESPACE", () => {
	for (const name of ["main", "deps", "a", "0", "node_modules", "pnpm.store", "a1.b2_c3", "a".repeat(63)]) {
		it(`accepts ${JSON.stringify(name)}`, () => {
			assert.isTrue(NAMESPACE.test(name));
		});
	}
	for (const name of [
		"Main",
		"a-b",
		"a/b",
		"a b",
		".a",
		"_a",
		"",
		"a".repeat(64),
		"a\nb",
		"a\n",
		"::set-output",
		"a%0Ab",
	]) {
		it(`refuses ${JSON.stringify(name)}`, () => {
			assert.isFalse(NAMESPACE.test(name));
		});
	}
	it("allows at most 8 namespaces to be read", () => {
		assert.strictEqual(MAX_READ_NAMESPACES, 8);
	});
});

describe("RuntimeName and PackageManagerName", () => {
	it.effect("are closed sets, and neither has an auto", () =>
		Effect.gen(function* () {
			for (const name of ["node", "bun", "deno"]) {
				yield* decodeStrict(RuntimeName, name);
			}
			for (const name of ["npm", "pnpm", "bun"]) {
				yield* decodeStrict(PackageManagerName, name);
			}
			for (const name of ["auto", "yarn", "python", "Node", ""]) {
				yield* refuses(RuntimeName, name);
			}
			for (const name of ["auto", "yarn", "deno", "PNPM", ""]) {
				yield* refuses(PackageManagerName, name);
			}
		}),
	);
});

describe("SetupRuntime", () => {
	it.effect("decodes a name and an exact version", () =>
		Effect.gen(function* () {
			const runtime = yield* decodeStrict(SetupRuntime, { name: "node", version: "24.11.0" });
			assert.deepStrictEqual({ ...(runtime as SetupRuntime) }, { name: "node", version: "24.11.0" });
		}),
	);
	for (const [label, input] of [
		["a version range", { name: "node", version: "^24.11.0" }],
		["a major-only version", { name: "node", version: "24" }],
		["a version with build metadata", { name: "node", version: "24.11.0+build" }],
		["a missing version", { name: "node" }],
		["a missing name", { version: "24.11.0" }],
		["auto as a version", { name: "node", version: "auto" }],
		["a name that is not a runtime", { name: "python", version: "3.13.0" }],
		["an unknown key", { name: "node", version: "24.11.0", arch: "arm64" }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupRuntime, input));
	}
});

describe("SetupPackageManager", () => {
	it.effect("decodes a name and a version, with or without an integrity", () =>
		Effect.gen(function* () {
			const bare = yield* decodeStrict(SetupPackageManager, { name: "pnpm", version: "12.10.1" });
			assert.isUndefined((bare as SetupPackageManager).integrity);
			const pinned = yield* decodeStrict(SetupPackageManager, {
				name: "pnpm",
				version: "12.10.1",
				integrity: INTEGRITY_VALUE,
			});
			assert.strictEqual((pinned as SetupPackageManager).integrity, INTEGRITY_VALUE);
		}),
	);
	for (const [label, input] of [
		["a sha256 integrity", { name: "pnpm", version: "12.10.1", integrity: `sha256.${"a".repeat(64)}` }],
		["an integrity of the wrong length", { name: "pnpm", version: "12.10.1", integrity: `sha512.${"a".repeat(127)}` }],
		["the registry's SRI form", { name: "pnpm", version: "12.10.1", integrity: `sha512-${"A".repeat(86)}==` }],
		["a version range", { name: "pnpm", version: "^12.10.1" }],
		["a name that is not a package manager", { name: "yarn", version: "4.0.0" }],
		["deno as a package manager", { name: "deno", version: "2.0.0" }],
		["an unknown key", { name: "pnpm", version: "12.10.1", registry: "https://example.com" }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupPackageManager, input));
	}
});

describe("SetupInstall", () => {
	it.effect("decodes both modes, with both fields", () =>
		Effect.gen(function* () {
			for (const mode of ["frozen", "update"]) {
				const install = yield* decodeStrict(SetupInstall, { mode, ignoreScripts: false });
				assert.strictEqual((install as SetupInstall).mode, mode);
			}
		}),
	);
	for (const [label, input] of [
		["a missing mode", { ignoreScripts: true }],
		["a missing ignoreScripts", { mode: "frozen" }],
		["a mode that is not frozen or update", { mode: "clean", ignoreScripts: true }],
		["a non-boolean ignoreScripts", { mode: "frozen", ignoreScripts: "true" }],
		["an unknown key", { mode: "frozen", ignoreScripts: true, args: ["--force"] }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupInstall, input));
	}
});

describe("PlanSetup", () => {
	const node = { name: "node", version: "24.11.0" };
	const pnpm = { name: "pnpm", version: "12.10.1" };
	const install = { mode: "frozen", ignoreScripts: true };
	const full: Json = { runtimes: [node], packageManager: pnpm, install };

	it.effect("decodes every part, and each part alone where it needs nothing else", () =>
		Effect.gen(function* () {
			const setup = (yield* decodeStrict(PlanSetup, full)) as PlanSetup;
			assert.strictEqual(setup.runtimes?.[0]?.name, "node");
			assert.strictEqual(setup.packageManager?.name, "pnpm");
			assert.strictEqual(setup.install?.mode, "frozen");
			yield* decodeStrict(PlanSetup, { runtimes: [node] });
			yield* decodeStrict(PlanSetup, { runtimes: [node], packageManager: pnpm });
			yield* decodeStrict(PlanSetup, { runtimes: [node, { name: "bun", version: "1.3.0" }] });
		}),
	);

	for (const [label, input] of [
		["an empty setup", {}],
		["an empty runtimes list", { runtimes: [] }],
		["two runtimes of the same name", { runtimes: [node, { name: "node", version: "22.0.0" }] }],
		["the same runtime twice", { runtimes: [node, node] }],
		["auto as runtimes", { runtimes: "auto" }],
		["auto as the package manager", { runtimes: [node], packageManager: "auto" }],
		["a version range in a runtime", { runtimes: [{ name: "node", version: "^24.11.0" }] }],
		["an unknown key in setup", { runtimes: [node], linters: [] }],
		["an unknown key in a runtime", { runtimes: [{ ...node, arch: "arm64" }] }],
		["an unknown key in the package manager", { runtimes: [node], packageManager: { ...pnpm, registry: "x" } }],
		["an unknown key in install", { runtimes: [node], packageManager: pnpm, install: { ...install, args: [] } }],
		["install without a package manager", { runtimes: [node], install }],
		["a pnpm package manager with no runtimes", { packageManager: pnpm }],
		[
			"a pnpm package manager and no node runtime",
			{ runtimes: [{ name: "bun", version: "1.3.0" }], packageManager: pnpm },
		],
		[
			"an npm package manager and no node runtime",
			{ runtimes: [{ name: "deno", version: "2.0.0" }], packageManager: { name: "npm", version: "11.0.0" } },
		],
		["a bun package manager with no runtimes", { packageManager: { name: "bun", version: "1.3.0" } }],
		[
			"a bun package manager and no bun runtime",
			{ runtimes: [node], packageManager: { name: "bun", version: "1.3.0" } },
		],
		[
			"a bun package manager at another version than the bun runtime",
			{ runtimes: [{ name: "bun", version: "1.3.1" }], packageManager: { name: "bun", version: "1.3.0" } },
		],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(PlanSetup, input));
	}

	it.effect("accepts a bun package manager at the bun runtime's version", () =>
		Effect.gen(function* () {
			const bun = { name: "bun", version: "1.3.0" };
			yield* decodeStrict(PlanSetup, { runtimes: [bun], packageManager: bun, install });
			yield* decodeStrict(PlanSetup, { runtimes: [node, bun], packageManager: bun });
		}),
	);

	it.effect("accepts an npm or a pnpm package manager whenever node is among the runtimes", () =>
		Effect.gen(function* () {
			const bun = { name: "bun", version: "1.3.0" };
			yield* decodeStrict(PlanSetup, { runtimes: [bun, node], packageManager: { name: "npm", version: "11.0.0" } });
			yield* decodeStrict(PlanSetup, { runtimes: [bun, node], packageManager: pnpm });
		}),
	);
});

describe("SetupBiome", () => {
	it.effect("decodes an exact version of major version 2 or later, as the version form", () =>
		Effect.gen(function* () {
			for (const version of ["2.0.0", "2.3.14", "3.0.0", "2.0.0-beta.1", "10.1.0"]) {
				const biome = (yield* decodeStrict(SetupBiome, ofKind("biome", { version }))) as SetupBiome;
				assert.instanceOf(biome, SetupBiomeVersion);
				assert.strictEqual((biome as SetupBiomeVersion).version, version);
			}
		}),
	);

	it.effect("decodes the source config, as the config form", () =>
		Effect.gen(function* () {
			const biome = (yield* decodeStrict(SetupBiome, ofKind("biome", { source: "config" }))) as SetupBiome;
			assert.instanceOf(biome, SetupBiomeConfig);
			assert.strictEqual((biome as SetupBiomeConfig).source, "config");
		}),
	);

	for (const [label, input] of [
		["an empty object", {}],
		["a bare version string", "2.3.14"],
		["a major-only version", { version: "2" }],
		["a partial version", { version: "2.3" }],
		["a range", { version: "^2.3.14" }],
		["a tag", { version: "latest" }],
		["a version below the floor", { version: "1.9.4" }],
		["a pre-release of a version below the floor", { version: "1.9.4-beta.1" }],
		["a missing version", { extra: 1 }],
		["an unknown key", { version: "2.3.14", extra: 1 }],
		["a version and the source config together", { version: "2.3.14", source: "config" }],
		["a version and the source plan together", { version: "2.3.14", source: "plan" }],
		["the source plan", { source: "plan" }],
		["a source that is not offered", { source: "auto" }],
		["a source in another case", { source: "Config" }],
		["a source that is not a string", { source: 1 }],
		["a source of null", { source: null }],
		["the source config with an unknown key", { source: "config", extra: 1 }],
		["the source config as a bare string", "config"],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupBiome, ofKind("biome", input)));
	}

	it.effect("is refused with no kind, a kind of another tool and a kind that is not a string", () =>
		Effect.gen(function* () {
			yield* refuses(SetupBiome, { version: "2.3.14" });
			yield* refuses(SetupBiome, { source: "config" });
			yield* refuses(SetupBiome, { kind: "bats", version: "2.3.14" });
			yield* refuses(SetupBiome, { kind: "Biome", version: "2.3.14" });
			yield* refuses(SetupBiome, { kind: 1, version: "2.3.14" });
			yield* refuses(SetupBiome, { kind: null, source: "config" });
		}),
	);

	it.effect("names the tool, the version and the floor when the version is below it", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeStrict(SetupBiome, ofKind("biome", { version: "1.9.4" })));
			assert.include(String(error), "biome 1.9.4 is not supported: Biome is supported from major version 2");
		}),
	);
});

describe("SetupTools", () => {
	const biome = { kind: "biome", version: "2.3.14" } as const;
	const bats = { kind: "bats", version: "1.14.0" } as const;

	it("allows at most 32 entries", () => {
		assert.strictEqual(MAX_TOOLS, 32);
	});

	it.effect("decodes a Biome", () =>
		Effect.gen(function* () {
			const tools = (yield* decodeStrict(SetupTools, [biome])) as SetupTools;
			assert.strictEqual(tools.length, 1);
			assert.instanceOf(tools[0], SetupBiomeVersion);
			assert.strictEqual((tools[0] as SetupBiomeVersion).version, "2.3.14");
		}),
	);

	it.effect("decodes a Biome that is detected from the repository", () =>
		Effect.gen(function* () {
			const tools = (yield* decodeStrict(SetupTools, [{ kind: "biome", source: "config" }])) as SetupTools;
			assert.instanceOf(tools[0], SetupBiomeConfig);
		}),
	);

	it.effect("decodes each entry as its own class, in the order given", () =>
		Effect.gen(function* () {
			const tools = (yield* decodeStrict(SetupTools, [bats, biome])) as SetupTools;
			assert.instanceOf(tools[0], SetupBats);
			assert.instanceOf(tools[1], SetupBiomeVersion);
			const reversed = (yield* decodeStrict(SetupTools, [biome, bats])) as SetupTools;
			assert.instanceOf(reversed[0], SetupBiomeVersion);
			assert.instanceOf(reversed[1], SetupBats);
		}),
	);

	it.effect("accepts exactly the most entries a list may hold, and refuses one more", () =>
		Effect.gen(function* () {
			// Distinct kinds are at most two, so the limit is reached with a kind the rules allow once: it is the length that is refused.
			const many = (count: number) => Array.from({ length: count }, () => biome);
			const error = yield* Effect.flip(decodeStrict(SetupTools, many(MAX_TOOLS + 1)));
			assert.isTrue(Schema.isSchemaError(error));
			assert.notInclude(String(error), "more than once");
			// At the limit it is the repeated kind that is refused, not the length.
			const atLimit = yield* Effect.flip(decodeStrict(SetupTools, many(MAX_TOOLS)));
			assert.include(String(atLimit), "tools names biome more than once");
		}),
	);

	for (const [label, input] of [
		["the object form of Biome", { biome: { version: "2.3.14" } }],
		["the object form of bats", { bats: { version: "1.14.0" } }],
		["the object form holding nothing", {}],
		["an empty list", []],
		["null", null],
		["a string", "biome"],
		["an entry that is a string", ["biome"]],
		["an entry with no kind", [{ version: "2.3.14" }]],
		["an entry with no kind that names a source", [{ source: "config" }]],
		["an entry of a kind that is not offered", [{ kind: "kcov", version: "43.0.0" }]],
		["an entry of a kind that is not offered beside Biome", [biome, { kind: "kcov", version: "43.0.0" }]],
		["an entry whose kind is in another case", [{ kind: "Biome", version: "2.3.14" }]],
		["an entry whose kind is not a string", [{ kind: 1, version: "2.3.14" }]],
		["a kind with the other kind's fields", [{ kind: "bats", source: "config" }]],
		["bats with the Biome's field", [{ kind: "bats", version: "1.14.0", source: "config" }]],
		["Biome with a bats field", [{ kind: "biome", version: "2.3.14", libraries: { "bats-mock": "1.2.5" } }]],
		["a Biome that is empty", [{ kind: "biome" }]],
		["a Biome below the floor", [{ kind: "biome", version: "1.9.4" }]],
		["a Biome with a version and a source", [{ kind: "biome", version: "2.3.14", source: "config" }]],
		["an entry with an unknown key", [{ kind: "biome", version: "2.3.14", extra: 1 }]],
		["a bats that is empty", [{ kind: "bats" }]],
		["a bats whose libraries name none", [{ kind: "bats", version: "1.14.0", libraries: {} }]],
		["bats-assert without bats-support", [{ kind: "bats", version: "1.14.0", libraries: { "bats-assert": "2.2.4" } }]],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupTools, input));
	}

	it.effect("names the rule when a Biome is named twice", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeStrict(SetupTools, [biome, bats, { kind: "biome", source: "config" }]));
			assert.include(String(error), "tools names biome more than once");
			const twice = yield* Effect.flip(decodeStrict(SetupTools, [biome, biome]));
			assert.include(String(twice), "tools names biome more than once");
		}),
	);

	it.effect("names the rule when bats is named twice", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeStrict(SetupTools, [bats, biome, { kind: "bats", version: "1.13.0" }]));
			assert.include(String(error), "tools names bats more than once");
		}),
	);

	it.effect("a Biome and bats once each is fine in either order", () =>
		Effect.gen(function* () {
			yield* decodeStrict(SetupTools, [biome, bats]);
			yield* decodeStrict(SetupTools, [bats, biome]);
		}),
	);
});

describe("SetupTool", () => {
	it.effect("decodes an entry of either kind and refuses one with no kind", () =>
		Effect.gen(function* () {
			assert.instanceOf(yield* decodeStrict(SetupTool, { kind: "biome", version: "2.3.14" }), SetupBiomeVersion);
			assert.instanceOf(yield* decodeStrict(SetupTool, { kind: "biome", source: "config" }), SetupBiomeConfig);
			assert.instanceOf(yield* decodeStrict(SetupTool, { kind: "bats", version: "1.14.0" }), SetupBats);
			yield* refuses(SetupTool, { version: "2.3.14" });
			yield* refuses(SetupTool, { kind: "bats", source: "config" });
		}),
	);
});

describe("SetupBats", () => {
	const LIBRARY_VERSIONS = {
		"bats-support": "0.3.0",
		"bats-assert": "2.2.4",
		"bats-file": "0.4.0",
		"bats-mock": "1.2.5",
	} as const;

	const decodeBats = (input: unknown) => decodeStrict(SetupBats, ofKind("bats", input));

	it("names the four libraries, in the order they are installed", () => {
		assert.deepStrictEqual([...BATS_LIBRARIES], ["bats-support", "bats-assert", "bats-file", "bats-mock"]);
	});

	it.effect("decodes bats alone", () =>
		Effect.gen(function* () {
			const bats = (yield* decodeBats({ version: "1.14.0" })) as SetupBats;
			assert.strictEqual(bats.version, "1.14.0");
			assert.isUndefined(bats.libraries);
		}),
	);

	it.effect("decodes bats with all four libraries", () =>
		Effect.gen(function* () {
			const bats = (yield* decodeBats({ version: "1.14.0", libraries: LIBRARY_VERSIONS })) as SetupBats;
			assert.instanceOf(bats.libraries, SetupBatsLibraries);
			assert.deepStrictEqual({ ...bats.libraries }, LIBRARY_VERSIONS);
		}),
	);

	it.effect("decodes bats with only bats-mock, and with bats-support alone", () =>
		Effect.gen(function* () {
			yield* decodeBats({ version: "1.14.0", libraries: { "bats-mock": "1.2.5" } });
			yield* decodeBats({ version: "1.14.0", libraries: { "bats-support": "0.3.0" } });
			yield* decodeBats({
				version: "1.14.0",
				libraries: { "bats-support": "0.3.0", "bats-assert": "2.2.4" },
			});
			yield* decodeBats({
				version: "1.14.0",
				libraries: { "bats-support": "0.3.0", "bats-file": "0.4.0" },
			});
		}),
	);

	it.effect("decodes a pre-release version of bats and of a library", () =>
		Effect.gen(function* () {
			yield* decodeBats({ version: "1.15.0-rc.1", libraries: { "bats-mock": "1.2.6-beta.1" } });
		}),
	);

	for (const [label, input] of [
		["an empty object", {}],
		["a bare version string", "1.14.0"],
		["a missing version", { libraries: { "bats-mock": "1.2.5" } }],
		["a range", { version: "^1.14.0" }],
		["a partial version", { version: "1.14" }],
		["a tag", { version: "latest" }],
		["an unknown key", { version: "1.14.0", extra: 1 }],
		["empty libraries", { version: "1.14.0", libraries: {} }],
		["libraries as a list", { version: "1.14.0", libraries: ["bats-support"] }],
		["libraries of null", { version: "1.14.0", libraries: null }],
		["bats-assert without bats-support", { version: "1.14.0", libraries: { "bats-assert": "2.2.4" } }],
		["bats-file without bats-support", { version: "1.14.0", libraries: { "bats-file": "0.4.0" } }],
		[
			"bats-assert and bats-file without bats-support",
			{ version: "1.14.0", libraries: { "bats-assert": "2.2.4", "bats-file": "0.4.0" } },
		],
		[
			"bats-assert and bats-mock without bats-support",
			{ version: "1.14.0", libraries: { "bats-assert": "2.2.4", "bats-mock": "1.2.5" } },
		],
		["a library that is not offered", { version: "1.14.0", libraries: { "bats-detik": "1.0.0" } }],
		[
			"a library that is not offered beside one that is",
			{ version: "1.14.0", libraries: { "bats-support": "0.3.0", "bats-detik": "1.0.0" } },
		],
		["a library in another case", { version: "1.14.0", libraries: { "Bats-Support": "0.3.0" } }],
		["a library version that is a range", { version: "1.14.0", libraries: { "bats-support": "^0.3.0" } }],
		["a library version that is partial", { version: "1.14.0", libraries: { "bats-support": "0.3" } }],
		["a library version that is a tag", { version: "1.14.0", libraries: { "bats-support": "latest" } }],
		["a library version with a v", { version: "1.14.0", libraries: { "bats-support": "v0.3.0" } }],
		["a library version that is a number", { version: "1.14.0", libraries: { "bats-support": 3 } }],
		["a library version that is an object", { version: "1.14.0", libraries: { "bats-support": { version: "0.3.0" } } }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupBats, ofKind("bats", input)));
	}

	it.effect("is refused with no kind, a kind of another tool and a kind in another case", () =>
		Effect.gen(function* () {
			yield* refuses(SetupBats, { version: "1.14.0" });
			yield* refuses(SetupBats, { kind: "biome", version: "1.14.0" });
			yield* refuses(SetupBats, { kind: "Bats", version: "1.14.0" });
			yield* refuses(SetupBats, { kind: ["bats"], version: "1.14.0" });
		}),
	);

	it.effect("names the rule when libraries name none", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeBats({ version: "1.14.0", libraries: {} }));
			assert.include(String(error), "bats libraries names no library");
		}),
	);

	for (const name of ["bats-assert", "bats-file"] as const) {
		it.effect(`names the library that needs bats-support: ${name}`, () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(
					decodeBats({ version: "1.14.0", libraries: { [name]: LIBRARY_VERSIONS[name] } }),
				);
				assert.include(String(error), `${name} needs bats-support`);
			}),
		);
	}
});

describe("SetupTools bats", () => {
	it.effect("decodes bats alone and beside Biome", () =>
		Effect.gen(function* () {
			const alone = (yield* decodeStrict(SetupTools, [{ kind: "bats", version: "1.14.0" }])) as SetupTools;
			assert.instanceOf(alone[0], SetupBats);
			const both = (yield* decodeStrict(SetupTools, [
				{ kind: "biome", version: "2.3.14" },
				{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0" } },
			])) as SetupTools;
			assert.strictEqual((both[1] as SetupBats).version, "1.14.0");
			assert.strictEqual((both[0] as SetupBiomeVersion).version, "2.3.14");
		}),
	);

	it.effect("refuses bats that is empty, a string, or beside a tool the plan does not offer", () =>
		Effect.gen(function* () {
			yield* refuses(SetupTools, [{ kind: "bats" }]);
			yield* refuses(SetupTools, [{ kind: "bats", version: 1 }]);
			yield* refuses(SetupTools, [
				{ kind: "bats", version: "1.14.0" },
				{ kind: "kcov", version: "43.0.0" },
			]);
		}),
	);

	it.effect("a setup that holds only bats is accepted", () =>
		Effect.gen(function* () {
			yield* decodeStrict(PlanSetup, { tools: [{ kind: "bats", version: "1.14.0" }] });
		}),
	);
});

describe("PlanSetup tools", () => {
	it.effect("decodes a setup that holds only tools", () =>
		Effect.gen(function* () {
			const setup = (yield* decodeStrict(PlanSetup, {
				tools: [{ kind: "biome", version: "2.3.14" }],
			})) as PlanSetup;
			assert.strictEqual((setup.tools?.[0] as SetupBiomeVersion | undefined)?.version, "2.3.14");
			assert.isUndefined(setup.runtimes);
		}),
	);

	it.effect("decodes tools beside everything else", () =>
		Effect.gen(function* () {
			yield* decodeStrict(PlanSetup, {
				runtimes: [{ name: "node", version: "24.11.0" }],
				packageManager: { name: "pnpm", version: "12.10.1" },
				install: { mode: "frozen", ignoreScripts: true },
				tools: [{ kind: "biome", version: "2.3.14" }],
			});
		}),
	);

	it.effect("refuses empty tools, the object form, and a tool the plan does not offer", () =>
		Effect.gen(function* () {
			yield* refuses(PlanSetup, { tools: [] });
			yield* refuses(PlanSetup, { tools: {} });
			yield* refuses(PlanSetup, { tools: { biome: { version: "2.3.14" } } });
			yield* refuses(PlanSetup, { tools: [{ kind: "kcov", version: "43.0.0" }] });
			yield* refuses(PlanSetup, { tools: [{ kind: "biome", version: "1.9.4" }] });
			yield* refuses(PlanSetup, { tools: [{ kind: "biome", version: "2.3.14", source: "config" }] });
		}),
	);
});

describe("TOOL_NAME, TOOL_VERSION and SHA256", () => {
	for (const name of ["actionlint", "a", "0", "a.b", "a_b", "a-b", "a1.2_3-4", "a".repeat(63)]) {
		it(`TOOL_NAME accepts ${JSON.stringify(name)}`, () => {
			assert.isTrue(TOOL_NAME.test(name));
		});
	}
	for (const name of [
		"",
		"A",
		"Actionlint",
		".a",
		"-a",
		"_a",
		"..",
		"a/b",
		"a\\b",
		"a b",
		"a\n",
		"a\nb",
		"a".repeat(64),
		"a%2Fb",
	]) {
		it(`TOOL_NAME refuses ${JSON.stringify(name)}`, () => {
			assert.isFalse(TOOL_NAME.test(name));
		});
	}
	for (const version of [
		"1.7.9",
		"v1.7.9",
		"43",
		"1.0.0-rc.1",
		"2024.01.02",
		"1.2.3+build",
		"a_b",
		"0",
		"1".repeat(64),
	]) {
		it(`TOOL_VERSION accepts ${JSON.stringify(version)}`, () => {
			assert.isTrue(TOOL_VERSION.test(version));
		});
	}
	for (const version of ["", ".1", "-1", "+1", "_1", "1/2", "../1", "1\\2", "1 2", "1\n", "1\n2", "1".repeat(65)]) {
		it(`TOOL_VERSION refuses ${JSON.stringify(version)}`, () => {
			assert.isFalse(TOOL_VERSION.test(version));
		});
	}
	it("SHA256 is 64 lower-case hex characters, no more and no less, with no algorithm in front", () => {
		assert.isTrue(SHA256.test("a".repeat(64)));
		assert.isTrue(SHA256.test("0123456789abcdef".repeat(4)));
		for (const value of [
			"",
			"a".repeat(63),
			"a".repeat(65),
			"A".repeat(64),
			"g".repeat(64),
			`sha256:${"a".repeat(64)}`,
			`${"a".repeat(64)}\n`,
			` ${"a".repeat(64)}`,
		]) {
			assert.isFalse(SHA256.test(value), JSON.stringify(value));
		}
	});
	it("carry the u flag, so the JSON Schema generator emits them", () => {
		for (const pattern of [TOOL_NAME, TOOL_VERSION, SHA256]) assert.strictEqual(pattern.flags, "u");
	});
});

describe("SetupDownload", () => {
	const URL = "https://github.com/rhysd/actionlint/releases/download/v1.7.9/actionlint_1.7.9_linux_amd64.tar.gz";
	/** The spec's example entry. */
	const actionlint = { name: "actionlint", version: "1.7.9", format: "tar", url: URL, binary: "actionlint" } as const;
	const decodeDownload = (input: unknown) => decodeStrict(SetupDownload, ofKind("download", input));

	it.effect("decodes the spec's actionlint entry, and keeps what it said", () =>
		Effect.gen(function* () {
			const download = (yield* decodeDownload(actionlint)) as SetupDownload;
			assert.instanceOf(download, SetupDownload);
			assert.deepStrictEqual(
				{ ...download },
				{ kind: "download", name: "actionlint", version: "1.7.9", format: "tar", url: URL, binary: "actionlint" },
			);
			assert.isUndefined(download.subdirectory);
			assert.isUndefined(download.sha256);
		}),
	);

	it.effect("decodes each format, a subdirectory for an archive and a sha256 for any", () =>
		Effect.gen(function* () {
			const digest = "a".repeat(64);
			const file = (yield* decodeDownload({ ...actionlint, format: "file", sha256: digest })) as SetupDownload;
			assert.strictEqual(file.format, "file");
			assert.strictEqual(file.sha256, digest);
			const zip = (yield* decodeDownload({
				...actionlint,
				format: "zip",
				subdirectory: "bin",
				sha256: digest,
			})) as SetupDownload;
			assert.strictEqual(zip.format, "zip");
			assert.strictEqual(zip.subdirectory, "bin");
			const tar = (yield* decodeDownload({ ...actionlint, subdirectory: "pkg-1.7.9/bin" })) as SetupDownload;
			assert.strictEqual(tar.subdirectory, "pkg-1.7.9/bin");
		}),
	);

	it.effect("takes a binary and a subdirectory of exactly the limit", () =>
		Effect.gen(function* () {
			yield* decodeDownload({ ...actionlint, binary: "a".repeat(MAX_BINARY_LENGTH) });
			yield* decodeDownload({ ...actionlint, subdirectory: "a".repeat(MAX_SUBDIRECTORY_LENGTH) });
		}),
	);

	it.effect("decodes a subdirectory with dots that are not a segment of their own", () =>
		Effect.gen(function* () {
			for (const subdirectory of ["a..b", "..a", "a..", "...", "bin/.hidden", "pkg/a:b", "ab:c"]) {
				yield* decodeDownload({ ...actionlint, subdirectory });
			}
		}),
	);

	for (const [label, input] of [
		["no name", { ...actionlint, name: undefined }],
		["no version", { ...actionlint, version: undefined }],
		["no url", { ...actionlint, url: undefined }],
		["no format", { ...actionlint, format: undefined }],
		["no binary", { ...actionlint, binary: undefined }],
		["a name in upper case", { ...actionlint, name: "ActionLint" }],
		["a name with a slash", { ...actionlint, name: "a/b" }],
		["a name that is a path segment", { ...actionlint, name: ".." }],
		["an empty name", { ...actionlint, name: "" }],
		["a name of 64 characters", { ...actionlint, name: "a".repeat(64) }],
		["a version with a slash", { ...actionlint, version: "1/2" }],
		["a version that is a path segment", { ...actionlint, version: ".." }],
		["an empty version", { ...actionlint, version: "" }],
		["a version with a line break", { ...actionlint, version: "1.7.9\n" }],
		["a version that is a number", { ...actionlint, version: 1 }],
		["a format that is not offered", { ...actionlint, format: "xz" }],
		["a format of tgz", { ...actionlint, format: "tgz" }],
		["a format in another case", { ...actionlint, format: "TAR" }],
		["a binary with a slash", { ...actionlint, binary: "bin/actionlint" }],
		["a binary with a backslash", { ...actionlint, binary: "bin\\actionlint" }],
		["a binary that is a dot", { ...actionlint, binary: "." }],
		["a binary that is two dots", { ...actionlint, binary: ".." }],
		["an empty binary", { ...actionlint, binary: "" }],
		["a binary with a line break", { ...actionlint, binary: "action\nlint" }],
		["a binary with a carriage return", { ...actionlint, binary: "action\rlint" }],
		["a binary with a line separator", { ...actionlint, binary: "action\u2028lint" }],
		["a binary with a paragraph separator", { ...actionlint, binary: "action\u2029lint" }],
		["a binary with a NUL", { ...actionlint, binary: "action\u0000lint" }],
		["a binary with a tab", { ...actionlint, binary: "action\tlint" }],
		["a binary with a C0 control character", { ...actionlint, binary: "action\u001flint" }],
		["a binary with DEL", { ...actionlint, binary: "action\u007flint" }],
		["a binary one character over the limit", { ...actionlint, binary: "a".repeat(MAX_BINARY_LENGTH + 1) }],
		["a sha256 in upper case", { ...actionlint, sha256: "A".repeat(64) }],
		["a sha256 of 63 characters", { ...actionlint, sha256: "a".repeat(63) }],
		["a sha256 with its algorithm", { ...actionlint, sha256: `sha256:${"a".repeat(64)}` }],
		["a sha256 that is a sha512", { ...actionlint, sha256: "a".repeat(128) }],
		["an unknown key", { ...actionlint, check: "actionlint -version" }],
		["an env, which a download never has", { ...actionlint, env: {} }],
		["a path, which a download never has", { ...actionlint, path: ["bin"] }],
		["a cache, which a download never has", { ...actionlint, cache: "off" }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupDownload, ofKind("download", input)));
	}

	for (const [label, url] of [
		["an http address", URL.replace("https:", "http:")],
		["an address with a user", "https://user@github.com/a/b.tar.gz"],
		["an address with a user and a password", "https://user:secret@github.com/a/b.tar.gz"],
		["an address with an empty user", "https://@github.com/a/b.tar.gz"],
		["an address with a password only", "https://:secret@github.com/a/b.tar.gz"],
		["a userinfo hidden behind a backslash", "https://github.com\\@evil.example/a.tar.gz"],
		["a file address", "file:///etc/passwd"],
		["an ftp address", "ftp://example.test/a.tar.gz"],
		["a scheme in upper case", URL.replace("https:", "HTTPS:")],
		["a scheme-relative address", "//github.com/a/b.tar.gz"],
		["a path", "/a/b.tar.gz"],
		["no host", "https:///a/b.tar.gz"],
		["only the scheme", "https://"],
		["an empty string", ""],
		["a space", "https://github.com/a b.tar.gz"],
		["a line break", "https://github.com/a\nb.tar.gz"],
		["a tab, which a URL parser would drop", "https://git\thub.com/a.tar.gz"],
		["a carriage return", "https://github.com/a\rb.tar.gz"],
		["a leading space", ` ${URL}`],
		["a trailing line break", `${URL}\n`],
		["a backslash", "https://github.com/a\\b.tar.gz"],
		["a NUL in the host", "https://git\u0000hub.com/a.tar.gz"],
		["a NUL in the path", "https://github.com/a\u0000b.tar.gz"],
		["a C0 control character in the query", "https://github.com/a.tar.gz?x=\u001fy"],
		["an escape character in the fragment", "https://github.com/a.tar.gz#\u001bx"],
		["a DEL in the host", "https://git\u007fhub.com/a.tar.gz"],
		["a DEL in the path", "https://github.com/a\u007fb.tar.gz"],
		[
			"an address one character over the limit",
			`https://example.test/${"a".repeat(MAX_URL_LENGTH - "https://example.test/".length + 1)}`,
		],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(SetupDownload, ofKind("download", { ...actionlint, url })));
	}

	it.effect("takes an address of exactly the limit, and an @ in its path or query", () =>
		Effect.gen(function* () {
			const prefix = "https://example.test/";
			yield* decodeDownload({ ...actionlint, url: `${prefix}${"a".repeat(MAX_URL_LENGTH - prefix.length)}` });
			yield* decodeDownload({ ...actionlint, url: "https://example.test/@scope/pkg@1.0.0.tar.gz" });
			yield* decodeDownload({ ...actionlint, url: "https://example.test/a.tar.gz?token=a@b#frag@x" });
			yield* decodeDownload({ ...actionlint, url: "https://example.test:8443/a.tar.gz" });
			yield* decodeDownload({ ...actionlint, url: "https://[::1]/a.tar.gz" });
		}),
	);

	for (const [label, subdirectory] of [
		["an empty subdirectory", ""],
		["an absolute subdirectory", "/usr/bin"],
		["a subdirectory of two dots", ".."],
		["a subdirectory that starts with ..", "../bin"],
		["a subdirectory with a .. segment in the middle", "pkg/../bin"],
		["a subdirectory that ends in a .. segment", "pkg/.."],
		["a subdirectory with a .. segment behind a line break", "a\n/../b"],
		["a subdirectory with a line break", "pkg\nbin"],
		["a subdirectory with a carriage return", "pkg\rbin"],
		["a subdirectory with a line separator", "pkg\u2028bin"],
		["a subdirectory with a paragraph separator", "pkg\u2029bin"],
		[
			"a subdirectory whose .. segment is spelled with backslashes, which the installer reads as a separator",
			"pkg\\..\\bin",
		],
		["a subdirectory with a backslash", "pkg\\bin"],
		["a subdirectory that is not a string", 1],
		// The installer drops an empty or `.` segment, so the plan's first segment would not be the installer's.
		["a subdirectory with a leading ./", "./bin"],
		["a subdirectory of one dot", "."],
		["a subdirectory with a trailing slash", "bin/"],
		["a subdirectory with a doubled slash", "pkg//bin"],
		["a subdirectory with a . segment in the middle", "pkg/./bin"],
		["a subdirectory with a trailing . segment", "pkg/."],
		["a subdirectory that is a slash alone", "/"],
		// The installer refuses a drive prefix as it does an absolute path.
		["a subdirectory with a drive prefix", "C:bin"],
		["a subdirectory with a drive prefix in lower case", "c:pkg/bin"],
		["a subdirectory with a drive and a slash", "C:/pkg/bin"],
		["a subdirectory with a NUL", "pkg\u0000bin"],
		["a subdirectory with a tab", "pkg\tbin"],
		["a subdirectory with a C0 control character", "pkg\u001fbin"],
		["a subdirectory with an escape character", "pkg\u001bbin"],
		["a subdirectory with DEL", "pkg\u007fbin"],
		["a subdirectory one character over the limit", "a".repeat(MAX_SUBDIRECTORY_LENGTH + 1)],
	] as const) {
		it.effect(`refuses ${label}`, () =>
			refuses(SetupDownload, ofKind("download", { ...actionlint, format: "zip", subdirectory })),
		);
	}

	it.effect("refuses a subdirectory beside the file format, and says so", () =>
		Effect.gen(function* () {
			const input = ofKind("download", { ...actionlint, format: "file", subdirectory: "bin" });
			yield* refuses(SetupDownload, input);
			const error = yield* Effect.flip(decodeStrict(SetupDownload, input));
			assert.include(String(error), "subdirectory needs format tar or zip");
		}),
	);

	it.effect("is refused with no kind, a kind of another tool and a kind in another case", () =>
		Effect.gen(function* () {
			yield* refuses(SetupDownload, actionlint);
			yield* refuses(SetupDownload, { kind: "biome", ...actionlint });
			yield* refuses(SetupDownload, { kind: "Download", ...actionlint });
			yield* refuses(SetupDownload, { kind: ["download"], ...actionlint });
		}),
	);
});

describe("SetupTools download", () => {
	const URL = "https://example.test/tool.tar.gz";
	const download = (name: string, fields: Record<string, unknown> = {}) =>
		({ kind: "download", name, version: "1.0.0", format: "tar", url: URL, binary: name, ...fields }) as const;
	const biome = { kind: "biome", version: "2.3.14" } as const;
	const bats = { kind: "bats", version: "1.14.0" } as const;

	it.effect("decodes a download among the other kinds, each as its own class, in the order given", () =>
		Effect.gen(function* () {
			const tools = (yield* decodeStrict(SetupTools, [biome, download("actionlint"), bats])) as SetupTools;
			assert.instanceOf(tools[0], SetupBiomeVersion);
			assert.instanceOf(tools[1], SetupDownload);
			assert.instanceOf(tools[2], SetupBats);
			assert.strictEqual((tools[1] as SetupDownload).name, "actionlint");
			const first = (yield* decodeStrict(SetupTools, [download("actionlint"), biome])) as SetupTools;
			assert.instanceOf(first[0], SetupDownload);
		}),
	);

	it.effect("takes two downloads with different names, even at the same version and address", () =>
		Effect.gen(function* () {
			yield* decodeStrict(SetupTools, [download("one"), download("two")]);
		}),
	);

	it.effect("names the rule and the name when a name is used twice", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodeStrict(SetupTools, [download("actionlint"), biome, download("actionlint", { version: "2.0.0" })]),
			);
			assert.isTrue(Schema.isSchemaError(error));
			assert.include(String(error), 'tool "actionlint" appears more than once');
		}),
	);

	it.effect("refuses a name used twice though everything else differs, and names the first repeat in list order", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodeStrict(SetupTools, [
					download("one"),
					download("two"),
					download("two", { format: "file", url: "https://example.test/other" }),
					download("one"),
				]),
			);
			// `two` is repeated before `one` is, reading the list from the top.
			assert.include(String(error), 'tool "two" appears more than once');
			assert.notInclude(String(error), 'tool "one"');
		}),
	);

	it.effect("takes a download named for a kind, since a name is not a kind", () =>
		Effect.gen(function* () {
			yield* decodeStrict(SetupTools, [biome, bats, download("biome"), download("bats")]);
		}),
	);

	it.effect("accepts as many distinct downloads as a list may hold, and refuses one more by its length", () =>
		Effect.gen(function* () {
			const many = (count: number) => Array.from({ length: count }, (_, at) => download(`tool${at}`));
			yield* decodeStrict(SetupTools, many(MAX_TOOLS));
			const error = yield* Effect.flip(decodeStrict(SetupTools, many(MAX_TOOLS + 1)));
			assert.isTrue(Schema.isSchemaError(error));
			assert.notInclude(String(error), "more than once");
		}),
	);

	it.effect("still refuses a Biome or bats named twice beside downloads", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(decodeStrict(SetupTools, [biome, download("a"), biome]));
			assert.include(String(error), "tools names biome more than once");
		}),
	);

	it.effect("refuses a download with a field of another kind, and a Biome with a download's field", () =>
		Effect.gen(function* () {
			yield* refuses(SetupTools, [{ ...download("a"), source: "config" }]);
			yield* refuses(SetupTools, [{ kind: "biome", version: "2.3.14", url: URL }]);
			yield* refuses(SetupTools, [{ kind: "bats", version: "1.14.0", name: "bats" }]);
			yield* refuses(SetupTools, [{ kind: "download", name: "a" }]);
		}),
	);

	it.effect("a setup that holds only a download is accepted", () =>
		Effect.gen(function* () {
			const setup = (yield* decodeStrict(PlanSetup, { tools: [download("actionlint")] })) as PlanSetup;
			assert.instanceOf(setup.tools?.[0], SetupDownload);
		}),
	);
});

describe("SetupBuild", () => {
	/** The spec's two example tools, written as `build` entries (the kcov and rust of the design, section 20). */
	const kcov = {
		name: "kcov",
		version: "43",
		build:
			'sudo apt-get update\nsudo apt-get install -y --no-install-recommends cmake g++\ncurl -fsSL https://github.com/SimonKagstrom/kcov/archive/refs/tags/v43.tar.gz | tar -xz\ncmake -S kcov-43 -B build -DCMAKE_INSTALL_PREFIX="$SILK_TOOL_PREFIX"\nmake -C build -j install',
		check: '"$SILK_TOOL_PREFIX/bin/kcov" --version',
		path: ["bin"],
		env: { KCOV_PATH: { path: "bin/kcov" } },
	} as const;
	const rust = {
		name: "rust",
		version: "1.92.0",
		build:
			"curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain 1.92.0",
		check: "\"$SILK_TOOL_PREFIX/cargo/bin/rustc\" --version | grep -F 'rustc 1.92.0 '",
		path: ["cargo/bin"],
		env: { RUSTUP_HOME: { path: "rustup" }, CARGO_HOME: { path: "cargo" } },
	} as const;
	/** The least a build entry says. */
	const least = { name: "tool", version: "1", build: "true", check: "true" } as const;
	const decodeBuild = (input: unknown) => decodeStrict(SetupBuild, ofKind("build", input));
	const refusesBuild = (input: unknown) => refuses(SetupBuild, ofKind("build", input));

	it.effect("decodes the spec's kcov and rust, and keeps what each said", () =>
		Effect.gen(function* () {
			const decoded = (yield* decodeBuild(kcov)) as SetupBuild;
			assert.instanceOf(decoded, SetupBuild);
			assert.strictEqual(decoded.kind, "build");
			assert.strictEqual(decoded.name, "kcov");
			assert.strictEqual(decoded.version, "43");
			assert.strictEqual(decoded.build, kcov.build);
			assert.strictEqual(decoded.check, kcov.check);
			assert.deepStrictEqual([...(decoded.path ?? [])], ["bin"]);
			assert.deepStrictEqual({ ...decoded.env }, { KCOV_PATH: { path: "bin/kcov" } });
			assert.isUndefined(decoded.timeoutSeconds);
			const second = (yield* decodeBuild(rust)) as SetupBuild;
			assert.deepStrictEqual({ ...second.env }, { RUSTUP_HOME: { path: "rustup" }, CARGO_HOME: { path: "cargo" } });
		}),
	);

	it.effect("takes the least an entry may say, with path, env and timeoutSeconds left out", () =>
		Effect.gen(function* () {
			const decoded = (yield* decodeBuild(least)) as SetupBuild;
			assert.isUndefined(decoded.path);
			assert.isUndefined(decoded.env);
			assert.isUndefined(decoded.timeoutSeconds);
		}),
	);

	it.effect("takes a whole number of seconds of 1 or more, and nothing else", () =>
		Effect.gen(function* () {
			for (const timeoutSeconds of [1, 2, 3600, 86400]) {
				assert.strictEqual(
					((yield* decodeBuild({ ...least, timeoutSeconds })) as SetupBuild).timeoutSeconds,
					timeoutSeconds,
				);
			}
			for (const timeoutSeconds of [0, -1, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
				yield* refusesBuild({ ...least, timeoutSeconds });
			}
		}),
	);

	it.effect("takes a build and a check of exactly the limit, and refuses one more or an empty one", () =>
		Effect.gen(function* () {
			yield* decodeBuild({ ...least, build: "a".repeat(MAX_COMMAND_LENGTH), check: "a".repeat(MAX_COMMAND_LENGTH) });
			yield* refusesBuild({ ...least, build: "a".repeat(MAX_COMMAND_LENGTH + 1) });
			yield* refusesBuild({ ...least, check: "a".repeat(MAX_COMMAND_LENGTH + 1) });
			yield* refusesBuild({ ...least, build: "" });
			yield* refusesBuild({ ...least, check: "" });
		}),
	);

	it.effect("refuses a missing build, a missing check and a build or check that is not a string", () =>
		Effect.gen(function* () {
			const { build: _build, ...noBuild } = least;
			const { check: _check, ...noCheck } = least;
			yield* refusesBuild(noBuild);
			yield* refusesBuild(noCheck);
			yield* refusesBuild({ ...least, build: 1 });
			yield* refusesBuild({ ...least, check: ["true"] });
			yield* refusesBuild({ ...least, build: null });
		}),
	);

	it.effect("takes the name and version rules a download does, and refuses a missing one", () =>
		Effect.gen(function* () {
			yield* decodeBuild({ ...least, name: "a".repeat(63), version: "1.2.3-rc.1+build_5" });
			for (const name of ["", "A", "a b", "a/b", "-a", ".a", "a".repeat(64), "a\n"]) {
				yield* refusesBuild({ ...least, name });
			}
			for (const version of ["", "a b", "1/2", "-1", "1\n", "1".repeat(65)]) {
				yield* refusesBuild({ ...least, version });
			}
			const { name: _name, ...noName } = least;
			const { version: _version, ...noVersion } = least;
			yield* refusesBuild(noName);
			yield* refusesBuild(noVersion);
		}),
	);

	it.effect("takes up to the most path entries, each once, and refuses one more or a repeat", () =>
		Effect.gen(function* () {
			const many = (count: number) => Array.from({ length: count }, (_, at) => `bin${at}`);
			yield* decodeBuild({ ...least, path: many(MAX_PATH_ENTRIES) });
			yield* refusesBuild({ ...least, path: many(MAX_PATH_ENTRIES + 1) });
			yield* refusesBuild({ ...least, path: ["bin", "bin"] });
			yield* decodeBuild({ ...least, path: ["bin", "bin2", "sbin/x"] });
		}),
	);

	// Review focus 1: a path that leaves the tool's directory, or hides a segment behind a line break.
	for (const [label, bad] of [
		["an empty path", ""],
		["a path that is .", "."],
		["a path that is ..", ".."],
		["a path that climbs out", "../x"],
		["a path that climbs out in the middle", "a/../b"],
		["a path that climbs out at the end", "a/.."],
		["an absolute path", "/usr/bin"],
		["a path with a . segment", "a/./b"],
		["a path with a leading ./", "./bin"],
		["a path with a trailing slash", "bin/"],
		["a path with a doubled slash", "a//b"],
		["a path with a backslash", "a\\b"],
		["a backslash that hides a .. segment", "a\\..\\b"],
		["a drive prefix", "C:bin"],
		["a drive prefix with a slash", "C:/bin"],
		["a line break in the middle", "a\nb"],
		["a line break that hides a .. segment", "a\n/../b"],
		["a carriage return", "a\rb"],
		["a NUL", "a\u0000b"],
		["a tab", "a\tb"],
		["DEL", "a\u007fb"],
		["a line separator", "a\u2028b"],
		["a paragraph separator", "a\u2029b"],
		["a path longer than the limit", `${"a".repeat(MAX_SUBDIRECTORY_LENGTH)}x`],
	] as const) {
		it.effect(`refuses ${label} in path and in an env path`, () =>
			Effect.gen(function* () {
				yield* refusesBuild({ ...least, path: [bad] });
				yield* refusesBuild({ ...least, env: { HOME_OF_TOOL: { path: bad } } });
			}),
		);
	}

	it.effect("takes a path of exactly the limit and one with dots that are not a segment of their own", () =>
		Effect.gen(function* () {
			yield* decodeBuild({ ...least, path: ["a".repeat(MAX_SUBDIRECTORY_LENGTH)] });
			for (const path of ["a..b", "..a", "a..", "...", "bin/.hidden", "pkg/a:b", "ab:c", "cargo/bin"]) {
				yield* decodeBuild({ ...least, path: [path], env: { X: { path } } });
			}
		}),
	);

	describe("env", () => {
		it.effect("takes a relative path and a literal value, each strict", () =>
			Effect.gen(function* () {
				const decoded = (yield* decodeBuild({
					...least,
					env: { A: { path: "lib" }, B: { value: "" }, C: { value: "x y\nz" } },
				})) as SetupBuild;
				assert.deepStrictEqual({ ...decoded.env }, { A: { path: "lib" }, B: { value: "" }, C: { value: "x y\nz" } });
			}),
		);

		for (const [label, value] of [
			["a value that holds both path and value", { path: "a", value: "b" }],
			["an empty value object", {}],
			["a value with an unknown key", { value: "a", extra: 1 }],
			["a path with an unknown key", { path: "a", extra: 1 }],
			["a bare string", "a"],
			["a number", 1],
			["null", null],
			["a path that is not a string", { path: 1 }],
			["a value that is not a string", { value: 1 }],
			["a value that holds a NUL", { value: "a\u0000b" }],
			["a value one character over the limit", { value: "a".repeat(MAX_ENV_VALUE_LENGTH + 1) }],
		] as const) {
			it.effect(`refuses ${label}`, () => refusesBuild({ ...least, env: { NAME: value } }));
		}

		it.effect("takes a value of exactly the limit", () =>
			decodeBuild({ ...least, env: { A: { value: "a".repeat(MAX_ENV_VALUE_LENGTH) } } }),
		);

		it.effect("decodes the two forms as the union members they are, and refuses each one's key in the other", () =>
			Effect.gen(function* () {
				yield* decodeStrict(BuildEnvValue, { path: "a" });
				yield* decodeStrict(BuildEnvValue, { value: "a" });
				yield* refuses(BuildEnvValue, { path: "a", value: "a" });
				yield* refuses(BuildEnvValue, { path: "../a" });
			}),
		);

		for (const [label, name] of [
			["an empty name", ""],
			["a name with an =", "A=B"],
			["a name that is =", "="],
			["a name with a NUL", "A\u0000B"],
			["a name of one character over the limit", "A".repeat(MAX_ENV_NAME_LENGTH + 1)],
			["PATH", "PATH"],
			["path", "path"],
			["Path", "Path"],
			["pAtH", "pAtH"],
			[TOOL_PREFIX_VARIABLE, TOOL_PREFIX_VARIABLE],
			["the prefix variable in lower case", TOOL_PREFIX_VARIABLE.toLowerCase()],
			["the prefix variable in mixed case", "Silk_Tool_Prefix"],
		] as const) {
			it.effect(`refuses an env named ${label}`, () => refusesBuild({ ...least, env: { [name]: { value: "x" } } }));
		}

		it.effect("takes names that only look like the refused ones, and a name of exactly the limit", () =>
			Effect.gen(function* () {
				for (const name of [
					"PATHS",
					"MY_PATH",
					"XPATH",
					"PATH2",
					"SILK_TOOL_PREFIX2",
					"SILK_TOOL",
					"_",
					"a-b",
					"A".repeat(MAX_ENV_NAME_LENGTH),
				]) {
					yield* decodeBuild({ ...least, env: { [name]: { value: "x" } } });
				}
			}),
		);

		it.effect("refuses two names that differ only by case, and names the rule and the second name", () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(
					decodeStrict(SetupBuild, ofKind("build", { ...least, env: { Foo: { value: "1" }, FOO: { value: "2" } } })),
				);
				assert.isTrue(Schema.isSchemaError(error));
				assert.include(String(error), "differ only by case");
				// Names that differ in more than case are fine.
				yield* decodeBuild({ ...least, env: { Foo: { value: "1" }, FOO2: { value: "2" } } });
			}),
		);

		it.effect("refuses __proto__ as a name, from JSON text where it is an own key, and says why in the message", () =>
			Effect.gen(function* () {
				// An object literal would set the prototype and not a key, so the input is parsed from text.
				const text = (name: string) =>
					JSON.parse(`{"${name}":{"value":"x"},"OTHER":{"value":"y"}}`) as Record<string, unknown>;
				assert.deepStrictEqual(Object.keys(text("__proto__")), ["__proto__", "OTHER"]);
				const error = yield* Effect.flip(
					decodeStrict(SetupBuild, ofKind("build", { ...least, env: text("__proto__") })),
				);
				assert.isTrue(Schema.isSchemaError(error));
				assert.include(String(error), "env may not name __proto__");
				// Only that exact name: the others that look like it are ordinary variables.
				for (const name of ["__PROTO__", "__proto", "proto__", "constructor", "prototype"]) {
					yield* decodeBuild({ ...least, env: text(name) });
				}
			}),
		);

		it.effect("takes the most variables a tool may name, and refuses one more", () =>
			Effect.gen(function* () {
				const many = (count: number) =>
					Object.fromEntries(Array.from({ length: count }, (_, at) => [`V${at}`, { value: "x" }]));
				yield* decodeBuild({ ...least, env: many(MAX_ENV_VARIABLES) });
				yield* refusesBuild({ ...least, env: many(MAX_ENV_VARIABLES + 1) });
			}),
		);
	});

	it.effect("refuses an unknown key in the tool and a field of another kind", () =>
		Effect.gen(function* () {
			yield* refusesBuild({ ...least, extra: 1 });
			yield* refusesBuild({ ...least, url: "https://example.test/x" });
			yield* refusesBuild({ ...least, format: "tar" });
			yield* refusesBuild({ ...least, binary: "tool" });
			yield* refusesBuild({ ...least, sha256: "a".repeat(64) });
			yield* refusesBuild({ ...least, source: "config" });
			yield* refusesBuild({ ...least, libraries: {} });
			yield* refusesBuild({ ...least, cache: "a" });
		}),
	);

	it.effect("refuses what is not an entry of this kind", () =>
		Effect.gen(function* () {
			yield* refuses(SetupBuild, { ...least, kind: "download" });
			yield* refuses(SetupBuild, { ...least, kind: "Build" });
			yield* refuses(SetupBuild, least);
			yield* refuses(SetupBuild, null);
		}),
	);
});

describe("SetupTools build", () => {
	const build = (name: string, fields: Record<string, unknown> = {}) =>
		({ kind: "build", name, version: "1", build: "true", check: "true", ...fields }) as const;
	const download = (name: string) =>
		({
			kind: "download",
			name,
			version: "1.0.0",
			format: "tar",
			url: "https://example.test/t.tar.gz",
			binary: name,
		}) as const;
	const biome = { kind: "biome", version: "2.3.14" } as const;
	const bats = { kind: "bats", version: "1.14.0" } as const;

	it.effect("decodes a build among the other three kinds, each as its own class, in the order given", () =>
		Effect.gen(function* () {
			const tools = (yield* decodeStrict(SetupTools, [
				build("kcov"),
				biome,
				download("actionlint"),
				bats,
			])) as SetupTools;
			assert.instanceOf(tools[0], SetupBuild);
			assert.instanceOf(tools[1], SetupBiomeVersion);
			assert.instanceOf(tools[2], SetupDownload);
			assert.instanceOf(tools[3], SetupBats);
			const last = (yield* decodeStrict(SetupTools, [biome, build("kcov")])) as SetupTools;
			assert.instanceOf(last[1], SetupBuild);
		}),
	);

	it.effect("names the rule and the name when a build is named twice, at the second entry's name", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				decodeStrict(SetupTools, [build("kcov"), biome, build("kcov", { version: "2" })]),
			);
			assert.isTrue(Schema.isSchemaError(error));
			assert.include(String(error), 'tool "kcov" appears more than once');
		}),
	);

	it.effect("refuses a download and a build that share a name, in either order", () =>
		Effect.gen(function* () {
			for (const tools of [
				[download("zig"), build("zig")],
				[build("zig"), download("zig")],
			]) {
				const error = yield* Effect.flip(decodeStrict(SetupTools, tools));
				assert.include(String(error), 'tool "zig" appears more than once');
			}
		}),
	);

	it.effect("takes two builds with different names, a build named for a kind and as many as a list may hold", () =>
		Effect.gen(function* () {
			yield* decodeStrict(SetupTools, [build("one"), build("two")]);
			yield* decodeStrict(SetupTools, [biome, bats, build("biome"), build("bats")]);
			yield* decodeStrict(
				SetupTools,
				Array.from({ length: MAX_TOOLS }, (_, at) => build(`tool${at}`)),
			);
		}),
	);

	it.effect("a setup that holds only a build is accepted", () =>
		Effect.gen(function* () {
			const setup = (yield* decodeStrict(PlanSetup, { tools: [build("kcov")] })) as PlanSetup;
			assert.instanceOf(setup.tools?.[0], SetupBuild);
		}),
	);
});

describe("PlanCache", () => {
	it.effect("decodes a write namespace with reads, either alone, and reads only", () =>
		Effect.gen(function* () {
			const both = (yield* decodeStrict(PlanCache, { write: "deps", read: ["deps", "main"] })) as PlanCache;
			assert.strictEqual(both.write, "deps");
			assert.deepStrictEqual([...both.read], ["deps", "main"]);
			const writeOnly = (yield* decodeStrict(PlanCache, { write: "deps", read: [] })) as PlanCache;
			assert.strictEqual(writeOnly.read.length, 0);
			const readOnly = (yield* decodeStrict(PlanCache, { read: ["main"] })) as PlanCache;
			assert.isUndefined(readOnly.write);
		}),
	);

	it.effect("accepts exactly the most namespaces a cache may read", () =>
		Effect.gen(function* () {
			const names = Array.from({ length: MAX_READ_NAMESPACES }, (_, at) => `ns${at}`);
			yield* decodeStrict(PlanCache, { read: names });
		}),
	);

	for (const [label, input] of [
		["a cache that can do nothing: no write and no read", { read: [] }],
		["a missing read", { write: "deps" }],
		[
			"more namespaces to read than the limit",
			{ read: Array.from({ length: MAX_READ_NAMESPACES + 1 }, (_, at) => `ns${at}`) },
		],
		["a namespace read twice", { read: ["main", "main"] }],
		["a write namespace in upper case", { write: "Main", read: [] }],
		["a write namespace with a dash", { write: "a-b", read: [] }],
		["a read namespace with a slash", { read: ["a/b"] }],
		["a write namespace of 64 characters", { write: "a".repeat(64), read: [] }],
		["an unknown key", { write: "deps", read: [], ttl: 7 }],
	] as const) {
		it.effect(`refuses ${label}`, () => refuses(PlanCache, input));
	}
});

describe("the generated document", () => {
	const document = JSON.stringify(Schema.toJsonSchemaDocument(PlanSetup));
	const cacheDocument = JSON.stringify(Schema.toJsonSchemaDocument(PlanCache));

	it("carries the version, integrity and namespace patterns, so a consumer can check them without this code", () => {
		for (const pattern of [EXACT_VERSION, INTEGRITY]) {
			assert.include(document, JSON.stringify(pattern.source).slice(1, -1));
		}
		assert.include(cacheDocument, JSON.stringify(NAMESPACE.source).slice(1, -1));
	});

	it("states what JSON Schema can state: a non-empty runtimes list, and the read limit and uniqueness", () => {
		assert.include(document, '"minItems":1');
		assert.include(cacheDocument, `"maxItems":${MAX_READ_NAMESPACES}`);
		assert.include(cacheDocument, '"uniqueItems":true');
	});

	it("states that bats libraries name at least one library", () => {
		assert.match(document, /"minProperties":1/);
		// The rule it cannot state stays in words.
		assert.include(document, "bats-assert or bats-file without bats-support, which this document cannot state");
	});

	it("states that setup and the libraries each name at least one part (minProperties)", () => {
		const titles: Array<string> = [];
		const walk = (node: unknown): void => {
			if (Array.isArray(node)) {
				node.forEach(walk);
			} else if (node !== null && typeof node === "object") {
				if ("minProperties" in node) {
					assert.strictEqual(node.minProperties, 1);
					titles.push("title" in node ? String(node.title) : "");
				}
				Object.values(node).forEach(walk);
			}
		};
		walk(JSON.parse(document));
		assert.deepStrictEqual(titles.sort(), ["Plan setup", "Setup BATS libraries"]);
	});

	it("does not say it cannot state a rule it states", () => {
		assert.notInclude(document, "tools that name none, which this document cannot state");
		assert.notInclude(document, "setup names at least one part, tools names at least one tool, a Biome");
		// What it still cannot state stays in words.
		assert.include(document, "which this document cannot state: a Biome has major version 2 or later");
	});

	it("states a download's patterns and bounds, and its rules in words", () => {
		for (const pattern of [TOOL_NAME, TOOL_VERSION, SHA256]) {
			assert.include(document, JSON.stringify(pattern.source).slice(1, -1));
		}
		assert.include(document, `"maxLength":${MAX_URL_LENGTH}`);
		// What the document cannot state is said in the description of the part it belongs to.
		assert.include(document, "subdirectory needs format tar or zip");
		assert.include(document, "a name appears once");
	});

	it("says what a tar is and what the kit's record does with a sha256, and no longer a digest in the name", () => {
		// A tarball under any compression the runner's tar reads, with the one thing a runner can lack said.
		assert.include(document, "tar xf, which detects the compression");
		assert.include(document, "xz or bzip2 program");
		assert.include(
			document,
			"a runner whose tar cannot read the compression fails the install with the installer's extractFailed line",
		);
		assert.notInclude(document, "gzip-compressed");
		assert.notInclude(document, "zstd");
		// The record, what a hit under a digest needs, and what happens to an entry without it.
		assert.include(document, "a hit in the runner's tool cache counts only when that record holds the digest");
		assert.include(document, "downloaded again, checked and installed over the entry, once");
		assert.include(document, "leaves the old entry in place");
		assert.include(document, "not a re-hash");
		assert.include(document, "the result says verified is false");
		// The stand-in it replaced is gone from every sentence.
		assert.notInclude(document, "name that holds the digest");
		assert.notInclude(document, "under a name that holds");
	});

	it("states a build's patterns and bounds, and the rules it cannot state in words", () => {
		for (const bound of [
			`"maxLength":${MAX_COMMAND_LENGTH}`,
			`"maxItems":${MAX_PATH_ENTRIES}`,
			`"maxProperties":${MAX_ENV_VARIABLES}`,
			`"maxLength":${MAX_ENV_VALUE_LENGTH}`,
			'"uniqueItems":true',
		]) {
			assert.include(document, bound);
		}
		// The env's name pattern is a key pattern in the document.
		assert.include(document, `{1,${MAX_ENV_NAME_LENGTH}}`);
		assert.include(document, "differ only by case");
		assert.include(document, `No name is PATH or ${TOOL_PREFIX_VARIABLE} in any case`);
		assert.include(document, "no name is __proto__");
		assert.include(document, "This document cannot state those three rules.");
		// A path names a subdirectory of the tool's own directory, never the directory itself.
		assert.include(document, "never the directory itself");
		assert.include(document, "must build into a subdirectory");
		// A build's name is a name among the tools that have one.
		assert.include(document, "a name appears once among the tools that have one (a download or a build)");
	});

	it("says what a build and a check run with, that it is hygiene and not a sandbox, and that no deadline is the default", () => {
		assert.include(document, "do not get anything the rest of setup installed or the workspace");
		assert.include(document, "that is hygiene and reproducibility, not a sandbox, and the plan's commands are trusted");
		assert.include(document, "Left out means no deadline, as for the install");
		assert.include(document, "Name the tool's binary by SILK_TOOL_PREFIX");
		// Nothing the build's own part says a command cannot do: namespaces and the runner are not a boundary.
		const parts: Array<string> = [];
		const walk = (node: unknown): void => {
			if (Array.isArray(node)) {
				node.forEach(walk);
			} else if (node !== null && typeof node === "object") {
				if ("title" in node && String(node.title).startsWith("Setup build")) parts.push(JSON.stringify(node));
				Object.values(node).forEach(walk);
			}
		};
		walk(JSON.parse(document));
		assert.strictEqual(parts.length, 1, "the build's part is found once");
		assert.notMatch(parts[0] ?? "", /\b(?:cannot (?!state\b)|can not|can never|never can)/u);
	});

	it("says no wall clock and no auto", () => {
		assert.notMatch(`${document}${cacheDocument}`, /wall[- ]clock/i);
		assert.notInclude(`${document}${cacheDocument}`, '"auto"');
	});
});
