# 0062: Search shows a thread's newest match

- PR: [TrogonStack/t3code#336](https://github.com/TrogonStack/t3code/pull/336)
- Status: active

## What you can do now

- Search for a word and see, for each thread, the most recent message that matches it as well as
  any other, whether you or the agent wrote it.

## Why

Upstream shows what you wrote first and only then the newest. In long threads that surfaces an
old question instead of the latest place the word came up, which is usually what you are looking
for.

## Upstream considerations

A small ranking preference, worth proposing upstream as an option. Upstream reshaped search into a
single pass in the 2026-12-16 sync; the divergence is now one tie-break condition.
