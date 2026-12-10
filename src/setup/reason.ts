/**
 * What the setup components share when they report a failure of the kit's `ToolInstaller`: the reason as the message
 * names it, and the host as the message names it.
 *
 * @remarks
 * One copy, so the compile-time trap lives once: a `reason` the kit adds fails to compile in {@link reasonOf} and is
 * decided on there, for every component that provisions a tool (a runtime, Biome, BATS), not printed unexamined.
 *
 * @module setup/reason
 */

import type { ToolInstallerError } from "@effected/github-actions";
import type { Host } from "./host.js";

/**
 * The kit's `reason` for a failed provision, as the message names it: the literal and nothing else the error holds.
 *
 * @remarks
 * No `sha256` is passed (tool downloads are not checksum-verified), so the two integrity reasons cannot be raised
 * today. The switch has no default, so a reason the kit adds fails to compile here and is decided on, not printed
 * unexamined.
 */
export const reasonOf = (error: ToolInstallerError): string => {
	switch (error.reason) {
		case "downloadFailed":
		case "extractFailed":
		case "cacheFailed":
		case "integrityMismatch":
		case "integrityUnverifiable":
		case "layoutUnexpected":
			return error.reason;
		default:
			return error.reason satisfies never;
	}
};

/** The host, as the messages name it. */
export const onHost = (host: Host): string => `${host.platform} ${host.arch}`;

/**
 * What a provision that failed says: the one sentence a runtime, Biome, bats-core and a library all use, and the one
 * the contract document publishes as a format.
 *
 * @remarks
 * Fixed text, the tool's name and exact version, the host and the kit's reason literal ({@link reasonOf}), and nothing
 * else the error holds.
 */
export const installerFailed = (name: string, version: string, host: Host, error: ToolInstallerError): string =>
	`Cannot install ${name} ${version} on ${onHost(host)}: the installer failed (${reasonOf(error)}).`;
