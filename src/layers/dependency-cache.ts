/**
 * The dependency cache's layer, shared by `main` and `post`.
 *
 * @remarks
 * `DependencyCache.layerActions` over the kit's `ActionCache.layer`. The Actions cache needs the runtime's
 * `HttpClient` (the fetch client) and its platform services, nothing else, and building it reads nothing that can
 * fail: the backend's variables are read at each call, so a plan with no cache, or a run outside a `uses:` step,
 * builds it all the same and a call then answers `misconfigured`. The layer needs nothing beyond `ActionServices`
 * and cannot fail to build.
 *
 * The kit spawns `tar` with no kill grace, and a `tar` that ignores `SIGTERM` would hold an interrupted restore
 * (the deadline's) for ever, so the cache is built over a spawner that adds one ({@link boundedSpawner}).
 *
 * Its own module, and not part of `app.ts`, so `post` imports the cache and not the rest of `main`'s services.
 * Static, because layers memoize by reference.
 *
 * @module layers/dependency-cache
 */

import type { ActionServices } from "@effected/github-actions";
import { ActionCache } from "@effected/github-actions";
import { Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { KILL_GRACE } from "../operations/spawn.js";
import { DependencyCache } from "../setup/dependency-cache.js";

/**
 * The command with `forceKillAfter` set when it has none.
 *
 * @remarks
 * The kit spawns `tar` without one, and the spawner then waits for a child that ignores `SIGTERM` with no limit,
 * so abandoning a restore at its deadline would never return. A piped command is passed on as it is: the kit
 * spawns none.
 */
export const withKillGrace = (command: ChildProcess.Command): ChildProcess.Command =>
	command._tag === "StandardCommand" && command.options.forceKillAfter === undefined
		? ChildProcess.make(command.command, command.args, { ...command.options, forceKillAfter: KILL_GRACE })
		: command;

/** The runtime's spawner, giving every command it spawns a kill grace. Only the cache is built over it. */
export const boundedSpawner: Layer.Layer<
	ChildProcessSpawner.ChildProcessSpawner,
	never,
	ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
	ChildProcessSpawner.ChildProcessSpawner,
	Effect.map(ChildProcessSpawner.ChildProcessSpawner, (base) =>
		ChildProcessSpawner.make((command) => base.spawn(withKillGrace(command))),
	),
);

/** The dependency cache over the Actions cache: what `main` restores the store with and `post` saves it with. */
export const dependencyCacheLayer: Layer.Layer<DependencyCache, never, ActionServices> =
	DependencyCache.layerActions.pipe(Layer.provide(ActionCache.layer.pipe(Layer.provide(boundedSpawner))));
