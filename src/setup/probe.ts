/**
 * Asking an installed binary its version, with a bound on what it may print,
 * a deadline and a hard stop.
 *
 * @remarks
 * The one probe the setup phase's components share (a runtime's, a package
 * manager's and a tool's: Biome's and BATS's). `<file> --version` runs by absolute path with the action's
 * inputs, state, credentials and runner command files (the kit's
 * `ChildEnv.runnerFiles`: the output, environment, path, state, step summary and attestation files) removed
 * from its environment (the kit's `ChildEnv.actionAndStepPrivate`). A binary that
 * has not yet been vouched for has no business with the step's outputs, state,
 * environment or `PATH`, so it is given none at all, not throwaway ones (a plan's
 * command is, in `operations/child-env.ts`). It runs through the kit's `Run.collect` (`@effected/commands`) over a
 * command with stdin and stderr ignored, so only stdout is read and counted: at most 1 KiB of it, and it gives up
 * after 30 seconds. Either way the run sends the process group `SIGTERM` and, 2 seconds later, `SIGKILL`, so a binary
 * that ignores `SIGTERM` is gone too. The grace is given to `Run` as its `killGrace`: the kit's default grace is five
 * seconds under a timeout, and none at all for a command that sets its own `forceKillAfter`.
 *
 * It runs in a directory the caller names, never the action's own: after a
 * checkout that is the plan's repository, whose `packageManager`, `devEngines`
 * and `.npmrc` a package manager's `--version` could act on, so the answer
 * would depend on the repository and not on the binary.
 *
 * A probe never fails: how it ended is its answer ({@link Probe}), and
 * {@link checkVersion} rules on it, for every component alike. Nothing the child
 * printed leaves this module except the text of a report that ended inside the
 * limit: not in an error, a log line or a span. The kit's `Run.collect` opens a span that ends with a
 * stand-in (`OutputVeil`): an empty token for a result and, for a failure, an error with the same kind,
 * command, arguments, exit code and signal and none of the child's streams, while the caller gets the real ones. So the
 * span is left on and shows nothing a child printed for each ending the probe takes (`probe.test.ts` renders its exit
 * every way an exporter could for a signal, a non-zero exit, the cap, the deadline, a zero exit, an outside interruption
 * and a spawn failure). The kit's errors are reduced to a {@link Probe} by their kind alone, so what they carry never
 * leaves this module either. That holds for a defect, the one way the kit's error can arrive other than as a typed failure: when a
 * finalizer dies while the spawn's scope closes, after a child ended by a signal the run did not send, core makes the
 * failure beside it a defect. The kit's span ends with the stand-in for the defect, and it still leaves the probe as a
 * defect, not as a {@link Probe}, so the probe replaces each of the kit's command errors in it with the kit's own
 * stand-in for it (`OutputVeil.commandStandIn`): the same kind, command, arguments and signal, none of the child's
 * streams. Every other defect passes unchanged. One residual remains, short of "never": when that defect and an
 * outside interruption of the probe are both pending, core runs no recovery handler for the interrupted fiber, so
 * neither the kit's classification and veil nor the probe's own mapping runs, and the kit's internal error, with the
 * child's stdout, is in the kit's span and in the defect that leaves the probe. The Node spawner is not known to raise
 * such a defect; the gap is in the kit's veil and is reported upstream. `probe.test.ts` pins both halves over a real
 * spawner whose spawn scope gains a finalizer that dies (with a control that the same command through `Run.collect`
 * leaves the child's output in the defect), and records the residual as it is today in a test that goes red the day a
 * kit build closes it.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/probe
 */

import type { RunCollectError } from "@effected/commands";
import { OutputVeil, Run } from "@effected/commands";
import { ChildEnv } from "@effected/github-actions";
import { Cause, Duration, Effect, Option } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import { EXACT_VERSION } from "../contract/setup.js";
import type { Host } from "./host.js";

/** The most a version probe's stdout may hold, in bytes. The longest real report (Deno's) is about 120. */
const PROBE_LIMIT_BYTES = 1024;

/** How long a version probe may take before it is given up on and stopped. */
const PROBE_TIMEOUT = Duration.seconds(30);

/**
 * How long a probe that was sent `SIGTERM` has to exit before its process group is sent `SIGKILL`.
 *
 * @remarks
 * Without it a binary that ignores `SIGTERM` would hold the setup phase (and, past the job's end, outlive it)
 * however short the deadline. Given to `Run.collect` as `killGrace`, never left to the kit's five-second default.
 */
const PROBE_KILL_GRACE = Duration.seconds(2);

/** The two time bounds of a version probe; a test passes shorter ones. */
export interface ProbeLimits {
	/** How long the probe may take before it is given up on. */
	readonly timeout: Duration.Duration;
	/** How long a stopped probe has to exit on `SIGTERM` before it is killed. */
	readonly killGrace: Duration.Duration;
}

/** The limits a real install uses. */
export const DEFAULT_PROBE_LIMITS: ProbeLimits = { timeout: PROBE_TIMEOUT, killGrace: PROBE_KILL_GRACE };

/** How a version probe ended, before its output is judged. */
export type Probe =
	| { readonly _tag: "Reported"; readonly text: string }
	| { readonly _tag: "TooLong" }
	| { readonly _tag: "Failed"; readonly code: number }
	| { readonly _tag: "Signaled" }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "CouldNotRun" };

/**
 * How a failed run ended, by its kind alone (never by what the child printed, which the error also carries).
 *
 * @remarks
 * Exhaustive over the kit's `RunCollectError`, which declares exactly what `Run.collect` raises: `spawn`, `signaled`
 * and `timeout` of a failed command, and `tooLarge` of the output bound. A non-zero exit is a result, and the kinds
 * only `Run.json` raises are not in the type, so none has an arm. A kind the kit adds fails to compile at the `default`.
 */
const failure = (error: RunCollectError): Probe => {
	switch (error.kind) {
		case "signaled":
			return { _tag: "Signaled" };
		case "timeout":
			return { _tag: "TimedOut" };
		case "spawn":
			return { _tag: "CouldNotRun" };
		case "tooLarge":
			return { _tag: "TooLong" };
		default:
			return error satisfies never;
	}
};

/**
 * `cause` with every defect that is one of the kit's command errors replaced by the kit's own stand-in for it
 * (`OutputVeil.commandStandIn`: the same kind, command, arguments, exit code and signal, none of the child's streams).
 *
 * @remarks
 * Every other defect, and every other kind of reason, passes unchanged, and the cause is returned as it was when
 * nothing in it is a command error. A defect is the one place the kit's error can still reach the caller with the
 * child's output on it: when a finalizer dies while the spawn's scope closes after the child was ended by a signal the
 * run did not send, core elects the failure beside it to a defect, which `Effect.catch` never sees.
 */
const withoutOutput = (cause: Cause.Cause<never>): Cause.Cause<never> => {
	let changed = false;
	const reasons = cause.reasons.map((reason) => {
		if (!Cause.isDieReason(reason)) {
			return reason;
		}
		const defect = OutputVeil.commandStandIn(reason.defect);
		if (defect === reason.defect) {
			return reason;
		}
		changed = true;
		return Cause.makeDieReason(defect).annotate(Cause.reasonAnnotations(reason));
	});
	return changed ? Cause.fromReasons(reasons) : cause;
};

/** What a probe runs with. */
export interface ProbeOptions {
	readonly host: Host;
	readonly environment: Readonly<Record<string, string>>;
	/** The directory the binary runs in. */
	readonly cwd: string;
	readonly pathPrepends?: ReadonlyArray<string>;
	readonly limits: ProbeLimits;
}

/**
 * Asks `file` its version and answers how that ended.
 *
 * @remarks
 * Runs `<file> --version` through the kit's `Run.collect`. `options.environment` is the action's whole environment
 * (`ActionEnvironment`'s `all`), read once by the caller: the child's own is that with the action's inputs, state and
 * credentials removed, and `pathPrepends` (a package manager's `node` is found there) in front of its `PATH`. Stdin
 * and stderr are ignored: a stream the command sends elsewhere is not captured and never counted, so only stdout is
 * bounded, at {@link PROBE_LIMIT_BYTES}. The run fails the moment the extra byte arrives, before it is kept, so a binary
 * that never stops printing costs a bounded amount of memory. The run's own `timeout` ends one that does not answer.
 * Either way the run stops the child with `SIGTERM` to its process group and, after `killGrace`, `SIGKILL`. `killGrace`
 * is given to `Run` itself, which also copies it onto the command as its `forceKillAfter` (the command sets none), so
 * an interruption from outside the run is bounded too.
 *
 * Every failure is mapped to a {@link Probe} by its kind alone: the kit's errors carry the child's stdout and stderr and
 * are dropped here, so nothing the child printed is logged, rendered or attached as a cause. A defect is the one failure
 * that is not mapped: it stays a defect, with each command error in it replaced by the kit's stand-in
 * (`withoutOutput`).
 */
export const probeVersion = (
	file: string,
	options: ProbeOptions,
): Effect.Effect<Probe, never, ChildProcessSpawner.ChildProcessSpawner> =>
	Run.collect(
		ChildProcess.make(file, ["--version"], {
			...ChildEnv.withhold(options.environment, {
				...ChildEnv.actionAndStepPrivate,
				platform: options.host.platform,
				prependPath: options.pathPrepends ?? [],
			}),
			cwd: options.cwd,
			stdin: "ignore",
			stderr: "ignore",
		}),
		{
			timeout: options.limits.timeout,
			killGrace: options.limits.killGrace,
			maxOutputBytes: PROBE_LIMIT_BYTES,
		},
	).pipe(
		Effect.map(
			(output): Probe =>
				output.exitCode === 0 ? { _tag: "Reported", text: output.stdout } : { _tag: "Failed", code: output.exitCode },
		),
		Effect.catch((error): Effect.Effect<Probe> => Effect.succeed(failure(error))),
		// What is left is a defect (or an interruption, which holds no value): it stays one, without the child's output.
		// This handler is not run for a fiber that is already being interrupted: see the header's residual.
		Effect.catchCause((cause) => Effect.failCause(withoutOutput(cause))),
	);

/**
 * Rules on how a probe ended: succeeds only when the binary reported the version asked for.
 *
 * @remarks
 * Every outcome is ruled on here and nowhere else, so a variant added to {@link Probe} fails to compile in
 * this switch and cannot pass a version check by being unhandled. `subject` is the binary as the message
 * names it ("The installed node 26.14.0 for linux x64"); `parse` reads the version out of a report, or
 * `None` when it does not have the shape that binary prints. The failure is fixed text, the exit code and a
 * version only when `parse` read one, never the child's output; each component turns it into its own error.
 */
export const checkVersion = (
	subject: string,
	limits: ProbeLimits,
	parse: (text: string) => Option.Option<string>,
	expected: string,
	outcome: Probe,
): Effect.Effect<void, string> => {
	const unreadable = Effect.fail(`${subject} reported a version that could not be read.`);
	switch (outcome._tag) {
		case "Reported": {
			const reported = parse(outcome.text);
			if (Option.isNone(reported)) {
				return unreadable;
			}
			return reported.value === expected
				? Effect.void
				: Effect.fail(`${subject} reported version ${reported.value}, not the ${expected} that was asked for.`);
		}
		case "TooLong":
			return unreadable;
		case "Failed":
			return Effect.fail(`${subject} failed with exit code ${outcome.code} when asked for its version.`);
		case "Signaled":
			return Effect.fail(`${subject} was stopped by a signal when asked for its version.`);
		case "TimedOut":
			return Effect.fail(
				`${subject} did not answer within ${Duration.toSeconds(limits.timeout)} seconds when asked for its version.`,
			);
		case "CouldNotRun":
			return Effect.fail(`${subject} could not be run to check its version.`);
		default:
			return outcome satisfies never;
	}
};

/**
 * Asks `file` its version and fails, with fixed text, unless it reports `expected`: the probe and the ruling on it,
 * which every component runs one after the other.
 *
 * @remarks
 * `subject` and `parse` are {@link checkVersion}'s; the rest are {@link probeVersion}'s. The failure is the message,
 * and each component makes its own error from it.
 */
export const verifyVersion = (
	file: string,
	options: ProbeOptions & {
		readonly subject: string;
		readonly parse: (text: string) => Option.Option<string>;
		readonly expected: string;
	},
): Effect.Effect<void, string, ChildProcessSpawner.ChildProcessSpawner> => {
	const { subject, parse, expected, ...probe } = options;
	return probeVersion(file, probe).pipe(
		Effect.flatMap((outcome) => checkVersion(subject, probe.limits, parse, expected, outcome)),
	);
};

/** `Some` of `candidate` when it has the shape of an exact version, `None` for anything else, including no candidate. */
export const exactVersion = (candidate: string | undefined): Option.Option<string> =>
	candidate !== undefined && EXACT_VERSION.test(candidate) ? Option.some(candidate) : Option.none();

/** The lines of a report, allowing one trailing newline. */
export const linesOf = (text: string): ReadonlyArray<string> =>
	(text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
