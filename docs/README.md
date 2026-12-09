# Documentation

- [Getting started](./01-getting-started.md) — what the template ships, how the skeleton is wired, and how to grow it into your action.
- [GitHub App authentication](./02-github-app-auth.md) — the complete optional module: a working `pre`/`post` token lifecycle, the `action.yml` block, and the exact add/remove recipe.
- [The output schema](./04-output-schema.md) — how the structured `result` output is published as a versioned JSON Schema document from one `HostedSchema` identity, when to drop its `drift: "open"` rules, what to do when `pnpm schema:check` goes red, and how to remove the whole thing.
- [Bundler notes](./03-bundler-notes.md) — the forensic record behind the per-need `[action.build]` options in `effected.toml`: when `ignore` is required, why `nativeDynamicImports` has no counterpart under the rolldown bundler, and how the recorded cases were diagnosed.
