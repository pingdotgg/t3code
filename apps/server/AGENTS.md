# conn-server

Read `docs/status.md` first: it says what is proven, what is not, and what is left, in order.
Update it with every merged step.

The **Conn Server**: a Rust server for Conn clients. It serves the same client contract as the
**upstream T3 server** with a far smaller
memory footprint: about 4.5 MiB idle against about 300 MiB. The T3 server stays as upstream
has it. This server is our own. One server runs in each Orbit container; never design for one
shared server.

Read `README.md` before you change code. It gives the crates, the three interfaces (Provider,
Engine, method table), the wire, and the checks. Each crate has its own `README.md`.

## Rules

1. **Own implementation.** Reproduce behaviour at three boundaries: the client contract,
   `/mcp`, and the provider protocols. Read the TypeScript server to learn what a caller
   expects, then design in Rust. Never translate the Effect code.
2. **Memory first.** One tokio thread, no worker pools. Blocking work runs on
   `spawn_blocking`, never on the runtime thread; `std::fs`, `std::process`, SQLite, `flock`
   and `fsync` count. No cache, buffer, map or queue that grows without bound. Measure before
   and after a change that holds state.
3. **Providers: only the official way, and exactly as the T3 server does.** See
   [Providers](#providers). A difference from the T3 server in how we start or talk to an
   agent is a defect, not a design choice.
4. **Maintained crates.** Prefer a popular, actively maintained crate over our own code when
   its measured cost in binary size and memory is small and it fits the one-thread runtime.
   Check a crate's state on crates.io, not from memory. State each new dependency and why.
5. **A panic stops the server** (`panic = "abort"`). No `unwrap`, `expect`, indexing or
   slicing on a path that outside input can reach: a client, a provider, `git` output, a file,
   a stored row. `unsafe` is forbidden in our code.
6. **Parity is proven, not assumed.** Each feature has a check against the TypeScript server
   or a recording of the real client. A method we do not serve stays unregistered and answers
   "not supported". A capability is advertised only when the server serves it.
7. **Drift is found by the audit.** The files once generated from the Conn monorepo are
   hand-owned now (README.md, "Frozen files"). Upstream changes to their sources reach the
   audit (`tools/audit.sh`, `tools/upkeep/followed-files.txt`), not CI. Change a frozen file
   by hand, with a test.
8. **Checks stay green.** Run `tools/check.sh` before you say that work is done. On a Mac it
   proves macOS only: the compiler and clippy never see code marked for Linux
   (`#[cfg(target_os = "linux")]`). CI runs the same checks on Linux, so read the CI result
   after a push. To run them on a Linux host that has the pinned Rust version as its own
   toolchain, set `RUSTUP_TOOLCHAIN=stable RUSTUP_AUTO_INSTALL=0`, or `rustup` installs a
   second copy.
9. **Commit locally.** The Conn Server lives in the Conn monorepo (`nckrtl/conn`, public),
   in `apps/server`. Push or open a pull request only when Nick asks. Its history up to
   2026-11-15 came from `hardimpactdev/conn-server`, which it replaces.

## Providers

The T3 server is the specification for every provider: the executable, argv, environment,
identity markers, the first handshake, every request we send, the system prompt text, and the
shutdown. Follow it byte for byte where a provider can see it.

| Provider | The official way, as the T3 server uses it | Here |
| --- | --- | --- |
| Claude | Anthropic's Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`), at the T3 server's version | `crates/conn-provider-claude` and the SDK host (`helpers/sdk-host`), a small Node program that the Rust server starts with the first session and stops after the last |
| Codex | `codex app-server`, JSON-RPC over stdio | `crates/conn-provider-codex` |
| Cursor, OpenCode, Muse | The vendor's SDK | Not built. They go in the same Node helper. |
| Grok, Kiro, fx, Antigravity, ACP registry | ACP (Agent Client Protocol) over stdio | `crates/conn-provider-acp`: Grok built and offered by the server (off until settings enable it, as in T3), with `/compact`, background work and subagents; Antigravity (the `agy` CLI) built and offered, off until settings enable it (gaps in the crate README); subagents carried over to a later turn, Kiro, fx and the registry not built. Proofs: its `tools/conformance.mjs`, `tools/antigravity-conformance.mjs`, `tools/probe-conformance.mjs`, the replay in `cargo test`, and the engine's fixture replay |
| Pi | | Out of scope. |

- Never write a vendor SDK's private protocol by hand, and never set an SDK's identity markers
  by hand. If the T3 server uses an SDK, we use that SDK.
- Never read, store or pass on a provider's credentials, and never call a provider's API from
  the server. Only the official binary or SDK does that.
- Review SDK and CLI pin changes against the upstream provider checkpoint.
- A change to a provider needs a comparison of what we send with what the T3 server sends for
  the same input, from recordings or a stub executable. Reading the code is not proof.
- The Node helper is the SDK host, `helpers/sdk-host` (protocol in its `PROTOCOL.md`). It runs
  every vendor SDK; a new SDK provider is one more driver module there, not a second helper.
- The proofs for Claude: `crates/conn-provider-claude/tools/conformance/run.sh` (a stub CLI
  records argv, environment and stdin from both servers; they must be equal) and
  `tools/t3-replay/run.sh` (the T3 server's own Claude transcripts against our session). Rerun
  both on every SDK or CLI change, and after porting an upstream provider fix.

## Safety

- **Never touch a real T3 home.** The `conn-server` binary's default base folder is `~/.t3`,
  like `t3`. Every test, script and manual run passes `--state-dir <a temp folder>`. A
  TypeScript server started for a comparison gets its own temp `T3CODE_HOME` and a free port.
- Never change Claude, Codex or other provider settings or credentials on the machine, and
  never read them, nor `gh` or `git` settings, in a check. **The canary check holds this
  rule**: `tools/canary.mjs`, the last check in `tools/check.sh`. Every check runs with a
  decoy HOME, marker variables, a stand-in `SHELL` and a watched `TMPDIR`. The canary fails
  when a decoy file was read or the decoy home changed. It also fails when a marker reached any
  output or file, or when our code has a passwd home lookup. It also fails when a check ran a
  provider or host CLI (marker executables first on `PATH`) or connected outside loopback (a
  Node hook, and `CONN_NETWORK_LOG` in our server). A process that a tool starts gets
  `sealedEnv` (its `PATH` holds no provider or host CLI), `sealedNodeEnv` or `sealedCargoEnv`
  from `tools/sealed-env.mjs`. A `git` run gets `gitEnv`, and a `cargo build` gets
  `cargoBuildEnv`. Never pass the shell's environment, `HOME` or `SHELL` on, and never use
  `env -i` without `HOME=`.
- **Hand runs are sealed.** `.cargo/config.toml` runs every binary that cargo starts (tests,
  examples, benches, `cargo run`) through `tools/cargo-runner`: a throwaway HOME, the
  allow-list environment of `tools/sealed-env.mjs` (`sealedRunEnv`), a stand-in `SHELL`, a
  `PATH` without provider or host CLIs, no global git configuration, the status probes and the
  manifest fetch off. It needs `node`. In a test binary, `conn_support::spawn_guard` stops the
  run when a provider or host CLI would start from outside the temp folder or the workspace.
  The `sealed-run` check proves both. **The way out** is `CONN_UNSEALED=1`, only for the live
  tests (`--ignored`), the recorder with a live model, and the server by hand with a real
  login; the runner prints a warning, and `tools/check.sh` and CI refuse it. Never set it in a
  script. Cargo itself still reads `~/.gitconfig` through `HOME`: run it with
  `sealedCargoEnv` or `cargoBuildEnv` from a tool.
- **Model calls.** `tools/check.sh` calls no model, and a new check must not call one by
  default. A live proof uses the cheapest model (Claude Haiku), few turns, behind an explicit
  flag or `--ignored`.
- Stop every process you start, by PID. Never `killall` or `pkill`.
- Never read or change the working tree of a shared Conn checkout. Work in your own checkout
  or worktree. Give the audit a dedicated upstream checkout for its temporary adapter tests.

## Commands

```sh
tools/check.sh                                   # every check that needs no model or TypeScript
CONN_T3_CHECKOUT="$(tools/t3-checkout.sh --install)" && export CONN_T3_CHECKOUT
tools/audit.sh                                   # optional upstream provider comparisons
cargo run -p conn-server -- serve --state-dir /tmp/conn-state --project <dir>   # sealed; CONN_UNSEALED=1 for a real login
(cd helpers/sdk-host && npm ci)                  # once, so Claude can run from a checkout
crates/conn-provider-claude/tools/conformance/run.sh
```

`tools/check.sh` runs format, clippy with warnings as errors, the tests, the decode check,
`cargo deny`, the sealed run, the release build with every example, the capability gate and
Orbit's container and instance flows on the fake provider and stubs. CI runs the same.

## Server inputs

Orbit handles node grants and environment sessions. MCP agents can list or remove existing peer
links, but cannot create connection cards. Keep provider instructions and composer context in sync.

- Run native checks in `apps/server`. The optional provider audit reads a separate,
  pinned checkout of upstream T3 through `CONN_T3_CHECKOUT`. Its checkpoint and commands
  are in `docs/upkeep.md`.
- Generated files: `crates/conn-gateway-api/src/{types,ops}.rs`, from its pinned
  `openapi.json`; never edit them by hand. The contract, the `/mcp` catalog and texts, the
  upstream tables and the instruction texts are hand-owned (README.md, "Frozen files").
- `docs/upkeep.md` says how the Conn Server follows upstream and what to do when a check is red.
  `docs/scope.md` says what the server serves and what it skips by decision.

## Where things go

| To add | Put it in | Then |
| --- | --- | --- |
| An RPC method in an existing area | that area's file in `crates/conn-server/src/methods/` | the method table checks the tag, the kind and the scope against the contract at start; add a test that decodes its answer as the contract type |
| A new area | a new file there, and one line in `methods/mod.rs` | |
| A feature service (state that methods, `/mcp` tools or the engine host share) | one field in `Deps` (`crates/conn-server/src/methods/mod.rs`) wired in `crates/conn-server/src/serve.rs`, with application models and tables in `<state-dir>/app.sqlite` owned by `laravel-rust` (`crates/conn-server/src/laravel_app.rs`) alongside `engine.sqlite` | `Deps`, the engine host and `/mcp` share the same handle |
| A part that must stop | one line in `stop_in_order` in `crates/conn-server/src/serve.rs` | say why it sits where it does |
| An engine command or event | `crates/conn-engine` (`commands/`, `runner.rs`, `store/`) | prove it with an engine test |
| An `/mcp` tool | `crates/conn-mcp/src/tools/` and its row in the hand-owned catalog | a `conn-mcp` test |
| A provider | a crate that implements `Provider` and `Session` from `crates/conn-provider`; shared parts go in `crates/conn-provider-support` | replay tests against the T3 adapter's events, and the comparison in [Providers](#providers) |
| A settings rule | `crates/conn-server/src/settings.rs` | a test there |
| A capability or `ServerConfig` flag | `capabilities` / `config_flags` in `crates/conn-server/src/environment.rs`; a capability also has its row in `crates/conn-server/tools/capabilities.json` | advertise only what the server serves. The `capabilities` check fails when a registered method's capability is off without a reason, or one is on with nothing registered; it does not read the `ServerConfig` flags |
| A source control rule the engine needs too | `crates/conn-source-control-core`: text in, text out | the engine depends on no feature crate |
| A part that follows upstream files | a pathspec in `tools/upkeep/followed-files.txt` | the audit's report (`tools/bump-report.mjs`) then prints that part's upstream commits |
| A helper two crates need (time, hex, base64, HMAC, atomic file write, ids) | `crates/conn-support`: small shared helpers (`base64`, `sha2`, `uuid`, `getrandom`, etc.), no async, no state | a test there |
| A dependency | the workspace `Cargo.toml` | state why and what it costs; `cargo deny` must pass |

## Skills

Three skills from [BeautifulRust](https://github.com/morganlinton/BeautifulRust) live in
`.claude/skills` (see `VENDORED.md`):

- `rust-best-practices`: follow it whenever you write or change Rust here.
- `rust-review`: use it for reviews of a crate or a diff.
- `rust-port`: use it when you bring a feature over from the TypeScript server. Its first two
  steps are our method too: list the observable behaviour, then port or record the tests
  before the code.

Where this project differs from the skills:

- This is an application, not a library. The library-only rules (`missing_docs`,
  `# Errors` sections, `#[non_exhaustive]`) apply to crate boundaries only where they help
  a reader.
- Dependencies cost binary size and memory here, so rule 4 above decides, with numbers.
- `crates/conn-contract/src/generated.rs` is hand-owned and large. Edit it with its existing
  macros, and add a `methods.json` row and a `sampled.jsonl` sample for a new method.

`lints/beautiful-rust/` holds the skills' clippy set. The workspace turns on part of it in
`Cargo.toml` and `clippy.toml`; `CRATES.md` ("Lint set") says which, why, and what follows in
which stage.

## Writing

Write documents, comments, commit messages and reports in clear, brief English: common words,
short sentences, active voice, one idea per sentence. Lead with the answer. Say plainly what is
proven and what is not.
