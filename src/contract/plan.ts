/**
 * The plan: an ordered list of operations a bot asks the action to run.
 *
 * @remarks
 * Decoding is strict ({@link decodePlan}): an unknown key anywhere is an
 * error, because a plan carrying a section this build does not know would
 * otherwise run without it, which is worse than failing.
 *
 * The checks are written so the JSON Schema generator can emit them: patterns
 * carry the `u` flag (core emits a `pattern` only for a Unicode RegExp) and
 * numbers use the integer and bound checks. The one rule JSON Schema cannot
 * state, unique operation ids, is a custom check on `operations`; the generator
 * leaves it out of the document and the decoder still enforces it.
 *
 * @module contract/plan
 */

import type { Effect } from "effect";
import { Schema, SchemaIssue } from "effect";
import { PlanIdentity } from "./identity.js";

/** The checkout depth used when a plan's `checkout` omits `depth`. */
export const DEFAULT_CHECKOUT_DEPTH = 1;

/** The repository state a plan runs against. */
export class PlanCheckout extends Schema.Class<PlanCheckout>("PlanCheckout")(
	Schema.Struct({
		ref: Schema.String.check(Schema.isPattern(/^refs\/.+/u)).annotate({
			description: "A fully qualified ref: refs/heads/..., refs/tags/... or refs/pull/<n>/head.",
		}),
		sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)).annotate({
			description:
				"The forty-hex-character commit the ref must resolve to. A ref that resolves elsewhere means the head moved and the run is stale.",
		}),
		depth: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))).annotateKey({
			description: `Clone depth as an integer of 0 or more. 0 is full history. Defaults to ${DEFAULT_CHECKOUT_DEPTH}.`,
		}),
	}).annotate({
		title: "Plan checkout",
		description: "The ref and commit to check out before the operations run.",
	}),
) {}

/** An operation that runs a shell command. */
export class RunOperation extends Schema.Class<RunOperation>("RunOperation")(
	Schema.Struct({
		kind: Schema.Literal("run").annotate({
			description: "The operation kind. Version 1 has only run.",
		}),
		id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)).annotate({
			description: "Identifies the operation in events and results. Unique within the plan.",
		}),
		name: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Display name, shown in the log and the job summary. Not empty.",
		}),
		command: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Run as bash --noprofile --norc -eo pipefail -c <command>.",
		}),
		cwd: Schema.optionalKey(
			// Not an absolute path, no line terminator (never a real directory name,
			// and `.` stops at one, which would hide a `..` segment behind it), and no
			// `..` segment: the path stays in the workspace.
			Schema.String.check(Schema.isPattern(/^(?!\/)(?![\s\S]*[\n\r\u2028\u2029])(?![\s\S]*(?:^|\/)\.\.(?:\/|$))/u)),
		).annotateKey({
			description:
				"Working directory relative to the workspace. An absolute path, a .. segment or a line break is refused.",
		}),
		env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotateKey({
			description: "Variables added to the command's environment.",
		}),
		timeoutSeconds: Schema.optionalKey(
			Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
		).annotateKey({
			description: "Seconds before the process tree is killed and the operation concludes timed_out.",
		}),
	}).annotate({
		title: "Run operation",
		description: "Runs one shell command in the workspace.",
	}),
) {}

/** The operation kinds a plan may carry. Version 1 has one. */
export type Operation = RunOperation;

/** A plan: what to check out, and the operations to run against it. */
export class Plan extends Schema.Class<Plan>("Plan")(
	Schema.Struct({
		$schema: Schema.Literal(PlanIdentity.$id).annotate({
			description: "URL of the JSON Schema document that validates this plan.",
		}),
		id: Schema.String.check(Schema.isMinLength(1)).annotate({
			description: "Identifies the plan. When the action was asked for a plan-id, it must equal it.",
		}),
		checkout: Schema.optionalKey(PlanCheckout).annotateKey({
			description: "What to check out. Absent means no checkout and an empty workspace.",
		}),
		failFast: Schema.optionalKey(Schema.Boolean).annotateKey({
			description:
				"Default false: every operation runs even after an earlier one failed. True: the rest are reported skipped.",
		}),
		operations: Schema.Array(RunOperation)
			.annotate({
				description: "The ordered operations, possibly none. Ids are unique within the plan.",
			})
			.check(
				Schema.makeFilter(
					(operations: ReadonlyArray<RunOperation>) => {
						const seen = new Set<string>();
						for (const operation of operations) {
							if (seen.has(operation.id)) {
								return `operation id "${operation.id}" appears more than once`;
							}
							seen.add(operation.id);
						}
						return undefined;
					},
					{ description: "Operation ids are unique within the plan." },
				),
			),
	}).annotate({
		title: "Silk plan",
		description: "A plan for the silk-action executor: what to check out and the operations to run, in order.",
	}),
) {}

/**
 * Decodes an unknown value into a {@link Plan}, strictly: an unknown key
 * anywhere is an error.
 */
export const decodePlan: (input: unknown) => Effect.Effect<Plan, Schema.SchemaError> = Schema.decodeUnknownEffect(
	Plan,
	{
		onExcessProperty: "error",
	},
);

/** What {@link issuePaths} shows in place of a key the contract does not define. */
export const OTHER_KEY = "(other key)";

/** Every key the plan contract defines, at any depth. */
const KNOWN_KEYS: ReadonlySet<string> = new Set([
	...Object.keys(Plan.fields),
	...Object.keys(PlanCheckout.fields),
	...Object.keys(RunOperation.fields),
]);

const toStandard = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Where a plan failed to decode: one dotted path per distinct failing
 * location, in the order the decoder reported them, and nothing else.
 *
 * @remarks
 * A plan may be untrusted input, and the paths go to the log and the job
 * summary, so no value from the document appears: not the value that failed,
 * not the decoder's message (which can quote it), and not a key the contract
 * does not define (an unknown key, an `env` name), which shows as
 * {@link OTHER_KEY}. What remains is the contract's own key names, array
 * indexes, and `the plan itself` for a document that is not an object.
 */
export const issuePaths = (error: Schema.SchemaError): ReadonlyArray<string> => {
	const paths = toStandard(error.issue).issues.map(({ path }) =>
		path === undefined || path.length === 0
			? "the plan itself"
			: path
					.map((entry) => {
						const segment = typeof entry === "object" ? entry.key : entry;
						if (typeof segment === "number") return String(segment);
						return typeof segment === "string" && KNOWN_KEYS.has(segment) ? segment : OTHER_KEY;
					})
					.join("."),
	);
	return [...new Set(paths)];
};
