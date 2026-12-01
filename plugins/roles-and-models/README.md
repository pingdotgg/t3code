# Roles and models

Install and enable **Roles and models** in **Settings → Plugins**, then add
`pluginProviderTools` to the environment server's existing `settings.json`.
A role applies when a local `delegate_task` request names it. A project-specific
entry takes precedence over an environment entry for the same role. An
explicit model or provider in the request takes precedence over the configured
selection. The optional `mode` field accepts `prefer` or `always` and appears
in the orchestration capability listing for the configured role.

```json
{
  "pluginProviderTools": {
    "roles-and-models": {
      "roles": [
        {
          "role": "review",
          "selection": {
            "instanceId": "codex",
            "model": "gpt-5.4"
          },
          "instructions": "Review the changed behavior and report reproducible findings."
        }
      ]
    }
  }
}
```

Disabling the plugin restores ordinary model selection for new delegated tasks.
Local plugin installations can continue to declare role entries in
`contributes.providerTools.roles`.

Based on [Roles and models](https://github.com/0xBreadguy/t3code/blob/roles-preview/docs/user/roles.md)
in the fork.
