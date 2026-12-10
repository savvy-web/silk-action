import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ChildEnv, ChildSpawn } from "@effected/github-actions";
import { Duration, Effect, FileSystem, Option } from "effect";
import type { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process";
import { RunOperation } from "../../../src/contract/plan.js";
import { SetupInstall } from "../../../src/contract/setup.js";
import { childOptions, mergeCommandEnvironment, platformOf } from "../../../src/operations/child-env.js";
import { runOperation } from "../../../src/operations/run.js";
import { installDependencies } from "../../../src/setup/install.js";
import { stageManager } from "../../utils/package-manager.js";

/** A small runner environment: what every case starts from. */
const base: Readonly<Record<string, string>> = {
	PATH: "/usr/local/bin:/usr/bin:/bin",
	HOME: "/home/runner",
	GITHUB_REPOSITORY: "savvy-web/example",
	GITHUB_STEP_SUMMARY: "/runner/_temp/_runner_file_commands/step_summary_1",
};

/** The operation's own runner files. */
const files: Readonly<Record<string, string>> = {
	GITHUB_OUTPUT: "/runner/_temp/silk/op/output",
	GITHUB_ENV: "/runner/_temp/silk/op/env",
	GITHUB_PATH: "/runner/_temp/silk/op/path",
	GITHUB_STATE: "/runner/_temp/silk/op/state",
};

const build = (
	extraBase: Readonly<Record<string, string>> = {},
	extra: Readonly<Record<string, string>> = {},
	pathPrepends: ReadonlyArray<string> = [],
) => childOptions({ base: { ...base, ...extraBase }, platform: "linux", files, extra, pathPrepends });

describe("childOptions", () => {
	it("removes the runtime and OIDC credentials", () => {
		const credentials = Object.fromEntries(ChildEnv.actionPrivate.names.map((name) => [name, `value-of-${name}`]));
		assert.isAbove(ChildEnv.actionPrivate.names.length, 0);
		const { env } = build(credentials);
		for (const name of ChildEnv.actionPrivate.names) {
			assert.notProperty(env, name);
		}
	});

	it("removes every input, declared or not", () => {
		const { env } = build({ "INPUT_PLAN-ID": "pln_1", INPUT_TOKEN: "ghs_secret", INPUT_SOMETHING_ELSE: "x" });
		assert.deepStrictEqual(
			Object.keys(env).filter((key) => key.startsWith("INPUT_")),
			[],
		);
	});

	it("removes saved state", () => {
		const { env } = build({ STATE_startTime: "1765238400000" });
		assert.deepStrictEqual(
			Object.keys(env).filter((key) => key.startsWith("STATE_")),
			[],
		);
	});

	it("carries everything else, the job summary file included", () => {
		const { env } = build();
		assert.strictEqual(env.PATH, base.PATH);
		assert.strictEqual(env.HOME, base.HOME);
		assert.strictEqual(env.GITHUB_REPOSITORY, base.GITHUB_REPOSITORY);
		assert.strictEqual(env.GITHUB_STEP_SUMMARY, base.GITHUB_STEP_SUMMARY);
	});

	it("carries a variable the workflow itself supplied", () => {
		const { env } = build({ NPM_TOKEN: "x" });
		assert.strictEqual(env.NPM_TOKEN, "x");
	});

	it("points the runner files at the operation's own", () => {
		const { env } = build({
			GITHUB_OUTPUT: "/runner/action/output",
			GITHUB_ENV: "/runner/action/env",
			GITHUB_PATH: "/runner/action/path",
			GITHUB_STATE: "/runner/action/state",
		});
		assert.strictEqual(env.GITHUB_OUTPUT, files.GITHUB_OUTPUT);
		assert.strictEqual(env.GITHUB_ENV, files.GITHUB_ENV);
		assert.strictEqual(env.GITHUB_PATH, files.GITHUB_PATH);
		assert.strictEqual(env.GITHUB_STATE, files.GITHUB_STATE);
	});

	it("lets the plan's env win", () => {
		const { env } = build({ CI: "true" }, { CI: "1", GITHUB_ENV: "/x" });
		assert.strictEqual(env.CI, "1");
		assert.strictEqual(env.GITHUB_ENV, "/x");
	});

	it("does not extend the parent environment", () => {
		const result = build();
		assert.strictEqual(result.extendEnv, false);
	});

	it("replaces a differently cased variable on Windows instead of adding a second", () => {
		const { env } = childOptions({
			base: { Path: "C:\\a" },
			platform: "win32",
			files,
			extra: { PATH: "C:\\b" },
			pathPrepends: [],
		});
		const spellings = Object.keys(env).filter((key) => /^path$/i.test(key));
		assert.deepStrictEqual(spellings, ["Path"]);
		assert.strictEqual(env.Path, "C:\\b");
	});

	it("keeps names that differ only in case apart off Windows", () => {
		const { env } = childOptions({
			base: { Path: "/a" },
			platform: "linux",
			files,
			extra: { PATH: "/b" },
			pathPrepends: [],
		});
		assert.strictEqual(env.Path, "/a");
		assert.strictEqual(env.PATH, "/b");
	});

	it("lets the plan re-grant a name withheld from the action's own environment", () => {
		const { env } = build({ INPUT_FOO: "from-action", INPUT_BAR: "y" }, { INPUT_FOO: "from-plan" });
		assert.strictEqual(env.INPUT_FOO, "from-plan");
		assert.notProperty(env, "INPUT_BAR");
	});
});

describe("childOptions PATH", () => {
	it("puts the prepends, in order, in front of the base PATH", () => {
		const { env } = build({ PATH: "/usr/bin" }, {}, ["/a", "/b"]);
		assert.strictEqual(env.PATH, "/a:/b:/usr/bin");
	});

	it("lets an operation's own PATH replace the prepended one", () => {
		const { env } = build({ PATH: "/usr/bin" }, { PATH: "/x" }, ["/a", "/b"]);
		assert.strictEqual(env.PATH, "/x");
	});

	it("leaves PATH exactly as it was when there are no prepends", () => {
		assert.strictEqual(build({ PATH: "/usr/bin" }).env.PATH, "/usr/bin");
	});

	it("leaves PATH absent when there are no prepends and no base PATH", () => {
		const { PATH: _omitted, ...withoutPath } = base;
		const { env } = childOptions({ base: withoutPath, platform: "linux", files, extra: {}, pathPrepends: [] });
		assert.notProperty(env, "PATH");
	});

	it("gives only the prepends when the base has no PATH", () => {
		const { PATH: _omitted, ...withoutPath } = base;
		const { env } = childOptions({
			base: withoutPath,
			platform: "linux",
			files,
			extra: {},
			pathPrepends: ["/a", "/b"],
		});
		assert.strictEqual(env.PATH, "/a:/b");
	});
});

describe("childOptions: the environment is what the action's own withholding gave", () => {
	// Before round 7 this module built the environment itself (`ChildEnv.withhold` over `actionPrivate`, with four
	// runner files of its own). It is now the kit's `ChildSpawn.options`, which withholds every runner file, so the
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
	const stand = { ...files, GITHUB_STEP_SUMMARY: "/stand-in/summary", GITHUB_ARTIFACTS: "/stand-in/artifacts" };
	const extra = { CI: "1", PNPM_CONFIG_STORE_DIR: "/store" };

	const reference = (base: Readonly<Record<string, string>>, prepends: ReadonlyArray<string>) => {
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

	it("is the same environment, byte for byte, with and without prepends", () => {
		for (const prepends of [[], ["/a", "/b"]]) {
			const now = childOptions({ base: rich, platform: "linux", files: stand, extra, pathPrepends: prepends });
			assert.deepStrictEqual(now.env, reference(rich, prepends).env);
			assert.strictEqual(now.extendEnv, false);
		}
	});

	it("shares the job's summary and attestation files and replaces the four others", () => {
		const { env } = childOptions({ base: rich, platform: "linux", files: stand, extra: {}, pathPrepends: [] });
		for (const name of ["GITHUB_STEP_SUMMARY", "GITHUB_ARTIFACTS", "GITHUB_ARTIFACTS_LIST"]) {
			assert.strictEqual(env[name], `/job/${name}`, name);
		}
		for (const name of ["GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STATE"]) {
			assert.strictEqual(env[name], files[name], name);
		}
	});

	it("leaves a shared file absent when the action has none, rather than leaving the stand-in", () => {
		const { env } = childOptions({
			base: { PATH: "/usr/bin" },
			platform: "linux",
			files: stand,
			extra: {},
			pathPrepends: [],
		});
		for (const name of ["GITHUB_STEP_SUMMARY", "GITHUB_ARTIFACTS", "GITHUB_ARTIFACTS_LIST"]) {
			assert.notProperty(env, name);
		}
	});

	it("lets an operation re-grant any of them, the shared ones included", () => {
		const { env } = childOptions({
			base: rich,
			platform: "linux",
			files: stand,
			extra: { GITHUB_STEP_SUMMARY: "/own/summary" },
			pathPrepends: [],
		});
		assert.strictEqual(env.GITHUB_STEP_SUMMARY, "/own/summary");
	});
});

describe("childOptions: the spawn options", () => {
	const make = (over: Partial<Parameters<typeof childOptions>[0]> = {}) =>
		childOptions({ base: { PATH: "/usr/bin" }, platform: "linux", files, extra: {}, pathPrepends: [], ...over });
	const graceOf = (options: ReturnType<typeof childOptions>) => Duration.fromInputUnsafe(options.forceKillAfter);

	it("ignores stdin, inherits stdout and stderr, keeps the parent's environment out and force-kills after five seconds", () => {
		const options = make({ cwd: "/work" });
		assert.strictEqual(options.stdin, "ignore");
		assert.strictEqual(options.stdout, "inherit");
		assert.strictEqual(options.stderr, "inherit");
		assert.strictEqual(options.cwd, "/work");
		assert.strictEqual(options.extendEnv, false);
		assert.isTrue(Duration.equals(graceOf(options), Duration.seconds(5)));
		assert.isTrue(Duration.equals(Duration.fromInputUnsafe(ChildSpawn.defaultKillGrace), Duration.seconds(5)));
	});

	it("takes a shorter grace when it is given one, and a cwd only when it is given one", () => {
		const options = make({ killGrace: Duration.millis(300) });
		assert.isTrue(Duration.equals(graceOf(options), Duration.millis(300)));
		assert.notProperty(options, "cwd");
	});

	it("leaves detached unset, so the child has a process group of its own on POSIX", () => {
		assert.notProperty(make(), "detached");
	});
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

	it("reaches the command's environment, over a base that already holds the name", () => {
		const { env } = build({ BATS_LIB_PATH: "/runner/own" }, mergeCommandEnvironment(bats, { BATS_PATH: "/own/bats" }));
		assert.strictEqual(env.BATS_LIB_PATH, bats.BATS_LIB_PATH);
		assert.strictEqual(env.BATS_PATH, "/own/bats");
	});
});

/**
 * What a command and the setup phase's install hand the spawner.
 *
 * A test cannot tell `stdin: "ignore"` from an inherited stdin by watching a child: when the test process's own stdin
 * is `/dev/null` (a CI job, an agent) both read end-of-file at once. So these read the command each caller hands the
 * spawner, through a spawner that records it and spawns for real.
 */
/** The options of a standard command; fails the test for a piped one. */
const optionsOf = (command: ChildProcess.Command): ChildProcess.CommandOptions => {
	assert.strictEqual(command._tag, "StandardCommand");
	if (command._tag !== "StandardCommand") throw new Error("unreachable");
	return command.options;
};

/** Every command spawned inside `effect` is recorded, and spawned for real. */
const recording = <A, E, R>(effect: Effect.Effect<A, E, R>, commands: Array<ChildProcess.Command>) =>
	Effect.gen(function* () {
		const real = yield* ChildProcessSpawner.ChildProcessSpawner;
		const spawner = ChildProcessSpawner.make((command) => {
			commands.push(command);
			return real.spawn(command);
		});
		return yield* effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
	});

describe("what a command and the install hand the spawner", () => {
	const expectShared = (command: ChildProcess.Command) => {
		const options = optionsOf(command);
		assert.strictEqual(options.stdin, "ignore", "stdin is not ignored");
		assert.strictEqual(options.stdout, "inherit");
		assert.strictEqual(options.stderr, "inherit");
		assert.strictEqual(options.extendEnv, false);
		assert.isDefined(options.forceKillAfter, "no forceKillAfter: a child that ignores SIGTERM would hold the action");
	};

	it.live("a plan's command", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-spawn-" });
				yield* fs.makeDirectory(`${root}/workspace`);
				const commands: Array<ChildProcess.Command> = [];
				const result = yield* recording(
					runOperation(new RunOperation({ kind: "run", id: "one", name: "One", command: "true" }), {
						workspace: `${root}/workspace`,
						tempDirectory: root,
						environment: { PATH: "/usr/bin:/bin" },
						os: "Linux",
						pathPrepends: [],
						setupEnvironment: {},
					}),
					commands,
				);
				assert.strictEqual(result.conclusion, "success");
				assert.strictEqual(commands.length, 1);
				expectShared(commands[0] as ChildProcess.Command);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("the install", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-spawn-" });
				yield* fs.makeDirectory(`${root}/workspace`);
				const staged = yield* stageManager("pnpm", "#!/bin/sh\nexit 0\n");
				const commands: Array<ChildProcess.Command> = [];
				yield* recording(
					installDependencies({
						manager: { name: "pnpm", version: "1.0.0", binDir: Option.some(staged.binDir), verified: false },
						runtimes: [],
						install: new SetupInstall({ mode: "frozen", ignoreScripts: false }),
						workspace: `${root}/workspace`,
						tempDirectory: root,
						environment: { PATH: "/usr/bin:/bin" },
						platform: "linux",
						pathPrepends: [],
					}),
					commands,
				);
				assert.strictEqual(commands.length, 1);
				expectShared(commands[0] as ChildProcess.Command);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});
