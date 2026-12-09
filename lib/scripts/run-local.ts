/**
 * `pnpm local` — run the built action on this machine, the way a runner would.
 *
 * @remarks
 * Executes `dist/main.js` then `dist/post.js` as separate Node processes over
 * temp runner files, with every input `action.yml` declares present (the
 * supplied value, else its manifest default, else `""`). Each phase's output
 * is printed as it is written, then the outputs and the job summary. Same
 * harness as `__test__/integration/bundle.int.test.ts`, without its 20-second
 * phase limit: a phase may run as long as a GitHub-hosted job (6 hours).
 *
 * Ctrl-C cancels the run the way a runner does: the action stops its command,
 * then `post` runs. A second Ctrl-C, or one while no phase is running, exits at
 * once and kills whatever the run started.
 *
 * The plan's commands run for real, in an empty temp workspace, on this
 * machine. There is no bot: an inline plan fetches nothing and reports
 * nothing. A plan with `setup` is the exception: its runtimes are downloaded
 * (from nodejs.org, GitHub releases) into an empty tool cache the run owns and
 * removes, for THIS machine's platform and architecture (`RUNNER_OS` and
 * `RUNNER_ARCH` are taken from it, so the runtime that comes down is one this
 * machine can run), and the script says so before it starts. With no plan at all the action fails the way it does on a runner
 * (`Set one of plan-id and plan.`); the script adds no check of its own.
 *
 * Run `pnpm build` first — this runs whatever `dist/` holds.
 *
 * ```sh
 * pnpm local --plan-file ./my-plan.json             # the file's text becomes the `plan` input
 * pnpm local plan='{"$schema":"…","id":"p","operations":[]}'
 * pnpm local --plan-file ./my-plan.json --debug     # RUNNER_DEBUG=1
 * ```
 *
 * Node runs this file through its own type stripping, which does not map the
 * `.js` specifiers the rest of the repo uses onto `.ts` sources. So the
 * helpers are imported TYPE-ONLY under their usual specifiers (erased at
 * runtime) and loaded as VALUES from their `.ts` URLs.
 *
 * @module run-local
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Manifest = typeof import("../../__test__/utils/action-manifest.js");
type Runner = typeof import("../../__test__/utils/runner.js");

const helper = (name: string): string => new URL(`../../__test__/utils/${name}.ts`, import.meta.url).href;
const { runnerInputs }: Manifest = await import(helper("action-manifest"));
const { interruptRunning, runBundleAsync }: Runner = await import(helper("runner"));

const USAGE = [
	"Usage: pnpm local [--plan-file <path>] [--debug] [input=value ...]",
	"",
	"  --plan-file <path>   read the plan from a JSON file (sets the `plan` input)",
	"  --debug              run with step debugging (RUNNER_DEBUG=1)",
	"  input=value          any input action.yml declares; the rest take their defaults",
].join("\n");

function fail(message: string): never {
	console.error(`${message}\n\n${USAGE}`);
	process.exit(64);
}

const args = process.argv.slice(2);
let debug = false;
let planFile: string | undefined;
const supplied: Record<string, string> = {};
for (let index = 0; index < args.length; index++) {
	const arg = args[index] ?? "";
	if (arg === "--help" || arg === "-h") {
		console.log(USAGE);
		process.exit(0);
	} else if (arg === "--debug") {
		debug = true;
	} else if (arg === "--plan-file" || arg.startsWith("--plan-file=")) {
		const value = arg === "--plan-file" ? args[++index] : arg.slice("--plan-file=".length);
		if (value === undefined || value === "") fail("--plan-file needs a path.");
		planFile = value;
	} else {
		const separator = arg.indexOf("=");
		if (separator <= 0) fail(`Expected input=value, got: ${arg}`);
		supplied[arg.slice(0, separator)] = arg.slice(separator + 1);
	}
}

if (planFile !== undefined) {
	if (supplied.plan !== undefined) fail("Give the plan as --plan-file or as plan=..., not both.");
	try {
		supplied.plan = readFileSync(planFile, "utf8");
	} catch (error) {
		fail(`Cannot read ${planFile}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

// Ctrl-C reaches the action directly (it shares this terminal's process group), but a signal sent to
// this process alone would not. Either way the action's own handler interrupts the program and stops
// the plan's command, then the run finishes as a runner's would: `post`, then the report below. A
// second signal, or one with no phase running, exits; the harness's exit handler kills what is left.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		if (interrupted || !interruptRunning(signal)) process.exit(130);
		interrupted = true;
		console.error(`\nInterrupting the action (${signal}). Press Ctrl-C again to exit now.`);
	});
}

/** Whether the plan the run will be given names a `setup` section. A plan that is not JSON has none to name. */
const planHasSetup = (plan: string | undefined): boolean => {
	if (plan === undefined) return false;
	try {
		const parsed: unknown = JSON.parse(plan);
		return typeof parsed === "object" && parsed !== null && "setup" in parsed;
	} catch {
		return false;
	}
};

/** The runner's own names for this machine's `process.platform` and `process.arch`. */
const RUNNER_OS: Readonly<Record<string, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const RUNNER_ARCH: Readonly<Record<string, string>> = { x64: "X64", arm64: "ARM64", ia32: "X86", arm: "ARM" };

// A plan with `setup` is installed for this machine, not for the harness's default of Linux X64: a Linux
// runtime fetched on a Mac would install and then fail its own version check. A machine the action does
// not support is passed through as it is, so the setup phase refuses it by name.
const hostRunner: Record<string, string> = planHasSetup(supplied.plan)
	? {
			RUNNER_OS: RUNNER_OS[process.platform] ?? process.platform,
			RUNNER_ARCH: RUNNER_ARCH[process.arch] ?? process.arch,
		}
	: {};
if (planHasSetup(supplied.plan)) {
	console.log(
		`The plan has a setup section: its runtimes are downloaded for ${hostRunner.RUNNER_OS} ${hostRunner.RUNNER_ARCH}, into a temporary tool cache that is removed afterwards.`,
	);
}

/** As long as a job on a GitHub-hosted runner may run. */
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

const run = await runBundleAsync({
	distDir: fileURLToPath(new URL("../../dist", import.meta.url)),
	inputs: runnerInputs(supplied),
	runner: { ...hostRunner, ...(debug ? { RUNNER_DEBUG: "1" } : {}) },
	phaseTimeoutMs: SIX_HOURS_MS,
	echo: true,
	onPhase: (phase) => console.log(`\n=== ${phase} ===`),
});

console.log(`\n=== exit: main ${run.main.status}, post ${run.post.status} ===`);
console.log("\n=== outputs ===");
for (const [name, value] of Object.entries(run.main.outputs)) console.log(`${name}: ${value}`);
console.log("\n=== job summary ===");
console.log(run.main.summary === "" ? "(empty)" : run.main.summary);

process.exitCode = run.main.status === 0 && run.post.status === 0 ? 0 : 1;
