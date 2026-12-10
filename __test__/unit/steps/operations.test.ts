import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionLogger } from "@effected/github-actions";
import { Effect, FileSystem, Layer, Logger, References } from "effect";
import type { PlanEvent } from "../../../src/contract/event.js";
import { PlanIdentity } from "../../../src/contract/identity.js";
import { Plan, RunOperation } from "../../../src/contract/plan.js";
import type { OperationContext } from "../../../src/operations/run.js";
import {
	UnsupportedRunnerError,
	requireSupportedRunner,
	runOperations,
	skipAll,
} from "../../../src/steps/operations.js";
import { reporterRecordingLayer } from "../../utils/doubles.js";

/**
 * `runOperations` against real `bash` and the real Node services.
 *
 * @remarks
 * Real processes, so `it.live`: the timeout must fire on the real clock, which
 * `it.effect`'s `TestClock` would hold still. Every command here prints
 * nothing (it would go straight into the test run's own stdout), and every
 * case gets a scoped temp directory for the workspace and the runner temp.
 */

const op = (id: string, command: string, extra: { readonly timeoutSeconds?: number } = {}): RunOperation =>
	new RunOperation({ kind: "run", id, name: `Name of ${id}`, command, ...extra });

const plan = (operations: ReadonlyArray<RunOperation>, failFast?: boolean): Plan =>
	new Plan({
		$schema: PlanIdentity.$id,
		id: "pln_1",
		...(failFast === undefined ? {} : { failFast }),
		operations,
	});

/** Everything one run shows: what it returned, the events, and the order of group and log lines. */
interface Observed {
	readonly results: ReadonlyArray<{ readonly id: string; readonly conclusion: string; readonly exitCode?: number }>;
	readonly events: ReadonlyArray<PlanEvent>;
	/** `open <name>` / `close <name>` for each group and `log <level> <message>` for each line, in order. */
	readonly trail: ReadonlyArray<string>;
}

const arrange = (
	subject: Plan,
	os = "Linux",
	pathPrepends: ReadonlyArray<string> = [],
	setupEnvironment: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const root = yield* fs.makeTempDirectoryScoped({ prefix: "silk-ops-" });
		yield* fs.makeDirectory(`${root}/workspace`);
		yield* fs.makeDirectory(`${root}/temp`);
		const context: OperationContext = {
			workspace: `${root}/workspace`,
			tempDirectory: `${root}/temp`,
			environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			os,
			pathPrepends,
			setupEnvironment,
		};
		const events: Array<PlanEvent> = [];
		const trail: Array<string> = [];
		const recorder = Logger.make<unknown, void>(({ logLevel, message }) => {
			trail.push(`log ${logLevel} ${Array.isArray(message) ? message.join(" ") : String(message)}`);
		});
		const logger = ActionLogger.layerTest({
			group: (name, effect) =>
				Effect.gen(function* () {
					trail.push(`open ${name}`);
					return yield* effect.pipe(Effect.ensuring(Effect.sync(() => trail.push(`close ${name}`))));
				}),
		});
		const layers = Layer.mergeAll(
			reporterRecordingLayer(events),
			logger,
			Layer.succeed(References.CurrentLoggers, new Set([recorder])),
			NodeServices.layer,
		);
		const exit = yield* Effect.exit(runOperations(subject, context).pipe(Effect.provide(layers)));
		return { exit, events, trail, root };
	});

const observe = (subject: Plan) =>
	Effect.gen(function* () {
		const { exit, events, trail } = yield* arrange(subject);
		if (exit._tag === "Failure") {
			return assert.fail(`runOperations failed: ${String(exit.cause)}`);
		}
		const observed: Observed = { results: exit.value, events, trail };
		return observed;
	});

const typed = (events: ReadonlyArray<PlanEvent>): ReadonlyArray<string> =>
	events.map((event) =>
		event.type === "run-finished" ? event.type : `${event.type} ${event.operationId}`.replace("operation-", ""),
	);

const conclusions = (observed: Observed): ReadonlyArray<string> => observed.results.map((r) => r.conclusion);

describe("runOperations PATH", () => {
	it.live("a command sees the path prepends, in order, in front of the PATH it inherited", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const subject = plan([op("a", 'printf %s "$PATH" > "$PWD/seen"')]);
				const { exit, root } = yield* arrange(subject, "Linux", ["/silk-first", "/silk-second"]);
				assert.strictEqual(exit._tag, "Success");
				const seen = yield* fs.readFileString(`${root}/workspace/seen`);
				const segments = seen.split(":");
				assert.deepStrictEqual(segments.slice(0, 2), ["/silk-first", "/silk-second"]);
				assert.strictEqual(seen, `/silk-first:/silk-second:${process.env.PATH ?? "/usr/bin:/bin"}`);
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);
});

describe("runOperations environment from setup", () => {
	/** An operation that writes `NAME` and `OTHER` as the command saw them. */
	const reading = (env?: Readonly<Record<string, string>>) =>
		plan([{ ...op("a", 'printf "%s|%s" "$NAME" "$OTHER" > "$PWD/seen"'), ...(env === undefined ? {} : { env }) }]);

	it.live("a command sees what setup added, and an operation's own env wins over it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const added = { NAME: "from-setup", OTHER: "from-setup" };
				const plain = yield* arrange(reading(), "Linux", [], added);
				assert.strictEqual(yield* fs.readFileString(`${plain.root}/workspace/seen`), "from-setup|from-setup");
				const overridden = yield* arrange(reading({ NAME: "from-plan" }), "Linux", [], added);
				assert.strictEqual(yield* fs.readFileString(`${overridden.root}/workspace/seen`), "from-plan|from-setup");
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	describe("an operation that names the store variable in one spelling", () => {
		const store = "/setup/store";
		const added = { pnpm_config_store_dir: store, PNPM_CONFIG_STORE_DIR: store };
		/** Both spellings, as the command saw them. */
		const storeReading = (env: Readonly<Record<string, string>>) =>
			plan([{ ...op("a", 'printf "%s|%s" "$pnpm_config_store_dir" "$PNPM_CONFIG_STORE_DIR" > "$PWD/seen"'), env }]);
		const seenWith = (env: Readonly<Record<string, string>>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const { root } = yield* arrange(storeReading(env), "Linux", [], added);
					return yield* fs.readFileString(`${root}/workspace/seen`);
				}).pipe(Effect.provide(NodeServices.layer)),
			);

		it.live("the lower-case spelling alone leaves the command no upper-case one from setup", () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* seenWith({ pnpm_config_store_dir: "/own" }), "/own|");
			}),
		);

		it.live("the upper-case spelling alone leaves the command no lower-case one from setup", () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* seenWith({ PNPM_CONFIG_STORE_DIR: "/own" }), "|/own");
			}),
		);
	});

	describe("an operation that names a BATS variable", () => {
		const added = { BATS_PATH: "/setup/bats", BATS_LIB_PATH: "/setup/libs" };
		/** The two variables, as the command saw them. */
		const batsReading = (env?: Readonly<Record<string, string>>) =>
			plan([
				{
					...op("a", 'printf "%s|%s|%s" "$BATS_PATH" "$BATS_LIB_PATH" "$bats_lib_path" > "$PWD/seen"'),
					...(env === undefined ? {} : { env }),
				},
			]);
		const seenWith = (env?: Readonly<Record<string, string>>) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const { root } = yield* arrange(batsReading(env), "Linux", [], added);
					return yield* fs.readFileString(`${root}/workspace/seen`);
				}).pipe(Effect.provide(NodeServices.layer)),
			);

		it.live("a command that sets none sees both of setup's", () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* seenWith(), "/setup/bats|/setup/libs|");
			}),
		);

		it.live("BATS_LIB_PATH in its own env wins, and BATS_PATH is still setup's", () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* seenWith({ BATS_LIB_PATH: "/own" }), "/setup/bats|/own|");
			}),
		);

		it.live("bats_lib_path in its own env replaces setup's upper-case one, whatever the case", () =>
			Effect.gen(function* () {
				assert.strictEqual(yield* seenWith({ bats_lib_path: "/own" }), "/setup/bats||/own");
			}),
		);
	});

	it.live("with nothing added a command sees nothing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const none = yield* arrange(reading());
				assert.strictEqual(yield* fs.readFileString(`${none.root}/workspace/seen`), "|");
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);
});

describe("runOperations", () => {
	it.live("runs every operation in order and reports each", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(plan([op("a", "true"), op("b", "exit 2"), op("c", "true")]));
				assert.deepStrictEqual(conclusions(observed), ["success", "failure", "success"]);
				assert.deepStrictEqual(
					observed.results.map((r) => r.id),
					["a", "b", "c"],
				);
				assert.deepStrictEqual(typed(observed.events), [
					"started a",
					"finished a",
					"started b",
					"finished b",
					"started c",
					"finished c",
				]);
				// The finished event carries exactly what the result does.
				const finished = observed.events.filter((e) => e.type === "operation-finished");
				assert.strictEqual(finished[1]?.type === "operation-finished" ? finished[1].exitCode : -1, 2);
				assert.strictEqual(finished[1]?.type === "operation-finished" ? finished[1].conclusion : "", "failure");
				assert.strictEqual(finished[0]?.type === "operation-finished" ? finished[0].exitCode : -1, 0);
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	it.live("runs each operation in a group named for it, and logs its line after the group closes", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(plan([op("a", "true"), op("b", "exit 2")]));
				const marks = observed.trail.filter((line) => !line.startsWith("log ") || line.includes(": "));
				const lineA = "log Info Name of a: success (exit 0)";
				const lineB = "log Info Name of b: failure (exit 2)";
				const at = (needle: string) => marks.indexOf(needle);
				assert.isAbove(at("open Name of a"), -1);
				assert.isAbove(at("close Name of a"), at("open Name of a"));
				// The line is logged after the group closed, and before the next one opens.
				assert.isAbove(at(lineA), at("close Name of a"));
				assert.isAbove(at("open Name of b"), at(lineA));
				assert.isAbove(at(lineB), at("close Name of b"));
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	it.live("failFast skips the rest after a failure", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(plan([op("a", "true"), op("b", "exit 2"), op("c", "true")], true));
				assert.deepStrictEqual(conclusions(observed), ["success", "failure", "skipped"]);
				assert.deepStrictEqual({ ...observed.results[2] }, { id: "c", conclusion: "skipped", durationMs: 0 });
				// c has a finished event and no started event.
				assert.deepStrictEqual(typed(observed.events), [
					"started a",
					"finished a",
					"started b",
					"finished b",
					"finished c",
				]);
				const last = observed.events.at(-1);
				assert.deepStrictEqual(last, {
					type: "operation-finished",
					operationId: "c",
					conclusion: "skipped",
					durationMs: 0,
				});
				// A skipped operation opens no group: it gets its line only.
				assert.isFalse(observed.trail.includes("open Name of c"));
				assert.isTrue(observed.trail.includes("log Info Name of c: skipped"));
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	it.live("failFast false is the same as unset: every operation runs", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(plan([op("a", "exit 1"), op("b", "true")], false));
				assert.deepStrictEqual(conclusions(observed), ["failure", "success"]);
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	it.live("failFast also stops after a timeout", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(
					plan([op("a", "sleep 30", { timeoutSeconds: 1 }), op("b", "true"), op("c", "true")], true),
				);
				assert.deepStrictEqual(conclusions(observed), ["timed_out", "skipped", "skipped"]);
				assert.deepStrictEqual(typed(observed.events), ["started a", "finished a", "finished b", "finished c"]);
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);

	it.live("an empty operations list yields no results and no events", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const observed = yield* observe(plan([]));
				assert.deepStrictEqual(observed.results, []);
				assert.deepStrictEqual(observed.events, []);
			}).pipe(Effect.provide(NodeServices.layer)),
		),
	);
});

describe("requireSupportedRunner", () => {
	it.effect("refuses a Windows runner with the runner named", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(requireSupportedRunner("Windows"));
			assert.instanceOf(error, UnsupportedRunnerError);
			assert.strictEqual(error.os, "Windows");
			assert.strictEqual(error.message, "silk-action does not support Windows runners yet.");
		}),
	);

	it.effect("accepts every other runner", () =>
		Effect.gen(function* () {
			for (const os of ["Linux", "macOS"]) {
				yield* requireSupportedRunner(os);
			}
		}),
	);
});

describe("skipAll", () => {
	it("marks every operation skipped", () => {
		const results = skipAll(plan([op("a", "true"), op("b", "true")]));
		assert.deepStrictEqual(
			results.map((r) => ({ ...r })),
			[
				{ id: "a", conclusion: "skipped", durationMs: 0 },
				{ id: "b", conclusion: "skipped", durationMs: 0 },
			],
		);
	});

	it("is empty for a plan with no operations", () => {
		assert.deepStrictEqual(skipAll(plan([])), []);
	});
});
