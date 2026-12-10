import { assert, describe, it } from "@effect/vitest";
import { PLAN_VERSION, PlanIdentity } from "../../../src/contract/identity.js";

/**
 * A tripwire for the first plan version bump. The bot answers with a plan at
 * or below the version the action sends (`docs/04-contract.md`, Versioning),
 * but today the action reads exactly one plan document. While only one exists
 * the two rules agree; the day a second is appended they do not.
 */
describe("PlanIdentity", () => {
	it("lists one plan version, until decodePlan accepts every earlier label of its major", () => {
		assert.strictEqual(
			PlanIdentity.resolvedVersions.length,
			1,
			[
				"PlanIdentity now lists more than one version.",
				"The bot may answer with any plan at or below the version the action sends, so before this ships,",
				"make decodePlan (src/contract/plan.ts) and parsePlan (src/bot/plan-source.ts) accept the $schema of",
				"every earlier label of the same major, add a test that decodes a plan for each, then update this",
				"tripwire to the new count.",
			].join(" "),
		);
		assert.strictEqual(PLAN_VERSION, "1.0");
	});
});
