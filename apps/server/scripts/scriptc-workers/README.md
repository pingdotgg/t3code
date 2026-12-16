# scriptc worker compilation

Compiles server worker entries to zero-dependency native binaries with the
beta scriptc compiler (espetro/scriptc develop).

## Recipe

```
SCRIPTC_CLI=/path/to/scriptc/packages/cli/dist/main.js \
node apps/server/scripts/scriptc-workers/compile-worker.mjs <entry> <out-dir>
```

`SCRIPTC_CLI` is required because the compiler is still a beta external tool.

`<out-dir>` must live inside `apps/server` — Node-island resolution walks up
from the bundle for real `node_modules`, so symlinked scratch dirs do not
work. `SCRIPTC_LIBNODE` must point at a libnode pack (or be installed at the
default npm-global location) for islanded dependencies to embed.

## Verified evidence (2026-12-12, linux-x64)

claude-history-worker, bundled with `@anthropic-ai/claude-agent-sdk`,
`effect`, `@effect/*` external:

| measure                                  | native binary  | Node control             |
| ---------------------------------------- | -------------- | ------------------------ |
| `getSessionMessages` nonexistent session | `[]`           | `[]` (byte-identical)    |
| startup wall                             | 0.22s          | 0.34s                    |
| peak RSS                                 | 98MB           | 127MB                    |
| artifact                                 | one 113MB file | node + node_modules tree |

The SDK runs in a Node island embedded in the binary (scriptc selects it
automatically: its `createRequire` use is outside the compilable subset);
effect compiles statically.

## Probe-patch inventory

Each patch in the compile script maps to a known scriptc gap — remove them
as upstream lands fixes:

1. esbuild `__toESM` interop made identity: island module objects are
   native proxies answering direct property access but not
   `getOwnPropertyNames` / `defineProperty` (SC2020).
2. typed-array prototype descriptor read: constructor prototypes not
   materialized (vercel-labs/scriptc#5431).
3. per-bundle tsconfig with `noImplicitOverride: false`: esbuild erases the
   `override` keyword the checker wants annotated.

Flattened-JS inputs hit inference walls on effect-heavy code when the deps
are _inlined_ — keep them external so they compile as proper typed packages
or island. That is why the externals list matters.
