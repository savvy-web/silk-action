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
