/**
 * The single rendering surface: every human-readable string this action emits
 * — log lines, the run-context block, the closing result block and the job
 * summary panel — is built here, pure and service-free.
 *
 * The invariant: a fact that appears both in the workflow log and in the job
 * summary goes through the SAME function ({@link formatGreeting}), so the two
 * surfaces cannot disagree. Markdown is assembled with the kit's
 * `GitHubMarkdown` (escaping, not string-joins) — never a hand-rolled
 * markdown helper.
 *
 * @module format
 */

import { GitHubMarkdown } from "@effected/github-actions";
import type { OperationResult, RunResult } from "./contract/result.js";
import type { Inputs } from "./schema/inputs.js";
import type { OutputsModel } from "./schema/outputs.js";

/**
 * Joins names as prose: `a`, `a and b`, `a, b and c`.
 */
const joinNames = (names: ReadonlyArray<string>): string =>
	names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * The greeting, rendered once for every surface that shows it.
 */
export const formatGreeting = (name: string, guests: ReadonlyArray<string>, emphatic: boolean): string =>
	`Hello, ${joinNames([name, ...guests])}${emphatic ? "!" : "."}`;

/**
 * The run-context block: what this run was asked to do, logged before any
 * work happens so a failed run still shows its configuration.
 */
export const runContextLines = (inputs: Inputs): ReadonlyArray<string> => [
	"Run context:",
	`  name: ${inputs.name}`,
	`  guests: ${inputs.guests.length === 0 ? "(none)" : inputs.guests.join(", ")}`,
	`  emphatic: ${inputs.emphatic}`,
	`  write-summary: ${inputs.writeSummary}`,
	`  dry-run: ${inputs.dryRun}`,
];

/**
 * The closing result block: what actually happened, as the last thing the
 * log says.
 */
export const resultLines = (outputs: OutputsModel): ReadonlyArray<string> => [
	"Result:",
	`  greeting: ${outputs.greeting}`,
	`  summary-written: ${outputs.summaryWritten}`,
	`  dry-run: ${outputs.dryRun}`,
];

/**
 * The one `Step: X — SKIPPED: reason` shape every skipped step logs, so the
 * log stays a machine-greppable decision record.
 */
export const formatSkipped = (step: string, reason: string): string => `Step: ${step} — SKIPPED: ${reason}`;

/**
 * The job summary panel.
 *
 * @remarks
 * Built on `GitHubMarkdown` so cell content is escaped; the greeting cell
 * reuses {@link formatGreeting}'s output verbatim (the caller passes the
 * already-rendered model), which is what keeps the panel and the log line
 * identical.
 */
export const buildSummaryPanel = (outputs: OutputsModel): string =>
	[
		GitHubMarkdown.heading("Greeting Report"),
		GitHubMarkdown.table(["Fact", "Value"], [["Greeting", GitHubMarkdown.code(outputs.greeting)]]),
	].join("\n\n");

/**
 * The decoded inputs, at debug level only: visible when a workflow re-runs
 * with step debugging on, silent otherwise.
 */
export const formatDecodedInputs = (inputs: Inputs): string => `Decoded inputs: ${JSON.stringify(inputs)}`;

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
