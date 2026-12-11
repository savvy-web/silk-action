import { assert, describe, it } from "@effect/vitest";
import { Option, Redacted } from "effect";
import { ResultIdentity } from "../../src/contract/identity.js";
import type { IssuePath } from "../../src/contract/plan.js";
import { boundKey } from "../../src/contract/plan.js";
import { OperationResult, RunResult } from "../../src/contract/result.js";
import {
	buildPlanFailedSummary,
	buildRunSummary,
	formatCacheProblem,
	formatCacheRestored,
	formatCacheSaved,
	formatCacheStateUnsaved,
	formatCacheUnlocated,
	formatCheckedOut,
	formatDecodedInputs,
	formatDuration,
	formatDurationLine,
	formatPlanInvalid,
	formatPlanPath,
	formatPlanResolved,
	formatRunFailed,
	formatSetUp,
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

	it("names what was set up, by name and exact version", () => {
		assert.strictEqual(formatSetUp({ runtimes: [] }), "Set up nothing");
		assert.strictEqual(
			formatSetUp({
				runtimes: [
					{ name: "node", version: "22.11.0" },
					{ name: "bun", version: "1.1.0" },
				],
				packageManager: { name: "pnpm", version: "10.0.0", verified: false },
				install: { mode: "frozen", ignoreScripts: true, cache: "off" },
			}),
			"Set up node 22.11.0, bun 1.1.0, pnpm 10.0.0, install (frozen)",
		);
		// The tools come last, after the install, as they are set up.
		assert.strictEqual(
			formatSetUp({
				runtimes: [{ name: "node", version: "22.11.0" }],
				install: { mode: "update", ignoreScripts: false, cache: "off" },
				tools: [{ kind: "biome", version: "2.3.14", source: "plan" }],
			}),
			"Set up node 22.11.0, install (update), biome 2.3.14",
		);
		assert.strictEqual(
			formatSetUp({ runtimes: [], tools: [{ kind: "biome", version: "2.3.14", source: "plan" }] }),
			"Set up biome 2.3.14",
		);
	});

	it("says when the Biome version was detected from the repository, and says nothing more for one the plan named", () => {
		assert.strictEqual(
			formatSetUp({ runtimes: [], tools: [{ kind: "biome", version: "2.6.9", source: "config" }] }),
			"Set up biome 2.6.9 (from the repository)",
		);
		assert.strictEqual(
			formatSetUp({
				runtimes: [],
				tools: [
					{ kind: "biome", version: "2.6.9", source: "config" },
					{ kind: "bats", version: "1.14.0", libraries: {} },
				],
			}),
			"Set up biome 2.6.9 (from the repository), bats 1.14.0",
		);
	});

	it("names a download by its name and version, in the order the tools finished", () => {
		assert.strictEqual(
			formatSetUp({
				runtimes: [],
				tools: [{ kind: "download", name: "actionlint", version: "1.7.9", verified: false }],
			}),
			"Set up actionlint 1.7.9",
		);
		assert.strictEqual(
			formatSetUp({
				runtimes: [],
				tools: [
					{ kind: "biome", version: "2.3.14", source: "plan" },
					{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
					{ kind: "bats", version: "1.14.0", libraries: {} },
				],
			}),
			"Set up biome 2.3.14, actionlint 1.7.9, bats 1.14.0",
		);
	});

	it("names bats and the libraries installed with it, in the order the tools finished", () => {
		assert.strictEqual(
			formatSetUp({ runtimes: [], tools: [{ kind: "bats", version: "1.14.0", libraries: {} }] }),
			"Set up bats 1.14.0",
		);
		assert.strictEqual(
			formatSetUp({
				runtimes: [],
				tools: [
					{ kind: "biome", version: "2.3.14", source: "plan" },
					{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0", "bats-mock": "1.2.5" } },
				],
			}),
			"Set up biome 2.3.14, bats 1.14.0 (bats-support 0.3.0, bats-mock 1.2.5)",
		);
		// The list's order is the headline's order.
		assert.strictEqual(
			formatSetUp({
				runtimes: [],
				tools: [
					{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0" } },
					{ kind: "biome", version: "2.3.14", source: "plan" },
				],
			}),
			"Set up bats 1.14.0 (bats-support 0.3.0), biome 2.3.14",
		);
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

	it("renders a name with a lone carriage return on one row", () => {
		const summary = buildRunSummary(
			result("success", [new OperationResult({ id: "a", conclusion: "success", exitCode: 0, durationMs: 1 })]),
			{ a: "build\rtest" },
		);
		// A lone carriage return is a line ending to Markdown too, so it is a space like the others.
		assert.notInclude(summary, "\r");
		assert.strictEqual(rowsOf(summary).length, 3);
		assert.include(rowsOf(summary)[2] ?? "", "`build test`");
	});
});

/**
 * Where a plan failed, with this text as an `env` key the contract does not
 * define. The segment is built as `issuePaths` builds it: bounded.
 */
const envKeyPath = (name: string): IssuePath => [
	{ _tag: "Key", name: "operations" },
	{ _tag: "Index", index: 0 },
	{ _tag: "Key", name: "env" },
	{ _tag: "Other", name: boundKey(name) },
];

/** What a plan author can write as a key, to test every sink with. */
const HOSTILE_KEYS: ReadonlyArray<readonly [label: string, key: string]> = [
	["a newline then an error command", "a\n::error::x"],
	["a stop-commands command", "::stop-commands::x"],
	["an escaped newline then a warning command", "%0A::warning::x"],
	["a carriage return then a command", "a\r::add-mask::x"],
	["a legacy command", "##[error]x"],
	["10 kB of text", "x".repeat(10_000)],
	["backticks", "``a`b```"],
	["a script tag", "<script>alert(1)</script>"],
	["a pipe", "a|b"],
	["a mention", "@octocat"],
	["an issue reference and a shortcode", "#123 :tada:"],
	["a right-to-left override", "a\u202eb"],
	["line and paragraph separators", "a\u2028b\u2029c"],
	["DEL and NEL", "a\u007fb\u0085c"],
	["a zero-width space inside a name", "i\u200bd"],
	["64 control characters", "\u0001".repeat(64)],
	["an empty key", ""],
];

describe("formatPlanPath", () => {
	it("joins the contract's own keys and indexes with dots, and shows the plan itself for the empty path", () => {
		assert.strictEqual(
			formatPlanPath([
				{ _tag: "Key", name: "operations" },
				{ _tag: "Index", index: 2 },
				{ _tag: "Key", name: "timeoutSeconds" },
			]),
			"operations.2.timeoutSeconds",
		);
		assert.strictEqual(formatPlanPath([]), "the plan itself");
	});

	it("shows a key the contract does not define as a JSON string, so the author sees it exactly", () => {
		assert.strictEqual(formatPlanPath(envKeyPath("FOO")), 'operations.0.env."FOO"');
		assert.strictEqual(formatPlanPath(envKeyPath("")), 'operations.0.env.""');
		assert.strictEqual(formatPlanPath(envKeyPath("a\nb")), 'operations.0.env."a\\nb"');
		// `##\u005b` is JSON's own spelling of `##[`: a reader decodes it to the key as written.
		assert.strictEqual(formatPlanPath(envKeyPath("##[error]x")), 'operations.0.env."##\\u005berror]x"');
		assert.strictEqual(JSON.parse('"##\\u005berror]x"'), "##[error]x");
	});

	for (const [label, key] of HOSTILE_KEYS) {
		it(`stays one bounded line for a key that is ${label}`, () => {
			const text = formatPlanPath(envKeyPath(key));
			assert.notMatch(text, /[\r\n\u2028\u2029]/);
			// Fixed text, quotes, at most 64 characters at 6 characters each (`\uXXXX`), and the ellipsis.
			assert.isAtMost(text.length, "operations.0.env.".length + 2 + 64 * 6 + 1);
			// The key is shown, quoted: it is the offending text, so the author must see it. Read back as
			// JSON it is the key the plan wrote (bounded), whatever was spelled as an escape.
			const shown = text.slice("operations.0.env.".length);
			assert.strictEqual(JSON.parse(shown), boundKey(key));
			// No `##[` (the runner's legacy command syntax, read anywhere in a line) comes from a plan.
			assert.notInclude(text, "##[");
		});
	}
});

/** Every character `formatPlanPath` must not leave raw: C0 (JSON escapes these), DEL, C1, separators, bidi, zero-width and look-alike spaces. */
const INVISIBLES: ReadonlyArray<number> = [
	...Array.from({ length: 0x20 }, (_, at) => at),
	...Array.from({ length: 0x21 }, (_, at) => 0x7f + at),
	0x061c,
	0x200b,
	0x200c,
	0x200d,
	0x200e,
	0x200f,
	0x2028,
	0x2029,
	...Array.from({ length: 5 }, (_, at) => 0x202a + at),
	0x2060,
	...Array.from({ length: 4 }, (_, at) => 0x2066 + at),
	0xfeff,
	// The kit's set is wider than the one this file used to carry: a no-break space, a soft hyphen, the braille
	// blank, and other spaces all look like nothing or like a space.
	0xa0,
	0xad,
	0x2003,
	0x2800,
	0x3000,
];

describe("formatPlanPath, invisible characters", () => {
	it("spells each of them as a \\uXXXX escape and shows no raw one", () => {
		for (const code of INVISIBLES) {
			const char = String.fromCodePoint(code);
			const text = formatPlanPath(envKeyPath(`a${char}b`));
			assert.notInclude(text, char, `U+${code.toString(16)} is raw`);
			assert.strictEqual(JSON.parse(text.slice("operations.0.env.".length)), `a${char}b`);
			if (code >= 0x7f) {
				assert.include(text, `a\\u${code.toString(16).padStart(4, "0")}b`);
			}
		}
	});

	it("leaves visible text alone, accents and emoji included", () => {
		assert.strictEqual(formatPlanPath(envKeyPath("caf\u00e9 \u{1F600}")), 'operations.0.env."caf\u00e9 \u{1F600}"');
	});

	it("keeps the rendered key within 12 characters a code point, so the bound on the key bounds the line", () => {
		// 6 for a code point in the BMP (`\uXXXX`), 12 for one outside it (a surrogate pair of escapes): the kit spells
		// a private-use character of the astral planes as two escapes, where the old set left it raw.
		const limit = "operations.0.env.".length + 2 + 64 * 12 + "\u2026".length;
		const bmp = formatPlanPath(envKeyPath("\u0001".repeat(10_000)));
		const astral = formatPlanPath(envKeyPath("\u{F0000}".repeat(10_000)));
		assert.isAtMost(bmp.length, limit);
		assert.isAtMost(astral.length, limit);
		assert.isAbove(
			astral.length,
			"operations.0.env.".length + 2 + 64 * 6 + 1,
			"an astral key is the worst case, not the BMP one",
		);
		assert.match(astral, /^[ -~\u2026]*$/u, "only printable ASCII and the ellipsis: no raw private-use character");
	});
});

describe("formatPlanInvalid", () => {
	const at = (...names: ReadonlyArray<string>): ReadonlyArray<IssuePath> =>
		names.map((name) => [{ _tag: "Key", name }]);

	it("names where the plan failed, bounded to five paths", () => {
		assert.strictEqual(formatPlanInvalid([]), "The plan is not valid.");
		assert.strictEqual(formatPlanInvalid(at("id", "checkout")), "The plan is not valid at id, checkout.");
		assert.strictEqual(
			formatPlanInvalid(at("a", "b", "c", "d", "e", "f", "g")),
			"The plan is not valid at a, b, c, d, e and 2 more.",
		);
	});
});

describe("buildPlanFailedSummary", () => {
	it("shows a failure that is not about the plan's content as its own message", () => {
		assert.strictEqual(
			buildPlanFailedSummary({ message: "The bot has no such plan." }),
			"## Silk: failure\n\nThe bot has no such plan.",
		);
		assert.strictEqual(
			buildPlanFailedSummary({ message: "The plan is not valid.", paths: [] }),
			"## Silk: failure\n\nThe plan is not valid.",
		);
	});

	it("shows each path as inline code, the plan itself as plain text", () => {
		assert.strictEqual(
			buildPlanFailedSummary({
				message: "ignored",
				paths: [[{ _tag: "Key", name: "id" }], envKeyPath("FOO"), []],
			}),
			'## Silk: failure\n\nThe plan is not valid at `id`, `operations.0.env."FOO"`, the plan itself.',
		);
	});

	for (const [label, key] of HOSTILE_KEYS) {
		it(`holds a key that is ${label} inside one code span, and nothing else of it`, () => {
			const summary = buildPlanFailedSummary({ message: "ignored", paths: [envKeyPath(key)] });
			const [heading, sentence, ...rest] = summary.split("\n\n");
			assert.strictEqual(heading, "## Silk: failure");
			assert.deepStrictEqual(rest, []);
			// One line: nothing the key holds starts a new block (a heading, a list, a table row, a fence).
			assert.notMatch(sentence ?? "", /[\r\n]/);
			// The sentence is fixed text around exactly one code span.
			const span = /^The plan is not valid at (`+) ?(.*?) ?\1\.$/.exec(sentence ?? "");
			assert.isNotNull(span, sentence);
			const [, delimiter = "", content = ""] = span ?? [];
			// The span's content is the path as plain text, and no run of backticks in it can close the span.
			assert.strictEqual(content, formatPlanPath(envKeyPath(key)));
			const longestRun = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
			assert.isAbove(delimiter.length, longestRun);
			// Heading, blank line, fixed text, a delimiter either side (the key's longest backtick run is
			// at most 5 here), the bounded path (as in `formatPlanPath`) and the full stop.
			const path = "operations.0.env.".length + 2 + 64 * 6 + 1;
			assert.isAtMost(
				summary.length,
				"## Silk: failure\n\n".length + "The plan is not valid at ".length + 2 * 6 + path + 1,
			);
		});
	}
});

describe("the dependency cache lines", () => {
	const restored = (outcome: "exact" | "partial" | "miss" | "off", matched?: string) => ({
		outcome,
		state: Option.none(),
		matched: matched === undefined ? Option.none<string>() : Option.some(matched),
		problem: Option.none(),
	});

	it("a partial hit the service did not name says so, and prints no key as if it were the match", () => {
		const line = formatCacheRestored(restored("partial"));
		assert.strictEqual(line, "Dependency cache: restored a store, the cache service did not say which entry");
	});

	it("names the outcome and, for a hit, the key that matched", () => {
		assert.strictEqual(formatCacheRestored(restored("exact", "k1")), "Dependency cache: exact hit on k1");
		assert.strictEqual(
			formatCacheRestored(restored("partial", "k2")),
			"Dependency cache: restored the newest store from k2",
		);
		assert.strictEqual(formatCacheRestored(restored("miss")), "Dependency cache: miss, nothing was restored");
	});

	it("a problem is the operation, the reason and the status, and nothing the backend said", () => {
		assert.strictEqual(
			formatCacheProblem({ operation: "restore", reason: "refused", status: 503 }),
			"Dependency cache: could not restore the store (refused with status 503). The install runs without it.",
		);
		assert.strictEqual(
			formatCacheProblem({ operation: "save", reason: "transferFailed" }),
			"Dependency cache: could not save the store (transferFailed). The next run will not find this store.",
		);
		assert.strictEqual(
			formatCacheProblem({ operation: "key", reason: "lockfile" }),
			"Dependency cache: could not work out the store's key (lockfile). The install runs without it.",
		);
		assert.include(
			formatCacheProblem({ operation: "restore", reason: "misconfigured" }),
			"only reachable from a `uses:` step",
		);
	});

	it("a timeout names the operation and the ten minutes it was abandoned after", () => {
		assert.strictEqual(
			formatCacheProblem({ operation: "restore", reason: "timedOut" }),
			"Dependency cache: the restore timed out after 10 minutes and was abandoned. The install runs without it.",
		);
		assert.strictEqual(
			formatCacheProblem({ operation: "save", reason: "timedOut" }),
			"Dependency cache: the save timed out after 10 minutes and was abandoned. The next run will not find this store.",
		);
	});

	it("a save says where the store went or why nothing was saved", () => {
		assert.strictEqual(
			formatCacheSaved({ _tag: "Saved", key: "k", result: "written" }),
			"Dependency cache: wrote the store under k",
		);
		assert.strictEqual(
			formatCacheSaved({ _tag: "Saved", key: "k", result: "exists" }),
			"Dependency cache: not written, an entry already exists under k",
		);
		assert.strictEqual(
			formatCacheSaved({ _tag: "Skipped", reason: "notInstalled" }),
			"Dependency cache: not saved, the install did not finish",
		);
		assert.strictEqual(
			formatCacheSaved({ _tag: "Skipped", reason: "restoredExactly" }),
			"Dependency cache: not saved, the store was restored exactly and has nothing to add",
		);
		assert.strictEqual(
			formatCacheSaved({ _tag: "Skipped", reason: "emptyStore" }),
			"Dependency cache: not saved, the store directory is empty or missing",
		);
		assert.strictEqual(
			formatCacheSaved({ _tag: "Failed", problem: { operation: "save", reason: "unreachable" } }),
			"Dependency cache: could not save the store (unreachable). The next run will not find this store.",
		);
	});

	it("a home directory that is not set skips the cache, in plain words", () => {
		assert.include(formatCacheUnlocated(), "HOME is not set");
	});

	it("state that could not be written says the store may not be saved", () => {
		assert.include(formatCacheStateUnsaved(), "may not be saved");
	});
});
