import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment, ToolInstallerError } from "@effected/github-actions";
import { Cause, Effect, Exit, Option } from "effect";
import { PlanSetup, SetupPackageManager, SetupRuntime } from "../../../src/contract/setup.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { SetupStepError, detectHost, pathPrependsOf, runSetup } from "../../../src/steps/setup.js";
import type { ProvisionCall } from "../../utils/runtimes.js";
import { printing, recordingInstaller, stageRuntime, versionScript } from "../../utils/runtimes.js";

const host: Host = { platform: "linux", arch: "x64" };

const context = { workspace: "/work", host, environment: {} } as const;

const node = new SetupRuntime({ name: "node", version: "22.11.0" });
const bun = new SetupRuntime({ name: "bun", version: "1.4.5" });

/** The error a `runSetup` exit failed with; fails the test when it is not a `SetupStepError`. */
const stepErrorOf = (exit: Exit.Exit<unknown, unknown>): SetupStepError => {
	assert.isTrue(Exit.isFailure(exit), "expected the setup to fail");
	if (!Exit.isFailure(exit)) throw new Error("unreachable");
	const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
	assert.instanceOf(error, SetupStepError);
	if (!(error instanceof SetupStepError)) throw new Error("unreachable");
	assert.instanceOf(error.cause, SetupError);
	assert.strictEqual(error.message, error.cause.message);
	return error;
};

/** The binary directory a runtime was staged in. */
const binDirOf = (staged: ReadonlyMap<string, { readonly binDir: string }>, name: string): string => {
	const entry = staged.get(name);
	assert.isDefined(entry, `${name} was not staged`);
	return entry?.binDir ?? "";
};

/**
 * `runSetup` over staged runtimes: each runtime named is staged with a script
 * that prints its own version, and the tool installer answers with it, unless
 * `failing` names the runtime whose install fails.
 */
const setUp = (
	setup: PlanSetup,
	options: {
		readonly failing?: string;
		readonly script?: (runtime: SetupRuntime) => string;
		readonly environment?: Record<string, string>;
	} = {},
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const staged = new Map<string, { readonly directory: string; readonly binDir: string }>();
			for (const runtime of setup.runtimes ?? []) {
				staged.set(
					runtime.name,
					yield* stageRuntime(runtime.name, options.script?.(runtime) ?? versionScript(runtime.name, runtime.version)),
				);
			}
			const calls: Array<ProvisionCall> = [];
			const installer = recordingInstaller(calls, (call) =>
				call.tool === options.failing
					? new ToolInstallerError({ reason: "downloadFailed", subject: "https://example.test/archive" })
					: (staged.get(call.tool) as { readonly directory: string; readonly binDir: string }),
			);
			const exit = yield* Effect.exit(
				runSetup(setup, { ...context, environment: options.environment ?? {} }).pipe(Effect.provide(installer)),
			);
			return { exit, calls, staged };
		}),
	).pipe(Effect.provide(NodeServices.layer));

describe("runSetup", () => {
	it.live(
		"installs the runtimes in plan order: the report lists both and PATH gets both directories in that order",
		() =>
			Effect.gen(function* () {
				const { exit, calls, staged } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }));
				assert.deepStrictEqual(
					calls.map((call) => call.tool),
					["node", "bun"],
				);
				assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
				if (!Exit.isSuccess(exit)) return;
				assert.deepStrictEqual(exit.value.report, {
					runtimes: [
						{ name: "node", version: "22.11.0" },
						{ name: "bun", version: "1.4.5" },
					],
				});
				assert.deepStrictEqual(exit.value.pathPrepends, [binDirOf(staged, "node"), binDirOf(staged, "bun")]);
			}),
	);

	it.live("the order is the plan's: bun first puts bun's directory first", () =>
		Effect.gen(function* () {
			const { exit, staged } = yield* setUp(new PlanSetup({ runtimes: [bun, node] }));
			assert.isTrue(Exit.isSuccess(exit));
			if (!Exit.isSuccess(exit)) return;
			assert.deepStrictEqual(
				exit.value.report.runtimes.map((runtime) => runtime.name),
				["bun", "node"],
			);
			assert.deepStrictEqual(exit.value.pathPrepends, [binDirOf(staged, "bun"), binDirOf(staged, "node")]);
		}),
	);

	it.live("provisions for the context's host", () =>
		Effect.gen(function* () {
			const { calls } = yield* setUp(new PlanSetup({ runtimes: [node] }));
			assert.include(calls[0]?.url ?? "", "linux-x64");
		}),
	);

	it.live("the second runtime failing leaves a report with the first, and stops there", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), { failing: "bun" });
			const error = stepErrorOf(exit);
			assert.strictEqual(error.cause.component, "runtimes");
			assert.include(error.message, "bun");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node", "bun"],
			);
		}),
	);

	it.live("the first runtime failing leaves an empty report and installs nothing after it", () =>
		Effect.gen(function* () {
			const { exit, calls } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), { failing: "node" });
			const error = stepErrorOf(exit);
			assert.deepStrictEqual(error.report, { runtimes: [] });
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node"],
			);
		}),
	);

	it.live("a runtime whose binary reports the wrong version fails the phase with what finished", () =>
		Effect.gen(function* () {
			const { exit } = yield* setUp(new PlanSetup({ runtimes: [node, bun] }), {
				script: (runtime) =>
					runtime.name === "bun" ? printing("1.4.4") : versionScript(runtime.name, runtime.version),
			});
			const error = stepErrorOf(exit);
			assert.include(error.message, "1.4.4");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
		}),
	);

	it.live("each probe runs in the environment the context carries", () =>
		Effect.gen(function* () {
			const needsKept = (runtime: SetupRuntime) =>
				`#!/bin/sh\nif [ "$KEPT" != "yes" ]; then printf 'no\\n'; exit 0; fi\nprintf 'v${runtime.version}\\n'\n`;
			const { exit } = yield* setUp(new PlanSetup({ runtimes: [node] }), {
				script: needsKept,
				environment: { KEPT: "yes" },
			});
			assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "");
		}),
	);

	it.live("a package manager installs the runtimes, then fails its own component with the runtimes in the report", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "npm", version: "11.0.0" }),
			});
			const { exit, calls } = yield* setUp(setup);
			const error = stepErrorOf(exit);
			assert.deepStrictEqual(
				calls.map((call) => call.tool),
				["node"],
			);
			assert.strictEqual(error.cause.component, "packageManager");
			assert.strictEqual(error.message, "this build cannot install a package manager yet");
			assert.deepStrictEqual(error.report, { runtimes: [{ name: "node", version: "22.11.0" }] });
		}),
	);

	it.live("a runtime that fails stops the phase before the package manager is reached", () =>
		Effect.gen(function* () {
			const setup = new PlanSetup({
				runtimes: [node],
				packageManager: new SetupPackageManager({ name: "npm", version: "11.0.0" }),
			});
			const { exit } = yield* setUp(setup, { failing: "node" });
			assert.strictEqual(stepErrorOf(exit).cause.component, "runtimes");
		}),
	);
});

describe("detectHost", () => {
	const detect = (environment: Record<string, string>, os: string) =>
		Effect.exit(detectHost(os).pipe(Effect.provide(ActionEnvironment.layerTest(environment))));

	it.effect("reads RUNNER_ARCH and answers the host", () =>
		Effect.gen(function* () {
			const exit = yield* detect({ RUNNER_ARCH: "ARM64" }, "macOS");
			assert.deepStrictEqual(exit, Exit.succeed({ platform: "darwin", arch: "arm64" }));
		}),
	);

	for (const [name, environment, os, named] of [
		["an unsupported arch", { RUNNER_ARCH: "ARM" }, "Linux", "ARM"],
		["an unsupported OS", { RUNNER_ARCH: "X64" }, "Windows", "Windows"],
		["an unreadable RUNNER_ARCH", { RUNNER_ARCH: "" }, "Linux", "RUNNER_ARCH"],
	] as const) {
		it.effect(`${name} is a host failure that names it, with an empty report`, () =>
			Effect.gen(function* () {
				const exit = yield* detect(environment, os);
				assert.isTrue(Exit.isFailure(exit));
				if (!Exit.isFailure(exit)) return;
				const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
				assert.instanceOf(error, SetupStepError);
				if (!(error instanceof SetupStepError)) return;
				assert.strictEqual(error.cause.component, "host");
				assert.include(error.message, named);
				assert.deepStrictEqual(error.report, { runtimes: [] });
			}),
		);
	}
});

describe("pathPrependsOf", () => {
	it("puts the package manager first, then each runtime in the order given", () => {
		assert.deepStrictEqual(pathPrependsOf({ packageManager: "/pm", runtimes: ["/node", "/bun"] }), [
			"/pm",
			"/node",
			"/bun",
		]);
	});

	it("is the runtimes alone when there is no package manager", () => {
		assert.deepStrictEqual(pathPrependsOf({ runtimes: ["/node", "/bun"] }), ["/node", "/bun"]);
		assert.deepStrictEqual(pathPrependsOf({ runtimes: [] }), []);
	});
});
