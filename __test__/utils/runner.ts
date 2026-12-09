/**
 * A runner-file harness: executes the BUILT bundles (`dist/main.js`, then
 * `dist/post.js`) as separate Node processes the way a GitHub runner does,
 * and reads back what they wrote.
 *
 * Helper code only, never a test. Shared by
 * `__test__/integration/bundle.int.test.ts` and `lib/scripts/run-local.ts`
 * (`pnpm local`).
 *
 * @remarks
 * What it reproduces of the runner's contract:
 *
 * - `GITHUB_ACTIONS=true`, so the entry guards run `Action.run`.
 * - Fresh, empty `GITHUB_OUTPUT` / `GITHUB_STATE` / `GITHUB_STEP_SUMMARY` /
 *   `GITHUB_ENV` / `GITHUB_PATH` files per phase, in a temp directory
 *   removed afterwards (on every path, including a failing test).
 * - Its own empty `GITHUB_WORKSPACE` and `RUNNER_TEMP` under that directory,
 *   `RUNNER_OS=Linux`, and the rest of the `github` and `runner` contexts the
 *   action reads (`runnerContext`): a plan's commands run in the workspace and
 *   keep their runner files under the runner temp.
 * - The inputs exactly as the caller built them — use
 *   `manifest.ts`'s `runnerInputs`, so every declared input is present.
 * - The phase boundary: `main`'s `GITHUB_STATE` entries are republished to
 *   `post` as `STATE_<key>` variables, and nothing else crosses.
 *
 * The child environment is built from scratch (only `PATH`, `HOME` and
 * `SystemRoot` are inherited), so a workflow's own `INPUT_*` / `STATE_*` /
 * `GITHUB_*` variables can never leak into a run.
 *
 * The processes are spawned asynchronously, so the calling process stays free
 * to serve HTTP (the fake bot) while the action runs. A phase's stdout is kept
 * as chunks, with no size limit, or only counted (`discardStdout`) for a
 * command that writes more than a test should hold.
 *
 * Deliberately free of RELATIVE value imports: `pnpm local` runs through
 * Node's own type stripping, which does not map a `.js` specifier to its
 * `.ts` source the way vitest and the bundler do.
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What one phase did. */
export interface PhaseRun {
	/** The process exit code (`null` when killed by a signal). */
	readonly status: number | null;
	/** The process's stdout; empty under `discardStdout`. */
	readonly stdout: string;
	/** How many bytes the process wrote to stdout, kept or not. */
	readonly stdoutBytes: number;
	readonly stderr: string;
	/** `GITHUB_OUTPUT`, parsed. */
	readonly outputs: Readonly<Record<string, string>>;
	/** `GITHUB_STATE`, parsed. */
	readonly state: Readonly<Record<string, string>>;
	/** `GITHUB_STEP_SUMMARY`, raw. */
	readonly summary: string;
}

/** A full `main` → runner → `post` run. */
export interface ActionRun {
	readonly main: PhaseRun;
	readonly post: PhaseRun;
}

/** Options for {@link runBundleAsync}. */
export interface RunBundleOptions {
	/** The directory holding `main.js` and `post.js`. */
	readonly distDir: string;
	/** The `INPUT_*` environment — build it with `runnerInputs`. */
	readonly inputs: Readonly<Record<string, string>>;
	/** Extra runner variables (`RUNNER_DEBUG`, `ACTIONS_ID_TOKEN_REQUEST_URL`, …); these win over the harness's own. */
	readonly runner?: Readonly<Record<string, string>>;
	/** Sends `SIGINT` to the `main` process after this many milliseconds, if it is still running. */
	readonly signalMainAfterMs?: number;
	/** Counts each phase's stdout bytes without keeping them, for a command that writes tens of megabytes. */
	readonly discardStdout?: boolean;
	/** Kills a phase that runs this long (`SIGKILL`; the phase's `status` is then `null`). Defaults to 60 seconds. */
	readonly phaseTimeoutMs?: number;
}

/**
 * Parses a runner file the way the runner does: `name<<DELIMITER` heredoc
 * blocks (what `@effected/github-actions` writes) and single-line
 * `name=value` entries.
 */
export const parseRunnerFile = (raw: string): Record<string, string> => {
	const lines = raw.split("\n");
	const entries: Record<string, string> = {};
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const heredoc = /^(.+?)<<(.+)$/.exec(line);
		if (heredoc !== null) {
			const key = heredoc[1] ?? "";
			const delimiter = heredoc[2] ?? "";
			const body: Array<string> = [];
			index++;
			while (index < lines.length && lines[index] !== delimiter) {
				body.push(lines[index] ?? "");
				index++;
			}
			entries[key] = body.join("\n");
			continue;
		}
		const separator = line.indexOf("=");
		if (separator > 0) {
			entries[line.slice(0, separator)] = line.slice(separator + 1);
		}
	}
	return entries;
};

/** The only ambient variables a child inherits. */
const inherited = (): Record<string, string> => {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "HOME", "SystemRoot"]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
};

/**
 * The `github` and `runner` contexts a real runner sets, which the action reads
 * through `ActionEnvironment` (every one is required: a missing variable fails
 * the operations phase), pointing at this run's own workspace and temp.
 */
const runnerContext = (workspace: string, runnerTemp: string): Record<string, string> => ({
	GITHUB_ACTIONS: "true",
	GITHUB_REPOSITORY: "savvy-web/example",
	GITHUB_REPOSITORY_OWNER: "savvy-web",
	GITHUB_REF: "refs/heads/main",
	GITHUB_REF_NAME: "main",
	GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
	GITHUB_WORKFLOW: "Plan",
	GITHUB_JOB: "run",
	GITHUB_RUN_ID: "1",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_ACTOR: "octocat",
	GITHUB_SERVER_URL: "https://github.com",
	GITHUB_API_URL: "https://api.github.com",
	GITHUB_GRAPHQL_URL: "https://api.github.com/graphql",
	GITHUB_WORKSPACE: workspace,
	RUNNER_OS: "Linux",
	RUNNER_ARCH: "X64",
	RUNNER_NAME: "harness",
	RUNNER_TEMP: runnerTemp,
	RUNNER_TOOL_CACHE: join(runnerTemp, "tool-cache"),
});

/**
 * Runs one phase's process and reads back the runner files it wrote.
 *
 * @remarks
 * Resolves when the process and every pipe it holds are closed, so output a
 * command wrote straight to the inherited descriptors has all arrived.
 */
const runPhase = (
	directory: string,
	phase: "main" | "post",
	script: string,
	env: Readonly<Record<string, string>>,
	options: Pick<RunBundleOptions, "signalMainAfterMs" | "discardStdout" | "phaseTimeoutMs">,
): Promise<PhaseRun> => {
	const files = {
		GITHUB_OUTPUT: join(directory, `${phase}.output`),
		GITHUB_STATE: join(directory, `${phase}.state`),
		GITHUB_STEP_SUMMARY: join(directory, `${phase}.summary`),
		GITHUB_ENV: join(directory, `${phase}.env`),
		GITHUB_PATH: join(directory, `${phase}.path`),
	};
	for (const file of Object.values(files)) writeFileSync(file, "");
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script], {
			env: { ...env, ...files },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdout: Array<Buffer> = [];
		const stderr: Array<Buffer> = [];
		let stdoutBytes = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (options.discardStdout !== true) stdout.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		const timers = [setTimeout(() => child.kill("SIGKILL"), options.phaseTimeoutMs ?? 60_000)];
		if (phase === "main" && options.signalMainAfterMs !== undefined) {
			timers.push(setTimeout(() => child.kill("SIGINT"), options.signalMainAfterMs));
		}
		child.on("error", (error) => {
			for (const timer of timers) clearTimeout(timer);
			reject(error);
		});
		child.on("close", (status) => {
			for (const timer of timers) clearTimeout(timer);
			resolve({
				status,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stdoutBytes,
				stderr: Buffer.concat(stderr).toString("utf8"),
				outputs: parseRunnerFile(readFileSync(files.GITHUB_OUTPUT, "utf8")),
				state: parseRunnerFile(readFileSync(files.GITHUB_STATE, "utf8")),
				summary: readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
			});
		});
	});
};

/**
 * Runs `main` then `post` from `distDir`, the way the runner sequences them:
 * `post` runs even when `main` failed or was cancelled, and sees only `main`'s
 * saved state.
 */
export const runBundleAsync = async (options: RunBundleOptions): Promise<ActionRun> => {
	const directory = mkdtempSync(join(tmpdir(), "action-run-"));
	try {
		const workspace = join(directory, "workspace");
		const runnerTemp = join(directory, "temp");
		mkdirSync(workspace);
		mkdirSync(runnerTemp);
		const base = {
			...inherited(),
			...runnerContext(workspace, runnerTemp),
			...options.runner,
			...options.inputs,
		};
		const main = await runPhase(directory, "main", join(options.distDir, "main.js"), base, options);
		const republished: Record<string, string> = {};
		for (const [key, value] of Object.entries(main.state)) republished[`STATE_${key}`] = value;
		const post = await runPhase(
			directory,
			"post",
			join(options.distDir, "post.js"),
			{ ...base, ...republished },
			options,
		);
		return { main, post };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};
