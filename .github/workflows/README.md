# Fork CI policy

`LieuGroup/t3code` intentionally keeps only `ci.yml` in this directory. Upstream contributor-governance, release, mobile-store, relay, preview, telemetry, and niche-platform workflows do not run on this fork.

The workflow guard in `ci.yml` fails if an upstream merge re-adds another workflow. During an upstream sync, delete re-added workflow files or keep this directory with `git checkout --ours .github/workflows/` before committing the merge.
