# 0055: Shortcut hints appear on the controls themselves

- PR: [TrogonStack/t3code#323](https://github.com/TrogonStack/t3code/pull/323)
- Status: active

## What you can do now

- Press mod+/ to label every reachable control with its keyboard shortcut, and press it again to
  hide them. Hints follow your own rebinds, and controls behind a dialog or popover get none.
- Keep Ctrl+/ for the shell while a terminal has focus.

## Why

Upstream shows shortcuts only in menus, tooltips, Settings, and the command palette, so finding a
control's shortcut while working means mapping a list back to the screen.

## Upstream considerations

A reasonable candidate to propose upstream. A sync that adds upstream keybinding commands should
check they do not collide with mod+/.
