/**
 * Installing a tool the plan describes: hand its name, version, address, format and binary to the kit's tool installer.
 *
 * @remarks
 * One call, and nothing the action knows about the tool:
 *
 * 1. **Provision.** A `file` goes to `ToolInstaller.provisionFile` and a `tar` or `zip` to
 *    `ToolInstaller.provisionArchive` (`subdirectory` for the archives that wrap the binary), each with exactly the
 *    plan's values. The runner's tool cache is looked in first: a hit counts only when the entry holds the binary as a
 *    regular file inside it, and then nothing is downloaded. On a miss the kit downloads, checks the `sha256` the plan
 *    gave (the key is left out of the call when it gave none, so nothing is checked), unpacks and caches. A `tar` is a
 *    gzip-compressed tarball (`tar xzf`): the kit unpacks nothing else.
 * 2. **No probe.** The action cannot know what an arbitrary tool prints for `--version`, so nothing is run to check a
 *    version, and no environment or `check` is read from the plan. The kit's own rule that the binary is a regular file
 *    inside the entry is the only check on what came down, beside the `sha256`.
 *
 * **The tool cache name.** The tool is cached under `silk-tool-<name>` ({@link TOOL_CACHE_PREFIX}), not under the plan's
 * name alone, and under `silk-tool-<name>+<sha256>` when the plan gave a digest ({@link cacheName}). The runner's tool
 * cache is shared with every `setup-*` action and with this action's own runtimes, Biome and BATS, and a hit is judged
 * only by the entry holding the named file, so a plan's `node` or `biome` at the version of one of those would otherwise
 * be answered with their entry. The digest is in the name because the kit compares it only when it downloads and answers
 * a hit without hashing (an entry has no record of one): with the digest in the name, a hit under a digest's name is an
 * entry that was checked against that digest when it was installed, and an entry left for the same name and version with
 * no digest or another digest is never found, so the tool is downloaded and checked. That is a note of what was checked
 * at install time, not a re-hash, and the runner's tool cache is not a boundary against code that runs on the runner.
 * A name is a plan's word (`TOOL_NAME`: a single path segment, with no `+`), so no name can leave the tool cache's
 * directory or spell another entry's digest name. The kit puts nothing else of the tool's name into a path or a message
 * than the entry's directory (`<root>/<tool>/<version>/<arch>`, at most 138 characters here), its staging directory has
 * a name of its own, and a `cacheFailed` line names the tool as the kit quotes any name.
 *
 * **What a failure says.** The one sentence a failed provision says (`installerFailed`, `reason.ts`): fixed text, the
 * plan's name and version, the host and the kit's own `ToolInstaller.show` line for the error, which is the only place
 * the address is printed, with its userinfo, query and fragment removed. Nothing here quotes the address or the digest
 * the plan gave; an integrity failure's `show` line holds the digests, which the plan and the download made, and a
 * `cacheFailed` line names the entry, which holds the digest. It never
 * carries a child's `stderr`, a `cause` or a response body.
 *
 * Imports nothing from `bot/`, `steps/` or `program.ts`, and needs only the tool installer: no process is spawned.
 *
 * @module setup/download
 */

import { ToolInstaller } from "@effected/github-actions";
import { Effect } from "effect";
import type { SetupDownload } from "../contract/setup.js";
import type { SetupError } from "./error.js";
import { toolsFailed as failed } from "./error.js";
import type { Host } from "./host.js";
import { installerFailed } from "./reason.js";

/**
 * What a tool the plan describes is cached under, in front of the plan's name.
 *
 * @remarks
 * Entries of the runner's tool cache are `<tool>/<version>/<arch>`, shared with every other action, and a hit means only
 * that the named file is in the entry. The action's own runtimes, Biome and BATS are cached under their plain names, so
 * a plan's `download` must never share one with them: a `node` named in `tools` at the version of the `node` runtime
 * would otherwise find the runtime's entry and be handed a directory that has no such binary.
 */
export const TOOL_CACHE_PREFIX = "silk-tool-";

/**
 * The name a tool the plan describes is cached under: the prefix and the plan's name, and `+` and the digest when the
 * plan gave one.
 *
 * @remarks
 * `+` is not in `TOOL_NAME`, so no plan's name can spell the name another plan's digest makes.
 */
export const cacheName = (tool: { readonly name: string; readonly sha256?: string | undefined }): string =>
	`${TOOL_CACHE_PREFIX}${tool.name}${tool.sha256 === undefined ? "" : `+${tool.sha256}`}`;

/** A downloaded tool once it is installed: what the result reports and where its executable is. */
export interface InstalledDownload {
	readonly name: string;
	readonly version: string;
	/** The directory whose executables belong on `PATH`. */
	readonly binDir: string;
}

/** Where a download is installed for. */
export interface DownloadContext {
	readonly host: Host;
}

/**
 * Installs a tool the plan describes: provisions it through the kit's installer and answers where its executable is.
 *
 * @remarks
 * Fails with a `SetupError` for the `tools` component; see the module doc for what its message may carry. It needs only
 * the {@link ToolInstaller}: nothing is run, so there is no spawner and no environment.
 */
export const installDownload = (
	tool: SetupDownload,
	context: DownloadContext,
): Effect.Effect<InstalledDownload, SetupError, ToolInstaller> =>
	Effect.gen(function* () {
		const installer = yield* ToolInstaller;
		const { name, version, url, binary, format, subdirectory, sha256 } = tool;
		const common = {
			tool: cacheName(tool),
			version,
			url,
			binary,
			// Left out, not undefined: the kit reads a key that is there as a request for a check.
			...(sha256 === undefined ? {} : { sha256 }),
		};
		const { binDir } = yield* (
			format === "file"
				? installer.provisionFile(common)
				: installer.provisionArchive({
						...common,
						format,
						...(subdirectory === undefined ? {} : { subdirectory }),
					})
		).pipe(Effect.mapError((error) => failed(installerFailed(name, version, context.host, error))));
		return { name, version, binDir };
	});
