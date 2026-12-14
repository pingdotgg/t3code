## 2026-12-14 — Workflow participants keep review rules and no longer wait on skipped peers

- A `delegate_task` whose workflow participant declares `role: "review"` is now a review even when the call leaves `role` out. It counts toward the three review rounds, cannot be started by a reviewer, and is pinned and recorded like any other review.
- A workflow participant delegated without a target from an Auto parent that has already settled on a model now uses Auto routing, so the participant's own targets decide its provider.
- A participant whose `differentDriverFrom` names a `maySkip` participant, or one whose task failed, was cancelled or was interrupted, no longer waits forever for it. Whichever of the two takes its seat later still has to use a different provider: Auto leaves the other's provider out and says why when nothing else fits, and a target that names that provider, or a linked environment that offers it, is refused as `Workflow refusal [independence]`.
