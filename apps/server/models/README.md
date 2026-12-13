# Models

[`threadReplay.tla.ts`](threadReplay.tla.ts) checks the handoff from replay to live events when a client resumes a thread subscription. [TLA-ts](https://tla-ts.com) model checks it. The model runs nowhere at runtime and in no CI job.

```shell
cd apps/server/models
npx --yes tla@0.0.21 threadReplay.tla.ts
```

A passing run ends with `Model checking completed. No error has been found.` and exits 0. A violation prints the steps that lead to it, exits 12 and writes `Program_TTrace_*` files next to the model; delete them.

## What it checks

`clientHoldsEveryEventInOrder`: a client that resumes after sequence `resumeAfter` (`resume`) applies each later event once, in sequence order, and catches up to the last committed event once nothing is in flight.

The model follows three pieces of code:

- `commit` and `publish` are `commitThenPublishNow` in [`EventSink.ts`](../src/orchestration-v2/EventSink.ts). A writer takes `publishLane` before its transaction commits and releases it after it publishes, so events reach subscribers in sequence order. `publish(1)` is only possible if two writers hold committed events at once.
- `subscribe`, `readHighWater`, `deliverReplay` and `deliverLive` are `replayAndBufferProjectedLiveEvents` in [`LiveStreamBudget.ts`](../src/orchestration-v2/LiveStreamBudget.ts). It subscribes before it reads the high-water sequence, replays stored events through it, then drops live events at or below it.
- `receive` is the sequence check in `applyEventsLocked` in [`threads.ts`](../../../packages/client-runtime/src/state/threads.ts). The client skips any event at or below the last sequence it applied.

## Breaking it on purpose

Each change below makes the run fail:

- Let a second writer commit while the first has not published: in `commit`, drop `|| unpublished.length > 0`. Event 3 reaches the client before event 2, and the client then skips event 2.
- Read the high-water sequence before subscribing: swap the phases `subscribe` and `readHighWater` wait for and move to. An event committed and published between the two steps is neither replayed nor received live.

## Limits

- Sequences stop at 4 and the client resumes after 0 or 1. The run explores 369 distinct states.
- Each write commits one event. A provider batch can commit several events before it publishes them; the model assumes it publishes them in sequence order.
- One thread, one subscriber and one stream. `subscribeOrchestrationV2Thread` in [`ws.ts`](../src/ws.ts) first replays through its own high-water sequence and then starts this stream there. The model starts at this stream, and leaves out snapshots, pruning, text deltas, coalescing and resync.
- The model restates the code rather than importing it, because TLA-ts cannot run Effect streams. A change to the code needs the matching change here.
