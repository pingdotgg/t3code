---
name: react-nitro
description: Find and use the React Nitro SDK package docs when building features or configuring builds in a React Nitro app.
---

From the app root, locate the installed CLI package:

```sh
bun -e 'const manifest = require.resolve("react-nitro-cli/package.json"); console.log(manifest)'
```

Read `package-docs.md` next to that manifest to find the SDK packages relevant to the task, including optional packages. Use the package names and descriptions in that index to match the requested feature to its documentation.

Before using a package API, read the relevant sections of its `README.md` next to the resolved package manifest. For packages declared by the app, use `require.resolve("<package>/package.json")` from the app root. For packages provided through the SDK, use `createRequire(cliManifestPath)` from `node:module` to resolve them from the installed CLI, or anchor it at the manifest of the SDK package that declares the dependency.

For a package the app and SDK have not installed, use the versioned npm link in the index to read its README and check the installation and native setup it needs.
