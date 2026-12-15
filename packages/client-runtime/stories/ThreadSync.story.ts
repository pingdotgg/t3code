import { RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as Story from "../testkit/story/Story.ts";

const { Thread } = Story;

const { THREAD_ID } = Thread;
const THREAD = Thread.projection({ title: "Cached thread" });

describe("Spec: Thread Detail State, History Paging, and Deferred Turn Resolution", () => {
  it.effect(
    "retains warm thread data across remounts and aborts in-flight history loads on unmount",
    () => {
      const box = Thread.box("env-thread-warm-retention", {
        label: "Warm Retention Host",
        httpBaseUrl: "https://thread-warm.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });

      return Story.make({ name: "thread-warm-retention-and-abort", hosts: [box] })(
        Thread.configure(box, {
          initialItems: (input) =>
            input.afterSequence === undefined
              ? [
                  Thread.snapshot(7, THREAD, {
                    historyCursor: "older-1",
                    hasMoreHistory: true,
                  }),
                ]
              : [],
          history: "deferred",
        }),
        Story.Client.registerBearer(box, { bearerToken: "thread-warm-token" }),
        Story.Client.awaitConnected(box),

        // Advance to seq 8 and snapshot the live object reference.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        Thread.push(box, Thread.titleEvent(THREAD, 8, "Retained title"), Thread.synced()),
        Thread.expectLive(box, THREAD_ID, { title: "Retained title" }),
        Thread.remember(box, THREAD_ID, "before-remount"),

        // Warm unmount + remount preserves object identity and resumes from cursor 8.
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.mount(box, THREAD_ID),
        Thread.expectState(
          box,
          THREAD_ID,
          "preserves warm object identity across remount",
          (_cur, { data, remembered }) => {
            expect(data()).toBe(remembered("before-remount"));
          },
        ),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expectHost(
          box,
          "resumes warm without /bounded or extra disk loads",
          ({ boundedRequestCount, storage, counts }) => {
            expect(boundedRequestCount).toBe(0);
            expect(storage.counters.threadLoads).toBe(1);
            expect(counts).toEqual({ opened: 2, active: 1 });
          },
        ),
        Thread.push(box, Thread.synced()),
        Thread.expectLive(box, THREAD_ID),

        // Start older-page load, unmount mid-flight -> HTTP request aborted cleanly.
        Thread.startLoadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older" }),
        Thread.expectState(
          box,
          THREAD_ID,
          "enters history loading state",
          (cur) => {
            expect(cur.history.loading).toBe(true);
          },
          { awaitPredicate: (s) => s.history.loading },
        ),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "older"),
        Thread.awaitLoadEarlier(box, "older"),

        // Warm return clears loading state and permits retrying the same cursor without /bounded.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expectState(box, THREAD_ID, "warm return clears loading state", (cur) => {
          expect(cur.history.loading).toBe(false);
        }),
        Thread.startLoadEarlier(box, THREAD_ID, { as: "retried" }),
        Thread.acceptHistoryLoad(box, { as: "retried", cursor: "older-1" }),
        Thread.expectHost(box, "retry skips /bounded", ({ boundedRequestCount }) => {
          expect(boundedRequestCount).toBe(0);
        }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "retried"),
        Thread.awaitLoadEarlier(box, "retried"),
        Thread.expectHost(box, "all subscriptions closed cleanly", ({ counts }) => {
          expect(counts).toEqual({ opened: 3, active: 0 });
        }),
      );
    },
  );

  it.effect(
    "opens from bounded socket snapshots without HTTP and orders mixed replay batches",
    () => {
      const box = Thread.box("env-thread-socket-snapshot", {
        label: "Socket Snapshot Host",
        httpBaseUrl: "https://thread-socket-snap.example.test",
        serverConfig: {
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
        },
      });
      const olderItem = Thread.workItem("socket-fallback-older-item", null, 1, {
        title: "Earlier command",
        input: "pwd",
        output: "/workspace",
      });
      const batchThreadId = ThreadId.make("thread-replay-batch");
      const batchThread = Thread.projection({
        threadId: batchThreadId,
        title: "Cached thread",
      });

      return Story.make({ name: "thread-socket-snapshot-and-batch", hosts: [box] })(
        Thread.configure(box, { history: "deferred" }),
        Story.Client.registerBearer(box, { bearerToken: "thread-socket-token" }),
        Story.Client.awaitConnected(box),

        // 1. Bounded socket snapshot (0 /bounded requests) + older history page merge.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        Thread.push(
          box,
          Thread.snapshot(12, THREAD, {
            historyCursor: "socket-older-1",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 4,
          }),
          Thread.synced(),
        ),
        Thread.expectLive(box, THREAD_ID, { historyCursor: "socket-older-1" }),

        Thread.startLoadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older", cursor: "socket-older-1" }),
        Thread.resolveHistoryLoad(
          box,
          {
            snapshotSequence: 12,
            items: [olderItem],
            nextCursor: null,
            hasMoreHistory: false,
          },
          "older",
        ),
        Thread.awaitLoadEarlier(box, "older", { expect: "loaded" }),
        Thread.expectState(
          box,
          THREAD_ID,
          "merges older page into visible items without /bounded",
          (cur, { data, boundedRequestCount }) => {
            expect(data().visibleTurnItems.map((row) => row.sourceItemId)).toEqual([olderItem.id]);
            expect(cur.history).toMatchObject({
              historyCursor: null,
              hasMoreHistory: false,
              loading: false,
              error: null,
              expanded: true,
              latestLocalTurnOrdinal: 4,
            });
            expect(boundedRequestCount).toBe(0);
          },
          { awaitPredicate: (s) => s.history.expanded },
        ),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),

        // 2. Mixed replay batch [event(8), snapshot(20), event(21), stale(19), synchronized].
        Thread.configure(box, {
          initialItems: (input) =>
            input.afterSequence === undefined ? [Thread.snapshot(7, batchThread)] : [],
        }),
        Thread.mount(box, batchThreadId),
        Thread.acceptSub(box),
        Thread.push(
          box,
          Thread.titleEvent(batchThread, 8, "Before snapshot"),
          Thread.snapshot(20, batchThread, {
            historyCursor: "older-batch",
            hasMoreHistory: true,
            latestLocalTurnOrdinal: 10,
          }),
          Thread.titleEvent(batchThread, 21, "After snapshot"),
          Thread.titleEvent(batchThread, 19, "Stale replay"),
          Thread.synced(),
        ),
        Thread.expectLive(box, batchThreadId, {
          title: "After snapshot",
          historyCursor: "older-batch",
          latestLocalTurnOrdinal: 10,
        }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),

        Thread.mount(box, batchThreadId),
        Thread.acceptSub(box, { match: { afterSequence: 21 } }),
        Thread.expectHost(box, "no /bounded requests issued", ({ boundedRequestCount }) => {
          expect(boundedRequestCount).toBe(0);
        }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),
      );
    },
  );

  it.effect(
    "handles deferred-turn jumps: targeted vs untargeted expansion, 2-fold cap, 503 retry, concurrent reconcilePendingWork, and mid-jump replacement snapshot abort",
    () => {
      const box = Thread.box("env-deferred-turn-jumps", {
        label: "Deferred Turn Jumps Host",
        httpBaseUrl: "https://deferred-jumps.example.test",
      });

      const runs = [1, 2, 3, 4, 5].map((index) => Thread.deferredRun(`jump-${index}`, index * 200));
      const backgroundRunning = Thread.workItem("item-bg-running", runs[0]!.runId, 1200, {
        status: "running",
      });
      const backgroundCompleted = Thread.workItem("item-bg-running", runs[0]!.runId, 1200);
      const initialProjection = Thread.projection({
        messages: runs.map((run) => run.final.message),
        turnItems: [...runs.flatMap((run) => [run.anchor, run.final.item]), backgroundRunning],
      });

      const replaceThreadId = ThreadId.make("thread-deferred-replace");
      const replaceRun = Thread.deferredRun("replace", 200, { threadId: replaceThreadId });
      const replaceInitialProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.anchor, replaceRun.final.item],
      });
      const replaceSnapshotProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.final.item],
      });

      let failRun3Once = true;

      return Story.make({ name: "deferred-turn-jumps", hosts: [box] })(
        Thread.configure(box, {
          bounded: (url) =>
            url.pathname.includes(String(replaceThreadId))
              ? Thread.boundedSnapshot(20, replaceInitialProjection, 360)
              : Thread.boundedSnapshot(20, initialProjection, 1200),
          history: (url) => {
            const cursor = url.searchParams.get("cursor") ?? "";
            if (cursor === replaceRun.cursor) {
              return Thread.historyPage(20, [replaceRun.expandedAnchor, replaceRun.mid.item], {
                threadId: replaceThreadId,
                messages: [replaceRun.mid.message],
                deferredTurn: true,
                gate: "replace",
              });
            }
            const matchedIndex = runs.findIndex((run) => run.cursor === cursor);
            const matched = matchedIndex === -1 ? undefined : runs[matchedIndex];
            if (matched === undefined) return Thread.httpStatus(404, "Not found");
            if (matchedIndex === 2 && failRun3Once) {
              failRun3Once = false;
              return Thread.httpStatus(503, "Unavailable");
            }
            return Thread.historyPage(20, [matched.expandedAnchor, matched.mid.item], {
              messages: [matched.mid.message],
              deferredTurn: true,
              ...(matchedIndex === 0 ? { gate: "run1" } : {}),
            });
          },
          initialItems: () => [Thread.synced()],
          getTurnItem: (itemId) => (itemId === backgroundRunning.id ? backgroundCompleted : null),
        }),
        Story.Client.registerBearer(box, { bearerToken: "deferred-jumps-token" }),
        Story.Client.awaitConnected(box),

        // 1. Targeted runId jump with concurrent reconcilePendingWork settling a running item mid-fetch.
        Thread.openLive(box, THREAD_ID),
        Thread.acceptSub(box),
        Thread.startLoadEarlier(box, THREAD_ID, {
          as: "jump1",
          throughEntryId: "msg-jump-1-mid",
          range: { detach: true, runId: runs[0]!.runId },
        }),
        Thread.awaitGate(box, "run1"),
        Thread.expectState(box, THREAD_ID, "loading during targeted jump", (cur) => {
          expect(cur.history.loading).toBe(true);
        }),
        Thread.reconcilePendingWork(box, THREAD_ID),
        Thread.expectState(
          box,
          THREAD_ID,
          "reconcile settles running item while jump remains loading",
          (cur, { data, getTurnItemCalls }) => {
            expect(cur.history.loading).toBe(true);
            expect(data().turnItems.find((item) => item.id === backgroundRunning.id)?.status).toBe(
              "completed",
            );
            expect(getTurnItemCalls).toEqual([backgroundRunning.id]);
          },
        ),
        Thread.releaseGate(box, "run1"),
        Thread.awaitLoadEarlier(box, "jump1", { expect: "loaded" }),
        Thread.expectState(
          box,
          THREAD_ID,
          "targeted jump expands only jump-1 and preserves reconciled item",
          (cur, { data, historyUrls }) => {
            expect(historyUrls).toHaveLength(1);
            expect(historyUrls[0]?.searchParams.get("view")).toBe("work");
            expect(historyUrls[0]?.searchParams.get("cursor")).toBe("cursor-jump-1");
            expect(historyUrls[0]?.searchParams.get("throughEntryId")).toBe("item-jump-1-anchor");
            expect(cur.history.loading).toBe(false);
            expect(cur.history.error).toBeNull();
            const projection = data();
            expect(
              projection.visibleTurnItems.slice(0, 3).map((row) => String(row.sourceItemId)),
            ).toEqual(["item-jump-1-anchor", "item-jump-1-mid", "item-jump-1-final"]);
            expect(projection.messages.some((message) => message.id === "msg-jump-1-mid")).toBe(
              true,
            );
            expect(projection.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
            expect(
              projection.turnItems.find((item) => item.id === backgroundRunning.id)?.status,
            ).toBe("completed");
            expect(
              projection.visibleTurnItems.filter(
                (row) => row.item.deferredWork?.deferredTurn === true,
              ),
            ).toHaveLength(4);
          },
        ),

        // 2. Untargeted jump without runId caps at 2 folds (jump-5, jump-4), then 503 + retry on jump-3.
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "loaded",
        }),
        Thread.expectState(
          box,
          THREAD_ID,
          "untargeted jump caps at 2 folds",
          (cur, { data, historyUrls }) => {
            expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
              "cursor-jump-1",
              "cursor-jump-5",
              "cursor-jump-4",
            ]);
            expect(cur.history.loading).toBe(false);
            expect(
              data().visibleTurnItems.filter((row) => row.item.deferredWork?.deferredTurn === true),
            ).toHaveLength(2);
          },
        ),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "error",
        }),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "loaded",
        }),
        Thread.expectState(
          box,
          THREAD_ID,
          "retry succeeds on jump-3 while leaving jump-2 deferred",
          (_cur, { data, historyUrls }) => {
            expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
              "cursor-jump-1",
              "cursor-jump-5",
              "cursor-jump-4",
              "cursor-jump-3",
              "cursor-jump-3",
            ]);
            const projection = data();
            expect(projection.messages.some((message) => message.id === "msg-jump-3-mid")).toBe(
              true,
            );
            expect(
              projection.visibleTurnItems.some(
                (row) =>
                  row.sourceItemId === "item-jump-2-anchor" &&
                  row.item.deferredWork?.deferredTurn === true,
              ),
            ).toBe(true);
          },
        ),

        // 3. Untargeted miss expands remaining jump-2 -> noop; repeat miss issues 0 extra fetches.
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectState(
          box,
          THREAD_ID,
          "miss expands final fold jump-2 and clears error/loading",
          (cur, { data, historyUrls }) => {
            expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
              "cursor-jump-1",
              "cursor-jump-5",
              "cursor-jump-4",
              "cursor-jump-3",
              "cursor-jump-3",
              "cursor-jump-2",
            ]);
            expect(cur.history.loading).toBe(false);
            expect(cur.history.error).toBeNull();
            expect(
              data().visibleTurnItems.some((row) => row.item.deferredWork?.deferredTurn === true),
            ).toBe(false);
          },
        ),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectHost(box, "repeat miss issues zero extra fetches", ({ historyUrls }) => {
          expect(historyUrls).toHaveLength(6);
        }),
        Thread.closeLive(box, THREAD_ID),

        // 4. Abort an in-flight deferred jump cleanly when a replacement WS snapshot arrives.
        Thread.openLive(box, replaceThreadId),
        Thread.acceptSub(box),
        Thread.startLoadEarlier(box, replaceThreadId, {
          as: "replaceJump",
          throughEntryId: "msg-replace-mid",
          range: { detach: true },
        }),
        Thread.awaitGate(box, "replace"),
        Thread.push(box, Thread.snapshot(25, replaceSnapshotProjection)),
        Thread.expectState(box, replaceThreadId, "replacement snapshot applied", () => {}, {
          awaitPredicate: (s) =>
            Option.isSome(s.data) && s.data.value.visibleTurnItems.length === 1,
        }),
        Thread.releaseGate(box, "replace"),
        Thread.awaitLoadEarlier(box, "replaceJump", { expect: "noop" }),
        Thread.expectState(
          box,
          replaceThreadId,
          "in-flight jump aborted cleanly without clobbering replacement",
          (cur, { data }) => {
            expect(cur.history.loading).toBe(false);
            expect(cur.history.error).toBeNull();
            expect(data().visibleTurnItems).toHaveLength(1);
          },
        ),
        Thread.closeLive(box, replaceThreadId),
      );
    },
  );

  it.effect(
    "recovers from downgraded servers: reloads without deferTurns, pages off-window folds, ignores stale 404s, and resubscribes cleanly on sequence rewind",
    () => {
      const box = Thread.box("env-downgraded-recovery", {
        label: "Downgraded Recovery Host",
        httpBaseUrl: "https://downgraded-recovery.example.test",
      });

      // Scenario 1 fixtures: downgraded reload + off-window paging + legacy fold expansion.
      const windowThreadId = ThreadId.make("thread-downgrade-window");
      const deferredCursor = Thread.cursor(windowThreadId, {
        si: "item-window-work-2",
        p: 3,
        dt: true,
      });
      const legacyCursor = Thread.cursor(windowThreadId, { si: "item-window-work-2", p: 3 });
      const olderCursor = Thread.cursor(windowThreadId, { si: "item-window-newer", p: 5 });
      const windowRun = Thread.deferredRun("window", 1, {
        threadId: windowThreadId,
        cursor: deferredCursor,
        legacyCursor,
        itemCount: 3,
        lastOrdinal: 3,
        midOffset: 1,
        finalOffset: 3,
      });
      const windowWork2 = Thread.workItem("item-window-work-2", windowRun.runId, 3, {
        threadId: windowThreadId,
      });
      const newerRunId = RunId.make("run-window-newer");
      const newerItem = Thread.workItem("item-window-newer", newerRunId, 5, {
        threadId: windowThreadId,
      });
      const newerReply = Thread.turnMessage(
        "item-window-newer-reply",
        "msg-window-newer",
        newerRunId,
        6,
        "Newer.",
        windowThreadId,
      );
      const windowInitialProjection = Thread.projection({
        threadId: windowThreadId,
        messages: [windowRun.final.message, newerReply.message],
        turnItems: [windowRun.anchor, windowRun.final.item, newerItem, newerReply.item],
      });
      const windowReloadedProjection = Thread.projection({
        threadId: windowThreadId,
        messages: [newerReply.message],
        turnItems: [newerItem, newerReply.item],
      });

      // Scenario 2 fixtures: stale downgrade-reload 404 raced against a newer WS snapshot.
      const staleThreadId = ThreadId.make("thread-downgrade-stale-404");
      const staleRun = Thread.deferredRun("stale404", 1, {
        threadId: staleThreadId,
        itemCount: 2,
        lastOrdinal: 2,
        finalOffset: 2,
      });
      const restored = Thread.turnMessage(
        "item-stale404-restored",
        "msg-stale404-restored",
        staleRun.runId,
        4,
        "Restored.",
        staleThreadId,
      );
      const staleInitialProjection = Thread.projection({
        threadId: staleThreadId,
        messages: [staleRun.final.message],
        turnItems: [staleRun.anchor, staleRun.final.item],
      });
      const restoredProjection = Thread.projection({
        threadId: staleThreadId,
        messages: [restored.message],
        turnItems: [restored.item],
      });

      // Scenario 3 fixtures: applyLock sequence rewind invalidating prior stream attempt.
      const rewindThreadId = ThreadId.make("thread-downgrade-rewind");
      const rewindRun = Thread.deferredRun("rewind", 1, {
        threadId: rewindThreadId,
        itemCount: 3,
        lastOrdinal: 3,
        midOffset: 1,
        finalOffset: 3,
      });
      const bgRunning1 = Thread.workItem("item-rewind-bg-1", rewindRun.runId, 5, {
        threadId: rewindThreadId,
        status: "running",
      });
      const bgCompleted1 = Thread.workItem("item-rewind-bg-1", rewindRun.runId, 5, {
        threadId: rewindThreadId,
      });
      const bgRunning2 = Thread.workItem("item-rewind-bg-2", rewindRun.runId, 6, {
        threadId: rewindThreadId,
        status: "running",
      });
      // An active run suppresses cache persistence so reconcilePendingWork calls loadThread under applyLock.
      const activeRuns = Thread.activeRun("run-rewind-active", rewindThreadId);
      const rewindInitialProjection = Thread.projection({
        threadId: rewindThreadId,
        runs: activeRuns,
        messages: [rewindRun.final.message],
        turnItems: [rewindRun.anchor, rewindRun.final.item, bgRunning1, bgRunning2],
      });
      const rewindReloadedProjection = Thread.projection({
        threadId: rewindThreadId,
        runs: activeRuns,
        messages: [rewindRun.mid.message, rewindRun.final.message],
        turnItems: [
          rewindRun.expandedAnchor,
          rewindRun.mid.item,
          rewindRun.final.item,
          bgRunning1,
          bgRunning2,
        ],
      });
      const event11 = Thread.workItemEvent(
        rewindThreadId,
        rewindRun.runId,
        11,
        "item-rewind-live-11",
        7,
      );
      const event12 = Thread.workItemEvent(
        rewindThreadId,
        rewindRun.runId,
        12,
        "item-rewind-live-12",
        8,
      );
      const event13 = Thread.workItemEvent(
        rewindThreadId,
        rewindRun.runId,
        13,
        "item-rewind-live-13",
        9,
      );
      const event14 = Thread.workItemEvent(
        rewindThreadId,
        rewindRun.runId,
        14,
        "item-rewind-live-14",
        10,
      );
      const replayableEvents = [event11, event12, event13] as const;

      return Story.make({ name: "downgraded-server-recovery", hosts: [box] })(
        Story.Client.registerBearer(box, { bearerToken: "downgraded-recovery-token" }),
        Story.Client.awaitConnected(box),

        // 1. Reload without deferTurns=1, page off-window olderCursor, expand legacy fold, and omit deferTurns afterwards.
        Thread.configure(box, {
          bounded: (url) => {
            const withoutDeferTurns = url.searchParams.get("deferTurns") !== "1";
            return Thread.boundedSnapshot(
              40,
              withoutDeferTurns ? windowReloadedProjection : windowInitialProjection,
              6,
              {
                historyCursor: withoutDeferTurns ? olderCursor : null,
                hasMoreHistory: withoutDeferTurns,
              },
            );
          },
          history: (url) => {
            const cursor = url.searchParams.get("cursor");
            if (cursor === deferredCursor || cursor === legacyCursor) {
              return Thread.historyPage(40, [windowRun.expandedAnchor, windowWork2], {
                threadId: windowThreadId,
              });
            }
            if (cursor === olderCursor) {
              return Thread.historyPage(
                40,
                [windowRun.legacyAnchor!, windowRun.mid.item, windowRun.final.item],
                {
                  threadId: windowThreadId,
                  messages: [windowRun.mid.message, windowRun.final.message],
                  nextCursor: "earlier-cursor",
                  hasMoreHistory: true,
                },
              );
            }
            return Thread.historyPage(40, [], { threadId: windowThreadId });
          },
          initialItems: () => [Thread.synced()],
        }),
        Thread.openLive(box, windowThreadId),
        Thread.loadEarlier(box, windowThreadId, {
          workAnchorId: windowRun.anchorId,
          expect: "loaded",
        }),
        Thread.expectState(
          box,
          windowThreadId,
          "reloaded without deferTurns, paged off-window, and expanded legacy fold",
          (_cur, { data, boundedUrls, historyUrls }) => {
            expect(boundedUrls.map((url) => url.searchParams.get("deferTurns"))).toEqual([
              "1",
              null,
            ]);
            expect(historyUrls.map((url) => url.searchParams.get("cursor"))).toEqual([
              deferredCursor,
              olderCursor,
              legacyCursor,
            ]);
            const afterExpand = data();
            expect(afterExpand.visibleTurnItems.map((row) => String(row.sourceItemId))).toEqual([
              "item-window-anchor",
              "item-window-mid",
              "item-window-work-2",
              "item-window-final",
              "item-window-newer",
              "item-window-newer-reply",
            ]);
            expect(afterExpand.messages.map((message) => String(message.id))).toEqual([
              "msg-window-mid",
              "msg-window-final",
              "msg-window-newer",
            ]);
            expect(afterExpand.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();
          },
        ),
        Thread.loadEarlier(box, windowThreadId, { expect: "loaded" }),
        Thread.expectHost(box, "subsequent history page omits deferTurns", ({ historyUrls }) => {
          expect(historyUrls.at(-1)?.searchParams.get("cursor")).toBe("earlier-cursor");
          expect(historyUrls.at(-1)?.searchParams.get("deferTurns")).toBeNull();
        }),
        Thread.closeLive(box, windowThreadId),

        // 2. Stale downgrade-reload 404 ignored after a newer WS snapshot replaced the thread.
        Thread.configure(box, {
          bounded: (url) =>
            url.searchParams.get("deferTurns") !== "1"
              ? Thread.httpJson(
                  404,
                  {
                    _tag: "EnvironmentResourceNotFoundError",
                    code: "not_found",
                    reason: "thread_not_found",
                    traceId: "trace-stale-downgrade-404",
                  },
                  { gate: "reload" },
                )
              : Thread.boundedSnapshot(50, staleInitialProjection, 3),
          history: () =>
            Thread.historyPage(50, [staleRun.expandedAnchor], { threadId: staleThreadId }),
          initialItems: () => [Thread.synced()],
        }),
        Thread.openLive(box, staleThreadId),
        Thread.acceptSub(box),
        Thread.startLoadEarlier(box, staleThreadId, {
          as: "expand",
          workAnchorId: staleRun.anchorId,
        }),
        Thread.awaitGate(box, "reload"),
        Thread.push(box, Thread.snapshot(51, restoredProjection)),
        Thread.expectState(box, staleThreadId, "restored WS snapshot applied", () => {}, {
          awaitPredicate: (s) =>
            Option.exists(s.data, (thread) =>
              thread.turnItems.some((item) => item.id === restored.item.id),
            ),
        }),
        Thread.releaseGate(box, "reload"),
        Thread.awaitLoadEarlier(box, "expand", { expect: "noop" }),
        Thread.expectState(
          box,
          staleThreadId,
          "stale 404 ignored without deleting thread",
          (cur, { data, storage }) => {
            expect(cur.status).not.toBe("deleted");
            expect(data().turnItems.map((item) => String(item.id))).toEqual([
              "item-stale404-restored",
            ]);
            expect(storage.counters.threadRemoves).toBe(0);
          },
        ),
        Thread.closeLive(box, staleThreadId),

        // 3. applyLock sequence rewind invalidates prior stream attempt & replays 11..13 + live 14.
        Thread.configure(box, {
          bounded: (url) =>
            url.searchParams.get("deferTurns") !== "1"
              ? Thread.boundedSnapshot(10, rewindReloadedProjection, 6, {
                  signal: "reloadResolved",
                })
              : Thread.boundedSnapshot(10, rewindInitialProjection, 6),
          history: () =>
            Thread.historyPage(10, [rewindRun.expandedAnchor], { threadId: rewindThreadId }),
          getTurnItem: (itemId) => (itemId === bgRunning1.id ? bgCompleted1 : bgRunning2),
          initialItems: (input, attempt) => {
            if (attempt === 1) return [Thread.synced()];
            const afterSequence = input.afterSequence ?? 0;
            const replayed = replayableEvents.filter(
              (item) => item.kind === "event" && item.sequence > afterSequence,
            );
            return [...replayed, Thread.synced()];
          },
          signalOnBatch: {
            name: "event13Sent",
            when: (batch) => batch.some((item) => item.kind === "event" && item.sequence === 13),
          },
        }),
        Thread.gateStorageLoad(box, rewindThreadId, { gate: "lock", skipFirst: 1 }),
        Thread.openLive(box, rewindThreadId),
        Thread.acceptSub(box, { as: "first" }),
        Thread.expectState(box, rewindThreadId, "initial sequence 10", () => {}, {
          awaitPredicate: (s) => s.sequence === 10,
        }),

        Thread.pushOn(box, "first", event11),
        Thread.pushOn(box, "first", event12),
        Thread.expectState(box, rewindThreadId, "advanced to sequence 12", () => {}, {
          awaitPredicate: (s) => s.sequence === 12,
        }),

        Thread.startReconcilePendingWork(box, rewindThreadId, { as: "reconcile" }),
        Thread.awaitGate(box, "lock"),
        Thread.startLoadEarlier(box, rewindThreadId, {
          as: "expand",
          workAnchorId: rewindRun.anchorId,
        }),
        Thread.awaitGate(box, "reloadResolved"),
        Thread.flushMicrotasks(),

        Thread.pushOn(box, "first", event13),
        Thread.awaitGate(box, "event13Sent"),
        Thread.flushMicrotasks(),

        Thread.releaseGate(box, "lock"),
        Thread.awaitReconcilePendingWork(box, "reconcile"),
        Thread.awaitLoadEarlier(box, "expand", { expect: "loaded" }),

        Thread.acceptSub(box, { as: "second" }),
        Thread.expectLive(box, rewindThreadId, { minSequence: 13 }),
        Thread.expectState(
          box,
          rewindThreadId,
          "replayed 11..13 without acceptDeferredTurns",
          (_cur, { data, subscribeInputs }) => {
            expect(subscribeInputs).toHaveLength(2);
            expect(subscribeInputs[0]?.afterSequence).toBe(10);
            expect(subscribeInputs[0]?.acceptDeferredTurns).toBe(true);
            expect(subscribeInputs[1]?.afterSequence).toBe(10);
            expect(subscribeInputs[1]?.acceptDeferredTurns).toBeUndefined();

            const replayedIds = new Set(
              data().visibleTurnItems.map((row) => String(row.sourceItemId)),
            );
            expect(replayedIds.has("item-rewind-mid")).toBe(true);
            expect(replayedIds.has("item-rewind-live-11")).toBe(true);
            expect(replayedIds.has("item-rewind-live-12")).toBe(true);
            expect(replayedIds.has("item-rewind-live-13")).toBe(true);
          },
        ),

        Thread.pushOn(box, "second", event14),
        Thread.expectLive(box, rewindThreadId, { sequence: 14 }),
        Thread.expectState(
          box,
          rewindThreadId,
          "live event 14 applied on replacement stream",
          (cur, { data }) => {
            expect(cur.status).toBe("live");
            expect(
              data().visibleTurnItems.some(
                (row) => String(row.sourceItemId) === "item-rewind-live-14",
              ),
            ).toBe(true);
          },
        ),
        Thread.closeLive(box, rewindThreadId),
      );
    },
  );
});
