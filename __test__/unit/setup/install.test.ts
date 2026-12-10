import { chmodSync, existsSync, readdirSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { Layer, Scope } from "effect";
import { Cause, Duration, Effect, Exit, Fiber, FileSystem, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SetupInstall } from "../../../src/contract/setup.js";
import { formatCommandLine } from "../../../src/format.js";
import { SetupError } from "../../../src/setup/error.js";
import { installCommand, installDependencies } from "../../../src/setup/install.js";
import type { InstalledPackageManager } from "../../../src/setup/package-manager.js";
import type { InstalledRuntime } from "../../../src/setup/runtimes.js";
import type { LogLine } from "../../utils/doubles.js";
import { captureLogger } from "../../utils/doubles.js";
import { stageManager } from "../../utils/package-manager.js";
import { stageRuntime } from "../../utils/runtimes.js";
import { expectShared, recording as recordingSpawner } from "../../utils/spawner.js";

const frozen = new SetupInstall({ mode: "frozen", ignoreScripts: false });
const update = new SetupInstall({ mode: "update", ignoreScripts: false });
const frozenQuiet = new SetupInstall({ mode: "frozen", ignoreScripts: true });
const updateQuiet = new SetupInstall({ mode: "update", ignoreScripts: true });

describe("installCommand", () => {
	for (const [manager, mode, install, expected] of [
		["npm", "frozen", frozen, ["npm", "ci"]],
		["npm", "update", update, ["npm", "install"]],
		["pnpm", "frozen", frozen, ["pnpm", "install", "--frozen-lockfile"]],
		["pnpm", "update", update, ["pnpm", "install", "--no-frozen-lockfile"]],
		["bun", "frozen", frozen, ["bun", "install", "--frozen-lockfile"]],
		["bun", "update", update, ["bun", "install"]],
	] as const) {
		it(`${manager} ${mode} is exactly ${expected.join(" ")}`, () => {
			assert.deepStrictEqual(installCommand(manager, install), expected);
		});
	}

	for (const [manager, mode, install, expected] of [
		["npm", "frozen", frozenQuiet, ["npm", "ci", "--ignore-scripts"]],
		["npm", "update", updateQuiet, ["npm", "install", "--ignore-scripts"]],
		["pnpm", "frozen", frozenQuiet, ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"]],
		["pnpm", "update", updateQuiet, ["pnpm", "install", "--no-frozen-lockfile", "--ignore-scripts"]],
		["bun", "frozen", frozenQuiet, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]],
		["bun", "update", updateQuiet, ["bun", "install", "--ignore-scripts"]],
	] as const) {
		it(`${manager} ${mode} with ignoreScripts ends in --ignore-scripts`, () => {
			assert.deepStrictEqual(installCommand(manager, install), expected);
		});
	}
});

/** Whether a process exists, by a signal-0 probe. */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const sleepReal = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/**
 * A manager script that records what it was run with into `out`, then runs `rest`.
 * It names `env` by path: the child's `PATH` may be absent or only what a test gave it.
 */
const recording = (out: string, rest = ""): string =>
	[
		"#!/bin/sh",
		`pwd -P > '${out}/cwd'`,
		`printf '%s\\n' "$0" "$@" > '${out}/argv'`,
		`/usr/bin/env > '${out}/env'`,
		rest,
	].join("\n");

/**
 * Runs `effect` with each command it spawns having its stdout and stderr piped instead of inherited, and read: what the
 * child printed goes here and not to the test run's own output, and the test can say it was printed.
 */
const capturingOutput = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const real = yield* ChildProcessSpawner.ChildProcessSpawner;
		// The test's own scope: the readers outlive the child's, so what it wrote just before it exited is still read.
		const outer = yield* Effect.scope;
		const captured: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
		const spawner = ChildProcessSpawner.make((command) =>
			Effect.gen(function* () {
				assert.strictEqual(command._tag, "StandardCommand");
				if (command._tag !== "StandardCommand") throw new Error("unreachable");
				const handle = yield* real.spawn(
					ChildProcess.make(command.command, command.args, { ...command.options, stdout: "pipe", stderr: "pipe" }),
				);
				const read = (stream: "stdout" | "stderr") =>
					handle[stream].pipe(
						Stream.decodeText(),
						Stream.runForEach((text) =>
							Effect.sync(() => {
								captured[stream] += text;
							}),
						),
					);
				yield* Effect.forkIn(read("stdout"), outer);
				yield* Effect.forkIn(read("stderr"), outer);
				return handle;
			}),
		);
		const exit = yield* Effect.exit(
			effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
		);
		return { exit, captured };
	});

/** Runs a test body in a scope with the real Node services. */
const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof NodeServices.layer>>) =>
	Effect.scoped(effect).pipe(Effect.provide(NodeServices.layer));

/** Everything a test arranges for one install, in fresh temp directories removed with the scope. */
const arrange = (
	options: {
		readonly name?: "npm" | "pnpm" | "bun";
		readonly script?: (out: string) => string;
		readonly install?: SetupInstall;
		readonly workspaceExists?: boolean;
	} = {},
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-install-" });
		const out = `${root}/out`;
		const workspace = `${root}/workspace`;
		const temp = `${root}/temp`;
		yield* fs.makeDirectory(out);
		yield* fs.makeDirectory(temp);
		if (options.workspaceExists !== false) {
			yield* fs.makeDirectory(workspace);
		}
		const name = options.name ?? "pnpm";
		const staged = yield* stageManager(name === "bun" ? "pnpm" : name, (options.script ?? recording)(out));
		const manager: InstalledPackageManager = {
			name,
			version: "1.0.0",
			binDir: Option.some(staged.binDir),
			verified: false,
		};
		return { fs, root, out, workspace, temp, staged, manager, install: options.install ?? frozen };
	});

type Arranged = Effect.Success<ReturnType<typeof arrange>>;

/** The call `installDependencies` makes for an arrangement. */
const call = (a: Arranged, extra: Partial<Parameters<typeof installDependencies>[0]> = {}) =>
	installDependencies({
		manager: a.manager,
		runtimes: [],
		install: a.install,
		workspace: a.workspace,
		tempDirectory: a.temp,
		environment: {},
		platform: "linux",
		pathPrepends: [],
		...extra,
	});

/** The error an install failed with; fails the test when it is not an install `SetupError`. */
const installErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "install");
	return error;
};

const lines = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line !== "");

describe("installDependencies", () => {
	it.live("runs the manager's own binary by absolute path, with the table's arguments, in the workspace", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				// A decoy `pnpm` first on the PATH: only a lookup by name would find it.
				yield* a.fs.makeDirectory(`${a.out}/decoy`);
				const decoy = yield* stageManager("pnpm", recording(`${a.out}/decoy`));
				yield* call(a, { pathPrepends: [decoy.binDir] });
				const argv = lines(yield* a.fs.readFileString(`${a.out}/argv`));
				assert.deepStrictEqual(argv, [`${a.staged.binDir}/pnpm`, "install", "--frozen-lockfile"]);
				assert.strictEqual(yield* a.fs.readFileString(`${a.out}/cwd`), `${yield* a.fs.realPath(a.workspace)}\n`);
				assert.isFalse(yield* a.fs.exists(`${a.out}/decoy/argv`), "the decoy on PATH ran instead");
			}),
		),
	);

	it.live("the child's environment: credentials and inputs withheld, the three variables set, PATH prepended", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				yield* call(a, {
					pathPrepends: ["/prepended/a", "/prepended/b"],
					environment: {
						PATH: "/usr/bin:/bin",
						INPUT_PLAN: "{}",
						"INPUT_PLAN-ID": "p",
						STATE_START: "1",
						ACTIONS_RUNTIME_TOKEN: "runtime-secret",
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret",
						ORDINARY: "kept",
						GITHUB_OUTPUT: "/the/actions/own/output",
						// A workflow's own `env:` reaches the action, so the install must overrule it in every spelling.
						PNPM_CONFIG_PM_ON_FAIL: "download",
						pnpm_config_pm_on_fail: "download",
					},
				});
				const env = new Map(
					lines(yield* a.fs.readFileString(`${a.out}/env`)).map((line) => {
						const at = line.indexOf("=");
						return [line.slice(0, at), line.slice(at + 1)] as const;
					}),
				);
				for (const name of [
					"INPUT_PLAN",
					"INPUT_PLAN-ID",
					"STATE_START",
					"ACTIONS_RUNTIME_TOKEN",
					"ACTIONS_ID_TOKEN_REQUEST_URL",
					"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
				]) {
					assert.isFalse(env.has(name), `${name} reached the install`);
				}
				assert.strictEqual(env.get("ORDINARY"), "kept");
				assert.strictEqual(env.get("NPM_CONFIG_UPDATE_NOTIFIER"), "false");
				assert.strictEqual(env.get("NPM_CONFIG_FUND"), "false");
				assert.strictEqual(env.get("HUSKY"), "0");
				// pnpm 12 may switch itself to the version a project's `packageManager` or `devEngines.packageManager`
				// names. `error` makes it refuse a mismatch instead (probed against pnpm 12.10.1 for all three forms).
				// pnpm reads the lowercase and the uppercase spelling, and the uppercase one wins when both are set,
				// so both are `error` even though the action's own environment held `download` in both.
				assert.strictEqual(env.get("pnpm_config_pm_on_fail"), "error");
				assert.strictEqual(env.get("PNPM_CONFIG_PM_ON_FAIL"), "error");
				assert.strictEqual(env.get("PATH"), "/prepended/a:/prepended/b:/usr/bin:/bin");
				// The runner files are throwaway ones, not the action's own, and no operation's: an operation id
				// matches ^[a-z0-9][a-z0-9-]*$, so a directory that starts with an underscore is none of theirs.
				// Each is a file of its own in a directory the kit makes under that name (and removes with the install).
				const output = env.get("GITHUB_OUTPUT") ?? "";
				assert.isTrue(output.startsWith(`${a.temp}/silk/_install/`), output);
				assert.isTrue(output.endsWith("/GITHUB_OUTPUT"), output);
			}),
		),
	);

	describe("the job's own summary and attestation files", () => {
		/** What the install's script saw for each of the three, after it ran: a value, or `<absent>`. */
		const seenBy = (environment: Record<string, string>) =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange();
					yield* call(a, { environment });
					const text = yield* a.fs.readFileString(`${a.out}/env`);
					return Object.fromEntries(
						["GITHUB_STEP_SUMMARY", "GITHUB_ARTIFACTS", "GITHUB_ARTIFACTS_LIST", "GITHUB_OUTPUT"].map((name) => [
							name,
							lines(text)
								.find((line) => line.startsWith(`${name}=`))
								?.slice(name.length + 1) ?? "<absent>",
						]),
					);
				}),
			);

		it.live("are the action's own, as in a run: step, and the output file is a throwaway one", () =>
			Effect.gen(function* () {
				const seen = yield* seenBy({
					GITHUB_STEP_SUMMARY: "/job/step_summary",
					GITHUB_ARTIFACTS: "/job/artifacts",
					GITHUB_ARTIFACTS_LIST: "/job/artifacts_list",
					GITHUB_OUTPUT: "/job/output",
				});
				assert.strictEqual(seen.GITHUB_STEP_SUMMARY, "/job/step_summary");
				assert.strictEqual(seen.GITHUB_ARTIFACTS, "/job/artifacts");
				assert.strictEqual(seen.GITHUB_ARTIFACTS_LIST, "/job/artifacts_list");
				assert.notStrictEqual(seen.GITHUB_OUTPUT, "/job/output");
				assert.include(seen.GITHUB_OUTPUT, "/silk/_install/");
			}),
		);

		it.live("are absent, not a throwaway file, when the action has none", () =>
			Effect.gen(function* () {
				const seen = yield* seenBy({});
				assert.strictEqual(seen.GITHUB_STEP_SUMMARY, "<absent>");
				assert.strictEqual(seen.GITHUB_ARTIFACTS, "<absent>");
				assert.strictEqual(seen.GITHUB_ARTIFACTS_LIST, "<absent>");
				// The control: the other runner files are still the throwaway ones.
				assert.include(seen.GITHUB_OUTPUT, "/silk/_install/");
			}),
		);
	});

	it.live("the pnpm setting is for pnpm alone: an npm and a bun install do not carry it", () =>
		live(
			Effect.gen(function* () {
				const npm = yield* arrange({ name: "npm" });
				yield* call(npm);
				const npmEnv = yield* npm.fs.readFileString(`${npm.out}/env`);
				// The control: the install's other variables are there, so an empty file is not what passed.
				assert.include(npmEnv, "HUSKY=0");
				assert.notInclude(npmEnv.toLowerCase(), "pnpm_config_pm_on_fail");

				const bun = yield* arrange();
				const runtime = yield* stageRuntime("bun", recording(bun.out));
				yield* call(bun, {
					manager: { name: "bun", version: "1.4.5", binDir: Option.none(), verified: false },
					runtimes: [{ name: "bun", version: "1.4.5", binDir: runtime.binDir }],
				});
				const bunEnv = yield* bun.fs.readFileString(`${bun.out}/env`);
				assert.include(bunEnv, "HUSKY=0");
				assert.notInclude(bunEnv.toLowerCase(), "pnpm_config_pm_on_fail");
			}),
		),
	);

	it.live("a store directory is named in every spelling the manager reads, over what the environment held", () =>
		live(
			Effect.gen(function* () {
				const envOf = (text: string) =>
					new Map(
						lines(text).map((line) => {
							const at = line.indexOf("=");
							return [line.slice(0, at), line.slice(at + 1)] as const;
						}),
					);
				const pnpm = yield* arrange();
				yield* call(pnpm, {
					store: "/the/store",
					environment: {
						PNPM_CONFIG_STORE_DIR: "/elsewhere",
						pnpm_config_store_dir: "/elsewhere",
						XDG_DATA_HOME: "/x",
					},
				});
				const pnpmEnv = envOf(yield* pnpm.fs.readFileString(`${pnpm.out}/env`));
				assert.strictEqual(pnpmEnv.get("pnpm_config_store_dir"), "/the/store");
				assert.strictEqual(pnpmEnv.get("PNPM_CONFIG_STORE_DIR"), "/the/store");
				// The control: the rest of the environment is still there.
				assert.strictEqual(pnpmEnv.get("XDG_DATA_HOME"), "/x");
				assert.strictEqual(pnpmEnv.get("pnpm_config_pm_on_fail"), "error");

				const npm = yield* arrange({ name: "npm" });
				yield* call(npm, { store: "/the/store", environment: { NPM_CONFIG_CACHE: "/elsewhere" } });
				const npmEnv = envOf(yield* npm.fs.readFileString(`${npm.out}/env`));
				assert.strictEqual(npmEnv.get("npm_config_cache"), "/the/store");
				assert.strictEqual(npmEnv.get("NPM_CONFIG_CACHE"), "/the/store");
				assert.isFalse(npmEnv.has("PNPM_CONFIG_STORE_DIR"));

				const bun = yield* arrange();
				const runtime = yield* stageRuntime("bun", recording(bun.out));
				yield* call(bun, {
					store: "/the/store",
					manager: { name: "bun", version: "1.4.5", binDir: Option.none(), verified: false },
					runtimes: [{ name: "bun", version: "1.4.5", binDir: runtime.binDir }],
					environment: { BUN_INSTALL_CACHE_DIR: "/elsewhere" },
				});
				const bunEnv = envOf(yield* bun.fs.readFileString(`${bun.out}/env`));
				assert.strictEqual(bunEnv.get("BUN_INSTALL_CACHE_DIR"), "/the/store");
			}),
		),
	);

	it.live("without a store directory the install names none", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				yield* call(a);
				const env = yield* a.fs.readFileString(`${a.out}/env`);
				assert.include(env, "HUSKY=0");
				assert.notInclude(env.toLowerCase(), "store_dir");
				assert.notInclude(env.toLowerCase(), "_cache");
			}),
		),
	);

	it.live("the update mode's arguments are what ran", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ install: updateQuiet });
				yield* call(a);
				const argv = lines(yield* a.fs.readFileString(`${a.out}/argv`));
				assert.deepStrictEqual(argv.slice(1), ["install", "--no-frozen-lockfile", "--ignore-scripts"]);
			}),
		),
	);

	it.live("npm runs from the manager's directory too", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ name: "npm" });
				yield* call(a);
				const argv = lines(yield* a.fs.readFileString(`${a.out}/argv`));
				assert.deepStrictEqual(argv, [`${a.staged.binDir}/npm`, "ci"]);
			}),
		),
	);

	it.live("bun runs from the installed bun runtime's directory", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const bun = yield* stageRuntime("bun", recording(a.out));
				const runtime: InstalledRuntime = { name: "bun", version: "1.4.5", binDir: bun.binDir };
				yield* call(a, {
					manager: { name: "bun", version: "1.4.5", binDir: Option.none(), verified: false },
					runtimes: [runtime],
				});
				const argv = lines(yield* a.fs.readFileString(`${a.out}/argv`));
				assert.deepStrictEqual(argv, [`${bun.binDir}/bun`, "install", "--frozen-lockfile"]);
			}),
		),
	);

	it.live("a bun manager with no bun runtime installed fails the install component and runs nothing", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange();
				const exit = yield* Effect.exit(
					call(a, { manager: { name: "bun", version: "1.4.5", binDir: Option.none(), verified: false }, runtimes: [] }),
				);
				assert.include(installErrorOf(exit).message, "bun");
				assert.isFalse(yield* a.fs.exists(`${a.out}/argv`));
			}),
		),
	);

	it.live("an npm manager with no directory fails the install component and runs nothing", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ name: "npm" });
				const exit = yield* Effect.exit(
					call(a, { manager: { name: "npm", version: "11.0.0", binDir: Option.none(), verified: false } }),
				);
				assert.include(installErrorOf(exit).message, "npm");
				assert.isFalse(yield* a.fs.exists(`${a.out}/argv`));
			}),
		),
	);

	it.live("hands the spawner stdin ignored, output inherited and a kill grace", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ script: () => "#!/bin/sh\nexit 0\n" });
				const commands: Array<ChildProcess.Command> = [];
				yield* recordingSpawner(call(a), commands);
				assert.strictEqual(commands.length, 1);
				expectShared(commands[0] as ChildProcess.Command);
			}),
		),
	);

	it.live("a non-zero exit fails with the command and the code, and never the output", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({
					script: (out) => recording(out, "printf 'SECRET-STDOUT\\n'\nprintf 'SECRET-STDERR\\n' >&2\nexit 1"),
				});
				const { exit, captured } = yield* capturingOutput(call(a));
				// The child did print them, to the sinks the install gives it: the control for the assertion below.
				for (
					let attempt = 0;
					attempt < 100 && !(captured.stdout.includes("SECRET-STDOUT") && captured.stderr.includes("SECRET-STDERR"));
					attempt++
				) {
					yield* sleepReal(20);
				}
				assert.include(captured.stdout, "SECRET-STDOUT");
				assert.include(captured.stderr, "SECRET-STDERR");
				const message = installErrorOf(exit).message;
				assert.include(message, "pnpm install --frozen-lockfile");
				assert.include(message, "exit code 1");
				assert.notInclude(message, "SECRET");
				assert.notInclude(message, a.staged.binDir);
			}),
		),
	);

	it.live("a runner-file directory the install made unremovable does not fail an install that succeeded", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({
					script: (out) => recording(out, 'chmod 555 "$(dirname "$GITHUB_OUTPUT")"'),
				});
				// Unlock what the install locked so the test's own temp directory can be removed.
				const unlock = Effect.sync(() => {
					const holder = `${a.temp}/silk/_install`;
					if (!existsSync(holder)) return;
					for (const entry of readdirSync(holder)) chmodSync(`${holder}/${entry}`, 0o755);
				});
				const exit = yield* Effect.exit(call(a)).pipe(Effect.ensuring(unlock));
				assert.deepStrictEqual(exit, Exit.void);
			}),
		),
	);

	it.live("the exit code in the message is the child's own", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ script: (out) => recording(out, "exit 7") });
				const message = installErrorOf(yield* Effect.exit(call(a))).message;
				assert.include(message, "exit code 7");
				assert.notInclude(message, "exit code 1");
			}),
		),
	);

	it.live("a child killed by a signal fails and names the signal", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ script: (out) => recording(out, "kill -KILL $$") });
				const message = installErrorOf(yield* Effect.exit(call(a))).message;
				assert.include(message, "pnpm install --frozen-lockfile");
				assert.include(message, "SIGKILL");
			}),
		),
	);

	it.live(
		"logs the command line before it runs, in the form a command's line has, and a failure names the same line",
		() =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange({ script: (out) => `${recording(out)}\nexit 3` });
					const logged: Array<LogLine> = [];
					const exit = yield* Effect.exit(call(a).pipe(Effect.provide(captureLogger(logged))));
					const line = installCommand("pnpm", a.install).join(" ");
					assert.deepStrictEqual(
						logged.filter((entry) => entry.level === "Info").map((entry) => entry.message),
						[formatCommandLine(line)],
					);
					assert.include(installErrorOf(exit).message, `\`${line}\``);
				}),
			),
	);

	it.live("a workspace that is not there fails and says the install could not be run", () =>
		live(
			Effect.gen(function* () {
				const a = yield* arrange({ workspaceExists: false });
				const message = installErrorOf(yield* Effect.exit(call(a))).message;
				assert.include(message, "could not be run");
				assert.include(message, "pnpm install --frozen-lockfile");
				assert.notInclude(message, a.workspace);
			}),
		),
	);

	it.live(
		"an interrupted install is killed after the grace even when it ignores SIGTERM",
		() =>
			live(
				Effect.gen(function* () {
					const a = yield* arrange({
						script: (out) =>
							`#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > '${out}/pid'\nwhile :; do /bin/sleep 1; done\n`,
					});
					const fiber = yield* Effect.forkChild(call(a, { killGrace: Duration.millis(300) }));
					// The script writes its pid after it ignores SIGTERM, so interrupting once the file exists cannot beat the trap.
					// The shell creates the file before it writes the pid, so wait for a non-empty file, not for the file.
					const readPid = a.fs.readFileString(`${a.out}/pid`).pipe(
						Effect.map((text) => text.trim()),
						Effect.orElseSucceed(() => ""),
					);
					for (let attempt = 0; attempt < 400 && (yield* readPid) === ""; attempt++) {
						yield* sleepReal(25);
					}
					const pid = Number(yield* readPid);
					assert.isAbove(pid, 1);
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => {
							if (isAlive(pid)) process.kill(pid, "SIGKILL");
						}),
					);
					assert.isTrue(isAlive(pid));
					const started = Date.now();
					yield* Fiber.interrupt(fiber);
					for (let attempt = 0; attempt < 200 && isAlive(pid); attempt++) {
						yield* sleepReal(25);
					}
					assert.isFalse(isAlive(pid), "the install was left running");
					assert.isBelow(Date.now() - started, 10_000);
				}),
			),
		30_000,
	);
});
