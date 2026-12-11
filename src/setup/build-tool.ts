/**
 * Setting up a tool the plan builds with its own commands: find the tree on the runner, else build it, check it, and
 * answer the `PATH` directories and variables its operations get.
 *
 * @remarks
 * The plan carries the instructions (`build`, `check`, `path`, `env`) and the action knows no tool by name. One tool is
 * one tree, its **prefix**: `<RUNNER_TOOL_CACHE>/silk-build/<name>/<version>/<arch>`, with the completeness mark
 * `<arch>.complete` beside it. The layout and the mark are this module's own, modelled on the convention
 * `@actions/tool-cache` uses; the installed kit writes no such mark and no kit call reads them. The path is
 * the same on every run of a runner image, so a tree that is compiled against it still works where it is
 * found. The whole sequence for one tool, in this order:
 *
 * 1. **A tree already on the runner comes first.** A prefix that is a real directory with its mark beside it is
 *    complete: its `check` runs and, when it passes, the tree is used and nothing is built (`origin: "runner"`). A tree
 *    whose `check` fails is deleted whole, the mark first and then the prefix, with one warning, and falls through to
 *    the build: this is the one place a tree is repaired, because a tree that links the runner image's own libraries can
 *    stop loading when the image moves. A prefix with no mark (a build that failed, was cancelled or was killed on a
 *    runner whose tool cache persists) is never checked and never used: it is removed before anything is built, so no
 *    file of it survives into the new tree.
 *    A `check` that could not even be started on a found tree (no scratch directory, no `bash`) is not a failed check:
 *    setup fails with `Checking <name> <version> failed: its check command could not be run.` and the tree and its mark
 *    stay.
 * 2. **Otherwise the tree is built** (`origin: "build"`): the prefix is made, empty, `build` runs, then `check` runs, and
 *    only then is the mark written. A `build` that exits non-zero, is ended by a signal, runs past `timeoutSeconds` or
 *    cannot be started fails setup; so does a `check` that fails after a fresh build. None of them leaves a mark, and a
 *    failure or an interruption also removes the prefix (best effort: what it leaves is unmarked, so the next run
 *    removes it before it builds anyway).
 *
 * **What the children get.** `build` and `check` are the plan's commands, run exactly as an operation's command is
 * (`bash --noprofile --norc -eo pipefail -c <command>`), through `isolatedChild` over the action's own environment (its
 * inputs, state and credentials removed, throwaway runner files, so what they write to `GITHUB_PATH`, `GITHUB_ENV` or
 * `GITHUB_OUTPUT` goes to files nobody reads), plus the tool's own `path` directories in front of `PATH`, the tool's `env`
 * and `SILK_TOOL_PREFIX`. They do not get what the rest of setup installed (no runtime, package manager or other tool
 * on `PATH`, none of the store or BATS variables) and they do not run in the workspace: each runs in an empty scratch
 * directory under the runner's temp directory that is gone when it ends. That is hygiene and reproducibility, not a
 * boundary: the commands are the plan's and are trusted, they share the runner's user, its file system and its network,
 * and nothing is filtered or sandboxed. A `check` names its binary by `SILK_TOOL_PREFIX`, because the runner image's own
 * `PATH` may hold another copy of it. Their output is inherited and the action reads none of it.
 *
 * **Where the root is, and why it cannot meet another entry.** The tool cache is shared, and `download.ts` caches under
 * `silk-tool-<name>`, a first path segment that always starts with `silk-tool-`, while this module's root is the
 * segment `silk-build`: no download, runtime, package manager, Biome or BATS entry can have it as its tool name, and an
 * entry of the kit's own layout (`<tool>/<version>/<arch>`) is one level shallower than the prefix, so the kit's `find`
 * can never answer a prefix as its own hit. The kit's installer is not used for the tree, deliberately: `cacheDir`
 * takes a finished directory and renames it into the tool cache, but a build must run against its final path (a
 * tool's install prefix and home directory are often written into what it builds), so the tree has to be built in place, and
 * `cacheDir` writes no `<arch>.complete` mark either. The layout is written here by hand.
 *
 * **Two limits, stated as facts.** (a) Two jobs that share one persisted tool cache and build the same name, version and
 * architecture at once are not supported: the second removes the first's unfinished prefix, and both then build into
 * one path. A hosted runner's tool cache is the job's own. (b) A tree found on the runner is found by name, version and
 * architecture alone, so a plan that changes `build` under the same `version` uses the old tree on a runner whose tool
 * cache persists: a changed `build` gets a new `version`.
 *
 * **What a failure says.** Fixed text, the tool's name and version, and the exit code, the signal or the word
 * `timeoutSeconds`: never the commands' output and never a path the plan chose. The prefix is the runner's own path and
 * is printed in one `Info` line only.
 *
 * Imports from `src/setup/`, `src/contract/` and `operations/child-env.ts` only (a structure test enforces the
 * allowlist).
 *
 * @module setup/build-tool
 */

import { Duration, Effect, FileSystem, Option, Path, Result } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { SetupBuild } from "../contract/setup.js";
import { TOOL_PREFIX_VARIABLE } from "../contract/setup.js";
import { isolatedChild } from "../operations/child-env.js";
import type { SetupError } from "./error.js";
import { toolsFailed as failed } from "./error.js";
import type { Host } from "./host.js";

/** The directory of the runner's tool cache the action builds into: a tool name no download, runtime or installer entry has. */
const BUILD_DIRECTORY = "silk-build";

/** The runner files of a `build` or `check` go in this directory under `<temp>/silk/`, a name no operation id (`^[a-z0-9]`) can have. */
const RUNNER_FILES_DIRECTORY = "_build";

/** The scratch directories a `build` or `check` runs in are made under `<temp>/silk/` with this prefix, which no operation id can have. */
const SCRATCH_PREFIX = "_build-";

/** Where a tool's tree came from: already on the runner, restored from the cache, or built in this run. */
export type BuildOrigin = "runner" | "cache" | "build";

/** What the cache answered for a tool: an entry was restored, it was asked and gave nothing, or it was not asked. */
export type BuildCache = "hit" | "miss" | "off";

/** A tool the plan builds, once it is set up. */
export interface BuiltTool {
	readonly name: string;
	readonly version: string;
	/** Where the tree the commands got came from. */
	readonly origin: BuildOrigin;
	/** What the cache answered. */
	readonly cache: BuildCache;
	/** Directories to put in front of an operation's `PATH`, in the tool's own order. */
	readonly pathPrepends: ReadonlyArray<string>;
	/** Variables the operations receive. Never `SILK_TOOL_PREFIX`, which only the tool's own commands get. */
	readonly environment: Readonly<Record<string, string>>;
}

/** Where and for whom a tool is built. */
export interface BuildContext {
	/** The runner's machine; its architecture is in the prefix. */
	readonly host: Host;
	/** The action's whole environment, read once by the caller from `ActionEnvironment`'s `all`. */
	readonly environment: Readonly<Record<string, string>>;
	/** The runner's temp directory: each child's scratch directory and throwaway runner files are made under `silk/` in it. */
	readonly tempDirectory: string;
	/** The root the trees are built under, from {@link buildRoot}. */
	readonly root: string;
	/** The time a stopped child has to exit on `SIGTERM` before it is killed (a test passes a short one). */
	readonly killGrace?: Duration.Input;
}

/**
 * The directory the action builds tools under: `<RUNNER_TOOL_CACHE>/silk-build`.
 *
 * @remarks
 * `RUNNER_TOOL_CACHE` unset, empty or not an absolute path is a failure with a fixed message that does not repeat the
 * value, so a plan with a `build` tool fails before anything is downloaded on a runner whose tool cache cannot be
 * placed. Only the hosts the action supports (Linux and macOS) exist, so an absolute path starts with `/`.
 */
export const buildRoot = (environment: Readonly<Record<string, string>>): Result.Result<string, SetupError> => {
	const cache = environment.RUNNER_TOOL_CACHE;
	return cache === undefined || !cache.startsWith("/")
		? Result.fail(
				failed(
					"Cannot build the plan's tools: RUNNER_TOOL_CACHE is not set to an absolute path, so there is nowhere to build them.",
				),
			)
		: Result.succeed(`${cache.replace(/\/+$/u, "")}/${BUILD_DIRECTORY}`);
};

/**
 * The directory a tool is built into: `<root>/<name>/<version>/<arch>`.
 *
 * @remarks
 * A name and a version are single path segments by the contract (they start with a letter or a digit and hold no slash),
 * so no tool can leave the root.
 */
export const buildPrefix = (root: string, tool: Pick<SetupBuild, "name" | "version">, host: Host): string =>
	`${root}/${tool.name}/${tool.version}/${host.arch}`;

/** The completeness mark of a prefix: the file `<arch>.complete` beside it, the tool cache's own convention. */
const markOf = (prefix: string): string => `${prefix}.complete`;

/**
 * The directories and variables a tool's operations get: each `path` entry and each `{ path }` value joined under the
 * prefix, each `{ value }` as it is.
 *
 * @remarks
 * The contract keeps a relative path inside the prefix (no `..`, no absolute path), so a join cannot leave it.
 * `SILK_TOOL_PREFIX` is not here: only the tool's own `build` and `check` get it.
 */
export const buildEnvironment = (
	tool: Pick<SetupBuild, "path" | "env">,
	prefix: string,
): { readonly pathPrepends: ReadonlyArray<string>; readonly environment: Readonly<Record<string, string>> } => ({
	pathPrepends: (tool.path ?? []).map((entry) => `${prefix}/${entry}`),
	environment: Object.fromEntries(
		Object.entries(tool.env ?? {}).map(([name, value]) => [
			name,
			"path" in value ? `${prefix}/${value.path}` : value.value,
		]),
	),
});

/** How a child ended, before it is ruled on. */
type Ended =
	| { readonly _tag: "Exited"; readonly code: number }
	| { readonly _tag: "Signaled"; readonly signal: string }
	| { readonly _tag: "TimedOut" }
	| { readonly _tag: "CouldNotRun" };

/**
 * The words a child's ending is told in: an exit code, the operating system's own name for a signal, the plan's own
 * `timeoutSeconds`, or that it could not be started. Never anything the child printed.
 */
const describeEnding = (ended: Ended, timeoutSeconds: number | undefined): string => {
	switch (ended._tag) {
		case "Exited":
			return `exited with exit code ${ended.code}`;
		case "Signaled":
			return `was ended by the signal ${ended.signal}`;
		case "TimedOut":
			return `did not finish within its timeoutSeconds of ${timeoutSeconds}`;
		case "CouldNotRun":
			return "could not be run";
	}
};

/** The two commands a tool carries. */
type Command = "build" | "check";

/** Whether a child's ending is a pass: it exited with code 0. */
const passed = (ended: Ended): ended is { readonly _tag: "Exited"; readonly code: 0 } =>
	ended._tag === "Exited" && ended.code === 0;

/** The `Info` line that says which way a tool went. The prefix is the runner's own path. */
const logWay = (tool: SetupBuild, way: string, prefix: string) =>
	Effect.logInfo(`Build tool ${tool.name} ${tool.version}: ${way} (${prefix})`);

/**
 * Sets up a tool the plan builds: finds it on the runner and checks it, or builds it and checks it, and answers where
 * its directories and variables are.
 *
 * @remarks
 * Fails with a `SetupError` for the `tools` component; see the module doc for what its message may carry, and for what
 * a failure leaves on disk. Interruption is not a failure: it ends the running child (its process group, `SIGTERM` and
 * then `SIGKILL` after the grace), removes the prefix and leaves no mark. The cache is not asked here yet; the restore
 * goes between "nothing complete on the runner" and "build".
 */
export const installBuild = (
	tool: SetupBuild,
	context: BuildContext,
): Effect.Effect<BuiltTool, SetupError, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
		const prefix = buildPrefix(context.root, tool, context.host);
		const mark = markOf(prefix);
		const own = buildEnvironment(tool, prefix);
		const label = `${tool.name} ${tool.version}`;
		const silk = path.join(context.tempDirectory, "silk");

		/** Runs one of the tool's commands in an empty scratch directory of its own, and answers how it ended. */
		const run = (which: Command): Effect.Effect<Ended, never, FileSystem.FileSystem | Path.Path> =>
			Effect.scoped(
				Effect.gen(function* () {
					yield* fs.makeDirectory(silk, { recursive: true });
					// Gone when this scope closes, after the child's own release and the runner files', which are acquired later.
					const scratch = yield* Effect.acquireRelease(
						fs.makeTempDirectory({ directory: silk, prefix: SCRATCH_PREFIX }),
						(directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
					);
					const { options } = yield* isolatedChild(path.join(silk, RUNNER_FILES_DIRECTORY), {
						base: context.environment,
						platform: context.host.platform,
						extra: { ...own.environment, [TOOL_PREFIX_VARIABLE]: prefix },
						pathPrepends: own.pathPrepends,
						cwd: scratch,
						...(context.killGrace === undefined ? {} : { killGrace: context.killGrace }),
					});
					yield* Effect.logInfo(`Build tool ${label}: running its ${which} command`);
					const handle = yield* spawner.spawn(
						ChildProcess.make("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", tool[which]], options),
					);
					const status = yield* tool.timeoutSeconds === undefined
						? Effect.map(handle.exitStatus, Option.some)
						: Effect.timeoutOption(handle.exitStatus, Duration.seconds(tool.timeoutSeconds));
					if (Option.isNone(status)) {
						// Closing the scope ends the process group, escalating after the grace.
						return { _tag: "TimedOut" } as const;
					}
					return status.value._tag === "Signaled"
						? ({ _tag: "Signaled", signal: status.value.signal } as const)
						: ({ _tag: "Exited", code: status.value.code } as const);
				}),
			).pipe(
				// Only what the platform raised: a spawn that failed, or a directory or file that could not be made.
				// Interruption is not an error here and passes through.
				Effect.catch((error) =>
					Effect.as(Effect.logDebug(`The ${which} of ${label} could not be run: ${String(error)}`), {
						_tag: "CouldNotRun",
					} as const),
				),
			);

		/** Removes the prefix and its mark, the mark first so a removal that stops part-way never leaves a mark over a partial tree. */
		const discard = Effect.gen(function* () {
			yield* fs.remove(mark, { recursive: true, force: true });
			yield* fs.remove(prefix, { recursive: true, force: true });
		}).pipe(Effect.mapError(() => failed(`Cannot build ${label}: an earlier tree of it could not be removed.`)));

		/** Whether the prefix is complete: a real directory (never a link) with a regular file as its mark. */
		const complete = Effect.gen(function* () {
			const tree = yield* fs.lstat(prefix);
			const marked = yield* fs.lstat(mark);
			return tree.type === "Directory" && marked.type === "File";
		}).pipe(Effect.orElseSucceed(() => false));

		// 1. A tree already on the runner comes first, when it is complete and its check passes.
		if (yield* complete) {
			const checked = yield* run("check");
			if (passed(checked)) {
				yield* logWay(tool, "found on the runner and its check passed, so it is used as it is", prefix);
				return { name: tool.name, version: tool.version, origin: "runner", cache: "off", ...own };
			}
			// A check that could not even be started (no scratch directory, no bash) says nothing about the tree: setup
			// fails with that, and the tree and its mark stay as they were.
			if (checked._tag === "CouldNotRun") {
				return yield* Effect.fail(
					failed(`Checking ${label} failed: its check command ${describeEnding(checked, tool.timeoutSeconds)}.`),
				);
			}
			yield* Effect.logWarning(
				`Build tool ${label}: the tree on the runner failed its check (its check command ${describeEnding(checked, tool.timeoutSeconds)}), so it is deleted and built again.`,
			);
		}
		// What is left (a tree that failed its check, or one with no mark, whatever it holds) is never used.
		yield* discard;

		// 2. Build it, check it, and only then mark it. A failure or an interruption leaves no mark and removes the prefix.
		yield* Effect.gen(function* () {
			yield* fs
				.makeDirectory(prefix, { recursive: true })
				.pipe(Effect.mapError(() => failed(`Cannot build ${label}: its directory could not be made.`)));
			const built = yield* run("build");
			if (!passed(built)) {
				return yield* Effect.fail(
					failed(`Building ${label} failed: its build command ${describeEnding(built, tool.timeoutSeconds)}.`),
				);
			}
			const checked = yield* run("check");
			if (!passed(checked)) {
				return yield* Effect.fail(
					failed(
						`Checking ${label} failed: its check command ${describeEnding(checked, tool.timeoutSeconds)} after it was built.`,
					),
				);
			}
			yield* fs
				.writeFileString(mark, "")
				.pipe(Effect.mapError(() => failed(`Cannot build ${label}: its completeness mark could not be written.`)));
		}).pipe(Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : discard.pipe(Effect.ignore))));
		yield* logWay(tool, "built in this run and its check passed", prefix);
		return { name: tool.name, version: tool.version, origin: "build", cache: "off", ...own };
	});
