# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## Project Overview

`silk-action` is the receiving end of the Savvy Web bot. A bot dispatches a workflow with a plan id (or a caller passes a plan inline). The action resolves the plan, optionally checks out the plan's commit, runs the plan's shell commands in order, publishes a typed result, and posts events back to the bot. It runs on the [`@effected`](https://github.com/spencerbeggs/effected) Effect v4 kit and is bundled by the `effected` tool (`effected action build`, from `@effected/plugin`).

The action is unreleased and its contract can still change. Version 1 has one operation kind, `run`. Setup components and caches are later slices.

The design record is the spec at `docs/superpowers/specs/2026-12-08-silk-action-executor-design.md`. `docs/superpowers/` and `.superpowers/` are gitignored and local to the owner's machine: committed documents may name them but never link into them, and nothing here depends on a reader having them.

The **effected Claude Code plugin is enabled by default** (`.claude/settings.json`) and carries the system knowledge: its `actions` skill routes any capability question and its designing page sequences a new build; the `action-engineer` agent takes whole tasks. This file covers only what is repo-specific; do not expect it to restate kit APIs.

## How this repository was converted

This repository began as the effected action template, with a greet demo. The owner waived the `bootstrapping-an-action` interview on 2026-12-08 and approved converting the template by hand into the plan executor; the spec above is the design record in place of the interview's plan file. What the template taught still holds in `src/`: schema-mirrored inputs, one module per step, one rendering surface, committed bundles with a freshness gate.

## Working on this repository

During development, work happens directly on `dev` (or `main`). There are no feature branches and no pull requests, so building, pushing and testing stay fast.

## Layout

- `action.yml`: the single source of input/output names AND defaults. Inputs: `plan-id`, `plan`, `api-url`, `token`. Outputs: `conclusion`, `result`. Code mirrors it; `__test__/unit/schema/*.test.ts` enforce the mirror (declared ↔ tuple ↔ actually-read, and the runner-shaped environment decoding to exactly the code's own defaults) through `__test__/utils/manifest.ts`. `README.md` carries copies of the descriptions and defaults in its tables; change them together.
- `src/`: entry points (`main.ts`, `post.ts`, guard + `Action.run` only), `program.ts` (pure composition), then:
  - `contract/`: the three published documents as Effect Schemas: `plan.ts`, `event.ts`, `result.ts`, plus `identity.ts` (the three hosted identities and the plan version). Imports only `effect` and `@effected/schemastore`.
  - `bot/`: `PlanSource` (inline or remote), `Reporter` (no-op or remote), and the request and `api-url` helpers they share.
  - `operations/`: running one `run` operation's command (`run.ts`) and the environment it receives (`child-env.ts`).
  - `steps/`: one module per phase: `checkout.ts`, `operations.ts`, `report.ts`.
  - `layers/`: `app.ts` (the services the default runtime omits, built from the decoded plan input) and `checkout.ts` (the kit's `Checkout` over `Git`).
  - `schema/`: `inputs.ts` and `outputs.ts`.
  - `shims/`: see the register below.
  - `state.ts`, `format.ts` (every rendered string).
  - There is no `src/services/`: nothing here is shared across steps in a way that needs one. `src/CLAUDE.md` holds the conventions.
- `__test__/`: `unit/` mirrors `src/`; `integration/bundle.int.test.ts` runs the committed `dist/` as a runner would; `utils/` holds recording doubles, the manifest decoder, the runner harness and the fake bot (not tests). Conventions: `__test__/CLAUDE.md`.
- `effected.toml`: the `[action]` tables `effected action build` reads, namely `main`/`post` entries, per-need build options, and `[action.persistLocal]` (the copy to `.github/actions/local/`, with `actTemplate = false` because `.actrc` and `act-test.yml` are hand-maintained).
- `dist/` + `.github/actions/local/`: **committed** bundles; the runner executes these, and the `Test` workflow rebuilds and diffs them (dist freshness). Never hand-edit.
- `schemastore.config.ts` + `schemas/1.0.0/`: the JSON Schema for the plan, event and result documents (`silk-plan-1.0.0.json`, `silk-event-1.0.0.json`, `silk-result-1.0.0.json`) and the committed files `effected schema build` (`@effected/plugin`) emits from it. Each entry is `hosted:` the same identity (`PlanIdentity`, `EventIdentity`, `ResultIdentity`, in `src/contract/identity.ts`) the payload stamps into `$schema`, so `$id`, path and URL derive from one value. It ships `drift: "open"` (regenerates in place), **delete that key at the first real release** so the default `"semantic"` rules apply; from then a contract change is refused until a version is appended to the identity. `@effected/plugin` comes from `catalog:effected:exact` so the tool carries the same `@effected/schemastore` the identity is stamped with (a mismatch is exit 2). The artifact is **generated, never hand-edited**. `pnpm schema:check` is the freshness gate in CI; this repo does not re-test the kit.
- `.github/workflows/act-test.yml` (`Local Test`): the self-dogfood loop on a real runner. The committed bundle at `.github/actions/local` runs two inline plans (one that checks out the job's commit and passes, one whose first command fails), `jq` asserts each `result`, a step proves no git credentials were left behind, and each `result` is validated against the committed document its `$schema` names. A second job, `cancel-probe`, runs only on a manual dispatch with its input on, and exists to be cancelled by hand.
- `docs/`: the plan, event and result contract (`04-contract.md`) and the bundler forensic notes. Its index is `docs/README.md`.
- `.repos/`: read-only vendored upstream source, pinned to the version this repo installs (`effect` at `effect@4.2.0`). Never edit it; the tree is filesystem-locked. Read it to settle what v4 actually exports, and re-pin it in the SAME commit as any `effect` catalog bump (`/silk:repos`).

### The kit link

`pnpm-workspace.yaml` carries two machine-local `file:` overrides, for `@effected/github-actions` and `@effected/git`, each pointing at an unreleased build in a sibling checkout of `effected` (`../../spencerbeggs/effected/packages/<package>/dist/prod/npm/pkg`). Upstream tracks the work in [effected#1632](https://github.com/spencerbeggs/effected/issues/1632). The `@effected/github-actions` build reports version `0.40.3` and will be released as `0.41.0`; a linked build keeps the registry's version string, so the tell between rounds is a grep of the installed `index.d.ts` for the surface in question (round 4 added `layerUnmasked`, `static trimmedRedacted`, `static text(`, `readonly handle:`). This repository uses it for `Checkout` as a service, for `Checkout.classify`, for `ActionEnvironment`'s `pickGitHub`, `pickRunner` and `all` (with `ChildEnv.withhold`), for `ActionInput.trimmed` and `trimmedRedacted`, for `OidcTokenIssuer.layerUnmasked`, for the `OidcTokenError` reasons, and, in tests, for `TestOidcRunner` (`make`, `httpClient` and `handle`). `@effected/git` is linked because the kit's `Checkout` lists the remote with `git ls-remote --symref`, and only the unreleased build has that `symref` option: against the registry's `0.44.0` the option is ignored, the listing names no `HEAD`, and a default-branch checkout fails. A plan always pins a full commit, so this action's own checkouts list nothing; the link keeps the installed pair consistent with what the kit's `Checkout` was built and tested against. The dogfood mailbox under `.claude/dogfood/` (gitignored) carries the handoffs.

While the link is in place:

- The `Test` workflow cannot install in CI, because the override points at a path that exists only on the owner's machine. It stays red until the link is gone.
- `Local Test` is unaffected: it runs the committed bundle and installs nothing.

To remove the link, in this order:

1. Wait for the upstream release of `@effected/github-actions` and of the `@effected/git` that carries `symref`.
2. Delete both overrides from `pnpm-workspace.yaml`.
3. Install from the registry with a clean `node_modules` (`pnpm install`).
4. Raise the hand-written `@effected/git` range in `package.json` to the release that carries `symref` (or move it into the catalog, if the release's catalog carries it). Check the other hand-written `@effected/*` range (`@effected/github`) the same way.
5. Run the gates: `pnpm lint:md && pnpm lint && pnpm build && pnpm test`, `pnpm validate` and `pnpm schema:check`.

## Commands

- `pnpm test`: vitest (`it.effect` + `assert`, strict coverage), unit AND integration. The integration suite runs the committed `dist/`, so after a source change run `pnpm build` first. Read the `Tests:` line, not the exit code, when scoping a subset.
- `pnpm build`: runs turbo: `types:check` and `schema:build`, then `effected action build` → `dist/` and `.github/actions/local/`. Never run the builder directly outside turbo.
- `pnpm local [input=value …] [--plan-file <path>] [--debug]`: run the built `dist/` main then post over temp runner files (every declared input present, defaults from `action.yml`) and print outputs and the job summary. `--plan-file` reads the plan from a JSON file and sets the `plan` input; `--debug` sets `RUNNER_DEBUG=1`. The plan's commands run for real, in an empty temp workspace, on this machine, and nothing is fetched or reported. Same harness as the integration test (`__test__/utils/runner.ts`). The harness sets only four runner variables, so a plan with a `checkout` and a token fails with an environment error (`Required environment variable "GITHUB_REPOSITORY" is not set`): a checkout needs the `GITHUB_*` context a runner publishes, which `pnpm local` does not supply.
- `pnpm validate`: runs `effected action build --check`, which validates `effected.toml` and `action.yml`, builds into a staging directory, and exits 1 if the committed `dist/` or `.github/actions/local/` differs. Writes nothing.
- `pnpm schema:build` / `pnpm schema:check`: `effected schema build` regenerates the committed plan, event and result schemas (content-compared; once the entries' `drift: "open"` is removed, a contract change is refused, exit 1, until the next label is appended to the identity's `versions`, the old label stays as a frozen file); `effected schema check` is the same walk with no writes and fails whenever a build would write anything, the CI schema-freshness gate. `pnpm build` runs `schema:build` first via turbo. Never `--force` a published schema.
- `pnpm claude`: Claude Code against a local checkout of the effected plugin. Its path no longer exists; see [savvy-web/silk-action#6](https://github.com/savvy-web/silk-action/issues/6). Left as it is until the owner decides.
- `pnpm lint` / `lint:fix` / `lint:md`: Biome and markdownlint via the silk presets.

## Repo-specific rules

- **Entry idiom is uniform**: `if (process.env.GITHUB_ACTIONS) { await Action.run(...) }` with a `v8 ignore` comment, on every entry file (`main.ts`, `post.ts`). Those two guards (plus `vitest.setup.ts`, which strips `GITHUB_ACTIONS`/`INPUT_*`/`STATE_*` so CI test processes stay hermetic) are the only sanctioned ambient `process.env` reads: everything else goes through `ActionEnvironment`. (The runner harness in `__test__/utils/runner.ts` inherits only `PATH`/`HOME`/`SystemRoot` into the processes it spawns, so ambient runner variables never leak into a bundle run.)
- **`action.yml` owns names and defaults.** Change inputs/outputs there first, then follow the failing sync tests: the defaults are enforced too. Tests arrange inputs RUNNER-SHAPED (`runnerInputs` from `__test__/utils/manifest.ts`: every declared input present, carrying its manifest default or `""`), never an empty `ActionInput.layer({})`, which is a state no runner produces.
- **An error class exists only if src constructs it**, and each step decides its failure posture at design time (fail-the-job / degrade-to-warning / double-netted). `post` never fails the workflow.
- **Dependency honesty is tested**: every `dependencies` entry must be imported by `src/` or peer-required by one that is (`__test__/unit/structure.test.ts` resolves the peer closure). Add a dep only with its import.
- **Outputs are emitted before any work.** `program.ts` writes the empty baseline (`emptyResult`, which says nothing ran) as the first statement of `makeProgram`, never from an `Effect.onError` handler: a failure handler that re-emits the baseline overwrites an output describing work that actually happened. Each result is published with `emitOutputs` as soon as it exists, before the bot is told and before the job fails.
- **Adding a service the default runtime does not supply must fail to COMPILE.** `__test__/unit/layers/app.test.ts` asserts it two-sided: over the app layer's requirements AND, separately, over the program's, because a service resolved inside a step *method* is invisible to the layer's input channel. A runtime check is not a substitute; a compile failure cannot regress silently.
- **Structural guards live in the suite** (`__test__/unit/structure.test.ts`): test placement (`unit/` or `integration/*.int.test.ts`, nowhere else), the `@effect/vitest` harness, engine confinement (`src/` imports neither `@effected/github` nor octokit), and contract purity (`src/contract/` imports only `effect` and `@effected/schemastore`).
- **The contract rules** (also pinned by tests; see `docs/04-contract.md`): a command runs as exactly `bash --noprofile --norc -eo pipefail -c <command>`; no command output is ever sent to the bot (events and results carry ids, conclusions, exit codes and durations only); plans decode strictly, so an unknown key anywhere is an error; `api-url` must be `https`, with plain `http` only for `localhost`, `127.0.0.1` or `[::1]`; an OIDC token is minted fresh for every request to the bot, for the audience `api-url`. The action does not register those tokens as log masks (the issuer is `OidcTokenIssuer.layerUnmasked`): a command shares the log and can stop workflow-command parsing, after which a mask line would print the token itself, and the tokens are short-lived and bound to that audience.
- **Command output is not filtered** (owner decision, 2026-12-08). A command's output goes to the runner unchanged, so workflow commands it prints take effect, as in a `run:` step. The environment a command receives has the action's inputs, state and credentials removed; that is hygiene, not a sandbox. Do not add filtering or sandboxing without the owner.
- **Octokit is in neither bundle.** The kit's `Checkout` is git-only, so nothing in `dist/main.js` or `dist/post.js` reaches `@effected/github` or octokit, and no bundle carries the YAML engine. The bundle test (`__test__/integration/bundle.int.test.ts`) scans both entries for octokit, ajv, Azure, Sigstore and the YAML engine, each with a positive control; `structure.test.ts` forbids `src/` from importing `@effected/github` or octokit. A needle appearing is a leak to chase, not an expectation to record.

## Shim register

Local stand-ins for kit surfaces that were checked and found absent live in `src/shims/<contract>.ts`, one module per missing contract. **Re-audited 2026-12-09 against `@effected/github-actions@0.40.3` (the linked unreleased build of round 4, see the kit link above), `@effected/schemastore@0.36.0` and `@effected/plugin@0.8.2`: both rows' declarations and code were read again in the installed build, and both removal conditions below still read as MET upstream.** The shims are still in place pending their removal in a follow-up; the rows stay until then. Checked in the installed build: `Action.run` takes `stepDebugLogLevel` (default `true`) and lowers `References.MinimumLogLevel` to `Debug` under `RUNNER_DEBUG=1`, so the step-debug shim re-provides the level the kit already sets; and `ActionManifest` ships `decode`/`read` plus `ActionManifest.runnerInputs` and `ActionManifest.diff`, which the test-side manifest decoder duplicates. Restamp with the version and date at every kit bump; an unstamped register is the fossil it exists to prevent.

| Shim | Stands in for | Upstream / tracking | Remove when |
| --- | --- | --- | --- |
| `src/shims/step-debug.ts` | step debugging (`RUNNER_DEBUG`) lowering `References.MinimumLogLevel` to `Debug`: `Action.run`/`ActionLogger` read `isDebug` into nothing | [effected#853](https://github.com/spencerbeggs/effected/issues/853) / [#113](https://github.com/savvy-web/github-action-template/issues/113) | `Action.run` (or `ActionLogger`) handles step-debug levels itself |
| `__test__/utils/manifest.ts` (test-side) | an `ActionManifest` decode of `action.yml` plus a runner-shaped input environment for tests | [effected#856](https://github.com/spencerbeggs/effected/issues/856) / [#112](https://github.com/savvy-web/github-action-template/issues/112) | `@effected/github-actions` ships `ActionManifest` (decode + runner-shaped test env) |

Each shim's header must record: the surfaces checked absent and at which kit versions, the tracking issue, and the removal condition. Protocol when you spot code that belongs upstream in `@effected/*`: **ask the user** whether to dogfood the change upstream now or shim it here, and either way file an issue in `spencerbeggs/effected` plus a linked tracking ticket in this repo. Re-audit this register (and every kit-surface claim in comments and docs) on every `@effected/*` version bump; a fossilized "the kit doesn't ship X" comment is the recorded failure mode.
