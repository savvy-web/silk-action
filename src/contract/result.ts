/**
 * The run result: what the action reports it did, as the same document in the
 * `run-finished` event, the `result` output and the job summary.
 *
 * @remarks
 * Ids, conclusions, exit codes, durations and the checked-out ref and sha only.
 * No field here carries command output: the runner masks secrets in its own
 * log but cannot mask a body this action posts elsewhere, so output never
 * leaves the runner.
 *
 * @module contract/result
 */

import { Schema } from "effect";
import { ResultIdentity } from "./identity.js";

/** How one operation ended. */
export const OperationConclusion = Schema.Literals(["success", "failure", "timed_out", "skipped"]).annotate({
	description: "How an operation ended. skipped means it never started, for example after a failFast failure.",
});

/** How one operation ended. */
export type OperationConclusion = typeof OperationConclusion.Type;

/** The verdict of a phase or of the whole run. */
const Verdict = Schema.Literals(["success", "failure"]);

/** The outcome of one operation. */
export class OperationResult extends Schema.Class<OperationResult>("OperationResult")(
	Schema.Struct({
		id: Schema.String.annotate({ description: "The operation id from the plan." }),
		conclusion: OperationConclusion,
		exitCode: Schema.optionalKey(Schema.Int).annotateKey({
			description: "The process exit code. Absent when there was none: skipped, or killed on a timeout.",
		}),
		durationMs: Schema.Finite.annotate({
			description: "Elapsed milliseconds the operation took, measured on a monotonic clock.",
		}),
	}).annotate({
		title: "Operation result",
		description: "The outcome of one operation: ids, a conclusion, an exit code and a duration. Never its output.",
	}),
) {}

/** The outcome of one phase of the run. */
export class PhaseResult extends Schema.Class<PhaseResult>("PhaseResult")(
	Schema.Struct({
		name: Schema.Literals(["plan", "checkout", "setup", "operations"]).annotate({
			description: "The phase: plan, checkout, setup or operations.",
		}),
		conclusion: Verdict.annotate({ description: "Whether the phase succeeded." }),
		durationMs: Schema.Finite.annotate({
			description: "Elapsed milliseconds the phase took, measured on a monotonic clock.",
		}),
	}).annotate({
		title: "Phase result",
		description: "The outcome of one phase of the run.",
	}),
) {}

/** The run result. */
export class RunResult extends Schema.Class<RunResult>("RunResult")(
	Schema.Struct({
		$schema: Schema.Literal(ResultIdentity.$id).annotate({
			description: "URL of the JSON Schema document that validates this result.",
		}),
		planId: Schema.String.annotate({
			description: "The plan this result is for. Empty when the run ended before a plan was fetched.",
		}),
		conclusion: Verdict.annotate({ description: "success only when every phase and operation succeeded." }),
		phases: Schema.Array(PhaseResult).annotate({ description: "The phases that ran, in order." }),
		checkout: Schema.optionalKey(
			Schema.Struct({
				ref: Schema.String.annotate({ description: "The ref that was checked out." }),
				sha: Schema.String.annotate({ description: "The commit the ref resolved to." }),
			}).annotate({ description: "What was checked out." }),
		).annotateKey({ description: "Absent when the plan named no checkout or the checkout did not happen." }),
		operations: Schema.Array(OperationResult).annotate({ description: "One entry per operation, in plan order." }),
	}).annotate({
		title: "Silk run result",
		description: [
			"The result of a silk-action run: the phases and operations that ran, each with a conclusion, exit code and duration. It carries no command output.",
			"https://github.com/savvy-web/silk-action",
		].join("\n"),
	}),
) {}

/** The baseline that says nothing ran: published first, before any work. */
export const emptyResult: RunResult = new RunResult({
	$schema: ResultIdentity.$id,
	planId: "",
	conclusion: "failure",
	phases: [],
	operations: [],
});
