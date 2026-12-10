import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CommandFailedError, OutputVeil, Run } from "@effected/commands";
import {
	Cause,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	FileSystem,
	Logger,
	Option,
	References,
	Tracer,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { Host } from "../../../src/setup/host.js";
import type { Probe, ProbeLimits, ProbeOptions } from "../../../src/setup/probe.js";
import { checkVersion, linesOf, probeVersion, withoutCommandOutput } from "../../../src/setup/probe.js";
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
	 * Every string, number and byte an object holds, found by walking its own properties (symbol keys and
	 * non-enumerable ones included), its own accessors and the accessors of its prototype chain (up to a plain
	 * object's), each called on the instance and what it answers read, and the entries of a `Map`, a `Set` and a typed
	 * array, recursively. What a `WeakMap` holds cannot be walked, which is the point.
	 */
	const holdings = (root: unknown): string => {
		const found: Array<string> = [];
		const seen = new Set<unknown>();
		const visit = (value: unknown): void => {
			if (typeof value !== "object" && typeof value !== "function") {
				found.push(String(value));
				return;
			}
			if (value === null || seen.has(value)) return;
			seen.add(value);
			if (ArrayBuffer.isView(value)) {
				found.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8"));
			}
			if (value instanceof Map) {
				for (const [key, entry] of value) {
					visit(key);
					visit(entry);
				}
			}
			if (value instanceof Set) {
				for (const entry of value) visit(entry);
			}
			for (const key of Reflect.ownKeys(value)) {
				found.push(String(key));
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (descriptor === undefined) continue;
				if ("value" in descriptor) {
					visit(descriptor.value);
				} else {
					visit(descriptor.get);
					visit(descriptor.set);
					// What the accessor answers, too: a value only a getter returns is part of what an exporter would read.
					if (descriptor.get !== undefined) {
						try {
							visit(descriptor.get.call(value));
						} catch {
							// A getter that throws holds nothing to read.
						}
					}
				}
			}
			let prototype = Object.getPrototypeOf(value);
			while (
				prototype !== null &&
				prototype !== Object.prototype &&
				prototype !== Function.prototype &&
				prototype !== Array.prototype
			) {
				visit(prototype);
				// An inherited accessor answers for the instance, so it is called on the instance, not on the prototype.
				for (const key of Reflect.ownKeys(prototype)) {
					const inherited = Object.getOwnPropertyDescriptor(prototype, key);
					if (inherited?.get === undefined) continue;
					try {
						visit(inherited.get.call(value));
					} catch {
						// A getter that throws holds nothing to read.
					}
				}
				prototype = Object.getPrototypeOf(prototype);
			}
		};
		visit(root);
		return found.join("\n");
	};

	/** The text of one rendering that can throw (a cyclic structure, a getter): what it threw, as text. */
	const tryRender = (render: () => string | undefined): string => {
		try {
			return render() ?? "";
		} catch (error) {
			return `threw ${String(error)}`;
		}
	};

	/**
	 * Runs a staged script as the probe under a logger at level `All` and a tracer that records every span: its name,
	 * attributes, events and how it ended, the exit rendered every way an exporter could (the object as `util.inspect`
	 * shows it with and without `showHidden`, `JSON.stringify` of the exit, of the failure and of a success's value,
	 * a failure's `Cause.pretty`, `String` and `message`, and a walk of everything the exit holds). Answers the outcome
	 * and everything recorded: the `records` of the spans and the `logs`. Spans of every level are kept, the kit's `Debug` ones
	 * included. `run` is what runs under the recorder.
	 */
	const observedRun = <A, R extends ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>(
		body: string,
		limits: ProbeLimits,
		run: (file: string, options: ProbeOptions) => Effect.Effect<A, never, R>,
	) => {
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
						note("exit-inspect-hidden", inspect(exit, { depth: null, showHidden: true }));
						note(
							"exit-json",
							tryRender(() => JSON.stringify(exit)),
						);
						note("exit-walk", holdings(exit));
						if (Exit.isSuccess(exit)) {
							note(
								"exit-value",
								tryRender(() => JSON.stringify(exit.value)),
							);
							return;
						}
						note("exit-pretty", Cause.pretty(exit.cause));
						note("exit-reasons", exit.cause.reasons.map((reason) => reason._tag).join(","));
						for (const reason of exit.cause.reasons) {
							if (Cause.isFailReason(reason)) {
								note("exit-string", String(reason.error));
								note("exit-message", reason.error instanceof Error ? reason.error.message : "");
								note(
									"exit-error-json",
									tryRender(() => JSON.stringify(reason.error)),
								);
							}
						}
					},
					attribute: (key, value) => {
						attributes.set(key, value);
						records.push({
							kind: "attribute",
							span: options.name,
							text: `${key}=${inspect(value, { depth: null, showHidden: true })}`,
						});
					},
					event: (name, _time, eventAttributes) => {
						records.push({
							kind: "event",
							span: options.name,
							text: `${name} ${inspect(eventAttributes, { depth: null, showHidden: true })}`,
						});
					},
					addLinks: () => {},
				};
			},
		});
		const logs: Array<string> = [];
		const recorder = Logger.make<unknown, void>(({ logLevel, message, cause }) => {
			logs.push(
				`${logLevel} ${inspect(message, { depth: null, showHidden: true })} ${cause.reasons.length === 0 ? "" : Cause.pretty(cause)}`,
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
				return { outcome, records, logs };
			}),
		).pipe(Effect.provide(NodeServices.layer));
	};

	/** {@link observedRun} over the probe itself. */
	const observed = (body: string, limits: ProbeLimits = LIMITS) => observedRun(body, limits, probeVersion);

	const MARKER = "MARKER-FROM-THE-CHILD";
	const SHORT = { timeout: Duration.millis(400), killGrace: Duration.millis(200) };

	const KIT_SPAN = "effected.commands.Run.collect";

	/** Whether any recorded rendering or log line holds the marker, and which. */
	const holding = (records: ReadonlyArray<Seen>, logs: ReadonlyArray<string>): ReadonlyArray<string> => [
		...new Set([
			...records.filter((record) => record.text.includes(MARKER)).map((record) => `${record.kind} ${record.span}`),
			...logs.filter((line) => line.includes(MARKER)).map(() => "log line"),
		]),
	];

	/** Every rendering of what left the call that an exporter, a logger or a `catchCause` could read. */
	const leaving = (exit: Exit.Exit<unknown, unknown>): Record<string, string> => ({
		inspect: inspect(exit, { depth: null }),
		"inspect-hidden": inspect(exit, { depth: null, showHidden: true }),
		json: tryRender(() => JSON.stringify(exit)),
		walk: holdings(exit),
		pretty: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
	});

	// What the kit's span ends with. The probe leaves tracing on: `Run.collect` opens a span, and the kit ends it with
	// a stand-in, an empty token for a result and an error without the child's streams for a failure, while the real
	// ones wait in a `WeakMap` nothing reachable from the exit points to. Every ending a child can have, the success
	// included (a version line is not secret, but the span still holds none of it).
	for (const [label, body, limits, expected] of [
		["a child that prints and is then ended by a signal", `printf '${MARKER}'; kill -KILL $$`, LIMITS, "Signaled"],
		["a child that prints and exits non-zero", `printf '${MARKER}'; exit 7`, LIMITS, "Failed"],
		["a child that prints past the cap, marker first", `printf '${MARKER}'; ${bytes(2000)}`, LIMITS, "TooLong"],
		["a child that prints and then never answers", `printf '${MARKER}'; while :; do :; done`, SHORT, "TimedOut"],
		["a child that reports and exits zero", `printf '${MARKER}\\n'`, LIMITS, "Reported"],
	] as const) {
		it.live(`the kit's span is recorded and nothing ${label} printed is in it or in a log line`, () =>
			Effect.gen(function* () {
				const { outcome, records, logs } = yield* observed(body, limits);
				assert.strictEqual(outcome._tag, expected);
				assert.isTrue(
					records.some((record) => record.kind === "span" && record.span === KIT_SPAN),
					"the kit's span is recorded",
				);
				assert.isTrue(
					records.some((record) => record.kind === "exit-inspect-hidden" && record.span === KIT_SPAN),
					"the span's exit was rendered",
				);
				assert.deepStrictEqual(holding(records, logs), []);
				// The success is the caller's own: the report is in the answer, and in no span.
				if (outcome._tag === "Reported") assert.strictEqual(outcome.text, `${MARKER}\n`);
			}),
		);
	}

	describe("controls: the recorder can see what it is looking for", () => {
		/** A span of our own around the same call with no veil: what the kit's span used to be before it ended with a stand-in. */
		const bare = (file: string, options: ProbeOptions) =>
			Run.collect(ChildProcess.make(file, ["--version"], { cwd: options.cwd, stdin: "ignore", stderr: "ignore" }), {
				timeout: options.limits.timeout,
				killGrace: options.limits.killGrace,
			}).pipe(Effect.withSpan("own span"), Effect.ignore);

		for (const [label, body, kinds] of [
			[
				"a non-zero exit's result",
				`printf '${MARKER}'; exit 7`,
				["exit-inspect", "exit-inspect-hidden", "exit-value", "exit-json", "exit-walk"],
			],
			[
				"a zero exit's result",
				`printf '${MARKER}'`,
				["exit-inspect", "exit-inspect-hidden", "exit-value", "exit-json", "exit-walk"],
			],
			[
				"a signalled child's failure",
				`printf '${MARKER}'; kill -KILL $$`,
				["exit-inspect", "exit-inspect-hidden", "exit-json", "exit-walk", "exit-error-json"],
			],
		] as const) {
			it.live(`a span of ours with no veil holds ${label}`, () =>
				Effect.gen(function* () {
					const { records } = yield* observedRun(body, LIMITS, bare);
					const own = records.filter((record) => record.span === "own span" && record.text.includes(MARKER));
					for (const kind of kinds) {
						assert.isTrue(
							own.some((record) => record.kind === kind),
							`the ${kind} rendering holds the marker`,
						);
					}
				}),
			);
		}

		it("the walk reaches a symbol key, a non-enumerable property, an own accessor, an inherited accessor, bytes, a Map, a Set and the prototype", () => {
			const hidden = {} as Record<PropertyKey, unknown>;
			Object.defineProperty(hidden, "quiet", { value: "IN-NON-ENUMERABLE", enumerable: false });
			Object.defineProperty(hidden, "computed", { get: () => "A-GETTER", enumerable: false });
			hidden[Symbol("IN-A-SYMBOL-KEY")] = 1;
			hidden.bytes = Buffer.from("IN-BYTES");
			hidden.map = new Map([["IN-MAP-KEY", "IN-MAP-VALUE"]]);
			hidden.set = new Set(["IN-SET"]);
			class Holder {
				readonly #hidden = "IN-A-CLASS-GETTER-OVER-PRIVATE-STATE";
				get viaClass(): string {
					return this.#hidden;
				}
			}
			(Holder.prototype as unknown as Record<string, unknown>).onPrototype = "IN-PROTOTYPE";
			hidden.nested = { deeper: [new Holder()] };
			const text = holdings(hidden);
			for (const needle of [
				"IN-NON-ENUMERABLE",
				"A-GETTER",
				"IN-A-CLASS-GETTER-OVER-PRIVATE-STATE",
				"IN-A-SYMBOL-KEY",
				"IN-BYTES",
				"IN-MAP-KEY",
				"IN-MAP-VALUE",
				"IN-SET",
				"IN-PROTOTYPE",
			]) {
				assert.include(text, needle);
			}
		});
	});

	describe("a defect raised while the spawn's scope closes, after a child ended by a signal the run did not send", () => {
		const FINALIZER_DEFECT = "the scope's finalizer defect";

		/**
		 * The real spawner wrapped so that the scope a spawn runs in gains one more finalizer. It runs first when the scope
		 * closes, so the child is still being ended while it runs. Needs the real spawner in its context.
		 */
		const spawnerWithFinalizer = (finalizer: Effect.Effect<void>) =>
			Effect.gen(function* () {
				const real = yield* ChildProcessSpawner.ChildProcessSpawner;
				return ChildProcessSpawner.make((command) =>
					real.spawn(command).pipe(Effect.tap(() => Effect.addFinalizer(() => finalizer))),
				);
			});

		/**
		 * `run` over a spawner whose scope gains a finalizer that dies. Answers the exit: what leaves `run` to its caller.
		 */
		const rigged =
			<A, E>(
				run: (file: string, options: ProbeOptions) => Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
			) =>
			(file: string, options: ProbeOptions) =>
				Effect.gen(function* () {
					const spawner = yield* spawnerWithFinalizer(Effect.die(FINALIZER_DEFECT));
					return yield* Effect.exit(run(file, options)).pipe(
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
					);
				});

		const signalled = `printf '${MARKER}'; kill -KILL $$`;

		it.live("the kit's span is recorded and holds nothing the child printed", () =>
			Effect.gen(function* () {
				const { records, logs } = yield* observedRun(signalled, LIMITS, rigged(probeVersion));
				assert.isTrue(records.some((record) => record.kind === "span" && record.span === KIT_SPAN));
				assert.isTrue(records.some((record) => record.kind === "exit-inspect-hidden" && record.span === KIT_SPAN));
				assert.deepStrictEqual(holding(records, logs), []);
			}),
		);

		it.live(
			"it leaves the probe as a defect, the finalizer's beside the command's, and holds nothing the child printed",
			() =>
				Effect.gen(function* () {
					const { outcome, records, logs } = yield* observedRun(signalled, LIMITS, rigged(probeVersion));
					assert.isTrue(Exit.isFailure(outcome), "the probe does not answer: the defect is not turned into an outcome");
					if (!Exit.isFailure(outcome)) return;
					assert.isTrue(Cause.hasDies(outcome.cause));
					assert.isFalse(Cause.hasFails(outcome.cause));
					const defects = outcome.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
					assert.include(defects, FINALIZER_DEFECT);
					assert.isTrue(
						defects.some((defect) => defect instanceof Error && "kind" in defect && defect.kind === "signaled"),
						"the command's own error is still there, with its kind",
					);
					// The replaced reason keeps the annotations of the one it replaced (its stack frame among them).
					const replaced = outcome.cause.reasons.filter(
						(reason): reason is Cause.Die => Cause.isDieReason(reason) && reason.defect !== FINALIZER_DEFECT,
					);
					assert.strictEqual(replaced.length, 1);
					assert.isDefined(Context.getOrUndefined(Cause.reasonAnnotations(replaced[0] as Cause.Die), Cause.StackTrace));
					const rendered = leaving(outcome);
					assert.deepStrictEqual(
						Object.entries(rendered)
							.filter(([, text]) => text.includes(MARKER))
							.map(([name]) => name),
						[],
					);
					assert.deepStrictEqual(holding(records, logs), []);
				}),
		);

		it.live(
			"control: the same command through Run.collect, with no probe around it, leaves the child's output in the defect",
			() =>
				Effect.gen(function* () {
					const { outcome } = yield* observedRun(
						signalled,
						LIMITS,
						rigged((file, options) =>
							Run.collect(
								ChildProcess.make(file, ["--version"], { cwd: options.cwd, stdin: "ignore", stderr: "ignore" }),
								{
									timeout: options.limits.timeout,
									killGrace: options.limits.killGrace,
								},
							),
						),
					);
					assert.isTrue(Exit.isFailure(outcome));
					if (!Exit.isFailure(outcome)) return;
					assert.isTrue(Cause.hasDies(outcome.cause));
					const rendered = leaving(outcome);
					for (const name of ["inspect", "inspect-hidden", "json", "walk"]) {
						assert.include(rendered[name], MARKER, `${name} holds the marker`);
					}
				}),
		);

		/** How long the rig waits for each step before it dies naming it: under the 5-second default of a case, so it can be seen. */
		const RIG_BOUND = Duration.seconds(3);

		/**
		 * `run` over a spawner whose scope gains a finalizer held on a latch, which then does `afterRelease` (die, or not):
		 * the interruption is requested while it waits and only then is it released, so the order is certain, with no sleep
		 * racing a child. The rig runs `run` in a fiber of its own, waits for the child to have ended and the scope to be
		 * closing, interrupts the fiber, releases the finalizer and answers that fiber's exit. Both waits are bounded by
		 * {@link RIG_BOUND}, which is shorter than a case's own timeout, and die naming what did not happen.
		 */
		const interruptedWhileClosing =
			(afterRelease: Effect.Effect<void>) =>
			<A, E>(
				run: (file: string, options: ProbeOptions) => Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
			) =>
			(file: string, options: ProbeOptions) =>
				Effect.gen(function* () {
					const inFinalizer = yield* Deferred.make<void>();
					const release = yield* Deferred.make<void>();
					const spawner = yield* spawnerWithFinalizer(
						Deferred.succeed(inFinalizer, undefined).pipe(
							Effect.andThen(Deferred.await(release)),
							Effect.andThen(afterRelease),
						),
					);
					const bounded = <X, EX, RX>(what: string, effect: Effect.Effect<X, EX, RX>) =>
						effect.pipe(
							Effect.timeoutOrElse({
								duration: RIG_BOUND,
								orElse: () =>
									Effect.die(`the rig hung: ${what} did not happen within ${Duration.toSeconds(RIG_BOUND)} seconds`),
							}),
						);
					const fiber = yield* Effect.forkChild(
						run(file, options).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
					);
					return yield* Effect.gen(function* () {
						yield* bounded("the finalizer running (the child ended, the scope closing)", Deferred.await(inFinalizer));
						fiber.interruptUnsafe();
						yield* Deferred.succeed(release, undefined);
						return yield* bounded("the fiber ending after the finalizer was released", Fiber.await(fiber));
					}).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
				});

		/**
		 * The path round 11 could not close: a finalizer dies after a child ended by a signal the run did not send, with an
		 * outside interruption of the probe already requested. The kit's classification and veil run where an interruption
		 * cannot skip them, so the span and what leaves the probe both end with the command error's stand-in beside the
		 * finalizer's defect and the interruption. The probe's own mapping is not what holds this half: it is the kit's.
		 */
		describe("with an outside interruption pending as the finalizer dies", () => {
			it.live(
				"the kit's span is recorded, and neither the span nor what leaves the probe holds anything the child printed",
				() =>
					Effect.gen(function* () {
						const { outcome, records, logs } = yield* observedRun(
							signalled,
							LIMITS,
							interruptedWhileClosing(Effect.die(FINALIZER_DEFECT))(probeVersion),
						);
						// The rig drives the path: both the finalizer's defect and the interruption are in what leaves, and in the
						// kit's span, so this cannot pass on a build where the path is no longer reached.
						assert.isTrue(
							Exit.isFailure(outcome),
							"the probe does not answer: it ends as a defect with the interruption",
						);
						if (!Exit.isFailure(outcome)) return;
						assert.isTrue(Cause.hasInterrupts(outcome.cause), "the interruption is in what leaves");
						assert.isFalse(Cause.hasFails(outcome.cause));
						const defects = outcome.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
						assert.include(defects, FINALIZER_DEFECT, "the finalizer's defect is in what leaves");
						assert.isTrue(
							defects.some((defect) => defect instanceof Error && "kind" in defect && defect.kind === "signaled"),
							"the command's error is in what leaves, as its stand-in, with its kind",
						);
						assert.isTrue(
							records.some((record) => record.kind === "span" && record.span === KIT_SPAN),
							"the kit's span is recorded",
						);
						assert.isTrue(
							records.some((record) => record.kind === "exit-inspect-hidden" && record.span === KIT_SPAN),
							"the span's exit was rendered",
						);
						const reasons = records
							.filter((record) => record.kind === "exit-reasons" && record.span === KIT_SPAN)
							.flatMap((record) => record.text.split(","));
						assert.includeMembers(
							reasons,
							["Die", "Interrupt"],
							"the span ended with the defects and the interruption",
						);
						const spanText = records
							.filter((record) => record.kind === "exit-inspect" && record.span === KIT_SPAN)
							.map((record) => record.text)
							.join("\n");
						assert.include(spanText, FINALIZER_DEFECT, "the finalizer's defect is in the span's exit");
						// Nothing the child printed, in any rendering of the span or of what leaves, or in a log line.
						assert.deepStrictEqual(holding(records, logs), []);
						assert.deepStrictEqual(
							Object.entries(leaving(outcome))
								.filter(([, text]) => text.includes(MARKER))
								.map(([name]) => name),
							[],
						);
					}),
			);

			it.live(
				"and no finalizer dies: the span ends with the command's stand-in and the interruption, the caller gets the interruption alone",
				() =>
					Effect.gen(function* () {
						const { outcome, records, logs } = yield* observedRun(
							signalled,
							LIMITS,
							interruptedWhileClosing(Effect.void)(probeVersion),
						);
						// The run failed with the child's signal as the interruption was pending: the kit's span keeps that failure, as
						// its stand-in, beside the interruption, and its un-veiling is skipped, so the caller keeps the interruption alone.
						assert.isTrue(Exit.isFailure(outcome));
						if (!Exit.isFailure(outcome)) return;
						assert.deepStrictEqual(
							outcome.cause.reasons.map((reason) => reason._tag),
							["Interrupt"],
						);
						const reasons = records
							.filter((record) => record.kind === "exit-reasons" && record.span === KIT_SPAN)
							.flatMap((record) => record.text.split(","));
						assert.includeMembers(
							reasons,
							["Fail", "Interrupt"],
							"the span ended with the stand-in and the interruption",
						);
						const spanText = records
							.filter((record) => record.kind === "exit-inspect" && record.span === KIT_SPAN)
							.map((record) => record.text)
							.join("\n");
						assert.include(spanText, "kind: 'signaled'", "the stand-in is the signalled command's");
						assert.deepStrictEqual(holding(records, logs), []);
						assert.deepStrictEqual(
							Object.entries(leaving(outcome))
								.filter(([, text]) => text.includes(MARKER))
								.map(([name]) => name),
							[],
						);
					}),
			);
		});
	});

	/**
	 * The form of the probe's own mapping: it runs when an interruption of its fiber is pending, which a plain
	 * `catchCause` does not (core pops every failure continuation of an interruptible region, up to the edge of an
	 * uninterruptible one). This pins the form, not a path of the probe: no path through `Run.collect` is known on which
	 * the plain form is skipped while the real error is in flight. The error here is constructed, carrying the marker in
	 * its `stdout`, and dies in an uninterruptible region inside the call after the fiber was asked to stop. That is the
	 * kit's own scenario for when a plain `catchCause` is skipped (a failure that leaves an uninterruptible region with an
	 * interruption pending); the probe is defence in depth today because nothing uninterruptible sits between `Run.collect`
	 * and its mapping, and this is the case that fails the day the form is simplified.
	 */
	describe("the probe's own mapping under a pending interruption", () => {
		const real = CommandFailedError.signaled(ChildProcess.make("tool", ["--version"]), {
			signal: "SIGKILL",
			stdout: MARKER,
			stderr: "",
		});

		/**
		 * Dies with `real` in an uninterruptible region, after requesting the interruption of the fiber it runs in. Core
		 * replaces a failure of an interruptible region with the interruption alone, so the defect survives only when it
		 * is raised where the interruption cannot reach, as a finalizer's is while a scope closes.
		 */
		const dyingWhileInterrupted = Effect.uninterruptible(
			Effect.withFiber<never>((fiber) => {
				fiber.interruptUnsafe();
				return Effect.die(real);
			}),
		);

		/** The exit of `effect` run in a fiber of its own, so that interrupting it does not end the test. */
		const exitOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.forkChild(effect).pipe(Effect.flatMap(Fiber.await));

		const reasonsOf = (exit: Exit.Exit<unknown, unknown>) => {
			assert.isTrue(Exit.isFailure(exit));
			return Exit.isFailure(exit) ? exit.cause.reasons : [];
		};

		it.live("control: with nothing around it the real error leaves, with an interruption beside it", () =>
			Effect.gen(function* () {
				const reasons = reasonsOf(yield* exitOf(dyingWhileInterrupted));
				assert.isTrue(reasons.some(Cause.isInterruptReason));
				assert.isTrue(reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === real));
			}),
		);

		it.live("control: a plain catchCause around it is skipped, and the real error still leaves", () =>
			Effect.gen(function* () {
				const skippable = dyingWhileInterrupted.pipe(
					Effect.catchCause((cause) => Effect.failCause(OutputVeil.commandStandInCause(cause))),
				);
				const reasons = reasonsOf(yield* exitOf(skippable));
				assert.isTrue(reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === real));
			}),
		);

		it.live("withoutCommandOutput replaces the command error by its stand-in, with the interruption still there", () =>
			Effect.gen(function* () {
				const reasons = reasonsOf(yield* exitOf(withoutCommandOutput(dyingWhileInterrupted)));
				assert.isTrue(reasons.some(Cause.isInterruptReason), "the interruption is kept");
				const defects = reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
				assert.strictEqual(defects.length, 1);
				assert.notStrictEqual(defects[0], real);
				assert.isTrue(defects[0] instanceof CommandFailedError && defects[0].kind === "signaled");
				assert.deepStrictEqual(
					[inspect(reasons, { depth: null, showHidden: true }), holdings(reasons)].filter((text) =>
						text.includes(MARKER),
					),
					[],
				);
			}),
		);

		// This case does not separate the two forms of the mapping: the kit's own un-veiling is a plain `catchCause` and is
		// skipped under the same interruption, so the caller already holds the stand-in when the probe's mapping is reached
		// (the skippable form passes it too, which is shown by the mutation in the report). It pins the whole call over a
		// constructed error; the case above is the one that fails without the unskippable form.
		it.live("through probeVersion over a spawner that dies with the error, nothing the error holds leaves", () =>
			Effect.gen(function* () {
				const spawner = ChildProcessSpawner.make(() => dyingWhileInterrupted);
				const exit = yield* exitOf(
					probeVersion("tool", { host: HOST, environment: {}, cwd: tmpdir(), limits: LIMITS }).pipe(
						Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
					),
				);
				const reasons = reasonsOf(exit);
				assert.isTrue(reasons.some(Cause.isInterruptReason));
				assert.isTrue(reasons.some(Cause.isDieReason));
				assert.deepStrictEqual(
					Object.entries(leaving(exit))
						.filter(([, text]) => text.includes(MARKER))
						.map(([name]) => name),
					[],
				);
			}),
		);
	});

	it.live("the kit's own child span of a run that had to stop its child is recorded and holds nothing either", () =>
		Effect.gen(function* () {
			const { records, logs } = yield* observed(`printf '${MARKER}'; while :; do :; done`, SHORT);
			assert.isTrue(
				records.some((record) => record.kind === "span" && record.span === "effected.commands.deadline.stopChild"),
			);
			assert.deepStrictEqual(holding(records, logs), []);
		}),
	);

	/** The pid a staged child wrote into `directory`, waited for; `NaN` when it never did. */
	const awaitPid = (directory: string) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			let pid = Number.NaN;
			for (let tries = 0; tries < 200 && Number.isNaN(pid); tries++) {
				yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
				const text = yield* fs.readFileString(`${directory}/pid`).pipe(Effect.orElseSucceed(() => ""));
				pid = text === "" ? Number.NaN : Number(text);
			}
			return pid;
		});

	it.live("an outside interruption: the kit's span ends as an interruption and holds nothing the child printed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const directory = yield* fs.makeTempDirectoryScoped({ prefix: "silk-probe-interrupted-" });
				const limits = { timeout: Duration.seconds(60), killGrace: Duration.millis(300) };
				const { outcome, records, logs } = yield* observedRun(
					`trap '' TERM; printf '${MARKER}'; printf '%s' "$$" > '${directory}/pid'; while :; do :; done`,
					limits,
					(file, options) =>
						Effect.gen(function* () {
							const fiber = yield* Effect.forkChild(probeVersion(file, options));
							const pid = yield* awaitPid(directory);
							assert.isFalse(Number.isNaN(pid), "the child never started");
							yield* Fiber.interrupt(fiber);
							const exit = yield* Fiber.await(fiber);
							if (isAlive(pid)) process.kill(pid, "SIGKILL");
							return exit;
						}),
				);
				assert.isTrue(Exit.isFailure(outcome), "the probe was interrupted");
				const own = records.filter((record) => record.span === KIT_SPAN);
				assert.isTrue(
					own.some((record) => record.kind === "span"),
					"the kit's span is recorded",
				);
				assert.deepStrictEqual(
					own.filter((record) => record.kind === "exit-reasons").map((record) => record.text),
					["Interrupt"],
				);
				assert.deepStrictEqual(holding(records, logs), []);
			}),
		).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("a binary that cannot be run: the kit's span is recorded and ends as a spawn failure", () =>
		Effect.gen(function* () {
			const { outcome, records, logs } = yield* observedRun("exit 0", LIMITS, (_file, options) =>
				probeVersion("/nonexistent/silk-probe/bin", options),
			);
			assert.deepStrictEqual(outcome, { _tag: "CouldNotRun" });
			const own = records.filter((record) => record.span === KIT_SPAN);
			assert.isTrue(own.some((record) => record.kind === "span"));
			assert.isTrue(own.some((record) => record.kind === "exit-inspect" && record.text.includes("kind: 'spawn'")));
			assert.deepStrictEqual(holding(records, logs), []);
		}),
	);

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
					const pid = yield* awaitPid(marker);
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
