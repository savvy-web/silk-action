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
 * - Its own empty `GITHUB_WORKSPACE`, `RUNNER_TEMP` and `RUNNER_TOOL_CACHE`
 *   under that directory, `RUNNER_OS=Linux` and `RUNNER_ARCH=X64`, the context
 *   variables the action reads (`runnerContext`): a plan's commands run in the
 *   workspace and keep their runner files under the runner temp, and a run never
 *   reads or writes the machine's real tool cache. A plan's `setup.runtimes`
 *   that the seeded cache (`toolCache`) does not hold are downloaded for real
 *   into that empty cache, so a test that must not use the network seeds it or
 *   fails the plan before any request.
 * - The inputs exactly as the caller built them — use
 *   `action-manifest.ts`'s `runnerInputs`, so every declared input is present.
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
 * command that writes more than a test should hold, and can also be echoed
 * as it arrives (`echo`, for `pnpm local`).
 *
 * A phase that outlives `phaseTimeoutMs` is killed together with everything it started (a plan's
 * command runs in a process group of its own, so killing the phase alone would orphan it), and a
 * phase still running when this process exits is killed the same way.
 *
 * Deliberately free of RELATIVE value imports: `pnpm local` runs through
 * Node's own type stripping, which does not map a `.js` specifier to its
 * `.ts` source the way vitest and the bundler do.
 */

import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

/**
 * One tool-cache entry to seed before `main` starts: what the kit's
 * `ToolInstaller` finds as a hit.
 *
 * @remarks
 * The layout is the kit's `ToolInstaller.cachePath`:
 * `<RUNNER_TOOL_CACHE>/<tool>/<version>/<arch>/`, with `arch` in Node's spelling
 * (`x64`, `arm64`) taken from the run's `RUNNER_ARCH`. The kit's `find` wants
 * that directory to exist and no marker file; a `provisionArchive` hit also
 * wants the runtime's binary to be a regular file inside it (`bin/node` for
 * Node, whose `subdirectory` ends in `bin`; `bun` and `deno` sit at the top of
 * their entry). Every file is written executable.
 */
export interface ToolCacheEntry {
	/** The tool-cache name: the runtime's name (`node`, `bun`, `deno`). */
	readonly tool: string;
	/** The exact version, as the plan names it. */
	readonly version: string;
	/** The files the entry holds: a path relative to the entry (`bin/node`) and its content. */
	readonly files: Readonly<Record<string, string>>;
}

/** Options for {@link runBundleAsync}. */
export interface RunBundleOptions {
	/** The directory holding `main.js` and `post.js`. */
	readonly distDir: string;
	/** The `INPUT_*` environment — build it with `runnerInputs`. */
	readonly inputs: Readonly<Record<string, string>>;
	/** Extra runner variables (`RUNNER_DEBUG`, `ACTIONS_ID_TOKEN_REQUEST_URL`, …); these win over the harness's own. */
	readonly runner?: Readonly<Record<string, string>>;
	/**
	 * Runner variables to leave out entirely (unset, not empty), after the harness's and `runner`'s are applied. A name
	 * the run does not have throws, and so does `RUNNER_TOOL_CACHE` or `RUNNER_ARCH` with `toolCache` (it reads both).
	 */
	readonly unset?: ReadonlyArray<string>;
	/**
	 * Sends `SIGINT` to the `main` process once this file exists and is not empty (polled every 50 ms), if
	 * it is still running: for a test that must signal only after a command has started.
	 */
	readonly signalMainWhenFile?: string;
	/** Writes each phase's stdout and stderr to this process's own as it arrives, besides keeping it. */
	readonly echo?: boolean;
	/** Called just before each phase starts. */
	readonly onPhase?: (phase: "main" | "post") => void;
	/**
	 * Entries to put in the run's tool cache before `main` starts. The cache is
	 * empty otherwise, so a plan with `setup.runtimes` downloads them.
	 */
	readonly toolCache?: ReadonlyArray<ToolCacheEntry>;
	/**
	 * Republishes to `post` what `main`'s stdout saved with the workflow command `::save-state name=<key>::<value>`,
	 * after what `GITHUB_STATE` held, as the runner still does with that deprecated command. For a test that plays a
	 * plan's command forging the state `post` reads; off otherwise, so no other run depends on it.
	 */
	readonly honorStdoutSaveState?: boolean;
	/** Counts each phase's stdout bytes without keeping them, for a command that writes tens of megabytes. */
	readonly discardStdout?: boolean;
	/**
	 * Kills a phase, and everything it started, that runs this long (`SIGKILL`; the phase's `status` is then
	 * `null`). Defaults to 20 seconds, under the integration suite's own per-test timeouts, so it is the
	 * harness that ends a hung run.
	 */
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

/** The phase processes running now, so a signal or the end of this process can reach them. */
const live = new Set<ChildProcess>();

/** `root` and every process descended from it, from one snapshot of the process table. */
const treeOf = (root: number): ReadonlyArray<number> => {
	const table = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
	const children = new Map<number, Array<number>>();
	for (const line of table.split("\n")) {
		const [pid, ppid] = line.trim().split(/\s+/).map(Number);
		if (pid === undefined || ppid === undefined || Number.isNaN(pid) || Number.isNaN(ppid)) continue;
		children.set(ppid, [...(children.get(ppid) ?? []), pid]);
	}
	const tree: Array<number> = [];
	const queue = [root];
	for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
		tree.push(pid);
		queue.push(...(children.get(pid) ?? []));
	}
	return tree;
};

/**
 * `SIGKILL`s a phase process and every descendant.
 *
 * @remarks
 * Killing only the process leaves a plan's command running: the kit starts it in a process group of
 * its own (so a process-group kill of the phase misses it), and it holds the inherited stdout pipe,
 * so the phase's `close` would not even fire. The tree is read BEFORE anything is killed, because a
 * killed parent's children are re-parented and can no longer be found through it. A process that
 * leaves the tree deliberately (`setsid`, a daemon) is out of reach.
 */
const killTree = (root: number): void => {
	for (const pid of treeOf(root)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
};

let reaperInstalled = false;

/** Makes sure no phase process outlives this one when it exits normally (not after a `SIGKILL` of this process). */
const installReaper = (): void => {
	if (reaperInstalled) return;
	reaperInstalled = true;
	process.once("exit", () => {
		for (const child of live) if (child.pid !== undefined) killTree(child.pid);
	});
};

/**
 * Sends `signal` to the phase process running now, if any, and answers whether there was one. For
 * `pnpm local`, which stands between the terminal and the action: the action's own handler then
 * interrupts the program and stops its command.
 */
export const interruptRunning = (signal: NodeJS.Signals): boolean => {
	for (const child of live) child.kill(signal);
	return live.size > 0;
};

/**
 * The runner variables the built action reads, pointing at this run's own
 * workspace and temp.
 *
 * @remarks
 * `GITHUB_ACTIONS` opens the entry guards. The action reads `GITHUB_WORKSPACE`,
 * `RUNNER_TEMP` and `RUNNER_OS` (through `pickGitHub` and `pickRunner`), and
 * `RUNNER_ARCH` only for a plan with a `setup`; the kit's tool installer reads
 * `RUNNER_TOOL_CACHE` (and `RUNNER_ARCH` for the cache path). A plan's command
 * sees them in its own environment. Anything else a test needs a command to see goes through
 * `RunBundleOptions.runner`.
 */
const runnerContext = (workspace: string, runnerTemp: string, toolCache: string): Record<string, string> => ({
	GITHUB_ACTIONS: "true",
	GITHUB_WORKSPACE: workspace,
	RUNNER_ARCH: "X64",
	RUNNER_OS: "Linux",
	RUNNER_TEMP: runnerTemp,
	RUNNER_TOOL_CACHE: toolCache,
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
	options: Pick<RunBundleOptions, "signalMainWhenFile" | "discardStdout" | "phaseTimeoutMs" | "echo" | "onPhase">,
): Promise<PhaseRun> => {
	const files = {
		GITHUB_OUTPUT: join(directory, `${phase}.output`),
		GITHUB_STATE: join(directory, `${phase}.state`),
		GITHUB_STEP_SUMMARY: join(directory, `${phase}.summary`),
		GITHUB_ENV: join(directory, `${phase}.env`),
		GITHUB_PATH: join(directory, `${phase}.path`),
	};
	for (const file of Object.values(files)) writeFileSync(file, "");
	options.onPhase?.(phase);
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
			if (options.echo === true) process.stdout.write(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr.push(chunk);
			if (options.echo === true) process.stderr.write(chunk);
		});
		live.add(child);
		installReaper();
		const timers: Array<NodeJS.Timeout> = [
			setTimeout(() => {
				if (child.pid !== undefined) killTree(child.pid);
			}, options.phaseTimeoutMs ?? 20_000),
		];
		const watched = options.signalMainWhenFile;
		if (phase === "main" && watched !== undefined) {
			const poll = setInterval(() => {
				if (existsSync(watched) && statSync(watched).size > 0) {
					clearInterval(poll);
					child.kill("SIGINT");
				}
			}, 50);
			timers.push(poll);
		}
		child.on("error", (error) => {
			live.delete(child);
			for (const timer of timers) clearTimeout(timer);
			reject(error);
		});
		child.on("close", (status) => {
			live.delete(child);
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

/** `RUNNER_ARCH` values and the Node spelling the tool cache's path uses. */
const NODE_ARCH: Readonly<Record<string, string>> = { X64: "x64", ARM64: "arm64" };

/**
 * Writes the seeded entries under `toolCache`, at the paths the kit's
 * `ToolInstaller.cachePath` names.
 *
 * @remarks
 * The kit is imported here and not at the top of the file, so `pnpm local`,
 * which never seeds, does not load it. The import is a package specifier, not a
 * relative path, so Node's type stripping can resolve it.
 */
const seedToolCache = async (
	toolCache: string,
	runnerArch: string,
	entries: ReadonlyArray<ToolCacheEntry>,
): Promise<void> => {
	const { ToolInstaller } = await import("@effected/github-actions");
	const arch = NODE_ARCH[runnerArch];
	if (arch === undefined) throw new Error(`Cannot seed a tool cache for RUNNER_ARCH ${runnerArch}`);
	for (const entry of entries) {
		const directory = ToolInstaller.cachePath({ root: toolCache, tool: entry.tool, version: entry.version, arch });
		mkdirSync(directory, { recursive: true });
		for (const [name, content] of Object.entries(entry.files)) {
			const file = join(directory, name);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, content);
			chmodSync(file, 0o755);
		}
	}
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
		const toolCache = join(directory, "toolcache");
		mkdirSync(workspace);
		mkdirSync(runnerTemp);
		mkdirSync(toolCache);
		const base: Record<string, string> = {
			...inherited(),
			...runnerContext(workspace, runnerTemp, toolCache),
			...options.runner,
			...options.inputs,
		};
		for (const name of options.unset ?? []) {
			// A name that is not there is a typo, or a variable the harness never sets: either way the line proves nothing.
			if (!Object.hasOwn(base, name)) {
				throw new Error(`runBundleAsync: unset names ${name}, which the run does not have`);
			}
			// The tool cache is seeded from these two after the unset, so removing either would seed the wrong place.
			if (options.toolCache !== undefined && (name === "RUNNER_TOOL_CACHE" || name === "RUNNER_ARCH")) {
				throw new Error(`runBundleAsync: ${name} cannot be unset in a run that seeds the tool cache`);
			}
			delete base[name];
		}
		if (options.toolCache !== undefined) {
			await seedToolCache(base.RUNNER_TOOL_CACHE, base.RUNNER_ARCH, options.toolCache);
		}
		const main = await runPhase(directory, "main", join(options.distDir, "main.js"), base, options);
		const republished: Record<string, string> = {};
		for (const [key, value] of Object.entries(main.state)) republished[`STATE_${key}`] = value;
		if (options.honorStdoutSaveState === true) {
			for (const line of main.stdout.split("\n")) {
				const saved = /^::save-state name=([^:]+)::(.*)$/u.exec(line);
				if (saved?.[1] !== undefined) republished[`STATE_${saved[1]}`] = saved[2] ?? "";
			}
		}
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
