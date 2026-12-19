# 0059: A pull request watch never acts on a stale read

- PR: [TrogonStack/t3code#220](https://github.com/TrogonStack/t3code/pull/220)
- Status: active

## What you can do now

- Trust a watched pull request to notice a push or new review remarks on its next check, even
  when someone viewing the pull request filled the cache just before.

## Why

Upstream only refreshes its cached reads when the host reports a change it can fingerprint, so a
read cached before a push, or one a viewer loaded, could hide new checks and remarks from the
watch.

## Upstream considerations

A reasonable candidate to propose upstream together with the read planning it depends on. Syncs
that touch pull request watch read planning need to keep incomplete remark or check state
treated as a reason to read again.
