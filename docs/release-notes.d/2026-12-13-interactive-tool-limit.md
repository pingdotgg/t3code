## 2026-12-13 — Long chats can keep working past 1,000 tool calls

- Interactive runs now default to a 10,000-call ceiling and check progress every 1,000 calls, continuing in place when recent settled calls succeeded with distinct inputs. Repeated failures, repetitive polling, and explicit lower limits (including a configured 1,000-call cap) still stop the run.
- When an interactive run reaches its tool limit, queued messages wait so you can resume the interrupted task first.
