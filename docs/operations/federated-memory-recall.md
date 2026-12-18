# Select a planner for automatic memory recall

The server uses its built-in planner unless the operator sets `T3CODE_PROJECT_MEMORY_PLAN` to the absolute path of a trusted local Module Federation Node container (`.cjs`). This runs code with the server's privileges. Keep the entire build in a directory controlled by the operator and outside project workspaces. The selection applies to all projects on that server. Each call handles one project's candidates.

## Build the TraceDecay planner

Set `TRACEDECAY_ROOT` to an absolute path to a trusted TraceDecay checkout. From the T3 Code root after `vp i`, run the following to build a separate container. The web workspace supplies Rspack. The build reads only the planner module from TraceDecay and needs no feature runtime or artifact server.

```sh
RECALL_DIR="$(mktemp -d)"
(
  cd apps/web
  node --input-type=module - "${TRACEDECAY_ROOT:?}/plugin/t3/src/recall/memory.ts" "$RECALL_DIR" <<'JS'
import { rspack } from "@rsbuild/core";
const [source, path] = process.argv.slice(2);
rspack({
  mode: "production",
  target: "node",
  entry: {},
  devtool: false,
  output: { path, chunkFilename: "[id].[contenthash].cjs" },
  module: {
    rules: [{
      test: /\.ts$/,
      loader: "builtin:swc-loader",
      options: { jsc: { parser: { syntax: "typescript" } } },
    }],
  },
  plugins: [new rspack.container.ModuleFederationPluginV1({
    name: "memory_plan",
    filename: "remoteEntry.cjs",
    library: { type: "commonjs-module" },
    exposes: { "./t3/project-memory-plan/v1": source },
  })],
}, (error, stats) => {
  if (error || stats.hasErrors()) throw error ?? new Error(stats.toString());
});
JS
)
export T3CODE_PROJECT_MEMORY_PLAN="$RECALL_DIR/remoteEntry.cjs"
```

Start the server from that shell. For a persistent installation, copy the whole output directory including its chunks to a private location and update the path. Restart after changing the selection or replacing a build. Unset the variable and restart to restore built-in recall.

## Contract and failures

The container exposes `./t3/project-memory-plan/v1` with a named `planMemory` function and no shared dependencies. T3 sends `operation: "recall"` and an array of anonymous statistics for the bounded candidates in trust and recency order. Each row contains only `queryCoverage`, `factCoverage`, `matches`, `longCjkMatch`, and `restated`. T3 retains the query, facts, citations, identities, and all storage and curation responsibilities.

Return one `{ index, eligible }` per candidate in preference order. A planner can withhold a match. T3 rejects an incomplete or invalid permutation and any attempt to admit an ineligible match. T3 still checks sources, human support, and the turn budget.

If the selected planner cannot load, fails, times out, or returns an invalid plan, the turn continues with a `recall_failed` omission. T3 skips automatic recall for that turn without retrying with the built-in planner. Explicit search and manually attached knowledge are independent.
