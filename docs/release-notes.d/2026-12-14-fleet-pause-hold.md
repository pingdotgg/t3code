## 2026-12-14 — Fleet pauses no longer turn scheduled tasks off

- A fleet pause now holds a machine's scheduler instead of switching its tasks off, so resuming leaves every task as it was, including tasks that ran during the pause and tasks shared with machines the pause left running.
- After a resume, due work runs under the usual missed-run rules. A one-time task whose time passed during the pause runs too.
- The scheduled tasks page shows which machines a pause holds. **Run now** is refused on a paused machine until the pause is resumed.
- If a pause from an older version switched tasks off, they come back on when that pause is resumed.
