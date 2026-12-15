---
name: mncode-team
description: Adapt a requested p3-stack, t3-pstack or mneves multi-agent workflow to mncode’s MCP tools. Use for team setup, independent workstreams or cross-model review inside mncode.
---

# Run a team in mncode

For setup or a compatibility check, report the available roles and gaps without spawning anyone. For execution, follow the project's delegation limits. Keep dependent work with the lead.

## Pick the team once

Use one requested playbook. Take role preferences from the selected stack's existing model sheet or the user's mneves-fable-orchestrator configuration when available. Avoid starting a second panel or CLI worker for the same job.

1. Check which tools this session exposes. Outside MCP clients cannot call `delegate_task`. If unavailable, prepare a self-contained brief for an in-app lead and report the missing capability. Do not start a bot, schedule or external integration to compensate.
2. Call `orchestrator_capabilities` once per environment. The first list is short. Use `search` for missing preferences. Match the provider instance, model and options together. Report unavailable required models. A catalog entry alone does not prove a working login.
3. When exposed, use `mn_agent_profiles` to check provider restrictions. A profile name is not a delegate role. Map builder to `implementation`, playtester to `test`, independent reviewer to `review`. Keep integration with the lead. For cross-model review, verify the reviewer uses a different model from the author.

## Hand off a bounded task

Use `delegate_task` with the selected `target.providerInstanceId` and `target.model`. The child sees only `task`. Fill in this brief before sending it.

> Goal and acceptance criteria —
> Environment, checkout and base SHA —
> Owned files and concurrent writers —
> Inputs and decisions already made —
> Hard constraints copied verbatim, including no nested delegation —
> Checks to run and evidence to return —
> Stop conditions and actions reserved for the lead —

Keep credentials out of briefs. Use one writer per checkout. For independent writers choose `isolation: "worktree"` only when the committed base contains their inputs. For review of uncommitted edits, freeze writes and use the shared checkout with an explicit no-edit brief. Supervision alone does not enforce read-only access.

## Collect evidence

Save each task ID. On completion wake, read `task_status` and retain its summary. Summaries preview up to 2,000 characters each. If `summariesTruncated` is true, request `fullSummaries: true` for that task to read and acknowledge the full result. A wait timeout leaves the child running. Do not resubmit or poll. Inspect `mn_attention_list` for blocked work when available. Use `task_cancel` for a specific obsolete task you own.

Reproduce findings against the exact diff. Keep review to two rounds. Use mneves-verify when available for an independent acceptance check. Report the integrated SHA or working diff, checks actually run, remaining blockers and any active tasks. If requested, use `mn_tree_usage` for measured tokens and estimated cost. Apply the repository's separate approval rules for publishing or shipping.
