# scriptc worker compilation

Compiles a server worker entry to a native binary with the beta scriptc compiler.
`build-scriptc-island.mjs` calls it for the Claude history worker.

```
SCRIPTC_CLI=/path/to/scriptc/packages/cli/dist/main.js \
node apps/server/scripts/scriptc-workers/compile-worker.mjs <entry> <out-dir>
```

`SCRIPTC_CLI` is required because the compiler is an external beta tool. `<out-dir>` must live
inside `apps/server`: Node-island resolution walks up from the bundle for real `node_modules`, so
symlinked scratch directories do not work. `SCRIPTC_LIBNODE` must point at a libnode pack (or be
installed at the default npm-global location) for islanded dependencies to embed.

Keep heavy dependencies (`effect`, `@effect/*`, the Claude Agent SDK) external: inlined, they hit
the compiler's inference limits; external, they compile as typed packages or run in a Node island.

## Compiler workarounds

Each patch in `compile-worker.mjs` maps to a scriptc gap; remove it when upstream fixes it.

1. esbuild's `__toESM` interop is made identity: island module objects answer direct property
   access but not `getOwnPropertyNames` / `defineProperty`.
2. The typed-array prototype descriptor read is dropped: constructor prototypes are not
   materialized (vercel-labs/scriptc#5431).
3. Each bundle gets a tsconfig with `noImplicitOverride: false`: esbuild erases the `override`
   keyword the checker wants.
