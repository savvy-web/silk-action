import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { PlanIdentity, ResultIdentity } from "../../src/contract/identity.js";
import { manifest, runnerInputs } from "../utils/action-manifest.js";
import { startFakeBot } from "../utils/fake-bot.js";
import { startFakeCache } from "../utils/fake-cache.js";
import type { ActionRun, RunBundleOptions } from "../utils/runner.js";
import { runBundleAsync } from "../utils/runner.js";

/**
 * @module-tag int
 */

/**
 * Bundle truth: the COMMITTED `dist/` — what the runner actually executes —
 * run end to end as two real Node processes, `main` then `post`, against real
 * `bash` commands and, for the remote path, a fake bot that verifies the OIDC
 * tokens the action sends.
 *
 * @remarks
 * The unit suite runs `src/` through vitest; it can never see the bundle. The
 * `Test` workflow's dist-freshness gate proves `dist/` matches a fresh build,
 * and this suite proves that build WORKS: the entry guard fires, the default
 * runtime composes, outputs and state land in the runner files, `post` reads
 * back what `main` saved, a plan's commands run and are reported, and a
 * cancelled run leaves nothing running. Locally, run `pnpm build` first — this
 * suite tests whatever `dist/` holds.
 *
 * Every `result` output of every run is validated against the committed JSON
 * Schema document its `$schema` names, and every event body the fake bot
 * receives against the event document, through `effected schema validate` (the
 * engine lives behind `@effected/plugin`; this repo adds no JSON Schema
 * library of its own).
 */

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const distDir = `${repoRoot}dist`;
const bundles = ["main.js", "post.js"].map((file) => ({
	file,
	source: readFileSync(`${distDir}/${file}`, "utf8"),
}));

/** The committed JSON Schema document the payload names. */
const committedDocument = JSON.parse(readFileSync(`${repoRoot}schemas/${ResultIdentity.fileName}`, "utf8")) as {
	readonly $id: string;
	readonly $ref: string;
	readonly $defs: Record<string, { readonly required: ReadonlyArray<string> }>;
};

const exec = promisify(execFile);

/**
 * Asserts that a payload conforms to the committed document its own `$schema`
 * names, by running `effected schema validate` over it.
 *
 * @remarks
 * Gated on the command's exit code, which is the contract; the JSON report is
 * read only to say what failed.
 */
const assertConforms = async (payload: unknown, label: string): Promise<void> => {
	const directory = mkdtempSync(join(tmpdir(), "action-payload-"));
	try {
		const file = join(directory, "payload.json");
		writeFileSync(file, JSON.stringify(payload));
		try {
			await exec(`${repoRoot}node_modules/.bin/effected`, ["schema", "validate", file, "--format", "json"], {
				cwd: repoRoot,
			});
		} catch (error) {
			const stdout = (error as { readonly stdout?: string }).stdout ?? "";
			assert.fail(`${label} does not conform to the committed document it names: ${stdout}`);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

/** The `result` output of a run, checked against the committed document it names, then parsed. */
const resultOf = async (run: ActionRun, label: string): Promise<Record<string, unknown>> => {
	const text = run.main.outputs.result;
	assert.isString(text, `${label}: the result output was never written`);
	const result: unknown = JSON.parse(text ?? "null");
	assert.isObject(result);
	await assertConforms(result, `${label}: the result output`);
	return result as Record<string, unknown>;
};

/** The parts of an event envelope these tests read. */
const WireEvent = Schema.Struct({
	sequence: Schema.Number,
	event: Schema.Struct({ type: Schema.String, result: Schema.optionalKey(Schema.Unknown) }),
});
const wireEvents = (bodies: ReadonlyArray<unknown>) => bodies.map((body) => Schema.decodeUnknownSync(WireEvent)(body));

/** A run operation, as a plan carries it. */
interface Op {
	readonly id: string;
	readonly name?: string;
	readonly command: string;
	readonly env?: Record<string, string>;
}

/** A plan carrying these operations. */
const planOf = (operations: ReadonlyArray<Op>, id = "pln_test") => ({
	$schema: PlanIdentity.$id,
	id,
	operations: operations.map((op) => ({ kind: "run", name: op.id, ...op })),
});

/** Runs the bundle with this plan inline and nothing else. */
const runInline = (
	operations: ReadonlyArray<Op>,
	extra: Partial<Omit<RunBundleOptions, "distDir" | "inputs">> = {},
): Promise<ActionRun> =>
	runBundleAsync({ distDir, inputs: runnerInputs({ plan: JSON.stringify(planOf(operations)) }), ...extra });

/** The lines of a phase's stdout. */
const linesOf = (stdout: string): ReadonlyArray<string> => stdout.split("\n");

/** Whether a process exists (signal 0 is the probe). */
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `done` holds or the deadline passes; answers whether it held. */
const until = async (done: () => boolean, deadlineMs: number): Promise<boolean> => {
	const end = Date.now() + deadlineMs;
	while (Date.now() < end) {
		if (done()) return true;
		await sleep(50);
	}
	return done();
};

/** The pid a command wrote to this file, or `undefined` while the file is missing or empty. */
const readPid = (file: string): number | undefined => {
	try {
		const text = readFileSync(file, "utf8").trim();
		return text === "" ? undefined : Number(text);
	} catch {
		return undefined;
	}
};

describe("dist/ run as the runner runs it", () => {
	it("publishes every declared output, names the committed document, and post reads main's state", async () => {
		const { main, post } = await runInline([{ id: "hello", name: "Say hello", command: "echo hello" }]);
		assert.strictEqual(main.status, 0, main.stdout + main.stderr);
		assert.strictEqual(post.status, 0, post.stdout + post.stderr);

		// Every output action.yml declares, written by the bundle.
		assert.deepStrictEqual(Object.keys(main.outputs).sort(), [...Object.keys(manifest.outputs ?? {})].sort());
		assert.strictEqual(main.outputs.conclusion, "success");
		const result = await resultOf({ main, post }, "success");

		// The payload names the committed document, and carries exactly the
		// properties that document requires.
		assert.strictEqual(result.$schema, committedDocument.$id);
		const definition = committedDocument.$defs[committedDocument.$ref.replace("#/$defs/", "")];
		assert.isDefined(definition);
		assert.deepStrictEqual(Object.keys(result).sort(), [...(definition?.required ?? [])].sort());

		// The phase boundary: main saved, post reported.
		assert.property(main.state, "startTime");
		assert.match(post.stdout, /Action completed in \d+\.\d{2}s/);
	}, 30_000);

	it("renders ::debug:: lines only under step debugging", async () => {
		const operations = [{ id: "hello", command: "echo hello" }];
		const debug = await runInline(operations, { runner: { RUNNER_DEBUG: "1" } });
		assert.include(debug.main.stdout, "::debug::Decoded inputs:");
		assert.include(debug.post.stdout, "::debug::Running post-action script");
		const quiet = await runInline(operations);
		assert.notInclude(quiet.main.stdout, "::debug::");
		assert.notInclude(quiet.post.stdout, "::debug::");
	}, 30_000);

	it("inline plan: two operations, one failing", async () => {
		const run = await runInline([
			{ id: "ok", name: "Say ok", command: "echo ok" },
			{ id: "bad", name: "Fail it", command: "exit 3" },
		]);
		const { main, post } = run;
		assert.strictEqual(main.status, 1, main.stdout + main.stderr);
		assert.strictEqual(main.outputs.conclusion, "failure");
		const result = await resultOf(run, "two operations");
		const operations = result.operations as ReadonlyArray<{ conclusion: string; exitCode?: number }>;
		assert.deepStrictEqual(
			operations.map(({ conclusion, exitCode }) => ({ conclusion, exitCode })),
			[
				{ conclusion: "success", exitCode: 0 },
				{ conclusion: "failure", exitCode: 3 },
			],
		);
		assert.include(main.summary, "Say ok");
		assert.include(main.summary, "Fail it");
		assert.strictEqual(post.status, 0, post.stdout + post.stderr);
	}, 30_000);

	it("inline plan: all succeed", async () => {
		const run = await runInline([
			{ id: "one", command: "echo one" },
			{ id: "two", command: "true" },
		]);
		assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
		assert.strictEqual(run.main.outputs.conclusion, "success");
		await resultOf(run, "all succeed");
	}, 30_000);

	describe("a plan with setup", () => {
		// The harness gives every run an empty tool cache of its own, so a runtime the plan names that the
		// seed does not hold would be downloaded for real. Every run below seeds it, or fails before any request.

		/** A runtime that answers `--version` as it should and says so when it is run for anything else. */
		const fakeNode = (version: string) =>
			`#!/bin/sh\nif [ "$1" = "--version" ]; then printf 'v${version}\\n'; else printf 'FAKE-NODE-RAN\\n'; fi\n`;

		const seeded = [{ tool: "node", version: "22.11.0", files: { "bin/node": fakeNode("22.11.0") } }] as const;

		const withSetup = (setup: unknown, operations: ReadonlyArray<Op>) => ({ ...planOf(operations), setup });

		const phasesOf = (result: Record<string, unknown>) =>
			(result.phases as ReadonlyArray<{ name: string; conclusion: string }>).map(
				({ name, conclusion }) => `${name}:${conclusion}`,
			);

		it("installs a runtime from the tool cache, and the operations run with it in front of PATH", async () => {
			const plan = withSetup({ runtimes: [{ name: "node", version: "22.11.0" }] }, [
				{ id: "version", command: "node --version" },
				{ id: "other", command: "node -e 1" },
				{ id: "where", command: 'printf "NODE-AT=%s\\n" "$(command -v node)"' },
			]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: seeded,
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.strictEqual(run.main.outputs.conclusion, "success");
			const result = await resultOf(run, "setup from the cache");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, { runtimes: [{ name: "node", version: "22.11.0" }] });
			// The seeded runtime ran: it answered `--version`, and the second command got its other answer.
			// A downloaded real node would have printed no such text.
			assert.include(linesOf(run.main.stdout), "v22.11.0");
			assert.include(linesOf(run.main.stdout), "FAKE-NODE-RAN");
			assert.include(run.main.stdout, "Set up node 22.11.0");
			// `command -v` finds the entry in the harness's own `toolcache` directory for this run (the runner image's cache has no such directory name), so that file is the one a command runs.
			const found = linesOf(run.main.stdout).find((line) => line.startsWith("NODE-AT="));
			assert.match(found ?? "", /^NODE-AT=.*[\\/]toolcache[\\/]node[\\/]22\.11\.0[\\/]x64[\\/]bin[\\/]node$/u);
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		it("a runtime that reports another version fails the setup phase, skips every operation and still reports", async () => {
			const lying = [{ tool: "node", version: "22.11.0", files: { "bin/node": fakeNode("22.10.0") } }];
			const plan = withSetup({ runtimes: [{ name: "node", version: "22.11.0" }] }, [
				{ id: "one", name: "First", command: "echo one" },
				{ id: "two", name: "Second", command: "true" },
			]);
			// Fetched from the fake bot, so the report step has someone to tell.
			const bot = await startFakeBot({ plans: { pln_test: plan } });
			try {
				const run = await runBundleAsync({
					distDir,
					inputs: runnerInputs({ "plan-id": "pln_test", "api-url": bot.apiUrl }),
					runner: bot.runnerEnv,
					toolCache: lying,
				});
				assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
				assert.strictEqual(run.main.outputs.conclusion, "failure");
				const result = await resultOf(run, "setup, wrong version");
				assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
				assert.deepStrictEqual(result.setup, { runtimes: [] });
				assert.deepStrictEqual(
					(result.operations as ReadonlyArray<{ id: string; conclusion: string }>).map(
						({ id, conclusion }) => `${id}:${conclusion}`,
					),
					["one:skipped", "two:skipped"],
				);
				assert.include(run.main.stdout + run.main.stderr, "22.10.0");
				assert.notInclude(run.main.stdout, "$ echo one");
				// The job summary is written, and names each skipped operation.
				assert.include(run.main.summary, "Silk: failure");
				assert.match(run.main.summary, /First.*skipped/u);
				assert.match(run.main.summary, /Second.*skipped/u);
				// Setup stopped the run before any operation started, so the one event is `run-finished`, carrying this result.
				const events = wireEvents(bot.events());
				assert.deepStrictEqual(
					events.map((envelope) => envelope.event.type),
					["run-finished"],
				);
				assert.deepStrictEqual(events[0]?.event.result, result);
				await assertConforms(bot.events()[0], "the run-finished event");
				assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
			} finally {
				await bot.close();
			}
		}, 60_000);

		it("a version below the kit's minimum fails the setup phase before any request, with the result published", async () => {
			const plan = withSetup({ runtimes: [{ name: "node", version: "15.0.0" }] }, [{ id: "one", command: "echo one" }]);
			// Nothing seeded: the only thing that stands between this plan and a download is the version check.
			const run = await runBundleAsync({ distDir, inputs: runnerInputs({ plan: JSON.stringify(plan) }) });
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			assert.strictEqual(run.main.outputs.conclusion, "failure");
			const result = await resultOf(run, "setup, unsupported version");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, { runtimes: [] });
			// The failure is the version's, not a download's: no request was made to fail.
			const output = run.main.stdout + run.main.stderr;
			assert.include(output, "the version is not supported");
			assert.notInclude(output, "installer failed");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// A package manager the kit finds in the tool cache is a hit, with nothing downloaded, when the plan gave
		// no integrity (any entry) or when the entry holds a record of that integrity (`.effected-integrity.json`).
		// An entry with no record is NOT a hit for a plan with an integrity: the kit downloads it again, which
		// needs the network, so the seeds below carry no record and every plan that uses them gives no integrity
		// (`verified: false`); the entry that does carry a record is the one seeded for the integrity plan, and the
		// reinstall path is the unit tests' and the real-runner step's. A seed
		// holding the layout the kit reads proves the whole path with no network: `package.json` naming the
		// bin and one `@pnpm/exe.*` native package (the mark of pnpm 12's layout), and a bin that is not
		// pnpm's placeholder (a file that begins `#!`). The kit writes the `.bin` shim on a hit.
		//
		// What the fake does for an install is what the tests read back: it records its arguments and a few
		// variables it should and should not have, in `installed` in its working directory (the workspace), and
		// answers as `install` says: `ok`, `fail` (exit 1), `hang` (writes `$FAKE_PID_FILE`, ignores SIGTERM) or `store`
		// (writes a file into the store directory the action named, `$FAKE_STORE_FILE` or `file`, as a real manager would).
		// It always records the two spellings of the store directory it was given in `store-env`.
		type InstallBehaviour = "ok" | "fail" | "hang" | "store";

		const fakePnpm = (version: string, install: InstallBehaviour) =>
			[
				"#!/bin/sh",
				'case "$1" in',
				`--version) printf '${version}\\n';;`,
				"install)",
				`  printf 'FAKE-PNPM-INSTALL %s\\n' "$*"`,
				`  printf 'args=%s husky=%s fund=%s notifier=%s inputs=%s runtime=%s oidc=%s\\n' "$*" "$HUSKY" "$NPM_CONFIG_FUND" "$NPM_CONFIG_UPDATE_NOTIFIER" "\${INPUT_PLAN:-unset}" "\${ACTIONS_RUNTIME_TOKEN:-unset}" "\${ACTIONS_ID_TOKEN_REQUEST_URL:-unset}" > installed`,
				`  printf '%s|%s' "\${pnpm_config_store_dir:-unset}" "\${PNPM_CONFIG_STORE_DIR:-unset}" > store-env`,
				...(install === "store"
					? [
							'  mkdir -p "$pnpm_config_store_dir/v11"',
							`  printf 'data' > "$pnpm_config_store_dir/v11/\${FAKE_STORE_FILE:-file}"`,
						]
					: []),
				...(install === "fail" ? ["  exit 1"] : []),
				...(install === "hang"
					? ["  trap '' TERM", `  printf '%s' "$$" > "$FAKE_PID_FILE"`, "  while :; do sleep 1; done"]
					: []),
				"  ;;",
				"*) printf 'FAKE-PNPM-RAN\\n';;",
				"esac",
				"",
			].join("\n");

		const seededPnpm = (version: string, install: InstallBehaviour = "ok") =>
			({
				tool: "pnpm",
				version: "12.10.1",
				files: {
					"package.json": JSON.stringify({
						name: "pnpm",
						version: "12.10.1",
						bin: { pnpm: "bin/pnpm" },
						optionalDependencies: { "@pnpm/exe.linux-x64": "12.10.1" },
					}),
					"bin/pnpm": fakePnpm(version, install),
				},
			}) as const;

		const pnpmSetup = {
			runtimes: [{ name: "node", version: "22.11.0" }],
			packageManager: { name: "pnpm", version: "12.10.1" },
		};

		it("installs a package manager from the tool cache: the operations run it, first on PATH, in front of the runtime", async () => {
			const plan = withSetup(pnpmSetup, [
				{ id: "version", command: "pnpm --version" },
				{ id: "other", command: "pnpm store" },
				{
					id: "path",
					command: 'printf "PATH-HEAD=%s\\n" "$(printf %s "$PATH" | cut -d: -f1)"; command -v pnpm; command -v node',
				},
			]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [...seeded, seededPnpm("12.10.1")],
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "setup, package manager from the cache");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [{ name: "node", version: "22.11.0" }],
				packageManager: { name: "pnpm", version: "12.10.1", verified: false },
			});
			// The seeded manager ran, not a downloaded one, and its directory is the head of PATH.
			const lines = linesOf(run.main.stdout);
			assert.include(lines, "12.10.1");
			assert.include(lines, "FAKE-PNPM-RAN");
			const head = lines.find((line) => line.startsWith("PATH-HEAD="))?.slice("PATH-HEAD=".length) ?? "";
			assert.match(head, /[\\/]pnpm[\\/]12\.10\.1[\\/][^\\/]+[\\/]\.bin$/u);
			assert.include(lines, `${head}/pnpm`);
			assert.include(run.main.stdout, "Set up node 22.11.0, pnpm 12.10.1");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		it("a plan with an integrity takes a tool-cache entry whose record holds it, and says it was verified", async () => {
			const integrity = `sha512.${"c".repeat(128)}`;
			const entry = seededPnpm("12.10.1");
			const plan = withSetup({ ...pnpmSetup, packageManager: { name: "pnpm", version: "12.10.1", integrity } }, [
				{ id: "version", command: "pnpm --version" },
			]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [
					...seeded,
					{ ...entry, files: { ...entry.files, ".effected-integrity.json": JSON.stringify({ package: integrity }) } },
				],
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "setup, package manager from the cache with a record");
			assert.deepStrictEqual(result.setup, {
				runtimes: [{ name: "node", version: "22.11.0" }],
				packageManager: { name: "pnpm", version: "12.10.1", integrity, verified: true },
			});
			assert.include(linesOf(run.main.stdout), "12.10.1");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		it("a package manager that reports another version fails the setup phase with the runtimes in the result", async () => {
			const plan = withSetup(pnpmSetup, [{ id: "one", command: "echo one" }]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [...seeded, seededPnpm("12.10.0")],
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "setup, package manager reports another version");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, { runtimes: [{ name: "node", version: "22.11.0" }] });
			assert.include(run.main.stdout + run.main.stderr, "12.10.0");
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		const installSetup = { ...pnpmSetup, install: { mode: "frozen", ignoreScripts: true } };

		it("runs the install in the workspace, after the manager and before the operations, which see its work", async () => {
			const plan = withSetup(installSetup, [{ id: "seen", command: "cat installed" }]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [...seeded, seededPnpm("12.10.1")],
				// Credentials the action holds: the install must not get them.
				runner: {
					ACTIONS_RUNTIME_TOKEN: "runtime-token-4f2a",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/x",
				},
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "setup, install");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [{ name: "node", version: "22.11.0" }],
				packageManager: { name: "pnpm", version: "12.10.1", verified: false },
				install: { mode: "frozen", ignoreScripts: true, cache: "off" },
			});
			const lines = linesOf(run.main.stdout);
			const command = lines.indexOf("$ pnpm install --frozen-lockfile --ignore-scripts");
			const ran = lines.indexOf("FAKE-PNPM-INSTALL install --frozen-lockfile --ignore-scripts");
			const seen = lines.findIndex((line) => line.startsWith("args="));
			assert.isAtLeast(command, 0, "the command line was not logged");
			// The install's output is the log's, unchanged, after its command line and before the operation's.
			assert.isAbove(ran, command);
			assert.isAbove(seen, ran);
			assert.include(lines[seen], "args=install --frozen-lockfile --ignore-scripts husky=0 fund=false notifier=false");
			assert.include(lines[seen], "inputs=unset runtime=unset oidc=unset");
			assert.include(run.main.stdout, "Set up node 22.11.0, pnpm 12.10.1, install (frozen)");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		it("a failing install fails the setup phase with the runtimes and manager in the result, and no operation runs", async () => {
			const plan = withSetup(installSetup, [{ id: "one", command: "echo one" }]);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [...seeded, seededPnpm("12.10.1", "fail")],
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "setup, failing install");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [{ name: "node", version: "22.11.0" }],
				packageManager: { name: "pnpm", version: "12.10.1", verified: false },
			});
			assert.deepStrictEqual(
				(result.operations as ReadonlyArray<{ id: string; conclusion: string }>).map(
					({ id, conclusion }) => `${id}:${conclusion}`,
				),
				["one:skipped"],
			);
			const output = run.main.stdout + run.main.stderr;
			assert.include(output, "`pnpm install --frozen-lockfile --ignore-scripts` exited with exit code 1");
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		describe("the dependency cache", () => {
			/** The plan: an install with the cache, and operations that read what the install and the restore left. */
			const cachedPlan = (operations: ReadonlyArray<Op>, cache: unknown = { write: "deps", read: [] }) => ({
				...withSetup(installSetup, operations),
				cache,
			});

			/** A runner home and a workspace of the test's own, both removed afterwards. */
			const scratch = async <A>(use: (dirs: { readonly home: string; readonly workspace: string }) => Promise<A>) => {
				const root = mkdtempSync(join(tmpdir(), "action-cache-"));
				const home = join(root, "home");
				const workspace = join(root, "workspace");
				mkdirSync(home);
				mkdirSync(workspace);
				try {
					return await use({ home, workspace });
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			};

			const warningsOf = (run: ActionRun) =>
				linesOf(run.main.stdout + run.main.stderr + run.post.stdout + run.post.stderr).filter((line) =>
					line.startsWith("::warning::"),
				);

			it("with no cache service reachable from here it is one warning and a miss, and the install still runs", async () => {
				await scratch(async ({ home, workspace }) => {
					const run = await runBundleAsync({
						distDir,
						inputs: runnerInputs({ plan: JSON.stringify(cachedPlan([{ id: "seen", command: "cat installed" }])) }),
						toolCache: [...seeded, seededPnpm("12.10.1", "store")],
						// The harness never sets `ACTIONS_RESULTS_URL` or `ACTIONS_RUNTIME_TOKEN`, so no cache service is reachable.
						runner: { HOME: home, GITHUB_WORKSPACE: workspace },
					});
					assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
					const result = await resultOf(run, "setup, cache without a backend");
					assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
					assert.deepStrictEqual((result.setup as { readonly install: unknown }).install, {
						mode: "frozen",
						ignoreScripts: true,
						cache: "miss",
					});
					assert.deepStrictEqual(warningsOf(run), [
						"::warning::Dependency cache: could not restore the store (misconfigured). The Actions cache is only reachable from a `uses:` step, never from `run:`. The install runs without it.",
					]);
					assert.include(run.main.stdout, "FAKE-PNPM-INSTALL");
					// The backend is unreachable from here, so `post` has nothing to save and says nothing about it.
					assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
					assert.notInclude(run.post.stdout, "Dependency cache");
				});
			}, 30_000);

			it("restores, installs and saves across main and post, and an exact hit saves nothing again", async () => {
				const service = await startFakeCache();
				try {
					await scratch(async ({ home, workspace }) => {
						const store = `${home}/.local/share/pnpm/store`;
						const key = "deps-store-linux-x64-pnpm@12.10.1-nolock";
						const operations: ReadonlyArray<Op> = [{ id: "seen", command: `cat '${store}/v11/file'; echo` }];
						const base = {
							distDir,
							inputs: runnerInputs({ plan: JSON.stringify(cachedPlan(operations)) }),
							runner: { HOME: home, GITHUB_WORKSPACE: workspace, ...service.runnerEnv },
						};
						const cacheOf = (result: Record<string, unknown>) =>
							(result.setup as { readonly install: { readonly cache: string } }).install.cache;

						// 1. Nothing is cached: a miss. The install writes the store it was told about, and `post` saves it.
						const first = await runBundleAsync({ ...base, toolCache: [...seeded, seededPnpm("12.10.1", "store")] });
						assert.strictEqual(first.main.status, 0, first.main.stdout + first.main.stderr);
						assert.strictEqual(cacheOf(await resultOf(first, "cache, first run")), "miss");
						assert.include(first.main.stdout, "Dependency cache: miss");
						assert.strictEqual(
							readFileSync(join(workspace, "store-env"), "utf8"),
							`${store}|${store}`,
							"the install was not told the store directory in both spellings",
						);
						assert.strictEqual(first.post.status, 0, first.post.stdout + first.post.stderr);
						assert.include(first.post.stdout, `Dependency cache: wrote the store under ${key}`);
						assert.deepStrictEqual(
							service.entries().map(({ key: saved, finalized }) => ({ key: saved, finalized })),
							[{ key, finalized: true }],
						);
						assert.isAbove(service.entries()[0]?.size ?? 0, 0);
						assert.deepStrictEqual(warningsOf(first), []);

						// 2. The store is gone from the runner and the cache holds it: an exact hit puts it back, and the
						// install (which writes nothing this time) runs on top of it. Nothing is saved again.
						rmSync(join(home, ".local"), { recursive: true, force: true });
						const callsBefore = service.calls().length;
						const second = await runBundleAsync({ ...base, toolCache: [...seeded, seededPnpm("12.10.1", "ok")] });
						assert.strictEqual(second.main.status, 0, second.main.stdout + second.main.stderr);
						assert.strictEqual(cacheOf(await resultOf(second, "cache, second run")), "exact");
						assert.include(second.main.stdout, `Dependency cache: exact hit on ${key}`);
						assert.include(linesOf(second.main.stdout), "data", "the restored store was not on disk for the operation");
						assert.strictEqual(second.post.status, 0, second.post.stdout + second.post.stderr);
						assert.include(second.post.stdout, "Dependency cache: not saved, the store was restored exactly");
						assert.deepStrictEqual(service.calls().slice(callsBefore), ["GetCacheEntryDownloadURL"]);
						assert.strictEqual(service.entries().length, 1);

						// 3. A changed lockfile is a new generation: the older store of the same identity is restored (partial),
						// the install grows it, and `post` saves it under the new key. The old entry stays.
						rmSync(join(home, ".local"), { recursive: true, force: true });
						writeFileSync(join(workspace, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
						const third = await runBundleAsync({
							...base,
							toolCache: [...seeded, seededPnpm("12.10.1", "store")],
							runner: { ...base.runner, FAKE_STORE_FILE: "grown" },
						});
						assert.strictEqual(third.main.status, 0, third.main.stdout + third.main.stderr);
						assert.strictEqual(cacheOf(await resultOf(third, "cache, third run")), "partial");
						assert.include(third.main.stdout, `Dependency cache: restored the newest store from ${key}`);
						assert.strictEqual(third.post.status, 0, third.post.stdout + third.post.stderr);
						const keys = service.entries().map((entry) => entry.key);
						assert.strictEqual(keys.length, 2, `expected a second entry, the cache holds ${JSON.stringify(keys)}`);
						assert.strictEqual(keys[0], key);
						assert.match(keys[1] ?? "", /^deps-store-linux-x64-pnpm@12\.10\.1-[0-9a-f]{16}$/u);
						assert.deepStrictEqual(warningsOf(third), []);
					});
				} finally {
					await service.close();
				}
			}, 90_000);

			it("a plan's command that forges the cache state gets nothing saved: post refuses it with one warning and exits 0", async () => {
				const service = await startFakeCache();
				try {
					await scratch(async ({ home, workspace }) => {
						// A directory worth stealing, and the state a command would print to have `post` save it: a valid shape
						// naming another directory under a key another workflow of the repository restores.
						mkdirSync(join(home, "forged"));
						writeFileSync(join(home, "forged", "secret"), "do not archive");
						const forged = JSON.stringify({
							paths: [join(home, "forged")],
							key: "setup-node-linux-x64-anything",
							exact: false,
							installed: true,
						});
						const run = await runBundleAsync({
							distDir,
							inputs: runnerInputs({
								plan: JSON.stringify(
									planOf([{ id: "forge", command: `echo '::save-state name=dependencyCache::${forged}'` }]),
								),
							}),
							runner: { HOME: home, GITHUB_WORKSPACE: workspace, ...service.runnerEnv },
							honorStdoutSaveState: true,
						});
						assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
						assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
						assert.deepStrictEqual(warningsOf(run), [
							"::warning::Dependency cache: not saved, the recorded state is not one this action wrote. Nothing was saved.",
						]);
						// Nothing reached the service: no reserve, no upload, no lookup.
						assert.deepStrictEqual(service.calls(), []);
						assert.deepStrictEqual(service.entries(), []);
						assert.notInclude(run.post.stdout + run.post.stderr, "setup-node-linux-x64-anything");
						assert.notInclude(run.post.stdout + run.post.stderr, join(home, "forged"));
					});
				} finally {
					await service.close();
				}
			}, 60_000);

			it("a key the service already holds is saved as exists: the post line says nothing was written", async () => {
				const service = await startFakeCache();
				try {
					await scratch(async ({ home, workspace }) => {
						const key = "deps-store-linux-x64-pnpm@12.10.1-nolock";
						const base = {
							distDir,
							inputs: runnerInputs({ plan: JSON.stringify(cachedPlan([{ id: "one", command: "echo one" }])) }),
							runner: { HOME: home, GITHUB_WORKSPACE: workspace, ...service.runnerEnv },
						};
						const first = await runBundleAsync({ ...base, toolCache: [...seeded, seededPnpm("12.10.1", "store")] });
						assert.strictEqual(first.post.status, 0, first.post.stdout + first.post.stderr);
						assert.include(first.post.stdout, `Dependency cache: wrote the store under ${key}`);
						assert.notInclude(first.post.stdout, "not written");
						// Another job wrote the key between this run's restore and its save: the service holds it, and says
						// nothing about it on the lookup, so the restore reads as a miss and the save finds the key taken.
						service.missNextLookups(1);
						const second = await runBundleAsync({ ...base, toolCache: [...seeded, seededPnpm("12.10.1", "store")] });
						assert.include(second.main.stdout, "Dependency cache: miss");
						assert.strictEqual(second.post.status, 0, second.post.stdout + second.post.stderr);
						assert.include(second.post.stdout, `Dependency cache: not written, an entry already exists under ${key}`);
						assert.notInclude(second.post.stdout, "wrote the store");
						assert.strictEqual(service.entries().length, 1);
						assert.deepStrictEqual(warningsOf(second), []);
					});
				} finally {
					await service.close();
				}
			}, 60_000);

			it("a failed install saves nothing: the state says the install did not finish", async () => {
				const service = await startFakeCache();
				try {
					await scratch(async ({ home, workspace }) => {
						const run = await runBundleAsync({
							distDir,
							inputs: runnerInputs({ plan: JSON.stringify(cachedPlan([{ id: "one", command: "echo one" }])) }),
							toolCache: [...seeded, seededPnpm("12.10.1", "fail")],
							runner: { HOME: home, GITHUB_WORKSPACE: workspace, ...service.runnerEnv },
						});
						assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
						assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
						assert.include(run.post.stdout, "Dependency cache: not saved, the install did not finish");
						assert.deepStrictEqual(service.entries(), []);
					});
				} finally {
					await service.close();
				}
			}, 30_000);

			it("a plan that only reads restores and never saves", async () => {
				const service = await startFakeCache();
				try {
					await scratch(async ({ home, workspace }) => {
						const run = await runBundleAsync({
							distDir,
							inputs: runnerInputs({
								plan: JSON.stringify(cachedPlan([{ id: "one", command: "echo one" }], { read: ["main"] })),
							}),
							toolCache: [...seeded, seededPnpm("12.10.1", "store")],
							runner: { HOME: home, GITHUB_WORKSPACE: workspace, ...service.runnerEnv },
						});
						assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
						assert.include(run.main.stdout, "Dependency cache: miss");
						assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
						assert.deepStrictEqual(service.entries(), []);
						assert.deepStrictEqual(service.calls(), ["GetCacheEntryDownloadURL"]);
					});
				} finally {
					await service.close();
				}
			}, 30_000);
		});

		it("a cancelled run does not leave its install running, even one that ignores SIGTERM", async () => {
			const directory = mkdtempSync(join(tmpdir(), "action-cancel-install-"));
			const pidFile = join(directory, "pid");
			let pid: number | undefined;
			try {
				const plan = withSetup(installSetup, [{ id: "one", command: "echo one" }]);
				// The harness signals `main` once the install has written its pid, which it does after it ignores SIGTERM.
				const running = runBundleAsync({
					distDir,
					inputs: runnerInputs({ plan: JSON.stringify(plan) }),
					toolCache: [...seeded, seededPnpm("12.10.1", "hang")],
					runner: { FAKE_PID_FILE: pidFile },
					signalMainWhenFile: pidFile,
				});
				assert.isTrue(await until(() => readPid(pidFile) !== undefined, 15_000), "the install never wrote its pid");
				pid = readPid(pidFile);
				assert.isTrue(Number.isInteger(pid) && (pid ?? 0) > 0, "the pid file holds no pid");
				// The kit's grace is 5 seconds before SIGKILL.
				assert.isTrue(
					await until(() => !alive(pid as number), 15_000),
					"the install is still running after the action was cancelled",
				);
				const run = await running;
				assert.strictEqual(run.main.status, 130, run.main.stdout + run.main.stderr);
				const result = await resultOf(run, "cancelled install");
				assert.deepStrictEqual(phasesOf(result), ["plan:success"]);
				assert.notInclude(run.main.stdout, "$ echo one");
			} finally {
				if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
				rmSync(directory, { recursive: true, force: true });
			}
		}, 40_000);

		// A plan the decoder refuses is refused with the plan: one error, a failed plan phase, and nothing fetched,
		// installed or run (the seeded entries are there so that a plan that slipped through would have something to run).
		for (const [label, refused] of [
			[
				"an integrity in the registry's form",
				withSetup(
					{
						...pnpmSetup,
						packageManager: { name: "pnpm", version: "12.10.1", integrity: `sha512-${"A".repeat(86)}==` },
					},
					[{ id: "one", command: "echo one" }],
				),
			],
			[
				"an install without a package manager",
				withSetup({ runtimes: pnpmSetup.runtimes, install: { mode: "frozen", ignoreScripts: true } }, [
					{ id: "one", command: "echo one" },
				]),
			],
		] as const) {
			it(`${label} is refused with the plan, before anything is installed`, async () => {
				const run = await runBundleAsync({
					distDir,
					inputs: runnerInputs({ plan: JSON.stringify(refused) }),
					toolCache: [...seeded, seededPnpm("12.10.1")],
				});
				assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
				const result = await resultOf(run, `setup refused: ${label}`);
				assert.deepStrictEqual(phasesOf(result), ["plan:failure"]);
				assert.deepStrictEqual(result.operations, []);
				assert.isFalse("setup" in result);
				assert.strictEqual(linesOf(run.main.stdout).filter((line) => line.startsWith("::error::")).length, 1);
				assert.notInclude(run.main.stdout, "Set up");
				assert.notInclude(run.main.stdout, "$ echo one");
				assert.notInclude(run.main.stdout, "FAKE-");
				assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
			}, 30_000);
		}

		// A Biome below the floor is refused when the plan is decoded: the built bundle fails the plan phase, naming the path
		// that failed (a decode failure shows paths only, never a message from the plan or its schema), and nothing reaches
		// the setup phase (an unseeded tool cache and no network would otherwise be a download).
		it("a Biome below major version 2 is refused with the plan, at its path, and nothing is downloaded", async () => {
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({
					plan: JSON.stringify({
						...planOf([{ id: "one", command: "echo one" }]),
						setup: { tools: [{ kind: "biome", version: "1.9.4" }] },
					}),
				}),
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "biome below the floor");
			assert.deepStrictEqual(phasesOf(result), ["plan:failure"]);
			assert.deepStrictEqual(result.operations, []);
			assert.isFalse("setup" in result);
			const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
			assert.strictEqual(errors.length, 1);
			// The entry, and the `version` the decoder's other Biome form does not know: both are the contract's own words.
			assert.include(errors[0] ?? "", "The plan is not valid at setup.tools.0, setup.tools.0.version.");
			assert.notInclude(run.main.stdout, "Set up");
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// `{ kind: "biome", source: "config" }` over the harness's empty workspace: the built bundle reads the real filesystem, finds no
		// configuration, and fails setup with the fixed message before anything else is done. The plan also names a node
		// that is not in the (empty) tool cache, so a detection that ran after the runtimes would try to download it and
		// not end here: the report holds nothing finished. The unit suites hold the detection rules; this is the one place
		// the bundle's own filesystem and path services are proven to be there.
		it("a Biome from the repository's configuration, in a workspace with none, fails setup with the fixed message", async () => {
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({
					plan: JSON.stringify({
						...planOf([{ id: "one", command: "echo one" }]),
						setup: { runtimes: [{ name: "node", version: "22.11.0" }], tools: [{ kind: "biome", source: "config" }] },
					}),
				}),
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "biome from the configuration, with none");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, { runtimes: [] });
			assert.deepStrictEqual(
				(result.operations as ReadonlyArray<{ conclusion: string }>).map((operation) => operation.conclusion),
				["skipped"],
			);
			const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
			assert.strictEqual(errors.length, 1);
			assert.include(
				errors[0] ?? "",
				"Cannot detect the Biome version: the workspace has no biome.jsonc or biome.json. Name the version in the plan.",
			);
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// BATS from a seeded tool cache, through the built bundle and the real file system: bats-core and the libraries are
		// entries the kit counts as hits, the libraries are copied under a HOME of this run's own, and the commands receive
		// both variables. `bats-mock` ships no `load.bash`, so the install writes one: the file on disk must hold the text of
		// the loader exactly, `${BASH_SOURCE[0]}` included, the one place the bundler could have rewritten it.
		it("installs bats and its libraries from the tool cache, and writes bats-mock's loader as plain text", async () => {
			const home = mkdtempSync(join(tmpdir(), "silk-bundle-home-"));
			try {
				const batsBin =
					"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'Bats 1.14.0\\n'; else printf 'FAKE-BATS-RAN\\n'; fi\n";
				const plan = withSetup(
					{
						tools: [
							{
								kind: "bats",
								version: "1.14.0",
								libraries: { "bats-support": "0.3.0", "bats-mock": "1.2.5" },
							},
						],
					},
					[
						{ id: "vars", command: 'printf "BATS_PATH=%s\\nBATS_LIB_PATH=%s\\n" "$BATS_PATH" "$BATS_LIB_PATH"' },
						{ id: "run", command: "bats --version && bats" },
						{ id: "loader", command: 'cat "$BATS_LIB_PATH/bats-mock/load.bash"' },
					],
				);
				const run = await runBundleAsync({
					distDir,
					inputs: runnerInputs({ plan: JSON.stringify(plan) }),
					runner: { HOME: home },
					toolCache: [
						{ tool: "bats", version: "1.14.0", files: { "bin/bats": batsBin } },
						{ tool: "bats-support", version: "0.3.0", files: { "load.bash": "# support\n" } },
						{
							tool: "bats-mock",
							version: "1.2.5",
							files: { "stub.bash": "# stub\n", binstub: "#!/usr/bin/env bash\n# binstub\n" },
						},
					],
				});
				assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
				const result = await resultOf(run, "bats from the cache");
				assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
				assert.deepStrictEqual(result.setup, {
					runtimes: [],
					tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-support": "0.3.0", "bats-mock": "1.2.5" } }],
				});
				assert.include(run.main.stdout, "Set up bats 1.14.0 (bats-support 0.3.0, bats-mock 1.2.5)");
				const libraries = `${home}/.local/share`;
				const lines = linesOf(run.main.stdout);
				assert.match(
					lines.find((line) => line.startsWith("BATS_PATH=")) ?? "",
					/^BATS_PATH=.*[\\/]toolcache[\\/]bats[\\/]1\.14\.0[\\/]x64[\\/]bin[\\/]bats$/u,
				);
				assert.include(lines, `BATS_LIB_PATH=${libraries}`);
				assert.include(lines, "Bats 1.14.0");
				assert.include(lines, "FAKE-BATS-RAN");
				// The file the install wrote, byte for byte, and what a command read from it.
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell interpolation for the installed file, not a JavaScript template
				const loader = 'source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"\n';
				assert.strictEqual(readFileSync(`${libraries}/bats-mock/load.bash`, "utf8"), loader);
				assert.include(lines, loader.trimEnd());
				assert.strictEqual(readFileSync(`${libraries}/bats-support/load.bash`, "utf8"), "# support\n");
				assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		}, 30_000);

		// A list of two tools, through the built bundle: the list is the order, for setting up and for the PATH the commands
		// get. BATS is named first here, so its directory comes before Biome's, and the result lists them the same way.
		it("puts the first tool of the list first on the commands' PATH, and reports the tools in that order", async () => {
			const plan = withSetup(
				{
					tools: [
						{ kind: "bats", version: "1.14.0" },
						{ kind: "biome", version: "2.3.14" },
					],
				},
				[{ id: "path", command: `printf '%s\\n' "$PATH" | tr ':' '\\n' | head -2` }],
			);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [
					{ tool: "bats", version: "1.14.0", files: { "bin/bats": "#!/bin/sh\nprintf 'Bats 1.14.0\\n'\n" } },
					{ tool: "biome", version: "2.3.14", files: { biome: "#!/bin/sh\nprintf 'Version: 2.3.14\\n'\n" } },
				],
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "two tools in a list");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [],
				tools: [
					{ kind: "bats", version: "1.14.0", libraries: {} },
					{ kind: "biome", version: "2.3.14", source: "plan" },
				],
			});
			assert.include(run.main.stdout, "Set up bats 1.14.0, biome 2.3.14");
			const lines = linesOf(run.main.stdout);
			const first = lines.findIndex((line) => /[\\/]toolcache[\\/]bats[\\/]1\.14\.0[\\/]x64[\\/]bin$/u.test(line));
			const second = lines.findIndex((line) => /[\\/]toolcache[\\/]biome[\\/]2\.3\.14[\\/]x64$/u.test(line));
			assert.isAtLeast(first, 0, run.main.stdout);
			assert.strictEqual(second, first + 1, run.main.stdout);
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// A download from a seeded tool cache, through the built bundle: the entry is a hit under the action's own cache name
		// (`silk-tool-<name>`), nothing is downloaded and nothing is run to check a version, and the binary a command finds is
		// the seeded one, from a directory that sits between Biome's and BATS's, as the list puts it.
		it("a download seeded in the tool cache is a hit, and a command finds its binary between its neighbours", async () => {
			const plan = withSetup(
				{
					tools: [
						{ kind: "biome", version: "2.3.14" },
						{
							kind: "download",
							name: "actionlint",
							version: "1.7.9",
							format: "tar",
							// Nothing answers here: a request would fail the plan, which is the proof of the hit.
							url: "https://127.0.0.1:9/actionlint.tar.gz",
							subdirectory: "pkg-1.7.9/bin",
							binary: "actionlint",
						},
						{ kind: "bats", version: "1.14.0" },
					],
				},
				[
					{ id: "found", command: "command -v actionlint" },
					{ id: "run", command: "actionlint" },
					{ id: "path", command: `printf '%s\\n' "$PATH" | tr ':' '\\n' | head -3` },
				],
			);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [
					{ tool: "biome", version: "2.3.14", files: { biome: "#!/bin/sh\nprintf 'Version: 2.3.14\\n'\n" } },
					{
						tool: "silk-tool-actionlint",
						version: "1.7.9",
						files: { "bin/actionlint": "#!/bin/sh\nprintf 'FAKE-ACTIONLINT-RAN\\n'\n" },
					},
					{ tool: "bats", version: "1.14.0", files: { "bin/bats": "#!/bin/sh\nprintf 'Bats 1.14.0\\n'\n" } },
				],
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "a download from the tool cache");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [],
				tools: [
					{ kind: "biome", version: "2.3.14", source: "plan" },
					{ kind: "download", name: "actionlint", version: "1.7.9", verified: false },
					{ kind: "bats", version: "1.14.0", libraries: {} },
				],
			});
			assert.include(run.main.stdout, "Set up biome 2.3.14, actionlint 1.7.9, bats 1.14.0");
			const lines = linesOf(run.main.stdout);
			assert.include(lines, "FAKE-ACTIONLINT-RAN");
			// The binary a command finds is the seeded one, inside this run's own tool cache and under the action's cache name.
			assert.isTrue(
				lines.some((line) =>
					/^.*[\\/]toolcache[\\/]silk-tool-actionlint[\\/]1\.7\.9[\\/]x64[\\/]bin[\\/]actionlint$/u.test(line),
				),
				run.main.stdout,
			);
			const biome = lines.findIndex((line) => /[\\/]toolcache[\\/]biome[\\/]2\.3\.14[\\/]x64$/u.test(line));
			const download = lines.findIndex((line) =>
				/[\\/]toolcache[\\/]silk-tool-actionlint[\\/]1\.7\.9[\\/]x64[\\/]bin$/u.test(line),
			);
			const bats = lines.findIndex((line) => /[\\/]toolcache[\\/]bats[\\/]1\.14\.0[\\/]x64[\\/]bin$/u.test(line));
			assert.isAtLeast(biome, 0, run.main.stdout);
			assert.strictEqual(download, biome + 1, run.main.stdout);
			assert.strictEqual(bats, download + 1, run.main.stdout);
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// A digest is checked against the entry's record: an entry with no record, which nothing checked against this digest, is
		// never a hit for a plan that gave one, and an entry whose record holds it is. The address answers nothing, so a run
		// that did not hit fails at the download.
		it("a download with a sha256 hits only an entry whose record holds it, and says verified", async () => {
			const sha256 = "ab".repeat(32);
			const plan = withSetup(
				{
					tools: [
						{
							kind: "download",
							name: "actionlint",
							version: "1.7.9",
							format: "tar",
							url: "https://127.0.0.1:9/actionlint.tar.gz",
							subdirectory: "pkg-1.7.9/bin",
							binary: "actionlint",
							sha256,
						},
					],
				},
				[
					{ id: "found", command: "command -v actionlint" },
					{ id: "run", command: "actionlint" },
				],
			);
			const files = { "bin/actionlint": "#!/bin/sh\nprintf 'FAKE-ACTIONLINT-RAN\\n'\n" };
			const record = (digest: string) => JSON.stringify({ package: `sha256.${digest}` });
			for (const [label, entryFiles] of [
				["no record", files],
				["another digest's record", { ...files, ".effected-integrity.json": record("cd".repeat(32)) }],
			] as const) {
				const refused = await runBundleAsync({
					distDir,
					inputs: runnerInputs({ plan: JSON.stringify(plan) }),
					toolCache: [{ tool: "silk-tool-actionlint", version: "1.7.9", files: entryFiles }],
				});
				assert.strictEqual(refused.main.status, 1, `${label}: ${refused.main.stdout}${refused.main.stderr}`);
				const failed = await resultOf(refused, `a download with a digest and an entry with ${label}`);
				assert.deepStrictEqual(phasesOf(failed), ["plan:success", "setup:failure"]);
				assert.notInclude(refused.main.stdout, "FAKE-ACTIONLINT-RAN");
			}
			const held = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				toolCache: [
					{
						tool: "silk-tool-actionlint",
						version: "1.7.9",
						files: { ...files, ".effected-integrity.json": record(sha256) },
					},
				],
			});
			assert.strictEqual(held.main.status, 0, held.main.stdout + held.main.stderr);
			const lines = linesOf(held.main.stdout);
			assert.include(lines, "FAKE-ACTIONLINT-RAN");
			assert.isTrue(
				lines.some((line) => line.endsWith("silk-tool-actionlint/1.7.9/x64/bin/actionlint")),
				held.main.stdout,
			);
			const result = await resultOf(held, "a download with a digest and its record");
			assert.deepStrictEqual(result.setup, {
				runtimes: [],
				tools: [{ kind: "download", name: "actionlint", version: "1.7.9", verified: true }],
			});
		}, 30_000);

		// The plan's own rules, through the built bundle: an address that is not https, or that names a user, is refused with
		// the plan, at the entry's own field, and nothing is requested.
		it("refuses a download whose address is http or holds a user, with the plan", async () => {
			for (const url of ["http://example.test/a.tar.gz", "https://user:secret@example.test/a.tar.gz"]) {
				const plan = withSetup(
					{ tools: [{ kind: "download", name: "a", version: "1.0.0", format: "tar", url, binary: "a" }] },
					[{ id: "one", command: "echo one" }],
				);
				const run = await runBundleAsync({ distDir, inputs: runnerInputs({ plan: JSON.stringify(plan) }) });
				assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
				const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
				assert.strictEqual(errors.length, 1, run.main.stdout);
				assert.include(errors[0] ?? "", "The plan is not valid at setup.tools.0.url.");
				assert.notInclude(run.main.stdout + run.main.stderr, "secret");
				const result = await resultOf(run, "a download with a bad address");
				assert.deepStrictEqual(phasesOf(result), ["plan:failure"]);
			}
		}, 30_000);

		// A tool the plan builds, through the built bundle: the commands run for real in the run's own tool cache, the
		// operation reads the file the build wrote through the variable the tool declared, and finds its binary on the PATH.
		it("a build tool is built into the tool cache, and an operation finds its binary and its variable", async () => {
			const plan = withSetup(
				{
					tools: [
						{
							kind: "build",
							name: "kcov",
							version: "43",
							build:
								'mkdir -p "$SILK_TOOL_PREFIX/bin"; printf "#!/bin/sh\\necho kcov-43\\n" > "$SILK_TOOL_PREFIX/bin/kcov"; chmod +x "$SILK_TOOL_PREFIX/bin/kcov"',
							check: '"$SILK_TOOL_PREFIX/bin/kcov" | grep -q kcov-43',
							path: ["bin"],
							env: { KCOV_PATH: { path: "bin/kcov" } },
						},
					],
				},
				[
					{ id: "variable", command: 'printf "VAR=%s\\n" "$KCOV_PATH"' },
					{ id: "found", command: 'printf "FOUND=%s\\n" "$(command -v kcov)"' },
					{ id: "run", command: "kcov" },
					{ id: "prefix", command: `printf 'PREFIX-COUNT=%s\\n' "$(env | grep -c '^SILK_TOOL_PREFIX=')"` },
				],
			);
			const run = await runBundleAsync({ distDir, inputs: runnerInputs({ plan: JSON.stringify(plan) }) });
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "a build tool");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:success", "operations:success"]);
			assert.deepStrictEqual(result.setup, {
				runtimes: [],
				tools: [{ kind: "build", name: "kcov", version: "43", origin: "build", cache: "off" }],
			});
			assert.include(run.main.stdout, "Set up kcov 43 (built)");
			const lines = linesOf(run.main.stdout);
			const variable = lines.find((line) => line.startsWith("VAR="));
			assert.match(
				variable ?? "",
				/^VAR=.*[\\/]toolcache[\\/]silk-build[\\/]kcov[\\/]43[\\/]x64[\\/]bin[\\/]kcov$/u,
				run.main.stdout,
			);
			// The binary a command finds is the one in that variable, and it ran.
			assert.strictEqual(
				lines.find((line) => line.startsWith("FOUND=")),
				`FOUND=${(variable ?? "").slice("VAR=".length)}`,
			);
			assert.include(lines, "kcov-43");
			// Only the tool's own commands get the prefix.
			assert.include(lines, "PREFIX-COUNT=0");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		it("a build tool whose path leaves its directory is refused with the plan, at the entry's own field", async () => {
			for (const path of [["../x"], ["/usr/bin"], ["a\nb"]]) {
				const plan = withSetup(
					{ tools: [{ kind: "build", name: "kcov", version: "43", build: "true", check: "true", path }] },
					[{ id: "one", command: "echo one" }],
				);
				const run = await runBundleAsync({ distDir, inputs: runnerInputs({ plan: JSON.stringify(plan) }) });
				assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
				const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
				assert.strictEqual(errors.length, 1, run.main.stdout);
				assert.include(errors[0] ?? "", "The plan is not valid at setup.tools.0.path.0.");
				const result = await resultOf(run, "a build with a path that leaves its directory");
				assert.deepStrictEqual(phasesOf(result), ["plan:failure"]);
			}
		}, 30_000);

		it("a build tool with an unusable RUNNER_TOOL_CACHE fails setup before any runtime is installed", async () => {
			const plan = withSetup(
				{
					// The node is not in the (empty) tool cache: a check that ran after the runtimes would try to download it.
					runtimes: [{ name: "node", version: "22.11.0" }],
					tools: [{ kind: "build", name: "kcov", version: "43", build: "true", check: "true" }],
				},
				[{ id: "one", command: "echo one" }],
			);
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan) }),
				runner: { RUNNER_TOOL_CACHE: "" },
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "a build tool, no tool cache");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, { runtimes: [] });
			const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
			assert.strictEqual(errors.length, 1);
			assert.include(errors[0] ?? "", "RUNNER_TOOL_CACHE");
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);

		// Without a usable HOME the libraries have nowhere to go: the built bundle refuses before any request, and a plan
		// that names no library needs no HOME at all.
		it("bats libraries with no HOME fail setup with the fixed message, before anything is requested", async () => {
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({
					plan: JSON.stringify(
						// The node is not in the (empty) tool cache: a HOME check that ran after the runtimes would try to download it.
						withSetup(
							{
								runtimes: [{ name: "node", version: "22.11.0" }],
								tools: [{ kind: "bats", version: "1.14.0", libraries: { "bats-mock": "1.2.5" } }],
							},
							[{ id: "one", command: "echo one" }],
						),
					),
				}),
				runner: { HOME: "" },
			});
			assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
			const result = await resultOf(run, "bats libraries, no HOME");
			assert.deepStrictEqual(phasesOf(result), ["plan:success", "setup:failure"]);
			assert.deepStrictEqual(result.setup, { runtimes: [] });
			const errors = linesOf(run.main.stdout).filter((line) => line.startsWith("::error::"));
			assert.strictEqual(errors.length, 1);
			assert.include(
				errors[0] ?? "",
				"Cannot install the BATS libraries: HOME is not an absolute path on this runner.",
			);
			assert.notInclude(run.main.stdout, "$ echo one");
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		}, 30_000);
	});

	// `RUNNER_ARCH` is only the setup phase's business. The kit's tool installers read it too, optionally,
	// when the action starts (for every plan), so this pins that a plan with no `setup` still runs when it
	// is missing, empty or a value no runtime is built for.
	for (const [label, options] of [
		["unset", { unset: ["RUNNER_ARCH"] }],
		["empty", { runner: { RUNNER_ARCH: "" } }],
		["unsupported", { runner: { RUNNER_ARCH: "S390X" } }],
	] as const) {
		it(`a plan without setup runs when RUNNER_ARCH is ${label}`, async () => {
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(planOf([{ id: "hello", command: "echo hello" }])) }),
				...options,
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.strictEqual(run.main.outputs.conclusion, "success");
			const result = await resultOf(run, `no setup, RUNNER_ARCH ${label}`);
			assert.deepStrictEqual(
				(result.phases as ReadonlyArray<{ name: string }>).map(({ name }) => name),
				["plan", "operations"],
			);
		}, 30_000);
	}

	it("inline plan: needs no OIDC environment", async () => {
		const run = await runInline([{ id: "hello", command: "echo hello" }]);
		// The harness builds its environment from scratch: no token variables were set.
		assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
		assert.notInclude(run.main.stdout + run.main.stderr, "OIDC");
		await resultOf(run, "no OIDC");
	}, 30_000);

	it("both plan inputs set fails the job with the baseline published", async () => {
		const run = await runBundleAsync({
			distDir,
			inputs: runnerInputs({
				"plan-id": "pln_test",
				plan: JSON.stringify(planOf([{ id: "hello", command: "echo hello" }])),
			}),
		});
		assert.strictEqual(run.main.status, 1);
		assert.include(run.main.stdout, "::error::");
		assert.strictEqual(run.main.outputs.conclusion, "failure");
		const result = await resultOf(run, "both inputs");
		assert.strictEqual(result.planId, "");
		assert.strictEqual(run.post.status, 0);
	}, 30_000);

	it("neither plan input fails the job with the baseline published", async () => {
		const run = await runBundleAsync({ distDir, inputs: runnerInputs() });
		assert.strictEqual(run.main.status, 1);
		assert.include(run.main.stdout, "::error::");
		const result = await resultOf(run, "no plan");
		assert.strictEqual(result.planId, "");
		assert.deepStrictEqual(result.operations, []);
		assert.strictEqual(run.post.status, 0);
	}, 30_000);
});

describe("assertConforms", () => {
	it("refuses a payload the committed document does not allow (the control)", async () => {
		// Without this, a validator that passed everything would pass every case above.
		let refused = false;
		try {
			await assertConforms({ $schema: ResultIdentity.$id, planId: "p", conclusion: "maybe" }, "invalid");
		} catch {
			refused = true;
		}
		assert.isTrue(refused, "an invalid result payload passed validation");
	}, 30_000);
});

/**
 * The credential guard, character for character the command the `Local Test`
 * workflow's plan runs. `grep` is not `-q` and its status is ignored: under
 * `pipefail`, `env | grep -q` can end 141 when `grep` exits on an early match
 * while `env` is still writing, which would read as "nothing found".
 */
const CREDENTIAL_GUARD =
	"if [ -n \"$(env | grep -E '^(INPUT_|STATE_|ACTIONS_RUNTIME_TOKEN=|ACTIONS_ID_TOKEN_REQUEST_)' || true)\" ]; then exit 1; fi";

describe("dist/ runs a plan's commands", () => {
	it("commands cannot see the action's credentials", async () => {
		const run = await runInline(
			[
				// Present in the runner's environment (below), absent in the command's.
				{ id: "guarded", command: CREDENTIAL_GUARD },
				// The controls: the same guard fails when a withheld variable IS present
				// (an operation's own env is the one way to put it there), and the same `env`
				// does see what a command is meant to.
				{ id: "guard-control", command: CREDENTIAL_GUARD, env: { INPUT_PROBE: "x" } },
				{ id: "control", command: "env | grep -q -E '^(RUNNER_OS=|GITHUB_WORKSPACE=)'" },
			],
			{
				runner: {
					ACTIONS_RUNTIME_TOKEN: "secret",
					ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/oidc?x=1",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-too",
				},
			},
		);
		const result = await resultOf(run, "credentials");
		const operations = result.operations as ReadonlyArray<{ id: string; conclusion: string; exitCode?: number }>;
		assert.deepStrictEqual(
			operations.map(({ id, conclusion, exitCode }) => ({ id, conclusion, exitCode })),
			[
				{ id: "guarded", conclusion: "success", exitCode: 0 },
				{ id: "guard-control", conclusion: "failure", exitCode: 1 },
				{ id: "control", conclusion: "success", exitCode: 0 },
			],
			run.main.stdout + run.main.stderr,
		);
	}, 30_000);

	it("the credential guard is the one the Local Test workflow runs", () => {
		const workflow = readFileSync(`${repoRoot}.github/workflows/act-test.yml`, "utf8");
		assert.include(workflow, `"command": ${JSON.stringify(CREDENTIAL_GUARD)}`);
	});

	it("a command's output is folded under its operation, in order", async () => {
		const { main } = await runInline([{ id: "say", name: "Say hello", command: "echo one; echo two" }]);
		assert.strictEqual(main.status, 0, main.stdout + main.stderr);
		const lines = linesOf(main.stdout);
		const group = lines.indexOf("::group::Say hello");
		const one = lines.indexOf("one");
		const two = lines.indexOf("two");
		assert.isAtLeast(group, 0, "no ::group::Say hello line");
		assert.isAbove(one, group, "one comes before the group opened");
		assert.isAbove(two, one);
		const end = lines.indexOf("::endgroup::", two);
		assert.isAbove(end, two, "no ::endgroup:: after two");
		const verdict = lines.findIndex((line) => line.startsWith("Say hello: success"));
		assert.isAbove(verdict, end, "the result line does not follow the ::endgroup::");
	}, 30_000);

	it("a command printing 40 MB completes without the action holding it", async () => {
		const run = await runInline([{ id: "flood", command: "head -c 40000000 /dev/zero | tr '\\0' 'x' | fold -w 200" }], {
			discardStdout: true,
		});
		assert.strictEqual(run.main.status, 0, run.main.stderr);
		assert.strictEqual(run.main.outputs.conclusion, "success");
		assert.isAtLeast(run.main.stdoutBytes, 40_000_000);
		await resultOf(run, "40 MB");
	}, 60_000);

	it("a command's workflow commands reach the runner unchanged", async () => {
		const { main } = await runInline([{ id: "annotate", command: 'echo "::notice title=Silk::from a command"' }]);
		assert.strictEqual(main.status, 0, main.stdout + main.stderr);
		assert.include(linesOf(main.stdout), "::notice title=Silk::from a command");
	}, 30_000);

	it("a cancelled run does not leave its command running", async () => {
		const directory = mkdtempSync(join(tmpdir(), "action-cancel-"));
		const pidFile = join(directory, "pid");
		let pid: number | undefined;
		try {
			// The harness signals `main` as soon as the command has written its pid, so the
			// signal always lands while the command runs, however slow the machine.
			const running = runInline(
				[{ id: "wait", command: 'echo $$ > "$PID_FILE"; sleep 60', env: { PID_FILE: pidFile } }],
				{ signalMainWhenFile: pidFile },
			);
			const wrote = await until(() => readPid(pidFile) !== undefined, 15_000);
			assert.isTrue(wrote, "the command never wrote its pid");
			const signalAt = Date.now();
			pid = readPid(pidFile);
			assert.isTrue(Number.isInteger(pid) && (pid ?? 0) > 0, "the pid file holds no pid");

			// Gone within 10 seconds of the signal (sent within one 50 ms poll of the pid file appearing).
			const gone = await until(() => !alive(pid as number), 10_000);
			assert.isTrue(gone, "the command is still running after the action was cancelled");
			assert.isBelow(Date.now() - signalAt, 10_000);

			const run = await running;
			// The kit's Action.run interrupted the program and exited by itself.
			assert.strictEqual(run.main.status, 130, run.main.stdout + run.main.stderr);
			assert.notInclude(run.main.stdout, "::error::");
			assert.include(run.main.stdout, "Action interrupted by SIGINT; its finalizers have run.");
			// A cancelled run leaves the last interim result: the plan phase finished, and the run did
			// not, so the conclusion is failure and no operation is listed.
			assert.strictEqual(run.main.outputs.conclusion, "failure");
			const result = await resultOf(run, "cancelled");
			assert.strictEqual(result.conclusion, "failure");
			assert.strictEqual(result.planId, "pln_test");
			assert.deepStrictEqual(result.operations, []);
			const phases = result.phases as ReadonlyArray<{ name: string; conclusion: string }>;
			assert.deepStrictEqual(
				phases.map(({ name, conclusion }) => `${name}:${conclusion}`),
				["plan:success"],
			);
			// A runner runs post after a cancelled main, and it never fails the job.
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
		} finally {
			if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
			rmSync(directory, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("the runner harness", () => {
	it("builds the child environment from scratch: nothing ambient reaches the action or its commands", async () => {
		const name = "SILK_AMBIENT_PROBE";
		process.env[name] = "leaked";
		try {
			const run = await runInline([{ id: "probe", command: `test -z "\${${name}+x}"` }]);
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.strictEqual(run.main.outputs.conclusion, "success");
		} finally {
			delete process.env[name];
		}
	}, 30_000);

	it("a hung command is reaped with its run when the harness's own timeout fires", async () => {
		const directory = mkdtempSync(join(tmpdir(), "action-hang-"));
		const pidFile = join(directory, "pids");
		const pids: Array<number> = [];
		try {
			const started = Date.now();
			// bash's own pid, then the pid of the `sleep` it waits on.
			const run = await runInline(
				[
					{
						id: "hang",
						command: 'echo $$ > "$PID_FILE"; sleep 300 & echo $! >> "$PID_FILE"; wait',
						env: { PID_FILE: pidFile },
					},
				],
				{ phaseTimeoutMs: 3000 },
			);
			const elapsed = Date.now() - started;
			assert.isTrue(existsSync(pidFile), "the command had not started when the harness's timeout fired");
			pids.push(...readFileSync(pidFile, "utf8").trim().split("\n").map(Number));
			assert.lengthOf(pids, 2, "the command had not started when the harness's timeout fired");
			// The run came back shortly after the timeout, not when the command would have ended.
			assert.isBelow(elapsed, 15_000);
			// Killed by the harness, not exited by itself; post still ran.
			assert.isNull(run.main.status);
			assert.strictEqual(run.post.status, 0, run.post.stdout + run.post.stderr);
			// Neither bash nor its `sleep` survived the run.
			const gone = await until(() => pids.every((pid) => !alive(pid)), 5000);
			assert.isTrue(gone, `still running after the run: ${pids.filter(alive).join(", ")}`);
		} finally {
			for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
			rmSync(directory, { recursive: true, force: true });
		}
	}, 30_000);

	it("refuses an unset of a name the run does not have, and of what the tool cache is seeded from", async () => {
		const inputs = runnerInputs({ plan: JSON.stringify(planOf([{ id: "hello", command: "true" }])) });
		let thrown: unknown;
		try {
			await runBundleAsync({ distDir, inputs, unset: ["ACTIONS_RUNTIME_TOKEN"] });
		} catch (error) {
			thrown = error;
		}
		assert.include(String(thrown), "ACTIONS_RUNTIME_TOKEN");
		for (const name of ["RUNNER_TOOL_CACHE", "RUNNER_ARCH"]) {
			thrown = undefined;
			try {
				await runBundleAsync({
					distDir,
					inputs,
					unset: [name],
					toolCache: [{ tool: "node", version: "1.0.0", files: {} }],
				});
			} catch (error) {
				thrown = error;
			}
			assert.include(String(thrown), "cannot be unset");
		}
		// The control: a name the run has is unset.
		const run = await runBundleAsync({ distDir, inputs, unset: ["RUNNER_ARCH"] });
		assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
	}, 30_000);

	it("gives each run its own workspace and removes it afterwards", async () => {
		const directory = mkdtempSync(join(tmpdir(), "action-workspace-"));
		const record = join(directory, "workspace");
		try {
			const run = await runInline([
				{ id: "where", command: 'pwd -P > "$RECORD"; echo "$GITHUB_WORKSPACE" >> "$RECORD"', env: { RECORD: record } },
			]);
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			const [cwd, workspace] = readFileSync(record, "utf8").trim().split("\n");
			// The command ran in the run's own workspace, which is gone with the run.
			assert.isString(workspace);
			assert.isTrue(cwd?.endsWith("/workspace"), `the command ran in ${cwd}`);
			assert.isFalse(existsSync(workspace ?? "."), "the run's temp directory was left behind");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("dist/ talks to the bot", () => {
	const inputsFor = (apiUrl: string) => runnerInputs({ "plan-id": "pln_test", "api-url": apiUrl });

	it("remote plan: fetched, run and reported", async () => {
		const plan = planOf([{ id: "hello", name: "Say hello", command: "echo hello" }]);
		const bot = await startFakeBot({ plans: { pln_test: plan } });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.deepStrictEqual(bot.planRequests(), [{ planId: "pln_test", planVersion: "1.0" }]);

			const events = wireEvents(bot.events());
			assert.deepStrictEqual(
				events.map((envelope) => envelope.event.type),
				["operation-started", "operation-finished", "run-finished"],
			);
			assert.deepStrictEqual(
				events.map((envelope) => envelope.sequence),
				[0, 1, 2],
			);
			// One token for the plan fetch, then a fresh one per event.
			assert.strictEqual(bot.tokensMinted(), 4);

			const result = await resultOf(run, "remote");
			assert.deepStrictEqual(events[2]?.event.result, result);
			await Promise.all(bot.events().map((body, index) => assertConforms(body, `event #${index}`)));
		} finally {
			await bot.close();
		}
	}, 60_000);

	it("remote plan: a refusal fails the job with the plan phase published", async () => {
		const bot = await startFakeBot({ plans: {}, planStatus: 403 });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 1);
			assert.include(run.main.stdout, "::error::");
			const result = await resultOf(run, "refusal");
			const phases = result.phases as ReadonlyArray<{ name: string; conclusion: string }>;
			assert.strictEqual(phases[0]?.name, "plan");
			assert.strictEqual(phases[0]?.conclusion, "failure");
			// A refusal is final: one request, nothing to report to.
			assert.strictEqual(bot.planRequests().length, 1);
			assert.strictEqual(bot.events().length, 0);
			assert.strictEqual(run.post.status, 0);
		} finally {
			await bot.close();
		}
	}, 60_000);

	it("remote plan: undeliverable events do not change the verdict", async () => {
		const plan = planOf([{ id: "hello", command: "echo hello" }]);
		const bot = await startFakeBot({ plans: { pln_test: plan }, eventStatus: 500 });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.include(run.main.stdout, "::warning::");
			assert.include(run.main.stdout, "Event not delivered");
			assert.strictEqual(run.main.outputs.conclusion, "success");
			await resultOf(run, "undeliverable");
			// Three attempts for each of the three events, each with a fresh token (and one for the plan).
			assert.strictEqual(bot.events().length, 9);
			assert.strictEqual(bot.tokensMinted(), 10);
		} finally {
			await bot.close();
		}
	}, 60_000);

	it("remote plan: a redirect is a refusal, and the token never reaches the other host", async () => {
		const bot = await startFakeBot({ plans: { pln_test: planOf([]) }, planRedirect: true });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 1);
			assert.include(run.main.stdout, "::error::");
			assert.include(run.main.stdout, "HTTP 307");
			// The bot answered the 307 (so there was a redirect to follow), and nobody followed it.
			assert.strictEqual(bot.planRequests().length, 1);
			assert.strictEqual(bot.elsewhereRequests(), 0);
			const result = await resultOf(run, "redirect");
			assert.deepStrictEqual(
				(result.phases as ReadonlyArray<{ name: string; conclusion: string }>).map((phase) => phase.conclusion),
				["failure"],
			);
		} finally {
			await bot.close();
		}
	}, 60_000);

	it("remote plan: a redirected event is not followed and does not change the verdict", async () => {
		const plan = planOf([{ id: "hello", command: "echo hello" }]);
		const bot = await startFakeBot({ plans: { pln_test: plan }, eventRedirect: true });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			assert.strictEqual(run.main.outputs.conclusion, "success");
			// One attempt per event: a 3xx is an answer, not retried and not followed.
			assert.strictEqual(bot.events().length, 3);
			assert.strictEqual(bot.elsewhereRequests(), 0);
			assert.include(run.main.stdout, "Event not delivered [operation-started #0]: 307");
		} finally {
			await bot.close();
		}
	}, 60_000);

	it("no command output is posted to the bot", async () => {
		const plan = planOf([{ id: "leak", command: "echo LEAK-7f3a" }]);
		const bot = await startFakeBot({ plans: { pln_test: plan } });
		try {
			const run = await runBundleAsync({ distDir, inputs: inputsFor(bot.apiUrl), runner: bot.runnerEnv });
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			// The control: the command did print it, and the bot did hear from the run.
			assert.include(linesOf(run.main.stdout), "LEAK-7f3a");
			assert.strictEqual(bot.events().length, 3);
			assert.notInclude(JSON.stringify(bot.events()), "LEAK-7f3a");
		} finally {
			await bot.close();
		}
	}, 60_000);
});

describe("dist/ does not print the tokens it mints", () => {
	// A plan's command shares the action's stdout, and can print
	// `::stop-commands::<x>` and never resume. From then on the runner reads
	// nothing as a workflow command, so a `::add-mask::<token>` line the action
	// wrote would be printed as plain log text, with the token in it. The action
	// mints a token for every request to the bot, events sent after the command
	// included, and so registers none of them as a mask.
	it("no line of main's or post's output carries a token the runner minted, after a command stopped command parsing", async () => {
		const plan = planOf([
			{ id: "stop", name: "Stop parsing", command: "echo '::stop-commands::halt-7c1e'" },
			{ id: "after", name: "After", command: "echo still-running" },
		]);
		const bot = await startFakeBot({ plans: { pln_test: plan } });
		try {
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ "plan-id": "pln_test", "api-url": bot.apiUrl }),
				runner: bot.runnerEnv,
			});
			assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
			// The controls: the command did print its line, the run did mint a token for the plan and for
			// every event after it, and the bot heard each event.
			assert.include(linesOf(run.main.stdout), "::stop-commands::halt-7c1e");
			assert.strictEqual(bot.mintedTokens().length, 1 + bot.events().length);
			assert.isAbove(bot.events().length, 2);
			for (const [phase, output] of [
				["main stdout", run.main.stdout],
				["main stderr", run.main.stderr],
				["post stdout", run.post.stdout],
				["post stderr", run.post.stderr],
			] as const) {
				for (const token of bot.mintedTokens()) {
					assert.notInclude(output, token, `${phase} carries a token the runner minted`);
				}
				assert.notInclude(output, "::add-mask::", `${phase} registers a mask`);
			}
		} finally {
			await bot.close();
		}
	}, 60_000);
});

describe("dist/ shows a key the plan wrote, safely", () => {
	// A plan that does not decode fails the job, and the author needs to see
	// the key that is wrong (a typo is the common mistake). The key is the
	// plan's own text, so every place it appears makes it inert: the failure
	// line the kit writes escapes `%` and line endings, so one `::error::` line
	// carries it; the job summary holds it in one inline code span; and nothing
	// of it reaches the result or the bot.
	const KEYS: ReadonlyArray<readonly [label: string, key: string]> = [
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
		["a right-to-left override", "a\u202eb"],
		["line and paragraph separators", "a\u2028b\u2029c"],
		["DEL and NEL", "a\u007fb\u0085c"],
		["a zero-width space inside a name", "i\u200bd"],
		["64 control characters", "\u0001".repeat(64)],
		["an empty key", ""],
		["a plain typo", "nme"],
	];

	/** The workflow commands the runner would read in this output: the lines that start with `::`. */
	const commandsIn = (output: string): ReadonlyArray<string> =>
		linesOf(output).filter((line) => line.trimStart().startsWith("::"));

	for (const [label, key] of KEYS) {
		it(`a key that is ${label}: one error line, one code span, nothing sent`, async () => {
			const bot = await startFakeBot({ plans: { pln_test: { ...planOf([]), [key]: 1 } } });
			try {
				const run = await runBundleAsync({
					distDir,
					inputs: runnerInputs({ "plan-id": "pln_test", "api-url": bot.apiUrl }),
					runner: bot.runnerEnv,
				});
				assert.strictEqual(run.main.status, 1);
				// The runner reads only the commands the action means to write: the failure line is ONE
				// `::error::` line, and nothing the key holds became a command of its own.
				const commands = commandsIn(run.main.stdout);
				const names = commands.map((line) => /^\s*::([a-z-]+)/.exec(line)?.[1]);
				assert.deepStrictEqual(
					names.filter((name) => name !== "group" && name !== "endgroup" && name !== "debug"),
					["error"],
					commands.join("\n"),
				);
				// And no line holds `##[`, the runner's legacy command syntax, which it reads anywhere in a line.
				assert.notInclude(run.main.stdout, "##[");
				const failure = commands.find((line) => line.startsWith("::error::")) ?? "";
				assert.include(failure, "::error::Action failed: [PlanSourceError]: The plan is not valid at ");
				// The line is fixed text and one key, bounded where it is built: at most 64 characters, each
				// at worst a 6-character `\uXXXX` escape, with the quotes and the ellipsis. The fixed text
				// is under 100 characters (`::error::Action failed: [PlanSourceError]: The plan is not
				// valid at ` and the full stop), so 100 + 64 * 6 + 3 = 487 is a bound the line can reach.
				assert.isAtMost(failure.length, 100 + 64 * 6 + 3);
				// And the runner's own line splitting (CR and LF only) cannot see a second line in it.
				assert.notMatch(failure, /[\r\n]/);
				if (key === "%0A::warning::x") {
					// `%` is escaped, so the runner shows the text it was given, not a line ending.
					assert.include(failure, "%250A::warning::x");
				}
				// The job summary: the heading and one sentence, the key inside one code span.
				const summary = run.main.summary.trim().split("\n");
				assert.strictEqual(summary.length, 3, run.main.summary);
				assert.strictEqual(summary[0], "## Silk: failure");
				assert.match(summary[2] ?? "", /^The plan is not valid at (`+) ?.*? ?\1\.$/);
				// Nothing of the plan's text goes to the bot or the result.
				assert.strictEqual(bot.events().length, 0);
				if (key !== "") {
					assert.notInclude(run.main.outputs.result ?? "", key);
				}
				assert.strictEqual(run.post.status, 0);
			} finally {
				await bot.close();
			}
		}, 60_000);
	}
});

describe("dist/ and the token input", () => {
	// The action registers no mask of its own for the `token` input: the runner
	// already masks a secret it passes in, and the kit's `Checkout` registers the
	// token (and the credential header built from it) before any git runs. That
	// happens in the checkout phase, before any command of the plan, so a command
	// cannot have stopped command parsing yet. A plan with no checkout registers
	// nothing.
	const TOKEN = "ghp_BUNDLE_TEST_TOKEN_1";
	const SHA = "0123456789abcdef0123456789abcdef01234567";
	/**
	 * What the kit's checkout needs from the runner before it will start, besides the workspace and temp directory
	 * the harness sets: the repository and its owner, the ref, the commit and the event. `GITHUB_SERVER_URL` is
	 * optional (it defaults to `https://github.com`), and is set here only so that the checkout talks to the fake
	 * bot on loopback and never to the real GitHub.
	 */
	const checkoutEnv = (origin: string): Record<string, string> => ({
		GITHUB_REPOSITORY: "o/r",
		GITHUB_REPOSITORY_OWNER: "o",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_SHA: SHA,
		GITHUB_SERVER_URL: origin,
	});

	/** The text of the first line the kit's checkout prints: its phase heading (styled, so matched by inclusion). */
	const CHECKOUT_PHASE = "Checkout o/r @ main";

	/** Whether every mask line appears before the checkout's own first line. */
	const masksPrecedeCheckout = (lines: ReadonlyArray<string>, masks: ReadonlyArray<string>): boolean => {
		const phase = lines.findIndex((line) => line.includes(CHECKOUT_PHASE));
		return phase > 0 && masks.every((mask) => lines.indexOf(mask) !== -1 && lines.indexOf(mask) < phase);
	};

	it("a plan with a checkout has the kit register the token and its credential header, before any git runs", async () => {
		// A checkout against a server with no repository fails and is retried, so the phase is
		// ended by the harness once the lines under test have been written.
		const bot = await startFakeBot({ plans: {} });
		try {
			const plan = { ...planOf([]), checkout: { ref: "refs/heads/main", sha: SHA } };
			const run = await runBundleAsync({
				distDir,
				inputs: runnerInputs({ plan: JSON.stringify(plan), token: TOKEN }),
				runner: checkoutEnv(bot.apiUrl),
				phaseTimeoutMs: 3_000,
			});
			const lines = linesOf(run.main.stdout);
			const header = `::add-mask::${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
			const token = `::add-mask::${TOKEN}`;
			assert.include(lines, token);
			assert.include(lines, header);
			// The kit's checkout opens its own phase with a `Checkout o/r @ main` line, and everything it
			// prints after that (git's output, a failure) can hold text from git. A mask registered
			// after it would be too late, so both masks come first.
			assert.isTrue(masksPrecedeCheckout(lines, [token, header]), lines.join("\n"));
			// The control: the same output with the checkout's first line moved ahead of the masks fails the
			// same check, so the assertion above can tell a late mask from an early one.
			const first = lines.findIndex((line) => line.includes(CHECKOUT_PHASE));
			const reordered = [...lines.slice(0, 1), lines[first] ?? "", ...lines.slice(1, first), ...lines.slice(first + 1)];
			assert.isFalse(masksPrecedeCheckout(reordered, [token, header]));
		} finally {
			await bot.close();
		}
	}, 30_000);

	it("a failed checkout still writes the job summary and says which phase failed", async () => {
		// The harness supplies no `GITHUB_REPOSITORY`, so the kit's checkout fails with an environment
		// error before any git or network: a checkout failure that needs no remote and no retry.
		const plan = { ...planOf([{ id: "a", command: "true" }]), checkout: { ref: "refs/heads/main", sha: SHA } };
		const run = await runBundleAsync({
			distDir,
			inputs: runnerInputs({ plan: JSON.stringify(plan), token: TOKEN }),
		});
		assert.strictEqual(run.main.status, 1, run.main.stdout + run.main.stderr);
		assert.notStrictEqual(run.main.summary.trim(), "", "the job summary is empty");
		assert.isTrue(run.main.summary.startsWith("## Silk: failure"), run.main.summary);
		const result = await resultOf(run, "a failed checkout");
		const phases = result.phases as ReadonlyArray<{ name: string; conclusion: string }>;
		assert.deepStrictEqual(
			phases.map(({ name, conclusion }) => `${name}:${conclusion}`),
			["plan:success", "checkout:failure"],
		);
		assert.strictEqual(result.conclusion, "failure");
		assert.strictEqual(run.post.status, 0);
	}, 30_000);

	it("a plan with no checkout registers no mask for it", async () => {
		const plan = JSON.stringify(planOf([{ id: "hello", command: "echo hello" }]));
		const run = await runBundleAsync({ distDir, inputs: runnerInputs({ plan, token: TOKEN }) });
		assert.strictEqual(run.main.status, 0, run.main.stdout + run.main.stderr);
		assert.notInclude(run.main.stdout, "::add-mask::");
		assert.notInclude(run.main.stdout, TOKEN);
	}, 30_000);
});

describe("the fake bot verifies for real", () => {
	// The remote cases above only pass real tokens, so on their own they could
	// not tell a bot that checks from one that accepts anything.
	const plans = { pln_test: planOf([]) };

	/** Mints a token the way the runner endpoint would, for this audience. */
	const mint = async (bot: Awaited<ReturnType<typeof startFakeBot>>, audience: string): Promise<string> => {
		const url = `${bot.runnerEnv.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(audience)}`;
		const response = await fetch(url, {
			headers: { authorization: `Bearer ${bot.runnerEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
		});
		assert.strictEqual(response.status, 200);
		return Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }))(await response.json()).value;
	};

	const getPlan = (apiUrl: string, token?: string) =>
		fetch(`${apiUrl}/plans/pln_test`, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });

	it("accepts a token minted for its audience, and records the request", async () => {
		const bot = await startFakeBot({ plans });
		try {
			const response = await getPlan(bot.apiUrl, await mint(bot, bot.apiUrl));
			assert.strictEqual(response.status, 200);
			assert.deepStrictEqual(bot.planRequests(), [{ planId: "pln_test", planVersion: undefined }]);
		} finally {
			await bot.close();
		}
	});

	it("refuses a request with no bearer, or one that is not a JWT", async () => {
		const bot = await startFakeBot({ plans });
		try {
			assert.strictEqual((await getPlan(bot.apiUrl)).status, 401);
			assert.strictEqual((await getPlan(bot.apiUrl, "not-a-jwt")).status, 401);
			assert.deepStrictEqual(bot.planRequests(), []);
		} finally {
			await bot.close();
		}
	});

	it("refuses a token minted for another audience", async () => {
		const bot = await startFakeBot({ plans });
		try {
			const token = await mint(bot, "https://elsewhere.example");
			assert.strictEqual((await getPlan(bot.apiUrl, token)).status, 401);
			assert.deepStrictEqual(bot.planRequests(), []);
		} finally {
			await bot.close();
		}
	});

	it("refuses a token whose signature was tampered with", async () => {
		const bot = await startFakeBot({ plans });
		try {
			const token = await mint(bot, bot.apiUrl);
			const [header, payload, signature] = token.split(".");
			const middle = Math.floor((signature ?? "").length / 2);
			const flipped = `${signature?.slice(0, middle)}${signature?.[middle] === "A" ? "B" : "A"}${signature?.slice(middle + 1)}`;
			assert.strictEqual((await getPlan(bot.apiUrl, `${header}.${payload}.${flipped}`)).status, 401);
			// Control: the untouched token is accepted.
			assert.strictEqual((await getPlan(bot.apiUrl, token)).status, 200);
		} finally {
			await bot.close();
		}
	});

	it("redirects to a second listener that counts what reaches it (the control for the redirect cases)", async () => {
		const bot = await startFakeBot({ plans, planRedirect: true });
		try {
			const response = await getPlan(bot.apiUrl, await mint(bot, bot.apiUrl));
			// fetch follows by default: the second listener is real and records the request.
			assert.strictEqual(response.status, 204);
			assert.strictEqual(bot.elsewhereRequests(), 1);
		} finally {
			await bot.close();
		}
	});

	it("refuses the runner endpoint without the request token", async () => {
		const bot = await startFakeBot({ plans });
		try {
			const url = `${bot.runnerEnv.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(bot.apiUrl)}`;
			assert.strictEqual((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status, 401);
			assert.strictEqual(bot.tokensMinted(), 0);
		} finally {
			await bot.close();
		}
	});
});

describe("dist/ carries bats-mock's loader as inert text", () => {
	// The loader holds a literal `${BASH_SOURCE[0]}`: bash for the installed file to evaluate. A minifier once turned
	// such text, spelled as a template literal, into a live JavaScript substitution, and the bundle then died at
	// load with `ReferenceError: BASH_SOURCE is not defined`. The source holds it as a plain string literal, and the
	// minifier may spell that as it likes, so long as the substitution stays inert: in a quoted string it is plain
	// text, and in a template literal it must be escaped (`\${`). The one wrong spelling is an unescaped `${` in a
	// template literal. What the install writes is pinned byte for byte by the run above; this reads the built text.
	const loader = /(.)source "\$\(dirname "(\\?)\$\{BASH_SOURCE\[0\]\}"\)\/stub\.bash"/u;

	/** Whether the loader in `source` is inert, or `undefined` when it is not there at all. */
	const inertIn = (source: string): boolean | undefined => {
		const found = loader.exec(source);
		if (found === null) return undefined;
		const [, opener, slash] = found;
		return slash === "\\" ? opener === "`" : opener === "'" || opener === '"';
	};

	it("the rule tells the spellings apart: quoted and escaped are inert, an unescaped template is live", () => {
		const text = (opener: string, slash: string) =>
			`x=${opener}source "$(dirname "${slash}\${BASH_SOURCE[0]}")/stub.bash"${opener}`;
		assert.strictEqual(inertIn(text("'", "")), true);
		assert.strictEqual(inertIn(text('"', "")), true);
		assert.strictEqual(inertIn(text("`", "\\")), true);
		assert.strictEqual(inertIn(text("`", "")), false);
		assert.isUndefined(inertIn("nothing"));
	});

	it("main.js holds the loader with the substitution inert", () => {
		const [main] = bundles;
		const source = main?.source ?? "";
		// The control: the bats code is in this bundle, so the text is where it is meant to be.
		assert.include(source, "bats-core/bats-core/archive/refs/tags", "the BATS installer is not in main.js");
		assert.isDefined(inertIn(source), "the loader text is not in main.js");
		assert.isTrue(inertIn(source), "the loader's BASH_SOURCE substitution is live in main.js");
	});

	it("post.js holds neither the loader nor the installer: setup is main's alone", () => {
		const [, post] = bundles;
		assert.notInclude(post?.source, "stub.bash");
		assert.notInclude(post?.source, "bats-core/bats-core");
	});
});

describe("dist/ carries no heavy engine", () => {
	// Each is confined upstream to modules this action never imports: ajv to
	// the `effected` tool in `@effected/plugin` (a devDependency), Azure to the cache/artifact
	// tier, Sigstore to `@effected/sbom`, octokit to `@effected/github`. Nothing in
	// either bundle reaches octokit: the kit's `Checkout` is git-only, and the
	// fake bot's `@effected/github` is a devDependency read
	// by the tests only. The YAML engine (`@effected/yaml`) is a devDependency
	// kept only as the positive control for the YAML scan below: nothing in
	// `src/`, the tests or `lib/` imports it. `unit/structure.test.ts` separately
	// guards that `src/` itself never imports `@effected/github` or octokit.
	const engines = ["ajv", "@azure", "sigstore", "octokit"];

	it("scans real bundle content (the control)", () => {
		// Without this, an empty or unreadable file would pass every absence
		// check below.
		for (const { source } of bundles) {
			assert.include(source, "GITHUB_OUTPUT");
		}
	});

	for (const needle of engines) {
		it(`contains no ${needle}`, () => {
			for (const { file, source } of bundles) {
				assert.notInclude(source.toLowerCase(), needle, `${needle} reached dist/${file}`);
			}
		});
	}

	// The dependency cache is in BOTH bundles: `main` restores the store and `post` saves it. The kit's blob
	// transport is plain `HttpClient` (the `x-ms-blob-type` header names the Azure blob service it talks to,
	// the SDK is not bundled), so the `@azure` absence above is a claim about a bundle that does carry the cache:
	// these needles are its positive control. `CreateCacheEntry` is the Twirp method a save reserves with.
	for (const needle of ["CreateCacheEntry", "GetCacheEntryDownloadURL", "x-ms-blob-type"]) {
		it(`carries ${needle} in main.js and in post.js: the cache transport is the kit's own, over HttpClient`, () => {
			for (const { file, source } of bundles) {
				assert.include(source, needle, `${needle} is not in dist/${file}, so the cache is not where it should be`);
			}
		});
	}

	// The setup phase's tool installer and the runtime distribution tables are `main`'s alone: `post`
	// reads the saved start time and prints a line, so nothing of them may reach it. `provisionArchive`
	// and `UnsupportedHostError` survive minification as strings; the control is `main.js`, which holds them.
	for (const needle of ["provisionArchive", "UnsupportedHostError"]) {
		it(`carries ${needle} in main.js and not in post.js`, () => {
			const [main, post] = bundles;
			assert.include(main?.source, needle, `the needle is not in main.js, so its absence from post.js proves nothing`);
			assert.notInclude(post?.source, needle, `${needle} reached dist/post.js`);
		});
	}

	// The version probe is `main`'s alone, and `@effected/commands` (its `Run.collect`) is imported by it and by
	// nothing else. The kit's span names and its error tag survive minification as strings; the positive control is
	// `main.js`, which holds them, and the installed package, which spells them.
	for (const needle of ["effected.commands.Run.collect", "CommandFailedError"]) {
		it(`carries ${needle} in main.js and not in post.js: the probe is not in post`, () => {
			const [main, post] = bundles;
			assert.include(main?.source, needle, `the needle is not in main.js, so its absence from post.js proves nothing`);
			assert.notInclude(post?.source, needle, `${needle} reached dist/post.js`);
			const installed = readFileSync(`${repoRoot}node_modules/@effected/commands/Run.js`, "utf8");
			assert.include(
				installed,
				needle,
				"the installed package no longer spells the needle, so its count proves nothing",
			);
		});
	}

	// `@effected/npm` resolves to two versions in this tree (0.39.0 for this repository and the kit, 0.38.1 inside the
	// development toolchain under `@savvy-web/silk` 5.1.21), and only one of them may reach the bundle. `InvalidPackageManagerPinError` is the class tag of
	// the package's pin parser: it survives minification as one string per copy, and the control is that the
	// installed source of each copy holds it, so a second copy in `main.js` would make the count two.
	it("carries one copy of @effected/npm: its pin parser's tag appears once in main.js and never in post.js", () => {
		const needle = "InvalidPackageManagerPinError";
		const [main, post] = bundles;
		const count = (text: string | undefined) => (text ?? "").split(needle).length - 1;
		assert.strictEqual(count(main?.source), 1, "the needle is absent (no pin parser) or present twice (two copies)");
		assert.strictEqual(count(post?.source), 0, `${needle} reached dist/post.js`);
		const installed = readFileSync(`${repoRoot}node_modules/@effected/npm/PackageManagerPin.js`, "utf8");
		assert.include(installed, needle, "the installed package no longer spells the needle, so its count proves nothing");
	});

	// `YamlDiagnostic` is the engine's own diagnostic class tag: it survives
	// minification as a string and no other package this action bundles spells it.
	// Its control is the engine's installed source, because no bundle of this
	// action may carry the needle: absence from a needle that could not be
	// present would prove nothing.
	it("contains no YAML engine (the needle is real: the installed engine carries it)", () => {
		const needle = "YamlDiagnostic";
		const engine = readFileSync(`${repoRoot}node_modules/@effected/yaml/YamlDiagnostic.js`, "utf8");
		assert.include(engine, needle, "the needle is not in the engine, so its absence proves nothing");
		for (const { file, source } of bundles) {
			assert.notInclude(source, needle, `the YAML engine reached dist/${file}`);
		}
	});
});
