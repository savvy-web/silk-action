import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, PackageManagerInstallerError, ToolInstallerError } from "@effected/github-actions";
import { Cause, Effect, Exit, FileSystem, Layer, Option } from "effect";
import { PlanCache, PlanSetup, SetupInstall, SetupPackageManager, SetupRuntime } from "../../../src/contract/setup.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { SetupStepError, detectHost, pathPrependsOf, runSetup } from "../../../src/steps/setup.js";
import type { InstallCall } from "../../utils/package-manager.js";
import {
	managerVersionScript,
	managerWithInstallScript,
	recordingManagerInstaller,
	stageManager,
} from "../../utils/package-manager.js";
import type { ProvisionCall } from "../../utils/runtimes.js";
import { printing, recordingInstaller, stageRuntime, versionScript } from "../../utils/runtimes.js";

const host: Host = { platform: "linux", arch: "x64" };

const context = { host, environment: {} } as const;

const node = new SetupRuntime({ name: "node", version: "22.11.0" });
const bun = new SetupRuntime({ name: "bun", version: "1.4.5" });

/** The error a `runSetup` exit failed with; fails the test when it is not a `SetupStepError`. */
const stepErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupStepError => {
	assert.isTrue(Exit.isFailure(exit), "expected the setup to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupStepError);
	if (!(error instanceof SetupStepError)) throw new Error("unreachable");
	assert.instanceOf(error.cause, SetupError);
	assert.strictEqual(error.message, error.cause.message);
	return error;
};

/** The binary directory a runtime was staged in. */
const binDirOf = (staged: ReadonlyMap<string, { readonly binDir: string }>, name: string): string => {
	const entry = staged.get(name);
	assert.isDefined(entry, `${name} was not staged`);
	return entry?.binDir ?? "";
};

/**
 * `runSetup` over staged runtimes and a staged package manager: each runtime named is staged with a
 * script that prints its own version, the manager with one that prints its own, and the installers
 * answer with them, unless `failing` names the runtime whose install fails or `managerFailing` is
 * the kit's failure for the manager.
 */
const setUp = (
	setup: PlanSetup,
	options: {
		readonly failing?: string;
		readonly managerFailing?: PackageManagerInstallerError;
		readonly script?: (runtime: SetupRuntime) => string;
		readonly managerScript?: string;
		readonly environment?: Record<string, string>;
		readonly cache?: PlanCache;
	} = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-workspace-" });
			const tempDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-temp-" });
			const staged = new Map<string, { readonly directory: string; readonly binDir: string }>();
			for (const runtime of setup.runtimes ?? []) {
				staged.set(
					runtime.name,
					yield* stageRuntime(runtime.name, options.script?.(runtime) ?? versionScript(runtime.name, runtime.version)),
				);
			}
			const manager = setup.packageManager;
			const stagedManager =
				manager === undefined || manager.name === "bun"
					? { directory: "/unused", binDir: "/unused/.bin" }
					: yield* stageManager(manager.name, options.managerScript ?? managerVersionScript(manager.version));
			const calls: Array<ProvisionCall> = [];
			const managerCalls: Array<InstallCall> = [];
			const installer = Layer.merge(
				recordingInstaller(calls, (call) =>
					call.tool === options.failing
						? new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/archive" })
						: (staged.get(call.tool) as { readonly directory: string; readonly binDir: string }),
				),
				recordingManagerInstaller(managerCalls, () => options.managerFailing ?? stagedManager),
			);
			const exit = yield* Effect.exit(
				runSetup(setup, {
					...context,
					workspace,
					tempDirectory,
					environment: options.environment ?? {},
					...(options.cache === undefined ? {} : { cache: options.cache }),
				}).pipe(Effect.provide(installer)),
			);
			// Read while the workspace still exists: the scope removes it when this effect ends.
			const written: Record<string, string> = {};
			for (const file of yield* fs.readDirectory(workspace)) {
				written[file] = yield* fs.readFileString(`${workspace}/${file}`);
			}
			const where = yield* fs.realPath(workspace);
			return { exit, calls, managerCalls, staged, stagedManager, written, where };
		}),
	).pipe(Effect.provide(NodeServices.layer));

describe("runSetup", () => {
	it.live(
		"installs the runtimes in plan order: the report lists both and PATH gets both directories in that order",
		() =>
			Effect.gen(function* () {
				const { exit, calls, staged } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }));
				assert.deepStrictEqual(
					calls.map((call) => call.tool),
					["node", "bun"],
				);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [
						{ name: "node", version: "22.11.0" },
						{ name: "bun", version: "1.4.5" },
					],
				});
				assert.deepStrictEqual(exit.value.pathPrepends, [binDirOf(staged, "node"), binDirOf(staged, "bun")]);
			}),
	);

	it.live("the order is the plan's: bun first puts bun's directory first", () =>
		Effect.gen(function* () {
			const { exit, staged } = yield* setUp(new PlanSetup({ runtimes: [bun, node] }));
			assert.isTrue(Exit.isSuccess(exit));
			if (!Exit.isSuccess(exit)) return;
			assert.deepStrictEqual(
				exit.value.report.runtimes.map((runtime) => runtime.name),
				["bun", "node"],
			);
			assert.deepStrictEqual(exit.value.pathPrepends, [binDirOf(staged, "bun"), binDirOf(staged, "node")]);
		}),
	);

	it.live("provisions for the context's host", () =>
		Effect.gen(function* () {
			const { calls } = yield* setUp(new PlanSetup({ runtimes: [node] }));
			assert.include(calls[0]?.url ?? "", "linux-x64");
		}),
	);

	it.live("the second runtime failing leaves a report with the first, and stops there", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), { failing: "bun" });
			const error = stepErrorOf(exit);
			assert.strictEqual(error.cause.component, "runtimes");
			assert.include(error.message, "bun");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node", "bun"],
			);
		}),
	);

	it.live("the first runtime failing leaves an empty report and installs nothing after it", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), { failing: "node" });
			const error = stepErrorOf(exit);
			assert.deepStrictEqual(error.report, { runtimes: [] });
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node"],
			);
		}),
	);

	it.live("a runtime whose binary reports the wrong version fails the phase with what finished", () =>
		Effect.gen(function* () {
			const { exit } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), {
				script: (runtime) =>
					runtime.name === "bun" ? printing("1.4.4") : versionScript(runtime.name, runtime.version),
			});
			const error = stepErrorOf(exit);
			assert.include(error.message, "1.4.4");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
		}),
	);

	it.live("each probe runs in the environment the context carries", () =>
		Effect.gen(function* () {
			const needsKept = (runtime: SetupRuntime) =>
				`#!/bin/sh\nif [ "$KEPT" != "yes" ]; then printf 'no\\n'; exit 0; fi\nprintf 'v${runtime.version}\\n'\n`;
			const { exit } = yield* setUp(new PlanSetup({ runtimes: [node] }), {
				script: needsKept,
				environment: { KEPT: "yes" },
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
		}),
	);

	it.live("a package manager is installed after the runtimes: the report names it and its directory goes first", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "npm", version: "11.0.0" }),
			});
			const { exit, calls, managerCalls, staged, stagedManager } = yield* setUp(setup);
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			if (!Exit.isSuccess(exit)) return;
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node"],
			);
			assert.deepStrictEqual(
				managerCalls.map((call) => call.pin),
				["npm@11.0.0"],
			);
			assert.deepStrictEqual(exit.value.report, {
				runtimes: [{ name: "node", version: "22.11.0" }],
				packageManager: { name: "npm", version: "11.0.0" },
			});
			assert.isFalse("integrity" in (exit.value.report.packageManager ?? {}));
			assert.deepStrictEqual(exit.value.pathPrepends, [stagedManager.binDir, binDirOf(staged, "node")]);
		}),
	);

	it.live("the report carries the integrity the plan gave, and the kit was asked to verify it", () =>
		Effect.gen(function* () {
			const integrity = `sha512.${"b".repeat(128)}`;
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1", integrity }),
			});
			const { exit, managerCalls } = yield* setUp(setup);
			assert.isTrue(Exit.isSuccess(exit));
			if (!Exit.isSuccess(exit)) return;
			assert.deepStrictEqual(exit.value.report.packageManager, { name: "pnpm", version: "12.10.1", integrity });
			assert.deepStrictEqual(
				managerCalls.map((call) => call.pin),
				[`pnpm@12.10.1+${integrity}`],
			);
		}),
	);

	it.live("the manager is probed with the runtimes already installed on its PATH", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
			});
			const needsNode = `#!/bin/sh\n[ "$(node --version)" = 'v22.11.0' ] || exit 1\nprintf '%s\\n' '12.10.1'\n`;
			const { exit } = yield* setUp(setup, { managerScript: needsNode });
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
		}),
	);

	it.live(
		"a bun package manager is the bun runtime: nothing is installed for it and only the runtime's directory is added",
		() =>
			Effect.gen(function* () {
				const setup = new PlanSetup({
					runtimes: [bun],
					packageManager: new SetupPackageManager({ name: "bun", version: "1.4.5" }),
				});
				const { exit, managerCalls, staged } = yield* setUp(setup);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(managerCalls, []);
				assert.deepStrictEqual(exit.value.report.packageManager, { name: "bun", version: "1.4.5" });
				assert.deepStrictEqual(exit.value.pathPrepends, [binDirOf(staged, "bun")]);
			}),
	);

	it.live("the kit failing leaves the runtimes in the report and fails the packageManager component", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
				install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
			});
			const managerFailing = new PackageManagerInstallerError({
				reason: "downloadFailed",
				name: "pnpm",
				version: "12.10.1",
			});
			const { exit } = yield* setUp(setup, { managerFailing });
			const error = stepErrorOf(exit);
			assert.strictEqual(error.cause.component, "packageManager");
			assert.include(error.message, "pnpm 12.10.1");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
		}),
	);

	it.live("a manager that reports another version fails the phase with the runtimes in the report", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
			});
			const { exit } = yield* setUp(setup, { managerScript: managerVersionScript("12.10.0") });
			const error = stepErrorOf(exit);
			assert.strictEqual(error.cause.component, "packageManager");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
		}),
	);

	it.live("a runtime that fails stops the phase before the package manager is reached", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "npm", version: "11.0.0" }),
			});
			const { exit, managerCalls } = yield* setUp(setup, { failing: "node" });
			assert.strictEqual(stepErrorOf(exit).cause.component, "runtimes");
			assert.deepStrictEqual(managerCalls, []);
		}),
	);

	describe("the install", () => {
		/** What an install records in its own directory: where it ran, how it was called and with what environment. */
		const recordsInstall =
			"pwd -P > cwd\nprintf '%s\\n' \"$0\" \"$@\" > argv\n/usr/bin/env > env\nprintf 'wrote' > installed";
		const pnpm = new SetupPackageManager({ name: "pnpm", version: "12.10.1" });
		const withInstall = (mode: "frozen" | "update", ignoreScripts: boolean) =>
			new PlanSetup({ runtimes: [node], packageManager: pnpm, install: new SetupInstall({ mode, ignoreScripts }) });

		it.live("runs after the package manager, in the workspace, and the report carries what ran", () =>
			Effect.gen(function* () {
				const { exit, managerCalls, written, stagedManager, where } = yield* setUp(withInstall("frozen", true), {
					managerScript: managerWithInstallScript("12.10.1", recordsInstall),
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(
					managerCalls.map((call) => call.pin),
					["pnpm@12.10.1"],
				);
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1" },
					install: { mode: "frozen", ignoreScripts: true, cache: "off" },
				});
				assert.strictEqual(written.cwd, `${where}\n`);
				// The manager's own binary ran, with the table's arguments.
				assert.strictEqual(
					written.argv,
					`${stagedManager.binDir}/pnpm\ninstall\n--frozen-lockfile\n--ignore-scripts\n`,
				);
			}),
		);

		it.live("the report says how it ran: update mode with scripts", () =>
			Effect.gen(function* () {
				const { exit, written, stagedManager } = yield* setUp(withInstall("update", false), {
					managerScript: managerWithInstallScript("12.10.1", recordsInstall),
				});
				assert.isTrue(Exit.isSuccess(exit));
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(exit.value.report.install, { mode: "update", ignoreScripts: false, cache: "off" });
				assert.strictEqual(written.argv, `${stagedManager.binDir}/pnpm\ninstall\n--no-frozen-lockfile\n`);
			}),
		);

		it.live("the install gets the setup directories first on PATH, the manager's before the runtime's", () =>
			Effect.gen(function* () {
				const { exit, written, stagedManager, staged } = yield* setUp(withInstall("frozen", false), {
					managerScript: managerWithInstallScript("12.10.1", recordsInstall),
					environment: { PATH: "/usr/bin:/bin" },
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				const env = written.env ?? "";
				assert.include(env.split("\n"), `PATH=${stagedManager.binDir}:${binDirOf(staged, "node")}:/usr/bin:/bin`);
			}),
		);

		it.live("a failing install fails the install component, with the runtimes and manager and no install", () =>
			Effect.gen(function* () {
				const { exit } = yield* setUp(withInstall("frozen", true), {
					managerScript: managerWithInstallScript("12.10.1", "exit 1"),
				});
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "install");
				assert.include(error.message, "pnpm install --frozen-lockfile --ignore-scripts");
				assert.include(error.message, "exit code 1");
				assert.deepStrictEqual(error.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1" },
				});
				assert.isFalse("install" in error.report);
			}),
		);

		it.live("a cache is not supported yet: it fails before the install runs, with what finished in the report", () =>
			Effect.gen(function* () {
				const { exit, written } = yield* setUp(withInstall("frozen", true), {
					managerScript: managerWithInstallScript("12.10.1", recordsInstall),
					cache: new PlanCache({ write: "deps", read: [] }),
				});
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "install");
				assert.strictEqual(error.message, "this build cannot cache dependencies yet");
				assert.deepStrictEqual(error.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1" },
				});
				assert.isFalse("installed" in written, "the install ran before the cache was refused");
			}),
		);

		it.live("an install with no package manager (a plan that was not decoded) fails rather than being skipped", () =>
			Effect.gen(function* () {
				// The decoder refuses this plan; the invariant is for a caller that did not decode, so the checks are bypassed.
				const undecoded = new PlanSetup(
					{ runtimes: [node], install: new SetupInstall({ mode: "frozen", ignoreScripts: true }) },
					{ disableChecks: true },
				);
				const { exit, written } = yield* setUp(undecoded);
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "install");
				assert.include(error.message, "package manager");
				assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
				assert.deepStrictEqual(written, {});
			}),
		);

		it.live("a plan with no install runs none", () =>
			Effect.gen(function* () {
				const bare = new PlanSetup({ runtimes: [node], packageManager: pnpm });
				const { exit, written } = yield* setUp(bare, {
					managerScript: managerWithInstallScript("12.10.1", recordsInstall),
				});
				assert.isTrue(Exit.isSuccess(exit));
				if (!Exit.isSuccess(exit)) return;
				assert.isFalse("install" in exit.value.report);
				assert.isFalse("installed" in written);
			}),
		);
	});
});

describe("detectHost", () => {
	const detect = (environment: Record<string, string>, os: string) =>
		Effect.exit(detectHost(os).pipe(Effect.provide(ActionEnvironment.layerTest(environment))));

	it.effect("reads RUNNER_ARCH and answers the host", () =>
		Effect.gen(function* () {
			const exit = yield* detect({ RUNNER_ARCH: "ARM64" }, "macOS");
			assert.deepStrictEqual(exit, Exit.succeed({ platform: "darwin", arch: "arm64" }));
		}),
	);

	for (const [name, environment, os, named] of [
		["an unsupported arch", { RUNNER_ARCH: "ARM" }, "Linux", "ARM"],
		["an unsupported OS", { RUNNER_ARCH: "X64" }, "Windows", "Windows"],
		["an unreadable RUNNER_ARCH", { RUNNER_ARCH: "" }, "Linux", "RUNNER_ARCH"],
	] as const) {
		it.effect(`${name} is a host failure that names it, with an empty report`, () =>
			Effect.gen(function* () {
				const exit = yield* detect(environment, os);
				assert.isTrue(Exit.isFailure(exit));
				if (!Exit.isFailure(exit)) return;
				const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
				assert.instanceOf(error, SetupStepError);
				if (!(error instanceof SetupStepError)) return;
				assert.strictEqual(error.cause.component, "host");
				assert.include(error.message, named);
				assert.deepStrictEqual(error.report, { runtimes: [] });
			}),
		);
	}
});

describe("pathPrependsOf", () => {
	it("puts the package manager first, then each runtime in the order given", () => {
		assert.deepStrictEqual(pathPrependsOf({ packageManager: "/pm", runtimes: ["/node", "/bun"] }), [
			"/pm",
			"/node",
			"/bun",
		]);
	});

	it("is the runtimes alone when there is no package manager", () => {
		assert.deepStrictEqual(pathPrependsOf({ runtimes: ["/node", "/bun"] }), ["/node", "/bun"]);
		assert.deepStrictEqual(pathPrependsOf({ runtimes: [] }), []);
	});
});
