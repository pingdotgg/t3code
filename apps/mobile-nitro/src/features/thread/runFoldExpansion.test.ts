import {
  buildThreadFeed,
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  createRunFoldExpansionController,
  isRunFoldLoadFailed,
  type RunFoldExpansionState,
  splitWorkDetails,
} from "./runFoldExpansion.ts";

async function drainPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function deferredTurnFeedItems(): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const threadId = ThreadId.make("thread-nitro-fold");
  const runId = RunId.make("run-deferred-1");
  const base = (id: string, iso: string, ordinal: number) => {
    const timestamp = DateTime.makeUnsafe(iso);
    return {
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: timestamp,
      completedAt: timestamp,
      updatedAt: timestamp,
    };
  };
  return [
    {
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item-user"),
      item: {
        ...base("item-user", "2026-06-20T00:00:00.000Z", 0),
        type: "user_message",
        messageId: MessageId.make("msg-user"),
        createdBy: "user",
        creationSource: "mobile",
        inputIntent: "turn_start",
        text: "Investigate the build",
        attachments: [],
      },
    },
    {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item-anchor"),
      item: {
        ...base("item-anchor", "2026-06-20T00:00:05.000Z", 1),
        type: "command_execution",
        input: "pnpm test",
        exitCode: 0,
        deferredWork: {
          cursor: "cursor-turn-1",
          itemCount: 160,
          lastOrdinal: 161,
          deferredTurn: true,
        },
      },
    },
    {
      position: 2,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("item-final"),
      item: {
        ...base("item-final", "2026-06-20T00:00:10.000Z", 2),
        type: "assistant_message",
        messageId: MessageId.make("msg-final"),
        text: "Done.",
        streaming: false,
        attachments: [],
      },
    },
  ];
}

function makeFoldEntry(
  runId: RunId,
  options: { readonly expanded: boolean; readonly deferredWorkItemIds?: ReadonlyArray<string> },
): Extract<ThreadFeedEntry, { type: "run-fold" }> {
  return {
    type: "run-fold",
    id: `run-fold:${runId}`,
    createdAt: "2026-06-20T00:00:05.000Z",
    runId,
    label: "Worked for 10s",
    expanded: options.expanded,
    ...(options.deferredWorkItemIds ? { deferredWorkItemIds: options.deferredWorkItemIds } : {}),
  };
}

describe("runFoldExpansion", () => {
  it("hydrates deferredTurn run-fold anchors on expand and clears failure on retry", async () => {
    const items = deferredTurnFeedItems();
    const cache = createThreadFeedCache();
    const feed = buildThreadFeed(items, { cache });
    const collapsed = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      null,
      false,
      cache,
    );
    const fold = collapsed.find((entry) => entry.type === "run-fold");
    expect(fold).toMatchObject({
      type: "run-fold",
      runId: RunId.make("run-deferred-1"),
      expanded: false,
      deferredWorkItemIds: ["item-anchor"],
    });

    const requested: string[] = [];
    let shouldSucceed = false;
    let latestState: RunFoldExpansionState | null = null;
    const controller = createRunFoldExpansionController({
      loadAnchor: async (workAnchorId) => {
        requested.push(workAnchorId);
        return shouldSucceed;
      },
      onStateChange: (next) => {
        latestState = next;
      },
    });

    // First expand fails and keeps the fold expanded in retryable error state.
    controller.toggle(fold!.runId, fold!.deferredWorkItemIds);
    expect(controller.getState().expandedRuns.has(fold!.runId)).toBe(true);
    expect(requested).toEqual(["item-anchor"]);
    await drainPromises();

    expect(isRunFoldLoadFailed(fold!, controller.getState().failedAnchorsByRun)).toBe(true);
    // Recycled cells for another run or changed anchor list never inherit the failure.
    expect(
      isRunFoldLoadFailed(
        makeFoldEntry(RunId.make("run-other"), {
          expanded: true,
          deferredWorkItemIds: ["item-anchor"],
        }),
        controller.getState().failedAnchorsByRun,
      ),
    ).toBe(false);
    expect(
      isRunFoldLoadFailed(
        makeFoldEntry(fold!.runId, { expanded: true, deferredWorkItemIds: ["item-other"] }),
        controller.getState().failedAnchorsByRun,
      ),
    ).toBe(false);

    // Tapping a failed expanded fold retries instead of collapsing.
    shouldSucceed = true;
    controller.toggle(fold!.runId, fold!.deferredWorkItemIds);
    expect(controller.getState().expandedRuns.has(fold!.runId)).toBe(true);
    expect(isRunFoldLoadFailed(fold!, controller.getState().failedAnchorsByRun)).toBe(false);
    await drainPromises();

    expect(requested).toEqual(["item-anchor", "item-anchor"]);
    expect(isRunFoldLoadFailed(fold!, latestState!.failedAnchorsByRun)).toBe(false);

    // Tapping an expanded non-failed fold collapses it.
    controller.toggle(fold!.runId, undefined);
    expect(controller.getState().expandedRuns.has(fold!.runId)).toBe(false);
    controller.dispose();
  });

  it("deduplicates in-flight loads, ignores stale failures after collapse, and re-hydrates re-deferred snapshots", async () => {
    const runId = RunId.make("run-1");
    const pending: Array<(ok: boolean) => void> = [];
    const requested: string[] = [];
    const controller = createRunFoldExpansionController({
      loadAnchor: (workAnchorId) => {
        requested.push(workAnchorId);
        return new Promise<boolean>((resolve) => {
          pending.push(resolve);
        });
      },
      onStateChange: () => {},
    });

    const expandedFold = makeFoldEntry(runId, {
      expanded: true,
      deferredWorkItemIds: ["anchor-a", "anchor-b"],
    });
    controller.toggle(runId, expandedFold.deferredWorkItemIds);
    // Syncing the same expanded fold while in flight must not duplicate requests.
    controller.syncPresentedFolds([expandedFold]);
    expect(requested).toEqual(["anchor-a", "anchor-b"]);

    // Collapsing while in flight discards stale failure results.
    controller.toggle(runId, expandedFold.deferredWorkItemIds);
    pending.splice(0).forEach((resolve) => resolve(false));
    await drainPromises();
    expect(controller.getState().expandedRuns.has(runId)).toBe(false);
    expect(controller.getState().failedAnchorsByRun.size).toBe(0);

    // Expanding again starts a fresh load; once hydrated and later re-deferred, sync loads again.
    controller.toggle(runId, ["anchor-a"]);
    expect(requested).toEqual(["anchor-a", "anchor-b", "anchor-a"]);
    pending.splice(0).forEach((resolve) => resolve(true));
    await drainPromises();

    // Hydrated presentation clears deferred anchors, then a replacement snapshot re-defers them.
    controller.syncPresentedFolds([makeFoldEntry(runId, { expanded: true })]);
    controller.syncPresentedFolds([
      makeFoldEntry(runId, { expanded: true, deferredWorkItemIds: ["anchor-a"] }),
    ]);
    expect(requested).toEqual(["anchor-a", "anchor-b", "anchor-a", "anchor-a"]);
    controller.dispose();
  });

  it("works again after dispose and activate, ignoring loads started before dispose", async () => {
    const staleRunId = RunId.make("run-stale");
    const runId = RunId.make("run-reactivated");
    const pending: Array<(ok: boolean) => void> = [];
    const controller = createRunFoldExpansionController({
      loadAnchor: () => new Promise<boolean>((resolve) => pending.push(resolve)),
      onStateChange: () => {},
    });

    controller.toggle(staleRunId, ["anchor-stale"]);
    controller.dispose();
    controller.activate();
    controller.toggle(runId, ["anchor-1"]);
    expect(controller.getState().expandedRuns.has(runId)).toBe(true);
    expect(pending).toHaveLength(2);

    pending[0]!(false);
    pending[1]!(false);
    await drainPromises();
    expect([...controller.getState().failedAnchorsByRun.keys()]).toEqual([runId]);
    controller.dispose();
  });

  it("opens the fold of a run that was just stopped and closes it when the next run starts", () => {
    const stoppedRunId = RunId.make("run-stopped");
    const readerRunId = RunId.make("run-reader");
    const controller = createRunFoldExpansionController({
      loadAnchor: () => Promise.resolve(true),
      onStateChange: () => {},
    });

    controller.toggle(readerRunId);
    controller.latestRunChanged(
      { runId: stoppedRunId, status: "running" },
      { runId: stoppedRunId, status: "interrupted" },
    );
    expect([...controller.getState().expandedRuns]).toEqual([readerRunId, stoppedRunId]);

    controller.latestRunChanged(
      { runId: stoppedRunId, status: "interrupted" },
      { runId: RunId.make("run-next"), status: "running" },
    );
    // Only the fold the timeline opened closes; the one the reader opened stays.
    expect([...controller.getState().expandedRuns]).toEqual([readerRunId]);
    controller.dispose();
  });
});

it("splits an opened tool group into rows that keep every call and survive an append", () => {
  const [user, command] = deferredTurnFeedItems();
  const openGroup = (calls: number) => {
    const items = Array.from({ length: calls }, (_, index) => {
      const id = TurnItemId.make(`call-${index}`);
      return { ...command!, sourceItemId: id, item: { ...command!.item, id } };
    });
    const present = (open: ReadonlySet<string>) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([user!, ...items]),
        null,
        new Set([command!.item.runId!]),
        open,
      );
    const toggle = present(new Set()).find((entry) => entry.type === "work-toggle");
    return present(new Set([toggle!.groupId])).find((entry) => entry.type === "activity-group")!;
  };
  const group = openGroup(9);
  const parts = splitWorkDetails(group);
  expect(parts.flatMap((part) => (part.type === "activity-group" ? part.activities : []))).toEqual(
    group.activities,
  );
  expect(parts.map((part) => part.continuesWorkLog)).toEqual([true, true, undefined]);
  expect(splitWorkDetails(group).every((part, index) => part === parts[index])).toBe(true);
  const ids = splitWorkDetails(openGroup(13)).map((part) => part.id);
  expect(new Set(ids).size).toBe(4);
  expect(ids.slice(0, 3)).toEqual(parts.map((part) => part.id));
  const small = openGroup(4);
  expect(splitWorkDetails(small)).toEqual([small]);
});
