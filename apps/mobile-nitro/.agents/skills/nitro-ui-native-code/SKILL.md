---
name: nitro-ui-native-code
description: Create or extend app-local iOS and Android Nitro modules and native views when an app feature needs native functionality missing from the framework.
---

Locate the installed CLI package from the app root:

```sh
bun -e 'const manifest = require.resolve("nitro-ui-cli/package.json"); console.log(manifest)'
```

Read `skills/nitro-ui-native-code/SKILL.md` alongside that `package.json` and follow it. The installed skill covers `nitro-ui module FeatureName`, Swift and Kotlin implementations, native view integration and validation, and upgrades with the SDK.
