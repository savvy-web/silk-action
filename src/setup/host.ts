/**
 * The machine the setup phase installs for: a platform and a CPU architecture.
 *
 * @remarks
 * Read from the runner's own `RUNNER_OS` and `RUNNER_ARCH`, never detected.
 * Only the hosted Linux and macOS runners on x64 and arm64 are supported;
 * anything else is refused with a message that names the value it could not
 * use. Pure: no service, nothing read from the ambient process.
 *
 * @module setup/host
 */

import { CommandNeutralizer } from "@effected/github-actions";
import { Result } from "effect";

/** A supported host. */
export interface Host {
	readonly platform: "linux" | "darwin";
	readonly arch: "x64" | "arm64";
}

const PLATFORMS: Readonly<Record<string, Host["platform"]>> = { Linux: "linux", macOS: "darwin" };

const ARCHITECTURES: Readonly<Record<string, Host["arch"]>> = { X64: "x64", ARM64: "arm64" };

/**
 * The host for a runner's `RUNNER_OS` (`Linux` or `macOS`) and `RUNNER_ARCH`
 * (`X64` or `ARM64`), or the reason there is none.
 *
 * @remarks
 * The failure names the value it could not use, quoted with the kit's `CommandNeutralizer.quote` (a JSON string with
 * every invisible character spelled as an escape), so an empty or odd value is visible and cannot break a log line. The OS is judged first.
 */
export const hostOf = (os: string, arch: string): Result.Result<Host, string> => {
	const platform = Object.hasOwn(PLATFORMS, os) ? PLATFORMS[os] : undefined;
	if (platform === undefined) {
		return Result.fail(
			`The runner OS ${CommandNeutralizer.quote(os)} is not supported. Setup supports Linux and macOS.`,
		);
	}
	const cpu = Object.hasOwn(ARCHITECTURES, arch) ? ARCHITECTURES[arch] : undefined;
	if (cpu === undefined) {
		return Result.fail(
			`The runner architecture ${CommandNeutralizer.quote(arch)} is not supported. Setup supports X64 and ARM64.`,
		);
	}
	return Result.succeed({ platform, arch: cpu });
};
