/**
 * The `api-url` input, read as the one thing it is allowed to be.
 *
 * @module bot/api-url
 */

/** The hosts plain `http` is accepted for: where a request cannot leave the machine. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Reads the `api-url` input as an origin plus an optional base path, or not at
 * all.
 *
 * @remarks
 * Https, or plain http for `localhost`, `127.0.0.1` and `[::1]` only: every
 * request to the bot carries an OIDC token that proves which repository and
 * ref a job runs for. A userinfo, a query or a fragment is a refusal rather
 * than something trimmed away, because an input that carries one was not
 * written for this use.
 *
 * The result is rebuilt from the parsed origin and path, never trimmed out of
 * the input, so it has no trailing slash and nothing the URL parser normalised
 * away can reach a request.
 *
 * @param input - the raw input value
 * @returns the URL with no trailing slash, query, fragment or userinfo, or
 * `undefined` when the rule refuses it
 */
export const parseApiUrl = (input: string): string | undefined => {
	if (!URL.canParse(input) || /[?#]/.test(input)) {
		return undefined;
	}
	const url = new URL(input);
	if (url.username !== "" || url.password !== "") {
		return undefined;
	}
	const allowed = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
	return allowed ? `${url.origin}${url.pathname.replace(/\/+$/, "")}` : undefined;
};
