# Linux server benchmark

Run from apps/conn-server on x86_64 Linux. Use the pinned Rust toolchain, musl-gcc,
Python 3 and Node 24 with node:sqlite. Use the same machine and tool versions for
both revisions. Keep the load and memory runs separate from profiling.

```sh
python3 tools/bench/build.py /tmp/conn-bench-target
binary=/tmp/conn-bench-target/x86_64-unknown-linux-musl/release/conn-server
node tools/bench/startup.mjs "$binary"
node crates/conn-server/tools/memory-flow.mjs "$binary" 10 10 120 --recorded
```

Build time covers a four-job build with an empty target directory and an existing
Cargo download cache. Line counts include Rust tests, fixtures written in Rust and
generated Rust under each crate. Startup runs ten times, each with new state,
and measures spawn through the first decoded environment response. The kernel
keeps its file cache. The startup probe reads smaps_rollup one second later.

The load opens the WebSocket streams used by a paired client. The production
Codex adapter runs a local replay executable with ten copies of the simple
app-server recording. Each copy gets its own thread and turn IDs. The server
uses one provider process with one initialization handshake. The harness
checks ten completed runs and the recorded assistant replies in SQLite.

After the turns, the client measures the five most frequent unary RPCs in the
checked-in client sessions. It sends 120 requests per method sequentially.
Each thread visit also measures the time from sending the command until the
thread stream and shell stream both deliver the matching sequence. Times
include transport and the client event loop. The two percentiles use nearest
rank. Memory samples use the server PID alone. The streams stay open during
the final 120 seconds.

For peak live heap and allocation count, build the same source for GNU with
symbols and run the workload under Valgrind DHAT. The installed Valgrind 3.26
intercepts allocations in the dynamic GNU executable. A static musl control
that allocated 123,456 bytes reported zero allocations under DHAT.

```sh
CARGO_PROFILE_RELEASE_STRIP=false cargo build --locked --release -j4 -p conn-server
CONN_BENCH_DHAT="$PWD/target/server.dhat" node crates/conn-server/tools/memory-flow.mjs \
  target/release/conn-server 10 10 120 --recorded
```

CONN_BENCH_VALGRIND can name a local Valgrind executable. The harness sums
the live bytes at global peak and the total allocations over DHAT program
points. Use the musl run for RSS and latency. Record machine load and repeat
the uninstrumented runs before comparing revisions.
