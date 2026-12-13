## 2026-12-13 — Auto supports Claude one-year setup tokens when paid extra usage is off

- Auto can now select Claude one-year setup-token accounts once a recent turn's rate-limit telemetry confirms paid extra usage is policy-disabled (or capped at `$0`), instead of rejecting them as `funding_unverified` because setup tokens lack `get_usage` scope.
- Workspace funding checks for setup tokens validate the full settings and environment guard (including Bedrock, Vertex, and Foundry) without spawning extra Claude CLI subprocesses, and Auto-funded turns stop immediately if paid overage turns on mid-turn.
- Regular Claude sign-ins with a `$0` monthly spend cap (and `spend` disabled) are also recognized as included quota.
