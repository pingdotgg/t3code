# Server optimization measurements

## Baseline

Measured on Beast (x86_64 Linux, Rust 1.99.1), source revision
`03a5422c99`. The [benchmark instructions](../tools/bench/README.md)
describe the workload and measurement boundaries. All memory figures here
exclude the replay child. Release builds use musl unless otherwise stated.

| Metric | Initial observation |
| --- | ---: |
| Clean four-job release build | 277.47 s |
| Stripped release executable | 36,669,720 bytes |
| Cold process start, ten fresh states, median (range) | 89.03 ms (44.63–118.95) |
| Idle RSS / Pss_Anon at one second, ten starts, medians | 25,432 / 4,468 KiB |
| After pairing, ten recorded turns and 600 measured RPCs, RSS / Pss_Anon | 34.0 / 10.8 MiB |
| After 120 s idle with subscriptions open, RSS / Pss_Anon | 34.1 / 10.9 MiB |
| Peak live heap, GNU release under DHAT, same turns and RPCs | 8,906,248 bytes |
| Allocation count, same DHAT run | 1,610,525 |
| Physical Rust lines, all 20 crates | 380,242 |

The [repository harness observations](optimization-baseline.ndjson) include all ten startup samples, per-run percentiles, memory samples and the GNU DHAT result.

The first RPC measurements used 120 requests per method. Two runs show
the observed variation. The second ran during profiling and compilation.
The host was shared during the build and startup samples. These observations
cannot establish a small relative change in latency or build time.

| Operation | Prototype p50 / p99 (ms) | Repository harness p50 / p99 (ms) |
| --- | ---: | ---: |
| terminal.write | 0.162 / 0.257 | 0.167 / 4.100 |
| server.reportClientActivity | 0.112 / 0.167 | 0.137 / 2.186 |
| orchestration.dispatchCommand (visit) | 1.345 / 3.508 | 1.781 / 21.960 |
| review.getDiffPreview | 12.120 / 24.346 | 17.444 / 68.577 |
| vcs.listRefs | 8.937 / 15.358 | 13.702 / 67.818 |
| Visit sent through delivery on both subscribed streams | 42.619 / 44.077 | 43.836 / 63.873 |

### Rust lines by crate

| Crate | Lines |
| --- | ---: |
| conn-contract | 31555 |
| conn-devices | 8532 |
| conn-engine | 68275 |
| conn-features | 13064 |
| conn-files | 9461 |
| conn-gateway-api | 11148 |
| conn-mcp | 29561 |
| conn-preview | 8467 |
| conn-provider | 1888 |
| conn-provider-acp | 27714 |
| conn-provider-claude | 26040 |
| conn-provider-codex | 21943 |
| conn-provider-support | 5469 |
| conn-server | 70176 |
| conn-source-control | 21909 |
| conn-source-control-core | 1643 |
| conn-support | 3309 |
| conn-terminal | 4429 |
| conn-vcs | 15181 |
| conn-wire | 478 |

## Ranked experiments

1. **Main listener, conn-server.** A visit took 1.35 ms to acknowledge but
   42.62 ms to reach both subscribers (medians). The main listener sets
   keepalive, while managed ingress also disables Nagle. Test TCP_NODELAY on
   the main listener. Roughly 40 ms of delivery latency is available to
   investigate. The difference is an upper bound, not a measured saving.
   Check throughput, CPU, and unchanged client event sequences.
2. **Inherited Git environment, conn-vcs.** In the exploratory full-workload profile, of 1,593,386 allocations, 94,751
   (5.95%) had unset_inherited_repository_env as the first server-owned
   frame. It copies the whole process environment to find six selectors.
   Test looking up the six names directly. Preserve non-Unicode values and
   variables supplied explicitly by the caller.
3. **JSON reads, conn-engine.** store::parse appeared as the first owned
   frame for 107,051 allocations (6.72%). Profile individual SQLite reads
   before changing one. The function constructs the returned JSON, so only
   a subset of that total is removable. A change to projections carries
   more parity risk than the first two experiments.
4. **Stream envelope, conn-engine.** streams::event_item accounted for
   23,419 allocations (1.47%). It owns the event before wrapping it in
   json!. Test moving the owned event directly if related envelope sites
   bring the expected gain above the stopping threshold.
5. **Duplicated conversions.** A cross-crate scan for identical windows of
   12 nonempty code lines found three overlapping windows in pull request
   key conversion in conn-engine and conn-mcp. Also inspect the status
   and session pairs in the Claude and Codex crates. The largest textual
   overlap was between test capabilities in conn-provider and the real
   Claude provider. Sharing that fixture could weaken independent tests.
   No runtime savings have been demonstrated for these matches.

A GNU perf sample of the ten-turn RPC workload recorded 130 samples.
malloc had eight self samples and cfree had three. The allocation counts
above come from DHAT on the full workload. Counts by first owned frame are
disjoint and exclude stacks where DHAT did not resolve an application frame.

Cargo bloat attributed 5,762,140 bytes to conn-engine and 5,156,760 to
conn-server out of 22,659,287 bytes of musl executable text. Cargo llvm-lines
on the conn-server library counted 3,177,966 lines of release IR. The largest
specialization accounted for 5,627 lines (0.18%); it deserializes the thread
shell. Neither number by itself establishes removable binary size.
