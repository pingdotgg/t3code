# OpenRouter keyring

Install and enable **OpenRouter keyring** in **Settings → Plugins**. On that
environment's server, add the binding to its `settings.json`:

```json
{
  "pluginProviderTools": {
    "openrouter-keyring": {
      "openRouter": [
        {
          "instanceId": "opencode",
          "secret": {
            "provider": "personal",
            "reference": "op://Personal/OpenRouter/credential"
          }
        }
      ]
    }
  }
}
```

Configure `personal` as a secret provider in that environment and replace the
reference with the OpenRouter key you stored there. Add the new field to the
existing settings rather than replacing the document. The binding supplies
`OPENROUTER_API_KEY` to the OpenCode account. Disabling the plugin restores the
account's previous configuration. An admin policy that locks the account's environment or
its OpenRouter key takes precedence.

Local plugin installations can continue to declare bindings in
`contributes.providerTools.openRouter`.

Based on the [OpenCode credential manager fork](https://github.com/yappologistic/t3code/commit/1b03d8c993d0b60221bbbc7d02631550dae45f74).
