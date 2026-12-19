# 0056: A Codex thread resumes on the instance you picked

- PR: [TrogonStack/t3code#307](https://github.com/TrogonStack/t3code/pull/307)
- Status: active

## What you can do now

- Move a thread to another Codex instance and keep working. Resuming or forking the thread uses
  the new instance's model provider, instead of failing with "unknown provider for model".

## Why

A resumed thread kept the model provider saved with it, so the new instance's model went to an
endpoint that does not serve it. Upstream still resumes on the saved provider.

## Upstream considerations

A small bug fix and a good candidate to propose upstream. Syncs that reshape the Codex adapter's
resume and fork requests need to keep passing the instance's effective provider.
