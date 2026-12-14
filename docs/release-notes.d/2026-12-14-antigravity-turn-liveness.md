## 2026-12-14 — Antigravity turns end when the agent is really done

- A turn that ends on a temporary Antigravity outage (a broken stream, or a 502, 503 or 504 error) now continues by itself instead of failing.
- A usage limit stated as a wait now counts from when the error happened, so the reset time is correct even if CodeShip reads the error later.
- A turn stays open while a subagent works on a follow-up message, and while a scheduled wake-up is pending, even one this version cannot fully read. It still ends once the agent is done.
- A background command the agent started, such as a dev server, no longer keeps the turn open.
- A subagent that has been silent for ten minutes (thirty while a tool it started, such as a command or a scheduled wake-up, still runs), or was stopped, no longer keeps the turn open, even in a conversation that has started many subagents.
- Unfinished steps left by an earlier cancelled turn no longer stop CodeShip from noticing that the next turn is done.
