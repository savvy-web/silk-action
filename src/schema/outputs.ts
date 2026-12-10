import type { ActionOutputError } from "@effected/github-actions";
import { ActionOutputs } from "@effected/github-actions";
import { Effect } from "effect";
import { RunResult } from "../contract/result.js";

/**
 * The `action.yml` output names, verbatim, as a const tuple.
 *
 * @remarks
 * The counterpart to `INPUT_NAMES`; the suite parses `action.yml` and
 * records what {@link emitOutputs} actually writes, and both must equal this
 * list.
 */
export const OUTPUT_NAMES = ["conclusion", "result"] as const;

/**
 * A single `action.yml` output name.
 */
export type OutputName = (typeof OUTPUT_NAMES)[number];

/**
 * Publishes every `action.yml` output once per call, from a run result.
 *
 * @remarks
 * `conclusion` is a flat string via `set`; `result` is the structured contract
 * via `setJson`, which takes the schema as its ENCODER: the same `RunResult`
 * `schemastore.config.ts` publishes a JSON Schema document from, so the emitted
 * payload and the committed document cannot disagree.
 *
 * Called with `emptyResult` (the baseline that says nothing ran) before any
 * work, and again with each result as it lands. Each call replaces the last, so
 * the latest result always describes the most work.
 */
export const emitOutputs = (result: RunResult): Effect.Effect<void, ActionOutputError, ActionOutputs> =>
	Effect.gen(function* () {
		const outputs = yield* ActionOutputs;
		yield* outputs.set("conclusion", result.conclusion);
		yield* outputs.setJson("result", result, RunResult);
	});
