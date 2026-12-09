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

	it("refuses every other scheme", () => {
		assert.strictEqual(parseApiUrl("ftp://bot.example"), undefined);
		assert.strictEqual(parseApiUrl("file:///etc/passwd"), undefined);
		assert.strictEqual(parseApiUrl("javascript:alert(1)"), undefined);
	});
});
