/**
 * Step: set up what the plan's operations run against.
 *
 * @remarks
 * Failure posture: fail-the-job, the checkout's. A plan that asked for a
 * runtime, a package manager or an install and cannot have it has nothing
 * trustworthy to run, so the first component that fails ends the phase. The
 * failure carries the report of what finished before it ({@link SetupStepError}),
 * and the program publishes that report with the failed phase.
 *
 * The action owns the order: runtimes, then the package manager, then the
 * install. The plan never states it. A part the plan leaves out is not set up.
 *
 * In this build the runtimes component is a stub that fails ({@link installRuntimes}):
 * it is the only placeholder. A plan that names `setup` always names a runtime
 * (the contract refuses a package manager without one, and an install without a
 * package manager), so the stub fails before any later component could be reached
 * and none of them is written yet.
 *
 * A failure message is fixed text and the names and versions the plan gave; a
 * host failure also carries the runner's own `RUNNER_OS` or `RUNNER_ARCH` text,
 * or the name of the variable it could not read. It never carries a download
 * body or a child process's output.
 *
 * @module steps/setup
 */

import { ActionEnvironment } from "@effected/github-actions";
import { Data, Effect, Result } from "effect";
import type { RunResult } from "../contract/result.js";
import type { PlanSetup, SetupRuntime } from "../contract/setup.js";
import { SetupError } from "../setup/error.js";
import type { Host } from "../setup/host.js";
import { hostOf } from "../setup/host.js";

/** What the setup phase finished: the report the result carries. */
type SetupReport = NonNullable<RunResult["setup"]>;

/** What a setup phase that finished hands on. */
export interface SetupOutcome {
	/** What was set up, for the result. */
	readonly report: SetupReport;
	/** Directories to put in front of a command's `PATH`, first wins: the package manager's, then each runtime's in plan order. */
	readonly pathPrepends: ReadonlyArray<string>;
}

/**
 * Raised when a setup component fails, with the report of what had finished
 * before it.
 *
 * @remarks
 * `message` is the cause's own, so the job fails with one sentence naming the
 * component.
 */
export class SetupStepError extends Data.TaggedError("SetupStepError")<{
	readonly cause: SetupError;
	readonly report: SetupReport;
}> {
	/** The failed component's own message. */
	override get message(): string {
		return this.cause.message;
	}
}

/** Where and for whom the setup runs. */
export interface SetupContext {
	/** The workspace directory. */
	readonly workspace: string;
	/** The runner's machine. */
	readonly host: Host;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
}

/** The report of a setup that finished nothing. */
const NOTHING_FINISHED: SetupReport = { runtimes: [] };

/**
 * The host the runner is, from `RUNNER_ARCH` and the `RUNNER_OS` the caller already read.
 *
 * @remarks
 * Only a plan with a `setup` section calls this, so a plan without one needs no
 * `RUNNER_ARCH`. An unreadable `RUNNER_ARCH` and an unsupported host both fail
 * as `component: "host"`, with nothing finished.
 */
export const detectHost = (os: string): Effect.Effect<Host, SetupStepError, ActionEnvironment> =>
	Effect.gen(function* () {
		const environment = yield* ActionEnvironment;
		const failed = (message: string) =>
			new SetupStepError({ cause: new SetupError({ component: "host", message }), report: NOTHING_FINISHED });
		const { arch } = yield* environment.pickRunner("arch").pipe(Effect.mapError((error) => failed(error.message)));
		return yield* Result.match(hostOf(os, arch), {
			onFailure: (message) => Effect.fail(failed(message)),
			onSuccess: Effect.succeed,
		});
	});

/** A runtime that was installed, and where its executables are. */
interface InstalledRuntime {
	readonly name: SetupRuntime["name"];
	readonly version: string;
	/** The directory whose executables belong on `PATH`. */
	readonly directory: string;
}

/**
 * PLACEHOLDER: installs the plan's runtimes. This build cannot, so it always
 * fails.
 *
 * @remarks
 * The one stub in this step. The next task replaces it with the real
 * component, which answers the runtimes it installed, in plan order. Nothing
 * after this call has run in a test: the success path of `runSetup` and of the
 * program's setup phase (the report, `pathPrepends`, the interim result) is
 * unexercised until that task tests it.
 */
const installRuntimes = (
	_runtimes: ReadonlyArray<SetupRuntime>,
	_context: SetupContext,
): Effect.Effect<ReadonlyArray<InstalledRuntime>, SetupError> =>
	Effect.fail(new SetupError({ component: "runtimes", message: "this build cannot install runtimes yet" }));

/**
 * The directories that go in front of a command's `PATH`: the package
 * manager's first, then each runtime's in the order given.
 *
 * @remarks
 * The first directory wins a name collision, so a package manager's shims beat
 * a runtime of the same name.
 */
export const pathPrependsOf = (directories: {
	readonly packageManager?: string;
	readonly runtimes: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
	...(directories.packageManager === undefined ? [] : [directories.packageManager]),
	...directories.runtimes,
];

/**
 * Sets up what the plan's `setup` section names, in the action's own order,
 * and answers the report and the `PATH` directories.
 *
 * @remarks
 * A component that fails ends the phase with a {@link SetupStepError} whose
 * `report` is what finished before it.
 */
export const runSetup = (setup: PlanSetup, context: SetupContext): Effect.Effect<SetupOutcome, SetupStepError> =>
	Effect.gen(function* () {
		const runtimes = yield* installRuntimes(setup.runtimes ?? [], context).pipe(
			Effect.mapError((cause) => new SetupStepError({ cause, report: NOTHING_FINISHED })),
		);
		return {
			report: { runtimes: runtimes.map(({ name, version }) => ({ name, version })) },
			pathPrepends: pathPrependsOf({ runtimes: runtimes.map(({ directory }) => directory) }),
		};
	});
