# `workspace-shell` (Orca-style Worktree Workspace UI for T3 Code)

A strangler-pattern UI shell that makes **Git worktree workspaces** the top-level primitive in T3 Code while reusing T3 Code's native `ChatView`, Diff/Files/Preview panels, and Terminal drawer.

## Architecture (Built for Easy Upstream Updates)

- **Upstream footprint:** Only [`apps/web/src/components/AppSidebarLayout.tsx`](../components/AppSidebarLayout.tsx) is modified (+17/-2 lines) to toggle between `WorkspaceSidebar` + `WorkspaceMainChrome` and upstream `ThreadSidebar`.
- **Single boundary adapter:** [`t3Adapter.ts`](./t3Adapter.ts) is the *only* file that imports T3 Code's internal stores, hooks, and runtime types. All UI components (`WorkspaceSidebar`, `WorkspaceHeader`, `WorkspaceShell`) consume plain types from `t3Adapter.ts`.
- **Instant toggle:**
  - Press **`Ctrl+Shift+O`** (or `Cmd+Shift+O` on macOS) to toggle between **Workspaces UI** and **Classic T3 UI**.
  - Or pass `?ui=workspace` / `?ui=classic` in the URL.
  - Or click **Classic UI** (top of workspace sidebar) / **Workspace UI** (bottom-right pill in classic mode).

## Updating After a New T3 Code Release

```bash
git fetch upstream
git rebase upstream/main
pnpm install
.\node_modules\.bin\effect-tsgo tsc -p apps/web/tsconfig.json --noEmit
```

If upstream renamed an internal hook or store field, TypeScript will report it exclusively in `t3Adapter.ts` (or the 17-line hook in `AppSidebarLayout.tsx`).
