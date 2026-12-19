# 0057: A model at capacity fails fast and can be resumed

- PR: [TrogonStack/t3code#258](https://github.com/TrogonStack/t3code/pull/258)
- Status: active

## What you can do now

- See a turn on a model at capacity end within about a minute, with an error that says the model
  is at capacity, instead of the thread sitting in running for ten minutes.
- Resume that run on a different model.

## Why

Codex reconnects against a model at capacity never recover, yet the turn waited out the generic
retry budget and arrived as a plain transport error. Upstream still treats it that way.

## Upstream considerations

A reasonable candidate to propose upstream. Syncs that touch the Codex adapter's reconnect
handling need to keep the capacity notice and its shorter budget.
