/**
 * The contract's identities: the version a plan request names, and the hosted
 * JSON Schema documents every contract payload stamps into `$schema`.
 *
 * @remarks
 * Each `HostedSchema` is read twice: the payload asserts its `$id` as
 * `$schema`, and the schema publication config hands the same value over as
 * `hosted`, so the document's `$id`, its path and the URL a payload names all
 * derive from one declaration.
 *
 * `src/contract/` imports only from `effect`, `@effected/schemastore` and
 * relative files, so the contract can move to its own package unchanged.
 *
 * @module contract/identity
 */

import { HostedSchema } from "@effected/schemastore";

/**
 * The plan contract version sent in the `silk-plan-version` header
 * (`major.minor`).
 *
 * @remarks
 * Not the hosted document label: the documents are labelled `1.0.0`, this is
 * the two-part version a bot and an action negotiate over HTTP.
 */
export const PLAN_VERSION = "1.0";

/** The hosted JSON Schema of a plan. */
export const PlanIdentity: HostedSchema = HostedSchema.github({
	repo: "savvy-web/silk-action",
	path: "schemas",
	name: "silk-plan",
	versions: ["1.0.0"],
});

/** The hosted JSON Schema of an event the action posts to the bot. */
export const EventIdentity: HostedSchema = HostedSchema.github({
	repo: "savvy-web/silk-action",
	path: "schemas",
	name: "silk-event",
	versions: ["1.0.0"],
});

/** The hosted JSON Schema of a run result. */
export const ResultIdentity: HostedSchema = HostedSchema.github({
	repo: "savvy-web/silk-action",
	path: "schemas",
	name: "silk-result",
	versions: ["1.0.0"],
});
