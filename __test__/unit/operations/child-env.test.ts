import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ChildEnv, ChildSpawn } from "@effected/github-actions";
import { Duration, Effect } from "effect";
import { isolatedChild, mergeCommandEnvironment, platformOf } from "../../../src/operations/child-env.js";

/** A small runner environment: what every case starts from. */
const base: Readonly<Record<string, string>> = {
	PATH: "/usr/local/bin:/usr/bin:/bin",
	HOME: "/home/runner",
	GITHUB_REPOSITORY: "savvy-web/example",
	GITHUB_STEP_SUMMARY: "/runner/_temp/_runner_file_commands/step_summary_1",
};

/** The four runner files a child gets throwaway stand-ins for. */
const STAND_INS = ["GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STATE"] as const;

/** The three the job's own are shared for. */
const SHARED = ["GITHUB_STEP_SUMMARY", "GITHUB_ARTIFACTS", "GITHUB_ARTIFACTS_LIST"] as const;

type Params = Parameters<typeof isolatedChild>[1];

/**
 * `isolatedChild` over a real directory: the kit makes the throwaway files and removes them when the scope closes, so
 * a case reads `files` (their paths) and `options` and nothing else.
 */
const isolate = (params: Partial<Params> & Pick<Params, "base">) =>
	Effect.scoped(isolatedChild(tmpdir(), { platform: "linux", extra: {}, pathPrepends: [], ...params })).pipe(
		Effect.provide(NodeServices.layer),
	);

const build = (
	extraBase: Readonly<Record<string, string>> = {},
	extra: Readonly<Record<string, string>> = {},
	pathPrepends: ReadonlyArray<string> = [],
) => isolate({ base: { ...base, ...extraBase }, extra, pathPrepends });

describe("isolatedChild", () => {
	it.effect("removes the runtime and OIDC credentials", () =>
		Effect.gen(function* () {
			const credentials = Object.fromEntries(ChildEnv.actionPrivate.names.map((name) => [name, `value-of-${name}`]));
			assert.isAbove(ChildEnv.actionPrivate.names.length, 0);
			const { env } = (yield* build(credentials)).options;
			for (const name of ChildEnv.actionPrivate.names) {
				assert.notProperty(env, name);
			}
		}),
	);

	it.effect("removes every input, declared or not", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ "INPUT_PLAN-ID": "pln_1", INPUT_TOKEN: "ghs_secret", INPUT_SOMETHING_ELSE: "x" }))
				.options;
			assert.deepStrictEqual(
				Object.keys(env).filter((key) => key.startsWith("INPUT_")),
				[],
			);
		}),
	);

	it.effect("removes saved state", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ STATE_startTime: "1765238400000" })).options;
			assert.deepStrictEqual(
				Object.keys(env).filter((key) => key.startsWith("STATE_")),
				[],
			);
		}),
	);

	it.effect("carries everything else, the job summary file included", () =>
		Effect.gen(function* () {
			const { env } = (yield* build()).options;
			assert.strictEqual(env.PATH, base.PATH);
			assert.strictEqual(env.HOME, base.HOME);
			assert.strictEqual(env.GITHUB_REPOSITORY, base.GITHUB_REPOSITORY);
			assert.strictEqual(env.GITHUB_STEP_SUMMARY, base.GITHUB_STEP_SUMMARY);
		}),
	);

	it.effect("carries a variable the workflow itself supplied", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ NPM_TOKEN: "x" })).options;
			assert.strictEqual(env.NPM_TOKEN, "x");
		}),
	);

	it.effect("points the runner files at the operation's own", () =>
		Effect.gen(function* () {
			const { files, options } = yield* build({
				GITHUB_OUTPUT: "/runner/action/output",
				GITHUB_ENV: "/runner/action/env",
				GITHUB_PATH: "/runner/action/path",
				GITHUB_STATE: "/runner/action/state",
			});
			assert.sameMembers(Object.keys(files), [...STAND_INS]);
			for (const name of STAND_INS) {
				assert.strictEqual(options.env[name], files[name], name);
				assert.notInclude(options.env[name], "/runner/action/");
			}
		}),
	);

	it.effect("lets the plan's env win", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ CI: "true" }, { CI: "1", GITHUB_ENV: "/x" })).options;
			assert.strictEqual(env.CI, "1");
			assert.strictEqual(env.GITHUB_ENV, "/x");
		}),
	);

	it.effect("does not extend the parent environment", () =>
		Effect.gen(function* () {
			assert.strictEqual((yield* build()).options.extendEnv, false);
		}),
	);

	it.effect("replaces a differently cased variable on Windows instead of adding a second", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: { Path: "C:\\a" }, platform: "win32", extra: { PATH: "C:\\b" } }))
				.options;
			const spellings = Object.keys(env).filter((key) => /^path$/i.test(key));
			assert.deepStrictEqual(spellings, ["Path"]);
			assert.strictEqual(env.Path, "C:\\b");
		}),
	);

	it.effect("keeps names that differ only in case apart off Windows", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: { Path: "/a" }, extra: { PATH: "/b" } })).options;
			assert.strictEqual(env.Path, "/a");
			assert.strictEqual(env.PATH, "/b");
		}),
	);

	it.effect("lets the plan re-grant a name withheld from the action's own environment", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ INPUT_FOO: "from-action", INPUT_BAR: "y" }, { INPUT_FOO: "from-plan" })).options;
			assert.strictEqual(env.INPUT_FOO, "from-plan");
			assert.notProperty(env, "INPUT_BAR");
		}),
	);
});

describe("isolatedChild PATH", () => {
	it.effect("puts the prepends, in order, in front of the base PATH", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ PATH: "/usr/bin" }, {}, ["/a", "/b"])).options;
			assert.strictEqual(env.PATH, "/a:/b:/usr/bin");
		}),
	);

	it.effect("lets an operation's own PATH replace the prepended one", () =>
		Effect.gen(function* () {
			const { env } = (yield* build({ PATH: "/usr/bin" }, { PATH: "/x" }, ["/a", "/b"])).options;
			assert.strictEqual(env.PATH, "/x");
		}),
	);

	it.effect("leaves PATH exactly as it was when there are no prepends", () =>
		Effect.gen(function* () {
			assert.strictEqual((yield* build({ PATH: "/usr/bin" })).options.env.PATH, "/usr/bin");
		}),
	);

	it.effect("leaves PATH absent when there are no prepends and no base PATH", () =>
		Effect.gen(function* () {
			const { PATH: _omitted, ...withoutPath } = base;
			const { env } = (yield* isolate({ base: withoutPath })).options;
			assert.notProperty(env, "PATH");
		}),
	);

	it.effect("gives only the prepends when the base has no PATH", () =>
		Effect.gen(function* () {
			const { PATH: _omitted, ...withoutPath } = base;
			const { env } = (yield* isolate({ base: withoutPath, pathPrepends: ["/a", "/b"] })).options;
			assert.strictEqual(env.PATH, "/a:/b");
		}),
	);
});

describe("isolatedChild: the environment is what the action's own withholding gave", () => {
	// Before round 7 this module built the environment itself (`ChildEnv.withhold` over `actionPrivate`, with four
	// runner files of its own). It is now the kit's `ChildSpawn.isolated`, which withholds every runner file, so the
	// job's summary and attestation files are given back. The old formula is spelled out here as the reference.
	const everyRunnerFile = Object.fromEntries(ChildEnv.runnerFiles.map((name) => [name, `/job/${name}`]));
	const rich = {
		...everyRunnerFile,
		PATH: "/usr/bin:/bin",
		HOME: "/home/runner",
		NPM_TOKEN: "workflow-granted",
		ACTIONS_RUNTIME_TOKEN: "t",
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://u",
		"INPUT_PLAN-ID": "pln_1",
		STATE_key: "v",
	};
	const extra = { CI: "1", PNPM_CONFIG_STORE_DIR: "/store" };

	const reference = (
		files: Readonly<Record<string, string>>,
		base: Readonly<Record<string, string>>,
		prepends: ReadonlyArray<string>,
	) => {
		const [first, ...rest] = prepends;
		return ChildEnv.withhold(base, {
			...ChildEnv.actionPrivate,
			platform: "linux",
			set: {
				...(first === undefined ? {} : ChildEnv.prependPath([first, ...rest], { base, platform: "linux" }).env),
				...files,
				...extra,
			},
		});
	};

	it.effect("is the same environment, byte for byte, with and without prepends", () =>
		Effect.gen(function* () {
			for (const prepends of [[], ["/a", "/b"]]) {
				const { files, options } = yield* isolate({ base: rich, extra, pathPrepends: prepends });
				assert.deepStrictEqual(options.env, reference(files, rich, prepends).env);
				assert.strictEqual(options.extendEnv, false);
			}
		}),
	);

	it.effect("shares the job's summary and attestation files and replaces the four others", () =>
		Effect.gen(function* () {
			const { files, options } = yield* isolate({ base: rich });
			for (const name of SHARED) {
				assert.strictEqual(options.env[name], `/job/${name}`, name);
				assert.notProperty(files, name);
			}
			for (const name of STAND_INS) {
				assert.strictEqual(options.env[name], files[name], name);
				assert.notStrictEqual(options.env[name], `/job/${name}`, name);
			}
		}),
	);

	it.effect("leaves a shared file absent when the action has none, rather than leaving the stand-in", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: { PATH: "/usr/bin" } })).options;
			for (const name of SHARED) {
				assert.notProperty(env, name);
			}
		}),
	);

	it.effect("lets an operation re-grant any of them, the shared ones included", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: rich, extra: { GITHUB_STEP_SUMMARY: "/own/summary" } })).options;
			assert.strictEqual(env.GITHUB_STEP_SUMMARY, "/own/summary");
		}),
	);

	// In the kit a shared name is the step's own whatever `set` says, so the operation's name is left out of the list.
	it.effect("gives an operation that sets one of them its own value and the others the job's", () =>
		Effect.gen(function* () {
			for (const own of SHARED) {
				const { env } = (yield* isolate({ base: rich, extra: { [own]: `/own/${own}` } })).options;
				for (const name of SHARED) {
					assert.strictEqual(env[name], name === own ? `/own/${own}` : `/job/${name}`, `${own} set, ${name}`);
				}
			}
		}),
	);

	it.effect("gives an operation that sets none of them the job's own, all three", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: rich, extra: { OTHER: "x" } })).options;
			for (const name of SHARED) {
				assert.strictEqual(env[name], `/job/${name}`, name);
			}
		}),
	);

	it.effect("gives an operation that sets one of them its own value even when the action has none", () =>
		Effect.gen(function* () {
			const { env } = (yield* isolate({ base: { PATH: "/usr/bin" }, extra: { GITHUB_STEP_SUMMARY: "/own" } })).options;
			assert.strictEqual(env.GITHUB_STEP_SUMMARY, "/own");
			assert.notProperty(env, "GITHUB_ARTIFACTS");
		}),
	);

	it.effect("matches a shared name in any casing on Windows, and only exactly elsewhere", () =>
		Effect.gen(function* () {
			const win = (yield* isolate({ base: rich, platform: "win32", extra: { github_step_summary: "/own" } })).options;
			assert.strictEqual(win.env.GITHUB_STEP_SUMMARY, "/own");
			assert.strictEqual(win.env.GITHUB_ARTIFACTS, "/job/GITHUB_ARTIFACTS");
			const linux = (yield* isolate({ base: rich, extra: { github_step_summary: "/own" } })).options;
			assert.strictEqual(linux.env.GITHUB_STEP_SUMMARY, "/job/GITHUB_STEP_SUMMARY");
			assert.strictEqual(linux.env.github_step_summary, "/own");
		}),
	);
});

describe("isolatedChild: the spawn options", () => {
	const make = (over: Partial<Params> = {}) => isolate({ base: { PATH: "/usr/bin" }, ...over });
	const graceOf = (options: { readonly forceKillAfter: Duration.Input }) =>
		Duration.fromInputUnsafe(options.forceKillAfter);

	it.effect(
		"ignores stdin, inherits stdout and stderr, keeps the parent's environment out and force-kills after five seconds",
		() =>
			Effect.gen(function* () {
				const { options } = yield* make({ cwd: "/work" });
				assert.strictEqual(options.stdin, "ignore");
				assert.strictEqual(options.stdout, "inherit");
				assert.strictEqual(options.stderr, "inherit");
				assert.strictEqual(options.cwd, "/work");
				assert.strictEqual(options.extendEnv, false);
				assert.isTrue(Duration.equals(graceOf(options), Duration.seconds(5)));
				assert.isTrue(Duration.equals(Duration.fromInputUnsafe(ChildSpawn.defaultKillGrace), Duration.seconds(5)));
			}),
	);

	it.effect("takes a shorter grace when it is given one, and a cwd only when it is given one", () =>
		Effect.gen(function* () {
			const { options } = yield* make({ killGrace: Duration.millis(300) });
			assert.isTrue(Duration.equals(graceOf(options), Duration.millis(300)));
			assert.notProperty(options, "cwd");
		}),
	);

	it.effect("leaves detached unset, so the child has a process group of its own on POSIX", () =>
		Effect.gen(function* () {
			assert.notProperty((yield* make()).options, "detached");
		}),
	);
});

describe("platformOf", () => {
	it("maps the runner OS to a platform", () => {
		assert.strictEqual(platformOf("Linux"), "linux");
		assert.strictEqual(platformOf("macOS"), "darwin");
		assert.strictEqual(platformOf("Windows"), "win32");
		assert.strictEqual(platformOf(""), "linux");
	});
});

describe("mergeCommandEnvironment", () => {
	const store = { pnpm_config_store_dir: "/setup/store", PNPM_CONFIG_STORE_DIR: "/setup/store" };

	it("lets an operation that sets the lower-case spelling alone replace both of setup's", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, { pnpm_config_store_dir: "/own" }), {
			pnpm_config_store_dir: "/own",
		});
	});

	it("lets an operation that sets the upper-case spelling alone replace both of setup's", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, { PNPM_CONFIG_STORE_DIR: "/own" }), {
			PNPM_CONFIG_STORE_DIR: "/own",
		});
	});

	it("lets an operation that sets a mixed-case spelling replace both of setup's", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, { Pnpm_Config_Store_Dir: "/own" }), {
			Pnpm_Config_Store_Dir: "/own",
		});
	});

	it("keeps both of setup's spellings when the operation sets an unrelated variable", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, { OTHER: "x" }), { ...store, OTHER: "x" });
	});

	it("removes only the names that equal the operation's, ignoring case", () => {
		const both = { ...store, npm_config_cache: "/setup/npm", NPM_CONFIG_CACHE: "/setup/npm" };
		assert.deepStrictEqual(mergeCommandEnvironment(both, { NPM_CONFIG_CACHE: "/own" }), {
			...store,
			NPM_CONFIG_CACHE: "/own",
		});
	});

	it("gives the operation's own entries when setup added nothing", () => {
		assert.deepStrictEqual(mergeCommandEnvironment({}, { A: "1", b: "2" }), { A: "1", b: "2" });
	});

	it("gives setup's entries when the operation has none", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, {}), store);
		assert.deepStrictEqual(mergeCommandEnvironment(store, undefined), store);
	});

	it("keeps every spelling the operation itself gives, none removing another of its own", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(store, { A: "1", a: "2" }), { ...store, A: "1", a: "2" });
	});
});

describe("mergeCommandEnvironment: the BATS variables", () => {
	const bats = { BATS_PATH: "/cache/bats/bin/bats", BATS_LIB_PATH: "/home/runner/.local/share" };

	it("gives a command the variables setup added", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(bats, undefined), bats);
		assert.deepStrictEqual(mergeCommandEnvironment(bats, { OTHER: "x" }), { ...bats, OTHER: "x" });
	});

	it("lets an operation that sets BATS_LIB_PATH have its own value, and keeps BATS_PATH", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(bats, { BATS_LIB_PATH: "/own" }), {
			BATS_PATH: bats.BATS_PATH,
			BATS_LIB_PATH: "/own",
		});
	});

	it("lets an operation that spells it in another case replace setup's, ignoring case", () => {
		assert.deepStrictEqual(mergeCommandEnvironment(bats, { bats_lib_path: "/own" }), {
			BATS_PATH: bats.BATS_PATH,
			bats_lib_path: "/own",
		});
		assert.deepStrictEqual(mergeCommandEnvironment(bats, { Bats_Path: "/own" }), {
			BATS_LIB_PATH: bats.BATS_LIB_PATH,
			Bats_Path: "/own",
		});
	});

	it.effect("reaches the command's environment, over a base that already holds the name", () =>
		Effect.gen(function* () {
			const { env } = (yield* build(
				{ BATS_LIB_PATH: "/runner/own" },
				mergeCommandEnvironment(bats, { BATS_PATH: "/own/bats" }),
			)).options;
			assert.strictEqual(env.BATS_LIB_PATH, bats.BATS_LIB_PATH);
			assert.strictEqual(env.BATS_PATH, "/own/bats");
		}),
	);
});
