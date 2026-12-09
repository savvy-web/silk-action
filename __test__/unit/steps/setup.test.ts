import { assert, describe, it } from "@effect/vitest";
import { ActionEnvironment } from "@effected/github-actions";
import { Cause, Effect, Exit, Option } from "effect";
import { PlanSetup, SetupRuntime } from "../../../src/contract/setup.js";
import { SetupError } from "../../../src/setup/error.js";
import type { Host } from "../../../src/setup/host.js";
import { SetupStepError, detectHost, pathPrependsOf, runSetup } from "../../../src/steps/setup.js";

const host: Host = { platform: "linux", arch: "x64" };

const context = { workspace: "/work", host, environment: {} } as const;

const withRuntimes = new PlanSetup({ runtimes: [new SetupRuntime({ name: "node", version: "22.11.0" })] });

describe("runSetup", () => {
	it.effect("fails the runtimes component with the report of what finished, which is nothing", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(runSetup(withRuntimes, context));
			assert.isTrue(Exit.isFailure(exit));
			if (!Exit.isFailure(exit)) return;
			const failure = Cause.findErrorOption(exit.cause);
			assert.isTrue(Option.isSome(failure));
			const error = Option.getOrUndefined(failure);
			assert.instanceOf(error, SetupStepError);
			if (!(error instanceof SetupStepError)) return;
			assert.instanceOf(error.cause, SetupError);
			assert.strictEqual(error.cause.component, "runtimes");
			assert.deepStrictEqual(error.report, { runtimes: [] });
			assert.strictEqual(error.message, error.cause.message);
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
