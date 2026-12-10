---
"@savvy-web/silk-action": minor
---

## Features

The action's first feature set: it carries out a plan on a runner and reports the outcome. The plan, event and result formats are not frozen yet and can still change before a stable release.

### Run a plan from the Savvy Web bot or inline

Give the action a `plan-id` and an `api-url`, and it fetches the plan from the bot with a GitHub Actions OIDC token (the job needs `id-token: write`). Or pass a whole plan as JSON in `plan`: nothing is fetched, nothing is reported to a bot, and the job needs no `id-token` permission. Set exactly one of the two. `api-url` must be `https`, with plain `http` allowed only for `localhost`, `127.0.0.1` and `[::1]`. The `token` input (default `${{ github.token }}`) is used for the checkout.

The `conclusion` output is `success` or `failure`. The `result` output is the whole run result as JSON, with each phase and operation's id, conclusion, exit code and duration.

```yaml
- uses: savvy-web/silk-action@<commit>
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
```

### Check out the plan's exact commit

A plan with a `checkout` gets that ref checked out at that exact commit. If the ref no longer points at the commit, the checkout fails. No git credentials are left behind in the workspace.

### Set up runtimes, a package manager and dependencies

A plan's `setup` section installs, in a fixed order, its runtimes, its package manager and its dependencies. Every version is exact, and nothing is detected or inferred.

* **Runtimes:** `node`, `bun` and `deno`, from the runner's tool cache first and a download otherwise. The action runs each binary with `--version` and fails unless it prints the version the plan asked for.
* **Package manager:** `npm` (11 or later), `pnpm` (12 or later) or `bun`, with an optional `integrity`. When it is given, the download is checked against it and the result's `verified` is `true`. The action never uses a copy of the manager from the repository or the runner's `PATH`.
* **Dependency install:** `mode` is `frozen` (the lockfile must agree) or `update`, and `ignoreScripts` says whether lifecycle scripts run.
* **Dependency cache:** a `cache` restores the package manager's store before the install and saves it after the job, under namespaces the plan chooses. A cache problem is a warning and a miss, never a failure.

A failed setup fails the job, skips every operation and still reports. The runner's platform must be Linux or macOS.

### Run the plan's commands

Each operation runs in order as `bash --noprofile --norc -eo pipefail -c <command>`, with the action's own inputs, state and credentials removed from its environment. A failed operation does not stop later ones unless the plan sets `failFast`. Command output goes to the runner log unchanged, as in a `run:` step, and is never sent to the bot.

### Report to the bot

The action posts an event when each operation starts and finishes, and a final `run-finished` event, each with a fresh OIDC token for the bot's audience. The job summary and the `result` output are written before the bot is told, and the job fails if any phase or operation failed.

### Published JSON Schemas

The plan, event and result documents are published as JSON Schema under `schemas/1.0.0/` (`silk-plan-1.0.0.json`, `silk-event-1.0.0.json`, `silk-result-1.0.0.json`). Every payload names its document in `$schema`, and plans decode strictly: an unknown key anywhere is an error.
