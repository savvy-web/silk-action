/**
 * Post entry point: report duration, save the package manager's store, then get out of the way.
 *
 * @remarks
 * Runs after `main`, even when `main` failed. Post-phase failures must NEVER
 * fail the workflow: each section sits under a `catch` + `catchDefect`
 * double net that demotes anything — a typed state error or a bug here — to
 * a warning, and the whole program sits under the same net again. The sections are independent: state that
 * cannot be read for one does not stop the other. Cleanup that must always happen (token revocation, detached
 * process reaping) belongs on the same terms.
 *
 * **The store is saved from state, not recomputed.** `main` leaves the paths, the key and how the restore went
 * (`DependencyCacheState`); with none (the run was cancelled before the restore, or the plan has no `write`
 * namespace) there is nothing to do. The state is checked first (`isOwnState`): a plan's own command can republish
 * it, so a state that is not the shape `main` writes for this runner is one warning and no save. That stops an
 * accident and the cheapest forgery; it is not a boundary, because a plan's commands are trusted. `DependencyCache.save` then decides whether to save: not after an install that
 * did not finish, not after an exact hit and not for a store that is empty.
 *
 * @module post
 */

import { Action, ActionEnvironment, ActionState } from "@effected/github-actions";
import { Clock, Effect, Option, Result } from "effect";
import { formatCacheSaved, formatCacheStateForeign, formatCacheStateUnchecked, formatDurationLine } from "./format.js";
import { dependencyCacheLayer } from "./layers/dependency-cache.js";
import { DependencyCache, isOwnState } from "./setup/dependency-cache.js";
import { hostOf } from "./setup/host.js";
import { DependencyCacheState, STATE_KEYS, StartTimeState } from "./state.js";

/** The double net: a typed failure OR a defect in post demotes to a warning. */
const demoted = <A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<void, never, R> =>
	effect.pipe(
		Effect.asVoid,
		Effect.catch((error) => Effect.logWarning(`Post-action warning: ${String(error)}`)),
		Effect.catchDefect((defect) => Effect.logWarning(`Post-action warning: ${String(defect)}`)),
	);

/**
 * The post-phase program, exported for tests.
 *
 * @remarks
 * The duration line is the one place a wall clock is right: `main` and `post`
 * are two processes, which share no monotonic clock, so it is the wall-clock
 * time since the start `main` saved. The result's durations are monotonic.
 *
 * Step debugging needs nothing here: `Action.run` lowers the minimum log level
 * to `Debug` under `RUNNER_DEBUG=1`, so `Effect.logDebug` reaches the runner as
 * a `::debug::` line.
 */
export const post: Effect.Effect<void, never, ActionState | ActionEnvironment | DependencyCache> = Effect.gen(
	function* () {
		const state = yield* ActionState;
		yield* Effect.logDebug("Running post-action script");

		// Each section on its own net: one that cannot read its state does not stop the other.
		const reportDuration = Effect.gen(function* () {
			const started = yield* state.getOptional(STATE_KEYS.startTime, StartTimeState);
			if (Option.isSome(started)) {
				const now = yield* Clock.currentTimeMillis;
				yield* Effect.logInfo(formatDurationLine(now - started.value.startedAt));
			} else {
				yield* Effect.logDebug("No start time recorded; skipping the duration report");
			}
		});

		const saveStore = Effect.gen(function* () {
			const saved = yield* state.getOptional(STATE_KEYS.dependencyCache, DependencyCacheState);
			if (Option.isNone(saved)) {
				yield* Effect.logDebug("No dependency cache state recorded; nothing to save");
				return;
			}
			// The state is read from the step's environment, which a command can write: it is saved only when it is the
			// state `main` writes for this runner (one store directory, under a store key). With the runner unreadable
			// nothing can be checked, so nothing is saved.
			const environment = yield* ActionEnvironment;
			const runner = yield* Effect.result(environment.pickRunner("os", "arch"));
			const all = yield* environment.all;
			const host = Result.isSuccess(runner)
				? hostOf(runner.success.os, runner.success.arch)
				: Result.fail("unreadable");
			const home = all.HOME;
			if (Result.isFailure(host) || home === undefined || home === "") {
				yield* Effect.logWarning(formatCacheStateUnchecked());
				return;
			}
			if (!isOwnState(saved.value, host.success, home)) {
				yield* Effect.logWarning(formatCacheStateForeign());
				return;
			}
			const cache = yield* DependencyCache;
			const outcome = yield* cache.save(saved.value);
			yield* outcome._tag === "Failed"
				? Effect.logWarning(formatCacheSaved(outcome))
				: Effect.logInfo(formatCacheSaved(outcome));
		});

		yield* demoted(reportDuration);
		yield* demoted(saveStore);
	},
).pipe(demoted);

/* v8 ignore next 3 -- entry-point guard, only runs inside a GitHub Actions runner */
if (process.env.GITHUB_ACTIONS) {
	await Action.run(post, { layer: dependencyCacheLayer });
}
