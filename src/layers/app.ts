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
 * `post` needs nothing beyond the default runtime, so it has no layer here.
 *
 * @module layers/app
 */

import type { ActionServices, Checkout } from "@effected/github-actions";
import { OidcTokenIssuer } from "@effected/github-actions";
import { Layer } from "effect";
import { PlanSource } from "../bot/plan-source.js";
import { Reporter } from "../bot/reporter.js";
import type { PlanInput } from "../schema/inputs.js";
import { checkoutLayer } from "./checkout.js";

/**
 * The `main` phase's extra services, built from the decoded plan input.
 *
 * @remarks
 * `Inline` is a plan handed in as JSON: it is decoded in place and nothing is
 * reported, so no `OidcTokenIssuer` is built at all (it would fail on a runner
 * without `id-token: write`, and an inline plan has no bot to talk to). `Remote`
 * puts one `OidcTokenIssuer.layer` under the plan source and the reporter, which
 * share it. Both get the kit's `Checkout`.
 *
 * Every layer composed here has `never` in its error channel (the issuer fails
 * at use, not at construction), so the layer cannot fail to build.
 */
export const makeAppLayer = (plan: PlanInput): Layer.Layer<PlanSource | Reporter | Checkout, never, ActionServices> =>
	plan._tag === "Inline"
		? Layer.mergeAll(PlanSource.layerInline(plan.json), Reporter.layerNoop, checkoutLayer)
		: Layer.mergeAll(
				PlanSource.layerRemote({ apiUrl: plan.apiUrl, planId: plan.planId }),
				Reporter.layerRemote({ apiUrl: plan.apiUrl, planId: plan.planId }),
			).pipe(Layer.provide(OidcTokenIssuer.layer), Layer.merge(checkoutLayer));
