/**
 * The events the action posts to the bot while a plan runs.
 *
 * @remarks
 * Each event carries ids, a conclusion, an exit code and a duration, and `run-finished` carries the run result
 * (which names what setup did, by name, version and closed words). None has a field that could carry command output.
 *
 * @module contract/event
 */

import { Schema } from "effect";
import { EventIdentity } from "./identity.js";
import { OperationConclusion, RunResult } from "./result.js";

/** An event, discriminated by `type`. */
export const PlanEvent = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("operation-started"),
		operationId: Schema.String.annotate({ description: "The operation id from the plan." }),
	}).annotate({ description: "Posted before an operation's command is spawned." }),
	Schema.Struct({
		type: Schema.Literal("operation-finished"),
		operationId: Schema.String.annotate({ description: "The operation id from the plan." }),
		conclusion: OperationConclusion,
		exitCode: Schema.optionalKey(Schema.Int).annotateKey({
			description: "The process exit code. Absent when there was none.",
		}),
		durationMs: Schema.Finite.annotate({
			description: "Elapsed milliseconds the operation took, measured on a monotonic clock.",
		}),
	}).annotate({ description: "Posted when an operation ends, whatever the conclusion." }),
	Schema.Struct({
		type: Schema.Literal("run-finished"),
		result: RunResult,
	}).annotate({ description: "Posted at the end of the run, carrying the run result." }),
]).annotate({ description: "What happened." });

/** An event, discriminated by `type`. */
export type PlanEvent = typeof PlanEvent.Type;

/** What the action posts: an event and where it falls in the run. */
export class EventEnvelope extends Schema.Class<EventEnvelope>("EventEnvelope")(
	Schema.Struct({
		$schema: Schema.Literal(EventIdentity.$id).annotate({
			description: "URL of the JSON Schema document that validates this event.",
		}),
		planId: Schema.String.annotate({ description: "The plan the event belongs to." }),
		sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
			description: "Starts at 0 and increases by one per event in a process, so the bot can order and deduplicate.",
		}),
		at: Schema.Finite.annotate({ description: "When the event happened, in epoch milliseconds." }),
		event: PlanEvent,
	}).annotate({
		title: "Silk plan event",
		description: [
			"An event the silk-action executor posts to the bot while a plan runs. It carries ids, conclusions, exit codes and durations, and run-finished carries the run result, which names what setup did by name, version and closed words. It never carries command output.",
			"https://github.com/savvy-web/silk-action",
		].join("\n"),
	}),
) {}
