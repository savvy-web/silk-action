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
 * The kit spawns `tar` with no kill grace, and this build adds none (a gap for the kit, not for a local stand-in): see
 * the module doc of `setup/dependency-cache.ts` for what that means for the deadline.
 *
 * Its own module, and not part of `app.ts`, so `post` imports the cache and not the rest of `main`'s services.
 * Static, because layers memoize by reference.
 *
 * @module layers/dependency-cache
 */

import type { ActionServices } from "@effected/github-actions";
import { ActionCache } from "@effected/github-actions";
import { Layer } from "effect";
import { DependencyCache } from "../setup/dependency-cache.js";

/** The dependency cache over the Actions cache: what `main` restores the store with and `post` saves it with. */
export const dependencyCacheLayer: Layer.Layer<DependencyCache, never, ActionServices> =
	DependencyCache.layerActions.pipe(Layer.provide(ActionCache.layer));
