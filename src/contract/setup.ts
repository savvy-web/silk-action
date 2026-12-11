/**
 * The `setup` and `cache` sections of a plan: the runtimes, package manager,
 * dependency install and tools an operation runs against, and the cache
 * namespaces the install reads and writes.
 *
 * @remarks
 * A field left out of `setup` means "do not set this up". There is no `auto`:
 * every version comes from the plan, exact, except that a Biome may say
 * `{ kind: "biome", source: "config" }` and have its version detected from the repository.
 * The action owns the order of the components (runtimes, then the package manager, then the
 * install, then the tools); the plan never states it. Within the tools the plan does: `tools` is one list, each
 * entry says its `kind`, and the list's order is the order they are set up in and the order of their directories on
 * the `PATH` of the operations. A `download` entry is the plan's own description of a tool (a name, a version, an
 * address, a format and a binary) handed to the kit's tool installer: the action learns no tool's name. A `build` entry
 * is a tool the plan builds with its own commands (what to run, what to check, which directories go on the `PATH` and
 * which variables the commands get), which the action runs into a directory of its own.
 *
 * The patterns carry the `u` flag so the JSON Schema generator emits them. The
 * rules between fields (what a package manager needs, what an install needs,
 * a cache that can do nothing) are custom checks: the generator leaves them
 * out of the document and the decoder enforces them. Uniqueness of runtime
 * names is one of them too, because it is by name and not by value.
 *
 * Every class of a plan section in this file must be exported: `KNOWN_KEYS` in `plan.ts` reads the field names of
 * what the module exports, so one left unexported would show its keys quoted as if they were the plan's own text.
 *
 * `src/contract/` imports only `effect`, `@effected/schemastore` and relative
 * files; the run result (`result.ts`) reuses these patterns so no field
 * the action publishes can carry free text.
 *
 * @module contract/setup
 */

import { Schema } from "effect";

/** A numeric version part: `0`, or digits with no leading zero. */
const NUMBER = String.raw`(?:0|[1-9]\d*)`;

/** A pre-release identifier: a number as above, or one holding a letter or a `-`, which may start with a zero. */
const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;

/**
 * An exact version: `major.minor.patch`, with an optional pre-release. A range,
 * a partial version, a build suffix and a tag (`latest`) are all refused.
 *
 * @remarks
 * Semver's own grammar, with no build part. Each numeric part is `0` or has no leading zero (`012.0.0` is not a
 * version, and the package manager floor would otherwise read it as 12). Each dot-separated pre-release identifier
 * is a number with no leading zero or one that holds a letter or a `-`, which may start with a zero (`rc.1`, `0a`
 * and `x-y` are identifiers, `rc.01` and `01` are not). The kit's pin parser and `RuntimeDistribution` agree with
 * it on every shape the tests list, so a plan that decodes is not turned away later for the shape of its version.
 */
export const EXACT_VERSION = new RegExp(
	String.raw`^${NUMBER}\.${NUMBER}\.${NUMBER}(?:-${IDENTIFIER}(?:\.${IDENTIFIER})*)?$`,
	"u",
);

/**
 * A package manager's integrity in corepack's form: `sha512.` and the 64-byte digest as 128 lower-case hex
 * characters. It is the text after the `+` in a `packageManager` field (`pnpm@12.10.1+sha512.<hex>`).
 */
export const INTEGRITY = /^sha512\.[0-9a-f]{128}$/u;

/** A cache namespace: lower-case letters, digits, dots and underscores, from 1 to 63 characters, not starting with a dot or underscore. */
export const NAMESPACE = /^[a-z0-9][a-z0-9._]{0,62}$/u;

/** The most namespaces a plan's cache may read. */
export const MAX_READ_NAMESPACES = 8;

/** The most entries a plan's `tools` list may hold. */
export const MAX_TOOLS = 32;

/** The longest address a `download` may name, in characters. */
export const MAX_URL_LENGTH = 2048;

/**
 * A tool's name: lower-case letters, digits, dots, underscores and dashes, 1 to 63 characters, starting with a letter or
 * a digit. It is a path segment of the runner's tool cache (under a prefix of the action's own) and a word in the log, so
 * it holds no slash, no space and no line break.
 */
export const TOOL_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

/**
 * A tool's version as the plan spells it: letters, digits, dots, pluses, underscores and dashes, 1 to 64 characters,
 * starting with a letter or a digit. It is a path segment of the runner's tool cache, so it holds no slash, and the
 * action never reads it as a version: it only names the entry.
 */
export const TOOL_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u;

/** A SHA-256 digest: 64 lower-case hex characters, with no algorithm in front of it. */
export const SHA256 = /^[0-9a-f]{64}$/u;

/**
 * An address a `download` may name: `https:` and a host with no user or password, no whitespace, no control character
 * and no backslash. The host is what stands between the scheme and the first `/`, `?` or `#`, and it holds no `@`, so a
 * user cannot be written there. A backslash is refused because a URL parser reads it as a `/`, which would hide an `@`
 * that belongs to the user behind the end of the host; whitespace and every C0 control character (a NUL and a line break
 * among them) and DEL are refused because a parser drops or rewrites them. An `@` after the host (a path such as
 * `/@scope/pkg`) is the address's own and is fine.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the control characters.
export const DOWNLOAD_URL = /^https:\/\/[^\s\\/?#@\u0000-\u001f\u007f]+(?:[/?#][^\s\\\u0000-\u001f\u007f]*)?$/u;

/** The longest `build` or `check` command a `build` tool may carry, in characters. */
export const MAX_COMMAND_LENGTH = 65536;

/** The most `path` entries a `build` tool may name. */
export const MAX_PATH_ENTRIES = 32;

/** The most variables a `build` tool's `env` may name. */
export const MAX_ENV_VARIABLES = 64;

/** The longest variable name a `build` tool's `env` may use, in characters. */
export const MAX_ENV_NAME_LENGTH = 255;

/** The longest literal value a `build` tool's `env` may give, in characters. */
export const MAX_ENV_VALUE_LENGTH = 4096;

/** The variable the action gives a `build` tool's `build` and `check`: the directory the tool is built into. A plan's `env` may not name it. */
export const TOOL_PREFIX_VARIABLE = "SILK_TOOL_PREFIX";

/** The longest `binary` a `download` may name, in characters. */
export const MAX_BINARY_LENGTH = 255;

/** The longest `subdirectory` a `download` may name, in characters. */
export const MAX_SUBDIRECTORY_LENGTH = 1024;

/**
 * One segment of a path inside an archive: not empty, not `.` or `..`, and with no slash, backslash, C0 control character
 * (a NUL or a line break among them), DEL, or Unicode line or paragraph separator.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the control characters.
const SEGMENT = /(?!\.{1,2}(?:\/|$))[^/\\\u0000-\u001f\u007f\u2028\u2029]+/u;

/**
 * A relative directory inside an archive, written as the installer reads it: segments joined by `/`, none empty (so no
 * leading, trailing or doubled `/`), none `.` or `..`, no drive prefix such as `C:bin`, no backslash (the installer reads
 * it as a separator, so `a\..\b` would otherwise slip a `..` segment past a check written for `/`) and no control
 * character. The installer drops an empty or `.` segment and refuses a drive prefix, an absolute path and a `..`
 * segment, so what this accepts is a path whose first segment is the installer's first segment.
 */
const RELATIVE_DIRECTORY = new RegExp(`^(?![A-Za-z]:)${SEGMENT.source}(?:/${SEGMENT.source})*$`, "u");

/** A file name inside a directory: one segment, not `.` or `..`, with no slash, backslash, control character or line separator. */
const FILE_NAME = new RegExp(`^${SEGMENT.source}$`, "u");

/** A relative directory, as a schema with its own words: {@link RELATIVE_DIRECTORY}, at most {@link MAX_SUBDIRECTORY_LENGTH} characters. */
const relativeDirectory = (description: string) =>
	Schema.String.check(Schema.isPattern(RELATIVE_DIRECTORY), Schema.isMaxLength(MAX_SUBDIRECTORY_LENGTH)).annotate({
		description,
	});

/**
 * A variable name in a `build` tool's `env`: 1 to {@link MAX_ENV_NAME_LENGTH} characters, none of them `=` or a NUL, which
 * no environment can carry. Three further rules (not `PATH` or the prefix variable in any case, not `__proto__`, which
 * a plain assignment would drop without a word, and no two names equal ignoring case) need the whole record and are a
 * check on it.
 */
const ENV_NAME = new RegExp(`^[^=\\u0000]{1,${MAX_ENV_NAME_LENGTH}}$`, "u");

/** A literal value in a `build` tool's `env`: no NUL, which no environment can carry. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the class is to refuse the NUL.
const ENV_VALUE = /^[^\u0000]*$/u;

/** The `kind` literal of a tool entry: the word that says which tool the entry is. */
export const toolKind = <const Kind extends string>(kind: Kind) =>
	Schema.Literal(kind).annotate({ description: `The kind of tool: ${kind}.` });

/** The runtimes a plan may set up. */
export const RuntimeName = Schema.Literals(["node", "bun", "deno"]).annotate({
	description: "A runtime to set up: node, bun or deno.",
});

/** The runtimes a plan may set up. */
export type RuntimeName = typeof RuntimeName.Type;

/** The package managers a plan may set up. */
export const PackageManagerName = Schema.Literals(["npm", "pnpm", "bun"]).annotate({
	description: "A package manager to set up: npm, pnpm or bun.",
});

/** The package managers a plan may set up. */
export type PackageManagerName = typeof PackageManagerName.Type;

/** An exact version, as a schema: the one the plan, the result and the document share. */
export const ExactVersion = Schema.String.check(Schema.isPattern(EXACT_VERSION)).annotate({
	description: "An exact version, major.minor.patch with an optional pre-release. A range or a tag is refused.",
});

/** A sha512 integrity in corepack's form, as a schema. */
export const Integrity = Schema.String.check(Schema.isPattern(INTEGRITY)).annotate({
	description:
		"A sha512 integrity in corepack's form: sha512. and 128 lower-case hex characters, the text after the + in a packageManager field.",
});

/** A cache namespace, as a schema. */
const Namespace = Schema.String.check(Schema.isPattern(NAMESPACE)).annotate({
	description:
		"A cache namespace: lower-case letters, digits, dots and underscores, 1 to 63 characters, starting with a letter or digit.",
});

/** A runtime to set up, at an exact version. */
export class SetupRuntime extends Schema.Class<SetupRuntime>("SetupRuntime")(
	Schema.Struct({
		name: RuntimeName,
		version: ExactVersion,
	}).annotate({
		title: "Setup runtime",
		description: "A runtime to install at an exact version.",
	}),
) {}

/** The package manager to set up, at an exact version. */
export class SetupPackageManager extends Schema.Class<SetupPackageManager>("SetupPackageManager")(
	Schema.Struct({
		name: PackageManagerName,
		version: ExactVersion,
		integrity: Schema.optionalKey(Integrity).annotateKey({
			description:
				"The integrity the downloaded package must have, checked when it is downloaded. A package manager already in the runner's tool cache counts only when the entry holds a record that it was verified against this integrity; otherwise it is downloaded again. For pnpm 12 it covers the package the plan names, and the native binary is checked against the registry's own record. Absent means the version alone pins the download and nothing is checked. A bun package manager takes none.",
		}),
	}).annotate({
		title: "Setup package manager",
		description:
			"The package manager to install at an exact version. The major version of a pnpm is 12 or later and of an npm 11 or later, so a pre-release of that major is accepted here; bun has no floor. npm and pnpm need the node runtime in setup.runtimes, and bun needs the bun runtime at the same version. A bun takes no integrity, because it is the runtime and nothing is installed or checked for it.",
	}),
) {}

/** How the dependency install runs. */
export class SetupInstall extends Schema.Class<SetupInstall>("SetupInstall")(
	Schema.Struct({
		mode: Schema.Literals(["frozen", "update"]).annotate({
			description:
				"frozen installs exactly what the lockfile says and fails when it is out of date. update may change the lockfile.",
		}),
		ignoreScripts: Schema.Boolean.annotate({
			description: "True skips the dependencies' lifecycle scripts.",
		}),
	}).annotate({
		title: "Setup install",
		description: "Install the project's dependencies with the package manager. Both fields are required.",
	}),
) {}

/** The oldest major version of Biome the action sets up. The plan decoder and the detection of a repository's own version both use it. */
export const BIOME_MAJOR_FLOOR = 2;

/** Biome at an exact version the plan names. */
export class SetupBiomeVersion extends Schema.Class<SetupBiomeVersion>("SetupBiomeVersion")(
	Schema.Struct({
		kind: toolKind("biome"),
		version: ExactVersion,
	})
		.annotate({
			title: "Setup Biome at a version",
			description: `Biome, installed at an exact version. The major version is ${BIOME_MAJOR_FLOOR} or later, so a pre-release of that major is accepted here.`,
		})
		.check(
			Schema.makeFilter(
				(biome) =>
					Number(biome.version.split(".")[0]) < BIOME_MAJOR_FLOOR
						? `biome ${biome.version} is not supported: Biome is supported from major version ${BIOME_MAJOR_FLOOR}`
						: undefined,
				{ description: `Biome has major version ${BIOME_MAJOR_FLOOR} or later.` },
			),
		),
) {}

/** Biome at the version the repository's own configuration declares. */
export class SetupBiomeConfig extends Schema.Class<SetupBiomeConfig>("SetupBiomeConfig")(
	Schema.Struct({
		kind: toolKind("biome"),
		source: Schema.Literal("config").annotate({
			description:
				"config reads the version from the $schema of the biome.jsonc (or, when there is none, the biome.json) at the root of the workspace.",
		}),
	}).annotate({
		title: "Setup Biome from the repository's configuration",
		description:
			"Biome, installed at the version the repository declares. The action reads biome.jsonc, or biome.json when there is no biome.jsonc, at the workspace root and takes the version from the schemas/<version>/schema.json in its top-level $schema. The version must be exact and its major version 2 or later. Setup fails when there is no such file, it cannot be read, or it names no usable version. This is the one version the action detects.",
	}),
) {}

/** The Biome to set up: at an exact version the plan names, or at the version the repository's configuration declares. */
export const SetupBiome = Schema.Union([SetupBiomeVersion, SetupBiomeConfig]).annotate({
	description:
		"Exactly one of a version (an exact version of major version 2 or later) and a source of config (the version the repository's Biome configuration declares).",
});

/** The Biome to set up: at an exact version the plan names, or at the version the repository's configuration declares. */
export type SetupBiome = typeof SetupBiome.Type;

/** The BATS helper libraries a plan may name, in the order they are installed. */
export const BATS_LIBRARIES = ["bats-support", "bats-assert", "bats-file", "bats-mock"] as const;

/** The BATS helper libraries a plan may name. */
export type BatsLibraryName = (typeof BATS_LIBRARIES)[number];

/** The BATS helper libraries to install, each at an exact version. */
export class SetupBatsLibraries extends Schema.Class<SetupBatsLibraries>("SetupBatsLibraries")(
	Schema.Struct({
		"bats-support": Schema.optionalKey(ExactVersion).annotateKey({
			description: "bats-support, installed at this exact version. bats-assert and bats-file need it.",
		}),
		"bats-assert": Schema.optionalKey(ExactVersion).annotateKey({
			description: "bats-assert, installed at this exact version. Needs bats-support.",
		}),
		"bats-file": Schema.optionalKey(ExactVersion).annotateKey({
			description: "bats-file, installed at this exact version. Needs bats-support.",
		}),
		"bats-mock": Schema.optionalKey(ExactVersion).annotateKey({
			description: "bats-mock, installed at this exact version.",
		}),
	})
		.annotate({
			title: "Setup BATS libraries",
			description:
				"The BATS helper libraries to install, each at an exact version, under the home directory's .local/share. A library left out is not installed. At least one library is named. The action also refuses bats-assert or bats-file without bats-support, which this document cannot state.",
		})
		.check(
			Schema.makeFilter(
				(libraries) => {
					if (BATS_LIBRARIES.every((name) => libraries[name] === undefined)) {
						return "bats libraries names no library";
					}
					for (const name of ["bats-assert", "bats-file"] as const) {
						if (libraries[name] !== undefined && libraries["bats-support"] === undefined) {
							return `${name} needs bats-support`;
						}
					}
					return undefined;
				},
				{ description: "Libraries name at least one library. bats-assert and bats-file need bats-support." },
			),
			// After the filter, so the filter's own message is the one a decode failure carries; this one is for the document.
			Schema.isMinProperties(1),
		),
) {}

/** BATS at an exact version, and the helper libraries a plan wants beside it. */
export class SetupBats extends Schema.Class<SetupBats>("SetupBats")(
	Schema.Struct({
		kind: toolKind("bats"),
		version: ExactVersion,
		libraries: Schema.optionalKey(SetupBatsLibraries).annotateKey({
			description:
				"The helper libraries to install. Left out means none is installed, and the action needs no home directory.",
		}),
	}).annotate({
		title: "Setup BATS",
		description:
			"BATS (bats-core) installed at an exact version, with the helper libraries the plan names. The action gives the commands BATS_PATH, and BATS_LIB_PATH when it installed a library.",
	}),
) {}

/** A tool's name as a schema: the one the plan, the result and the document share. */
export const ToolName = Schema.String.check(Schema.isPattern(TOOL_NAME)).annotate({
	description:
		"A tool's name: lower-case letters, digits, dots, underscores and dashes, 1 to 63 characters, starting with a letter or digit.",
});

/** A tool's version as the plan spells it, as a schema: the one the plan, the result and the document share. */
export const ToolVersion = Schema.String.check(Schema.isPattern(TOOL_VERSION)).annotate({
	description:
		"The version of a tool as the plan spells it: letters, digits, dots, pluses, underscores and dashes, 1 to 64 characters, starting with a letter or digit. It names the tool's entry in the runner's tool cache and is not read as a version.",
});

/** The formats a downloaded tool may come in. */
const DownloadFormat = Schema.Literals(["file", "tar", "zip"]).annotate({
	description:
		"How the address serves the tool: file is the executable itself, tar is a tarball under gzip, xz, bzip2 or no compression (.tar.gz, .tgz, .tar.xz, .tar.bz2 or .tar) and zip is a zip archive. A tarball is extracted with tar xf, which detects the compression. On Linux GNU tar needs the xz or bzip2 program for those two, which the hosted images have, and a runner whose tar cannot read the compression fails the install with the installer's extractFailed line. No other compression is promised.",
});

/**
 * A tool the plan describes and the kit's tool installer provides: the plan's name, version, address, format and binary,
 * and nothing the action knows about the tool.
 */
export class SetupDownload extends Schema.Class<SetupDownload>("SetupDownload")(
	Schema.Struct({
		kind: toolKind("download"),
		name: ToolName.annotate({
			description:
				"The tool's name. It appears once in the plan's tools, and names the entry in the runner's tool cache, under a prefix of the action's own.",
		}),
		version: ToolVersion,
		url: Schema.String.check(Schema.isPattern(DOWNLOAD_URL), Schema.isMaxLength(MAX_URL_LENGTH)).annotate({
			description: `Where the tool is downloaded from, on a miss in the runner's tool cache. An https address with no user or password, no whitespace, no control character and no backslash, at most ${MAX_URL_LENGTH} characters.`,
		}),
		format: DownloadFormat,
		binary: Schema.String.check(Schema.isPattern(FILE_NAME), Schema.isMaxLength(MAX_BINARY_LENGTH)).annotate({
			description: `The tool's executable: one file name of at most ${MAX_BINARY_LENGTH} characters, with no slash or backslash, not . or .., and no control character (a NUL or a line break among them), DEL, or line or paragraph separator. It is found in the entry, or in its subdirectory, and must be a regular file there.`,
		}),
		subdirectory: Schema.optionalKey(
			relativeDirectory(
				`The path inside the archive to the directory that holds the binary and goes on the PATH: segments joined by a slash, at most ${MAX_SUBDIRECTORY_LENGTH} characters. A segment is not empty (so no leading, trailing or doubled slash), not . or .., and holds no backslash, no control character (a NUL or a line break among them), no DEL and no line or paragraph separator. The path is relative and has no drive prefix such as C:.`,
			),
		).annotateKey({
			description:
				"Only for a tar or a zip: where the binary directory is inside the archive. Its first segment is the archive's wrapper directory and its contents are what is cached, so pkg-1.7.9/bin caches the contents of pkg-1.7.9 and puts the cached bin on the PATH, and pkg-1.7.9 alone puts the cached directory itself on it. Left out means the archive has no wrapper: the binary is at its top.",
		}),
		sha256: Schema.optionalKey(
			Schema.String.check(Schema.isPattern(SHA256)).annotate({
				description: "64 lower-case hex characters, with no algorithm in front.",
			}),
		).annotateKey({
			description:
				"The digest the downloaded file must hash to, compared when the file is downloaded and before anything is cached. A record of it is written beside the entry, and a hit in the runner's tool cache counts only when that record holds the digest: an entry left with no digest, with another digest or by a release before the record existed is downloaded again, checked and installed over the entry, once. A download that fails the check fails setup and leaves the old entry in place. A hit is not hashed again: the record is a note of what was checked when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it. Left out means no digest is compared, an entry under the name and version is used as it is, and the result says verified is false.",
		}),
	})
		.annotate({
			title: "Setup download",
			description:
				"A tool the plan describes and the runner's tool installer provides: its name, version, address, format and binary. The runner's tool cache is looked in first, and the address is used only on a miss; with a sha256 a hit counts only when the entry's record holds the digest. The tool is not run to check its version, and nothing is built. A subdirectory needs format tar or zip, which this document cannot state. The binary's directory goes on the PATH of the operations, in the order of the list.",
		})
		.check(
			Schema.makeFilter(
				(download) =>
					download.format === "file" && download.subdirectory !== undefined
						? { path: ["subdirectory"], issue: "subdirectory needs format tar or zip" }
						: undefined,
				{ description: "A subdirectory needs format tar or zip." },
			),
		),
) {}

/** The two forms of an `env` value that name a place inside the tool's own directory and a literal. */
export const BuildEnvPath = Schema.Struct({
	path: relativeDirectory(
		`A path inside the tool's own directory, joined under it by the action and given to the commands as the variable's value. It names a subdirectory of the tool's own directory, never the directory itself: . is refused, so the tool must build into a subdirectory such as bin. Relative, at most ${MAX_SUBDIRECTORY_LENGTH} characters: segments joined by a slash, none empty, not . or .., and holding no backslash, no control character (a NUL or a line break among them), no DEL and no line or paragraph separator, and no drive prefix such as C:.`,
	),
}).annotate({
	title: "Build env path",
	description: "A variable whose value is a path inside the tool's own directory.",
});

/** An `env` value the commands get as it is. */
export const BuildEnvLiteral = Schema.Struct({
	value: Schema.String.check(Schema.isPattern(ENV_VALUE), Schema.isMaxLength(MAX_ENV_VALUE_LENGTH)).annotate({
		description: `The variable's value, as it is: at most ${MAX_ENV_VALUE_LENGTH} characters, none of them a NUL.`,
	}),
}).annotate({
	title: "Build env value",
	description: "A variable whose value is given as it is.",
});

/** One variable a `build` tool's commands get: a path inside the tool's directory, or a literal value. */
export const BuildEnvValue = Schema.Union([BuildEnvPath, BuildEnvLiteral]).annotate({
	description:
		"Exactly one of a path (a place inside the tool's own directory, resolved by the action) and a value (a literal string, passed as it is).",
});

/** One variable a `build` tool's commands get: a path inside the tool's directory, or a literal value. */
export type BuildEnvValue = typeof BuildEnvValue.Type;

/** Why a `build` tool's `env` is refused, with the path of the name at fault, or `undefined` when it is not. */
const unusableEnv = (
	env: Readonly<Record<string, unknown>>,
): { readonly path: ReadonlyArray<PropertyKey>; readonly issue: string } | undefined => {
	const seen = new Map<string, string>();
	for (const name of Object.keys(env)) {
		const folded = name.toUpperCase();
		if (name === "__proto__") return { path: [name], issue: "env may not name __proto__" };
		if (folded === "PATH") return { path: [name], issue: "env may not name PATH, in any case" };
		if (folded === TOOL_PREFIX_VARIABLE) {
			return { path: [name], issue: `env may not name ${TOOL_PREFIX_VARIABLE}, in any case: it is the action's own` };
		}
		const first = seen.get(folded);
		if (first !== undefined)
			return { path: [name], issue: `env names "${first}" and "${name}", which differ only by case` };
		seen.set(folded, name);
	}
	return undefined;
};

/** The command a `build` tool runs, as a schema: not empty, at most {@link MAX_COMMAND_LENGTH} characters. */
const buildCommand = (description: string) =>
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_COMMAND_LENGTH)).annotate({ description });

/**
 * A tool the plan builds with its own commands: what to run, what to check, and which directories and variables the
 * commands then get. The action knows no tool by name, and builds into a directory of its own.
 */
export class SetupBuild extends Schema.Class<SetupBuild>("SetupBuild")(
	Schema.Struct({
		kind: toolKind("build"),
		name: ToolName.annotate({
			description:
				"The tool's name. It appears once in the plan's tools, and names the directory the tool is built into, under a prefix of the action's own.",
		}),
		version: ToolVersion,
		build: buildCommand(
			`The command that builds the tool, run exactly as an operation's command is (bash --noprofile --norc -eo pipefail -c <build>), so several steps are lines of one script. Not empty, at most ${MAX_COMMAND_LENGTH} characters. It runs in an empty scratch directory, not the workspace, with the action's environment as a command gets it (its inputs, state and credentials removed), the tool's own path and env, and ${TOOL_PREFIX_VARIABLE}, the directory to build into, which exists and is empty. Nothing the rest of setup installed is on its PATH. Its output goes to the log unchanged and the action reads none of it.`,
		),
		check: buildCommand(
			`The command that says the tree is usable: exit code 0 means it is. Run the same way as build, after a build in this run and before a tree found on the runner is used. Name the tool's binary by ${TOOL_PREFIX_VARIABLE}, because the runner image's own PATH may hold another copy of it. Not empty, at most ${MAX_COMMAND_LENGTH} characters.`,
		),
		path: Schema.optionalKey(
			Schema.Array(
				relativeDirectory(
					`A directory inside the tool's own directory that goes on the PATH of the operations. It names a subdirectory of the tool's own directory, never the directory itself: . is refused, so the tool must build into a subdirectory such as bin. Relative: segments joined by a slash, none empty, not . or .., and holding no backslash, no control character (a NUL or a line break among them), no DEL and no line or paragraph separator, and no drive prefix such as C:. At most ${MAX_SUBDIRECTORY_LENGTH} characters.`,
				),
			)
				.annotate({
					description: `Directories inside the tool's own directory that go on the PATH of the operations, in this order, at the tool's place in the list. At most ${MAX_PATH_ENTRIES}, each once.`,
				})
				.check(Schema.isMaxLength(MAX_PATH_ENTRIES), Schema.isUnique()),
		).annotateKey({
			description: "Left out means the tool puts nothing on the PATH.",
		}),
		env: Schema.optionalKey(
			Schema.Record(
				Schema.String.check(Schema.isPattern(ENV_NAME)).annotate({
					description: `A variable name: 1 to ${MAX_ENV_NAME_LENGTH} characters, none of them = or a NUL.`,
				}),
				BuildEnvValue,
			)
				.annotate({
					description: `Variables the operations get, beside the build and the check, each a path inside the tool's own directory or a literal value. At most ${MAX_ENV_VARIABLES}. No name is PATH or ${TOOL_PREFIX_VARIABLE} in any case, no name is __proto__, and no two names differ only by case. This document cannot state those three rules.`,
				})
				.check(
					Schema.isMaxProperties(MAX_ENV_VARIABLES),
					Schema.makeFilter(unusableEnv, {
						description: `No name is PATH or ${TOOL_PREFIX_VARIABLE} in any case, no name is __proto__, and no two names differ only by case.`,
					}),
				),
		).annotateKey({
			description:
				"Left out means the tool adds no variable. An operation's own env wins over a variable named here, in any case.",
		}),
		timeoutSeconds: Schema.optionalKey(
			Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
		).annotateKey({
			description:
				"Seconds before the build's process tree is killed and setup fails, and, separately, before the check's is. Left out means no deadline, as for the install.",
		}),
	}).annotate({
		title: "Setup build",
		description: `A tool the plan builds with its own commands: a build, a check and the directories and variables its operations get. The build and the check run on every run that does not find the tool already on the runner. They get ${TOOL_PREFIX_VARIABLE} and the tool's own path and env, and do not get anything the rest of setup installed or the workspace; that is hygiene and reproducibility, not a sandbox, and the plan's commands are trusted. A tool already built on the runner is checked and used, and a tool whose check fails is deleted and built again. Nothing the commands print is read, kept or reported.`,
	}),
) {}

/** The kinds of tool the plan's list may name, each at most once. */
const TOOL_KINDS = ["biome", "bats"] as const;

/** One tool to set up. Its `kind` says which. */
export const SetupTool = Schema.Union([
	SetupBiomeVersion,
	SetupBiomeConfig,
	SetupBats,
	SetupDownload,
	SetupBuild,
]).annotate({
	description:
		"One tool to set up. Its kind says which: biome (at an exact version, or at the version the repository's Biome configuration declares), bats (BATS, with its helper libraries), download (a tool the plan describes: name, version, address, format and binary) or build (a tool the plan builds with its own commands).",
});

/** One tool to set up. Its `kind` says which. */
export type SetupTool = typeof SetupTool.Type;

/**
 * Why a list of tools is refused for repeating itself, with the path of the entry that repeats, or `undefined` when it
 * does not: a kind named twice (a Biome or BATS), at the second entry's `kind`, or a name used by two entries that have
 * one, at the second entry's `name`. The first repeat in list order, kinds before names.
 */
const repeated = (
	tools: ReadonlyArray<SetupTool>,
): { readonly path: ReadonlyArray<PropertyKey>; readonly issue: string } | undefined => {
	for (const kind of TOOL_KINDS) {
		const positions = tools.flatMap((tool, index) => (tool.kind === kind ? [index] : []));
		if (positions.length > 1) return { path: [positions[1], "kind"], issue: `tools names ${kind} more than once` };
	}
	// Every entry that has a name, not a download alone: a kind that is added with one joins the rule as it stands.
	const seen = new Set<string>();
	for (const [index, tool] of tools.entries()) {
		if (!("name" in tool)) continue;
		if (seen.has(tool.name)) return { path: [index, "name"], issue: `tool "${tool.name}" appears more than once` };
		seen.add(tool.name);
	}
	return undefined;
};

/** The tools a plan sets up after the runtimes, the package manager and the install, as one list. */
export const SetupTools = Schema.Array(SetupTool)
	.annotate({
		title: "Setup tools",
		description: `The tools to set up, in this order: the order of the list is the order they are installed and the order of their directories on the PATH of the operations, the first entry first. At least one entry and at most ${MAX_TOOLS}. A biome appears at most once, a bats appears at most once, and a name appears once among the tools that have one (a download or a build). This document cannot state those rules.`,
	})
	.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_TOOLS),
		Schema.makeFilter(repeated, {
			description: "A biome or bats appears at most once, and a tool's name appears once.",
		}),
	);

/** The tools a plan sets up after the runtimes, the package manager and the install, as one list. */
export type SetupTools = typeof SetupTools.Type;

/**
 * The oldest major version of each package manager the kit's installer supports. `bun` has no floor here.
 *
 * @remarks
 * The kit's `PackageManagerInstaller` supports pnpm from 12 and npm from 11, by the owner's decision, so a plan
 * naming an older one is refused when it is decoded, before anything is downloaded. It is a floor: there is no ceiling.
 */
const MAJOR_FLOORS: Readonly<Record<"npm" | "pnpm", number>> = { npm: 11, pnpm: 12 };

/** Why a package manager's version is below the floor, or `undefined` when it is not. */
const belowFloor = (packageManager: SetupPackageManager | undefined): string | undefined => {
	if (packageManager === undefined || packageManager.name === "bun") return undefined;
	const floor = MAJOR_FLOORS[packageManager.name];
	return Number(packageManager.version.split(".")[0]) < floor
		? `${packageManager.name} ${packageManager.version} is not supported: the package manager installer supports ${packageManager.name} from major version ${floor}`
		: undefined;
};

/** Why a package manager's integrity is refused, or `undefined` when it is not: `bun` is the runtime, so nothing is installed and nothing can be checked. */
const unusableIntegrity = (packageManager: SetupPackageManager | undefined): string | undefined =>
	packageManager?.name === "bun" && packageManager.integrity !== undefined
		? "a bun package manager takes no integrity: it is the runtime, nothing is installed and nothing can be checked"
		: undefined;

/** What the install needs from the runtimes: node for npm and pnpm, the same bun for bun. */
const packageManagerNeed = (setup: {
	readonly runtimes?: ReadonlyArray<SetupRuntime> | undefined;
	readonly packageManager?: SetupPackageManager | undefined;
}): string | undefined => {
	const { runtimes, packageManager } = setup;
	if (packageManager === undefined) return undefined;
	if (packageManager.name === "bun") {
		const bun = runtimes?.find((runtime) => runtime.name === "bun");
		return bun?.version === packageManager.version
			? undefined
			: "a bun package manager needs the bun runtime at the same version";
	}
	return runtimes?.some((runtime) => runtime.name === "node")
		? undefined
		: `a ${packageManager.name} package manager needs the node runtime`;
};

/** What to set up before the operations run. */
export class PlanSetup extends Schema.Class<PlanSetup>("PlanSetup")(
	Schema.Struct({
		runtimes: Schema.optionalKey(
			Schema.Array(SetupRuntime)
				.annotate({ description: "The runtimes to install. At least one, and a name appears once." })
				.check(
					Schema.isMinLength(1),
					Schema.makeFilter(
						(runtimes: ReadonlyArray<SetupRuntime>) => {
							const seen = new Set<string>();
							for (const runtime of runtimes) {
								if (seen.has(runtime.name)) {
									return `runtime "${runtime.name}" appears more than once`;
								}
								seen.add(runtime.name);
							}
							return undefined;
						},
						{ description: "A runtime name appears once." },
					),
				),
		).annotateKey({ description: "Left out means no runtime is set up." }),
		packageManager: Schema.optionalKey(SetupPackageManager).annotateKey({
			description: "The package manager to install. Left out means none is set up.",
		}),
		install: Schema.optionalKey(SetupInstall).annotateKey({
			description: "Install the dependencies. Needs packageManager. Left out means no install runs.",
		}),
		tools: Schema.optionalKey(SetupTools).annotateKey({
			description: "The tools to install after the dependencies, as a list. Left out means none is set up.",
		}),
	})
		.annotate({
			title: "Plan setup",
			description:
				"What to set up before the operations run, always in this order: runtimes, package manager, install, tools. A part left out is not set up. Every version is exact, except a download's and a build's, which are the plan's own text. At least one part is named. The action refuses a plan that breaks a rule between fields, which this document cannot state: a Biome has major version 2 or later, bats-assert and bats-file need bats-support, a tools list names biome at most once and bats at most once and uses each tool name once, a download's subdirectory needs format tar or zip, a build's env names neither PATH nor SILK_TOOL_PREFIX in any case and no two names that differ only by case, an install needs a packageManager, a pnpm package manager has major version 12 or later and an npm one major version 11 or later (a pre-release of that major is accepted), an npm or pnpm package manager needs the node runtime, a bun package manager needs the bun runtime at the same version, and a bun package manager takes no integrity.",
		})
		.check(
			Schema.makeFilter(
				(setup) => {
					if (
						setup.runtimes === undefined &&
						setup.packageManager === undefined &&
						setup.install === undefined &&
						setup.tools === undefined
					) {
						return "setup names nothing to set up";
					}
					if (setup.install !== undefined && setup.packageManager === undefined) {
						return "install needs a packageManager";
					}
					return (
						belowFloor(setup.packageManager) ?? packageManagerNeed(setup) ?? unusableIntegrity(setup.packageManager)
					);
				},
				{
					description:
						"Setup names something. An install needs a package manager. A pnpm package manager has major version 12 or later and an npm one major version 11 or later. An npm or pnpm package manager needs the node runtime. A bun package manager needs the bun runtime at the same version and takes no integrity.",
				},
			),
			// After the filter, so the filter's own message is the one a decode failure carries; this one is for the document.
			Schema.isMinProperties(1),
		),
) {}

/** The dependency cache a plan reads and writes. */
export class PlanCache extends Schema.Class<PlanCache>("PlanCache")(
	Schema.Struct({
		write: Schema.optionalKey(Namespace).annotateKey({
			description:
				"The namespace to save the install's cache under after a successful install. Left out means none is saved.",
		}),
		read: Schema.Array(Namespace)
			.annotate({
				description: `The namespaces to restore from, in order, when the cache is not found under write. At most ${MAX_READ_NAMESPACES}, each once.`,
			})
			.check(Schema.isMaxLength(MAX_READ_NAMESPACES), Schema.isUnique()),
	})
		.annotate({
			title: "Plan cache",
			description:
				"The namespaces the dependency install's cache is written to and read from. Needs setup.install, and write or at least one read.",
		})
		.check(
			Schema.makeFilter(
				(cache) =>
					cache.write === undefined && cache.read.length === 0
						? "a cache with no write and no read does nothing"
						: undefined,
				{ description: "A cache names a namespace to write or at least one to read." },
			),
		),
) {}
