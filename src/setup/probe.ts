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
 * leaves this module either. That holds for a defect, the one way the kit's error can arrive other than as a typed
 * failure: when a finalizer dies while the spawn's scope closes, after a child ended by a signal the run did not send,
 * core makes the failure beside it a defect. The defect still leaves the probe as a defect, not as a {@link Probe}, and
 * the kit hands its caller the real error with the child's streams, so {@link withoutCommandOutput} passes the whole
 * cause through the kit's `OutputVeil.commandStandInCause` (the same kind, command, arguments and signal, none of the
 * child's streams; annotations kept; every other defect and the interruptions as they were).
 *
 * That also holds with an outside interruption of the probe pending as the finalizer dies, in two layers, neither of
 * them ours alone. The kit's carriers hold no output (the streams wait in a module-private `WeakMap`), and its
 * classification and its span's stand-in run in an uninterruptible region, so the span ends with `Die(stand-in)`,
 * `Die(finalizer defect)` and the interruption, and the kit's own un-veiling, which is skipped under a pending
 * interruption, leaves the caller the same stand-in. With the interruption pending and no finalizer dying, the span
 * ends with the stand-in failure and the interruption and the caller gets the interruption alone. The probe's own
 * mapping is the kit's `OutputVeil.catchCauseAlways`, so that it holds whatever raises the defect, in every case
 * below. It is defence in depth today because a plain `catchCause` would also be enough, and that depends on one
 * condition: nothing uninterruptible sits between the kit's call and the mapping. Here only `Effect.map` and
 * `Effect.catch` do, and neither is an uninterruptible region (`Effect.catch` is a failure continuation), so no
 * interruption is known to skip a plain `catchCause` while the real error is in flight:
 * one already pending means the kit never un-veiled, so the caller holds the stand-in, and one that arrives while the
 * fiber is interruptible replaces the failure in flight. With an uninterruptible region between the two (an
 * `Effect.ensuring` or `Effect.onExit` finalizer, a scope closing, a release), an interruption that arrives in that
 * region is pending when the failure leaves it, a plain `catchCause` is skipped and the cause is the real error, with
 * the child's stdout, beside the interruption. The kit's member is what closes that the day something is put there, so
 * the form is not to be simplified to a plain `catchCause`, and nothing uninterruptible is to be added between them as
 * if the order were free. `Effect.onExit` could not replace the cause it is shown. The child's run stays interruptible,
 * so the hard stop above is unchanged. No residual is known. `probe.test.ts` pins the path with a latch (the finalizer
 * waits until the interruption has been requested, so the order is certain, and both waits are bounded under a case's
 * own timeout) with a control that the finalizer's defect and the interruption are both in what leaves and in the
 * kit's span, pins the ending with no dying finalizer, and pins the form of the mapping with a constructed error that
 * dies in an uninterruptible region after the interruption was requested (the kit's own scenario: a failure that
 * leaves an uninterruptible region with an interruption pending), which the plain form lets through.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`.
 *
 * @module setup/probe
 */

import type { RunCollectError } from "@effected/commands";
import { OutputVeil, Run } from "@effected/commands";
import { ChildEnv } from "@effected/github-actions";
import { Duration, Effect, Option } from "effect";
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
 * `run` with its whole cause passed through the kit's `OutputVeil.commandStandInCause`, in a handler no interruption
 * can skip.
 *
 * @remarks
 * Every `Fail` error and `Die` defect that is one of the kit's command errors becomes its stand-in (the same kind,
 * command, arguments, exit code and signal, none of the child's streams), each reason keeping its kind and annotations;
 * interruptions and every other defect pass as they were. Only a defect can reach it holding output, since the
 * probe's typed recovery has already taken every typed failure: when a finalizer dies while the spawn's scope closes
 * after the child was ended by a signal the run did not send, core elects the failure beside it to a defect, which
 * `Effect.catch` never sees, and the kit hands its caller the real error.
 *
 * The handler is the kit's `OutputVeil.catchCauseAlways` (`run` interruptible as the caller had it, only the handler
 * uninterruptible), so an outside interruption still stops the child and the 2-second hard stop holds. It is defence in
 * depth, on one condition: a plain `Effect.catchCause` is skipped by core when an interruption of the fiber is pending,
 * and `probe.test.ts` pins that for a synthetic `run`, but with the mapping applied directly to the un-veiled effect (only
 * `Effect.map` and `Effect.catch` between, neither an uninterruptible region) no path through `Run.collect` is known on
 * which it would be skipped while the real error is in flight, because the kit's own un-veiling is skipped under the
 * same interruption and the caller then already holds the stand-in. An uninterruptible region between the kit's call
 * and this mapping (a finalizer, a scope closing, a release) would change that: an interruption arriving in it is
 * pending when the failure leaves it, and the cause is the real error beside the interruption. So keep this form, and
 * add nothing uninterruptible between them. `Effect.onExit` is no substitute, it cannot change the cause it is shown.
 * Kept as a named seam, and exported, so that `probe.test.ts` pins this call (the kit's member is the kit's to test);
 * `probeVersion` is its only caller.
 */
export const withoutCommandOutput = <A, R>(run: Effect.Effect<A, never, R>): Effect.Effect<A, never, R> =>
	OutputVeil.catchCauseAlways(run, (cause) => Effect.failCause(OutputVeil.commandStandInCause(cause)));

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
 * (`withoutCommandOutput`).
 */
export const probeVersion = (
	file: string,
	options: ProbeOptions,
): Effect.Effect<Probe, never, ChildProcessSpawner.ChildProcessSpawner> =>
	withoutCommandOutput(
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
		),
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
