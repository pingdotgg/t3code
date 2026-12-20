# 0066: Scheduled tasks stay on time across restarts

- PR: [#334](https://github.com/TrogonStack/t3code/pull/334)
- Status: active

## What you can do now

- Let Trogon keep time for one-time, interval and fixed-time scheduled tasks, so a slot that
  falls due while the server is stopped still runs once after a restart within ten minutes.
- Restart a server in the middle of a scheduled run without the run launching twice.
- Keep the default local timers; external timekeeping is opt-in per server, and webhooks stay
  local either way.

## Why

Local timers cannot record a slot that passes while the server is down, so a stopped or
restarting server silently skipped work. Routing timekeeping through Trogon gives each slot a
durable delivery that the server acknowledges only after it records the run or the missed slot.

## Upstream considerations

Fork only: it depends on the Trogon scheduler. The fork separates schedule timing from dispatch,
which upstream keeps in one loop, so every sync that touches the scheduled task service
conflicts. Port upstream fixes onto the fork's timing and recovery paths rather than taking
upstream's loop, and check each upstream scheduled-task fix against the recovery code.
