# 0060: Triage GitHub notifications in one inbox

- PR: [TrogonStack/t3code#328](https://github.com/TrogonStack/t3code/pull/328)
- Status: active

## What you can do now

- Review GitHub notifications from every connected environment in one inbox on web and desktop,
  with your own open issues and pull requests alongside them.
- Decide which work interrupts you with ordered rules that control alerts, sounds, and counts.
- Move through new activity with the keyboard, mark items done or later, and see only what changed
  since you last marked something done.
- Keep the inbox in sync across clients and through outages, with an opt-in offline preview cache.

## Why

Review requests got lost among updates from other repositories, and reading a discussion on GitHub
cleared it before anyone decided it was done. Triaging inside T3 Code keeps the work next to the
threads that act on it.

## Upstream considerations

Large and cross-cutting, so not a near-term upstream candidate. Syncs that touch source control
providers, notification settings, or the sidebar and settings navigation carry the most conflict
risk.
