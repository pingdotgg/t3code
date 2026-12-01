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

## Linux release packaging

On the Git selector source, packing relative relocations reduced the shipped
x86-64 musl binary from 36,665,624 to 33,720,672 bytes (8.03%). Both Linux
tarballs passed the packaging smoke check. Their sizes were 14,892,931 and
14,265,675 bytes, saving 627,256 bytes (4.21%). The packed tarball contained
the exact executable produced by the clean build. It retained static PIE, a
non-executable stack and RELRO. The packed relative relocation table occupied
26,440 bytes. The four-job clean production build took 521.62 seconds on
shared Beast. Ten fresh starts had median RSS of 22,650 KiB, anonymous PSS
of 4,498 KiB, and readiness of 52.76 ms. The release completed ten recorded
turns and 600 RPCs. RSS / anonymous PSS were 31.1 / 10.9 MiB after load and
24.7 / 6.5 MiB after 120 idle seconds. File-backed pages can be reclaimed
under host pressure. All 39 provider authentication comparison checks passed.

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

### Move owned event values in conn-engine

Three hot constructors already own the value they insert. Moving it into
the finished object avoids serializing it into a second JSON tree.
With identical recorded fixtures, the two implementations emitted the same
367,508 bytes of stored event JSON, 383,002 bytes of stream event JSON and
418,160 bytes of shell updates (390, 390 and 208 records respectively).

On the ten-thread workload, GNU DHAT reported 1,462,121 allocations and
365,960,903 allocated bytes, versus 1,569,168 and 384,374,347 for the
preceding packaging candidate. Peak heap was 8,476,663 versus 8,418,360
bytes (+0.69%). Relative to the repeated selector control, which builds
the same Rust logic for GNU, allocation count fell 4.09%. DHAT stacks that
included the JSON value serializer and one of the three changed functions
fell from 64,221 allocation calls to 10,427, counting each call once.
The stripped musl executable remained 33,720,672 bytes. Clean builds took
521.62 seconds before and 523.54 seconds after on shared Beast. The engine
added five physical Rust lines.

The full workload rejected this change. Median diff-preview p99 across three
paired runs rose from 172.20 to 334.30 ms. Two concurrent comparisons on
swapped core sets gave 85.5/177.5 and 131.9/222.1 ms (control/candidate).
One control/control pair also had large tail variation. A separate run
gave both servers the same Git repository and CPU affinity. It alternated
the order of 20 pairs of 40 diff-preview calls after ten recorded turns.
Across 800 successful calls per executable, p50 was 34.98/36.40 ms and
p99 was 175.62/320.48 ms. Both servers exited successfully. The allocation
gain was repeatable, but the latency gate failed. The three production
constructor changes were reverted. The cause of the higher tail is unknown.

### Shell snapshot arrays

The packed control made 37,980 allocations on stacks containing both the
shell snapshot constructor and the JSON value serializer (2.42% of all
1,569,168 calls). They allocated 3,346,440 bytes in total. A deeper selector
profile attributed 33,325 of 1,506,617 calls (2.21%) to the same pair of
frames. These counts identify the opportunity before changing the constructor.

A probe built one snapshot from ten distinct recorded thread rows and one
fixture project. Moving the two owned arrays into their existing object
positions reduced construction from 983 allocation calls to eight. Both
versions produced the same 18,997 bytes, SHA-256
`dfe653d4bb1ec505785f07900e127da50ca9586bb716491c89df51509a468e68`.
The probe excluded fixture parsing from its count. Whole-server measurements
use the restored control after the event-envelope change was reverted.

Two whole-server DHAT comparisons used ten recorded turns and the same
RPC workload. On the restored base the candidate removed all 33,798 calls
on snapshot serializer stacks. Total allocations fell from 1,504,249 to
1,443,659 (4.03%) and total allocated bytes from 374,988,069 to 366,875,379
(2.16%). Peak heap rose from 8,583,802 to 8,932,597 bytes (4.06%).
At global peak, live bytes on snapshot stacks fell from 92,570 to 5,725.
Higher live allocations elsewhere outweighed that local saving in this run.
The measurement does not establish why the global peak rose.

On the earlier owned-JSON base, total allocations fell from 1,462,121 to
1,391,467 and peak heap rose from 8,476,663 to 8,743,216 bytes (3.14%).
Reject the candidate because neither comparison passed the whole-process
peak heap gate. The original constructor was restored.

### SQLite statement preparation

The deeper selector DHAT run had 407,919 allocation calls with SQLite
statement preparation on the stack. Of those, 182,583 had
`conn_engine::shell::one` as the first engine or server frame. This is
12.1% of the 1,506,617 allocations in that run. The helper calls
`Connection::query_row`, which prepares its SQL on each call. The writer
already has a 64-entry prepared statement cache. Test reusing it for this
helper after the event ownership trial. The count is an upper bound. Measure
retained statement memory, cache eviction and the full workload before
acceptance. Keep the SQL, parameter binding and row decoding unchanged.

An isolated probe ran the pending request and pending secret queries from
`shell::one` on the repository's entities table and waiting-secrets index.
Each run issued 10,000 queries across ten thread IDs, checked 5,000 returned
bodies and observed 5,000 absent rows. In uncached/cached/cached/uncached
order it took 363/195/206/602 ms. SQLite reported 7,744 retained statement
bytes with the cache and zero without it. This probe covered two queries.
It does not measure the server's full cache occupancy.

A second probe used the production entities table and its indexes. It
prepared and executed each of the seven queries used to build a shell row
on an empty table. SQLite reported 72,448 bytes of retained statement
memory. The latest, active and activity run queries used 19,400, 12,752
and 12,776 bytes. The latest user and authored message queries used 9,768
and 10,008 bytes. The pending request and secret queries used 2,864 and
4,880 bytes. This measures the prepared statements in isolation.

The recorded ten-thread workload compared the owned-JSON build with the
same build using cached statements in `shell::one`. Both completed ten turns.

| Metric | Control | Cached |
| --- | ---: | ---: |
| Allocation calls (GNU DHAT) | 1,462,121 | 1,286,265 |
| Total allocated bytes | 365,960,903 | 332,948,151 |
| Bytes live at peak | 8,476,663 | 8,568,950 |
| Musl executable bytes | 33,720,672 | 33,720,672 |
| Clean build seconds | 523.54 | 597.29 |
| Median startup over ten launches, ms | 97.39 | 87.01 |
| Median startup RSS / anonymous PSS, KiB | 22,810 / 4,658 | 22,650 / 4,498 |
| Post-load RSS / anonymous PSS, MiB | 31.4 / 10.9 | 31.4 / 11.0 |
| After 120 idle seconds, RSS / anonymous PSS, MiB | 31.4 / 11.0 | 31.4 / 11.0 |

The first DHAT run saved 175,856 allocations and raised peak live memory
by 92,287 bytes. A second pair measured 1,429,040 allocations in the
control and 1,231,761 with caching. Peak live bytes were 8,884,623 and
9,034,828 respectively. Both pairs reduced allocations and raised peak
live memory. These runs used the subsequently rejected owned-JSON build
as their common base. Acceptance requires a fresh comparison on the restored
serialization code. Build and startup times above are single batches on
shared hardware.

On the restored base, the cached executable stayed at 33,720,672 bytes.
The clean build took 618.18 seconds. After ten turns, RSS and anonymous
PSS were 31.3 and 10.9 MiB. After 120 idle seconds they were 22.5 and
2.1 MiB. The first ten launches in separate batches took 52.76 ms for
the control and 101.04 ms for the candidate (medians). Across 40 launches
per binary, interleaved ABBA on the same CPU cores, the medians were
86.73 and 75.15 ms. Both had median anonymous PSS of 4,308 KiB.

Median startup RSS rose by 2,468 KiB in that interleaved trial. A follow-up
read each process's Linux memory mappings across ten launches per executable
and ten more per byte-identical copy. The original control and candidate
had median RSS of 25,204 and 22,462 KiB. The fresh copies measured 28,166
and 28,148 KiB, both with 25,444 KiB resident in the executable mapping.
The direction of the original RSS difference did not reproduce.

The restored-base DHAT run reduced allocation calls from 1,504,249 to
1,291,322 (14.16%) and total allocated bytes from 374,988,069 to
333,993,843 (10.93%). At peak the candidate retained 8,967,622 bytes,
up 383,820 bytes (4.47%) from 8,583,802. Allocations with SQLite prepare
frames fell from 230,969 to 131,515, while live bytes from those frames
rose from 660,200 to 692,872. The peak rose in all three comparisons,
including both runs on the earlier base. Reject caching all seven queries.
The production helper again uses the original uncached call.

#### Borrowing SQLite text during JSON decoding

In the packed control, all SQLite string conversions together accounted
for 5,084 of 1,569,168 allocation calls (0.32%), 5,287,874 of 384,374,347
allocated bytes (1.38%), and 24 bytes live at global peak. The deeper
selector control measured 4,881 of 1,506,617 calls (0.32%) and 5,047,544
of 370,415,967 bytes (1.36%). These include reads outside the JSON decoder.
Borrowing text while decoding can avoid only the temporary input strings.
The returned JSON still owns its keys and values. Defer this change given
the small measured share and the need to preserve decoding errors.

### Rejected experiment: TCP_NODELAY on the main listener

A one-line listener change reduced command-to-both-streams p50 from 43.03–47.11 ms
in three baseline runs to 7.52 ms in the first candidate run. Both stripped
binaries were 36,669,720 bytes. The candidate retained 34.2 MiB RSS after
120 seconds idle.

The socket change also increased CPU per reply when the client pipelined requests.
On loopback an authenticated client sent batches of 64 Effect RPC Ping frames,
waited for all 64 Pong frames, and repeated. After 12 warmup batches it timed
100 batches. The test alternated binaries in ABBA order twice. Linux process
CPU (user + system, 100 ticks/s) was 6–7 ticks for every baseline run and
9–11 ticks for every candidate run. At 600 batches (38,400 replies), the two
baselines used 39 and 40 ticks, and the candidates used 58 and 65 ticks.
The candidate completed the bursts faster, but the per-reply CPU regression
exceeded the variation between repeats. Reverted before committing production code.

### Follow-up allocation measurements

The profile of the repository harness attributed 99,373 allocations to the
inherited Git selector scan, including 87,818 allocating parsed environment
entries. In an isolated GNU DHAT check with 32 environment variables, one
selector set and 1,000 fresh Git commands, scanning allocated 86,012 blocks.
Looking up the six names allocated 6,012. The full process workload must
establish the saving before accepting the change.

Three JSON constructions also warrant a combined experiment in conn-engine.
A GNU DHAT probe replayed 390 stored domain events and 208 shell updates from
the ten-thread load. Each pair used the same input and wrote byte-identical
serialized output, verified with cmp. The only difference was moving the
already-owned JSON value into the object after creating its metadata.

| Object construction | Original allocations | Move allocations | Difference |
| --- | ---: | ---: | ---: |
| Stream event envelope, 390 events | 34,132 | 18,832 | −15,300 |
| Persisted domain event payload, 390 events | 32,564 | 22,804 | −9,760 |
| Persisted shell update, 208 updates | 44,697 | 23,919 | −20,778 |

Together that is 45,838 fewer allocations in the probes, about 2.85% of the
baseline count if each construction runs once per input. The stream can
coalesce updates, so the production saving needs a new workload profile.
Test this before changing SQLite reads. Moving owned JSON preserves the store
schema and avoids introducing a cache or parsing partial projections.

### Duplicate methods and types

An additional Rust syntax-tree scan compared function bodies without whitespace,
comments or function names. Across production files it found 16 groups of exact
matches with at least five lines and 30 tokens, excluding generated functions.
Comparing field names and types found 13 groups of structs in different files
with at least three fields and at least one non-generated definition. These are
candidate counts. Identical tokens in separate modules can call different code.

The largest verified method pair is the 49-line CLI argument tokenizer in
conn-provider-claude/src/launch_args.rs and conn-provider-codex/src/launch.rs.
Both T3 adapters use the same tokenizeCliArgs from @t3tools/shared. Both Rust
crates already use conn-provider-support. Moving the tokenizer there would
remove one complete copy while preserving quoting, escaping and empty arguments.
The two Rust tokenizers returned identical tokens for 7,405 generated inputs.
All 7,381 ASCII cases matched the checked-in TypeScript tokenizer. Nine of
24 targeted Unicode cases already differ between Rust and TypeScript,
including an unquoted nonbreaking space and an escaped byte-order mark.
Preserve the Rust results in the deduplication step. Changing how provider
arguments split is a separate behavior decision. Check both providers'
recorded argv before accepting the move.

A second probe compared the extracted shared function against both original
functions. It enumerated all 41,371 strings of length zero through four
over 14 characters, including quotes, escapes, whitespace, a byte-order
mark and multibyte characters. The encoded token vectors were byte-identical
for every input (481,767 output bytes, SHA-256
`e29bef260fcfa58ccb4b20d6080b10b563c74b7ef76797b882fd729ae7e39325`).

The consolidation removed 49 physical lines from each adapter and added
53 to provider support. The restored production control contained 380,236
Rust lines and the candidate contained 380,191. Both public names re-export
the same function. Its body matches both originals byte for byte.

Both production musl binaries were 33,720,672 bytes. The clean control
build took 521.62 seconds and the candidate took 439.16 seconds on the
shared host. Ten startup samples gave median readiness of 52.76/49.67 ms,
RSS of 22,650/22,698 KiB and anonymous PSS of 4,498/4,674 KiB
(control/candidate). After ten recorded turns, RSS was 31.1/30.4 MiB and
anonymous PSS was 10.9 MiB for both. After 120 idle seconds the values were
24.7/14.1 MiB RSS and 6.5/3.3 MiB anonymous PSS. Host memory pressure
varied. The candidate passed all 18 production provider-instance checks.

Other matches include the bearer extractor in three conn-server modules, and
JSON-to-pull-request key conversion in conn-engine and conn-mcp. Some struct
matches need separate representations. For example, the OAuth request structs
implement Default for omitted fields, whereas the generated contract types
provide different derives. Check actual decoding, defaults and error handling
before treating a matching field list as a replaceable type.

### Git selector candidate

The production workload on Beast reported 1,513,606 allocations, down from
1,610,525 (−96,919, 6.02%). Total allocated bytes fell from 392,587,423 to
376,938,690. Peak live heap was 8,936,095 bytes versus 8,906,248 (+0.34%).
The musl binary shrank from 36,669,720 to 36,665,624 bytes, and conn-vcs
went from 15,181 to 15,175 physical Rust lines.

The first candidate run retained 34.3 MiB RSS and 11.0 MiB Pss_Anon after
120 seconds idle. As a separate parity check, both production binaries answered
vcs.listRefs against the same kind of single-branch fixture with all six Git
selectors set in the server environment. Three had empty values and three had
invalid UTF-8 in their paths. Both returned only the fixture branch, marked
current, and its correct worktree root. Caller-supplied Git variables are
still applied after the inherited selectors are removed.

Three alternating pairs ran the same musl workload on Beast. The table shows
the median of the three per-run percentiles, in milliseconds. Beast also ran
other jobs during the measurements. These timings describe the workload and
host. The allocation count above is the acceptance metric.

| Operation | Baseline p50 | Candidate p50 | Baseline p99 | Candidate p99 |
| --- | ---: | ---: | ---: | ---: |
| orchestration.dispatchCommand | 3.06 | 2.74 | 47.70 | 15.52 |
| Visit to both event streams | 45.46 | 44.34 | 104.56 | 61.64 |
| terminal.write | 0.26 | 0.22 | 9.92 | 4.82 |
| server.reportClientActivity | 0.19 | 0.17 | 7.54 | 5.79 |
| vcs.listRefs | 27.37 | 20.42 | 186.48 | 80.50 |
| review.getDiffPreview | 31.85 | 26.30 | 274.33 | 108.30 |

### Fixed input rule tables

A separate allocator probe parsed the shipped RPC and MCP schemas using
`conn_support::input::Rules::parse`. Changing the three immutable vectors
(fields, members and checks) to boxed slices reduced retained RPC storage
from 326,416 to 234,096 bytes. For MCP the figures were 220,087 and 142,519
bytes. The combined saving is 169,888 bytes if both tables are initialized.
Initial allocation counts stayed at 4,818 and 2,567. Reallocations rose from
551 to 837 for RPC and from 334 to 487 for MCP. The probe used the system
allocator and counted retained bytes as allocated minus deallocated bytes.
The deeper full-workload DHAT trace confirmed that both tables were live at
global peak and at exit. RPC limit stacks retained 326,398 bytes and MCP
input stacks retained 213,847 bytes at both points. The isolated reduction
would be 2.03% of this run's 8,361,067-byte global peak. A whole-server
trial tests whether that saving survives other concurrent allocations.

In the simultaneous 50-frame DHAT comparison, both ten-turn workloads
exited successfully. Rule-parser stacks held 529,893 bytes at the control
peak and 360,879 at the candidate peak (169,014 fewer). Whole-server peak
fell from 8,899,568 to 8,789,246 bytes (1.24%) and exit heap fell from
5,498,745 to 5,420,814 (1.42%). Allocation calls rose from 1,493,075 to
1,495,033 (0.13%) and allocated bytes rose from 367,805,415 to 372,615,274
(1.31%). The standalone run had a higher peak, 8,882,971 versus 8,583,802,
and a lower exit heap, 5,389,189 versus 5,518,006.

The production change was reverted. Both observed exit-heap savings
(1.42% and 2.33%) came with 439 extra initialization reallocations in the
isolated probe. Whole-server peak moved in opposite directions, and the
stripped musl binary stayed at 33,720,672 bytes. The measured peak benefit
did not justify keeping the change.

### Remaining exact method matches

After the tokenizer consolidation, the production-source scan found 15
cross-file groups with identical method bodies under its token comparison.
Counting every repeated definition beyond the first gives 171 physical
lines, 0.045% of the candidate's 380,191 lines. This is an upper bound for
those groups before imports, adapters or differing type requirements.
The largest remaining groups were trimmed-string helpers (35 lines),
currency-symbol predicates (29), and HTTP bearer extraction (16). The scan
excludes generated functions, tests, short bodies and nonidentical
implementations. It does not estimate the cost of structurally similar
code with different behavior.

### Proposal requiring a provider interface change

The public Rust provider session returns a Tokio receiver of owned
`ProviderEvent` values. Each event occupies 1,616 bytes in the GNU release.
With the production Codex channel capacity of 256, an empty channel retained
52,256 bytes. An isolated channel of boxed events retained 800 bytes. It
would allocate separately for each queued event. At the restored control's
global heap peak, five initial event blocks held 258,720 bytes. With five
empty channels the probe predicts a saving of 257,280 bytes, about 3.0%
of that run's peak. Queue occupancy and the cost per event determine the
actual gain. Changing the public receiver item type affects the engine and
provider adapters. Leave that interface change for a separate decision.

Using the same capacity, the probe queued identical background-work events
and measured retained allocations before receiving any. Per-channel savings
fell from 51,456 bytes empty to 38,528 at eight events and 25,600 at 16.
At 32 events boxing cost 256 extra bytes. At 33 it saved 49,584 bytes
because the inline channel needed a second Tokio block. At the capacity
of 256, boxing cost 2,048 extra bytes and one allocation per event.

### Cumulative measurements through the shared tokenizer

These single-run observations compare the original source with the candidate
from PR #529. Beast shared CPU, page cache and swap with other jobs. The
paired comparisons on the individual PRs control for some of that variation.

| Metric | Original | Through #529 |
| --- | ---: | ---: |
| Clean musl build (s) | 277.47 | 439.16 |
| Stripped executable (bytes) | 36,669,720 | 33,720,672 |
| Median process start (ms) | 89.03 | 49.67 |
| Startup RSS / Pss_Anon (KiB) | 25,432 / 4,468 | 22,698 / 4,674 |
| After load RSS / Pss_Anon (MiB) | 34.0 / 10.8 | 30.4 / 10.9 |
| After 120 s idle RSS / Pss_Anon (MiB) | 34.1 / 10.9 | 14.1 / 3.3 |
| GNU DHAT peak (bytes) | 8,906,248 | 9,095,627 |
| Allocations | 1,610,525 | 1,474,461 |
| Allocated bytes | 392,587,423 | 364,915,416 |
| Physical Rust lines | 380,242 | 380,191 |

| Operation (120 each) | Original p50 / p99 (ms) | Through #529 p50 / p99 (ms) |
| --- | ---: | ---: |
| terminal.write | 0.167 / 4.100 | 0.219 / 1.930 |
| server.reportClientActivity | 0.137 / 2.186 | 0.170 / 2.014 |
| orchestration.dispatchCommand | 1.781 / 21.960 | 2.363 / 12.011 |
| review.getDiffPreview | 17.444 / 68.577 | 22.068 / 67.948 |
| vcs.listRefs | 13.702 / 67.818 | 14.878 / 55.700 |
| Visit delivered to both streams | 43.836 / 63.873 | 43.999 / 54.958 |


Four crates account for the 51-line net reduction. Claude and Codex each
fell by 49 lines, shared provider support grew by 53, and conn-vcs fell
by six. The other 16 crates retained their baseline line counts.

### Parity audit observations

The Codex comparison with the checked-in T3 server found 47 frame and result
differences in six rollback scenarios. The other 41 scenarios had zero open
differences. The untouched baseline reproduced all 47 in the same order by
scenario, frame or result, and field. The three named rollback cases had 6,
9 and 6 differences. Their recorded counterparts had 7, 11 and 8.
The Rust provider source is identical in the baseline and Git selector builds.
Before the optimization baseline, commit `deb8a3d85c` ported upstream
`fd9b7e83ec` to make a retry stop at the kept native turn. Its first page
asks for one more turn to include that boundary. The checked-in TypeScript
server still requests the number of turns to drop. With a single recorded
turn per page, Rust follows a cursor for which the stub has no reply.
The comparison records the discrepancy and retains the original expectation.

The Claude model catalog check also reports that the generated catalog is out
of date on both the untouched baseline and the selector build.
The baseline and candidate status probes produced identical differences.
In the Claude disabled, missing-cli, version-fails and version-hangs cases,
the only changed JSON field was the third model's additional `fastMode`
option in Rust. In the Codex models-hang case, Rust's stub recorded SIGTERM
and T3's recorded no signal. The selector change preserves both behaviors.

The selector workspace passed 2,314 tests with 19 ignored across 54 targets,
both in CI and locally. The successful local serial run used a fresh PID
namespace with a child reaper. Earlier shared-host runs hit timeouts and
a GitHub fixture failure. The Orbit flow passed after its release replay
binary was built, and the Claude T3 recorded-session check passed.
The full BeautifulRust lint configuration completed with warnings elsewhere
in the workspace and none on the changed Git selector lines. The standard
workspace Clippy run with warnings denied passed. The direct Claude adapter
comparison also passed, including its additional login-shell environments.

The selector and baseline engine replays each passed 73 of 164 fixture
variants. Both reported the same three unexpected Codex rollback failures.
The standalone Grok ACP comparison matched all 17 scenarios. The two
Antigravity cases reported the same initialization identity differences on
baseline and candidate. The Grok status comparator varied across runs on
shared Beast. Running both Rust probe executables on one retained plan gave
identical status entries in all 14 cases. Provider authentication,
text generation and the environment canary passed.

A repeat GNU selector profile measured 1,524,398 allocations and 8,270,127
peak bytes. The first alternating clean builds took 735.31 seconds for the
baseline and 509.85 for the selector on the shared host. The optimization
claims no change in build speed.
