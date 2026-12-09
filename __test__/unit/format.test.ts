import { assert, describe, it } from "@effect/vitest";
import { Option, Redacted } from "effect";
import { ResultIdentity } from "../../src/contract/identity.js";
import { OperationResult, RunResult } from "../../src/contract/result.js";
import {
	buildRunSummary,
	formatCheckedOut,
	formatDecodedInputs,
	formatDuration,
	formatDurationLine,
	formatPlanResolved,
	formatRunFailed,
	formatSkipped,
	formatSummaryDegraded,
	operationLine,
} from "../../src/format.js";

const secret = "ghs_distinctive-token-value";

describe("formatSkipped", () => {
	it("renders the one SKIPPED shape", () => {
		assert.strictEqual(
			formatSkipped("Checkout", "the plan has no checkout section"),
			"Step: Checkout — SKIPPED: the plan has no checkout section",
		);
	});
});

describe("formatDecodedInputs", () => {
	it("renders an inline plan by its size in bytes, never its content", () => {
		const json = '{"id":"pln_é"}';
		const line = formatDecodedInputs({ plan: { _tag: "Inline", json }, token: Option.none() });
		assert.strictEqual(
			line,
			`Decoded inputs: plan: inline (${new TextEncoder().encode(json).length} bytes); token: not set`,
		);
		assert.notInclude(line, "pln_");
	});

	it("renders a remote plan by its id and api-url", () => {
		const line = formatDecodedInputs({
			plan: { _tag: "Remote", planId: "pln_1", apiUrl: "https://bot.example" },
			token: Option.none(),
		});
		assert.strictEqual(line, "Decoded inputs: plan-id: pln_1; api-url: https://bot.example; token: not set");
	});

	it("says whether a token was given and never what it is", () => {
		const line = formatDecodedInputs({
			plan: { _tag: "Inline", json: "{}" },
			token: Option.some(Redacted.make(secret)),
		});
		assert.include(line, "token: set");
		assert.notInclude(line, secret);
	});
});

describe("run headlines", () => {
	it("names the resolved plan and counts its operations", () => {
		assert.strictEqual(formatPlanResolved("pln_1", 3), "Plan resolved: pln_1 (3 operations)");
		assert.strictEqual(formatPlanResolved("pln_1", 1), "Plan resolved: pln_1 (1 operation)");
		assert.strictEqual(formatPlanResolved("pln_1", 0), "Plan resolved: pln_1 (0 operations)");
	});

	it("names what was checked out", () => {
		assert.strictEqual(formatCheckedOut("refs/pull/1/head", "abc123"), "Checked out refs/pull/1/head at abc123");
	});

	it("lists the failed operations in the order given", () => {
		assert.strictEqual(formatRunFailed(["b", "a"]), "Operations failed: b, a");
	});

	it("renders the duration in seconds", () => {
		assert.strictEqual(formatDurationLine(1500), "Action completed in 1.50s");
	});
});

describe("formatDuration", () => {
	it("formats durations", () => {
		assert.strictEqual(formatDuration(310), "310 ms");
		assert.strictEqual(formatDuration(48210), "48.2 s");
	});

	it("pins the boundaries: below a second is whole milliseconds, from a second is seconds with one decimal", () => {
		assert.strictEqual(formatDuration(0), "0 ms");
		assert.strictEqual(formatDuration(999), "999 ms");
		assert.strictEqual(formatDuration(1000), "1.0 s");
		// Rounded to one decimal, so the last millisecond before a minute reads as a whole one.
		assert.strictEqual(formatDuration(59999), "60.0 s");
	});

	it("stays in seconds over a minute", () => {
		assert.strictEqual(formatDuration(60000), "60.0 s");
		assert.strictEqual(formatDuration(125340), "125.3 s");
	});

	it("rounds a fractional millisecond count before choosing the unit", () => {
		assert.strictEqual(formatDuration(310.4), "310 ms");
		// 999.6 ms rounds to 1000, which is a second, not "1000 ms".
		assert.strictEqual(formatDuration(999.6), "1.0 s");
	});
});

describe("operationLine", () => {
	it("is the name and the conclusion", () => {
		const result = new OperationResult({ id: "lint", conclusion: "skipped", durationMs: 0 });
		assert.strictEqual(operationLine(result, "Lint"), "Lint: skipped");
	});

	it("appends the exit code when there is one, zero included", () => {
		const failed = new OperationResult({ id: "t", conclusion: "failure", exitCode: 2, durationMs: 5 });
		assert.strictEqual(operationLine(failed, "Test"), "Test: failure (exit 2)");
		const passed = new OperationResult({ id: "t", conclusion: "success", exitCode: 0, durationMs: 5 });
		assert.strictEqual(operationLine(passed, "Test"), "Test: success (exit 0)");
	});
});

describe("formatSummaryDegraded", () => {
	it("is the one warning line a failed summary write logs", () => {
		assert.strictEqual(formatSummaryDegraded("disk full"), "Job summary degraded to a warning: disk full");
	});
});

describe("buildRunSummary", () => {
	const result = (conclusion: "success" | "failure", operations: ReadonlyArray<OperationResult>): RunResult =>
		new RunResult({ $schema: ResultIdentity.$id, planId: "pln_1", conclusion, phases: [], operations });

	const rowsOf = (summary: string): ReadonlyArray<string> => summary.split("\n").filter((line) => line.startsWith("|"));

	it("renders one table row per operation, using the plan's names", () => {
		const summary = buildRunSummary(
			result("failure", [
				new OperationResult({ id: "test-fast", conclusion: "failure", exitCode: 1, durationMs: 48210 }),
				new OperationResult({ id: "lint", conclusion: "skipped", durationMs: 0 }),
			]),
			{ "test-fast": "Fast tests", lint: "Lint" },
		);
		assert.strictEqual(summary.split("\n")[0], "## Silk: failure");
		const rows = rowsOf(summary);
		// header, delimiter, then one row per operation
		assert.strictEqual(rows.length, 4);
		assert.strictEqual(rows[0], "| Operation | Conclusion | Exit | Duration |");
		assert.include(rows[2] ?? "", "Fast tests");
		assert.notInclude(rows[2] ?? "", "test-fast");
		assert.include(rows[2] ?? "", "| failure | 1 | 48.2 s |");
		assert.include(rows[3] ?? "", "Lint");
		// no code: the Exit cell is empty
		assert.include(rows[3] ?? "", "| skipped |  | 0 ms |");
	});

	it("falls back to the operation id when no name is known", () => {
		const summary = buildRunSummary(
			result("success", [new OperationResult({ id: "build", conclusion: "success", exitCode: 0, durationMs: 1200 })]),
			{},
		);
		const row = rowsOf(summary)[2] ?? "";
		assert.include(row, "build");
		assert.include(row, "| success | 0 | 1.2 s |");
	});

	it("is the heading alone when there are no operations", () => {
		const summary = buildRunSummary(result("failure", []), {});
		assert.strictEqual(summary, "## Silk: failure");
	});

	it("escapes a name that holds a pipe, so it cannot shift the columns", () => {
		const summary = buildRunSummary(
			result("success", [new OperationResult({ id: "a", conclusion: "success", exitCode: 0, durationMs: 1 })]),
			{ a: "build | test" },
		);
		const row = rowsOf(summary)[2] ?? "";
		assert.include(row, "build \\| test");
		// Four cells: five unescaped pipes.
		assert.strictEqual(row.replaceAll("\\|", "").split("|").length - 1, 5);
	});

	it("renders a name that holds a backtick or markup as text, not as markdown or HTML", () => {
		const summary = buildRunSummary(
			result("success", [
				new OperationResult({ id: "a", conclusion: "success", exitCode: 0, durationMs: 1 }),
				new OperationResult({ id: "b", conclusion: "success", exitCode: 0, durationMs: 1 }),
			]),
			{ a: "x`y", b: "<img src=x onerror=1>" },
		);
		const rows = rowsOf(summary);
		// A backtick inside inline code widens the delimiter instead of ending the span.
		assert.include(rows[2] ?? "", "``x`y``");
		// Markup sits inside an inline code span, where GitHub shows it literally.
		assert.include(rows[3] ?? "", "`<img src=x onerror=1>`");
	});

	it("renders a name with line endings as one code span on one row, with no <br>", () => {
		const summary = buildRunSummary(
			result("success", [new OperationResult({ id: "a", conclusion: "success", exitCode: 0, durationMs: 1 })]),
			{ a: "build\ntest\r\nall" },
		);
		const rows = rowsOf(summary);
		// A line ending is a space, as Markdown renders it inside a code span: the row stays one line.
		assert.strictEqual(rows.length, 3);
		assert.include(rows[2] ?? "", "`build test all`");
		assert.notInclude(summary, "<br>");
	});
});
