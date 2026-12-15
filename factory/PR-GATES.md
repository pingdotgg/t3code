# Factory PR gates

The Foreman or Integrator posts one gate comment on every factory PR. Post it as a separate comment, not in the PR title or body.

The exact format is:

```text
factory-gates: builder=<family> reviewer=<family> verdict=<PASS|FAIL|PENDING> security=<PASS|BLOCK|PENDING|NA> design=<PASS|FAIL|PENDING|NA> qa=<PASS|FAIL|PENDING|NA> spine=<yes|no>
```

Use `claude`, `grok`, `opencode`, `codex`, `copilot`, or `antigravity-claude`. Antigravity Claude counts as the Claude family. `spine=yes` means the PR touches the factory spine.

Verdict, security, design, and QA values are case-sensitive. Their lowercase forms do not pass and are normalized to `PENDING`. Builder and reviewer families are also lowercase as shown above.

The Integrator posts a new comment whenever the result changes. The workflow reads the latest exact gate line per PR and ignores every other comment line. Unknown values are not copied as free text.
