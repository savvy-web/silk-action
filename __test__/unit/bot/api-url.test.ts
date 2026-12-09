import { assert, describe, it } from "@effect/vitest";
import { parseApiUrl } from "../../../src/bot/api-url.js";

/**
 * The `api-url` rule: https, or plain http on loopback only, and nothing in it
 * but an origin and a base path.
 */
describe("parseApiUrl", () => {
	it("keeps an https origin and strips a trailing slash", () =>
		assert.strictEqual(parseApiUrl("https://bot.example/"), "https://bot.example"));

	it("keeps a base path", () => assert.strictEqual(parseApiUrl("https://x.example/api/"), "https://x.example/api"));

	it("strips every trailing slash of a base path", () =>
		assert.strictEqual(parseApiUrl("https://x.example/api///"), "https://x.example/api"));

	it("keeps a port", () => assert.strictEqual(parseApiUrl("https://bot.example:8443"), "https://bot.example:8443"));

	it("allows http on loopback only", () => {
		assert.strictEqual(parseApiUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
		assert.strictEqual(parseApiUrl("http://localhost:8080"), "http://localhost:8080");
		assert.strictEqual(parseApiUrl("http://[::1]:8080"), "http://[::1]:8080");
		assert.strictEqual(parseApiUrl("http://bot.example"), undefined);
		assert.strictEqual(parseApiUrl("http://127.0.0.2:8080"), undefined);
		assert.strictEqual(parseApiUrl("http://localhost.example"), undefined);
	});

	it("refuses userinfo, a query, a fragment and garbage", () => {
		assert.strictEqual(parseApiUrl("https://user:pass@bot.example"), undefined);
		assert.strictEqual(parseApiUrl("https://user@bot.example"), undefined);
		assert.strictEqual(parseApiUrl("https://bot.example?x=1"), undefined);
		assert.strictEqual(parseApiUrl("https://bot.example/api?"), undefined);
		assert.strictEqual(parseApiUrl("https://bot.example#frag"), undefined);
		assert.strictEqual(parseApiUrl("https://bot.example/api#"), undefined);
		assert.strictEqual(parseApiUrl("not a url"), undefined);
		assert.strictEqual(parseApiUrl(""), undefined);
	});

	// What the URL parser normalizes before the rule is applied. These pin the
	// value that becomes the token audience and the request base, as it is today.
	it("lower-cases the host and keeps the case of the path", () =>
		assert.strictEqual(parseApiUrl("https://BOT.Example/API/"), "https://bot.example/API"));

	it("drops a default port", () => {
		assert.strictEqual(parseApiUrl("https://bot.example:443/api"), "https://bot.example/api");
		assert.strictEqual(parseApiUrl("http://localhost:80"), "http://localhost");
	});

	it("resolves dot segments, including percent-encoded ones", () => {
		assert.strictEqual(parseApiUrl("https://bot.example/a/../b/./c"), "https://bot.example/b/c");
		assert.strictEqual(parseApiUrl("https://bot.example/%2e%2e/x"), "https://bot.example/x");
	});

	it("accepts an empty userinfo, which the parser drops", () => {
		assert.strictEqual(parseApiUrl("https://@bot.example"), "https://bot.example");
		assert.strictEqual(parseApiUrl("https://:@bot.example"), "https://bot.example");
	});

	it("reads a backslash as a slash, so the host it names stays the host", () => {
		assert.strictEqual(parseApiUrl("https://bot.example\\@evil.com"), "https://bot.example/@evil.com");
		assert.strictEqual(parseApiUrl("https:\\\\bot.example\\api"), "https://bot.example/api");
	});

	it("allows the loopback hosts in any spelling the parser normalizes to them, and nothing near them", () => {
		assert.strictEqual(parseApiUrl("http://LOCALHOST:8080"), "http://localhost:8080");
		assert.strictEqual(parseApiUrl("http://[0:0:0:0:0:0:0:1]:8080"), "http://[::1]:8080");
		assert.strictEqual(parseApiUrl("http://127.0.0.2"), undefined);
		assert.strictEqual(parseApiUrl("http://0.0.0.0"), undefined);
		assert.strictEqual(parseApiUrl("http://localhost."), undefined);
	});

	it("refuses every other scheme", () => {
		assert.strictEqual(parseApiUrl("ftp://bot.example"), undefined);
		assert.strictEqual(parseApiUrl("file:///etc/passwd"), undefined);
		assert.strictEqual(parseApiUrl("javascript:alert(1)"), undefined);
	});
});
