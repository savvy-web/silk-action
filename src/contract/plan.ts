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
 * numbers use the integer and bound checks. The rules JSON Schema cannot state
 * are custom checks that the generator leaves out of the document and the
 * decoder still enforces: unique operation ids (a check on `operations`), and
 * the rules of the setup and cache sections (a runtime name once, what a
 * package manager or an install needs, a cache that can do nothing).
 *
 * @module contract/plan
 */

import type { Effect } from "effect";
import { Schema, SchemaIssue } from "effect";
import { PlanIdentity } from "./identity.js";
import * as setupContract from "./setup.js";
import { PlanCache, PlanSetup } from "./setup.js";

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
		setup: Schema.optionalKey(PlanSetup).annotateKey({
			description:
				"What to set up after the checkout and before the operations: runtimes, a package manager, an install. Absent means nothing is set up.",
		}),
		cache: Schema.optionalKey(PlanCache).annotateKey({
			description: "The dependency cache the install reads and writes. Needs setup.install. Absent means no cache.",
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
	})
		.annotate({
			title: "Silk plan",
			description:
				"A plan for the silk-action executor: what to check out, what to set up, and the operations to run, in order.",
		})
		.check(
			Schema.makeFilter(
				(plan) =>
					plan.cache !== undefined && plan.setup?.install === undefined
						? { path: ["cache"], issue: "cache needs setup.install" }
						: undefined,
				{ description: "A cache needs setup.install: the cache is the install's." },
			),
		),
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

/** The most characters of a key the contract does not define that {@link issuePaths} carries. */
export const MAX_KEY_LENGTH = 64;

/** What {@link issuePaths} appends to a key it cut at {@link MAX_KEY_LENGTH}. */
export const KEY_ELLIPSIS = "\u2026";

/**
 * One step of where a plan failed to decode.
 *
 * @remarks
 * `Key` is a name the contract defines. `Index` is a position in an array.
 * `Other` is a key the contract does not define (an unknown key, an `env`
 * name): the plan's own text, so it is carried as data for each sink to make
 * inert, bounded here by {@link boundKey}.
 *
 * **The test for `Key` is by name, not by position.** The set of names is every
 * field of {@link Plan}, {@link PlanCheckout}, {@link RunOperation} and the setup and cache classes, read from
 * their schemas, whatever the depth. So a misplaced contract name (a top-level
 * `command`) or an `env` variable that is called like a field (`id`) is a `Key`
 * and is shown unquoted, like a field; any other name is `Other` and is shown
 * quoted. Either way the text is one the contract itself spells, so it is inert.
 * A position-aware test would need the nesting of the contract written down a
 * second time, beside the schemas that already state it.
 */
export type PathSegment =
	| { readonly _tag: "Key"; readonly name: string }
	| { readonly _tag: "Index"; readonly index: number }
	| { readonly _tag: "Other"; readonly name: string };

/** Where a plan failed to decode, from the document's root. Empty is the plan itself (it is not an object). */
export type IssuePath = ReadonlyArray<PathSegment>;

/** The field names of every schema in `module` that has fields (every `Schema.Class` and struct it exports). */
const fieldNamesOf = (module: Record<string, unknown>): ReadonlyArray<string> =>
	Object.values(module).flatMap((exported) => {
		const fields = (exported as { readonly fields?: unknown } | null)?.fields;
		return typeof fields === "object" && fields !== null ? Object.keys(fields) : [];
	});

/**
 * Every key the plan contract defines, at any depth.
 *
 * @remarks
 * The setup and cache classes are read from everything `./setup.js` exports, so a class added there is known without
 * being listed. The classes of this file are listed; `plan.test.ts` fails when one of them (or any class of either
 * module) has a field that is missing here, since a missing key would show a contract name quoted as if it were the
 * plan's own text.
 */
export const KNOWN_KEYS: ReadonlySet<string> = new Set([
	...Object.keys(Plan.fields),
	...Object.keys(PlanCheckout.fields),
	...Object.keys(RunOperation.fields),
	...fieldNamesOf(setupContract),
]);

/**
 * A key from the plan, bounded: at most {@link MAX_KEY_LENGTH} characters
 * (Unicode code points, so a surrogate pair is never cut in two), and when it
 * was longer, those characters then {@link KEY_ELLIPSIS}. An empty key stays
 * empty.
 */
export const boundKey = (key: string): string => {
	const characters = Array.from(key);
	return characters.length <= MAX_KEY_LENGTH ? key : `${characters.slice(0, MAX_KEY_LENGTH).join("")}${KEY_ELLIPSIS}`;
};

const toStandard = SchemaIssue.makeFormatterStandardSchemaV1();

const segmentOf = (entry: PropertyKey | { readonly key: PropertyKey }): PathSegment => {
	const key = typeof entry === "object" ? entry.key : entry;
	if (typeof key === "number") return { _tag: "Index", index: key };
	// A property key from a JSON document is a string; `String` also covers a symbol the types allow.
	const name = String(key);
	return KNOWN_KEYS.has(name) ? { _tag: "Key", name } : { _tag: "Other", name: boundKey(name) };
};

/**
 * Where a plan failed to decode: one path per distinct failing location, in
 * the order the decoder reported them, and nothing else.
 *
 * @remarks
 * A plan may be untrusted input, so no value from the document appears: not
 * the value that failed, and not the decoder's message (which can quote it).
 * What remains is structure: the contract's own key names, array indexes, and
 * keys the contract does not define, carried as `Other` data and bounded by
 * {@link boundKey}. This module only describes the failure; every sink decides
 * how to make an `Other` key inert where it renders it (see `format.ts`).
 */
export const issuePaths = (error: Schema.SchemaError): ReadonlyArray<IssuePath> => {
	const seen = new Set<string>();
	const paths: Array<IssuePath> = [];
	for (const { path } of toStandard(error.issue).issues) {
		const segments = (path ?? []).map(segmentOf);
		const identity = JSON.stringify(segments);
		if (!seen.has(identity)) {
			seen.add(identity);
			paths.push(segments);
		}
	}
	return paths;
};
