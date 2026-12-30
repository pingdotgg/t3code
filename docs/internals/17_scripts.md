# Scripts

Follow [build-npm-launcher.ts](../../scripts/build-npm-launcher.ts).
Use TypeScript on pinned Node, `effect/cli` for arguments and Effect platform services
through `NodeServices` for files, processes and config. Scope resources and export testable
[Effect functions](02_effect-services.md). Guard `NodeRuntime.runMain` with `if (import.meta.main)`.

Exceptions include dependency-free bootstrap shims, workflow helpers in `.github/scripts/*.cjs`
and scenarios run by `e2e`.
