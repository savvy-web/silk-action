/**
 * The run result: what the action reports it did, as the same document in the
 * `run-finished` event, the `result` output and the job summary.
 *
 * @remarks
 * Ids, conclusions, exit codes, durations, the checked-out ref and sha, and the names, versions and closed
 * words of what setup did (the package manager's integrity as the plan gave it, `verified`, the install's mode and
 * cache outcome) only. No field here carries command output: the runner masks secrets in its own
 * log but cannot mask a body this action posts elsewhere, so output never
 * leaves the runner.
 *
 * @module contract/result
 */

import { Schema } from "effect";
import { ResultIdentity } from "./identity.js";
import {
	ExactVersion,
	Integrity,
	MAX_TOOLS,
	PackageManagerName,
	RuntimeName,
	ToolName,
	ToolVersion,
	toolKind,
} from "./setup.js";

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

/**
 * What the setup phase did: names, exact versions, an integrity, a verdict on it
 * and closed words only. Every string is a closed set or a pattern of the plan's
 * own, so no field can carry install output or any other free text.
 */
const SetupResult = Schema.Struct({
	runtimes: Schema.Array(
		Schema.Struct({
			name: RuntimeName,
			version: ExactVersion,
		}).annotate({ description: "A runtime that was set up." }),
	).annotate({ description: "The runtimes that were set up, in the order they finished. Empty when none had." }),
	packageManager: Schema.optionalKey(
		Schema.Struct({
			name: PackageManagerName,
			version: ExactVersion,
			integrity: Schema.optionalKey(Integrity).annotateKey({
				description:
					"The integrity the plan gave for the package manager, echoed as given. It says what was asked for. verified says whether anything was checked against it. Absent when the plan named none.",
			}),
			verified: Schema.Boolean.annotate({
				description:
					"True only when the plan gave an integrity and the package was checked against it: a fresh download that hashed to it, or a tool-cache entry whose record holds it. False when the plan gave none, and for bun, which is the runtime. The record is a note of what was verified when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it.",
			}),
		}).annotate({ description: "The package manager that was set up." }),
	).annotateKey({ description: "Absent when none was named or it did not finish." }),
	install: Schema.optionalKey(
		Schema.Struct({
			mode: Schema.Literals(["frozen", "update"]).annotate({ description: "How the install ran." }),
			ignoreScripts: Schema.Boolean.annotate({ description: "Whether lifecycle scripts were skipped." }),
			cache: Schema.Literals(["exact", "partial", "miss", "off"]).annotate({
				description:
					"How the cache served the install: exact (the store of this very key), partial (any other hit: an older store of the same identity, as after a lockfile change, or one from another namespace, or a hit the service did not name), miss (nothing restored, and also a restore that failed or a store that could not be placed because HOME is not set), or off when the plan named no cache.",
			}),
		}).annotate({ description: "The dependency install that finished." }),
	).annotateKey({ description: "Absent when none was named or it did not finish." }),
	tools: Schema.optionalKey(
		Schema.Array(
			Schema.Union([
				Schema.Struct({
					kind: toolKind("biome"),
					version: ExactVersion,
					source: Schema.Literals(["plan", "config"]).annotate({
						description: "Where the version came from: the plan named it, or the repository's own configuration did.",
					}),
				}).annotate({ description: "Biome, set up at this version." }),
				Schema.Struct({
					kind: toolKind("bats"),
					version: ExactVersion,
					libraries: Schema.Struct({
						"bats-support": Schema.optionalKey(ExactVersion),
						"bats-assert": Schema.optionalKey(ExactVersion),
						"bats-file": Schema.optionalKey(ExactVersion),
						"bats-mock": Schema.optionalKey(ExactVersion),
					}).annotate({
						description:
							"The helper libraries that were installed, each at its exact version. Empty when none was named.",
					}),
				}).annotate({ description: "BATS, set up at this version, with the helper libraries installed beside it." }),
				Schema.Struct({
					kind: toolKind("download"),
					name: ToolName,
					version: ToolVersion,
					verified: Schema.Boolean.annotate({
						description:
							"True only when the plan gave a sha256 and the download was checked against it: a fresh download that hashed to it, or a tool-cache entry whose record holds it. False when the plan gave none. The record is a note of what was verified when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it.",
					}),
				}).annotate({ description: "A downloaded tool, set up under this name and version." }),
				Schema.Struct({
					kind: toolKind("build"),
					name: ToolName,
					version: ToolVersion,
					origin: Schema.Literals(["runner", "cache", "build"]).annotate({
						description:
							"Where the tree the commands got came from: runner (it was already on the runner and passed its check), cache (an entry was restored and passed its check) or build (it was built in this run).",
					}),
					cache: Schema.Literals(["hit", "miss", "off"]).annotate({
						description:
							"What the cache answered: hit (an entry was restored, even when it then failed its check and was built again), miss (it was asked and gave nothing, or failed) or off (it was not asked: the plan has no cache, or the tree was already on the runner).",
					}),
				}).annotate({ description: "A tool the plan builds, set up under this name and version." }),
			]),
		)
			.annotate({
				description:
					"The tools that were set up, in the order they finished, which is the order of the plan's list. A tool that did not finish is not in it.",
			})
			.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TOOLS)),
	).annotateKey({ description: "Absent when the plan named no tool or none finished." }),
}).annotate({
	description:
		"What the setup phase finished: runtimes, a package manager, an install and tools, by name and exact version. After a failed setup it holds what finished.",
});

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
		setup: Schema.optionalKey(SetupResult).annotateKey({
			description: "Absent when the plan named no setup, or the run stopped before the setup phase.",
		}),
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
