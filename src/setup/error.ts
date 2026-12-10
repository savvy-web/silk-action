/**
 * The failure of one component of the setup phase.
 *
 * @module setup/error
 */

import { Data } from "effect";

/**
 * Raised when a setup component cannot finish.
 *
 * @remarks
 * `component` says which: the host (the runner's OS and architecture), the
 * runtimes, the package manager, the install or the tools. The message is fixed text, the
 * names and versions the plan gave, the host and, for a failed install of a tool, the kit's own `show` line for the
 * error; a host failure also carries the runner's own `RUNNER_OS` or `RUNNER_ARCH` text, or the name of the
 * variable it could not read. It never carries a child's `stderr`, a `cause`, a response body or a child process's
 * output.
 */
export class SetupError extends Data.TaggedError("SetupError")<{
	readonly component: "host" | "runtimes" | "packageManager" | "install" | "tools";
	readonly message: string;
}> {}

/** A failure of the tools component (Biome or BATS): one constructor, so the component word is written once. */
export const toolsFailed = (message: string): SetupError => new SetupError({ component: "tools", message });
