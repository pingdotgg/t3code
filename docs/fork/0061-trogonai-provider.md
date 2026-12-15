# 0061: TrogonAI is a provider of its own

- PR: [TrogonStack/t3code#330](https://github.com/TrogonStack/t3code/pull/330)
- Status: active

## What you can do now

- Pick the TrogonAI harness as a provider with its own name, icon, model list, reasoning levels,
  sign-in status, and version check.
- Run it in Supervised, Auto, or Full access, with its own review refusals routed to you as
  approval prompts.

## Why

TrogonAI is this fork's first-party harness. Through the generic ACP registry source it had no
identity, no model list, and no way to tell whether it was signed in.

## Upstream considerations

Not for upstream: a dedicated driver needs a maintainer decision there, and the harness is specific
to this fork. It sits on the shared ACP runtime, so syncs that rename or restructure provider
adapters, drivers, or replay fixtures need the same change applied to it.
