# Provider account pools

Configure at least two provider accounts of the same driver with a model they
both offer. Install and enable **Provider account pools** in **Settings →
Plugins**, then add the pool to that environment's server `settings.json`:

```json
{
  "pluginProviderTools": {
    "account-pools": {
      "accountPools": [
        {
          "members": ["claude", "claude_work"]
        }
      ]
    }
  }
}
```

Use the configured provider instance IDs, and keep the rest of the settings
document intact. If a turn hits a usage limit, T3 Code can resume it once on
a ready account in the pool with the same model and permission mode. Disabling
the plugin ends automatic selection of pool members.

Local plugin installations can continue to declare pools in
`contributes.providerTools.accountPools`.

Based on the [pool settings](https://github.com/ScriptedAlchemy/t3code/commit/8adc7cd96929356953cad222423081e187f66cf3)
and [retry path](https://github.com/ScriptedAlchemy/t3code/commit/e298a0cfe044516fbd11458461e50736ee906869)
in the fork.
