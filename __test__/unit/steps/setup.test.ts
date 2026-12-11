import { existsSync, readFileSync } from "node:fs";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
	ActionEnvironment,
	ActionState,
	ActionStateError,
	PackageManagerInstallerError,
	ToolInstaller,
	ToolInstallerError,
} from "@effected/github-actions";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";
import type { RunResult } from "../../../src/contract/result.js";
import type { SetupTool } from "../../../src/contract/setup.js";
import {
	PlanCache,
	PlanSetup,
	SetupBats,
	SetupBatsLibraries,
	SetupBiomeConfig,
	SetupBiomeVersion,
	SetupBuild,
	SetupDownload,
	SetupInstall,
	SetupPackageManager,
	SetupRuntime,
} from "../../../src/contract/setup.js";
import type { CacheRequest, CacheRestored } from "../../../src/setup/dependency-cache.js";
import { DependencyCache, DependencyCacheState } from "../../../src/setup/dependency-cache.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { STATE_KEYS } from "../../../src/state.js";
import { SetupStepError, detectHost, pathPrependsOf, runSetup } from "../../../src/steps/setup.js";
import type { LogLine } from "../../utils/doubles.js";
import { captureLogger } from "../../utils/doubles.js";
import type { InstallCall } from "../../utils/package-manager.js";
import {
	managerVersionScript,
	managerWithInstallScript,
	recordingManagerInstaller,
	stageManager,
} from "../../utils/package-manager.js";
import type { ProvisionCall, ProvisionFileCall } from "../../utils/runtimes.js";
import {
	batsVersionScript,
	biomeVersionScript,
	printing,
	recordingInstaller,
	seededToolCache,
	stageBats,
	stageBinary,
	stageLibrary,
	stageRuntime,
	versionScript,
} from "../../utils/runtimes.js";

const host: Host = { platform: "linux", arch: "x64" };

const context = { host, environment: {} } as const;

const node = new SetupRuntime({ name: "node", version: "22.11.0" });
const bun = new SetupRuntime({ name: "bun", version: "1.4.5" });

/** The Biome entry of a plan's tools, if it names one. */
const biomeOf = (setup: PlanSetup): SetupBiomeVersion | SetupBiomeConfig | undefined =>
	setup.tools?.find((tool): tool is SetupBiomeVersion | SetupBiomeConfig => tool.kind === "biome");

/** The BATS entry of a plan's tools, if it names one. */
const batsOf = (setup: PlanSetup): SetupBats | undefined =>
	setup.tools?.find((tool): tool is SetupBats => tool.kind === "bats");

/** The entry of a kind in a setup report's tools. */
const reported = (tools: NonNullable<RunResult["setup"]>["tools"], kind: "biome" | "bats") =>
	tools?.find((tool) => tool.kind === kind);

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
		/** What the staged tool binary prints for `--version`. Left out, it prints the version the plan named. */
		readonly toolScript?: string;
		/** Makes the tool install fail with the kit's error. */
		readonly toolFailing?: ToolInstallerError;
		/** What the staged `bats` prints for `--version`. Left out, it prints the version the plan named. */
		readonly batsScript?: string;
		/** Makes the install of bats-core, or of the named library, fail with the kit's error. */
		readonly batsFailing?: { readonly tool: string; readonly error: ToolInstallerError };
		/** Makes the install of the named download (its tool-cache name) fail with the kit's error. */
		readonly downloadFailing?: { readonly name: string; readonly error: ToolInstallerError };
		/** What the kit answers for `verified` on every download. Left out, it answers a fresh install's: true with a `sha256`. */
		readonly downloadVerified?: boolean;
		/** Sets `HOME` in the environment to a temp directory the libraries can be installed under. */
		readonly withHome?: boolean;
		/** Sets `RUNNER_TOOL_CACHE` in the environment to a temp directory the build tools are built under. */
		readonly withToolCache?: boolean;
		/** What the kit says about the integrity check on the package manager it answers. */
		readonly managerVerified?: boolean;
		readonly environment?: Record<string, string>;
		readonly cache?: PlanCache;
		/** What the cache answers to a restore; the request it was asked is recorded. Left out, the cache dies if called. */
		readonly restore?: (request: CacheRequest) => CacheRestored;
		/** Makes saving state fail. */
		readonly stateFails?: boolean;
		/** Files written into the workspace before setup runs, by name. */
		readonly workspaceFiles?: Readonly<Record<string, string>>;
	} = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-workspace-" });
			const tempDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-temp-" });
			for (const [name, text] of Object.entries(options.workspaceFiles ?? {})) {
				yield* fs.writeFileString(`${workspace}/${name}`, text);
			}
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
			const wantedTool = biomeOf(setup);
			const stagedTool =
				wantedTool === undefined
					? { directory: "/unused", binDir: "/unused" }
					: yield* stageBinary(
							"biome",
							options.toolScript ?? biomeVersionScript("version" in wantedTool ? wantedTool.version : "2.3.14"),
						);
			const wantedBats = batsOf(setup);
			const stagedBats =
				wantedBats === undefined
					? { directory: "/unused", binDir: "/unused/bin" }
					: yield* stageBats(options.batsScript ?? batsVersionScript(wantedBats.version));
			const stagedLibraries = new Map<string, { readonly directory: string; readonly binDir: string }>();
			for (const [name, version] of Object.entries(wantedBats?.libraries ?? {})) {
				stagedLibraries.set(name, yield* stageLibrary(name, version as string));
			}
			// A download is staged under the tool-cache name the action gives it, which is how an installer is asked for it.
			const stagedDownloads = new Map<string, { readonly directory: string; readonly binDir: string }>();
			for (const tool of setup.tools ?? []) {
				if (tool.kind === "download") {
					stagedDownloads.set(`silk-tool-${tool.name}`, yield* stageBinary(tool.name, "#!/bin/sh\n"));
				}
			}
			const home = yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-home-" });
			const toolCache = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-setup-toolcache-" }));
			const calls: Array<ProvisionCall> = [];
			const fileCalls: Array<ProvisionFileCall> = [];
			// Every tool provisioned, archive or file, in the order it was asked for: the two lists above cannot say it.
			const order: Array<string> = [];
			const managerCalls: Array<InstallCall> = [];
			// The kit's double over a scratch root: its `place` copies a library on this disk, as the live one does.
			const kit = yield* ToolInstaller.pipe(Effect.provide((yield* seededToolCache([])).layer));
			const downloadAnswer = (download: { readonly directory: string; readonly binDir: string }) =>
				options.downloadVerified === undefined ? download : { ...download, verified: options.downloadVerified };
			const answerArchive = (call: ProvisionCall) => {
				order.push(call.tool);
				if (call.tool === options.failing) {
					return new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/archive" });
				}
				if (call.tool === options.batsFailing?.tool) return options.batsFailing.error;
				if (call.tool === "bats") return stagedBats;
				const download = stagedDownloads.get(call.tool);
				if (download !== undefined) {
					return options.downloadFailing?.name === call.tool ? options.downloadFailing.error : downloadAnswer(download);
				}
				return (stagedLibraries.get(call.tool) ?? staged.get(call.tool)) as {
					readonly directory: string;
					readonly binDir: string;
				};
			};
			const installer = Layer.merge(
				recordingInstaller(
					calls,
					answerArchive,
					{
						calls: fileCalls,
						answer: (call) => {
							order.push(call.tool);
							const download = stagedDownloads.get(call.tool);
							if (download !== undefined) {
								return options.downloadFailing?.name === call.tool
									? options.downloadFailing.error
									: downloadAnswer(download);
							}
							return options.toolFailing ?? stagedTool;
						},
					},
					kit.place,
				),
				recordingManagerInstaller(
					managerCalls,
					() => options.managerFailing ?? { ...stagedManager, verified: options.managerVerified ?? false },
				),
			);
			const requests: Array<{ readonly request: CacheRequest; readonly workspaceFiles: ReadonlyArray<string> }> = [];
			const saved: Array<{ readonly key: string; readonly value: DependencyCacheState }> = [];
			const lines: Array<LogLine> = [];
			const restore = options.restore;
			const cacheLayer =
				restore === undefined
					? DependencyCache.layerTest()
					: DependencyCache.layerTest({
							restore: (request) =>
								Effect.gen(function* () {
									// What the workspace held when the cache was asked: the install has not run if `installed` is not here.
									const workspaceFiles = yield* fs.readDirectory(request.workspace).pipe(Effect.orDie);
									requests.push({ request, workspaceFiles });
									return restore(request);
								}),
						});
			const stateLayer = ActionState.layerTest({
				save: <A, I>(key: string, value: A, schema: Schema.Codec<A, I>) =>
					options.stateFails === true
						? Effect.fail(new ActionStateError({ reason: "writeFailed", key }))
						: Effect.gen(function* () {
								const encoded = yield* Schema.encodeUnknownEffect(schema)(value).pipe(Effect.orDie);
								saved.push({
									key,
									value: yield* Schema.decodeUnknownEffect(DependencyCacheState)(encoded).pipe(Effect.orDie),
								});
							}),
			});
			const exit = yield* Effect.exit(
				runSetup(setup, {
					...context,
					workspace,
					tempDirectory,
					environment: {
						...options.environment,
						...(options.withHome === true ? { HOME: home } : {}),
						...(options.withToolCache === true ? { RUNNER_TOOL_CACHE: toolCache } : {}),
					},
					...(options.cache === undefined ? {} : { cache: options.cache }),
				}).pipe(Effect.provide(Layer.mergeAll(installer, cacheLayer, stateLayer, captureLogger(lines)))),
			);
			// Read while the workspace still exists: the scope removes it when this effect ends.
			const written: Record<string, string> = {};
			for (const file of yield* fs.readDirectory(workspace)) {
				written[file] = yield* fs.readFileString(`${workspace}/${file}`);
			}
			const where = yield* fs.realPath(workspace);
			// What the libraries left under the home, read while it still exists.
			const libraryLoaders: Record<string, string> = {};
			for (const name of stagedLibraries.keys()) {
				const text = yield* Effect.option(fs.readFileString(`${home}/.local/share/${name}/load.bash`));
				if (Option.isSome(text)) libraryLoaders[name] = text.value;
			}
			return {
				exit,
				calls,
				fileCalls,
				order,
				managerCalls,
				staged,
				stagedManager,
				stagedTool,
				stagedBats,
				stagedDownloads,
				libraryLoaders,
				home,
				toolCache,
				written,
				where,
				requests,
				saved,
				lines,
				workspace,
			};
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
				packageManager: { name: "npm", version: "11.0.0", verified: false },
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
			const { exit, managerCalls } = yield* setUp(setup, { managerVerified: true });
			assert.isTrue(Exit.isSuccess(exit));
			if (!Exit.isSuccess(exit)) return;
			assert.deepStrictEqual(exit.value.report.packageManager, {
				name: "pnpm",
				version: "12.10.1",
				integrity,
				verified: true,
			});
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
				assert.deepStrictEqual(exit.value.report.packageManager, {
					name: "bun",
					version: "1.4.5",
					verified: false,
				});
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
					packageManager: { name: "pnpm", version: "12.10.1", verified: false },
					install: { mode: "frozen", ignoreScripts: true, cache: "off" },
				});
				// No cache, so no store was named and the commands are told nothing about one.
				assert.deepStrictEqual(exit.value.environment, {});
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
					packageManager: { name: "pnpm", version: "12.10.1", verified: false },
				});
				assert.isFalse("install" in error.report);
			}),
		);

		describe("the dependency cache", () => {
			const home = "/home/runner";
			const store = "/home/runner/.local/share/pnpm/store";
			const key = "deps-store-linux-x64-pnpm@12.10.1-0123456789abcdef";
			const plan = new PlanCache({ write: "deps", read: ["main"] });
			const answer = (
				outcome: CacheRestored["outcome"],
				over: { readonly state?: boolean; readonly matched?: string; readonly problem?: CacheRestored["problem"] } = {},
			): CacheRestored => ({
				outcome,
				state:
					over.state === false
						? Option.none()
						: Option.some(
								new DependencyCacheState({
									paths: [store],
									key,
									exact: outcome === "exact",
									installed: false,
								}),
							),
				matched: outcome === "miss" ? Option.none() : Option.some(over.matched ?? key),
				problem: over.problem ?? Option.none(),
			});
			const run = (
				restore: (request: CacheRequest) => CacheRestored,
				over: { readonly cache?: PlanCache; readonly script?: string; readonly stateFails?: boolean } = {},
			) =>
				setUp(withInstall("frozen", true), {
					managerScript: managerWithInstallScript("12.10.1", over.script ?? recordsInstall),
					cache: over.cache ?? plan,
					restore,
					environment: { HOME: home },
					...(over.stateFails === undefined ? {} : { stateFails: over.stateFails }),
				});

			it.live(
				"restores before the install runs, asking for the plan's namespaces, this manager and the store directory",
				() =>
					Effect.gen(function* () {
						const { exit, requests, written, workspace } = yield* run(() => answer("miss"));
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.strictEqual(requests.length, 1);
						const [asked] = requests;
						assert.deepStrictEqual(asked?.request.cache, plan);
						assert.strictEqual(asked?.request.manager.name, "pnpm");
						assert.strictEqual(asked?.request.manager.version, "12.10.1");
						assert.strictEqual(asked?.request.workspace, workspace);
						assert.deepStrictEqual(asked?.request.host, host);
						assert.strictEqual(asked?.request.store, store);
						// The install had not written anything yet when the cache was asked, and did afterwards.
						assert.deepStrictEqual(asked?.workspaceFiles, []);
						assert.strictEqual(written.installed, "wrote");
					}),
			);

			it.live("the install is told the store directory, so the path restored is the path written", () =>
				Effect.gen(function* () {
					const { written } = yield* run(() => answer("miss"));
					const env = (written.env ?? "").split("\n");
					assert.include(env, `pnpm_config_store_dir=${store}`);
					assert.include(env, `PNPM_CONFIG_STORE_DIR=${store}`);
				}),
			);

			it.live("hands the store environment on for the plan's commands, the same the install was told", () =>
				Effect.gen(function* () {
					const { exit, written } = yield* run(() => answer("miss"));
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					assert.deepStrictEqual(exit.value.environment, {
						pnpm_config_store_dir: store,
						PNPM_CONFIG_STORE_DIR: store,
					});
					const env = (written.env ?? "").split("\n");
					for (const [name, value] of Object.entries(exit.value.environment)) {
						assert.include(env, `${name}=${value}`);
					}
				}),
			);

			it.live("hands nothing on when the store could not be placed (no HOME): the install ran without one", () =>
				Effect.gen(function* () {
					const { exit } = yield* setUp(withInstall("frozen", true), {
						managerScript: managerWithInstallScript("12.10.1", recordsInstall),
						cache: plan,
						restore: () => answer("miss"),
						environment: {},
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (Exit.isSuccess(exit)) assert.deepStrictEqual(exit.value.environment, {});
				}),
			);

			for (const outcome of ["exact", "partial", "miss"] as const) {
				it.live(`the report says ${outcome} and the log names the outcome`, () =>
					Effect.gen(function* () {
						const matched = outcome === "partial" ? "main-store-linux-x64-pnpm@12.10.1-older" : key;
						const { exit, lines } = yield* run(() => answer(outcome, { matched }));
						assert.isTrue(Exit.isSuccess(exit));
						if (!Exit.isSuccess(exit)) return;
						assert.deepStrictEqual(exit.value.report.install, { mode: "frozen", ignoreScripts: true, cache: outcome });
						const line = lines.find((entry) => entry.message.startsWith("Dependency cache:"));
						assert.strictEqual(line?.level, "Info");
						assert.include(line?.message ?? "", outcome === "miss" ? "miss" : matched);
					}),
				);
			}

			it.live("the state is saved after the restore with the install not done, and again once it finished", () =>
				Effect.gen(function* () {
					const { saved } = yield* run(() => answer("partial", { matched: "older" }));
					assert.deepStrictEqual(
						saved.map((entry) => [entry.key, entry.value.installed, entry.value.key, entry.value.exact]),
						[
							[STATE_KEYS.dependencyCache, false, key, false],
							[STATE_KEYS.dependencyCache, true, key, false],
						],
					);
				}),
			);

			it.live("a failed install leaves the state saying it did not finish, and no install in the report", () =>
				Effect.gen(function* () {
					const { exit, saved } = yield* run(() => answer("miss"), { script: "exit 1" });
					assert.strictEqual(stepErrorOf(exit).cause.component, "install");
					assert.deepStrictEqual(
						saved.map((entry) => entry.value.installed),
						[false],
					);
				}),
			);

			it.live("a plan that only reads keeps no state to save", () =>
				Effect.gen(function* () {
					const { exit, saved } = yield* run(() => answer("exact", { state: false }), {
						cache: new PlanCache({ read: ["main"] }),
					});
					assert.isTrue(Exit.isSuccess(exit));
					assert.deepStrictEqual(saved, []);
				}),
			);

			it.live("a restore problem is one warning and a miss, and the install still runs", () =>
				Effect.gen(function* () {
					const { exit, lines, written } = yield* run(() =>
						answer("miss", { problem: Option.some({ operation: "restore", reason: "unreachable" }) }),
					);
					assert.isTrue(Exit.isSuccess(exit));
					if (!Exit.isSuccess(exit)) return;
					assert.strictEqual(exit.value.report.install?.cache, "miss");
					const warnings = lines.filter((line) => line.level === "Warn");
					assert.deepStrictEqual(
						warnings.map((line) => line.message),
						["Dependency cache: could not restore the store (unreachable). The install runs without it."],
					);
					assert.strictEqual(written.installed, "wrote");
				}),
			);

			it.live(
				"a restore abandoned at its deadline is one warning that says so, a miss and no state, and the install still runs",
				() =>
					Effect.gen(function* () {
						const { exit, lines, saved, written } = yield* run(() =>
							answer("miss", { state: false, problem: Option.some({ operation: "restore", reason: "timedOut" }) }),
						);
						assert.isTrue(Exit.isSuccess(exit));
						if (!Exit.isSuccess(exit)) return;
						assert.strictEqual(exit.value.report.install?.cache, "miss");
						assert.deepStrictEqual(
							lines.filter((line) => line.level === "Warn").map((line) => line.message),
							[
								"Dependency cache: the restore timed out after 10 minutes and was abandoned. The install runs without it.",
							],
						);
						// No state: `post` has nothing to save, so it cannot save what the interrupted restore left.
						assert.deepStrictEqual(saved, []);
						assert.strictEqual(written.installed, "wrote");
					}),
			);

			it.live("state that cannot be saved is a warning, never a failure, and the install still runs", () =>
				Effect.gen(function* () {
					const { exit, lines, written } = yield* run(() => answer("miss"), { stateFails: true });
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.isTrue(lines.some((line) => line.level === "Warn" && line.message.includes("may not be saved")));
					assert.strictEqual(written.installed, "wrote");
				}),
			);

			it.live(
				"without a HOME the store cannot be placed: a warning, a miss, the cache not asked and no store named",
				() =>
					Effect.gen(function* () {
						const { exit, lines, requests, written } = yield* setUp(withInstall("frozen", true), {
							managerScript: managerWithInstallScript("12.10.1", recordsInstall),
							cache: plan,
							restore: () => answer("exact"),
							environment: {},
						});
						assert.isTrue(Exit.isSuccess(exit));
						if (!Exit.isSuccess(exit)) return;
						assert.strictEqual(exit.value.report.install?.cache, "miss");
						assert.deepStrictEqual(requests, []);
						assert.isTrue(lines.some((line) => line.level === "Warn" && line.message.includes("HOME is not set")));
						assert.notInclude(written.env ?? "", "store_dir");
						assert.strictEqual(written.installed, "wrote");
					}),
			);

			it.live("a plan with no cache asks the cache nothing and says off", () =>
				Effect.gen(function* () {
					const { exit, requests, saved, lines } = yield* setUp(withInstall("frozen", true), {
						managerScript: managerWithInstallScript("12.10.1", recordsInstall),
						restore: () => answer("exact"),
					});
					assert.isTrue(Exit.isSuccess(exit));
					if (!Exit.isSuccess(exit)) return;
					assert.strictEqual(exit.value.report.install?.cache, "off");
					assert.deepStrictEqual(requests, []);
					assert.deepStrictEqual(saved, []);
					assert.isFalse(lines.some((line) => line.message.startsWith("Dependency cache")));
				}),
			);

			it.live("a plan with no cache names no store to the install", () =>
				Effect.gen(function* () {
					const { written } = yield* setUp(withInstall("frozen", true), {
						managerScript: managerWithInstallScript("12.10.1", recordsInstall),
						environment: { HOME: home },
					});
					assert.notInclude(written.env ?? "", "store_dir");
				}),
			);
		});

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
	describe("the tools", () => {
		const tools = [new SetupBiomeVersion({ kind: "biome", version: "2.3.14" })];
		const pnpm = new SetupPackageManager({ name: "pnpm", version: "12.10.1" });
		const full = new PlanSetup({
			runtimes: [node],
			packageManager: pnpm,
			install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
			tools,
		});
		/** The install's script: records the environment it ran with. */
		const recordsEnvironment = "/usr/bin/env > env";
		const toolFailure = new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/tool" });

		it.live("a plan with only tools sets the tool up, and its directory is the only PATH prepend", () =>
			Effect.gen(function* () {
				const { exit, calls, fileCalls, stagedTool } = yield* setUp(new PlanSetup({ tools }));
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(calls, []);
				assert.deepStrictEqual(
					fileCalls.map((call) => [call.tool, call.version, call.binary]),
					[["biome", "2.3.14", "biome"]],
				);
				assert.deepStrictEqual(exit.value.pathPrepends, [stagedTool.binDir]);
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [],
					tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
				});
				assert.deepStrictEqual(exit.value.environment, {});
			}),
		);

		it.live("the order on PATH is the package manager, the runtimes, then the tool", () =>
			Effect.gen(function* () {
				const { exit, staged, stagedManager, stagedTool } = yield* setUp(full, {
					managerScript: managerWithInstallScript("12.10.1", recordsEnvironment),
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(exit.value.pathPrepends, [
					stagedManager.binDir,
					binDirOf(staged, "node"),
					stagedTool.binDir,
				]);
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1", verified: false },
					install: { mode: "frozen", ignoreScripts: true, cache: "off" },
					tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
				});
			}),
		);

		it.live("the tool is set up after the install, which never sees it on its PATH", () =>
			Effect.gen(function* () {
				const { exit, written, stagedTool } = yield* setUp(full, {
					managerScript: managerWithInstallScript("12.10.1", recordsEnvironment),
					environment: { PATH: "/usr/bin:/bin" },
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				assert.isTrue((written.env ?? "").includes("PATH="), "the install recorded its environment");
				assert.notInclude(written.env ?? "", stagedTool.binDir);
			}),
		);

		it.live("a package manager and no install still has the tool set up after the manager", () =>
			Effect.gen(function* () {
				const { exit, stagedManager, staged, stagedTool } = yield* setUp(
					new PlanSetup({ runtimes: [node], packageManager: pnpm, tools }),
				);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(exit.value.pathPrepends, [
					stagedManager.binDir,
					binDirOf(staged, "node"),
					stagedTool.binDir,
				]);
				assert.isFalse("install" in exit.value.report);
				assert.deepStrictEqual(exit.value.report.tools, [{ kind: "biome", version: "2.3.14", source: "plan" }]);
			}),
		);

		describe("Biome at the version the repository declares", () => {
			const configTools = [new SetupBiomeConfig({ kind: "biome", source: "config" })];
			const fromConfig = new PlanSetup({ tools: configTools });
			const declared = (version: string) => ({
				"biome.jsonc": `// the repository's own\n{ "$schema": "https://biomejs.dev/schemas/${version}/schema.json", }\n`,
			});

			it.live("sets up the detected version, reports where it came from and probes for it", () =>
				Effect.gen(function* () {
					const { exit, fileCalls, stagedTool } = yield* setUp(fromConfig, { workspaceFiles: declared("2.3.14") });
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					assert.deepStrictEqual(
						fileCalls.map((call) => [call.tool, call.version, call.binary]),
						[["biome", "2.3.14", "biome"]],
					);
					assert.deepStrictEqual(exit.value.pathPrepends, [stagedTool.binDir]);
					assert.deepStrictEqual(exit.value.report, {
						runtimes: [],
						tools: [{ kind: "biome", version: "2.3.14", source: "config" }],
					});
				}),
			);

			it.live("a binary that reports another version than the one detected fails at the probe", () =>
				Effect.gen(function* () {
					const { exit } = yield* setUp(fromConfig, {
						workspaceFiles: declared("2.3.14"),
						toolScript: biomeVersionScript("2.3.13"),
					});
					const error = stepErrorOf(exit);
					assert.strictEqual(error.cause.component, "tools");
					assert.include(error.message, "reported version 2.3.13");
				}),
			);

			it.live(
				"a workspace with no configuration fails the tools component with the fixed text before anything is installed",
				() =>
					Effect.gen(function* () {
						// A runtime, a package manager and an install are all in the plan: none of them is asked for.
						const { exit, calls, fileCalls, managerCalls } = yield* setUp(
							new PlanSetup({
								runtimes: [node],
								packageManager: pnpm,
								install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
								tools: configTools,
							}),
						);
						const error = stepErrorOf(exit);
						assert.strictEqual(error.cause.component, "tools");
						assert.strictEqual(
							error.message,
							"Cannot detect the Biome version: the workspace has no biome.jsonc or biome.json. Name the version in the plan.",
						);
						assert.deepStrictEqual(calls, []);
						assert.deepStrictEqual(fileCalls, []);
						assert.deepStrictEqual(managerCalls, []);
						assert.deepStrictEqual(error.report, { runtimes: [] });
					}),
			);

			it.live("a plan that would fail both early checks fails the HOME check first", () =>
				Effect.gen(function* () {
					// BATS libraries and no HOME, and a Biome from a workspace with no configuration: both are refused before
					// anything is downloaded, and the HOME check is the one asked first.
					const { exit, calls, fileCalls } = yield* setUp(
						new PlanSetup({
							tools: [
								new SetupBiomeConfig({ kind: "biome", source: "config" }),
								new SetupBats({
									kind: "bats",
									version: "1.14.0",
									libraries: new SetupBatsLibraries({ "bats-support": "0.3.0" }),
								}),
							],
						}),
					);
					const error = stepErrorOf(exit);
					assert.strictEqual(
						error.message,
						"Cannot install the BATS libraries: HOME is not an absolute path on this runner.",
					);
					assert.deepStrictEqual(error.report, { runtimes: [] });
					assert.deepStrictEqual(calls, []);
					assert.deepStrictEqual(fileCalls, []);
				}),
			);

			it.live("the version is read once, before the install: a file the install rewrites does not change it", () =>
				Effect.gen(function* () {
					const { exit, fileCalls, written } = yield* setUp(
						new PlanSetup({
							runtimes: [node],
							packageManager: pnpm,
							install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
							tools: configTools,
						}),
						{
							workspaceFiles: declared("2.3.14"),
							// The install runs in the workspace and, as a lifecycle script could, rewrites the configuration.
							managerScript: managerWithInstallScript(
								"12.10.1",
								`printf '{ "$schema": "https://biomejs.dev/schemas/2.0.1/schema.json" }' > biome.jsonc; echo ran > installed`,
							),
						},
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					assert.include(written["biome.jsonc"] ?? "", "2.0.1", "the install rewrote the file");
					assert.deepStrictEqual(
						fileCalls.map((call) => [call.tool, call.version]),
						[["biome", "2.3.14"]],
					);
					assert.deepStrictEqual(exit.value.report.tools, [{ kind: "biome", version: "2.3.14", source: "config" }]);
				}),
			);

			it.live("a configuration that names a Biome older than 2 fails the tools component", () =>
				Effect.gen(function* () {
					const { exit, fileCalls } = yield* setUp(fromConfig, { workspaceFiles: declared("1.9.4") });
					const error = stepErrorOf(exit);
					assert.strictEqual(error.cause.component, "tools");
					assert.strictEqual(
						error.message,
						"Cannot detect the Biome version: biome.jsonc names a Biome older than 2, which is not supported.",
					);
					assert.deepStrictEqual(fileCalls, []);
				}),
			);
		});

		describe("BATS", () => {
			const batsAlone = new SetupBats({ kind: "bats", version: "1.14.0" });
			const batsWithLibraries = new SetupBats({
				kind: "bats",
				version: "1.14.0",
				libraries: new SetupBatsLibraries({ "bats-support": "0.3.0", "bats-assert": "2.2.4" }),
			});
			const withBats = (bats: SetupBats, over: { readonly biome?: boolean } = {}) =>
				new PlanSetup({
					runtimes: [node],
					packageManager: pnpm,
					install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
					// Biome first when asked for, then BATS: the list's order is the plan's.
					tools: [...(over.biome === true ? [new SetupBiomeVersion({ kind: "biome", version: "2.3.14" })] : []), bats],
				});
			const installScript = managerWithInstallScript("12.10.1", recordsEnvironment);
			const toolNames = (calls: ReadonlyArray<ProvisionCall>) => calls.map((call) => call.tool);

			it.live(
				"bats alone: bats-core is provisioned, its directory is the PATH prepend, BATS_PATH is the only variable",
				() =>
					Effect.gen(function* () {
						const { exit, calls, stagedBats } = yield* setUp(new PlanSetup({ tools: [batsAlone] }));
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						if (!Exit.isSuccess(exit)) return;
						assert.deepStrictEqual(toolNames(calls), ["bats"]);
						assert.deepStrictEqual(exit.value.pathPrepends, [stagedBats.binDir]);
						assert.deepStrictEqual(exit.value.report, {
							runtimes: [],
							tools: [{ kind: "bats", version: "1.14.0", libraries: {} }],
						});
						// No library, so no HOME was needed (the environment has none) and no BATS_LIB_PATH.
						assert.deepStrictEqual(exit.value.environment, { BATS_PATH: `${stagedBats.binDir}/bats` });
					}),
			);

			it.live("libraries are installed under the HOME the context carries, and BATS_LIB_PATH is that directory", () =>
				Effect.gen(function* () {
					const { exit, calls, stagedBats, home, libraryLoaders } = yield* setUp(
						new PlanSetup({ tools: [batsWithLibraries] }),
						{ withHome: true },
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					assert.deepStrictEqual(toolNames(calls), ["bats", "bats-support", "bats-assert"]);
					assert.deepStrictEqual(exit.value.environment, {
						BATS_PATH: `${stagedBats.binDir}/bats`,
						BATS_LIB_PATH: `${home}/.local/share`,
					});
					assert.deepStrictEqual(reported(exit.value.report.tools, "bats"), {
						kind: "bats",
						version: "1.14.0",
						libraries: { "bats-support": "0.3.0", "bats-assert": "2.2.4" },
					});
					assert.deepStrictEqual(libraryLoaders, {
						"bats-support": "# bats-support 0.3.0 loader\n",
						"bats-assert": "# bats-assert 2.2.4 loader\n",
					});
				}),
			);

			it.live("the variables sit beside the store variables of a cached install", () =>
				Effect.gen(function* () {
					const { exit, home, stagedBats } = yield* setUp(withBats(batsWithLibraries), {
						managerScript: installScript,
						cache: new PlanCache({ write: "deps", read: [] }),
						restore: () => ({
							outcome: "miss",
							state: Option.none(),
							matched: Option.none(),
							problem: Option.none(),
						}),
						withHome: true,
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					const store = `${home}/.local/share/pnpm/store`;
					assert.deepStrictEqual(exit.value.environment, {
						pnpm_config_store_dir: store,
						PNPM_CONFIG_STORE_DIR: store,
						BATS_PATH: `${stagedBats.binDir}/bats`,
						BATS_LIB_PATH: `${home}/.local/share`,
					});
				}),
			);

			it.live("the order on PATH is the package manager, the runtimes, Biome, then BATS", () =>
				Effect.gen(function* () {
					const { exit, staged, stagedManager, stagedTool, stagedBats } = yield* setUp(
						withBats(batsAlone, { biome: true }),
						{ managerScript: installScript },
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					assert.deepStrictEqual(exit.value.pathPrepends, [
						stagedManager.binDir,
						binDirOf(staged, "node"),
						stagedTool.binDir,
						stagedBats.binDir,
					]);
					assert.deepStrictEqual(exit.value.report.tools, [
						{ kind: "biome", version: "2.3.14", source: "plan" },
						{ kind: "bats", version: "1.14.0", libraries: {} },
					]);
				}),
			);

			describe("the order of the list", () => {
				const biomeAt = new SetupBiomeVersion({ kind: "biome", version: "2.3.14" });
				const biomeFromConfig = new SetupBiomeConfig({ kind: "biome", source: "config" });
				const listed = (tools: ReadonlyArray<SetupTool>) =>
					new PlanSetup({
						runtimes: [node],
						packageManager: pnpm,
						install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
						tools,
					});

				it.live("[bats, biome] installs BATS first and puts its directory before Biome's", () =>
					Effect.gen(function* () {
						const { exit, order, staged, stagedManager, stagedTool, stagedBats } = yield* setUp(
							listed([batsAlone, biomeAt]),
							{ managerScript: installScript },
						);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						if (!Exit.isSuccess(exit)) return;
						assert.deepStrictEqual(order, ["node", "bats", "biome"]);
						assert.deepStrictEqual(exit.value.pathPrepends, [
							stagedManager.binDir,
							binDirOf(staged, "node"),
							stagedBats.binDir,
							stagedTool.binDir,
						]);
						assert.deepStrictEqual(exit.value.report.tools, [
							{ kind: "bats", version: "1.14.0", libraries: {} },
							{ kind: "biome", version: "2.3.14", source: "plan" },
						]);
					}),
				);

				it.live("[biome, bats] is the order the action had before the list: Biome first, then BATS", () =>
					Effect.gen(function* () {
						const { exit, order, staged, stagedManager, stagedTool, stagedBats } = yield* setUp(
							listed([biomeAt, batsAlone]),
							{ managerScript: installScript },
						);
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						if (!Exit.isSuccess(exit)) return;
						assert.deepStrictEqual(order, ["node", "biome", "bats"]);
						assert.deepStrictEqual(exit.value.pathPrepends, [
							stagedManager.binDir,
							binDirOf(staged, "node"),
							stagedTool.binDir,
							stagedBats.binDir,
						]);
						assert.deepStrictEqual(
							exit.value.report.tools?.map((tool) => tool.kind),
							["biome", "bats"],
						);
					}),
				);

				it.live("the variables BATS hands the commands do not depend on where it is in the list", () =>
					Effect.gen(function* () {
						for (const tools of [
							[batsWithLibraries, biomeAt],
							[biomeAt, batsWithLibraries],
						]) {
							const { exit, stagedBats, home } = yield* setUp(listed(tools), {
								managerScript: installScript,
								withHome: true,
							});
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							if (!Exit.isSuccess(exit)) return;
							assert.deepStrictEqual(exit.value.environment, {
								BATS_PATH: `${stagedBats.binDir}/bats`,
								BATS_LIB_PATH: `${home}/.local/share`,
							});
						}
					}),
				);

				it.live("a plan that fails both early checks fails the HOME check first, whatever the list's order", () =>
					Effect.gen(function* () {
						for (const tools of [
							[batsWithLibraries, biomeFromConfig],
							[biomeFromConfig, batsWithLibraries],
						]) {
							const { exit, calls, fileCalls, order } = yield* setUp(listed(tools));
							const error = stepErrorOf(exit);
							assert.strictEqual(
								error.message,
								"Cannot install the BATS libraries: HOME is not an absolute path on this runner.",
							);
							assert.deepStrictEqual(error.report, { runtimes: [] });
							assert.deepStrictEqual(calls, []);
							assert.deepStrictEqual(fileCalls, []);
							assert.deepStrictEqual(order, []);
						}
					}),
				);

				it.live("Biome's detection still runs before the first runtime when BATS comes first", () =>
					Effect.gen(function* () {
						const { exit, order, managerCalls } = yield* setUp(listed([batsAlone, biomeFromConfig]));
						const error = stepErrorOf(exit);
						assert.strictEqual(
							error.message,
							"Cannot detect the Biome version: the workspace has no biome.jsonc or biome.json. Name the version in the plan.",
						);
						assert.deepStrictEqual(error.report, { runtimes: [] });
						assert.deepStrictEqual(order, []);
						assert.deepStrictEqual(managerCalls, []);
					}),
				);

				it.live("a second tool failing leaves the first in the report, whichever kind it is", () =>
					Effect.gen(function* () {
						const biomeSecond = yield* setUp(listed([batsAlone, biomeAt]), {
							managerScript: installScript,
							toolFailing: toolFailure,
						});
						const second = stepErrorOf(biomeSecond.exit);
						assert.include(second.message, "Cannot install biome");
						assert.deepStrictEqual(second.report.tools, [{ kind: "bats", version: "1.14.0", libraries: {} }]);
						assert.deepStrictEqual(biomeSecond.order, ["node", "bats", "biome"]);

						const batsSecond = yield* setUp(listed([biomeAt, batsAlone]), {
							managerScript: installScript,
							batsFailing: { tool: "bats", error: toolFailure },
						});
						const batsError = stepErrorOf(batsSecond.exit);
						assert.include(batsError.message, "Cannot install bats");
						assert.deepStrictEqual(batsError.report.tools, [{ kind: "biome", version: "2.3.14", source: "plan" }]);
					}),
				);

				describe("a download in the list", () => {
					/** `actionlint` as a tar and `shfmt` as a bare file: the two forms of the kit's installer. */
					const actionlint = new SetupDownload({
						kind: "download",
						name: "actionlint",
						version: "1.7.9",
						format: "tar",
						url: "https://example.test/actionlint.tar.gz",
						binary: "actionlint",
					});
					const shfmt = new SetupDownload({
						kind: "download",
						name: "shfmt",
						version: "3.12.0",
						format: "file",
						url: "https://example.test/shfmt",
						binary: "shfmt",
					});
					const dirOf = (staged: ReadonlyMap<string, { readonly binDir: string }>, name: string) =>
						binDirOf(staged, `silk-tool-${name}`);

					it.live("sits between Biome and BATS on PATH, is provisioned between them and is reported between them", () =>
						Effect.gen(function* () {
							const { exit, order, staged, stagedManager, stagedTool, stagedBats, stagedDownloads } = yield* setUp(
								listed([biomeAt, actionlint, batsAlone]),
								{ managerScript: installScript },
							);
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							if (!Exit.isSuccess(exit)) return;
							assert.deepStrictEqual(order, ["node", "biome", "silk-tool-actionlint", "bats"]);
							assert.deepStrictEqual(exit.value.pathPrepends, [
								stagedManager.binDir,
								binDirOf(staged, "node"),
								stagedTool.binDir,
								dirOf(stagedDownloads, "actionlint"),
								stagedBats.binDir,
							]);
							assert.deepStrictEqual(exit.value.report.tools, [
								{ kind: "biome", version: "2.3.14", source: "plan" },
								{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
								{ kind: "bats", version: "1.14.0", libraries: {} },
							]);
						}),
					);

					it.live("goes where the list puts it: first, and the directories follow that order", () =>
						Effect.gen(function* () {
							const { exit, order, stagedTool, stagedDownloads } = yield* setUp(listed([actionlint, shfmt, biomeAt]), {
								managerScript: installScript,
							});
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							if (!Exit.isSuccess(exit)) return;
							assert.deepStrictEqual(order, ["node", "silk-tool-actionlint", "silk-tool-shfmt", "biome"]);
							assert.deepStrictEqual(exit.value.pathPrepends.slice(-3), [
								dirOf(stagedDownloads, "actionlint"),
								dirOf(stagedDownloads, "shfmt"),
								stagedTool.binDir,
							]);
							assert.deepStrictEqual(
								exit.value.report.tools?.map((tool) => tool.kind),
								["download", "download", "biome"],
							);
						}),
					);

					it.live("asks the archive form for a tar and the file form for a file, and nothing about a version", () =>
						Effect.gen(function* () {
							const { exit, calls, fileCalls } = yield* setUp(new PlanSetup({ tools: [actionlint, shfmt] }));
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							assert.deepStrictEqual(
								calls.map((call) => [call.tool, call.format, call.binary]),
								[["silk-tool-actionlint", "tar", "actionlint"]],
							);
							assert.deepStrictEqual(
								fileCalls.map((call) => [call.tool, call.binary]),
								[["silk-tool-shfmt", "shfmt"]],
							);
						}),
					);

					it.live("adds nothing to the environment the commands get", () =>
						Effect.gen(function* () {
							const { exit } = yield* setUp(new PlanSetup({ tools: [actionlint] }));
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							if (!Exit.isSuccess(exit)) return;
							assert.deepStrictEqual(exit.value.environment, {});
						}),
					);

					it.live("reports verified as the kit answered it, and only for a download", () =>
						Effect.gen(function* () {
							const checked = new SetupDownload({ ...actionlint, sha256: "ab".repeat(32) });
							const checkedFile = new SetupDownload({
								...shfmt,
								name: "shellcheck",
								binary: "shellcheck",
								version: "0.11.0",
								sha256: "cd".repeat(32),
							});
							// A fresh install under a digest is checked against it; one under none is not.
							const fresh = yield* setUp(listed([checked, shfmt, checkedFile, biomeAt]));
							assert.isTrue(
								Exit.isSuccess(fresh.exit),
								Exit.isFailure(fresh.exit) ? Cause.pretty(fresh.exit.cause) : "",
							);
							if (!Exit.isSuccess(fresh.exit)) return;
							assert.deepStrictEqual(fresh.exit.value.report.tools, [
								{ kind: "download", name: "actionlint", version: "1.7.9", verified: true },
								{ kind: "download", name: "shfmt", version: "3.12.0", verified: false },
								{ kind: "download", name: "shellcheck", version: "0.11.0", verified: true },
								{ kind: "biome", version: "2.3.14", source: "plan" },
							]);
							// What the kit answers decides it, not the plan: a digest the kit did not check is `false`, and none can be `true`.
							const unchecked = yield* setUp(listed([checked]), { downloadVerified: false });
							assert.isTrue(Exit.isSuccess(unchecked.exit));
							if (Exit.isSuccess(unchecked.exit)) {
								assert.deepStrictEqual(unchecked.exit.value.report.tools, [
									{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
								]);
							}
							const free = yield* setUp(listed([actionlint]), { downloadVerified: true });
							assert.isTrue(Exit.isSuccess(free.exit));
							if (Exit.isSuccess(free.exit)) {
								assert.deepStrictEqual(free.exit.value.report.tools, [
									{ kind: "download", name: "actionlint", version: "1.7.9", verified: true },
								]);
							}
						}),
					);

					it.live("is set up after the install, which never sees it on its PATH", () =>
						Effect.gen(function* () {
							const { exit, written, stagedDownloads } = yield* setUp(listed([actionlint]), {
								managerScript: installScript,
								environment: { PATH: "/usr/bin:/bin" },
							});
							assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
							assert.isTrue((written.env ?? "").includes("PATH="), "the install recorded its environment");
							assert.notInclude(written.env ?? "", dirOf(stagedDownloads, "actionlint"));
						}),
					);

					it.live("failing leaves the tools before it in the report and the ones after it unasked for", () =>
						Effect.gen(function* () {
							const { exit, order } = yield* setUp(listed([biomeAt, actionlint, batsAlone]), {
								managerScript: installScript,
								downloadFailing: { name: "silk-tool-actionlint", error: toolFailure },
							});
							const error = stepErrorOf(exit);
							assert.strictEqual(error.cause.component, "tools");
							assert.strictEqual(
								error.message,
								'Cannot install actionlint 1.7.9 on linux x64: the installer failed (downloadFailed: "https://example.test/tool").',
							);
							assert.deepStrictEqual(order, ["node", "biome", "silk-tool-actionlint"]);
							assert.deepStrictEqual(error.report, {
								runtimes: [{ name: "node", version: "22.11.0" }],
								packageManager: { name: "pnpm", version: "12.10.1", verified: false },
								install: { mode: "frozen", ignoreScripts: true, cache: "off" },
								tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
							});
						}),
					);

					it.live("failing first leaves no tools in the report, and a later tool failing keeps it", () =>
						Effect.gen(function* () {
							const first = yield* setUp(new PlanSetup({ tools: [actionlint, biomeAt] }), {
								downloadFailing: { name: "silk-tool-actionlint", error: toolFailure },
							});
							const firstError = stepErrorOf(first.exit);
							assert.isFalse("tools" in firstError.report);
							assert.deepStrictEqual(first.order, ["silk-tool-actionlint"]);
							const later = yield* setUp(new PlanSetup({ tools: [actionlint, biomeAt] }), { toolFailing: toolFailure });
							assert.deepStrictEqual(stepErrorOf(later.exit).report.tools, [
								{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
							]);
						}),
					);

					it.live("is not part of the early checks: a plan whose Biome cannot be detected downloads nothing", () =>
						Effect.gen(function* () {
							const { exit, order } = yield* setUp(listed([actionlint, biomeFromConfig]));
							assert.include(stepErrorOf(exit).message, "Cannot detect the Biome version");
							assert.deepStrictEqual(order, []);
						}),
					);
				});

				it.live("a first tool failing stops the phase before the second is asked for, in either order", () =>
					Effect.gen(function* () {
						const batsFirst = yield* setUp(listed([batsAlone, biomeAt]), {
							managerScript: installScript,
							batsFailing: { tool: "bats", error: toolFailure },
						});
						assert.include(stepErrorOf(batsFirst.exit).message, "Cannot install bats");
						assert.deepStrictEqual(batsFirst.order, ["node", "bats"]);
						assert.isFalse("tools" in stepErrorOf(batsFirst.exit).report);
						const biomeFirst = yield* setUp(listed([biomeAt, batsAlone]), {
							managerScript: installScript,
							toolFailing: toolFailure,
						});
						assert.include(stepErrorOf(biomeFirst.exit).message, "Cannot install biome");
						assert.deepStrictEqual(biomeFirst.order, ["node", "biome"]);
					}),
				);
			});

			it.live("bats is set up after the install, which never sees it on its PATH", () =>
				Effect.gen(function* () {
					const { exit, written, stagedBats } = yield* setUp(withBats(batsAlone), {
						managerScript: installScript,
						environment: { PATH: "/usr/bin:/bin" },
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					assert.isTrue((written.env ?? "").includes("PATH="), "the install recorded its environment");
					assert.notInclude(written.env ?? "", stagedBats.binDir);
				}),
			);

			it.live("bats failing after Biome finished leaves Biome in the report and no bats", () =>
				Effect.gen(function* () {
					const { exit } = yield* setUp(withBats(batsAlone, { biome: true }), {
						managerScript: installScript,
						batsFailing: { tool: "bats", error: toolFailure },
					});
					const error = stepErrorOf(exit);
					assert.strictEqual(error.cause.component, "tools");
					assert.strictEqual(
						error.message,
						'Cannot install bats 1.14.0 on linux x64: the installer failed (downloadFailed: "https://example.test/tool").',
					);
					assert.deepStrictEqual(error.report, {
						runtimes: [{ name: "node", version: "22.11.0" }],
						packageManager: { name: "pnpm", version: "12.10.1", verified: false },
						install: { mode: "frozen", ignoreScripts: true, cache: "off" },
						tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
					});
				}),
			);

			it.live("a library failing leaves no bats in the report, though bats-core had finished", () =>
				Effect.gen(function* () {
					const { exit, calls } = yield* setUp(withBats(batsWithLibraries, { biome: true }), {
						managerScript: installScript,
						batsFailing: { tool: "bats-assert", error: toolFailure },
						withHome: true,
					});
					const error = stepErrorOf(exit);
					assert.strictEqual(
						error.message,
						'Cannot install bats-assert 2.2.4 on linux x64: the installer failed (downloadFailed: "https://example.test/tool").',
					);
					assert.deepStrictEqual(toolNames(calls), ["node", "bats", "bats-support", "bats-assert"]);
					assert.deepStrictEqual(error.report.tools, [{ kind: "biome", version: "2.3.14", source: "plan" }]);
				}),
			);

			it.live("bats failing with no Biome leaves no tools at all", () =>
				Effect.gen(function* () {
					const { exit } = yield* setUp(new PlanSetup({ tools: [batsAlone] }), {
						batsScript: batsVersionScript("1.13.0"),
					});
					const error = stepErrorOf(exit);
					assert.include(error.message, "reported version 1.13.0");
					assert.deepStrictEqual(error.report, { runtimes: [] });
				}),
			);

			it.live("a failing Biome stops the phase before bats is asked for", () =>
				Effect.gen(function* () {
					const { exit, calls } = yield* setUp(withBats(batsAlone, { biome: true }), {
						managerScript: installScript,
						toolFailing: toolFailure,
					});
					assert.include(stepErrorOf(exit).message, "Cannot install biome");
					assert.notInclude(toolNames(calls), "bats");
				}),
			);

			it.live("libraries with no usable HOME fail the tools component before anything is asked for or run", () =>
				Effect.gen(function* () {
					for (const environment of [{}, { HOME: "" }, { HOME: "relative/home" }]) {
						const { exit, calls, fileCalls, managerCalls, written } = yield* setUp(
							withBats(batsWithLibraries, { biome: true }),
							{ managerScript: installScript, environment },
						);
						const error = stepErrorOf(exit);
						assert.strictEqual(error.cause.component, "tools");
						assert.strictEqual(
							error.message,
							"Cannot install the BATS libraries: HOME is not an absolute path on this runner.",
						);
						// Nothing was provisioned: no runtime, no package manager, no Biome, no bats-core, no library.
						assert.deepStrictEqual(calls, []);
						assert.deepStrictEqual(fileCalls, []);
						assert.deepStrictEqual(managerCalls, []);
						// The install did not run, and nothing finished.
						assert.isFalse("env" in written);
						assert.deepStrictEqual(error.report, { runtimes: [] });
					}
				}),
			);

			it.live("bats with no libraries needs no HOME, even beside an install and Biome", () =>
				Effect.gen(function* () {
					for (const environment of [{}, { HOME: "" }, { HOME: "relative/home" }]) {
						const { exit, calls } = yield* setUp(withBats(batsAlone, { biome: true }), {
							managerScript: installScript,
							environment,
						});
						assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
						assert.deepStrictEqual(toolNames(calls), ["node", "bats"]);
					}
				}),
			);
		});

		it.live("a plan with no tools asks the installer for no file and reports no tools", () =>
			Effect.gen(function* () {
				const { exit, fileCalls } = yield* setUp(new PlanSetup({ runtimes: [node] }));
				assert.isTrue(Exit.isSuccess(exit));
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(fileCalls, []);
				assert.isFalse("tools" in exit.value.report);
			}),
		);

		it.live("a tool failing after a good install fails the tools component, with everything before it reported", () =>
			Effect.gen(function* () {
				const { exit } = yield* setUp(full, {
					managerScript: managerWithInstallScript("12.10.1", recordsEnvironment),
					toolFailing: toolFailure,
				});
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "tools");
				assert.strictEqual(
					error.message,
					'Cannot install biome 2.3.14 on linux x64: the installer failed (downloadFailed: "https://example.test/tool").',
				);
				assert.deepStrictEqual(error.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1", verified: false },
					install: { mode: "frozen", ignoreScripts: true, cache: "off" },
				});
				assert.isFalse("tools" in error.report);
			}),
		);

		it.live("a tool that reports another version fails the phase the same way", () =>
			Effect.gen(function* () {
				const { exit } = yield* setUp(new PlanSetup({ tools }), { toolScript: biomeVersionScript("2.3.13") });
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "tools");
				assert.include(error.message, "reported version 2.3.13");
				assert.deepStrictEqual(error.report, { runtimes: [] });
			}),
		);

		it.live("a failing install stops the phase before the tool is asked for", () =>
			Effect.gen(function* () {
				const { exit, fileCalls } = yield* setUp(full, {
					managerScript: managerWithInstallScript("12.10.1", "exit 1"),
				});
				assert.strictEqual(stepErrorOf(exit).cause.component, "install");
				assert.deepStrictEqual(fileCalls, []);
			}),
		);

		it.live("the tool is probed in the environment the context carries", () =>
			Effect.gen(function* () {
				const needsKept = `#!/bin/sh\nif [ "$KEPT" != "yes" ]; then printf 'Version: 0.0.0\\n'; exit 0; fi\nprintf 'Version: 2.3.14\\n'\n`;
				const { exit } = yield* setUp(new PlanSetup({ tools }), {
					toolScript: needsKept,
					environment: { KEPT: "yes" },
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
			}),
		);
	});

	describe("a build tool in the list", () => {
		const SIDE = "/usr/bin:/bin";
		/** A build tool that writes `f` into its prefix and checks it, with `fields` laid over it. */
		const buildOf = (name: string, fields: Partial<ConstructorParameters<typeof SetupBuild>[0]> = {}) =>
			new SetupBuild({
				kind: "build",
				name,
				version: "1",
				build: 'printf x > "$SILK_TOOL_PREFIX/f"',
				check: 'test -f "$SILK_TOOL_PREFIX/f"',
				...fields,
			});
		const biomeAt = new SetupBiomeVersion({ kind: "biome", version: "2.3.14" });
		const batsAlone = new SetupBats({ kind: "bats", version: "1.14.0" });
		const actionlint = new SetupDownload({
			kind: "download",
			name: "actionlint",
			version: "1.7.9",
			format: "tar",
			url: "https://example.test/actionlint.tar.gz",
			binary: "actionlint",
		});
		const prefixIn = (toolCache: string, name: string) => `${toolCache}/silk-build/${name}/1/x64`;
		/** An environment the commands have a `PATH` in: a build's `bash` is found on it. */
		const base = { PATH: SIDE };

		it.live("a plan with only a build tool sets up nothing else and answers its directories and variables", () =>
			Effect.gen(function* () {
				const kcov = buildOf("kcov", {
					path: ["bin"],
					env: { KCOV_PATH: { path: "bin/kcov" }, MODE: { value: "fast" } },
				});
				const { exit, calls, fileCalls, managerCalls, toolCache } = yield* setUp(new PlanSetup({ tools: [kcov] }), {
					withToolCache: true,
					environment: base,
				});
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(calls, []);
				assert.deepStrictEqual(fileCalls, []);
				assert.deepStrictEqual(managerCalls, []);
				const prefix = prefixIn(toolCache, "kcov");
				assert.deepStrictEqual(exit.value.pathPrepends, [`${prefix}/bin`]);
				assert.deepStrictEqual(exit.value.environment, { KCOV_PATH: `${prefix}/bin/kcov`, MODE: "fast" });
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [],
					tools: [{ kind: "build", name: "kcov", version: "1", origin: "build", cache: "off" }],
				});
			}),
		);

		it.live(
			"goes where the list puts it among all four kinds: PATH, the report and the installers' order follow it",
			() =>
				Effect.gen(function* () {
					const first = buildOf("first", { path: ["bin", "sbin"] });
					const last = buildOf("last", { path: ["cargo/bin"] });
					const { exit, order, stagedTool, stagedBats, stagedDownloads, toolCache } = yield* setUp(
						new PlanSetup({ tools: [first, biomeAt, actionlint, batsAlone, last] }),
						{ withToolCache: true, environment: base },
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					// A build is no call of the kit's installer; the other three are asked in the list's order.
					assert.deepStrictEqual(order, ["biome", "silk-tool-actionlint", "bats"]);
					assert.deepStrictEqual(exit.value.pathPrepends, [
						`${prefixIn(toolCache, "first")}/bin`,
						`${prefixIn(toolCache, "first")}/sbin`,
						stagedTool.binDir,
						binDirOf(stagedDownloads, "silk-tool-actionlint"),
						stagedBats.binDir,
						`${prefixIn(toolCache, "last")}/cargo/bin`,
					]);
					assert.deepStrictEqual(exit.value.report.tools, [
						{ kind: "build", name: "first", version: "1", origin: "build", cache: "off" },
						{ kind: "biome", version: "2.3.14", source: "plan" },
						{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
						{ kind: "bats", version: "1.14.0", libraries: {} },
						{ kind: "build", name: "last", version: "1", origin: "build", cache: "off" },
					]);
				}),
		);

		it.live(
			"a later tool's variable wins over an earlier one's, BATS's included, and each is the one the list says",
			() =>
				Effect.gen(function* () {
					const earlier = buildOf("earlier", { env: { SHARED: { value: "earlier" }, ONLY_EARLIER: { value: "1" } } });
					const later = buildOf("later", { env: { SHARED: { value: "later" } } });
					const overBats = buildOf("overbats", { env: { BATS_PATH: { value: "/mine/bats" } } });
					const twoBuilds = yield* setUp(new PlanSetup({ tools: [earlier, later] }), {
						withToolCache: true,
						environment: base,
					});
					assert.isTrue(Exit.isSuccess(twoBuilds.exit));
					if (Exit.isSuccess(twoBuilds.exit)) {
						assert.deepStrictEqual(twoBuilds.exit.value.environment, { SHARED: "later", ONLY_EARLIER: "1" });
					}
					const reversed = yield* setUp(new PlanSetup({ tools: [later, earlier] }), {
						withToolCache: true,
						environment: base,
					});
					assert.isTrue(Exit.isSuccess(reversed.exit));
					if (Exit.isSuccess(reversed.exit)) {
						assert.strictEqual(reversed.exit.value.environment.SHARED, "earlier");
					}
					// BATS's variable is overridden by a build listed after it, and wins over one listed before it.
					const after = yield* setUp(new PlanSetup({ tools: [batsAlone, overBats] }), {
						withToolCache: true,
						environment: base,
					});
					assert.isTrue(Exit.isSuccess(after.exit));
					if (Exit.isSuccess(after.exit)) assert.strictEqual(after.exit.value.environment.BATS_PATH, "/mine/bats");
					const before = yield* setUp(new PlanSetup({ tools: [overBats, batsAlone] }), {
						withToolCache: true,
						environment: base,
					});
					assert.isTrue(Exit.isSuccess(before.exit));
					if (Exit.isSuccess(before.exit)) {
						assert.strictEqual(before.exit.value.environment.BATS_PATH, `${before.stagedBats.binDir}/bats`);
					}
				}),
		);

		it.live("a second build tool failing leaves the first and the tools before it in the report", () =>
			Effect.gen(function* () {
				const second = buildOf("second", { build: "exit 3" });
				const third = buildOf("third", {
					build: 'touch "$SIDE_FILE"',
					env: { SIDE_FILE: { value: "/nonexistent/never" } },
				});
				const { exit, toolCache } = yield* setUp(new PlanSetup({ tools: [biomeAt, buildOf("first"), second, third] }), {
					withToolCache: true,
					environment: base,
				});
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "tools");
				assert.strictEqual(error.message, "Building second 1 failed: its build command exited with exit code 3.");
				assert.deepStrictEqual(error.report, {
					runtimes: [],
					tools: [
						{ kind: "biome", version: "2.3.14", source: "plan" },
						{ kind: "build", name: "first", version: "1", origin: "build", cache: "off" },
					],
				});
				// The third was never started: its directory was not made.
				assert.isFalse(existsSync(prefixIn(toolCache, "third")));
			}),
		);

		it.live("a build failing leaves the runtimes, the manager and the install in the report", () =>
			Effect.gen(function* () {
				const setup = new PlanSetup({
					runtimes: [node],
					packageManager: new SetupPackageManager({ name: "pnpm", version: "12.10.1" }),
					install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
					tools: [buildOf("broken", { check: "exit 1" })],
				});
				const { exit } = yield* setUp(setup, {
					withToolCache: true,
					environment: base,
					managerScript: managerWithInstallScript("12.10.1", ""),
				});
				const error = stepErrorOf(exit);
				assert.strictEqual(error.cause.component, "tools");
				assert.deepStrictEqual(error.report, {
					runtimes: [{ name: "node", version: "22.11.0" }],
					packageManager: { name: "pnpm", version: "12.10.1", verified: false },
					install: { mode: "frozen", ignoreScripts: true, cache: "off" },
				});
			}),
		);

		describe("an unusable RUNNER_TOOL_CACHE", () => {
			const withRuntime = (tools: ReadonlyArray<SetupTool>) => new PlanSetup({ runtimes: [node], tools });

			for (const [label, environment] of [
				["unset", {}],
				["empty", { RUNNER_TOOL_CACHE: "" }],
				["relative", { RUNNER_TOOL_CACHE: "toolcache" }],
			] as const) {
				it.live(`${label} fails before the first runtime is installed, with nothing finished`, () =>
					Effect.gen(function* () {
						const { exit, calls, fileCalls, order } = yield* setUp(withRuntime([buildOf("kcov")]), {
							environment: { ...base, ...environment },
						});
						const error = stepErrorOf(exit);
						assert.strictEqual(error.cause.component, "tools");
						assert.include(error.message, "RUNNER_TOOL_CACHE");
						assert.deepStrictEqual(error.report, { runtimes: [] });
						assert.deepStrictEqual(order, []);
						assert.deepStrictEqual(calls, []);
						assert.deepStrictEqual(fileCalls, []);
					}),
				);
			}

			it.live("is no failure for a plan with no build tool", () =>
				Effect.gen(function* () {
					const { exit } = yield* setUp(withRuntime([biomeAt, actionlint]), {
						environment: { ...base, RUNNER_TOOL_CACHE: "relative" },
					});
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				}),
			);

			it.live("is the third and last early check: BATS's HOME and Biome's detection are settled first", () =>
				Effect.gen(function* () {
					const libraries = new SetupBats({
						kind: "bats",
						version: "1.14.0",
						libraries: new SetupBatsLibraries({ "bats-support": "0.3.0" }),
					});
					// HOME is unset and the tool cache is unusable: HOME's message, whatever the order of the list.
					for (const tools of [
						[buildOf("kcov"), libraries],
						[libraries, buildOf("kcov")],
					]) {
						const { exit } = yield* setUp(new PlanSetup({ tools }), { environment: base });
						assert.notInclude(stepErrorOf(exit).message, "RUNNER_TOOL_CACHE");
						assert.include(stepErrorOf(exit).message, "HOME");
					}
					// Biome has no configuration to read in the empty workspace: its message, not the tool cache's.
					const detected = new SetupBiomeConfig({ kind: "biome", source: "config" });
					for (const tools of [
						[buildOf("kcov"), detected],
						[detected, buildOf("kcov")],
					]) {
						const { exit } = yield* setUp(new PlanSetup({ tools }), { environment: base });
						assert.notInclude(stepErrorOf(exit).message, "RUNNER_TOOL_CACHE");
					}
				}),
			);
		});

		it.live(
			"each build's children see nothing setup installed, none of the store or BATS variables and nothing of another tool",
			() =>
				Effect.gen(function* () {
					const pnpm = new SetupPackageManager({ name: "pnpm", version: "12.10.1" });
					const record = (name: string) =>
						buildOf(name, {
							path: ["bin"],
							build: 'env > "$SIDE/env-$SILK_NAME"; printf x > "$SILK_TOOL_PREFIX/f"',
							env: { SILK_NAME: { value: name }, [`${name.toUpperCase()}_VAR`]: { value: "mine" } },
						});
					// `SIDE` is the action's own environment, so every child has it.
					const side = yield* Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem;
						return yield* fs.makeTempDirectory({ prefix: "silk-setup-side-" });
					}).pipe(Effect.provide(NodeServices.layer));
					const setup = new PlanSetup({
						runtimes: [node],
						packageManager: pnpm,
						install: new SetupInstall({ mode: "frozen", ignoreScripts: true }),
						tools: [biomeAt, actionlint, batsAlone, record("alpha"), record("beta")],
					});
					const { exit, staged, stagedManager, stagedTool, stagedBats, stagedDownloads, toolCache } = yield* setUp(
						setup,
						{
							withToolCache: true,
							environment: { ...base, SIDE: side, HOME: "/home/runner" },
							managerScript: managerWithInstallScript("12.10.1", ""),
							cache: new PlanCache({ write: "deps", read: [] }),
							restore: () => ({
								outcome: "exact",
								state: Option.none(),
								matched: Option.none(),
								problem: Option.none(),
							}),
						},
					);
					assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
					if (!Exit.isSuccess(exit)) return;
					// The control: the phase did hand the operations the store and BATS variables, so their absence below means something.
					assert.property(exit.value.environment, "BATS_PATH");
					assert.property(exit.value.environment, "PNPM_CONFIG_STORE_DIR");
					const lines = (name: string) => {
						const text = readFileSync(`${side}/env-${name}`, "utf8");
						return new Map(
							text
								.split("\n")
								.filter((line) => line.includes("="))
								.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
						);
					};
					const alpha = lines("alpha");
					const beta = lines("beta");
					// The tool's own directory in front of the runner's PATH as the action got it, and nothing setup added.
					assert.strictEqual(alpha.get("PATH"), `${prefixIn(toolCache, "alpha")}/bin:${SIDE}`);
					assert.strictEqual(beta.get("PATH"), `${prefixIn(toolCache, "beta")}/bin:${SIDE}`);
					const installedDirectories = [
						binDirOf(staged, "node"),
						stagedManager.binDir,
						stagedTool.binDir,
						binDirOf(stagedDownloads, "silk-tool-actionlint"),
						stagedBats.binDir,
					];
					for (const env of [alpha, beta]) {
						for (const directory of installedDirectories) assert.notInclude(env.get("PATH") ?? "", directory);
						for (const name of env.keys()) {
							assert.notMatch(name, /^(BATS_|pnpm_config_|PNPM_CONFIG_|NPM_CONFIG_)/u, `${name} reached a build`);
						}
					}
					// The tool's own, and not another's.
					assert.strictEqual(alpha.get("ALPHA_VAR"), "mine");
					assert.strictEqual(alpha.get("SILK_TOOL_PREFIX"), prefixIn(toolCache, "alpha"));
					assert.isFalse(alpha.has("BETA_VAR"));
					assert.strictEqual(beta.get("SILK_TOOL_PREFIX"), prefixIn(toolCache, "beta"));
					assert.isFalse(beta.has("ALPHA_VAR"), "the second tool saw the first's variable");
					assert.notInclude(beta.get("PATH") ?? "", prefixIn(toolCache, "alpha"));
					// SILK_TOOL_PREFIX is for the tool's own commands, not for the operations.
					assert.notProperty(exit.value.environment, "SILK_TOOL_PREFIX");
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
		["an unsupported arch", { RUNNER_ARCH: "S390X" }, "Linux", '"S390X"'],
		["an unsupported OS", { RUNNER_ARCH: "X64" }, "Windows", '"Windows"'],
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
	it("puts the package manager first, then each runtime in the order given, then each tool", () => {
		assert.deepStrictEqual(pathPrependsOf({ packageManager: "/pm", runtimes: ["/node", "/bun"], tools: ["/biome"] }), [
			"/pm",
			"/node",
			"/bun",
			"/biome",
		]);
	});

	it("is the runtimes alone when there is no package manager", () => {
		assert.deepStrictEqual(pathPrependsOf({ runtimes: ["/node", "/bun"], tools: [] }), ["/node", "/bun"]);
		assert.deepStrictEqual(pathPrependsOf({ runtimes: [], tools: [] }), []);
	});
});
