/**
 * This repository's `action.yml`, decoded by the kit, and the runner-shaped
 * input environment built from it.
 *
 * Helper code only, never a test (see `__test__/CLAUDE.md`).
 *
 * @remarks
 * The decode, the runner-shaped environment and the name comparison are the
 * kit's `ActionManifest` (`decodeResult`, `runnerInputs`, `diff`). This file
 * only points them at the repo's own manifest, and adds one guard the kit's
 * `runnerInputs` does not have: a supplied name the manifest does not declare
 * throws, because the runner would drop it and a test relying on it would be
 * testing nothing.
 *
 * No relative imports: `pnpm local` loads this file through Node's type
 * stripping.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ActionManifest } from "@effected/github-actions";
import { Result } from "effect";

/** The repository's own `action.yml`. */
const MANIFEST_PATH = fileURLToPath(new URL("../../action.yml", import.meta.url));

/** The repository's own manifest, decoded once. A manifest that does not decode throws, which is the loud failure a test wants. */
export const manifest: ActionManifest = Result.getOrThrow(
	ActionManifest.decodeResult(readFileSync(MANIFEST_PATH, "utf8")),
);

/**
 * The input environment a real runner builds for this repository's manifest:
 * every declared input present, carrying the supplied value, else its manifest
 * default, else `""`. Throws on a supplied name the manifest does not declare.
 */
export const runnerInputs = (supplied: Readonly<Record<string, string>> = {}): Record<string, string> => {
	const { undeclaredInputs } = ActionManifest.diff(manifest, { inputs: Object.keys(supplied) });
	if (undeclaredInputs.length > 0) {
		throw new Error(`runnerInputs: not declared in action.yml: ${undeclaredInputs.join(", ")}`);
	}
	return ActionManifest.runnerInputs(manifest, supplied);
};
