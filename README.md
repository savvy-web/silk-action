# silk-action

A GitHub Action that carries out a plan on a runner. The Savvy Web bot dispatches a workflow with a plan id. The action fetches the plan from the bot, optionally checks out the plan's commit, sets up what the plan names (runtimes, a package manager, the dependency install and its cache, Biome, BATS, tools the plan describes and tools the plan builds), runs the plan's shell commands in order, and reports the results back to the bot. It runs on the [@effected](https://github.com/spencerbeggs/effected) Effect v4 kit.

**This action is unreleased.** There is no tag, and the contract (the plan, the events and the result) can still change. Until the first release, reference it by commit.

## How it runs

1. **Plan.** The action asks the bot for the plan with a GitHub Actions OIDC token, or reads a plan passed inline.
2. **Checkout.** If the plan has a `checkout`, the action checks out that ref at that exact commit. If the ref no longer points at the commit, the checkout fails.
3. **Setup.** If the plan has a `setup`, the action installs its runtimes, its package manager, its dependencies and its tools, and restores the dependency cache first when the plan has a `cache`. See [Setup](#setup).
4. **Operations.** Each operation runs as `bash --noprofile --norc -eo pipefail -c <command>`, in order. A failed operation does not stop the later ones unless the plan sets `failFast`.
5. **Report.** The action writes the job summary, sets the `result` output, and posts a `run-finished` event to the bot. The job fails if any phase or operation failed.

The action also posts an `operation-started` and an `operation-finished` event around each operation, so the bot can update a check while the run is still going. Events and results carry ids, conclusions, exit codes and durations, and the names, versions and closed words of what setup did (the runtimes, the package manager, the install's mode and how its cache was restored, and the tools). No command output is sent to the bot.

An operation is close to a `run:` step, but not the same:

- Each operation gets its own empty `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH` and `GITHUB_STATE` files, and nothing written to them reaches the next operation. An operation that sets `PATH` or a variable for a later one has no effect: put commands that depend on each other in one operation. `GITHUB_STEP_SUMMARY`, `GITHUB_ARTIFACTS` and `GITHUB_ARTIFACTS_LIST` are the job's own, as in a `run:` step, so a command can add to the job summary and to the step's attestation subjects.
- When the command exits, anything it left running in its process group is stopped with `SIGTERM`, then `SIGKILL` 5 seconds later if it ignores that.
- A cancelled run sends the bot nothing further, so an `operation-started` can stand with no `operation-finished`.

## The caller workflow

A client repository dispatches this from `silk.yml`:

```yaml
name: silk
run-name: ${{ inputs.plan-id }}
on:
  workflow_dispatch:
    inputs:
      plan-id:
        description: Plan id assigned by the Savvy Web App
        required: true
        type: string
permissions:
  contents: read
  id-token: write
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - uses: savvy-web/silk-action@<tag>
        with:
          plan-id: ${{ inputs.plan-id }}
          api-url: <the bot's origin>
```

The job is given no secrets. `contents: read` is for the checkout. `id-token: write` is for the plan request and the events: without it the action cannot get a token and the job fails. Replace `<tag>` with a commit until a release exists.

## Inputs

Set exactly one of `plan-id` and `plan`.

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `plan-id` | no | | The plan to fetch from the bot. Exactly one of `plan-id` and `plan` is set. |
| `plan` | no | | A whole plan, inline, as JSON. For this repository's own tests, local runs, and a manual run when the bot is unreachable. Nothing is fetched and nothing is reported to a bot. |
| `api-url` | no | | The bot's origin. Required with `plan-id`. Must be https; plain http is accepted only for localhost, 127.0.0.1 and [::1]. Ignored with `plan`. |
| `token` | no | `${{ github.token }}` | Token for the checkout. |

## Outputs

| Output | Description |
| --- | --- |
| `conclusion` | success or failure. |
| `result` | The run result document, as JSON. Validated by the versioned document the payload names in its own `$schema` field (`schemas/<version>/silk-result-<version>.json`); generated from the same Effect Schema the action encodes it through. |

## An inline plan

With `plan`, nothing is fetched from the bot and nothing is posted to it, so the job needs no `id-token` permission. This repository's own `Local Test` workflow does this.

```yaml
- uses: savvy-web/silk-action@<tag>
  id: silk
  with:
    plan: |
      {
        "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-plan-1.0.0.json",
        "id": "example",
        "checkout": { "ref": "${{ github.ref }}", "sha": "${{ github.sha }}" },
        "operations": [
          { "kind": "run", "id": "test", "name": "Tests", "command": "pnpm test" }
        ]
      }
- name: List the operations
  env:
    RESULT: ${{ steps.silk.outputs.result }}
  run: |
    echo "$RESULT" | jq -r '.operations[] | "\(.id): \(.conclusion)"'
```

The `conclusion` output is `success` or `failure`. The `result` output is the whole run result as JSON, including each operation's id, conclusion and exit code. Pass `result` to a script through `env:`, as above, never by writing `${{ steps.silk.outputs.result }}` into the script text: the payload holds values the plan chose, and a quote in one would break the script.

A plan is strict JSON: an unknown key anywhere is an error. Every field is described in [the contract](./docs/04-contract.md).

To try a plan on your own machine, build the action and run it from a file. The commands run for real, in an empty temporary workspace.

```sh
pnpm build
pnpm local --plan-file ./my-plan.json
```

## Setup

A plan can ask the action to set up what its commands need, after the checkout and before the first command. Every part is optional and every version is exact, except the version of a `download`, which is the plan's own text. There is no `auto`: a plan that does not name a runtime does not get one. The one detected value is the version of Biome, when a plan asks for a `biome` tool of `{ "kind": "biome", "source": "config" }`.

```json
{
  "$schema": "https://raw.githubusercontent.com/savvy-web/silk-action/main/schemas/1.0.0/silk-plan-1.0.0.json",
  "id": "example",
  "checkout": { "ref": "refs/heads/main", "sha": "9f2c1e0b6c8d4a7f9e3b5d1c2a4f6e8b0d9c7a51" },
  "setup": {
    "runtimes": [{ "name": "node", "version": "24.11.0" }],
    "packageManager": {
      "name": "pnpm",
      "version": "12.10.1",
      "integrity": "sha512.ba40a37eb1a370d60fea8c4cf1d364c13bcccef518e98ad2bcee954f539d38da37458e58261a3fa55e06523450ea0ffff9f497b135be41f2c15c1642bacace6c"
    },
    "install": { "mode": "frozen", "ignoreScripts": true },
    "tools": [{ "kind": "biome", "version": "2.3.14" }]
  },
  "cache": { "write": "deps", "read": ["deps"] },
  "operations": [{ "kind": "run", "id": "test", "name": "Tests", "command": "pnpm test" }]
}
```

The action always works in the same order: the runtimes, then the package manager, then the install, then the tools. The plan cannot change it. Within the tools the plan's list is the order.

- **Runtimes.** `node`, `bun` and `deno`, each at an exact version, installed one at a time. The runner's tool cache is used first and a download is the fallback. After either, the action runs the binary with `--version` and fails unless it prints the version the plan asked for.
- **Package manager.** `npm`, `pnpm` or `bun`. The major version of `pnpm` must be 12 or later and of `npm` 11 or later, so a pre-release of that major is accepted and left to the installer. `npm` and `pnpm` need the `node` runtime in the same plan. `bun` is a runtime too, so it needs the `bun` runtime at the same version, installs nothing of its own and takes no integrity (the plan is refused if it gives one). The runner's own copy of `npm` is never used.
- **Install.** `mode` is `frozen` (the lockfile must agree, or the install fails) or `update`. `ignoreScripts` says whether the dependencies' lifecycle scripts run. The action picks the command from a fixed table and runs the package manager it installed, never one the repository or the runner has on `PATH`. A `pnpm` install also refuses to hand itself to another `pnpm` version named in the repository.
- **Tools.** `tools` is a list. Each entry says its `kind`: `biome`, `bats`, `download` or `build`. A `biome` and a `bats` each appear at most once, and the name of a `download` or a `build` appears once. The list's order is the order the tools are set up in and the order of their directories on `PATH`. A `biome` entry installs Biome at an exact version, major version 2 or later, from Biome's GitHub releases. The runner's tool cache is used first and a download is the fallback. The action runs `biome --version` and fails unless it prints `Version: <version>` for the version the plan asked for. `{ "kind": "biome", "source": "config" }` instead of a version reads the version from the `$schema` of the `biome.jsonc` (or `biome.json`) at the workspace root. That file is read at the start of setup, after the runner is checked and, for BATS libraries, `HOME`, and before anything is downloaded, so a plan with no usable configuration fails before the work. Only a regular file is read. A `bats` entry installs bats-core at an exact version from its GitHub source release and fails unless `bats --version` prints `Bats <version>` for the version the plan asked for. It may also name helper libraries, each at an exact version: `bats-support`, `bats-assert`, `bats-file` and `bats-mock` (`bats-assert` and `bats-file` need `bats-support`). Each library is copied to `~/.local/share/<name>`, replacing what is there. The commands receive `BATS_PATH`, the `bats` executable, and, when a library was installed, `BATS_LIB_PATH`, the directory the libraries are in, which is how `bats_load_library` finds them. A plan that names libraries needs an absolute `HOME`, and setup fails before it downloads anything without one. Tools are set up after the install, so the install never sees them. A `download` entry and a `build` entry are described below the list.
- **Cache.** `cache` belongs to the install and needs one. It stores the package manager's own store directory, never `node_modules`. The store is restored before the install and saved after the job, only when `write` names a namespace, the install succeeded, the restore did not fail and was not an exact hit, and the store directory is not empty. `read` lists the namespaces to restore from when nothing is found under `write`. A cache problem is one warning and a miss, and never fails the run. The cache service is reachable only from a `uses:` step.

A `download` entry is a tool the plan describes: a `name`, a `version` (the plan's own text, which names the tool's entry in the runner's tool cache), an `https` `url`, a `format` of `file`, `tar` (a tarball under gzip, xz, bzip2 or no compression) or `zip`, a `binary` and, for an archive, a `subdirectory` and, for any format, a `sha256`:

```json
{
  "kind": "download",
  "name": "actionlint",
  "version": "1.7.9",
  "format": "tar",
  "url": "https://github.com/rhysd/actionlint/releases/download/v1.7.9/actionlint_1.7.9_linux_amd64.tar.gz",
  "binary": "actionlint"
}
```

The action hands those values to the runner's tool installer and learns nothing else about the tool. The tool cache is used first, under the name `silk-tool-<name>`, and the address is used only on a miss. Nothing is run to check a version. A `tar` is extracted with `tar xf`, which detects the compression. On Linux, GNU `tar` needs the `xz` or `bzip2` program for those two, which the hosted images have, and a runner without it fails the install with the installer's `extractFailed` line. The `sha256`, when given, is compared when the file is downloaded, before anything is cached, and the installer writes a record of it beside the entry. A hit under a `sha256` counts only when that record holds the digest. An entry an earlier job left for the same name and version with no digest, with another digest or from before the record existed is downloaded again, checked and installed over the entry, once, and a download that fails the check fails setup and leaves the old entry in place. Without a digest, an entry under that name and version is used as it is. A hit is not hashed again: the record is a note of what was checked when the entry was installed, not a re-hash, and anything that can write the runner's tool cache can forge it. The installer's record file is named `.effected-integrity.json` and sits at the entry's root. The installer refuses a `binary` that names it there, in any case: that is its rule and the plan has no pattern for it, so such a plan fails with the installer's own sentence. For an archive, the first segment of `subdirectory` is the archive's wrapper directory, and the directory it names, inside the cached wrapper, goes on `PATH`.

A `build` entry is a tool the plan builds with its own commands. It names the tool (`name`, `version`), the `build` command, a `check` command that proves the result is usable, and optionally the directories (`path`) and variables (`env`) its commands get, and a `timeoutSeconds`:

```json
{
  "kind": "build",
  "name": "kcov",
  "version": "43",
  "build": "git clone --branch v43 https://github.com/SimonKagstrom/kcov src && cmake -S src -B build -DCMAKE_INSTALL_PREFIX=\"$SILK_TOOL_PREFIX\" && cmake --build build --target install",
  "check": "\"$SILK_TOOL_PREFIX/bin/kcov\" --version",
  "path": ["bin"],
  "env": { "KCOV_PATH": { "path": "bin/kcov" } }
}
```

The action learns nothing about the tool. The tool is one directory under the runner's tool cache (`silk-build/<name>/<version>/<arch>`), and `SILK_TOOL_PREFIX` is that directory. When it is already on the runner, complete, and its `check` passes, it is used and nothing is built. Otherwise the commands run: `build`, then `check`, and only a tree whose `check` passed in this run is marked complete. A failed or interrupted build leaves no mark and the next run removes what it left. `build` and `check` run as an operation's command does (`bash --noprofile --norc -eo pipefail -c`), with the action's inputs, state and credentials removed. They are the plan's own trusted commands, so nothing is filtered or sandboxed. They are not given what the rest of setup installed, only `SILK_TOOL_PREFIX` and the tool's own `path` and `env`, and they run in an empty scratch directory and not the workspace. That keeps a build reproducible. It is not a boundary. Name the binary in `check` by `$SILK_TOOL_PREFIX`, because the runner image's own `PATH` may hold another copy. `timeoutSeconds` left out means no deadline. A `path` entry or an `env` `{ "path": ... }` value names a subdirectory of the tool's own directory, never the directory itself (`.` is refused), so the tool must build into a subdirectory such as `bin`, and it must stay inside that directory. `env` may not name `PATH`, `SILK_TOOL_PREFIX` or `__proto__`. Two jobs that share one persisted tool cache and build the same name, version and architecture at once are not supported, and a tree found on the runner is found by name, version and architecture alone, so a changed `build` gets a new `version`. The plan needs a usable `RUNNER_TOOL_CACHE`, and setup fails before downloading anything without one. This build does not restore a built tree from a cache: the result's `cache` is `off`.

The directories of the package manager and the runtimes go in front of `PATH` for the install and for every command, and the tools' directories, in the order of the `tools` list, go in front of it for every command but the install, which never sees them. Setup does not write `GITHUB_PATH`, so a later step of the workflow does not see them.

The result's `setup` section lists what was set up, by name and version (the tools as a list in plan order, each with its `kind`, a Biome with its `source`: `plan` for a version the plan named and `config` for one read from the repository, a `download` with its `name`, `version` and `verified`, and a `build` with its `name`, `version`, `origin` and `cache`). A package manager has `verified` too. When the plan gives an `integrity` (the text after the `+` in a `packageManager` field, `sha512.` and 128 hex characters), the download is checked against it, and `verified` is `true` only when that check happened. A `download`'s `verified` is the same statement about its `sha256`: `true` when the plan gave one and the answer was checked against it (a fresh download that hashed to it, or a tool-cache entry whose record holds it), `false` when the plan gave none. No other tool says `verified`: the runtimes, Biome and BATS are not checked against a digest. A copy found in the runner's tool cache counts only if a record beside it says it was verified against the same integrity. That record is a note made at install time, not a new hash of the files. A plan with no integrity is not an error: the version alone pins the download and `verified` is `false`. For `pnpm` 12 the integrity covers the package the plan names. The native binary it runs is checked against the registry's own record.

Setup fails the job, skips every operation and still reports. Every way it can fail, with what the result and the log say, is in [the contract](./docs/04-contract.md#setup).

What setup does not do:

- It does not read `devEngines` or `packageManager` from the repository. The versions come from the plan, except Biome's, which a plan may ask to be read from the repository's own Biome configuration.
- It does not check the runtimes', Biome's or BATS's downloads against a checksum. The version a binary reports is the only check on them, and it is not a defence against a hostile download. A `download` is hashed against its `sha256` when the file is downloaded, and a hit is not hashed again (the record beside the entry holds the digest, which is a note of what was checked at install time and not a boundary): no version is probed.
- It does not repair a tool-cache entry that reports another version. For a runtime or a tool, every later run that finds the entry fails until it is deleted. For a package manager, a plan that gives an integrity the entry has no record of downloads it again, and any other plan fails the same way. A `download` with a `sha256` is downloaded again over an entry whose record does not hold the digest; with none, an entry that holds the binary is used as it is. This concerns a runner whose tool cache persists, such as a self-hosted one: a hosted runner starts each job with a fresh cache apart from the entries its image carries.
- It does not support Windows runners. The whole action refuses one. Setup supports Linux and macOS, on `X64` and `ARM64`.
- It does not set up kcov, and it does not cache Turbo.

## Trust

A command's environment has the action's own inputs, state and credentials removed. This is hygiene, not a sandbox: a process on the same runner, as the same user, can read the action's environment by other means.

A command's output goes to the runner unchanged. Workflow commands it prints, such as annotations and masks, take effect, as they do in a `run:` step.

The `post` step saves the install's store from the state the `main` step recorded. A command's output is unfiltered, so a command can print `::save-state`, and a command can find the step's state file, so the state `post` reads is not secret. `post` therefore saves only a state of the shape `main` writes: one directory, the package manager's own store for this runner and `HOME`, under a store key for this runner's operating system and architecture and one of `npm`, `pnpm` or `bun`. Anything else is one warning and nothing is saved, and `post` does not fail the job. This stops an accident and the cheapest forgery. It is not a boundary. A plan's commands are trusted: code that runs in the job can reach the cache service with the job's own credentials, whatever this action withholds or checks. Cache namespaces keep plans that cooperate apart. They do not protect one plan's cache from another plan's commands.

A plan that names BATS libraries writes them into the runner's real `~/.local/share`, outside the tool cache, replaces a library of the same name that is there and leaves them after the job. On a runner that is not thrown away, such as a self-hosted one, that is a change to the machine.

Running a plan means trusting the plan and the repository it runs in.

## The contract

The plan, the events and the run result are published as JSON Schema documents under [`schemas/`](./schemas), generated from the Effect Schemas in `src/contract/`. Every payload names its document in `$schema`. [docs/04-contract.md](./docs/04-contract.md) covers the three documents, the routes and headers the bot serves, and the versioning rule.

## Development

`pnpm install`, then:

```sh
pnpm test       # unit and integration; the integration suite runs the committed dist/
pnpm build      # typecheck, regenerate the schemas, bundle into dist/
pnpm validate   # fail if the committed bundles are stale
```

`CLAUDE.md`, `src/CLAUDE.md` and `__test__/CLAUDE.md` document this repository's conventions. The design record is a local spec, `docs/superpowers/specs/2026-12-08-silk-action-executor-design.md`, which is not committed. [docs/README.md](./docs/README.md) indexes the rest.

## License

[MIT](./LICENSE)
