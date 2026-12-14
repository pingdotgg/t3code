## 2026-12-14 — Scheduled runs skipped for memory

- When memory has refused every scheduled run on a machine for an hour, **Needs you** now says so under **System items**, with the process that holds the most memory and its size, on web, desktop and mobile. It clears once a scheduled run starts there. Agents see the same notice in `list_scheduled_tasks`, and the server logs one warning per streak.
