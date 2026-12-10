import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "@effect/vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Every file under `directory` (recursive) whose name passes `keep`. */
const walk = (directory: string, keep: (name: string) => boolean): Array<string> => {
	const found: Array<string> = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			found.push(...walk(path, keep));
		} else if (keep(entry.name)) {
			found.push(path);
		}
	}
	return found;
};

/** Every module specifier a source imports: `from "x"`, a side-effect `import "x"`, and `import("x")`. */
const specifiersOf = (source: string): ReadonlyArray<string> =>
	[...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'`]([^"'`]+)["'`]/g)].map((match) => match[1] ?? "");

/** The package name of an import specifier, or undefined for relative/builtin. */
const packageOf = (specifier: string): string | undefined => {
	if (specifier.startsWith(".") || specifier.startsWith("node:")) return undefined;
	const segments = specifier.split("/");
	return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
};

/** Every package imported by the files, from static and dynamic import forms. */
const importedPackages = (files: ReadonlyArray<string>): Set<string> => {
	const packages = new Set<string>();
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		for (const specifier of specifiersOf(source)) {
			const name = packageOf(specifier);
			if (name !== undefined) packages.add(name);
		}
	}
	return packages;
};

/**
 * The transitive peer-dependency closure of a set of installed packages.
 *
 * @remarks
 * Some packages are REQUIRED PEERS of others and legitimately never imported
 * by `src/` — `@effect/platform-node` is a required peer of
 * `@effected/github-actions`. The honesty rule below resolves this closure
 * before flagging, so a peer-required dependency is not a false positive.
 */
const peerClosure = (roots: ReadonlySet<string>): Set<string> => {
	const closure = new Set<string>();
	const queue = [...roots];
	while (queue.length > 0) {
		const name = queue.pop();
		if (name === undefined || closure.has(name)) continue;
		closure.add(name);
		try {
			const manifest = JSON.parse(readFileSync(join(repoRoot, "node_modules", name, "package.json"), "utf8")) as {
				peerDependencies?: Record<string, string>;
			};
			for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
				queue.push(peer);
			}
		} catch {
			// Not installed at the root — nothing to close over.
		}
	}
	return closure;
};

describe("dependency honesty", () => {
	it("declares no dependency that src/ neither imports nor peer-requires", () => {
		const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};
		const declared = Object.keys(manifest.dependencies ?? {});
		const sources = walk(join(repoRoot, "src"), (name) => name.endsWith(".ts"));
		const allowed = peerClosure(importedPackages(sources));
		const unjustified = declared.filter((name) => !allowed.has(name));
		assert.deepStrictEqual(
			unjustified,
			[],
			`Declared dependencies neither imported by src/ nor in the peer closure: ${unjustified.join(", ")}`,
		);
	});
});

/**
 * Whether a specifier reaches octokit, directly or through `@effected/github`.
 *
 * @remarks
 * `@effected/github-actions` and `@effected/github-commands` are different
 * packages and must not match.
 */
const reachesOctokit = (specifier: string): boolean =>
	specifier === "@effected/github" ||
	specifier.startsWith("@effected/github/") ||
	specifier === "octokit" ||
	specifier.startsWith("octokit/") ||
	specifier.startsWith("@octokit/");

describe("engine confinement", () => {
	it("recognises every import form of octokit and @effected/github, and only those (the control)", () => {
		const forms = [
			'import { ActionsOidc } from "@effected/github";',
			'import type { Repo } from "@effected/github";',
			'import "@effected/github/side-effect";',
			'const lazy = await import("octokit");',
			'export { request } from "@octokit/request";',
			'import { Octokit } from "@octokit/core/types";',
		];
		for (const form of forms) {
			assert.isTrue(specifiersOf(form).some(reachesOctokit), `missed: ${form}`);
		}
		const innocent = [
			'import { Action } from "@effected/github-actions";',
			'import { x } from "@effected/github-commands";',
			'import { y } from "@effected/github-references";',
			'import { z } from "octokit-like-name-that-is-not-octokit-slash";',
		];
		for (const form of innocent) {
			assert.isFalse(specifiersOf(form).some(reachesOctokit), `false positive: ${form}`);
		}
	});

	it("src/ imports neither @effected/github nor octokit", () => {
		// Only a devDependency (the fake bot's) names them, so `dependencies`
		// honesty cannot see a stray import. The bundle scan sees octokit only if
		// the bundle keeps it, and a type-only or shaken import leaves no trace.
		const sources = walk(join(repoRoot, "src"), (name) => name.endsWith(".ts"));
		assert.isAbove(sources.length, 0, "found no sources to scan");
		const all = sources.flatMap((file) =>
			specifiersOf(readFileSync(file, "utf8")).map((specifier) => ({ file, specifier })),
		);
		// Control: the scan reads real imports, including the kit package whose name this one prefixes.
		assert.isTrue(
			all.some(({ specifier }) => specifier === "@effected/github-actions"),
			"the scan found no imports in src/",
		);
		const offenders = all
			.filter(({ specifier }) => reachesOctokit(specifier))
			.map(({ file, specifier }) => `${file.slice(repoRoot.length)}: ${specifier}`);
		assert.deepStrictEqual(offenders, []);
	});
});

/**
 * Whether a specifier reaches `@effected/runtimes` other than through its
 * `/distribution` subpath.
 *
 * @remarks
 * The package root holds the version resolvers, their HTTP client and release
 * snapshots. The subpath is the pure table of where each runtime comes from, and
 * it is all this action may bundle.
 */
const reachesRuntimesRoot = (specifier: string): boolean =>
	specifier === "@effected/runtimes" ||
	(specifier.startsWith("@effected/runtimes/") && specifier !== "@effected/runtimes/distribution");

describe("runtimes confinement", () => {
	it("recognises the root and every other subpath, and not the distribution subpath (the control)", () => {
		for (const form of [
			'import { NodeResolver } from "@effected/runtimes";',
			'import type { Runtime } from "@effected/runtimes";',
			'const lazy = await import("@effected/runtimes");',
			'import "@effected/runtimes/package.json";',
			'import { x } from "@effected/runtimes/internal/telemetry";',
		]) {
			assert.isTrue(specifiersOf(form).some(reachesRuntimesRoot), `missed: ${form}`);
		}
		for (const form of [
			'import { RuntimeDistribution } from "@effected/runtimes/distribution";',
			'import { y } from "@effected/runtimes-other";',
		]) {
			assert.isFalse(specifiersOf(form).some(reachesRuntimesRoot), `false positive: ${form}`);
		}
	});

	it("src/ imports @effected/runtimes only through its distribution subpath", () => {
		const sources = walk(join(repoRoot, "src"), (name) => name.endsWith(".ts"));
		const all = sources.flatMap((file) =>
			specifiersOf(readFileSync(file, "utf8")).map((specifier) => ({ file, specifier })),
		);
		// Control: the scan finds the import this rule is about.
		assert.isTrue(
			all.some(({ specifier }) => specifier === "@effected/runtimes/distribution"),
			"the scan found no distribution import in src/",
		);
		const offenders = all
			.filter(({ specifier }) => reachesRuntimesRoot(specifier))
			.map(({ file, specifier }) => `${file.slice(repoRoot.length)}: ${specifier}`);
		assert.deepStrictEqual(offenders, []);
	});
});

describe("test harness", () => {
	it("every test file runs on @effect/vitest", () => {
		// A declared-but-never-imported harness is invisible without this: the
		// suite would silently run on plain vitest while claiming the canon.
		const tests = walk(join(repoRoot, "__test__"), (name) => name.endsWith(".test.ts"));
		const offenders = tests.filter((file) => !readFileSync(file, "utf8").includes('from "@effect/vitest"'));
		assert.deepStrictEqual(
			offenders.map((file) => file.slice(repoRoot.length)),
			[],
			"Every *.test.ts must import from @effect/vitest",
		);
	});
});

describe("test placement", () => {
	it("collects every test file: unit/ or integration/, nowhere else", () => {
		// The collection contract: a *.test.ts outside these two directories can
		// be silently skipped by project-scoped discovery, and a skipped suite
		// is indistinguishable from a green one.
		const tests = walk(join(repoRoot, "__test__"), (name) => name.endsWith(".test.ts"));
		const misplaced = tests.filter((file) => {
			const relative = file.slice(repoRoot.length).replaceAll("\\", "/");
			const inUnit = relative.includes("__test__/unit/");
			const inIntegration = relative.includes("__test__/integration/") && relative.endsWith(".int.test.ts");
			return !(inUnit || inIntegration);
		});
		assert.deepStrictEqual(
			misplaced.map((file) => file.slice(repoRoot.length)),
			[],
		);
	});
});

/**
 * Whether a specifier written in `src/contract/` reaches anything the contract may not import.
 *
 * @remarks
 * The contract is meant to move to its own package unchanged, so it may import `effect` (and its subpaths),
 * `@effected/schemastore` and files inside `src/contract/`. A relative specifier is resolved against
 * `src/contract/` and must stay inside it: `./../operations/run.js` starts with `./` and leaves. Anything else
 * that is not relative is a package outside the two, and `node:` builtins are refused.
 */
const leavesContract = (specifier: string): boolean => {
	if (specifier.startsWith(".")) {
		return !posix.normalize(posix.join("src/contract", specifier)).startsWith("src/contract/");
	}
	return !(
		specifier === "effect" ||
		specifier.startsWith("effect/") ||
		specifier === "@effected/schemastore" ||
		specifier.startsWith("@effected/schemastore/")
	);
};

describe("contract purity", () => {
	it("refuses every import that leaves src/contract, in every import form, and allows the rest (the control)", () => {
		for (const form of [
			'import { run } from "./../operations/run.js";',
			'import { x } from "../format.js";',
			'import { y } from "../contract/../setup/host.js";',
			'import "node:fs";',
			'import { readFileSync } from "node:fs";',
			'const lazy = await import("@effected/github-actions");',
			'export { z } from "../state.js";',
			"import 'node:path';",
		]) {
			assert.isTrue(specifiersOf(form).some(leavesContract), `missed: ${form}`);
		}
		for (const form of [
			'import { Schema } from "effect";',
			'import { Result } from "effect/Result";',
			'import { HostedSchema } from "@effected/schemastore";',
			'import { NAMESPACE } from "./setup.js";',
			'import type { Json } from "./nested/shape.js";',
		]) {
			assert.isFalse(specifiersOf(form).some(leavesContract), `false positive: ${form}`);
		}
	});

	it("src/contract imports only effect, @effected/schemastore and files inside src/contract", () => {
		const sources = walk(join(repoRoot, "src", "contract"), (name) => name.endsWith(".ts"));
		assert.isAbove(sources.length, 0, "found no contract sources to check");
		const found = sources.flatMap((file) =>
			specifiersOf(readFileSync(file, "utf8")).map((specifier) => ({ file, specifier })),
		);
		// Control: the scan reads real imports of both kinds.
		assert.isTrue(found.some(({ specifier }) => specifier === "effect"));
		assert.isTrue(found.some(({ specifier }) => specifier.startsWith("./")));
		const offenders = found
			.filter(({ specifier }) => leavesContract(specifier))
			.map(({ file, specifier }) => `${file.slice(repoRoot.length)}: ${specifier}`);
		assert.deepStrictEqual(offenders, []);
	});
});

/**
 * Whether a specifier written in `src/setup/` reaches somewhere outside what setup may import.
 *
 * @remarks
 * Setup is meant to move to a shared package, and what it imports from the action goes with it. So the rule is
 * an allowlist over the RESOLVED path, not the spelling: the specifier is resolved against `src/setup/` and the
 * result must be inside `src/setup/` or `src/contract/`, or be exactly `operations/child-env` (the one module
 * setup shares with the operations). `./../bot/reporter.js` and
 * `../contract/../steps/setup.js` resolve to `src/bot/` and `src/steps/` and are refused. A specifier that is
 * not relative is a package, which the dependency-honesty test covers.
 */
const leavesSetup = (specifier: string): boolean => {
	if (!specifier.startsWith(".")) return false;
	const resolved = posix.normalize(posix.join("src/setup", specifier)).replace(/\.(?:js|ts)$/u, "");
	const inside = resolved.startsWith("src/setup/") || resolved.startsWith("src/contract/");
	return !(inside || resolved === "src/operations/child-env");
};

describe("setup confinement", () => {
	it("refuses every relative import outside the allowlist, and allows the allowlist (the control)", () => {
		for (const bad of [
			"../bot/reporter.js",
			"../steps/operations.js",
			"../program.js",
			"../program",
			"../format.js",
			"../operations/run.js",
			"../operations/child-env-extra.js",
			// The module that held the spawn options before the kit's `ChildSpawn` did: gone, so no longer shared.
			"../operations/spawn.js",
			"./../bot/reporter.js",
			"../contract/../steps/setup.js",
			"./../../src/steps/setup.js",
			"../state.js",
			"../schema/inputs.js",
			"../../__test__/utils/runner.js",
		]) {
			assert.isTrue(leavesSetup(bad), bad);
		}
		for (const fine of [
			"./host.js",
			"./error.js",
			"effect",
			"@effected/github-actions",
			"../contract/setup.js",
			"../operations/child-env.js",
		]) {
			assert.isFalse(leavesSetup(fine), fine);
		}
	});

	it("src/setup imports only src/setup, src/contract and the one shared operations module", () => {
		const sources = walk(join(repoRoot, "src", "setup"), (name) => name.endsWith(".ts"));
		assert.isAbove(sources.length, 0, "found no setup sources to check");
		const offenders: Array<string> = [];
		for (const file of sources) {
			for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
				if (leavesSetup(specifier)) offenders.push(`${file.slice(repoRoot.length)}: ${specifier}`);
			}
		}
		assert.deepStrictEqual(offenders, []);
	});

	it("the shared operations module imports only packages, so it moves with setup", () => {
		const file = join(repoRoot, "src", "operations", "child-env.ts");
		const relative = specifiersOf(readFileSync(file, "utf8")).filter((specifier) => specifier.startsWith("."));
		assert.deepStrictEqual(relative, []);
	});
});

/** Whether a source names `collectVersion`, as an import, a call or anything else. */
const namesCollectVersion = (source: string): boolean => /\bcollectVersion\b/.test(source);

describe("the probe's unguarded call", () => {
	it("sees an import and a call of collectVersion, and not a longer name (the control)", () => {
		for (const form of [
			'import { collectVersion } from "./probe.js";',
			"const outcome = collectVersion(file, options);",
			"export const collectVersion = (file: string) => file;",
		]) {
			assert.isTrue(namesCollectVersion(form), `missed: ${form}`);
		}
		for (const form of ["const collectVersions = 1;", "const precollectVersion = 1;", "probeVersion(file, options);"]) {
			assert.isFalse(namesCollectVersion(form), `false positive: ${form}`);
		}
	});

	it("no module under src/ but src/setup/probe.ts names collectVersion, whose failure carries the child's output", () => {
		const sources = walk(join(repoRoot, "src"), (name) => name.endsWith(".ts"));
		const probe = join(repoRoot, "src", "setup", "probe.ts");
		// Control: the scan finds the one module that does name it.
		assert.isTrue(
			sources.some((file) => file === probe && namesCollectVersion(readFileSync(file, "utf8"))),
			"the scan did not see collectVersion in src/setup/probe.ts",
		);
		const offenders = sources
			.filter((file) => file !== probe && namesCollectVersion(readFileSync(file, "utf8")))
			.map((file) => file.slice(repoRoot.length));
		assert.deepStrictEqual(offenders, []);
	});
});
