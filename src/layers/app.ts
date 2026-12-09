/**
 * Layer composition for the action's phases.
 *
 * @remarks
 * `ActionRuntime.layer` (which `Action.run` composes) already provides
 * `ActionEnvironment`, `ActionLogger`, `ActionOutputs`, `ActionState`,
 * `NodeServices` (`ChildProcessSpawner`, `FileSystem`, `Path`, ...) and an
 * `HttpClient`. Nothing here rebuilds any of those: a layer in this module adds
 * ONLY what the default runtime deliberately omits, and REQUIRES the rest.
 *
 * **The HTTP client is the runtime's, and it is the fetch client.**
 * `ActionRuntime.layer` composes `FetchHttpClient.layer`, which is what the
 * redirect refusal in `bot/request.ts` works through (it sets
 * `FetchHttpClient.RequestInit` per request). So no HTTP layer is provided here
 * and `ActionServices` still covers every requirement.
 *
 * Config-dependent layers take the decided VALUE as a parameter
 * (`makeAppLayer(plan)`) so the layer itself stays config-free and the input is
 * decoded exactly once, in `readInputs`. A config-independent layer is a static
 * `const` instead: layers memoize by reference.
 *
 * `post` saves the package manager's store, so it needs the dependency cache and nothing else beyond the default
 * runtime: (`layers/dependency-cache.ts`, which `post` imports on its own).
 *
 * @module layers/app
 */

import type { ActionServices, Checkout } from "@effected/github-actions";
import { OidcTokenIssuer, PackageManagerInstaller, ToolInstaller } from "@effected/github-actions";
import { Layer } from "effect";
import { PlanSource } from "../bot/plan-source.js";
import { Reporter } from "../bot/reporter.js";
import type { PlanInput } from "../schema/inputs.js";
import type { DependencyCache } from "../setup/dependency-cache.js";
import { checkoutLayer } from "./checkout.js";
import { dependencyCacheLayer } from "./dependency-cache.js";

/**
 * What every plan gets, whatever its source: the checkout, the tool cache, the package manager installer
 * that caches through it and the dependency cache. Static, because layers memoize by reference.
 */
const sharedLayer = Layer.mergeAll(
	checkoutLayer,
	PackageManagerInstaller.layer.pipe(Layer.provideMerge(ToolInstaller.layer)),
	dependencyCacheLayer,
);

/**
 * The `main` phase's extra services, built from the decoded plan input.
 *
 * @remarks
 * `Inline` is a plan handed in as JSON: it is decoded in place and nothing is
 * reported, so no `OidcTokenIssuer` is built at all (it would fail on a runner
 * without `id-token: write`, and an inline plan has no bot to talk to). `Remote`
 * puts one `OidcTokenIssuer.layerUnmasked` under the plan source and the reporter,
 * which share it. Both get the kit's `Checkout`, `ToolInstaller` (the setup
 * phase's tool cache), `PackageManagerInstaller` (which caches through it) and `DependencyCache` (the package
 * manager's store, over the kit's `ActionCache`). `ToolInstaller.layer` reads `RUNNER_TOOL_CACHE`,
 * `RUNNER_OS`, `RUNNER_ARCH` and `RUNNER_TEMP` when it is built, all optional, so
 * building it is no obstacle to a plan with no `setup`; nothing is downloaded
 * until a runtime asks.
 *
 * **The tokens are not registered as log masks, by design.** `layer` writes a
 * `::add-mask::<token>` line to stdout for every token it mints, and a plan's
 * commands share that stdout: one that prints `::stop-commands::<x>` stops the
 * runner reading workflow commands, and every later mask line, one per request
 * to the bot, is then printed as plain log text with the token in it. The
 * tokens are short-lived and bound to the bot's audience, and they stay
 * `Redacted` in this process; nothing here declassifies one.
 *
 * Every layer composed here has `never` in its error channel (the issuer fails
 * at use, not at construction), so the layer cannot fail to build.
 */
export const makeAppLayer = (
	plan: PlanInput,
): Layer.Layer<
	PlanSource | Reporter | Checkout | ToolInstaller | PackageManagerInstaller | DependencyCache,
	never,
	ActionServices
> =>
	plan._tag === "Inline"
		? Layer.mergeAll(PlanSource.layerInline(plan.json), Reporter.layerNoop, sharedLayer)
		: Layer.mergeAll(
				PlanSource.layerRemote({ apiUrl: plan.apiUrl, planId: plan.planId }),
				Reporter.layerRemote({ apiUrl: plan.apiUrl, planId: plan.planId }),
			).pipe(Layer.provide(OidcTokenIssuer.layerUnmasked), Layer.merge(sharedLayer));
