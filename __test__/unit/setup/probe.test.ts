import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Run } from "@effected/commands";
import { Cause, Duration, Effect, Exit, Fiber, FileSystem, Logger, Option, References, Tracer } from "effect";
import { ChildProcess } from "effect/process";
import type { Host } from "../../../src/setup/host.js";
import type { Probe, ProbeLimits } from "../../../src/setup/probe.js";
import { checkVersion, linesOf, probeVersion } from "../../../src/setup/probe.js";
import { stageRuntime } from "../../utils/runtimes.js";

const LIMITS: ProbeLimits = { timeout: Duration.seconds(30), killGrace: Duration.seconds(2) };

/** Parses the way a bare `--version` report does: one line, taken as it is. */
const bare = (text: string): Option.Option<string> => {
	const lines = linesOf(text);
	return lines.length === 1 ? Option.some(lines[0] ?? "") : Option.none();
};

const check = (outcome: Probe, expected = "1.2.3") =>
	Effect.exit(checkVersion("The installed thing", LIMITS, bare, expected, outcome));

const messageOf = (exit: Exit.Exit<void, string>): string => {
	assert.isTrue(Exit.isFailure(exit), "expected the check to fail");
	return Exit.isFailure(exit) ? Option.getOrThrow(Cause.findErrorOption(exit.cause)) : "";
};

/**
 * Every outcome a probe can have. `checkVersion` must rule on each of them, so a variant added to `Probe` has to
 * be added here too, and this fails to compile until it is (and `checkVersion` fails to compile until it rules on it).
 */
type MutuallyExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : A) : B;
const _everyOutcomeIsListed: MutuallyExact<
	Probe["_tag"],
	"Reported" | "TooLong" | "Failed" | "Signaled" | "TimedOut" | "CouldNotRun"
> = true;

describe("checkVersion", () => {
	it("every outcome of a probe is ruled on", () => {
		assert.isTrue(_everyOutcomeIsListed);
	});

	it.effect("passes the version asked for", () =>
		Effect.gen(function* () {
			assert.isTrue(Exit.isSuccess(yield* check({ _tag: "Reported", text: "1.2.3\n" })));
		}),
	);

	it.effect("refuses a report that cannot be read, without echoing it", () =>
		Effect.gen(function* () {
			const message = messageOf(yield* check({ _tag: "Reported", text: "1.2.3\nHOSTILE\n" }));
			assert.include(message, "could not be read");
			assert.notInclude(message, "HOSTILE");
		}),
	);

	it.effect("refuses another version, naming both", () =>
		Effect.gen(function* () {
			const message = messageOf(yield* check({ _tag: "Reported", text: "1.2.4\n" }));
			assert.include(message, "1.2.4");
			assert.include(message, "1.2.3");
		}),
	);

	for (const [outcome, says] of [
		[{ _tag: "TooLong" }, "could not be read"],
		[{ _tag: "Failed", code: 7 }, "exit code 7"],
		[{ _tag: "Signaled" }, "stopped by a signal"],
		[{ _tag: "TimedOut" }, "did not answer within 30 seconds"],
		[{ _tag: "CouldNotRun" }, "could not be run"],
	] as const satisfies ReadonlyArray<readonly [Probe, string]>) {
		it.effect(`refuses ${outcome._tag}: ${says}`, () =>
			Effect.gen(function* () {
				const message = messageOf(yield* check(outcome));
				assert.include(message, "The installed thing");
				assert.include(message, says);
			}),
		);
	}
});

/** The probe over a real child: the bounds of what it reads and what it ignores, through the kit's `Run.collect`. */
describe("probeVersion", () => {
	const HOST: Host = { platform: "linux", arch: "x64" };

	/** Runs a staged script as the probe and answers how it ended. The script's own shell builtins only: the environment is empty. */
	const probed = (body: string, limits: ProbeLimits = LIMITS) =>
		Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageRuntime("node", `#!/bin/sh\n${body}\n`);
				return yield* probeVersion(`${staged.binDir}/node`, { host: HOST, environment: {}, cwd: tmpdir(), limits });
			}),
		).pipe(Effect.provide(NodeServices.layer));

	/** The shell spelling of writing `count` bytes of `byte` to a stream. */
	const bytes = (count: number, target = "") => `printf '%${count}s' ''${target}`;

	it.live("a report of exactly 1024 bytes is read in full", () =>
		Effect.gen(function* () {
			const outcome = yield* probed(bytes(1024));
			assert.strictEqual(outcome._tag, "Reported");
			assert.strictEqual(outcome._tag === "Reported" ? outcome.text.length : -1, 1024);
		}),
	);

	it.live("a report of 1025 bytes is too long, with nothing of it kept", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed(bytes(1025)), { _tag: "TooLong" });
		}),
	);

	it.live("stderr is ignored and not counted: 200 KB of it beside a short report is still the report", () =>
		Effect.gen(function* () {
			const noise = `i=0; while [ $i -lt 2000 ]; do ${bytes(100, " >&2")}; i=$((i+1)); done`;
			assert.deepStrictEqual(yield* probed(`${noise}\nprintf 'v1.2.3\\n'`), { _tag: "Reported", text: "v1.2.3\n" });
		}),
	);

	it.live("a non-zero exit is Failed with its code, and what it printed is not in the answer", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed("printf 'SECRET'; printf 'SECRET' >&2; exit 7"), {
				_tag: "Failed",
				code: 7,
			});
		}),
	);

	it.live("a child ended by a signal it sent itself is Signaled", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* probed("kill -KILL $$"), { _tag: "Signaled" });
		}),
	);

	it.live("a binary that is not there could not be run", () =>
		Effect.gen(function* () {
			const outcome = yield* probeVersion("/nonexistent/silk-probe/bin", {
				host: HOST,
				environment: {},
				cwd: tmpdir(),
				limits: LIMITS,
			}).pipe(Effect.provide(NodeServices.layer));
			assert.deepStrictEqual(outcome, { _tag: "CouldNotRun" });
		}),
	);

	it.live("a child that outlives the deadline is TimedOut", () =>
		Effect.gen(function* () {
			const limits = { timeout: Duration.millis(300), killGrace: Duration.millis(200) };
			assert.deepStrictEqual(yield* probed("while :; do :; done", limits), { _tag: "TimedOut" });
		}),
	);

	/** One thing the recorder saw: what kind it was, the span it belongs to and its text. */
	interface Seen {
		readonly kind: string;
		readonly span: string;
		readonly text: string;
	}

	/**
	 * Runs a staged script as the probe under a logger at level `All` and a tracer that records every span: its name,
	 * attributes, events and how it ended, the exit rendered every way an exporter could (the object as `util.inspect`
	 * shows it, a failure's `Cause.pretty`, `String`, `message` and `JSON.stringify`, and a success's value as JSON).
	 * Answers the outcome and everything recorded, as `records` and as one text. Spans of every level are kept, the
	 * kit's `Debug` ones included.
	 */
	const observed = (body: string, limits: ProbeLimits = LIMITS, run: typeof probeVersion = probeVersion) => {
		const records: Array<Seen> = [];
		const tracer = Tracer.make({
			span: (options) => {
				const attributes = new Map<string, unknown>();
				records.push({ kind: "span", span: options.name, text: options.name });
				return {
					_tag: "Span",
					name: options.name,
					spanId: "00",
					traceId: "00",
					parent: options.parent,
					annotations: options.annotations,
					status: { _tag: "Started", startTime: options.startTime },
					attributes,
					links: options.links,
					sampled: options.sampled,
					kind: options.kind,
					end: (_end, exit) => {
						const note = (kind: string, text: string) => records.push({ kind, span: options.name, text });
						note("exit-inspect", inspect(exit, { depth: null }));
						if (Exit.isSuccess(exit)) {
							note("exit-value", JSON.stringify(exit.value));
							return;
						}
						note("exit-pretty", Cause.pretty(exit.cause));
						for (const reason of exit.cause.reasons) {
							if (Cause.isFailReason(reason)) {
								note("exit-string", String(reason.error));
								note("exit-message", reason.error instanceof Error ? reason.error.message : "");
								note("exit-json", JSON.stringify(reason.error));
							}
						}
					},
					attribute: (key, value) => {
						attributes.set(key, value);
						records.push({ kind: "attribute", span: options.name, text: `${key}=${inspect(value, { depth: null })}` });
					},
					event: (name, _time, eventAttributes) => {
						records.push({
							kind: "event",
							span: options.name,
							text: `${name} ${inspect(eventAttributes, { depth: null })}`,
						});
					},
					addLinks: () => {},
				};
			},
		});
		const logs: Array<string> = [];
		const recorder = Logger.make<unknown, void>(({ logLevel, message, cause }) => {
			logs.push(
				`${logLevel} ${inspect(message, { depth: null })} ${cause.reasons.length === 0 ? "" : Cause.pretty(cause)}`,
			);
		});
		return Effect.scoped(
			Effect.gen(function* () {
				const staged = yield* stageRuntime("node", `#!/bin/sh\n${body}\n`);
				const outcome = yield* run(`${staged.binDir}/node`, {
					host: HOST,
					environment: {},
					cwd: tmpdir(),
					limits,
				}).pipe(
					Effect.withTracer(tracer),
					Effect.provide(Logger.layer([recorder])),
					Effect.provideService(References.MinimumLogLevel, "All"),
					Effect.provideService(References.MinimumTraceLevel, "All"),
				);
				const seen = [...records.map((record) => `${record.kind} ${record.span} ${record.text}`), ...logs].join("\n");
				return { outcome, seen, records };
			}),
		).pipe(Effect.provide(NodeServices.layer));
	};

	const MARKER = "MARKER-FROM-THE-CHILD";
	const SHORT = { timeout: Duration.millis(400), killGrace: Duration.millis(200) };

	for (const [label, body, limits, expected] of [
		["a child that prints and is then ended by a signal", `printf '${MARKER}'; kill -KILL $$`, LIMITS, "Signaled"],
		["a child that prints and exits non-zero", `printf '${MARKER}'; exit 7`, LIMITS, "Failed"],
		["a child that prints past the cap, marker first", `printf '${MARKER}'; ${bytes(2000)}`, LIMITS, "TooLong"],
		["a child that prints and then never answers", `printf '${MARKER}'; while :; do :; done`, SHORT, "TimedOut"],
	] as const) {
		it.live(`nothing ${label} printed reaches a log line or a span`, () =>
			Effect.gen(function* () {
				const { outcome, seen } = yield* observed(body, limits);
				assert.strictEqual(outcome._tag, expected);
				assert.notInclude(seen, MARKER);
				// Tracing is off for the whole call, the kit's own child spans inside it included: no span at all.
				assert.notInclude(seen, "span ");
			}),
		);
	}

	/** The kit's own call, with no guard around it: what the probe would be without `Effect.withTracerEnabled(false)`. */
	const unguarded =
		(limits: ProbeLimits): typeof probeVersion =>
		(file) =>
			Run.collect(ChildProcess.make(file, ["--version"], { stdin: "ignore", stderr: "ignore" }), {
				maxOutputBytes: 1024,
				timeout: limits.timeout,
				killGrace: limits.killGrace,
			}).pipe(Effect.ignore, Effect.as<Probe>({ _tag: "CouldNotRun" }));

	it.live("control: the recorder sees the kit's spans, a timed-out run's child span included", () =>
		Effect.gen(function* () {
			const { seen } = yield* observed("while :; do :; done", SHORT, unguarded(SHORT));
			assert.include(seen, "span effected.commands.Run.collect");
			assert.include(seen, "span effected.commands.deadline.stopChild");
		}),
	);

	/**
	 * Why the guard stays. The kit's `Run.collect` is a span, recorded here with the guard off, and its exit no longer
	 * puts a child's output in the failure's `message`, `String` or `Cause.pretty` (round 9). Two renderings an exporter
	 * could still produce hold it, though: a failure's own fields (`CommandFailedError.stdout`, which `JSON.stringify` and
	 * `util.inspect` show) and a success's value (a non-zero exit is a result, and it carries `stdout`). So the listed
	 * kinds, and no others, hold the marker. When the kit stops carrying the output on a span's exit, this fails on the
	 * kinds that no longer leak: that is the moment the guard can go.
	 */
	for (const [label, body, limits, leaking] of [
		[
			"a child that prints and is then ended by a signal",
			`printf '${MARKER}'; kill -KILL $$`,
			LIMITS,
			["exit-inspect", "exit-json"],
		],
		["a child that prints and exits non-zero", `printf '${MARKER}'; exit 7`, LIMITS, ["exit-inspect", "exit-value"]],
		["a child that prints past the cap, marker first", `printf '${MARKER}'; ${bytes(2000)}`, LIMITS, []],
		["a child that prints and then never answers", `printf '${MARKER}'; while :; do :; done`, SHORT, []],
	] as const) {
		it.live(
			`unguarded, the kit's span exit for ${label} holds its output only in: ${leaking.join(", ") || "nothing"}`,
			() =>
				Effect.gen(function* () {
					const { records } = yield* observed(body, limits, unguarded(limits));
					assert.isTrue(
						records.some((record) => record.kind === "span" && record.span === "effected.commands.Run.collect"),
						"the kit's span is recorded",
					);
					const holding = [
						...new Set(records.filter((record) => record.text.includes(MARKER)).map((record) => record.kind)),
					];
					assert.deepStrictEqual(holding.sort(), [...leaking].sort());
					// The three renderings a message, a log line or an exporter's exception event is made from are clean for all four.
					for (const kind of ["exit-message", "exit-pretty", "exit-string"]) {
						assert.notInclude(
							records
								.filter((record) => record.kind === kind)
								.map((record) => record.text)
								.join("\n"),
							MARKER,
						);
					}
				}),
		);
	}

	it.live(
		"an interruption from outside ends a child that ignores SIGTERM within the kill grace",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem;
					const marker = yield* fs.makeTempDirectoryScoped({ prefix: "silk-probe-interrupt-" });
					const staged = yield* stageRuntime(
						"node",
						`#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > '${marker}/pid'\nwhile :; do :; done\n`,
					);
					// The deadline is far away: only the interruption can end this probe, and the grace is what is under test.
					const limits = { timeout: Duration.seconds(60), killGrace: Duration.millis(300) };
					const fiber = yield* Effect.forkChild(
						probeVersion(`${staged.binDir}/node`, { host: HOST, environment: {}, cwd: tmpdir(), limits }),
					);
					let pid = Number.NaN;
					for (let attempt = 0; attempt < 200 && Number.isNaN(pid); attempt++) {
						yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
						const text = yield* fs.readFileString(`${marker}/pid`).pipe(Effect.orElseSucceed(() => ""));
						pid = text === "" ? Number.NaN : Number(text);
					}
					assert.isFalse(Number.isNaN(pid), "the child never started");
					const started = Date.now();
					yield* Fiber.interrupt(fiber);
					const elapsed = Date.now() - started;
					for (let attempt = 0; attempt < 200 && isAlive(pid); attempt++) {
						yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
					}
					const survived = isAlive(pid);
					if (survived) process.kill(pid, "SIGKILL");
					assert.isBelow(elapsed, 5_000, "the interruption waited on a child that ignores SIGTERM");
					assert.isFalse(survived, "the probe was left running");
				}),
			).pipe(Effect.provide(NodeServices.layer)),
		20_000,
	);
});

/** Whether a process with this id is running. */
const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
