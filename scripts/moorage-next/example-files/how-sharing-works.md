# How sharing works

A trip can be shared with a link. Whoever has the link can look at the trip, and nobody needs an account.

## What a friend can do

| On the page      | With a link | With an account |
| ---------------- | ----------- | --------------- |
| See the days     | Yes         | Yes             |
| See the map      | Yes         | Yes             |
| Change something | No          | Yes             |

## When a link ends

1. The person who shares picks a day.
2. On that day the link stops working.
3. Whoever opens it later reads that it has ended.

> The trip itself stays. Only the link ends.

```mermaid
flowchart LR
  A[Share a trip] --> B[Pick the last day]
  B --> C[Send the link]
  C --> D{Is it over?}
  D -->|No| E[The trip opens]
  D -->|Yes| F[This link has ended]
```
