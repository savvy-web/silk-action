import { assert, describe, it } from "@effect/vitest";
import { Result } from "effect";
import { hostOf } from "../../../src/setup/host.js";

describe("hostOf", () => {
	for (const [os, arch, platform, cpu] of [
		["Linux", "X64", "linux", "x64"],
		["Linux", "ARM64", "linux", "arm64"],
		["macOS", "X64", "darwin", "x64"],
		["macOS", "ARM64", "darwin", "arm64"],
	] as const) {
		it(`${os} on ${arch} is ${platform} on ${cpu}`, () => {
			assert.deepStrictEqual(hostOf(os, arch), Result.succeed({ platform, arch: cpu }));
		});
	}

	for (const [os, arch, named] of [
		["Windows", "X64", "Windows"],
		["Linux", "ARM", "ARM"],
		["", "X64", ""],
		["Linux", "", ""],
		// Names a plain object has: an own-property lookup must not find them.
		["Linux", "__proto__", "__proto__"],
		["Linux", "constructor", "constructor"],
		["Linux", "toString", "toString"],
		["constructor", "X64", "constructor"],
		["__proto__", "X64", "__proto__"],
		["toString", "X64", "toString"],
	] as const) {
		it(`refuses ${JSON.stringify(os)} on ${JSON.stringify(arch)}, naming ${JSON.stringify(named)}`, () => {
			const host = hostOf(os, arch);
			assert.isTrue(Result.isFailure(host));
			if (Result.isFailure(host)) {
				assert.include(host.failure, JSON.stringify(named));
			}
		});
	}
});

describe("hostOf: foreign text in a failure", () => {
	// `JSON.stringify` leaves a right-to-left override as it is; the kit's `quote` spells it as an escape.
	it("is quoted with every invisible character spelled as an escape, so it cannot reorder or break a log line", () => {
		for (const [os, arch] of [
			["Linux", "X64\u202e\u200b"],
			["macOS\u202e\u200b", "X64"],
		] as const) {
			const failed = hostOf(os, arch);
			assert.isTrue(Result.isFailure(failed));
			if (Result.isFailure(failed)) {
				assert.notMatch(failed.failure, /[\u202e\u200b]/u);
				assert.include(failed.failure, "\\u202e");
			}
		}
	});
});
