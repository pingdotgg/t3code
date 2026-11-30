# conn-support

Small helpers that more than one crate needs. Each exists once, here.

- `time`: the contract's `DateTimeUtc` wire form (`2026-11-13T08:49:41.123Z`): format, and a
  strict RFC 3339 parser.
- `hex`: lowercase hex.
- `base64`: standard base64 with padding, and base64url without padding.
- `hmac`: HMAC-SHA256 and a constant-time compare.
- `fs`: a file write through a temp file and a rename.
- `uuid_v4`: a random v4 id through the `uuid` crate.
- `login_env`: the login shell's `PATH`, `__MISE_DIFF` and `JAVA_HOME` for child processes
  (T3's `fixPath` and `refreshPathFromLoginShell`), kept beside the environment because
  `std::env::set_var` is unsafe once threads exist. Every spawn site adds `login_env::vars()`.
- `git_guard`: what keeps a repository's own config from running programs through the
  server's `git`: the inherited `GIT_*` scrub, fixed command-scope settings, and overrides
  from `git config --list --show-scope -z` that put the owner's values back. Background runs
  get no hooks, filters, drivers, signing, lazy fetches or prompts; a user's action keeps
  hooks, signing and the owner's filters (Git LFS).

The optional `tls` feature shares the existing rustls HTTP configuration between HTTPS callers.
Without it, dependencies are std, `sha2`, `uuid` and `getrandom`. There is no async work.
I/O stays in `fs` and `login_env`; shared state is limited to login values and the TLS config.
A helper moves here when a second crate needs it; a crate-specific one stays in its crate.
