# 0065: Pull request workflows run without `pull_request_target`

- PR: [#277](https://github.com/TrogonStack/t3code/pull/277)
- Status: active

## What you can do now

- Get size labels, limit checks, vouch checks, preview publishing and preview cleanup on every
  pull request to this fork, including ones from other forks.

## Why

GitHub stopped running `pull_request_target` workflows in this repository, so upstream's
versions of these workflows ended in `startup_failure` and never ran. The fork triggers them
from a plain `pull_request` run through `workflow_run`, reads the event through one shared
script, runs the logic as mise tasks, and checks out without persisted credentials.

## Upstream considerations

Upstream still uses `pull_request_target`, so every sync that touches these workflows conflicts.
Keep the fork's trigger and task layout, and port only upstream changes that alter what a
workflow decides (for example new size thresholds or labels) into the mise tasks. Inline-script
tweaks upstream makes have no counterpart here and can be dropped.
