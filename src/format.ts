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
 * One exception, on purpose: `src/setup/` builds its own messages (fixed text, plan values, the host and the kit's
 * own `show` line for an installer failure), because it must stay extractable into a shared package and so may not import this module.
 *
 * @module format
 */

import { CommandNeutralizer, GitHubMarkdown } from "@effected/github-actions";
import { Duration, Option } from "effect";
import type { IssuePath, PathSegment } from "./contract/plan.js";
import type { OperationResult, RunResult } from "./contract/result.js";
import type { Inputs } from "./schema/inputs.js";
import type { CacheProblem, CacheRestored, CacheSaved } from "./setup/dependency-cache.js";
import { RESTORE_DEADLINE, SAVE_DEADLINE } from "./setup/dependency-cache.js";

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

/** How a built tool's tree is said to have come, in the setup headline. */
const BUILD_ORIGINS = {
	runner: "found on the runner",
	cache: "restored",
	build: "built",
} as const;

/** One finished tool, as the setup headline names it. */
const formatTool = (tool: NonNullable<NonNullable<RunResult["setup"]>["tools"]>[number]): string => {
	switch (tool.kind) {
		case "biome":
			return `biome ${tool.version}${tool.source === "config" ? " (from the repository)" : ""}`;
		case "bats": {
			const libraries = Object.entries(tool.libraries).map(([name, version]) => `${name} ${version}`);
			return `bats ${tool.version}${libraries.length === 0 ? "" : ` (${libraries.join(", ")})`}`;
		}
		case "download":
			return `${tool.name} ${tool.version}`;
		case "build":
			return `${tool.name} ${tool.version} (${BUILD_ORIGINS[tool.origin]})`;
	}
};

/**
 * The setup phase's detect-headline: what was set up, by name and exact
 * version.
 */
export const formatSetUp = (report: NonNullable<RunResult["setup"]>): string => {
	const parts = [
		...report.runtimes.map((runtime) => `${runtime.name} ${runtime.version}`),
		...(report.packageManager === undefined ? [] : [`${report.packageManager.name} ${report.packageManager.version}`]),
		...(report.install === undefined ? [] : [`install (${report.install.mode})`]),
		// The tools in the order they finished, which is the order of the plan's list.
		...(report.tools ?? []).map(formatTool),
	];
	return `Set up ${parts.length === 0 ? "nothing" : parts.join(", ")}`;
};

/**
 * The line the setup phase logs after the dependency cache was asked for the store: how it served the install and,
 * for a hit, the key that matched. A key holds a namespace, a platform, a manager and a version, and no secret.
 */
export const formatCacheRestored = (restored: CacheRestored): string => {
	switch (restored.outcome) {
		case "exact":
			return Option.match(restored.matched, {
				onNone: () => "Dependency cache: exact hit",
				onSome: (key) => `Dependency cache: exact hit on ${key}`,
			});
		case "partial":
			// A hit the service did not name has no key to show: the primary key is not printed as if it were the match.
			return Option.match(restored.matched, {
				onNone: () => "Dependency cache: restored a store, the cache service did not say which entry",
				onSome: (key) => `Dependency cache: restored the newest store from ${key}`,
			});
		case "miss":
			return "Dependency cache: miss, nothing was restored";
		case "off":
			return "Dependency cache: off";
	}
};

/**
 * The warning for a cache problem, and what it cost. The operation and the kit's reason (and the HTTP status when the
 * backend answered), nothing the backend said: the whole text is a closed set.
 */
export const formatCacheProblem = (problem: CacheProblem): string => {
	const status = problem.status === undefined ? "" : ` with status ${problem.status}`;
	const what = problem.operation === "key" ? "work out the store's key" : `${problem.operation} the store`;
	const outcome =
		problem.operation === "save" ? "The next run will not find this store." : "The install runs without it.";
	switch (problem.reason) {
		case "timedOut": {
			const deadline = problem.operation === "save" ? SAVE_DEADLINE : RESTORE_DEADLINE;
			return `Dependency cache: the ${problem.operation} timed out after ${Duration.toMinutes(deadline)} minutes and was abandoned. ${outcome}`;
		}
		case "misconfigured":
			return `Dependency cache: could not ${what} (${problem.reason}${status}). The Actions cache is only reachable from a \`uses:\` step, never from \`run:\`. ${outcome}`;
		case "lockfile":
		case "unreachable":
		case "refused":
		case "archiveFailed":
		case "transferFailed":
			return `Dependency cache: could not ${what} (${problem.reason}${status}). ${outcome}`;
		default:
			return problem.reason satisfies never;
	}
};

/** The warning for a store directory that cannot be placed: the step does not touch the cache then. */
export const formatCacheUnlocated = (): string =>
	"Dependency cache: skipped, the store directory cannot be placed because HOME is not set. The install runs without it.";

/**
 * The warning for state `post` saves from that could not be written. The state is written after the restore and
 * again after the install, so whether the store is saved depends on which write failed: it may not be.
 */
export const formatCacheStateUnsaved = (): string =>
	"Dependency cache: the state the post step saves from could not be written, so the store may not be saved.";

/**
 * The warning for state `post` read that is not the state `main` writes for this runner: nothing is saved. The
 * state is foreign text (a command can republish it), so neither its paths nor its key are shown.
 */
export const formatCacheStateForeign = (): string =>
	"Dependency cache: not saved, the recorded state is not one this action wrote. Nothing was saved.";

/** The warning for a state `post` cannot check because the runner's operating system, architecture or `HOME` cannot be read. */
export const formatCacheStateUnchecked = (): string =>
	"Dependency cache: not saved, the runner or its HOME could not be read, so the recorded state could not be checked.";

/** Why a save did nothing, as the line `post` logs. */
const NOT_SAVED: Readonly<Record<Extract<CacheSaved, { readonly _tag: "Skipped" }>["reason"], string>> = {
	notInstalled: "the install did not finish",
	restoredExactly: "the store was restored exactly and has nothing to add",
	emptyStore: "the store directory is empty or missing",
};

/** The line `post` logs for a save: where the store went, or why nothing was saved. */
export const formatCacheSaved = (saved: CacheSaved): string => {
	switch (saved._tag) {
		case "Saved":
			return saved.result === "written"
				? `Dependency cache: wrote the store under ${saved.key}`
				: `Dependency cache: not written, an entry already exists under ${saved.key}`;
		case "Skipped":
			return `Dependency cache: not saved, ${NOT_SAVED[saved.reason]}`;
		case "Failed":
			return formatCacheProblem(saved.problem);
	}
};

/**
 * The line logged before a command runs: `$ ` and the command as it will run, in an operation and in the
 * setup phase's install alike.
 */
export const formatCommandLine = (command: string): string => `$ ${command}`;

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

/** The most paths a plan failure lists; the rest are counted. */
const MAX_PATHS = 5;

/** What a path reads as when the plan is not even an object. */
const PLAN_ITSELF = "the plan itself";

const formatSegment = (segment: PathSegment): string => {
	switch (segment._tag) {
		case "Key":
			return segment.name;
		case "Index":
			return String(segment.index);
		case "Other":
			return CommandNeutralizer.quote(segment.name);
	}
};

/**
 * Where a plan failed to decode, as plain text: the contract's key names and
 * array indexes joined by dots, and a key the contract does not define quoted by
 * the kit's `CommandNeutralizer.quote`, so nothing the plan wrote can break the
 * line or read as anything but characters (`operations.0.env."FOO"`). `quote`
 * is a JSON string with every invisible character, and the `[` of every `##[`,
 * spelled as a \uXXXX escape, so a key reads back exactly. It is applied once:
 * it is not idempotent. The text is for the failure line and the log; the kit's
 * logger neutralizes an `Info` line, and its failure line escapes `%` and line
 * endings.
 */
export const formatPlanPath = (path: IssuePath): string =>
	path.length === 0 ? PLAN_ITSELF : path.map(formatSegment).join(".");

/** The sentence that lists the failing paths, each shown by `render`, bounded. */
const planInvalidSentence = (paths: ReadonlyArray<IssuePath>, render: (path: IssuePath) => string): string => {
	if (paths.length === 0) {
		return "The plan is not valid.";
	}
	const shown = paths.slice(0, MAX_PATHS).map(render).join(", ");
	return `The plan is not valid at ${paths.length > MAX_PATHS ? `${shown} and ${paths.length - MAX_PATHS} more` : shown}.`;
};

/** The sentence for a plan that did not decode, in plain text: `The plan is not valid at a, b and 3 more.` */
export const formatPlanInvalid = (paths: ReadonlyArray<IssuePath>): string =>
	planInvalidSentence(paths, formatPlanPath);

/**
 * The same sentence as Markdown, for the job summary: each path is inline
 * code. A key from the plan is not ours to trust as Markdown. Inline code
 * shows it literally (the delimiter widens around a backtick, markup and a
 * pipe stay text, a line ending becomes a space) and, unlike
 * `GitHubMarkdown.text`, no `@mention`, issue reference or `:emoji:` in it is
 * linked afterwards.
 */
export const formatPlanInvalidMarkdown = (paths: ReadonlyArray<IssuePath>): string =>
	planInvalidSentence(paths, (path) => (path.length === 0 ? PLAN_ITSELF : GitHubMarkdown.code(formatPlanPath(path))));

/** The part of a plan failure the job summary reads. */
export interface PlanFailure {
	/** The failure's own sentence, fixed text plus a status or an issuer literal. */
	readonly message: string;
	/** Where the plan failed to decode, when it was JSON. */
	readonly paths?: ReadonlyArray<IssuePath> | undefined;
}

/**
 * The job summary of a run whose plan could not be resolved: the heading, then
 * why.
 *
 * @remarks
 * A failure carrying paths is a plan that did not decode, and the sentence is
 * rebuilt from them as Markdown ({@link formatPlanInvalidMarkdown}), since a
 * key from the plan must not be read as Markdown. Any other failure's message
 * is fixed text plus a status, an issuer literal or the contract's key names,
 * never text from the plan or the bot, so it goes in as it is.
 */
export const buildPlanFailedSummary = (failure: PlanFailure): string =>
	[
		GitHubMarkdown.heading("Silk: failure"),
		failure.paths === undefined || failure.paths.length === 0
			? failure.message
			: formatPlanInvalidMarkdown(failure.paths),
	].join("\n\n");
