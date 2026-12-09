/**
 * Installing the plan's package manager: build the pin, have the kit install
 * it into the runner's tool cache, and prove the binary reports the version
 * asked for.
 *
 * @remarks
 * `npm` and `pnpm` go through the kit's `PackageManagerInstaller` and are
 * never the runner's own copy (`allowAmbient: false`: the plan's `node` runtime
 * is installed in this run, and the runner's npm may not be the one that would
 * run once it is first on `PATH`). The pin is one string,
 * `<name>@<version>` and `+<integrity>` when the plan gave one, so the kit
 * verifies what it downloaded against that integrity and fails closed
 * (`integrityMismatch`). The plan's integrity is optional by an owner decision:
 * `requireIntegrity` is not asked for, and without one the kit proceeds with a
 * logged warning and the version alone pins the download. The kit's own install
 * spawns nothing (it downloads, unpacks and writes shims), so it needs no
 * `node` of its own; the installed manager's shims need one at run time.
 *
 * `bun` is both a runtime and a package manager, so nothing is installed for
 * it: the `bun` runtime at the same version must already have been installed
 * (the plan's decoder refuses a plan that says otherwise; the check here is the
 * invariant, for a caller that did not decode). It has no directory of its own.
 *
 * After the kit answers, `<binDir>/<name> --version` runs by absolute path
 * through the shared probe (`setup/probe.ts`) with the installed runtimes'
 * directories in front of its `PATH`, and the version it reports must be the
 * one asked for. The kit answers a tool-cache hit without verifying it again,
 * so this is the one check on what a cache hands over.
 *
 * **What a failure says.** Every message is fixed text plus the plan's name
 * and version and the kit's `reason` literal. It never carries the kit's
 * `subject` (a URL or a path), `expected`, `actual` or `cause`, or a child's
 * output. An `integrityMismatch` says so in words, because it is the one a bot
 * author has to act on.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/package-manager
 */

import type { PackageManagerInstallerError } from "@effected/github-actions";
import { PackageManagerInstaller } from "@effected/github-actions";
import { PackageManagerPin } from "@effected/npm";
import { Effect, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { PackageManagerName, SetupPackageManager } from "../contract/setup.js";
import { EXACT_VERSION } from "../contract/setup.js";
import { SetupError } from "./error.js";
import type { Host } from "./host.js";
import type { ProbeLimits } from "./probe.js";
import { DEFAULT_PROBE_LIMITS, linesOf, probeFailure, probeVersion } from "./probe.js";
import type { InstalledRuntime } from "./runtimes.js";

/** A package manager that was installed, and where its executables are. */
export interface InstalledPackageManager {
	readonly name: PackageManagerName;
	readonly version: string;
	/**
	 * The directory whose executables belong on `PATH`, in front of the runtimes'.
	 * `None` for `bun`, whose executable is the runtime's own.
	 */
	readonly binDir: Option.Option<string>;
}

/** The manager's name and exact version, as the messages name it. */
const named = (manager: SetupPackageManager): string => `${manager.name} ${manager.version}`;

/** A failed install, as the setup phase reports it. */
const failed = (message: string): SetupError => new SetupError({ component: "packageManager", message });

/** The pin the kit is asked for: `<name>@<version>`, then `+<integrity>` when the plan gave one. */
const pinOf = (manager: SetupPackageManager): Result.Result<PackageManagerPin, SetupError> =>
	Result.mapError(
		PackageManagerPin.parseResult(
			`${manager.name}@${manager.version}${manager.integrity === undefined ? "" : `+${manager.integrity}`}`,
		),
		() => failed(`Cannot install ${named(manager)}: the version is not a valid package manager pin.`),
	);

/**
 * Why the kit could not install the manager: its `reason`, in words where the
 * plan's author has to act on it.
 */
const refused = (manager: SetupPackageManager, error: PackageManagerInstallerError): SetupError =>
	failed(
		error.reason === "integrityMismatch"
			? `Cannot install ${named(manager)}: the downloaded package manager does not match the integrity the plan gave (${error.reason}).`
			: `Cannot install ${named(manager)}: the installer failed (${error.reason}).`,
	);

/** The version a manager's `--version` states: one line, an exact version and nothing else. */
const reportedVersion = (text: string): Option.Option<string> => {
	const lines = linesOf(text);
	const first = lines[0] ?? "";
	return lines.length === 1 && EXACT_VERSION.test(first) ? Option.some(first) : Option.none();
};

/**
 * Asks the installed binary its version, and fails unless it is the one the
 * plan asked for.
 */
const verifyVersion = (
	manager: SetupPackageManager,
	host: Host,
	file: string,
	environment: Readonly<Record<string, string>>,
	pathPrepends: ReadonlyArray<string>,
	limits: ProbeLimits,
): Effect.Effect<void, SetupError, ChildProcessSpawner.ChildProcessSpawner> =>
	Effect.gen(function* () {
		const outcome = yield* probeVersion(file, { host, environment, pathPrepends, limits });
		const subject = `The installed ${named(manager)}`;
		const problem = probeFailure(subject, limits, outcome);
		if (Option.isSome(problem)) {
			return yield* Effect.fail(failed(problem.value));
		}
		if (outcome._tag !== "Reported") {
			return;
		}
		const reported = reportedVersion(outcome.text);
		if (Option.isNone(reported)) {
			return yield* Effect.fail(failed(`${subject} reported a version that could not be read.`));
		}
		if (reported.value !== manager.version) {
			return yield* Effect.fail(
				failed(`${subject} reported version ${reported.value}, not the ${manager.version} that was asked for.`),
			);
		}
	});

/** `bun` as a package manager: the runtime at the same version, which is already installed, or a failure. */
const bunFromRuntime = (
	manager: SetupPackageManager,
	runtimes: ReadonlyArray<InstalledRuntime>,
): Effect.Effect<InstalledPackageManager, SetupError> => {
	const runtime = runtimes.find((candidate) => candidate.name === "bun");
	const subject = `Cannot set up the package manager ${named(manager)}`;
	if (runtime === undefined) {
		return Effect.fail(
			failed(`${subject}: no bun runtime was installed, and it needs the bun runtime at the same version.`),
		);
	}
	if (runtime.version !== manager.version) {
		return Effect.fail(
			failed(
				`${subject}: the bun runtime installed is ${runtime.version}, and it needs the bun runtime at the same version.`,
			),
		);
	}
	return Effect.succeed({ name: "bun", version: manager.version, binDir: Option.none() });
};

/**
 * Installs the plan's package manager for this host and checks it reports the
 * version asked for.
 *
 * @remarks
 * `runtimes` are the ones the setup phase installed: `bun` needs its own, and
 * the others' directories go in front of the version probe's `PATH` (a
 * manager's shim runs `node` from there). `environment` is the action's whole
 * environment (`ActionEnvironment`'s `all`), read once by the caller; the
 * probe's own is that with the action's inputs, state, credentials and runner
 * command files removed. Fails with a `SetupError` for the `packageManager`
 * component. See the module doc for what a message may carry.
 */
export const installPackageManager = (
	manager: SetupPackageManager,
	runtimes: ReadonlyArray<InstalledRuntime>,
	host: Host,
	environment: Readonly<Record<string, string>>,
	limits: ProbeLimits = DEFAULT_PROBE_LIMITS,
): Effect.Effect<
	InstalledPackageManager,
	SetupError,
	PackageManagerInstaller | ChildProcessSpawner.ChildProcessSpawner
> =>
	Effect.gen(function* () {
		if (manager.name === "bun") {
			return yield* bunFromRuntime(manager, runtimes);
		}
		const pin = yield* Effect.fromResult(pinOf(manager));
		const installer = yield* PackageManagerInstaller;
		const installed = yield* installer
			.install(pin, { allowAmbient: false })
			.pipe(Effect.mapError((error) => refused(manager, error)));
		if (installed.source !== "tool-cache") {
			return yield* Effect.fail(
				failed(
					`Cannot install ${named(manager)}: the installer answered with the runner's own copy, not one it installed.`,
				),
			);
		}
		yield* verifyVersion(
			manager,
			host,
			`${installed.binDir}/${manager.name}`,
			environment,
			runtimes.map(({ binDir }) => binDir),
			limits,
		);
		return { name: manager.name, version: manager.version, binDir: Option.some(installed.binDir) };
	});
