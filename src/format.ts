/**
 * The single rendering surface: every human-readable string this action emits
 * (log lines, headlines and the job summary) is built here, pure and
 * service-free.
 *
 * The invariant: a fact that appears in more than one surface goes through the
 * SAME function, so the surfaces cannot disagree. Markdown is assembled with the
 * kit's `GitHubMarkdown` (escaping, not string-joins), never a hand-rolled
 * markdown helper.
 *
 * @module format
 */

import { GitHubMarkdown } from "@effected/github-actions";
import { Option } from "effect";
import type { OperationResult, RunResult } from "./contract/result.js";
import type { Inputs } from "./schema/inputs.js";

/**
 * The one `Step: X — SKIPPED: reason` shape every skipped step logs, so the
 * log stays a machine-greppable decision record.
 */
export const formatSkipped = (step: string, reason: string): string => `Step: ${step} — SKIPPED: ${reason}`;

/**
 * The decoded inputs, at debug level only: visible when a workflow re-runs
 * with step debugging on, silent otherwise.
 *
 * @remarks
 * An inline plan is shown by its size in UTF-8 bytes, never its content. The
 * token is shown only as set or not set: the line is built from the fields it
 * names, so a secret cannot reach it by being added to {@link Inputs}.
 */
export const formatDecodedInputs = (inputs: Inputs): string => {
	const plan =
		inputs.plan._tag === "Inline"
			? `plan: inline (${new TextEncoder().encode(inputs.plan.json).length} bytes)`
			: `plan-id: ${inputs.plan.planId}; api-url: ${inputs.plan.apiUrl}`;
	return `Decoded inputs: ${plan}; token: ${Option.isSome(inputs.token) ? "set" : "not set"}`;
};

/**
 * The plan phase's detect-headline: which plan was resolved and how much it
 * asks for.
 */
export const formatPlanResolved = (planId: string, operations: number): string =>
	`Plan resolved: ${planId} (${operations} ${operations === 1 ? "operation" : "operations"})`;

/**
 * The checkout phase's detect-headline: the ref and the commit it landed on.
 */
export const formatCheckedOut = (ref: string, sha: string): string => `Checked out ${ref} at ${sha}`;

/**
 * The message of the error that fails a run whose operations did not all
 * succeed: the failed ids, in plan order.
 */
export const formatRunFailed = (failed: ReadonlyArray<string>): string => `Operations failed: ${failed.join(", ")}`;

/**
 * The post-phase duration line.
 */
export const formatDurationLine = (elapsedMs: number): string =>
	`Action completed in ${(elapsedMs / 1000).toFixed(2)}s`;

/**
 * A duration for a person: whole milliseconds below one second, otherwise
 * seconds to one decimal. It stays in seconds past a minute (`125.3 s`).
 *
 * @remarks
 * Rounds to a whole millisecond first, so `999.6` is `1.0 s` and never
 * `1000 ms`. The seconds rounding is `toFixed(1)`: `59999` is `60.0 s`.
 */
export const formatDuration = (ms: number): string => {
	const whole = Math.round(ms);
	return whole < 1000 ? `${whole} ms` : `${(whole / 1000).toFixed(1)} s`;
};

/**
 * One operation as a log line: `<name>: <conclusion>`, with ` (exit <code>)`
 * when there is a code (zero is a code).
 */
export const operationLine = (result: OperationResult, name: string): string =>
	`${name}: ${result.conclusion}${result.exitCode === undefined ? "" : ` (exit ${result.exitCode})`}`;

/**
 * The warning logged when the job summary could not be written.
 */
export const formatSummaryDegraded = (message: string): string => `Job summary degraded to a warning: ${message}`;

/**
 * The run summary: a heading with the run's conclusion and, when any
 * operation ran or was skipped, a table with one row per operation.
 *
 * @remarks
 * `names` maps an operation id to its display name; an id with no entry is
 * shown as itself. A name comes from the plan, which is not ours to trust as
 * markdown, so it is rendered as inline code: `GitHubMarkdown` widens the
 * delimiter around a backtick, shows markup literally, and escapes a pipe so
 * it cannot shift the columns. `Exit` is empty when there is no code.
 */
export const buildRunSummary = (result: RunResult, names: Readonly<Record<string, string>>): string => {
	const heading = GitHubMarkdown.heading(`Silk: ${result.conclusion}`);
	if (result.operations.length === 0) {
		return heading;
	}
	const rows = result.operations.map((operation) => [
		GitHubMarkdown.code(names[operation.id] ?? operation.id),
		operation.conclusion,
		operation.exitCode === undefined ? "" : String(operation.exitCode),
		formatDuration(operation.durationMs),
	]);
	return [heading, GitHubMarkdown.table(["Operation", "Conclusion", "Exit", "Duration"], rows)].join("\n\n");
};

/**
 * The job summary of a run whose plan could not be resolved: the heading, then
 * the error's own message.
 *
 * @remarks
 * `message` is a `PlanSourceError` message: fixed text plus a status, an issuer
 * literal or contract key names, never text from the plan or the bot, so it
 * goes in as it is.
 */
export const buildPlanFailedSummary = (message: string): string =>
	[GitHubMarkdown.heading("Silk: failure"), message].join("\n\n");
