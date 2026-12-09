/**
 * The layer that supplies the kit's `Checkout` service in production.
 *
 * @remarks
 * `ActionRuntime.layer` does not provide `Checkout`, because it needs `Git`
 * and the default runtime's bundle reach is pinned. This layer is
 * `Checkout.layer` over `Git.layer`; everything else `Checkout.layer` needs
 * (`FileSystem`, `Path`, `ChildProcessSpawner`, `SecureRandom`,
 * `ActionEnvironment` and the rest) is what `Action.run` already provides.
 * It needs no `HttpClient`: the kit's `Checkout` is git-only, so the REST
 * client and octokit stay out of the bundle.
 *
 * A static `const`: layers memoize by reference, so bind it once.
 *
 * @module layers/checkout
 */

import { Git } from "@effected/git";
import { Checkout } from "@effected/github-actions";
import { Layer } from "effect";

/** `Checkout.layer` with `Git` supplied; requires the rest of `Checkout.layer`'s inputs. */
export const checkoutLayer = Checkout.layer.pipe(Layer.provide(Git.layer));
