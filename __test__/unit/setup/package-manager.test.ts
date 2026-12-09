import { tmpdir } from "node:os";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AmbientPackageManager, PackageManagerInstaller, PackageManagerInstallerError } from "@effected/github-actions";
import { Cause, Duration, Effect, Exit, FileSystem, Option } from "effect";
import { SetupPackageManager } from "../../../src/contract/setup.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { installPackageManager } from "../../../src/setup/package-manager.js";
import type { InstalledRuntime } from "../../../src/setup/runtimes.js";
import type { InstallCall } from "../../utils/package-manager.js";
import { managerVersionScript, recordingManagerInstaller, stageManager } from "../../utils/package-manager.js";
import { stageRuntime, versionScript } from "../../utils/runtimes.js";

const LINUX: Host = { platform: "linux", arch: "x64" };

/** A directory that exists, for a probe that does not care where it runs. */
const CWD = tmpdir();

const HEX = "a".repeat(128);
const INTEGRITY = `sha512.${HEX}`;

const node: InstalledRuntime = { name: "node", version: "26.14.0", binDir: "/cache/node/bin" };

const managerOf = (name: "npm" | "pnpm" | "bun", version: string, integrity?: string) =>
	new SetupPackageManager({ name, version, ...(integrity === undefined ? {} : { integrity }) });

/** The error an install failed with; fails the test when it did not fail with a package manager `SetupError`. */
const setupErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupError => {
	assert.isTrue(Exit.isFailure(exit), "expected the install to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupError);
	if (!(error instanceof SetupError)) throw new Error("unreachable");
	assert.strictEqual(error.component, "packageManager");
	return error;
};

/** Runs `installPackageManager` over a staged manager whose script is `script` (default: prints the pinned version). */
const install = (
	manager: SetupPackageManager,
	runtimes: ReadonlyArray<InstalledRuntime>,
	options: {
		readonly script?: string;
		readonly environment?: Readonly<Record<string, string>>;
		readonly failWith?: PackageManagerInstallerError;
	} = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const staged = yield* stageManager(
				manager.name === "bun" ? "pnpm" : manager.name,
				options.script ?? managerVersionScript(manager.version),
			);
			const calls: Array<InstallCall> = [];
			const exit = yield* Effect.exit(
				installPackageManager(manager, runtimes, LINUX, options.environment ?? {}, CWD).pipe(
					Effect.provide(recordingManagerInstaller(calls, () => options.failWith ?? staged)),
				),
			);
			return { exit, calls, staged };
		}),
	).pipe(Effect.provide(NodeServices.layer));

describe("installPackageManager: what the kit is asked for", () => {
	for (const name of ["npm", "pnpm"] as const) {
		it.live(`${name} without an integrity: the bare pin, never the ambient copy`, () =>
			Effect.gen(function* () {
				const { exit, calls, staged } = yield* install(managerOf(name, "12.10.1"), [node]);
				assert.deepStrictEqual(calls, [{ pin: `${name}@12.10.1`, options: { allowAmbient: false } }]);
				assert.deepStrictEqual(exit, Exit.succeed({ name, version: "12.10.1", binDir: Option.some(staged.binDir) }));
			}),
		);
	}

	it.live("an integrity goes in the pin, so the kit verifies it, and requireIntegrity is not asked for", () =>
		Effect.gen(function* () {
			const { calls } = yield* install(managerOf("pnpm", "12.10.1", INTEGRITY), [node]);
			assert.deepStrictEqual(calls, [{ pin: `pnpm@12.10.1+${INTEGRITY}`, options: { allowAmbient: false } }]);
			assert.isFalse("requireIntegrity" in (calls[0]?.options ?? {}));
		}),
	);

	it.live("a version the pin grammar refuses fails before the kit is asked", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* install(managerOf("pnpm", "01.2.3"), [node]);
			const error = setupErrorOf(exit);
			assert.deepStrictEqual(calls, []);
			assert.include(error.message, "pnpm 01.2.3");
		}),
	);
});

describe("installPackageManager: the kit fails", () => {
	for (const reason of [
		"downloadFailed",
		"extractFailed",
		"integrityMismatch",
		"integrityMissing",
		"unsupportedPlatform",
		"layoutUnexpected",
		"cacheFailed",
	] as const) {
		it.live(`${reason}: a SetupError naming the manager, the version and the reason, and nothing the kit holds`, () =>
			Effect.gen(function* () {
				const failWith = new PackageManagerInstallerError({
					reason,
					name: "pnpm",
					version: "12.10.1",
					subject: "https://registry.example.test/pnpm/-/pnpm-12.10.1.tgz SUBJECT-TEXT",
					expected: "sha512.EXPECTED-TEXT",
					actual: "sha512.ACTUAL-TEXT",
					cause: new Error("CAUSE-TEXT"),
				});
				const { exit } = yield* install(managerOf("pnpm", "12.10.1", INTEGRITY), [node], { failWith });
				const error = setupErrorOf(exit);
				assert.include(error.message, "pnpm 12.10.1");
				assert.include(error.message, reason);
				for (const hidden of ["SUBJECT-TEXT", "registry.example.test", "EXPECTED-TEXT", "ACTUAL-TEXT", "CAUSE-TEXT"]) {
					assert.notInclude(error.message, hidden);
				}
			}),
		);
	}

	// The three shapes the kit really raises `integrityMismatch` in (`PackageManagerInstaller.js`): the
	// wrapper tarball against the pin (`expected` is the pin's own integrity, `actual` what was measured),
	// pnpm 12's native binary against the registry's record (`expected` is the registry's digest, the
	// plan's integrity or none at all), and the could-not-verify arm (a packument that cannot be read or
	// lists no usable SRI, a failed hash): no `expected` and no `actual`.
	describe("an integrity mismatch says which integrity it is about", () => {
		const REGISTRY = `sha512.${"d".repeat(128)}`;
		const MEASURED = `sha512.${"e".repeat(128)}`;
		const mismatch = (fields: { readonly expected?: string; readonly actual?: string }) =>
			new PackageManagerInstallerError({
				reason: "integrityMismatch",
				name: "pnpm",
				version: "12.10.1",
				subject: "https://registry.example.test/x.tgz SUBJECT-TEXT",
				...fields,
			});
		const said = (manager: SetupPackageManager, failWith: PackageManagerInstallerError) =>
			Effect.gen(function* () {
				const error = setupErrorOf((yield* install(manager, [node], { failWith })).exit);
				for (const hidden of [INTEGRITY, REGISTRY, MEASURED, "SUBJECT-TEXT", "registry.example.test"]) {
					assert.notInclude(error.message, hidden);
				}
				return error.message;
			});

		it.live("the download does not match the integrity the plan gave", () =>
			Effect.gen(function* () {
				const message = yield* said(
					managerOf("pnpm", "12.10.1", INTEGRITY),
					mismatch({ expected: INTEGRITY, actual: MEASURED }),
				);
				assert.include(message, "does not match the integrity the plan gave");
			}),
		);

		it.live("a digest the plan did not give did not match: the registry's record, with a plan integrity present", () =>
			Effect.gen(function* () {
				const message = yield* said(
					managerOf("pnpm", "12.10.1", INTEGRITY),
					mismatch({ expected: REGISTRY, actual: MEASURED }),
				);
				assert.include(message, "the registry published");
				assert.notInclude(message, "plan gave");
			}),
		);

		it.live("a digest the plan did not give did not match: the registry's record, with no plan integrity", () =>
			Effect.gen(function* () {
				const message = yield* said(managerOf("pnpm", "12.10.1"), mismatch({ expected: REGISTRY, actual: MEASURED }));
				assert.include(message, "the registry published");
				assert.notInclude(message, "plan gave");
			}),
		);

		it.live("the download could not be verified: no digests at all", () =>
			Effect.gen(function* () {
				const withPlan = yield* said(managerOf("pnpm", "12.10.1", INTEGRITY), mismatch({}));
				const without = yield* said(managerOf("pnpm", "12.10.1"), mismatch({}));
				for (const message of [withPlan, without]) {
					assert.include(message, "could not be verified");
					assert.notInclude(message, "plan gave");
					assert.notInclude(message, "the registry published");
				}
			}),
		);

		it.live("another reason never says any of it", () =>
			Effect.gen(function* () {
				const other = new PackageManagerInstallerError({ reason: "downloadFailed", name: "pnpm", version: "12.10.1" });
				const message = yield* said(managerOf("pnpm", "12.10.1", INTEGRITY), other);
				for (const phrase of ["plan gave", "the registry published", "could not be verified"]) {
					assert.notInclude(message, phrase);
				}
			}),
		);
	});

	it.live("the runner's own copy is refused: the plan asked for one that is installed, not whatever is there", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const ambient = PackageManagerInstaller.layerTest({
					install: () =>
						Effect.succeed(
							AmbientPackageManager.make({ name: "npm", version: "11.0.0", bins: { npm: "npm", npx: "npx" } }),
						),
				});
				const exit = yield* Effect.exit(
					installPackageManager(managerOf("npm", "11.0.0"), [node], LINUX, {}, CWD).pipe(Effect.provide(ambient)),
				);
				const error = setupErrorOf(exit);
				assert.include(error.message, "npm 11.0.0");
				assert.include(error.message, "runner's own");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installPackageManager: bun", () => {
	const bunRuntime: InstalledRuntime = { name: "bun", version: "1.4.5", binDir: "/cache/bun" };
	/** An installer that dies if it is asked for anything: bun is the runtime, there is nothing to install. */
	const never = PackageManagerInstaller.layerTest();

	const run = (manager: SetupPackageManager, runtimes: ReadonlyArray<InstalledRuntime>) =>
		Effect.exit(installPackageManager(manager, runtimes, LINUX, {}, CWD).pipe(Effect.provide(never))).pipe(
			Effect.provide(NodeServices.layer),
		);

	it.live("is the bun runtime at the same version: nothing is installed and there is no directory of its own", () =>
		Effect.gen(function* () {
			const exit = yield* run(managerOf("bun", "1.4.5"), [node, bunRuntime]);
			assert.deepStrictEqual(exit, Exit.succeed({ name: "bun", version: "1.4.5", binDir: Option.none() }));
		}),
	);

	it.live("without a bun runtime fails, naming the version it needed", () =>
		Effect.gen(function* () {
			const error = setupErrorOf(yield* run(managerOf("bun", "1.4.5"), [node]));
			assert.include(error.message, "bun 1.4.5");
			assert.include(error.message, "no bun runtime");
		}),
	);

	it.live("with a bun runtime at another version fails, naming both versions", () =>
		Effect.gen(function* () {
			const error = setupErrorOf(yield* run(managerOf("bun", "1.4.5"), [{ ...bunRuntime, version: "1.4.4" }]));
			assert.include(error.message, "1.4.5");
			assert.include(error.message, "1.4.4");
		}),
	);
});

describe("installPackageManager: the installed manager must say it is the version asked for", () => {
	const fails = (script: string) =>
		Effect.gen(function* () {
			const { exit } = yield* install(managerOf("pnpm", "12.10.1"), [node], { script });
			return setupErrorOf(exit);
		});

	it.live("another version is refused, naming both", () =>
		Effect.gen(function* () {
			const error = yield* fails(managerVersionScript("12.10.0"));
			assert.include(error.message, "The installed pnpm 12.10.1");
			assert.include(error.message, "12.10.0");
		}),
	);

	it.live("text that is not an exact version is refused without being echoed", () =>
		Effect.gen(function* () {
			const error = yield* fails("#!/bin/sh\nprintf '%s\\n' '12.10.1 ::error::HOSTILE'\n");
			assert.include(error.message, "could not be read");
			assert.notInclude(error.message, "HOSTILE");
		}),
	);

	it.live("a version followed by more lines is refused", () =>
		Effect.gen(function* () {
			const error = yield* fails("#!/bin/sh\nprintf '%s\\n' '12.10.1' 'more'\n");
			assert.include(error.message, "could not be read");
		}),
	);

	it.live("a manager that exits non-zero is refused, with its exit code", () =>
		Effect.gen(function* () {
			const error = yield* fails("#!/bin/sh\nexit 7\n");
			assert.include(error.message, "exit code 7");
		}),
	);

	it.live("a manager that is not where the kit said is refused as one that could not be run", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					installPackageManager(managerOf("pnpm", "12.10.1"), [node], LINUX, {}, CWD).pipe(
						Effect.provide(recordingManagerInstaller([], () => ({ directory: "/nowhere", binDir: "/nowhere/.bin" }))),
					),
				);
				assert.include(setupErrorOf(exit).message, "could not be run");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("one that never answers is given up on, with the limit in the message", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageManager("pnpm", "#!/bin/sh\nwhile :; do :; done\n");
				const exit = yield* Effect.exit(
					installPackageManager(managerOf("pnpm", "12.10.1"), [node], LINUX, {}, CWD, {
						timeout: Duration.millis(300),
						killGrace: Duration.millis(200),
					}).pipe(Effect.provide(recordingManagerInstaller([], () => staged))),
				);
				assert.include(setupErrorOf(exit).message, "did not answer");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);
});

describe("installPackageManager: the environment the manager runs in", () => {
	/** A script that prints the pinned version only when `check` (shell, over the child's environment) holds. */
	const onlyIf = (check: string) =>
		`#!/bin/sh\nif ${check}; then printf '%s\\n' '12.10.1'; else printf '%s\\n' '0.0.0'; fi\n`;

	it.live("the runtimes' directories come first on PATH and the action's own PATH after them", () =>
		Effect.gen(function* () {
			const withNode = yield* Effect.scoped(
				Effect.gen(function* () {
					const staged = yield* stageRuntime("node", versionScript("node", "26.14.0"));
					const runtime: InstalledRuntime = { name: "node", version: "26.14.0", binDir: staged.binDir };
					const check = `[ "$PATH" = '${staged.binDir}:/ambient/bin' ] && [ "$(node --version)" = 'v26.14.0' ]`;
					return yield* install(managerOf("pnpm", "12.10.1"), [runtime], {
						script: onlyIf(check),
						environment: { PATH: "/ambient/bin" },
					});
				}),
			).pipe(Effect.provide(NodeServices.layer));
			assert.isTrue(Exit.isSuccess(withNode.exit));
		}),
	);

	it.live("control: without the runtime's directory the same script is refused", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(managerOf("pnpm", "12.10.1"), [], {
				script: onlyIf(`[ "$(node --version)" = 'v26.14.0' ]`),
			});
			assert.include(setupErrorOf(exit).message, "0.0.0");
		}),
	);

	it.live("the action's inputs, state, credentials and runner files are withheld, an ordinary variable is kept", () =>
		Effect.gen(function* () {
			const environment = {
				INPUT_TOKEN: "t",
				STATE_X: "1",
				GITHUB_OUTPUT: "/o",
				GITHUB_ENV: "/e",
				GITHUB_PATH: "/p",
				GITHUB_STATE: "/s",
				GITHUB_STEP_SUMMARY: "/m",
				ORDINARY: "kept",
			};
			const gone = [
				"INPUT_TOKEN",
				"STATE_X",
				"GITHUB_OUTPUT",
				"GITHUB_ENV",
				"GITHUB_PATH",
				"GITHUB_STATE",
				"GITHUB_STEP_SUMMARY",
			]
				.map((name) => `[ -z "\${${name}+set}" ]`)
				.join(" && ");
			const { exit } = yield* install(managerOf("pnpm", "12.10.1"), [node], {
				script: onlyIf(`${gone} && [ "$ORDINARY" = kept ]`),
				environment,
			});
			assert.isTrue(Exit.isSuccess(exit));
		}),
	);

	it.live("the manager runs in the directory it is given, not the action's own", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "silk-manager-cwd-" }));
				const script = onlyIf(`[ "$(pwd -P)" = '${directory}' ]`);
				const staged = yield* stageManager("pnpm", script);
				const run = (cwd: string) =>
					Effect.exit(
						installPackageManager(managerOf("pnpm", "12.10.1"), [node], LINUX, {}, cwd).pipe(
							Effect.provide(recordingManagerInstaller([], () => staged)),
						),
					);
				assert.isTrue(Exit.isSuccess(yield* run(directory)));
				// Control: anywhere else the same script answers another version.
				assert.include(setupErrorOf(yield* run(CWD)).message, "0.0.0");
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("control: the check fails when a withheld variable is present (the script can tell)", () =>
		Effect.gen(function* () {
			const { exit } = yield* install(managerOf("pnpm", "12.10.1"), [node], {
				script: onlyIf(`[ -z "\${HOME+set}" ] && [ "$ORDINARY" = kept ]`),
				environment: { HOME: "/home/x", ORDINARY: "kept" },
			});
			assert.include(setupErrorOf(exit).message, "0.0.0");
		}),
	);
});
