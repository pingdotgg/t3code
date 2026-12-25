<!--
Read CONTRIBUTING.md before opening a PR. Review capacity is limited, and meeting
the requirements does not guarantee review or merging. Solve one underlying problem.
The same requirements apply to drafts. Draft status does not defer triage or closure.
Use a conventional commit title in plain language, such as "fix(web): new threads no longer spike CPU".
-->

## Problem

<!-- Explain the problem in a sentence or two. Include expected behavior and
reproduction steps or environment where relevant. -->

## Change

<!-- Explain how this fixes the problem. If it spans components or clients,
explain why those changes are needed for the same fix. Split independent fixes.
If anything now waits, restarts or changes by default, say that first, with numbers. -->

## Surfaces

<!-- For each client line, say "done", or name the feature left out and the reason in
docs/internals/18_client-parity.md that applies ("Electron pop-out", "mobile has no MCP settings page").
The client-runtime and agents lines may say why none was needed ("rendering only", "no new capability").
A follow-up, "deferred", "separate PR" or "N/A" is not a reason: every client ships in this PR.
Delete this section only when the PR touches no client, contract or user-triggered capability. -->

- Web / desktop:
- Mobile (`apps/mobile`):
- Nitro (`apps/mobile-nitro`, the future mobile client):
- Shared logic in `client-runtime`:
- Agents (MCP tool):

## Scope

<!-- We accept bug fixes, not features. Link the issue that shows the bug. For a
small fix of an obvious bug, say why it needs no issue. If a maintainer asked for
this PR, link the request. -->

## Verification

<!-- Describe the focused tests or manual checks you ran and the observed results
for the changed behavior. Ephemeral repro output or before/after captures satisfy
verification when a narrow fix does not warrant a permanent CI test ("Tests kept: none"
is fine). State anything you could not check. "Tests pass" alone is insufficient;
broad repo-wide checks are not required.

For UI changes, include clear before/after screenshots. Include a short recording
when motion, timing, transitions, or interaction details are needed to demonstrate
the change. Upload evidence to GitHub and embed or link it here. Never commit PR-only assets. -->

<!-- If you used an agent, end with the model and harness that did the work. -->
