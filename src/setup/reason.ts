/**
 * What the setup components share when they report a failure of the kit's `ToolInstaller`: the sentence a failed
 * provision says, and the host as the message names it.
 *
 * @remarks
 * One copy, for every component that provisions a tool (a runtime, Biome, BATS). The tail of the sentence is the kit's
 * own `ToolInstaller.show` line, so the kit decides what an installer failure may say (and a reason it adds is its
 * own to word), not a table of ours.
 *
 * @module setup/reason
 */

import type { ToolInstallerError } from "@effected/github-actions";
import { ToolInstaller } from "@effected/github-actions";
import type { Host } from "./host.js";

/** The host, as the messages name it. */
export const onHost = (host: Host): string => `${host.platform} ${host.arch}`;

/**
 * What a provision that failed says: the one sentence a runtime, Biome, bats-core and a library all use, and the one
 * the contract document publishes as a format.
 *
 * @remarks
 * Fixed text, the tool's name and exact version, the host and the kit's `ToolInstaller.show` line for the error: the
 * reason, the subject quoted (a URL without its userinfo, query and fragment, so a signed address keeps no part of
 * its signature; any other subject, such as a path, as it is) and, for a download that failed, the HTTP status. Never
 * the `stderr` an extraction tool wrote or the `cause`: `show` leaves both out.
 */
export const installerFailed = (name: string, version: string, host: Host, error: ToolInstallerError): string =>
	`Cannot install ${name} ${version} on ${onHost(host)}: the installer failed (${ToolInstaller.show(error)}).`;
