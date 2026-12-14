## 2026-12-14 — Auto runs the model nearest the tier a task asks for

- Auto now sends standard-tier work to Claude Sonnet and fast-tier work to Claude Haiku. Before, a standard-tier task on a Claude account ran on Opus at extra-high effort and used up the plan faster. Deep and frontier work still gets Opus.
- When a provider has no model in the requested tier, Auto picks the nearest tier it does have, preferring the stronger one when two are equally near, and never one below the task's minimum.
- An Auto thread keeps the tier its task asked for when a usage limit moves it to another provider, when its queued message starts on another account, and when Auto routes a later message again.
