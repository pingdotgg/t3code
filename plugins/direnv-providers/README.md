# Project direnv for providers

Install direnv on the T3 Code server and review the checkout's `.envrc` before
running `direnv allow`. With terminal operation and provider management access,
install and enable **Project direnv for providers** in **Settings → Plugins**.
Add the absolute path to the environment server's existing `settings.json`:

```json
{
  "pluginProviderTools": {
    "direnv-providers": {
      "direnvProjects": ["/absolute/path/to/checkout"]
    }
  }
}
```

An approved checkout can supply environment variables to new Claude, Codex,
local OpenCode and ACP sessions. Add worktrees separately. The launch keeps
T3 Code's runtime variables, PATH and HOME. Centrally managed environments
skip this hook. Disabling the plugin stops loading direnv in new sessions.

Local plugin installations can continue to declare checkout paths in
`contributes.providerTools.direnvProjects`.

Based on the [provider direnv integration](https://github.com/patroza/t3code/commit/e8612f8ac655d7d2ec3436e736f86ae3d4f8715c).
