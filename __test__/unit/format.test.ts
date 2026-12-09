import { assert, describe, it } from "@effect/vitest";
import { ResultIdentity } from "../../src/contract/identity.js";
import { OperationResult, RunResult } from "../../src/contract/result.js";
import {
	buildRunSummary,
	buildSummaryPanel,
	formatDecodedInputs,
	formatDuration,
	formatDurationLine,
	formatGreeting,
	formatSkipped,
	formatSummaryDegraded,
	operationLine,
	resultLines,
	runContextLines,
} from "../../src/format.js";
import { initialOutputs } from "../../src/schema/outputs.js";

const inputs = { name: "world", guests: [], emphatic: false, writeSummary: true, dryRun: false };

describe("formatGreeting", () => {
	it("renders the plain greeting", () => {
		assert.strictEqual(formatGreeting("world", [], false), "Hello, world.");
	});

	it("renders the emphatic greeting", () => {
		assert.strictEqual(formatGreeting("world", [], true), "Hello, world!");
	});

	it("greets guests as prose: one, then a serial list", () => {
		assert.strictEqual(formatGreeting("world", ["Ada"], false), "Hello, world and Ada.");
		assert.strictEqual(formatGreeting("world", ["Ada", "Grace"], true), "Hello, world, Ada and Grace!");
	});
});

describe("buildSummaryPanel", () => {
	it("carries the same rendered greeting the log line shows", () => {
		// The single-rendering-surface invariant: panel cell and log line both
		// come from formatGreeting, so they cannot disagree.
		const greeting = formatGreeting("panel", [], true);
		const panel = buildSummaryPanel({ ...initialOutputs, greeting });
		assert.include(panel, greeting);
		assert.include(panel, "Greeting Report");
	});
});

describe("log blocks", () => {
	it("opens with the run-context header and names every input", () => {
		const lines = runContextLines(inputs);
		assert.strictEqual(lines[0], "Run context:");
		assert.isTrue(lines.some((line) => line.includes("name: world")));
		assert.isTrue(lines.some((line) => line.includes("guests: (none)")));
		assert.isTrue(runContextLines({ ...inputs, guests: ["Ada", "Grace"] }).includes("  guests: Ada, Grace"));
		assert.isTrue(lines.some((line) => line.includes("dry-run: false")));
	});

	it("closes with the result header and names every output", () => {
		const lines = resultLines({ greeting: "Hello, world.", summaryWritten: true, dryRun: false });
		assert.strictEqual(lines[0], "Result:");
		assert.isTrue(lines.some((line) => line.includes("greeting: Hello, world.")));
		assert.isTrue(lines.some((line) => line.includes("summary-written: true")));
		assert.isTrue(lines.some((line) => line.includes("dry-run: false")));
	});

	it("renders the one SKIPPED shape", () => {
		assert.strictEqual(formatSkipped("Write job summary", "disabled"), "Step: Write job summary — SKIPPED: disabled");
	});

	it("renders the decoded inputs for the debug log", () => {
		assert.strictEqual(
			formatDecodedInputs(inputs),
			'Decoded inputs: {"name":"world","guests":[],"emphatic":false,"writeSummary":true,"dryRun":false}',
		);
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
});
