/**
 * What the loopback servers of the test doubles share.
 *
 * Helper code only, never a test.
 */

import type { IncomingMessage } from "node:http";

/** A Node request's headers as a web `Headers`, for a kit handler that takes a web `Request`. */
export const toHeaders = (request: IncomingMessage): Headers => {
	const headers = new Headers();
	for (const [name, value] of Object.entries(request.headers)) {
		if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
	}
	return headers;
};
