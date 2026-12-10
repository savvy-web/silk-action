# Documentation

- [The contract](./04-contract.md): the plan, event and result documents: their fields, the setup and cache sections and every way setup can fail, where the committed JSON Schema documents live and how `$schema` names them, the routes and headers the bot serves, the versioning rule, and when to drop `drift: "open"`.
- [Bundler notes](./03-bundler-notes.md): the forensic record behind the per-need `[action.build]` options in `effected.toml`: when `ignore` is required, why `nativeDynamicImports` has no counterpart under the rolldown bundler, and how the recorded cases were diagnosed.

The repository's overview is the [README](../README.md). Conventions for contributors are in the `CLAUDE.md` files at the root, in `src/` and in `__test__/`.
