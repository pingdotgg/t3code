## 2026-12-13 — Long chats can keep working past 1,000 tool calls

- Interactive runs now continue in place when most recent calls succeeded with different inputs. Repeated failures, repetitive polling and configured hard limits still stop the run.
- When an interactive run reaches its tool limit, queued messages wait so you can resume the interrupted task first.
