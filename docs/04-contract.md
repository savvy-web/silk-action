# The contract

Three JSON documents cross this action's boundary:

- the **plan** the bot sends,
- the **events** the action posts back while the plan runs,
- the **result** of the run, which is also the `result` output and the body of the last event.

Each is an Effect Schema in `src/contract/`, published as a JSON Schema document under `schemas/`. This page says what is in them, where the documents live, what the bot must serve, and how the contract changes. The action is unreleased and the contract can still change.

## The pieces

| Path | Role |
| --- | --- |
| `src/contract/identity.ts` | `PlanIdentity`, `EventIdentity` and `ResultIdentity` (each a `HostedSchema`: where the document lives and which version is current), and `PLAN_VERSION`. |
| `src/contract/plan.ts` | `Plan`, and `decodePlan`, the strict decoder. |
| `src/contract/setup.ts` | The `setup` and `cache` sections of a plan, and the patterns the result reuses. |
| `src/contract/event.ts` | `EventEnvelope`. |
| `src/contract/result.ts` | `RunResult`, and `emptyResult`, the baseline that says nothing ran. |
| `schemastore.config.ts` | The config `effected schema` reads: one entry per document, each `hosted` by its identity. |
| `schemas/1.0.0/silk-plan-1.0.0.json`, `silk-event-1.0.0.json`, `silk-result-1.0.0.json` | The committed documents. Generated; never hand-edited. |

## Where a payload names its document

Every payload carries `$schema`, the URL of the document that validates it. For version 1.0.0 the three URLs are:

```text
https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-plan-1.0.0.json
https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-event-1.0.0.json
https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-result-1.0.0.json
```

Each identity is declared once and read twice. The payload asserts the identity's `$id` as `$schema`, as a literal, so a payload can only name the document that validates it. `schemastore.config.ts` hands the same value to the schema command as `hosted`. The document's `$id`, its path (`schemas/<version>/<name>-<version>.json`) and the URL in every payload derive from that one value.

The documents are hosted from this repository for now. The stable home and URL are chosen before the first release, when the contract may move to its own package.

Documents are closed: `additionalProperties` is `false` on every object, so a payload is exactly what its class encodes. A document cannot state that operation ids are unique, that a runtime name appears once, or any rule between two fields of the setup and cache sections. The descriptions in the document say each of them in words, and the decoder enforces them.

## The plan

```json
{
  "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-plan-1.0.0.json",
  "id": "pln_01JEXAMPLE",
  "checkout": {
    "ref": "refs/pull/128/head",
    "sha": "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51",
    "depth": 1
  },
  "failFast": false,
  "operations": [
    {
      "kind": "run",
      "id": "test-fast",
      "name": "Tests (fast tier)",
      "command": "pnpm run ci:test",
      "timeoutSeconds": 900
    }
  ]
}
```

| Field | Required | Rule |
| --- | --- | --- |
| `$schema` | yes | The plan document's `$id`. Any other string is refused as an unsupported version. |
| `id` | yes | A non-empty string. With `plan-id`, it must equal the id that was asked for. |
| `checkout` | no | Absent means no checkout and an empty workspace. |
| `checkout.ref` | yes | Matches `^refs/.+`: `refs/heads/...`, `refs/tags/...` or `refs/pull/<n>/head`. |
| `checkout.sha` | yes | Forty lowercase hex characters. The ref must resolve to it, or the checkout fails: the head moved and the run is stale. |
| `checkout.depth` | no | An integer of 0 or more. `0` is full history. Default `1`. |
| `setup` | no | What to set up before the operations run. See [Setup](#setup). Absent means nothing is set up. |
| `cache` | no | The dependency cache. See [Cache](#cache). Needs `setup.install`. |
| `failFast` | no | Default `false`: every operation runs even after an earlier one failed. `true`: the rest are reported `skipped`. |
| `operations` | yes | An ordered list, possibly empty. Ids are unique within the plan. |

The only operation kind in version 1 is `run`:

| Field | Required | Rule |
| --- | --- | --- |
| `kind` | yes | `run`. |
| `id` | yes | Matches `^[a-z0-9][a-z0-9-]*$`. Names the operation in events and results. |
| `name` | yes | A non-empty display name, shown in the log and the job summary. |
| `command` | yes | A non-empty string, run as `bash --noprofile --norc -eo pipefail -c <command>`. |
| `cwd` | no | Relative to the workspace. An absolute path, a `..` segment or a line break is refused. |
| `env` | no | A string map added to the command's environment. Its entries are applied last, so each replaces a variable of the same name, including the runner's own files. A name here also removes a variable setup added that equals it in any case, so an operation that names the store variable in one spelling replaces both of setup's. A differently-cased name from the runner's own environment stays beside it. |
| `timeoutSeconds` | no | An integer of 1 or more. On expiry the process group is stopped and the operation concludes `timed_out`. |

A command runs much as a `run:` step with `shell: bash` does, with these differences:

- Each operation has its own empty `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH` and `GITHUB_STATE` files, which are removed when the operation ends. The action reads none of them, so nothing written there reaches a later operation. `GITHUB_STEP_SUMMARY`, `GITHUB_ARTIFACTS` and `GITHUB_ARTIFACTS_LIST` are the job's own, as in a `run:` step, so a command can add to the job summary and to the step's attestation subjects.
- When `bash` exits, any process still in its process group is sent `SIGTERM`, then `SIGKILL` 5 seconds later. A process that left the group, such as a daemon, is left running.
- The action's inputs, saved state, Actions runtime token and OIDC request variables are removed from the command's environment.
- `PATH` is the runner's own, with the directories the setup phase produced in front of it, in the order the setup phase gave them. The first directory wins a name collision. A plan with no `setup` leaves `PATH` as the runner has it. An operation whose `env` sets `PATH` replaces the whole value, the setup directories included.

Decoding is strict: an unknown key anywhere in a plan is an error. A plan carrying a section this build does not know would otherwise run without it, which is worse than failing.

A plan that does not decode fails the job. The message names where it failed, as paths such as `operations.0.timeoutSeconds`, up to five of them. It never quotes a value from the plan. A key the contract does not define is shown, so the author can find the typo (a name the contract defines at some other depth, such as a top-level `command` or an `env` variable called `id`, counts as defined and is shown unquoted): as a JSON string in the log and the failure line (`operations.0.env."FOO"`), cut at 64 characters with `…` after them, and in one inline code span in the job summary. The failure line escapes line endings and `%`, so a key cannot start a workflow command, and no line holds `##[` from a plan. Characters a reader cannot see or that reorder text (DEL and the C1 controls, line and paragraph separators, bidirectional and zero-width characters, spaces other than the plain one, format and private-use characters) are spelled as `\uXXXX` escapes, in pairs for a character outside the Basic Multilingual Plane. The kit's `CommandNeutralizer.quote` does it. No path, key or message from a plan goes to the bot or into `result`.

## Setup

The setup phase installs a plan's `runtimes`, its `packageManager`, its `install` and its `tools`, and restores and saves the install's cache when the plan has a `cache` (see [Cache](#cache)). A `pnpm` below 12 and an `npm` below 11 are refused when the plan is decoded (see the rules below). The package manager's directory, then the runtimes', then each tool's, in the order of the plan's `tools` list, are put on a command's `PATH`. BATS also gives the commands two variables (see [Installing the tools](#installing-the-tools)). Setup does not write `GITHUB_PATH`, so a later step of the workflow does not see them. Each version check below runs with none of the runner's command files in its environment (the kit's `ChildEnv.runnerFiles`: the output, environment, path, state, step summary and attestation files), so the binary cannot write to one. Setup supports Linux and macOS runners on `X64` and `ARM64`. A plan with no `setup` runs on any runner but Windows.

`setup` says what to set up before the operations run. A part left out of it means "do not set that up". There is no `auto`: every version comes from the plan. The version of a runtime, a package manager, Biome and BATS is exact. The version of a `download` and of a `build` is the plan's own text: it names the tool's entry in the runner's tool cache (a `build`'s, in a directory of its own) and is never read as a version. One version is detected. A `biome` entry of `tools` that says `{ "kind": "biome", "source": "config" }` takes the version from the repository's own Biome configuration (see [Installing the tools](#installing-the-tools)). That is the one value the action detects. In those four, a range, a partial version, a build suffix, a tag such as `latest` and the word `auto` are all refused.

```json
{
  "setup": {
    "runtimes": [{ "name": "node", "version": "24.11.0" }],
    "packageManager": { "name": "pnpm", "version": "12.10.1" },
    "install": { "mode": "frozen", "ignoreScripts": true },
    "tools": [{ "kind": "biome", "version": "2.3.14" }]
  }
}
```

The order of the components is fixed: runtimes, then the package manager, then the install, then the tools. The action owns it and the plan cannot change it. Within the tools the plan's list is the order: the tools are set up one at a time in the order of the list, and their directories go on `PATH` in that order, the first entry first.

| Field | Required | Rule |
| --- | --- | --- |
| `setup.runtimes` | no | A non-empty list. A runtime name appears once. |
| `setup.runtimes[].name` | yes | `node`, `bun` or `deno`. |
| `setup.runtimes[].version` | yes | An exact version: `major.minor.patch` with an optional pre-release (`-`, then dot-separated identifiers). Semver's rules apply: a numeric part is `0` or has no leading zero (`012.0.0` is refused), and so is a numeric pre-release identifier (`12.0.0-rc.01` and `1.0.0-01` are refused). An identifier with a letter or a `-` may start with a zero (`1.0.0-0a` is accepted). A build suffix (`+build`) is refused. The pattern is in the published document. |
| `setup.packageManager` | no | The package manager to set up. |
| `setup.packageManager.name` | yes | `npm`, `pnpm` or `bun`. |
| `setup.packageManager.version` | yes | An exact version, as above. The major version of a `pnpm` must be 12 or later and of an `npm` 11 or later. `bun` has no floor. |
| `setup.packageManager.integrity` | no | A `sha512` integrity in corepack's form: `sha512.` and 128 lower-case hex characters. It is the text after the `+` in a `packageManager` field (`pnpm@12.10.1+sha512.<hex>`), so pass through what the repository declares. Refused for `bun`, which installs nothing. When given, the package is checked against it when it is downloaded, and a mismatch fails the setup phase. A package manager already in the runner's tool cache counts only when the entry holds a record that it was verified against this integrity: an entry with no record, or a record of another integrity, is downloaded again. For `pnpm` 12 and later it covers the package the plan names; the native binary the shim runs is checked against the integrity the registry publishes for it. |
| `setup.install` | no | How to install the dependencies. |
| `setup.install.mode` | yes | `frozen` installs what the lockfile says and fails when it is out of date. `update` may change the lockfile. |
| `setup.install.ignoreScripts` | yes | `true` skips the dependencies' lifecycle scripts. Both install fields are required: the plan states each choice. |
| `setup.tools` | no | The tools to set up after the install, as a list of 1 to 32 entries. The order of the list is the order they are set up in and the order of their directories on `PATH`. A `biome` and a `bats` each appear at most once, and a tool name appears once (see the rules below). The object form `{ "biome": { ... } }` that earlier drafts used is refused. |
| `setup.tools[].kind` | yes | `biome`, `bats`, `download` or `build`. It says which tool the entry is and which of its other fields apply. An entry with no `kind`, a `kind` the plan does not offer and a `kind` in another case are refused. |
| `setup.tools[].version` | for `bats`, `download` and `build`, and for `biome` unless it has `source` | For `biome` and `bats`, an exact version, as above, and for `biome` the major version must be 2 or later. For `download` and `build`, the plan's own text: 1 to 64 letters, digits, dots, pluses, underscores and dashes, starting with a letter or a digit. It names the tool's entry in the runner's tool cache and is not read as a version. |
| `setup.tools[].source` | `biome` only, instead of `version` | The word `config`: the version is the one the repository declares, read from its Biome configuration. A `biome` entry has exactly one of `version` and `source`: neither, both together and any other `source` are refused. |
| `setup.tools[].libraries` | `bats` only, no | The helper libraries to install. Left out means none, and then the action needs no `HOME`. When present it names at least one. |
| `setup.tools[].libraries.bats-support` | no | An exact version. |
| `setup.tools[].libraries.bats-assert` | no | An exact version. Needs `bats-support`. |
| `setup.tools[].libraries.bats-file` | no | An exact version. Needs `bats-support`. |
| `setup.tools[].libraries.bats-mock` | no | An exact version. |
| `setup.tools[].name` | `download` only, yes | The tool's name: 1 to 63 lower-case letters, digits, dots, underscores and dashes, starting with a letter or a digit. It names the tool's entry in the runner's tool cache under a prefix of the action's own, so it never meets the entry of a runtime, Biome or BATS. A name appears once among the tools. |
| `setup.tools[].url` | `download` only, yes | Where the tool is downloaded from on a miss in the tool cache. An `https:` address with a host, no user or password, no whitespace, no control character (a NUL among them), no DEL and no backslash, at most 2048 characters. An `@` after the host, in a path or a query, is fine. |
| `setup.tools[].format` | `download` only, yes | `file` (the address serves the executable itself), `tar` (a tarball under gzip, xz, bzip2 or no compression: `.tar.gz`, `.tgz`, `.tar.xz`, `.tar.bz2` or `.tar`) or `zip`. A tarball is extracted with `tar xf`, which detects the compression. On Linux, GNU `tar` needs the `xz` or `bzip2` program for those two, which the hosted images have, and a runner without it fails the install with the installer's `extractFailed` line. No other compression is promised. |
| `setup.tools[].binary` | `download` only, yes | The executable's file name: one segment of at most 255 characters, with no `/` or `\`, not `.` or `..`, no control character (a NUL or a line break among them) and no DEL. |
| `setup.tools[].subdirectory` | `download` only, no | For a `tar` or a `zip`, the path inside the archive to the directory that holds the binary. Segments joined by `/`, at most 1024 characters, none empty (so no leading, trailing or doubled `/`), none `.` or `..`, and no `\`, control character or DEL in any. It is relative, with no drive prefix such as `C:`. These are the cases the installer drops or refuses, so the first segment of the plan's value is the installer's first segment. Refused for `file`. |
| `setup.tools[].sha256` | `download` only, no | The digest the downloaded file must hash to: 64 lower-case hex characters, with no algorithm in front. It is compared when the file is downloaded, before anything is cached, and the installer writes a record of it beside the entry. A hit under a digest counts only when that record holds it: an entry left with no digest, with another digest or from before the record existed is downloaded again, checked and installed over the entry, once, and a download that fails the check fails setup and leaves the old entry in place. A hit is not hashed again: the record is a note of what was checked when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it. Left out means no digest is compared, an entry under the name and version is used as it is, and the result says `verified: false`. |
| `setup.tools[].name` (for `build`) | `build` only, yes | The same name pattern as a `download`'s. It names the directory the tool is built into, under a prefix of the action's own, and appears once among the tools that have a name. |
| `setup.tools[].build` | `build` only, yes | The command that builds the tool. It is run exactly as an operation's command is, `bash --noprofile --norc -eo pipefail -c <build>`, so several steps are the lines of one script. Not empty, at most 65536 characters. |
| `setup.tools[].check` | `build` only, yes | The command that says the tree is usable: exit code 0 means it is. Not empty, at most 65536 characters. Name the tool's binary by `$SILK_TOOL_PREFIX`, because the runner image's own `PATH` may hold another copy of it. |
| `setup.tools[].path` | `build` only, no | Directories inside the tool's own directory that go on the `PATH` of the operations, in this order, at the tool's place in the list. At most 32, each once, each a relative path with the shape of a `download`'s `subdirectory` (segments joined by `/`, none empty, none `.` or `..`, no backslash, no control character, no drive prefix, at most 1024 characters). An entry names a subdirectory of the tool's own directory, never the directory itself: `.` is refused, so the tool must build into a subdirectory such as `bin`. A path that leaves the tool's directory and an absolute path are refused too. Left out means nothing is put on `PATH`. |
| `setup.tools[].env` | `build` only, no | Variables the operations get, an object of at most 64 names. A name is 1 to 255 characters, none of them `=` or a NUL. Each value is either `{ "path": "<relative path>" }`, which the action turns into that path inside the tool's own directory (the same shape as an entry of `path`, so it names a subdirectory and never the tool's own directory itself), or `{ "value": "<text>" }`, a literal of at most 4096 characters with no NUL. No name is `PATH` or `SILK_TOOL_PREFIX` in any case, no name is `__proto__`, and no two names differ only by case. An operation's own `env` wins over a variable named here, in any case. |
| `setup.tools[].timeoutSeconds` | `build` only, no | A whole number of at least 1. Seconds before the build's process tree is killed and setup fails, and, separately, before the check's is. Left out means no deadline, as for the install. |

Rules between the fields. The decoder refuses a plan that breaks one, before anything runs. The action prints the path of the part that broke the rule (`The plan is not valid at <path>.`) and never the decoder's message, so the messages quoted below are the decoder's own and are not in the log. Each rule says its path. The path is `setup` unless the rule says otherwise:

- An empty `setup` object is refused: it names nothing to set up. A `setup` that holds only `tools` is accepted. The published document states this rule too (`minProperties: 1`).
- `tools` must name at least one tool and at most 32. An empty list, a list of more than 32 entries and the old object form are refused at the path `setup.tools`, and the published document states the two length bounds too (`minItems: 1` and `maxItems: 32`). An entry that has no `kind`, or a `kind` the plan does not offer (`kcov`, for example), is refused at the path of the entry (`setup.tools.0`). A key an entry does not define is an unknown key, at the path of the key (`setup.tools.0."extra"`), and a key that belongs to the other kind is one too.
- `tools` names `biome` at most once and `bats` at most once. A list that repeats one is refused at the `kind` of the second entry of that kind (`setup.tools.<n>.kind`), with the decoder's message `tools names biome more than once` or `tools names bats more than once`. The published document states this rule only in words, in the description of `setup.tools`.
- A tool name appears once among the tools that have one, which are a `download` and a `build`. A list that repeats one is refused at the `name` of the second entry that has it (`setup.tools.<n>.name`), with the decoder's message `tool "<name>" appears more than once`, naming the first name that repeats when the list is read from the top. The published document states this rule only in words, in the description of `setup.tools`. A `download` named `biome` or `bats` is fine: a name is not a kind, and its cache name has a prefix.
- A `build`'s fields are refused at the path of the field, `setup.tools.<n>.<field>` (an `env` name's value at `setup.tools.<n>.env.<NAME>`, an entry of `path` at `setup.tools.<n>.path.<m>`), when they break their pattern or bound. A `path` entry or an `env` `{ "path": ... }` value that leaves the tool's directory (`../x`, an absolute path, a drive prefix, a backslash, an empty segment, a control character or `.`) is refused. An `env` that names `PATH` is refused with the decoder's message `env may not name PATH, in any case`, one that names `SILK_TOOL_PREFIX` with `env may not name SILK_TOOL_PREFIX, in any case: it is the action's own`, one that names `__proto__` with `env may not name __proto__` (a plain assignment of that name would drop the variable without a word), and two names that differ only by case with `env names "<a>" and "<b>", which differ only by case`. A `path` that lists one directory twice is refused. The published document states the bounds and patterns of each field, and says the two `env` name rules in words only.
- A `download`'s fields are refused at the path of the field, `setup.tools.<n>.<field>`, when they break their pattern or bound: an `http:` address or one with a user, a `binary` that is a path, a `subdirectory` that is absolute, has a drive prefix, has an empty, `.` or `..` segment (a leading, trailing or doubled `/` included, a `..` in the middle as well as at the start or end), or holds a control character, a DEL or a `\`, a `binary` or `subdirectory` over its length bound, a `format` that is not offered and a `sha256` in another form. The published document states the patterns and the length bound.
- A `download` with `format: "file"` and a `subdirectory` is refused at the path `setup.tools.<n>.subdirectory`, with the decoder's message `subdirectory needs format tar or zip`. The published document states this rule in words, in the description of the entry.
- A `bats` entry with `libraries` must name at least one library. Empty `libraries` are refused at the path `setup.tools.<n>.libraries` (`<n>` is the entry's position in the list), with the decoder's message `bats libraries names no library`, and the published document states this rule too (`minProperties: 1`). A library the plan does not offer is an unknown key, and so is a library name in another case, at the path `setup.tools.<n>.libraries."<name>"`.
- `bats-assert` and `bats-file` need `bats-support`. The path is `setup.tools.<n>.libraries`, and the decoder's message names the library: `bats-assert needs bats-support`.
- A `biome` entry must have major version 2 or later. The path is the entry, `setup.tools.<n>`, and the decoder's message names the version given and the floor: `biome 1.9.4 is not supported: Biome is supported from major version 2`. The rule is on the major number, so a pre-release of that major decodes. The decoder also tries the `source` form of an entry, so a second path, `setup.tools.<n>.version`, can be named beside it. A `biome` entry that names both `version` and `source`, or neither, is refused at the paths of the keys (`setup.tools.<n>.source` and `setup.tools.<n>.version` for both, the same two for an entry with only a `kind`).
- `install` needs `packageManager`.
- A `packageManager` named `npm` or `pnpm` needs `runtimes` to include `node`.
- A `packageManager` named `bun` needs `runtimes` to include `bun` at the same version.
- A `packageManager` named `pnpm` must have major version 12 or later, and one named `npm` major version 11 or later. The plan decodes no earlier major, and the message names the manager, the version given and the floor. The rule is on the major number: a pre-release of that major, such as `12.0.0-rc.1`, decodes, and whether the installer can use it is then up to the installer. The reason is the kit's: the installer that provisions these managers supports pnpm from 12 and npm from 11, there is no ceiling, and `layoutUnexpected` is all it would say for an older pnpm. `bun` has no floor here.
- A `packageManager` named `bun` takes no `integrity`. `bun` is the runtime, so nothing is installed for it and nothing can be checked, and an integrity there would be accepted and silently ignored. The plan is refused instead.

The published plan document states three of these rules and the rest only in words: that `setup` and the `libraries` of a `bats` entry each name at least one part (`minProperties: 1`), that `setup.tools` has 1 to 32 entries, and the patterns and bounds of each field of a `download`. The others, the floor included, are decoder rules only: the document cannot express a rule between fields, so a plan can validate against the document and still be refused here. The document says each rule it cannot state in words, in the description of the part it belongs to (`setup`, `setup.packageManager`, `setup.tools` and the `download` entry).

The setup phase runs after the checkout, when the plan has a `setup`. A plan with none logs the skipped line for Setup ("the plan has no setup section"), emits no `setup` phase, reads nothing more from the environment and has no `setup` in its result. The action owns the order of the components: runtimes, then the package manager, then the install, then the tools. Within the tools the plan's list is the order.

It first reads `RUNNER_ARCH`, with the `RUNNER_OS` it already read, and settles the host: `Linux` or `macOS` on `X64` or `ARM64`. Only a plan with a `setup` uses `RUNNER_ARCH`: a plan without one runs on a runner whose `RUNNER_ARCH` is missing, empty or unsupported. (The kit's tool installers read it, optionally, when the action starts, whatever the plan, and never fail on it.)

Before the first runtime is downloaded it settles the three things a plan can fail on with no download: the `HOME` the BATS libraries go under, when the plan names libraries, the Biome version of a `biome` entry of `{ "kind": "biome", "source": "config" }`, which it reads from the repository's own configuration, and the `RUNNER_TOOL_CACHE` a `build` tool is built under, when the plan has one. A plan that cannot be satisfied fails there with nothing finished, and when it would fail more than one, the checks fire in that order: `HOME`, then Biome, then the tool cache. Biome itself is still installed in its place in the order.

| Failure | Phase | Result | Job |
| --- | --- | --- | --- |
| `RUNNER_ARCH` unreadable, or an OS or architecture other than the four above | `setup: failure` | `setup` is `{ "runtimes": [] }`, every operation is `skipped` | fails with a message naming the value it could not use, or the variable it could not read |
| A runtime has no archive for the version or the host (a version below the minimum, a pre-release the publisher does not carry, a version that is not a valid semantic version, a host with no build at that version) | `setup: failure` | `setup` holds the runtimes that finished before it, every operation is `skipped` | fails before anything is downloaded, with a message that names the runtime, the version and the host, and says whether the version or the host is the problem |
| The download, the extraction or the write to the tool cache fails | `setup: failure` | as above | fails with a message that names the runtime, the version and the host and ends with the installer's own line for the failure (see below): its reason, which is `downloadFailed`, `extractFailed`, `cacheFailed` or `layoutUnexpected`, and what it concerned. The installer's two integrity reasons cannot be raised for a runtime, because no checksum is given for the download |
| The installed binary does not report the version asked for: it cannot be run, exits non-zero, is stopped by a signal, does not answer in 30 seconds, prints more than 1 KiB, prints something that is not the version in the shape its runtime prints, or prints another version | `setup: failure` | as above | fails with a message that says which. It names the version it reported only when that is an exact version, and otherwise says the reported version could not be read |
| The package manager cannot be installed: the installer fails (`downloadFailed`, `extractFailed`, `unsupportedPlatform`, `layoutUnexpected` or `cacheFailed`) or answers with the runner's own copy, which the action never accepts. A version that is not a valid package manager pin fails the same way, but the decoder's version rule is the pin parser's, so that one is an invariant of the action | `setup: failure` | `setup` lists every runtime, which finished first, and no `packageManager` | fails with a message that names the package manager and the version and ends with the installer's own line for the failure (see below) |
| A downloaded package does not match its integrity (`integrityMismatch`), or an integrity could not be settled or computed (`integrityUnverifiable`) | `setup: failure` | as above | fails with one of three messages, chosen from the installer's reason and the artifact it names: the downloaded package does not match the integrity the plan gave; a downloaded package does not match the integrity the registry published for it, which the plan did not give (pnpm 12's native binary); or the download could not be verified. Each ends with the installer's own line, which names the artifact, the address it was fetched from and, for a mismatch, the expected and the measured digest. Nothing is cached |
| A `bun` package manager and no `bun` runtime at the same version (the decoder refuses such a plan, so this is an invariant of the action) | `setup: failure` | as above | fails with a message that names the version it needed |
| An `install` and no package manager (the decoder refuses such a plan, so this is an invariant of the action) | `setup: failure` | `setup` lists the runtimes | fails with the message `an install needs a package manager` |
| The installed package manager does not report the version asked for (the same cases as a runtime's check, with the manager's output shape: one line, an exact version and nothing else) | `setup: failure` | as above | fails with a message that says which |
| The install command exits non-zero, is ended by a signal, or cannot be started (a workspace that is not there) | `setup: failure` | `setup` lists every runtime and the package manager, which finished first, and no `install` and no `tools` | fails with a message that holds the command (for example `pnpm install --frozen-lockfile`) and its exit code, or the signal, never the install's output. In `frozen` mode a missing or out-of-date lockfile is the manager's refusal, and its exit code is the failure |
| A `biome` tool is `{ "kind": "biome", "source": "config" }` and the version cannot be detected: the workspace has no configuration, the first one cannot be read (it is not a regular file, or reading it fails), it names no exact version, or it names a Biome older than 2 | `setup: failure` | `setup` is `{ "runtimes": [] }`: the version is read first, so nothing finished | fails with one of the four fixed messages under Installing the tools, before the first runtime is downloaded. Nothing is downloaded and nothing runs |
| A tool cannot be installed: the installer fails (`downloadFailed`, `extractFailed`, `cacheFailed` or `layoutUnexpected`; its two integrity reasons, `integrityMismatch` and `integrityUnverifiable`, can be raised only for a `download` that gave a `sha256`, because no other tool is checked against a digest) | `setup: failure` | `setup` holds everything that finished before it, the install included and each tool listed before it, and no entry for the tool that failed or for any after it | fails with the message `Cannot install <tool> <version> on <platform> <arch>: the installer failed (<line>).`, where `<tool>` is `biome`, `bats`, the name of a BATS library or the name of a `download`, and `<line>` is the installer's own line for the failure (see below), for example `downloadFailed: "https://example.test/biome" (HTTP 404)` |
| A `build` tool is in the plan and `RUNNER_TOOL_CACHE` is unset, empty or not an absolute path | `setup: failure` | `setup` is `{ "runtimes": [] }`: the check comes first, so nothing finished | fails with `Cannot build the plan's tools: RUNNER_TOOL_CACHE is not set to an absolute path, so there is nowhere to build them.`, before the first runtime is downloaded or anything runs. A plan with no `build` tool is not affected |
| A `build` tool's `build` command exits non-zero, is ended by a signal, runs past `timeoutSeconds` or cannot be started | `setup: failure` | `setup` holds everything that finished before it and each tool listed before it, and no entry for this tool or any after it; every operation is `skipped`. No later tool is started | fails with `Building <name> <version> failed: its build command <ending>.`, where `<ending>` is `exited with exit code <n>`, `was ended by the signal <SIGNAME>`, `did not finish within its timeoutSeconds of <n>` or `could not be run`. The tool leaves no completeness mark and its directory is removed |
| A `build` tool's `check` fails right after a build in this run (the same four endings) | `setup: failure` | as above | fails with `Checking <name> <version> failed: its check command <ending> after it was built.`. The tool leaves no completeness mark and its directory is removed |
| A `build` tool's directory, an earlier tree of it, or its completeness mark cannot be made, removed or written | `setup: failure` | as above | fails with `Cannot build <name> <version>: its directory could not be made.`, `Cannot build <name> <version>: an earlier tree of it could not be removed.` or `Cannot build <name> <version>: its completeness mark could not be written.` |
| A `build` tool is found on the runner, complete, and its `check` fails | none: the tree is built again | the entry says `origin: "build"` | one warning on the log, `Build tool <name> <version>: the tree on the runner failed its check (its check command <ending>), so it is deleted and built again.`. The tree and its mark are deleted whole before the build starts |
| A `build` tool is found on the runner, complete, and its `check` could not be started (no scratch directory, no `bash`) | `setup: failure` | as above | fails with `Checking <name> <version> failed: its check command could not be run.`. The tree and its mark are left as they were: a check that did not run says nothing about the tree |
| The installed `biome` or `bats` does not report the version asked for: it cannot be run, exits non-zero, is stopped by a signal, does not answer in 30 seconds, prints more than 1 KiB, prints something that is not the one line it prints (`Version: <version>` for Biome, with empty lines after it fine, and `Bats <version>` for BATS, with nothing after it), or prints another version | `setup: failure` | as above | fails with a message that says which. It names the version it reported only when that is an exact version, and otherwise says the reported version could not be read |
| The plan names BATS libraries and `HOME` is unset, empty or not an absolute path | `setup: failure` | `setup` is `{ "runtimes": [] }`: the check comes first, so nothing finished | fails with `Cannot install the BATS libraries: HOME is not an absolute path on this runner.`, before the first runtime is downloaded or anything runs, so the install never starts |
| A BATS library cannot be put in place: the installer cannot copy it to `<HOME>/.local/share/<name>` (the directories above it cannot be made, what is there cannot be replaced or the copy cannot be written), or `bats-mock`'s `load.bash` or `binstub` cannot be made | `setup: failure` | `setup` holds everything that finished before it, the install and Biome included, and no `bats`, though bats-core had been installed | for a placement the installer's sentence (`Cannot install <name> <version> on <host>: the installer failed (<line>).`) ending in the kit's `placeFailed` line, which names the target path under `HOME` and nothing the file system said; for the loader and `binstub` a fixed message that names the library and its version and says `it could not be made loadable`, and nothing from the file system |
| The cache cannot be restored (no cache service is reachable, the store's key cannot be worked out, the service answers badly, or the restore takes more than ten minutes) | none: the run goes on | `setup.install.cache` is `miss` | one warning on the log: `Dependency cache: could not restore the store`, the reason and, when the service gave one, its HTTP status, or a line saying the restore timed out. The install runs on whatever the store directory holds. Nothing is saved from that run |
| The store directory cannot be placed because `HOME` is not set | none: the run goes on | `setup.install.cache` is `miss` | one warning that the store directory cannot be placed. The install runs without a cache and nothing is saved |
| The state `post` saves from cannot be written | none: the run goes on | the restore's own outcome stands | one warning that the store may not be saved. The state is written after the restore and again after the install, and `post` saves only when the state it reads says the install finished, so a failure of the second write (alone or with the first) leaves the store unsaved. If only the first write fails, the second writes the whole state with the install finished, and `post` saves. The install runs |
| The cache cannot be saved (in `post`) | none: `post` never fails the job | the result is already published | one warning on the log (a save that takes more than ten minutes is abandoned with one that says it timed out), and the next run does not find the store |

A setup failure is the checkout's: the result is published before the job fails, and `run-finished` is sent. A message is fixed text, the names and versions the plan gave and the host. A host failure also carries the runner's own `RUNNER_OS` or `RUNNER_ARCH` text, or the name of the variable it could not read. A message about a failure of the installer ends with the installer's own one-line description of it (the kit's `show`): the reason; the address or path the failure concerned, quoted, a URL without its userinfo, query and fragment (a download's, an integrity failure's and an extraction's is the address the artifact was fetched from, never a temporary path; a cache failure's is the tool's name or, for a package manager, a path inside the tool-cache entry it was writing; a failure to place a library is the target path under `HOME`; a layout failure of an archive also names the binary and the subdirectory it looked for, or the file it required); the HTTP status of a download that failed; the expected and measured digests of an integrity failure. A line break, a workflow command and an invisible character in it are spelled out, so it is one visible line the runner reads no command in. It never carries a download body, what an extraction tool wrote to its error output, the installer's own `cause` or a command's output. After a successful setup the action publishes an interim result, as after every phase that is not the last.

### Installing a runtime

The runtimes are installed one at a time, in plan order, and the first failure ends the phase. Each one goes through the same steps:

1. The action works out where the runtime comes from, from its name, its exact version and the host. Node comes from `nodejs.org/dist` (a `.tar.gz`), Bun and Deno from their GitHub releases (a `.zip`). The kit's `@effected/runtimes/distribution` holds the table. Node is covered from `16.0.0`, Bun and Deno from `1.0.0`. A pre-release is refused, except the alpha builds of Node that `nodejs.org/dist` publishes. On macOS x64, Node is covered up to the `26.x` releases.
2. The runner's tool cache comes first. It is the directory `RUNNER_TOOL_CACHE` names, laid out as `<runtime>/<version>/<arch>`, which is the layout the runner image and `setup-node` write, so a runtime that is already on the runner is a hit. A hit counts only when the runtime's executable is a regular file inside that entry. An entry without it is treated as a miss and installed again.
3. On a miss the archive is downloaded and unpacked with the runner's `tar` (Node) or `unzip` (Bun and Deno) into a staging directory under the tool cache, and moved into place once the executable is there. A failed or cancelled install leaves no cache entry.
4. The action runs the executable by its absolute path with `--version`, in an environment with the action's inputs, saved state, credentials and the runner's command files removed, and compares the answer with the version the plan asked for. `node` prints `v<version>`, `bun` prints `<version>` and `deno` prints `deno <version> (...)` on its first line. The action reads at most 1 KiB, waits at most 30 seconds, and then stops the process: its process group is sent `SIGTERM` and, 2 seconds later, `SIGKILL`, so a binary that ignores `SIGTERM` is stopped too. It stops it the same way when the output passes the limit. Whatever the cache or the network handed over, a binary that does not say it is that version is not put on `PATH`.

A tool-cache entry for a runtime that reports another version is not removed, repaired or replaced. The setup phase fails, and so does every later run on that tool cache that finds the entry, until it is deleted. A hosted runner starts each job with a fresh tool cache apart from the entries its image carries, so this concerns a runner whose tool cache persists, such as a self-hosted one.

The directories go on a command's `PATH` in plan order, so the first runtime's directory is first.

Runtime downloads are not checksum-verified. The version a binary reports is the only check on what came down, and it is not a defence against a hostile download. A later plan version may carry a checksum.

### Installing a package manager

The package manager is installed after the runtimes, and only when the plan names one.

- **`npm` and `pnpm`** are installed by the kit's `PackageManagerInstaller` into the runner's tool cache, laid out as `<name>/<version>/<arch>`. The action never uses the runner's own copy of `npm`: the plan's `node` is installed in this run, and the runner's `npm` may not be the one that would run once that `node` is first on `PATH`. The kit downloads the tarball from the npm registry (`pnpm` 12 and later also downloads its native binary and checks it against the registry) and writes executable shims into a `.bin` directory in the cache entry. That directory is what goes first on a command's `PATH`. Installing it runs no `node`, but the shims need one when they run, which the runtimes provide.
- **`integrity`** is optional. When the plan gives one, the kit checks the package it downloads against it and fails with `integrityMismatch` if it differs, caching nothing. For `pnpm` 12 and later that covers the package the plan names, and the native binary is checked against the registry's own record. When the plan gives none, the version alone pins the download, nothing is checked and the result says `verified: false`. No warning is printed: a pin with no integrity is the normal case, since pnpm 12 writes none by default. A package manager already in the tool cache is a hit for a plan with an integrity only when the entry holds a record of it. An install that checks an integrity writes that record beside the entry, and the kit downloads again when the plan gave an integrity and the entry has no matching record, so an entry an older build or the runner image put there is replaced and not trusted. The record is a note of what was verified when the entry was installed, not a re-hash: anything that can write the runner's tool cache can forge it, and the version check below is the one check on what a cache hands over. A bot gets the value from the repository's own `packageManager` field: the text after the `+` in `pnpm@12.10.1+sha512.<hex>`.
- **`bun`** is both a runtime and a package manager, so nothing is installed for it. The plan must set up the `bun` runtime at the same version, and the runtime's directory is already on `PATH`.
- After the install the action runs the manager's executable by its absolute path with `--version`, in the runner's temp directory (never the plan's repository), under the same limits as a runtime's check (the action's inputs, state, credentials and runner command files removed, 1 KiB, 30 seconds, `SIGTERM` then `SIGKILL`) and with the runtimes' directories in front of its `PATH`. It must print one line holding exactly the version asked for. `bun` is not run again: its runtime was checked. An entry that reports another version is not removed either, but a package manager's entry is found again only in some cases: a plan that gives an integrity the entry has no record of downloads it again and replaces it, while a plan with no integrity, or with an integrity the entry's record holds, takes the entry as it is and fails the same way.

`result.setup.packageManager` carries the name, the version, the `integrity` the plan gave (echoed as given: it says what was asked for) and `verified`, which says whether anything was checked against it. `verified` is `true` only when the plan gave an integrity and the kit reports that this answer was checked against it: a fresh download that hashed to it, or a tool-cache entry whose record held it. It is `false` when the plan gave no integrity, and for `bun`, which is the runtime and installs nothing. pnpm 12's native binary never moves it: that binary is always checked against the registry's own record, which is not a digest the plan supplied. The caveat above applies: `verified: true` on a cache hit means the record said so, not that the files were hashed again. It is written only when the package manager finished.

### Installing the dependencies

The install runs after the package manager, and only when the plan names one. The action owns the command: the plan chooses a `mode` and `ignoreScripts`, and the words come from this table.

| Manager | `frozen` | `update` |
| --- | --- | --- |
| `npm` | `npm ci` | `npm install` |
| `pnpm` | `pnpm install --frozen-lockfile` | `pnpm install --no-frozen-lockfile` |
| `bun` | `bun install --frozen-lockfile` | `bun install` |

`--ignore-scripts` is added when `ignoreScripts` is `true`.

- The command runs in the workspace root as an argument vector, with no shell. The action logs it before it runs, in the `Setup` group, as `$ pnpm install --frozen-lockfile`.
- The first word is resolved to the package manager the setup phase installed, by absolute path: the manager's own directory for `npm` and `pnpm`, the installed `bun` runtime's directory for `bun`. A `pnpm` that the checked-out repository or the runner puts on `PATH` is never the one that runs.
- The installed `pnpm` also stays in charge of its own install. pnpm 12 reads the project's `packageManager` field and `devEngines.packageManager`, and when they name another version it may download that version and hand the command to it (it does for a `packageManager` field and for `devEngines` with `onFail: "download"`). For a pnpm install the action sets `pnpm_config_pm_on_fail=error` and its uppercase spelling `PNPM_CONFIG_PM_ON_FAIL=error` (pnpm reads both, and the uppercase one wins), whatever the action's own environment held, so a workflow's `env:` cannot undo it, and a project's `.npmrc` or `pnpm-workspace.yaml` does not either. pnpm 12.10.1 refuses instead: the install fails with `ERR_PNPM_BAD_PM_VERSION`, nothing is downloaded, and the failure is the setup phase's. A project whose pin agrees with the plan, or that has none, installs as before. `npm` and `bun` do not hand a command to another version, so the setting is for `pnpm` alone. It covers the install only: a plan's own commands run `pnpm` in the repository's context, and pnpm's version switching applies to them.
- The action does no lockfile check of its own. In `frozen` mode the package manager refuses a missing or out-of-date lockfile, and its exit code is the failure.
- The install is the repository's own code, trusted as a command is: its lifecycle scripts run unless the plan says `ignoreScripts`. Its output goes to the log unchanged, as a command's does, and nothing is sandboxed. The action reads none of it, and none of it goes to the bot.
- Its environment is a command's: the action's inputs, state and credentials removed, throwaway runner command files in place of the action's own, and the setup phase's directories in front of `PATH`. That is hygiene, not a boundary. The action adds `NPM_CONFIG_UPDATE_NOTIFIER=false`, `NPM_CONFIG_FUND=false` and `HUSKY=0`, and for `pnpm` the setting above, in both spellings.
- It has no time limit of its own: the plan has no field for one. A cancelled run stops it: its process group is sent `SIGTERM` and, 5 seconds later, `SIGKILL`.

`result.setup.install` carries `mode`, `ignoreScripts` and `cache`. It is written only when the install ran and succeeded. `cache` says how the install's cache was restored: `exact`, `partial`, `miss`, or `off` when the plan has no `cache`. A restore that failed is a `miss`.

### Installing the tools

The tools are installed after the install, or after the package manager when the plan has no install, so a tool is never on the `PATH` of the install itself. They are set up one at a time in the order of the plan's `tools` list, and a tool listed first has its directory first on `PATH`. A tool failing ends the phase, and the report keeps everything that finished before it. This build has four kinds of tool, `biome`, `bats`, `download` and `build`. A `download` is not run to check anything: see its section below. A `build` is built by the plan's own commands: see its section below. A plan that lists a `bats` before a `biome` gets them in that order, and nothing else changes: the checks of the next paragraph still come first.

**Biome** is one executable per host from Biome's GitHub releases, `biome-<linux|darwin>-<x64|arm64>` under the release tag `@biomejs/biome@<version>`. It goes through the same steps as a runtime:

1. The runner's tool cache comes first, under the name `biome`, at the plan's version. A hit counts only when the entry holds the `biome` file. An entry without it is installed again.
2. On a miss the file is downloaded, made executable and cached under the name `biome`. No checksum is given for the download.
3. The action runs `biome --version` by its absolute path in the runner's temp directory, under the same limits as a runtime's check (the action's inputs, state, credentials and runner command files removed, 1 KiB, 30 seconds, `SIGTERM` then `SIGKILL`). It must print the line `Version: <version>`, naming exactly the version asked for. Biome prints the line and then a blank line (the bytes seen on the Linux and macOS runners are `Version: 2.6.9`, a newline and another newline), so empty lines after it are accepted. Any other text before or after it is refused. Only then is the directory put on `PATH`, after the runtimes' and in the list's order among the tools.

A tool-cache entry whose `biome` reports another version is not removed or repaired: the setup phase fails, and so does every later run that finds the entry, until it is deleted.

For a `biome` entry of `{ "kind": "biome", "source": "config" }` the version is read at the start of the setup phase, after the `HOME` check for BATS libraries (that check is first whatever the order of the list) and before the first runtime is downloaded. A plan with no usable configuration therefore fails before anything is downloaded or run, and the version is the one the checked-out commit declares, not one a lifecycle script of the install has rewritten. Biome is still installed in its place in the list, after the install, at that version, as above. The action looks for `biome.jsonc` and then `biome.json` at the workspace root, and only there. The first one that exists is the one used, even when it then cannot be read: a `biome.jsonc` that fails never falls through to `biome.json`. Only a regular file is read, and a link to one is followed: a FIFO, a device, a socket or a directory (a link can point at one, and git can store a link) is refused as "could not be read" without being opened, because opening or reading one can block in a way the action cannot interrupt. The file is read through a limit of 1 MiB (1,048,576 bytes), and a larger file is refused without being parsed. It is parsed as JSONC, so comments and a trailing comma are fine. The version is the part between `schemas/` and `/schema.json` in the file's top-level `$schema` string (`https://biomejs.dev/schemas/2.3.14/schema.json`, or the same path on a mirror). A `$schema` that is only in a comment, only in a nested object, or not a string is not read. The version must be an exact version of major version 2 or later and at most 64 characters, because the file may be a stranger's and the version reaches the log, the result and the download address. A pre-release such as `2.4.0-beta.1` is accepted.

The file belongs to the repository under test, and on a pull request from a fork to a stranger. Nothing from it reaches the log, the result, an event or a download address except a version of the exact shape. Every failure is fixed text. `<file>` is `biome.jsonc` or `biome.json`, never a path:

| Failure | Message |
| --- | --- |
| Neither file exists | `Cannot detect the Biome version: the workspace has no biome.jsonc or biome.json. Name the version in the plan.` |
| The file cannot be read, is not a regular file, is larger than 1 MiB, or is not valid JSONC | `Cannot detect the Biome version: <file> could not be read. Name the version in the plan.` |
| There is no usable `$schema`: it is absent, not a string, holds no `schemas/<version>/schema.json`, or the version is not exact or is longer than 64 characters | `Cannot detect the Biome version: <file> names no exact version in its $schema. Name the version in the plan.` |
| The version has a major below 2 | `Cannot detect the Biome version: <file> names a Biome older than 2, which is not supported.` |

`result.setup.tools` is a list in the plan's order of the tools that finished, each with its `kind`. A `biome` entry carries the `version` and its `source`: `plan` for a version the plan named, and `config` for one detected from the repository. It is written only when Biome finished. It is a report and not a plan's entry: it holds `version` and `source` together, which a plan refuses (a plan names exactly one of them), so a result's entry cannot be sent back as a plan's. `result.setup.tools` is absent when the plan named no tool or none finished, and it is never an empty list.

**BATS** is bats-core and the helper libraries the plan names. Nothing is detected: every version is the plan's. bats-core and each library are source tarballs from GitHub, one per version, and go through the same steps as a runtime, each under its own name in the tool cache:

1. When the plan names libraries, `HOME` is read from the action's own environment and must be an absolute path. The libraries go under `<HOME>/.local/share`. `bats_load_library` searches the directories `BATS_LIB_PATH` names, and finds the libraries there only because the action gives the commands that variable (below): a later step of the workflow, or an operation that sets its own `BATS_LIB_PATH`, finds them only if it names that directory too. An unset, empty or relative `HOME` fails setup before anything is downloaded or run, because the phase checks it first, before the first runtime. A plan that names no library never reads `HOME`.
2. bats-core comes from `https://github.com/bats-core/bats-core/archive/refs/tags/v<version>.tar.gz`, cached under the name `bats`. The tarball's directory `bats-core-<version>` is the cache entry, so `libexec` stays next to `bin`, and its `bin` directory is the one that goes on `PATH`. A hit counts only when the entry holds `bin/bats`.
3. The action runs `bats --version` by its absolute path in the runner's temp directory, under the same limits as a runtime's check. `PATH` is kept, because `bin/bats` starts with `#!/usr/bin/env bash`. It must print the one line `Bats <version>`, naming exactly the version asked for. Only then are the libraries installed, and a wrong version downloads no library.
4. Each library the plan names is installed in the order `bats-support`, `bats-assert`, `bats-file`, `bats-mock`, from `https://github.com/<owner>/<name>/archive/refs/tags/v<version>.tar.gz`. The owner is `bats-core`, except for `bats-mock`, which is `jasonkarns`. It is cached under the library's own name. The cache entry is the tarball's directory `<name>-<version>`, and a hit counts only when the entry holds `load.bash` (`stub.bash` for `bats-mock`). A library ships no executable, so the installer is asked to require that file, not to make a binary: it checks the file on a hit and after an install, makes nothing executable, and a release without it fails as a layout failure (`layoutUnexpected`, naming the required file) with nothing cached.
5. The installer's `place` puts a copy of the cache entry at `<HOME>/.local/share/<name>`: the directories above it are made, the copy is made beside it in a directory named `.place-<name>-<suffix>`, whatever is at the target (a link included) is moved aside to another such name and the copy is renamed in. A library is never merged over what a previous install or the runner left, so a file the new version no longer has is gone. A link there is moved as a link, and what it pointed at is not touched. Every file keeps its mode. The other entries under `.local/share` are not touched. What a failure and an interruption leave:
   - A copy that fails leaves the target as it was, and its own copy is removed when it can be. If the rename that puts the new copy in fails, the old target is renamed back; if that fails too, the old target stays under its `.place-<name>-<suffix>` name beside the target.
   - Only the copy into the staging directory can be interrupted, and it leaves the target as it was. From the look at the target to the end of the second rename (and the rename back) the swap runs to its end, so an interruption cannot stop it partway. A process that is killed between the two renames can: it leaves no target, the old copy under its `.place-<name>-<suffix>` name and the new one under another such name, and the next successful placement of the same library puts the new one in and removes both leftovers.
   - A placement that succeeds then removes every leftover `.place-<name>-<suffix>` name for its own target (the old target it moved aside, and what an earlier failed or killed placement left). A placement that fails sweeps nothing, so it can never delete the one old copy a failed rename back stranded. The sweep matches that exact shape only: another library's names (`.place-bats-mock-…` beside `bats-assert`) and any other name under `.local/share` are left alone, and a leftover it could not remove is removed by the next successful placement of the same library.
   - Two placements to one target at the same time are not supported: each could sweep the other's staging directory. The action places each library once, one after the other in the order above, so it never does so itself. A second job that places the same library on the same machine at the same time (a self-hosted runner that is not isolated) is the case the kit does not cover.
6. `bats-mock` ships no `load.bash`, and `bats_load_library` needs one. When the copy has none, the action writes one that holds exactly `source "$(dirname "${BASH_SOURCE[0]}")/stub.bash"` and a newline. A `load.bash` the release ships is kept. `binstub`, which a stub runs and which the release does not ship executable, is made executable in the copy. These two are the only changes the action makes to a copy.

The commands receive two variables, under an operation's own `env`: `BATS_PATH`, the `bats` executable (`<bin directory>/bats`), always, and `BATS_LIB_PATH`, `<HOME>/.local/share`, only when at least one library was installed. An operation that sets either one in its own `env` gets its own value, and the match ignores case, so `bats_lib_path` replaces setup's `BATS_LIB_PATH`. Setup writes neither `GITHUB_PATH` nor `GITHUB_ENV`.

A tool-cache entry whose `bats` reports another version, or cannot run, fails the setup phase and is not repaired, as for Biome. The libraries are copied into the runner's real `HOME`, not into a directory of the action's own, and they stay there after the job.

A `bats` entry of `result.setup.tools` carries the `version` and `libraries`, an object with the name and version of each library that was installed (`{}` when the plan named none). It is written only when everything BATS finished, so a library that fails leaves no `bats` in the report, though bats-core had been installed.

**Download** is a tool the plan describes. The action hands the plan's `name`, `version`, `url`, `format` and `binary`, and the `subdirectory` and `sha256` when they are given, to the runner's tool installer. It learns nothing else about the tool, and no tool's name is built into it. It has no `check`, no `env` and no cache of its own.

1. The runner's tool cache comes first, under the name `silk-tool-<name>` at the plan's `version`, whether or not the plan gave a digest. The prefix keeps a download named `node`, `biome` or `bats` from finding the entry of the runtime, Biome or BATS, which are cached under their plain names. A hit counts only when the entry holds the `binary` as a regular file. An entry without it is installed again. With a `sha256`, a hit also needs the record the installer wrote beside the entry (`.effected-integrity.json`, at the entry's root) to hold the digest. An entry with no record, with another digest's or left by a release before the record existed is not a hit: the tool is downloaded again, checked and installed over the entry, once. A hit downloads nothing and hashes nothing.
2. On a miss the installer downloads the `url`. A `file` is the executable itself: it is made executable and cached. A `tar` is a tarball under gzip, xz, bzip2 or no compression, extracted with `tar xf`, which detects the compression, and a `zip` is a zip archive, and either is unpacked into the tool cache. On Linux, GNU `tar` runs the `xz` or `bzip2` program for those two, which the hosted images have, and a runner without it fails the install with the installer's `extractFailed` line. No other compression is promised. When the plan gave a `sha256`, the downloaded file must hash to it before anything is cached, and a mismatch fails the phase, caches nothing and leaves an entry that was there in place. The installer then writes the record of the digest beside the new entry. Without a `sha256`, nothing is compared.
3. For an archive, the first segment of `subdirectory` is the archive's wrapper directory, and the wrapper's contents are what is cached. `actionlint_1.7.9/bin` caches the contents of `actionlint_1.7.9` and puts the cached `bin` on `PATH`. `actionlint_1.7.9` alone puts the cached directory itself on it. Left out, the archive has no wrapper and the binary is at its top. The binary must be a regular file in that directory, or the installer fails with `layoutUnexpected` and caches nothing.
4. The directory that holds the binary goes on `PATH` where the list puts it, after the directories of the tools listed before it.

Nothing is run, so no version is checked. The action cannot know what an arbitrary tool prints. What stands between the download and the `PATH` is that the binary is a regular file in the entry, and, on a download, the `sha256` when the plan gave one. With a digest, a hit counts only when the entry's record holds it, so an entry an earlier job left for the same name and version with no digest or with another digest is downloaded again, checked and installed over, and `verified` is `true`. Without a digest, an entry under that name and version is used as it is and `verified` is `false`. A hit is not hashed again: the record is a note of what was checked when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it. The record's file name, `.effected-integrity.json`, belongs to the installer. A `binary` that names it at the entry's root fails with the installer's `layoutUnexpected` line before anything is downloaded, which reaches the plan as the ordinary sentence below. The plan has no pattern for it. Apart from that replacement, a tool-cache entry is not repaired, as for the other tools. A failure is the one sentence the installer failures share, with the plan's `name` and `version`: `Cannot install actionlint 1.7.9 on linux x64: the installer failed (<line>).` The `<line>` is the installer's own, which prints the address with its user, query and fragment removed. No other message of the action holds the address or the digest the plan gave, except an integrity failure's line, which holds the digests.

A `download` entry of `result.setup.tools` carries the `name`, the `version` and `verified`. It is written when the tool finished. `verified` is the installer's answer and nothing else: `true` only when the plan gave a `sha256` and the answer was checked against it (a fresh download that hashed to it, or a tool-cache entry whose record holds it), `false` when the plan gave none. The caveat above applies: `verified: true` on a hit means the record said so, not that the files were hashed again. No other kind of tool has the field. The address, the digest and the binary are not in the result.

**Build** is a tool the plan builds with its own commands. The action learns nothing about the tool and no tool's name is built into it: the plan supplies `build`, `check`, and the directories (`path`) and variables (`env`) its operations get. The tool is built on every run that does not already find it on the runner, and what is found there is only what the runner's own tool cache kept from an earlier run. Restoring a built tree from the action's own cache is later work. The result says `cache: "off"` today.

1. The tool is one tree, its prefix: `<RUNNER_TOOL_CACHE>/silk-build/<name>/<version>/<arch>`, with the completeness mark `<arch>.complete` beside it (`<arch>` in Node's spelling, `x64` or `arm64`). The layout and the mark are the action's own, modelled on the convention `@actions/tool-cache` uses; the installer the action runs on writes no such mark and reads none. The root is the first path segment `silk-build`, which no `download`, runtime, package manager, Biome or BATS entry can have as a tool name, so the kinds never meet. The path is the same on every run of a runner image, because a tree that is compiled against its own install prefix must be found where it was built.
2. A prefix that is a real directory (a link is not one) with its mark beside it as a regular file is complete. Its `check` runs, and when it passes the tree is used as it is: nothing is built and the entry says `origin: "runner"`. When the `check` fails, the tree and its mark are deleted whole, with one warning, and the build runs.
3. A prefix with no mark, or a mark with no real directory, is never checked and never used: it is removed before anything is built, so no file of an earlier, failed or cancelled build survives into the new tree.
4. Otherwise the prefix is made empty, `build` runs, then `check` runs, and only then is the mark written. The mark therefore means "a build of this tree finished and its `check` passed in this run". A failed, timed-out, killed or interrupted build leaves no mark and the prefix is removed (best effort: what it leaves is unmarked, so the next run removes it before it builds anyway). The entry says `origin: "build"`.
5. The directories of `path` go on the `PATH` of the operations in front of it, at the tool's place in the list, each joined to the prefix. Each `env` value of `{ "path": ... }` is that path joined to the prefix, and one of `{ "value": ... }` is used as it is. The variables go under an operation's own `env`: an operation that sets the same name, in any case, gets its own value only, as for BATS. A later tool in the list wins over an earlier one for the same variable.

Two limits, as facts. Two jobs that share one persisted tool cache and build the same name, version and architecture at once are not supported: the second removes the first's unfinished prefix, and both then build into one path. A hosted runner's tool cache is the job's own. A tree found on the runner is found by name, version and architecture alone, so a plan that changes `build` under the same `version` uses the old tree on a runner whose tool cache persists: a changed `build` gets a new `version`.

`build` and `check` are the plan's own commands, trusted as an operation's command is, and run exactly as one is: `bash --noprofile --norc -eo pipefail -c <command>`, with output inherited and never read, nothing filtered and nothing sandboxed. They run in the action's own environment (its inputs, state and credentials removed, as for an operation) with throwaway runner files of their own, so what they write to `GITHUB_PATH`, `GITHUB_ENV`, `GITHUB_OUTPUT` and `GITHUB_STATE` goes to files nobody reads, and the job's own step summary and attestation files are shared as an operation's are. On top of that they get the tool's `path` directories in front of `PATH`, the tool's `env`, and `SILK_TOOL_PREFIX`, the prefix, which is the one variable they get that an operation does not. What they are not given is what the rest of setup installed: no runtime, package manager or other tool is on their `PATH`, and none of the store or BATS variables is set. Each runs in an empty scratch directory under the runner's temp directory, not in the workspace, which is removed when it ends. That is hygiene and reproducibility, so that a build does not depend on what the plan's other tools happened to leave. It is not a boundary: the commands share the runner's user, file system and network and can do whatever an operation can.

The `check` names the tool's binary by `$SILK_TOOL_PREFIX` (for example `"$SILK_TOOL_PREFIX/bin/<tool>" --version`) and not by name. The runner image's own `PATH` after the tool's directories may hold another copy of the same tool, and a `check` that ran `<tool> --version` could pass on that copy while the tree it was meant to prove is broken.

A `build` entry of `result.setup.tools` carries `name`, `version`, `origin` and `cache`. `origin` is `runner` (found complete on the runner, check passed), `cache` (restored from a cache, which this build never says) or `build` (built in this run). `cache` is `hit`, `miss` or `off`, and is `off` today. It carries no `verified`: the plan gave no digest to check. It is written when the tool finished. The headline names it as `<name> <version> (built)`, `(found on the runner)` or `(restored)`.

A failure message is fixed text, the tool's name and version, and the exit code, the signal or the word `timeoutSeconds`. It never holds the commands' output or a path the plan chose. The prefix, which is the runner's own path, is printed in one `Info` line per tool saying which way it went.

## Cache

`cache` names the namespaces the dependency install's cache is saved under and restored from. It belongs to the install, so it needs `setup.install`.

```json
{
  "cache": { "write": "deps", "read": ["deps", "main"] }
}
```

| Field | Required | Rule |
| --- | --- | --- |
| `cache.write` | no | The namespace to save under. Absent means nothing is saved. |
| `cache.read` | yes | The namespaces to restore from, in order. Possibly empty, at most 8, each once. |

A namespace matches `^[a-z0-9][a-z0-9._]{0,62}$`: lower-case letters, digits, dots and underscores, from 1 to 63 characters, starting with a letter or digit.

Rules between the fields. The decoder refuses a plan that breaks one:

- A `cache` needs `setup.install`. The decode failure names the path `cache`.
- A `cache` that can do nothing is refused: no `write` and an empty `read`. The decode failure names the path `cache`.

### What is cached

The package manager's own store, and nothing else. `node_modules` is never cached. The store is the directory the manager keeps downloaded packages in:

| Manager | Linux | macOS |
| --- | --- | --- |
| `pnpm` | `~/.local/share/pnpm/store` | `~/Library/pnpm/store` |
| `npm` | `~/.npm` | `~/.npm` |
| `bun` | `~/.bun/install/cache` | `~/.bun/install/cache` |

`~` is the runner's `HOME`. The action does not trust the manager to pick that directory. It tells the install where the store is, in every spelling the manager reads (`pnpm_config_store_dir` and `PNPM_CONFIG_STORE_DIR`, `npm_config_cache` and `NPM_CONFIG_CACHE`, `BUN_INSTALL_CACHE_DIR`), so the directory that is cached is the directory the install wrote, even when the runner sets `XDG_DATA_HOME` or the repository's own configuration names another store. A plan's commands are given the same variables, under an operation's own `env`: an operation that names the store variable in either spelling (in any case) replaces both of setup's, so it never meets a spelling of setup's beside its own. Without them a `pnpm add` in a command would open the store the repository's own configuration names, a second one, and the packages it adds would never reach the cache. A plan with no `cache`, or a run that could not place the store because `HOME` is not set, passes no store variables to the install or to a command.

The macOS values were checked on 2026-12-09 against `pnpm` 12.10.1, `npm` 11.19.1 and `bun` 1.4.5 in a clean environment, and with `XDG_DATA_HOME` set, which moves the `pnpm` store. The Linux values are the kit's table and the managers' documentation, and were not run here. `pnpm` adds a `v11` directory under its store, which is inside what is cached.

When `HOME` is not set, the store cannot be placed. The action logs one warning, restores nothing, and the install runs without a cache. Nothing is saved.

### What identifies a store

A store is identified by the namespace, the operating system, the CPU architecture and the package manager's name and version. No lockfile and no branch identify one. A store only gains what the installs need: a newer lockfile adds packages and never takes the old ones away. So the newest store of an identity is the best place to start, and it is saved again once it has grown. A new package manager version is a new store, and so a new start.

The cost of that design is plain. Within one package manager version nothing is pruned: the newest store holds everything the older ones held, so it never sheds a package it no longer needs. Every lockfile change adds one more entry under the namespace, and this action deletes none of them. The repository's cache budget (10 GB for GitHub Actions) and its eviction of the least recently used entries do the pruning.

The key is `<namespace>-store-<platform>-<arch>-<manager>@<version>-<generation>`, for example `deps-store-linux-x64-pnpm@12.10.1-8d3d8993e3226943`. The key's separator is `-`, so a segment that can hold one is written with the kit's `CacheKey.encodeSegment`: `-` becomes `%2D` (and `%`, `,` and line breaks are encoded too, one to one, so two values never share a spelling). A restore key is a prefix match, and this keeps the rung for `12.10.1` from matching the store of `12.10.1-beta.1`, whose key says `12.10.1%2Dbeta.1`. Segment by segment:

| Segment | Encoded | Why |
| --- | --- | --- |
| namespace | yes | Its pattern has no `-`, `%` or `,`, so the encoding changes nothing today. It keeps a looser pattern from breaking the prefix rule. |
| `store` | no | A literal. |
| platform, architecture | no | Closed sets of letters and digits (`linux`, `darwin`, `x64`, `arm64`). |
| manager and version | yes | A pre-release version holds a `-`. `pnpm@12.10.1` has nothing to encode, so the common key stays readable. |
| generation | no | Hex digits, or `nolock`. |

The generation is there because of the cache service, not because of the store. The service cannot overwrite an entry, so a store that grew needs a new entry to be saved into. The generation is the first 16 hex characters of the hash of the manager's lockfile in the workspace (`pnpm-lock.yaml`, `package-lock.json` or `npm-shrinkwrap.json`, `bun.lock` or `bun.lockb`), the same hash `hashFiles` computes in a workflow, or `nolock` when there is none. A service that can overwrite would drop it. A plan with no lockfile therefore saves once and never again after an exact hit, which is accepted.

A restore asks for the exact key first, then for the newest entry of each namespace in turn: the `write` namespace, then the `read` namespaces in order, each once. `exact` is the kit's own word that the cache service named the exact key. `partial` means any other hit: another store of the identity was restored, or the service did not say which entry it restored (the log line then says so and prints no key). `miss` means nothing was restored. The install then starts from whatever the store directory already holds, which on a fresh runner is nothing.

### When it is saved

The restore happens in the setup phase, before the install. The save happens in `post`, after the job's last step, from the state the setup phase recorded. A store is saved only when all of these hold:

- the plan's `cache` has a `write` namespace;
- the install finished;
- the restore was not an exact hit, because an exact hit has nothing to add;
- the store directory is not empty.

A skipped save logs why. A save that went through says which of two things happened, in two different lines. `Dependency cache: wrote the store under <key>` means this run uploaded the entry. `Dependency cache: not written, an entry already exists under <key>` means the key was already taken (another job wrote it first): the service refuses a key it already holds, and the kit answers `exists`. Both are a success. A plan with no `write` namespace records nothing for `post` to save and logs only at debug level.

### A cache failure never fails the run

The cache is an optimisation. A restore that fails is logged as one warning and counts as a miss, and the install runs. A save that fails is logged as one warning and the job's verdict is unchanged. The warning carries a reason (`misconfigured`, `unreachable`, `refused`, `archiveFailed`, `transferFailed`, `timedOut`, or `lockfile` when the lockfile could not be read) and the HTTP status when the service gave one. It carries nothing else the service said.

A restore that did not complete saves nothing later. Whatever the reason, it leaves no state for `post`, because an extraction cut off partway can leave a half-restored store, and the entry saved from it could never be replaced. The install runs on top of what is there. `pnpm` and `npm` check what they read from their own stores; this build makes no claim for `bun`.

A restore and a save are each given ten minutes, as the kit's own `timeout` for the whole call. Past it the kit fails the call with `timedOut`, interrupts the work, and kills a `tar` that is still running five seconds after asking it to stop, so the call returns shortly after the ten minutes. A `tar` that ignores `SIGTERM` is killed too. The failure is one warning that says the restore or the save timed out. A restore that times out counts as a miss, leaves no state, and the install runs. A save that times out leaves the job's verdict unchanged.

Under the ten minutes, the kit's own limits stand. A request to the cache service that gets no answer is given up on after 30 seconds and retried, and the last attempt fails `unreachable`. A transfer of the archive that makes no progress for one minute is given up on, retried, and fails `transferFailed`. A slow transfer that keeps moving is never cut off by either, so the ten minutes is what ends it. The ten minutes bounds the call to the service and the `tar`. It does not bound the work before it: hashing the lockfile that names the key is local file reading and runs outside it.

The store directory is handed to the kit as a literal path (`ActionCache.literalPath`). The kit reads every path as a glob, an absolute one too, so a home directory with a character such as `[` or `*` in it would match something else, or nothing, and the store would not be cached. Both the restore and the save get the same escaped path, because the entry's version is a digest of the path list.

The cache service is reachable only from a `uses:` step. Under a `run:` step, or with a runner that has no service, the reason is `misconfigured` and the warning says so. A transport failure is retried by the kit before it is given up on, which can take tens of seconds a call.

`post` saves only a state of the shape `main` writes. A plan's command shares the log with the action and its output is unfiltered, so it can print `::save-state` or find the step's state file and replace the recorded state. So `post` accepts a state only when it holds exactly one path, that path is the package manager's store directory for this runner's `HOME`, and the key is a store key (`<namespace>-store-<platform>-<arch>-<manager>@<version>-<generation>`) for this runner's operating system and architecture, for `npm`, `pnpm` or `bun`, and built as the action builds it. Otherwise `post` logs one warning, which does not echo the recorded paths or key, saves nothing, and does not fail the job. The same holds when the runner's operating system, architecture or `HOME` cannot be read, because then nothing can be checked. This stops an accident and the cheapest forgery. It is not a boundary, output filtering or a sandbox. A plan's commands are trusted: code that runs in the job can reach the cache service with the job's own credentials, whatever this action withholds or checks, and a command can change the store before `post` saves it. Cache namespaces keep plans that cooperate apart. They do not protect one plan's cache from another plan's commands.

A restore puts the files on disk as the service gave them. A namespace that other workflows can write to can therefore put files into the store, so read only namespaces your own runs write.

## The events

The action posts events as work happens, so the bot can move a check while the run is still going. Every event is an envelope:

```json
{
  "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-event-1.0.0.json",
  "planId": "pln_01JEXAMPLE",
  "sequence": 1,
  "at": 1765238400000,
  "event": {
    "type": "operation-finished",
    "operationId": "test-fast",
    "conclusion": "failure",
    "exitCode": 1,
    "durationMs": 48210
  }
}
```

| Field | Rule |
| --- | --- |
| `planId` | The plan the event belongs to. |
| `sequence` | An integer of 0 or more. Starts at 0 and goes up by one for each event the action process emits, so the bot can order and deduplicate. A lost event leaves a gap. |
| `at` | When the event happened, in epoch milliseconds. |
| `event` | One of the three events below. |

| `event.type` | Fields | When |
| --- | --- | --- |
| `operation-started` | `operationId` | Before the command is spawned. Not sent for an operation that `failFast` skips. |
| `operation-finished` | `operationId`, `conclusion`, `exitCode` (optional), `durationMs` | When the operation ends, whatever the conclusion, and for an operation that `failFast` skips. |
| `run-finished` | `result` (the run result) | At the end of the run. |

Events are sent only for a plan fetched with `plan-id`. An inline plan reports nothing.

Not every ending sends every event:

- If the plan cannot be resolved, nothing is sent: there is no plan to report on. The bot sees the run fail through `workflow_run`.
- If the checkout or the setup fails, or the operations phase cannot start (a Windows runner, which is refused before the checkout), no per-operation events are sent. `run-finished` is sent, and its result lists every operation as `skipped`.
- If the run is cancelled, nothing further is sent, `run-finished` included. An `operation-started` can then stand with no `operation-finished`. The bot sees the cancellation through `workflow_run`.

## The run result

The same document is the `result` output, the `result` field of the `run-finished` event, and the data behind the job summary.

```json
{
  "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-result-1.0.0.json",
  "planId": "pln_01JEXAMPLE",
  "conclusion": "failure",
  "phases": [
    { "name": "plan", "conclusion": "success", "durationMs": 310 },
    { "name": "checkout", "conclusion": "success", "durationMs": 2140 },
    { "name": "operations", "conclusion": "failure", "durationMs": 48260 }
  ],
  "checkout": { "ref": "refs/pull/128/head", "sha": "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51" },
  "operations": [
    { "id": "test-fast", "conclusion": "failure", "exitCode": 1, "durationMs": 48210 }
  ]
}
```

| Field | Rule |
| --- | --- |
| `planId` | The plan the result is for. Empty when the run ended before a plan was resolved. |
| `conclusion` | `success` only when every phase and every operation succeeded; otherwise `failure`. |
| `phases` | The phases that ran, in order: `plan`, `checkout` (only when the plan has one), `setup` (only when the plan has one) and `operations`. A run that stops early lists only the phases that ran, with the failed one last. Each has a `name`, a `conclusion` (`success` or `failure`) and a `durationMs`. |
| `checkout` | The `ref` and `sha` the checkout landed on. Absent when the plan has no checkout or the checkout did not happen. |
| `setup` | Optional. Absent when the plan named no setup, and when the run stopped before the setup phase (a refused runner or a failed checkout). What the setup phase finished, by name and version only (the version is exact, except a `download`'s and a `build`'s, which are the plan's own text): `runtimes` (a list of `name` and `version`), `packageManager` (`name`, `version`, `verified` and `integrity` when the plan named one) and `install` (`mode`, `ignoreScripts` and `cache`, one of `exact`, `partial`, `miss` or `off`) and `tools` (a list in plan order of the tools that finished, each with its `kind`: a `biome` entry has its `version` and its `source`, `plan` or `config`, a `bats` entry its `version` and `libraries`, the name and version of each library installed, a `download` entry its `name`, `version` and `verified`, and a `build` entry its `name`, `version`, `origin` and `cache`). After a failed setup it holds what finished. Every string in it is a closed set or one of the plan's own patterns, so it cannot carry free text. `runtimes` lists the ones that finished, in plan order, `packageManager` is written when it finished, and `install` when it ran and succeeded, with `cache` saying how the cache was restored. `tools` is written when a tool finished. |
| `operations` | One entry per operation, in plan order: `id`, `conclusion`, `exitCode` (optional) and `durationMs`. |

An operation's `conclusion` is `success`, `failure`, `timed_out` or `skipped`. `exitCode` is absent when there is none: the operation was skipped, was killed by a signal or on a timeout, or could not start.

Before any work happens, the action publishes `emptyResult` as the `result` output: `planId` empty, `conclusion` `failure`, no phases and no operations. Every later write refines it, so the output has a value on every exit path.

**Interim results.** After each phase that is not the last one, the action publishes the result so far: the phases that have finished, the `checkout` when it landed, the `setup` when it finished, and no operations. An interim result always says `conclusion` `failure`, because the run is not over and an interim result never claims success. A job that is cancelled or killed after a phase leaves the last interim result in the `result` output, so the output says how far the run got. The final result is published once, when the run ends, and it is the only one sent to the bot.

**The runner is checked first.** Right after the plan phase, and before the checkout, the action reads the runner variables the operations need (`GITHUB_WORKSPACE`, `RUNNER_TEMP` and `RUNNER_OS`) and refuses a Windows runner. A refusal fails the `operations` phase, and so does one of those variables being missing or unreadable: the phases are `plan: success` and `operations: failure`, there is no `checkout`, and every operation is `skipped`. Nothing has been fetched. A variable the operations do not use, such as one only a checkout or the setup phase reads, is not looked at here.

Each `durationMs` in the result, of a phase and of an operation, is whole milliseconds measured on a monotonic clock, so a wall clock that is set back during it cannot make it negative. The `Action completed in` line the post step logs is not one of these: it spans two processes, which share no monotonic clock, so it is the wall-clock time since `main` started.

**No command output leaves the runner.** The runner masks secrets in its own log, but it cannot mask a body this action posts elsewhere, and the action cannot know which values the runner treats as secret. No field in the events or the result can carry output. The bot's check should link to the run for the log.

## What the bot must serve

Both routes live under `api-url`, which must be `https` (plain `http` only for `localhost`, `127.0.0.1` or `[::1]`). Both carry `Authorization: Bearer <token>`, a GitHub Actions OIDC token minted for the audience `api-url`. A token is minted fresh for every request, including each retry, and is never cached. The audience is `api-url` as the action normalizes it: the host lower-cased, a default port and any trailing slash dropped, and the base path kept. `https://Bot.Example:443/api/` is the audience `https://bot.example/api`.

| Request | Headers the action sends | Answer |
| --- | --- | --- |
| `GET {api-url}/plans/{plan-id}` | `Authorization`, `Accept: application/json`, `silk-plan-version: 1.0` | `200` with the plan. `404`: no such plan. `409`: the work cannot be expressed at the version the action sent. Any other non-2xx status, including `401` and `403`, is a refusal. |
| `POST {api-url}/plans/{plan-id}/events` | `Authorization`, `Content-Type: application/json` | `204`. The action accepts any 2xx. |

How the action treats the answers:

- **The plan id** is URL-encoded in the path. The action never requests a plan id of `.` or `..`.
- **Redirects** are never followed. A 3xx is a refusal, so the token does not travel to a host the action was not pointed at.
- **The tokens are not registered as log masks.** The action never asks the runner to redact an OIDC token it mints. A plan's commands write to the same log, and one that prints `::stop-commands::<x>` (any marker) makes the runner stop reading workflow commands, so a mask line the action wrote after that would be printed as plain text, with the OIDC token in it. The tokens are short-lived and bound to the audience `api-url`, and the action keeps each one `Redacted`, never writing it to the log.
- **Retries.** A transport failure, a `429` and any `5xx` are retried. For the plan request that is three attempts, one second then two seconds apart, inside a 30 second limit for the whole request. The plan request also retries a failed token request, inside the same three attempts and the same limit, by the rule the action applies to the bot: a token service that gave no answer (the kit's `unreachable`), or answered `429` or any `5xx` (`refused`), is retried with a fresh token; any other refusal, such as a `403`, is permanent and fails at once. A runner that granted no `id-token` permission (`unavailable`) is not retried, and it is the one failure whose message says the job needs `permissions: id-token: write`. For an event it is three attempts, one second apart, inside 10 seconds; an event does not retry a failed token request.
- **A plan answer** must be JSON that decodes strictly as a plan, with a `$schema` naming a plan document this build reads (see [Versioning](#versioning)), and an `id` equal to the id requested. A `$schema` naming any other document is treated like a `409`: the job fails with a message to update the action.
- **A refused plan request fails the job.** A failed event never does: the action logs one warning with the status (or `oidc`, `timeout`, `transport`) and goes on. The outputs and the job summary carry the same data, and the conclusion reaches the bot through `workflow_run`.
- **A bot that stops answering** costs a bounded amount of time. When an event ends with no answer after its full budget (`timeout`, or `transport` from the request itself), the action logs one warning saying events are not reaching the bot. After that, each `operation-started` and `operation-finished` event gets one attempt inside 2 seconds, and a failure is logged at `Info`. The first event the bot accepts ends this. Any answer, including a refusal or a `5xx` after three attempts, does not start it. `run-finished` always gets the full three attempts inside 10 seconds.

What the bot must check, since the contract depends on it:

- the token's signature and audience;
- that the token's repository id matches the dispatch;
- that the token's run id is the run the bot started for that plan;
- that the token's workflow is `silk.yml` on the default branch.

The bot reads the run id and the attempt from the token, not from a body. Every `silk.yml` run is a `workflow_dispatch` on the default branch, whatever the plan checks out, so nothing may grant trust from the ref of the token. The code a plan runs can mint the same tokens, so posted events and results are claims made by that code.

## Versioning

The bot and the action deploy independently, and a client's `silk.yml` pins the action by tag. So:

- The action sends the highest plan version it understands with every plan request, in `silk-plan-version` (`major.minor`, currently `1.0`). The version is `PLAN_VERSION` in `src/contract/identity.ts`. It is the two-part version the two sides negotiate over HTTP; the document labels (`1.0.0`) are separate.
- The bot answers with a plan at or below that version, or refuses with `409` when the work cannot be expressed for it. The action then fails with a message that says to update the action. This is the one rule for every version.
- Today one plan document exists, `1.0.0`, so this build accepts a plan whose `$schema` names that document and nothing else. A build that sends a newer version must also accept every earlier label of the same major before it ships. `__test__/unit/contract/identity.test.ts` fails as soon as `PlanIdentity` lists a second version, as a reminder.
- Adding an optional section (for example `setup` or `cache`) is a minor version. Removing or changing a field is a major version and a new hosted document.

## The commands

```sh
pnpm schema:build   # effected schema build: regenerate schemas/ and commit the result
pnpm schema:check   # effected schema check: the drift gate, no writes (CI runs it)
```

Both are the `effected schema` command from [`@effected/plugin`](https://github.com/spencerbeggs/effected/tree/main/packages/plugin), which finds `schemastore.config.ts` by walking upward from the working directory. [`@effected/schemastore`](https://github.com/spencerbeggs/effected/tree/main/packages/schemastore) generates, lints, validates under ajv strict mode, classifies the change against the file on disk, and writes only when the parsed content moved. This repository writes the identities and the config and nothing else: no generator script, no drift test.

`pnpm build` runs `schema:build` first. The `Test` workflow's schema-freshness job runs `pnpm schema:check`, which exits `1` whenever a build would write anything. The `Local Test` workflow validates the action's real `result` payloads against the committed document each names.

`@effected/schemastore` is a runtime `dependency`, because the action reads the identities from it. `@effected/plugin`, which carries the ajv engine, is a `devDependency`. The two must carry the same `@effected/schemastore` version (the identity is version-stamped and the tool refuses a mismatch with exit `2`), which is why `package.json` takes `@effected/plugin` from the `catalog:effected:exact` catalog. The bundle test asserts no engine reaches `dist/`.

## `drift`: the lifecycle switch

Each entry in `schemastore.config.ts` ships `drift: "open"`, and **it stays until the first release.** Under the open rules a schema regenerates in place through any change, contract included. That is right while no consumer has fetched the identity. While it is open, change the Effect Schemas freely: `pnpm schema:build` rewrites `schemas/1.0.0/...` and you commit it.

At the first release, delete `drift: "open"` from all three entries, so each falls back to the default `"semantic"` rules, and commit. From then on a published label never changes its contract in place. A contract change (anything a validator asserts, including `default`, `examples`, `readOnly` and `writeOnly`) makes `build` and `check` exit `1` and write nothing, naming the label to bump to (`needs a version bump`). An annotation-only change, such as a `description` edit, still rewrites the file in place. The response to drift is a version bump, never `--force`:

1. Append the suggested label to the identity's `versions` in `src/contract/identity.ts`, for example `versions: ["1.0.0", "1.1.0"]`. The newest label is current. The previous one becomes a **frozen** file the command verifies on every run (it exists and declares its derived `$id`) and never regenerates.
2. Run `pnpm schema:build` and commit the new document beside the old one. Payloads now carry the new `$id`.

## When the check goes red

- **`would write (annotations|contract)`**: the committed document is stale. If the schema changed on purpose, run `pnpm schema:build` and commit. If it changed by accident, such as a field renamed in a refactor or a type widened, revert it.
- **`needs a version bump`**: the contract moved on a published label. Bump the version as above.
- **A gate failure** (a lint warning or an ajv strict-mode finding): the document would be broken for the editors it serves. `--force` does not override it; fix the schema.

Never hand-edit a committed document to make the check pass. Comparison is by parsed content, so a formatter reflowing the committed JSON is not drift.

## Annotations: where prose goes

**Field prose** goes in each field's `description`, annotated at the definition site. A usage-site annotation on a hoisted schema reaches nothing.

**The document's own `title` and `description`** go on the inner `Schema.Struct` handed to `Schema.Class`, not on the class. Core hoists a class into a `$defs` entry built from its encoded form, which is that struct, so annotations on the struct travel into the document and annotations passed as `Schema.Class`'s second argument do not. Each committed document is therefore a root `$ref` to a `$defs` entry such as `#/$defs/PlanEncoded`, and that definition carries the title and description. The description ends with a documentation URL on its own line, SchemaStore's convention, which `DocumentLint` checks as `DescriptionWithoutUrl`.

**Machine-reader hints** that do not belong in `description` may use the declared `x-ai-*` family, with `x-ai-hint` (a string) the recommended key. Any other custom key is never published: annotated on a schema node it is not emitted, and admitted through `rootAnnotations` or an `includeAnnotationKey` predicate it fails the build with `UndeclaredAnnotationKeyError`.
