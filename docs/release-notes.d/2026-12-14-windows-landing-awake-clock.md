## 2026-12-14 — A landing on a Windows PC no longer counts sleep as failure time

- A landing started on a Windows PC that then sleeps keeps waiting when the PC wakes, even if the network is not back yet. Before, the hours asleep counted toward the ten minutes after which a lander gives up on an unreachable origin, as they once did on a Mac.
- A landing waiting in the queue through a night asleep, on a Mac or a Windows PC, keeps its place when the machine wakes. Before, sleeping past the three hours a wait may see nothing move ended it at the first look after waking.
- Time limits on a landing's fetches and pushes, and the wait before it takes over an abandoned lease, also leave out a Windows PC's sleep.
- `check:changed` gives test groups that failed while a Windows PC slept their one retry, as it already did on a Mac. A time sync that moves the computer's clock no longer looks like a sleep.
