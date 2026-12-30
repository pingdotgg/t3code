# Performance regression checks

One benchmark per surface, a CI gate on wire size, and a startup profiler:

| Checks                 | Run                      | Source                                                                                     |
| :--------------------- | :----------------------- | :----------------------------------------------------------------------------------------- |
| Server process         | `vp run report:server`   | [`scripts/metrics/server`](../../scripts/metrics/server)                                   |
| Web client             | `vp run report:client`   | [`scripts/metrics/web`](../../scripts/metrics/web)                                         |
| Wire transfer (RX+TX)  | `vp run report:wire`     | [`scripts/metrics/wire`](../../scripts/metrics/wire)                                       |
| Thread payload budgets | server test suite        | [`apps/server/benchmarks`](../../apps/server/benchmarks) `TransferBudget*`                 |
| Web startup chunks     | CI (`ci.yml` Build job)  | [`apps/web/scripts/verify-eager-chunks.ts`](../../apps/web/scripts/verify-eager-chunks.ts) |
| Cold start             | `vp run profile:startup` | [`scripts/profile-startup.mjs`](../../scripts/profile-startup.mjs)                         |

Each benchmark takes `run`, `ab <checkoutA> <checkoutB>` and `compare`, and `--help` says what
each case measures. Isolated runs on a loaded machine say nothing: compare refs with `ab` on one
machine, which alternates them (A B, then B A) so drift lands on both sides.

[`scripts/metrics/core`](../../scripts/metrics/core) is what the benchmarks share: the alternating
rounds, the machine watcher that warns when other processes competed with a run, the bootstrap
comparison and A/A noise floors, the fake GitHub, and the 40-file branch the web runs
seed. A benchmark imports shared code from `core`, never from another benchmark.

## Wire and payload budgets

Payload budgets are enforced in
[`transferBudgetV2.integration.test.ts`](../../apps/server/benchmarks/transferBudgetV2.integration.test.ts)
(whose opt-in objects are typed `Required` against contracts so new client opt-ins must be tested)
and reported on PRs by `TransferBudgetReport.integration.ts`. Broad bidirectional (RX + TX) wire
transfer across real HTTP, SSE, and WebSocket handlers (in both `remote` compressed and
`uncompressed` modes) is enforced in
[`wireTransferBenchmark.integration.test.ts`](../../apps/server/benchmarks/wireTransferBenchmark.integration.test.ts),
and client-side subscription, prefetch, Ack, and refetch efficiency is enforced in
[`wireEfficiency.test.ts`](../../packages/client-runtime/benchmarks/wireEfficiency.test.ts). Run
`vp run report:wire run --out <path>` and `vp run report:wire compare <before> <after>` locally
whenever changing wire schemas, RPC streaming, compression, config/settings/shell sync, or client
query/subscription wiring.

Core wire invariants:

- **Bounded windows.** Cold opens, history pages, and resume catch-ups enforce byte and row bounds
  before decoding full payloads, and exclude finished runs and duplicate message tables outside the
  active window.
- **Skipped rows are a gap, not a load.** Reaching an old entry by loading every row after it costs
  seconds on a long thread, so a client that sends `detach` gets the page around the entry and
  records the rows it skipped as a gap
  ([`threadHistoryMerge.ts`](../../packages/client-runtime/src/state/threadHistoryMerge.ts)). A
  cold open whose newest turn is longer than the window does the same for a client that accepts
  `historyGapCursor`: it gets the turn's prompt, a gap, and the turn's latest rows. Only a timeline
  that draws gaps may ask: the web chat view does (`TimelineHistoryGaps`).
  Pages beside a gap are placed by turn-item ordinal, so the server never detaches a thread that
  shows a fork's ancestry. Rows below a jump's gap can start mid-run, with their prompt unloaded.
- **No raw tool bodies on thread snapshots.** Raw command output, dynamic-tool result bodies, and
  inline file-change bodies are omitted at the wire boundary (diffs and explicit transcript exports
  fetch full data on demand).
- **Live command output bypasses orchestration events.** Adapters stream raw command output to
  [`CommandOutputHub`](../../apps/server/src/orchestration-v2/CommandOutputHub.ts) ahead of event
  ingestion, and clients subscribe only while a command row is expanded. Never route output deltas
  through `turn_item.updated`—a busy command would flood the event store and stall every thread.
- **Incremental shell sync.** Initial shells send active navigation rows only (omitting archived
  rows, idle subagents, and older settled threads), and resumes send deltas rather than full
  snapshots.

## Server process metrics

`report:server` measures server CPU, wakeups, RSS, heap, and first-request latency against a fake
Anthropic API and the real `claude` CLI:

- Use `scaling` to separate per-thread cost from fixed server overhead, and `--soak <minutes>` to
  spot rising heap slopes (leaks). A leak only shows in code the soak drives, so give a new
  subsystem with long-lived state a part in its workload.
- Steer server work by `working`: many worktree threads editing files at once with one client
  subscribed to all of them. Turns per minute that stay flat as threads are added mean the
  server, not the agents, is the bottleneck.
- Upper bounds no user hits daily, such as 20 clients reconnecting at once, run only with
  `--stress`; the default reconnect is a user's 3 devices holding 10 threads each.
- `--quick` shortens every window for a per-PR or nightly check; `compare` refuses to mix quick
  and full runs. `--help` says which scenario to trust for what.
- Test macOS, Windows, and Linux with `--no-agent-scope`: Linux systemd agent scopes mask
  per-process polling paths that other platforms run.

## Client switch metrics

`report:client` builds the web app for production, seeds a server with replayed threads (no paid
model), a large diff, a pull request on a fake GitHub and a local page, and drives headless Chromium
like a person. `--help` lists the cases and groups `--cases` takes. It launches Playwright's
Chromium headless shell, which installing dependencies does not download; install it once per
machine for the pinned `playwright-core` with `node scripts/node_modules/playwright-core/cli.js
install --only-shell chromium`.

- The harness, seed and replay agent come from the script, so an older checkout works as A; a case
  it cannot run is skipped and named. `compare` refuses files whose workload (cases, rounds, long
  thread length) differs, and takes each run's median as one sample: samples from one page are not
  independent, so it gates only with 2+ runs a side.
- `--loads thread,welcome` measures cold and cached page loads. Compare script counts and
  unpacked KiB to catch bundle growth. Use `--loads none` to skip page loads.
- **Switches** are sidebar clicks from a small hub thread. A case's first visit and its revisits
  are separate metrics, since a first visit is the thread's first open in that page. Paints under
  Event Timing's 16 ms threshold count as 16 ms.
- Panel cases also record the open surface's DOM size, which is deterministic;
  `*.census.json` in the artifacts says what dominates it.
- Memory (heap and DOM after GC) is sampled on load, after the first visits, and after every
  measured round has run, not per switch. Renderer CPU is sampled while the working thread streams
  its replayed turn; a window the turn ended before or during is skipped and named. `--soak <n>` repeats every
  case n times and fits heap, DOM and listener growth per iteration over the soak's later half. It
  runs in a second browser with V8's compiling tiers off: compiled code keeps growing for dozens of
  iterations as more functions get hot, which reads as a leak when it is only warm-up.

`--renders` counts React commits and component renders per step, the subtrees React bailed out
of not counted, with the top components and a cause per render (`mount`, `state#<hook slot>`,
`props:<changed keys>`, `parent-same-props<-Parent`, `context`). It also counts them in the two
streaming windows, where nothing is clicked or typed; their CPU then includes the probe, so
`compare` leaves it out. Step and switch counts barely move between runs, so `compare` gates on
them and they catch what timing noise hides. A window's count follows how many of the replay's
bursts it catches, which varies run to run; `compare` gates on it all the same, so trust it only
across repeated runs or with `noise` floors.
The probe slows commits, so compare renders runs with renders runs. Names need `--unminified`;
`--slot-diff A,B` diffs those components' changed hook slots into `renders.ndjson`.

`--trace` traces one extra round with a CPU profile and maps it through the build's sourcemaps.
Per step, the task that ran its input splits into forced style and layout (top call sites at the
end) and JS: self time by package, then inclusive time by source file and by library, each counted
once per sample, since summing nested frames counts a library many times. Long tasks before the
step settled follow with their top sources. A keyboard shortcut usually renders in a later task,
so read its long tasks, not its input task.

`noise <ab dirs of one checkout against itself> --out floors.json` measures each metric's A/A
spread and writes a floor per metric, and which are too noisy to gate on; pass it to `compare` or
`ab` with `--floors`. Calibrate per machine; without floors, defaults apply.

## Persistence and background work invariants

- Event-store sequence cursors and startup recovery candidate selection must seek indexes rather
  than scan retained history or decode completed threads just to discover no work remains.
- Trace and provider logs must use asynchronous, serialized writes and rotation—synchronous appends
  stall the server event loop on slow disks (especially Windows).
- Background awareness and settlement work must coalesce per thread and ignore high-frequency
  transcript/tool-output deltas.
