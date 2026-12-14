---
name: record-feature-clip
description: Record a short, small clip of a T3 Code feature in the real app for a PR or a "what's new" highlight. Use when asked for a feature clip, PR video or GIF, or a quick demo recording; use launch-video for a polished announcement video.
---

# Record a feature clip

A clip is one feature in under 12 seconds and 1.5 MB: real app, fictional data,
the agent cursor gliding to each target and ringing each click.

1. Stage isolated dev state with fictional projects and threads, as in
   [test-t3-app](../test-t3-app/SKILL.md). Never record `~/.t3/userdata`, real
   repositories, names, tokens, or anything from the user's own account.
2. Open a background tab with `preview_open` (`open: false`,
   `reuseExistingTab: false`) and pass its `tabId` on every call. Size it with
   `preview_resize` to 1280x800, navigate, and wait until the screen is settled.
3. Plan the steps before recording: each `preview_act` should advance the story.
   Call `preview_recording_start`, perform the steps, then
   `preview_recording_stop`. Clicks, hovers, and drags glide the cursor while a
   recording runs; thinking time between steps becomes dead air the script cuts.
4. Run `vp run clip:whats-new <recording> --gif` (`--help` lists the flags).
   It keeps 400 ms of each pause, writes a 30 fps H.264 MP4, a WebP poster,
   and a GIF for PR bodies, and fails with the measured size and duration when
   the clip is over budget. Over budget: record fewer steps rather than raising
   the limits.
5. Watch the clip and look at the poster at full size before sharing. Check
   that each step is visible, nothing private shows, and no frame is blank or
   stale. Re-record instead of shipping a rough take.
6. Upload the files per the repo's PR evidence rules; never commit them. Close
   the preview tab you opened.
