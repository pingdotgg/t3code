import { EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Shell, Thread } = Story;
const { THREAD_ID } = Thread;
const THREAD = Thread.projection({ title: "Cached thread" });

const paginatedServerConfig = {
  threadResumeCompletionMarker: true,
  threadSnapshotPagination: true,
} as const;

describe("Spec: Thread Detail State, History Paging, and Deferred Turn Resolution", () => {
  it.effect(
    "retains warm thread data across remounts and aborts in-flight history loads on unmount",
    () => {
      const box = Thread.box("env-thread-warm-retention", {
        serverConfig: paginatedServerConfig,
      });

      return Story.make({ name: "thread-warm-retention-and-abort", hosts: [box] })(
        Thread.open(box, {
          initialItems: (input) =>
            input.afterSequence === undefined
              ? [Thread.snapshot(7, THREAD, { historyCursor: "older-1", hasMoreHistory: true })]
              : [],
          history: "deferred",
        }),

        // Advance to seq 8 and snapshot the live object reference.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        Thread.push(box, Thread.titleEvent(THREAD, 8, "Retained title"), Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live", title: "Retained title" }),
        Thread.remember(box, THREAD_ID, "before-remount"),

        // Warm unmount + remount preserves object identity and resumes from cursor 8.
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.mount(box, THREAD_ID),
        Thread.expect(box, THREAD_ID, { sameProjectionAs: "before-remount" }),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expectHost(box, {
          boundedRequests: 0,
          threadLoads: 1,
          subs: { opened: 2, active: 1 },
        }),
        Thread.push(box, Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live" }),

        // Start older-page load, unmount mid-flight -> HTTP request aborted cleanly.
        Thread.loadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older" }),
        Thread.await(box, THREAD_ID, { history: { loading: true } }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "older"),
        Thread.awaitTask(box, "older"),

        // Warm return clears loading state and permits retrying the same cursor without /bounded.
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box, { match: { afterSequence: 8 } }),
        Thread.expect(box, THREAD_ID, { history: { loading: false } }),
        Thread.loadEarlier(box, THREAD_ID, { as: "retried" }),
        Thread.acceptHistoryLoad(box, { as: "retried", cursor: "older-1" }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
        Thread.awaitHistoryAborted(box, "retried"),
        Thread.awaitTask(box, "retried"),
        Thread.expectHost(box, { subs: { opened: 3, active: 0 } }),
      );
    },
  );

  it.effect(
    "shows the newest page while a silent socket is replaced, then resumes from it, and keeps loaded older pages",
    () => {
      const box = Thread.box("env-thread-page-while-connecting", {
        serverConfig: paginatedServerConfig,
      });
      const page = Thread.projection({ title: "Newest page" });
      const olderItem = Thread.workItem("page-while-connecting-older", null, 1);
      const replaceSilentSocket = [
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        Connection.setEndpoint(box, { socketOpenDelay: "1 second" }),
        Story.Network.wakeup("network-changed"),
        Story.advance("200 millis"),
      ];

      return Story.make({ name: "thread-page-while-connecting", hosts: [box] })(
        Thread.open(box, {
          bounded: () =>
            Thread.boundedSnapshot(9, page, 4, { historyCursor: "older-1", hasMoreHistory: true }),
          history: "deferred",
        }),
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box),
        Thread.push(box, Thread.snapshot(7, THREAD), Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live", sequence: 7 }),
        Thread.expectHost(box, { boundedRequests: 0 }),

        // Text for a message this client does not hold forces a snapshot. The page is one.
        Thread.push(box, {
          kind: "text-delta",
          sequence: 8,
          target: "message",
          id: MessageId.make("message-not-held"),
          offset: 0,
          chunk: "text",
          occurredAt: THREAD.updatedAt,
        }),
        Thread.acceptSub(box, { without: ["afterSequence"] }),
        // The new network is not ready at first, so the page is asked for again.
        Connection.setEndpoint(box, { httpNetworkError: true, socketSilent: true }),
        ...replaceSilentSocket,
        Story.advance("100 millis"),
        Story.advance("300 millis"),
        Connection.setEndpoint(box, { httpNetworkError: false, socketSilent: false }),
        Story.advance("300 millis"),
        Story.advance("300 millis"),
        Thread.await(box, THREAD_ID, { title: "Newest page", sequence: 9 }),
        Story.Client.expectConnected(box, { generation: 1 }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Thread.acceptSub(box, { match: { afterSequence: 9 } }),
        Thread.push(
          box,
          Thread.titleEvent(THREAD, 8, "Already in the page"),
          Thread.titleEvent(THREAD, 10, "After the page"),
          Thread.synced(),
        ),
        Thread.await(box, THREAD_ID, { status: "live", title: "After the page", sequence: 10 }),

        Thread.loadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older", cursor: "older-1" }),
        Thread.resolveHistoryLoad(
          box,
          { snapshotSequence: 10, items: [olderItem], nextCursor: null, hasMoreHistory: false },
          "older",
        ),
        Thread.awaitTask(box, "older", { expect: "loaded" }),
        ...replaceSilentSocket,
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Thread.await(box, THREAD_ID, { visibleItems: [olderItem.id], title: "After the page" }),
        Thread.expectHost(box, { boundedRequests: 3 }),
      );
    },
  );

  it.effect("asks a LAN address for no page after the device left the network", () => {
    const box = Thread.box("env-thread-page-moved-network", {
      httpBaseUrl: "http://192.168.1.80:3773",
      serverConfig: paginatedServerConfig,
    });
    const page = Thread.projection({ title: "Newest page" });
    const reconnect = [
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Story.settle(),
    ];
    const wait = (time: "200 millis" | "500 millis" | "2 seconds") => [
      Story.advance(time),
      Story.settle(),
    ];
    return Story.make({ name: "thread-page-moved-network", hosts: [box] })(
      Thread.open(box, { bounded: () => Thread.boundedSnapshot(9, page, 4) }),
      Thread.mount(box, THREAD_ID),
      Thread.acceptSub(box),
      Thread.push(box, Thread.snapshot(7, THREAD), Thread.synced()),
      Thread.await(box, THREAD_ID, { status: "live", sequence: 7 }),
      Connection.setEndpoint(box, { socketOpenDelay: "2 seconds" }),

      // The address was checked before the move, and its ticket arrives after it.
      Auth.setHostFault(box, { wsTicket: { status: "slow", delay: "500 millis" } }),
      ...reconnect,
      Story.Network.wakeup("network-changed"),
      ...wait("500 millis"),
      ...wait("200 millis"),
      Thread.expectHost(box, { boundedRequests: 0 }),
      ...wait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Thread.acceptSub(box, { match: { afterSequence: 7 } }),
      Thread.push(box, Thread.synced()),

      // The same for a check made while the device was offline.
      Story.Network.setStatus("offline"),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "offline"),
      Story.Client.retryNow(box),
      ...wait("200 millis"),
      Story.Network.setStatus("online"),
      ...wait("500 millis"),
      ...wait("200 millis"),
      Thread.expectHost(box, { boundedRequests: 0 }),
      ...wait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 3 }),
      Thread.acceptSub(box, { match: { afterSequence: 7 } }),
      Thread.push(box, Thread.synced()),

      // The next check allows it again, and a move cancels the request under way.
      Auth.setHostFault(box, { wsTicket: null }),
      Connection.setEndpoint(box, { httpDelay: "200 millis" }),
      ...reconnect,
      ...wait("200 millis"),
      ...wait("200 millis"),
      Thread.expectHost(box, { boundedRequests: 1 }),
      Story.Network.wakeup("network-changed"),
      Story.settle(),
      ...wait("500 millis"),
      Thread.expect(box, THREAD_ID, { sequence: 7 }),
      Thread.expectHost(box, { boundedRequests: 1 }),
      ...wait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 4 }),
      Thread.acceptSub(box, { match: { afterSequence: 7 } }),
      Thread.push(box, Thread.synced()),

      // An attempt that adopts a replacement repeats its last step, which is no new check.
      Auth.setHostFault(box, { wsTicket: { status: "slow", delay: "2 seconds" } }),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      ...wait("200 millis"),
      ...wait("200 millis"),
      Thread.expectHost(box, { boundedRequests: 2 }),
      Story.Network.setStatus("offline"),
      ...wait("500 millis"),
      ...wait("500 millis"),
      Story.Client.awaitPhase(box, "connecting"),
      ...wait("2 seconds"),
      ...wait("500 millis"),
      Thread.expectHost(box, { boundedRequests: 2 }),
    );
  });

  it.effect("joins the newest page to older turns that grew live, then resumes them", () => {
    const box = Thread.box("env-thread-page-joins", { serverConfig: paginatedServerConfig });
    const runId = RunId.make("run-page-joins");
    const row = (n: number, status: "completed" | "running" = "completed") =>
      Thread.workItem(`joined-${n}`, runId, n, { status });
    const ids = (...rows: ReadonlyArray<number>) => rows.map((n) => `joined-${n}`);
    // The page leaves out this row but holds its message.
    const reply = Thread.turnMessage("joined-2", "message-joined-2", runId, 2, "Hello there");
    const streaming = { text: "Hello", streaming: true };
    const heldReply = {
      item: { ...reply.item, ...streaming, status: "running", completedAt: null },
      message: { ...reply.message, ...streaming },
    } as typeof reply;
    const replyEvent = {
      threadId: THREAD_ID,
      runId,
      nodeId: reply.item.nodeId!,
      occurredAt: THREAD.updatedAt,
    };
    let requests = 0;

    return Story.make({ name: "thread-page-joins", hosts: [box] })(
      Thread.open(box, {
        bounded: () => {
          requests += 1;
          const [sequence, turnItems] =
            requests === 1 ? ([9, [row(3), row(4)]] as const) : ([20, [row(8)]] as const);
          return Thread.boundedSnapshot(
            sequence,
            Thread.projection({ title: "Newest page", messages: [reply.message], turnItems }),
            4,
            { historyCursor: "above-page", hasMoreHistory: true },
          );
        },
      }),
      Thread.mount(box, THREAD_ID),
      Thread.acceptSub(box),
      Thread.push(
        box,
        Thread.snapshot(
          3,
          Thread.projection({
            messages: [heldReply.message],
            turnItems: [row(1, "running"), heldReply.item, row(3, "running")],
          }),
        ),
        Thread.synced(),
      ),
      Thread.await(box, THREAD_ID, { status: "live", sequence: 3 }),
      Connection.setEndpoint(box, { socketOpenDelay: "1 second" }),
      Story.Host.dropSockets(box),
      Story.settle(),
      Story.advance("1 second"),
      Thread.await(box, THREAD_ID, { title: "Newest page", visibleItems: ids(1, 2, 3, 4) }),
      Thread.expect(box, THREAD_ID, { itemStatus: { "joined-1": "running" } }),
      Story.advance("1 second"),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),

      // The rows above the page are as old as the cursor, so the resume starts there.
      Thread.acceptSub(box, { match: { afterSequence: 3 } }),
      Thread.push(
        box,
        {
          kind: "event",
          sequence: 4,
          event: {
            ...replyEvent,
            id: EventId.make("event-reply-message"),
            type: "message.updated",
            payload: heldReply.message,
          },
        },
        {
          kind: "event",
          sequence: 5,
          event: {
            ...replyEvent,
            id: EventId.make("event-reply-item"),
            type: "turn-item.updated",
            payload: heldReply.item,
          },
        },
        {
          kind: "text-delta",
          sequence: 6,
          target: "message",
          id: reply.message.id,
          mirrorItemId: reply.item.id,
          offset: 5,
          chunk: " there",
          occurredAt: THREAD.updatedAt,
          done: true,
        },
        Thread.workItemEvent(THREAD_ID, runId, 7, "joined-1", 1),
        Thread.titleEvent(THREAD, 8, "Already in the page"),
        Thread.synced(),
      ),
      Thread.await(box, THREAD_ID, { status: "live" }),
      Thread.expect(box, THREAD_ID, {
        title: "Newest page",
        sequence: 9,
        visibleItems: ids(1, 2, 3, 4),
        itemStatus: { "joined-1": "completed", "joined-2": "completed", "joined-3": "completed" },
      }),

      // Turns are missing between the rows held and this page.
      Connection.setEndpoint(box, { socketOpenDelay: "10 seconds" }),
      Story.Host.dropSockets(box),
      Story.settle(),
      Story.advance("5 seconds"),
      Story.settle(),
      Thread.expectHost(box, { boundedRequests: 2 }),
      Thread.expect(box, THREAD_ID, { sequence: 9, visibleItems: ids(1, 2, 3, 4) }),
      Story.advance("10 seconds"),
    );
  });

  it.effect("keeps the newest page when a snapshot the socket sent earlier lands after it", () => {
    const box = Thread.box("env-thread-late-snapshot", { serverConfig: paginatedServerConfig });
    const run = Thread.deferredRun("late-snapshot", 1, { itemCount: 3, lastOrdinal: 3 });
    const page = Thread.projection({
      title: "Newest page",
      messages: [run.final.message],
      turnItems: [run.anchor, run.final.item],
    });

    return Story.make({ name: "thread-late-snapshot", hosts: [box] })(
      Thread.open(box, {
        bounded: () => Thread.boundedSnapshot(9, page, 3),
        history: "deferred",
      }),
      Thread.mount(box, THREAD_ID),
      Thread.acceptSub(box),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Connection.setEndpoint(box, { socketOpenDelay: "1 second" }),
      Story.Network.wakeup("network-changed"),
      Story.advance("200 millis"),
      Thread.await(box, THREAD_ID, { title: "Newest page", sequence: 9 }),
      Thread.loadEarlier(box, THREAD_ID, { as: "fold", workAnchorId: run.anchorId }),
      Thread.acceptHistoryLoad(box, { as: "fold" }),
      Thread.push(box, Thread.snapshot(9, page), Thread.snapshot(7, THREAD), Thread.synced()),
      Thread.await(box, THREAD_ID, { status: "live" }),
      Thread.expect(box, THREAD_ID, { title: "Newest page", sequence: 9 }),
      Thread.resolveHistoryLoad(
        box,
        {
          snapshotSequence: 9,
          items: [run.expandedAnchor],
          nextCursor: null,
          hasMoreHistory: false,
          deferredTurn: true,
        },
        "fold",
      ),
      Thread.awaitTask(box, "fold", { expect: "loaded" }),
      Story.advance("2 seconds"),
    );
  });

  it.effect(
    "keeps the newest page when an older HTTP answer lands after it, and an open fold",
    () => {
      const box = Thread.box("env-thread-late-answer", { serverConfig: paginatedServerConfig });
      const run = Thread.deferredRun("late-answer", 1, { itemCount: 3, lastOrdinal: 3 });
      const page = (title: string) =>
        Thread.projection({
          title,
          messages: [run.final.message],
          turnItems: [run.anchor, run.final.item],
        });
      const silentSocket = [
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        Connection.setEndpoint(box, { socketOpenDelay: "2 seconds" }),
        Story.Network.wakeup("application-active-probe"),
      ];
      let requests = 0;

      return Story.make({ name: "thread-late-answer", hosts: [box] })(
        Thread.open(box, {
          history: "deferred",
          bounded: () => {
            requests += 1;
            if (requests === 1) return Thread.httpStatus(503);
            if (requests === 2) {
              return Thread.boundedSnapshot(7, page("Older answer"), 3, { gate: "older" });
            }
            return Thread.boundedSnapshot(requests === 3 ? 9 : 12, page(`Page ${requests}`), 3);
          },
        }),
        Thread.mount(box, THREAD_ID),
        Thread.acceptSub(box),
        Story.Host.dropSockets(box),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Thread.awaitGate(box, "older"),

        ...silentSocket,
        Story.advance("200 millis"),
        Thread.await(box, THREAD_ID, { sequence: 9 }),
        Thread.releaseGate(box, "older"),
        Thread.acceptSub(box, { match: { afterSequence: 9 } }),
        Thread.push(box, Thread.synced()),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Thread.acceptSub(box, { match: { afterSequence: 9 } }),
        Thread.push(box, Thread.synced()),
        Thread.await(box, THREAD_ID, { status: "live", sequence: 9 }),

        Thread.loadEarlier(box, THREAD_ID, { as: "fold", workAnchorId: run.anchorId }),
        Thread.acceptHistoryLoad(box, { as: "fold" }),
        ...silentSocket,
        Story.advance("1 second"),
        Thread.resolveHistoryLoad(
          box,
          {
            snapshotSequence: 9,
            items: [run.expandedAnchor],
            nextCursor: null,
            hasMoreHistory: false,
            deferredTurn: true,
          },
          "fold",
        ),
        Thread.awaitTask(box, "fold", { expect: "loaded" }),
        Story.advance("2 seconds"),
      );
    },
  );

  it.effect(
    "removes the saved copy of a deleted thread, open or not, and keeps an archived thread's",
    () => {
      const box = Shell.box("env-thread-deleted-copy", { serverConfig: paginatedServerConfig });
      const closed = ThreadId.make("thread-deleted-while-closed");
      const open = ThreadId.make("thread-deleted-while-open");
      const archived = ThreadId.make("thread-archived");
      const read = (threadId: ThreadId) => [
        Thread.mount(box, threadId),
        Thread.acceptSub(box, { match: { threadId } }),
        Thread.push(box, Thread.snapshot(7, Thread.projection({ threadId })), Thread.synced()),
        Thread.await(box, threadId, { status: "live" }),
      ];
      const leave = (threadId: ThreadId) => [
        Thread.unmount(box, threadId),
        Thread.awaitSubClosed(box),
        Story.settle(),
      ];
      const expectSaved = (...threadIds: ReadonlyArray<ThreadId>) =>
        Story.do(`saved copies: ${threadIds.join(", ")}`, (state) => {
          expect(
            [...state.storage.threadCache.values()].map((saved) => saved.projection.thread.id),
          ).toEqual(threadIds);
        });

      return Story.make({ name: "thread-deleted-copy", hosts: [box] })(
        Thread.open(box),
        Shell.open(box),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(7), Shell.synced()),
        Shell.expectLive(box, { sequence: 7 }),

        ...read(closed),
        ...leave(closed),
        ...read(archived),
        ...leave(archived),
        expectSaved(closed, archived),
        Shell.push(
          box,
          Shell.threadRemoved(8, archived),
          Shell.threadRemoved(9, closed, { deleted: true }),
        ),
        Shell.expectLive(box, { sequence: 9 }),
        Story.settle(),
        expectSaved(archived),

        // The reader leaves before its own delete event arrives.
        ...read(open),
        Shell.push(box, Shell.threadRemoved(10, open, { deleted: true })),
        Shell.expectLive(box, { sequence: 10 }),
        Story.settle(),
        ...leave(open),
        expectSaved(archived),
      );
    },
  );

  it.effect(
    "opens from bounded socket snapshots without HTTP and merges older history pages",
    () => {
      const box = Thread.box("env-thread-socket-snapshot", {
        serverConfig: paginatedServerConfig,
      });
      const olderItem = Thread.workItem("socket-fallback-older-item", null, 1, {
        title: "Earlier command",
        input: "pwd",
        output: "/workspace",
      });

      return Story.make({ name: "thread-socket-snapshot", hosts: [box] })(
        Thread.open(box, { history: "deferred" }),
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
        Thread.await(box, THREAD_ID, {
          status: "live",
          history: { historyCursor: "socket-older-1" },
        }),

        Thread.loadEarlier(box, THREAD_ID, { as: "older" }),
        Thread.acceptHistoryLoad(box, { as: "older", cursor: "socket-older-1" }),
        Thread.resolveHistoryLoad(
          box,
          { snapshotSequence: 12, items: [olderItem], nextCursor: null, hasMoreHistory: false },
          "older",
        ),
        Thread.awaitTask(box, "older", { expect: "loaded" }),
        Thread.await(box, THREAD_ID, {
          visibleItems: [olderItem.id],
          history: {
            historyCursor: null,
            hasMoreHistory: false,
            loading: false,
            error: null,
            expanded: true,
            latestLocalTurnOrdinal: 4,
          },
        }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, THREAD_ID),
        Thread.awaitSubClosed(box),
      );
    },
  );

  it.effect(
    "orders mixed replay batches around a replacement snapshot and advances the resume cursor",
    () => {
      const box = Thread.box("env-thread-replay-batch", {
        serverConfig: paginatedServerConfig,
      });
      const batchThreadId = ThreadId.make("thread-replay-batch");
      const batchThread = Thread.projection({ threadId: batchThreadId, title: "Cached thread" });

      return Story.make({ name: "thread-mixed-replay-batch", hosts: [box] })(
        Thread.open(box, {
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
        Thread.await(box, batchThreadId, {
          status: "live",
          title: "After snapshot",
          history: { historyCursor: "older-batch", latestLocalTurnOrdinal: 10 },
        }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),

        Thread.mount(box, batchThreadId),
        Thread.acceptSub(box, { match: { afterSequence: 21 } }),
        Thread.expectHost(box, { boundedRequests: 0 }),
        Thread.unmount(box, batchThreadId),
        Thread.awaitSubClosed(box),
      );
    },
  );

  it.effect(
    "expands a targeted deferred run while concurrent reconcilePendingWork settles running items",
    () => {
      const box = Thread.box("env-deferred-targeted-jump");
      const runs = [1, 2, 3, 4, 5].map((index) => Thread.deferredRun(`jump-${index}`, index * 200));
      const backgroundRunning = Thread.workItem("item-bg-running", runs[0]!.runId, 1200, {
        status: "running",
      });
      const backgroundCompleted = Thread.workItem("item-bg-running", runs[0]!.runId, 1200);
      const initialProjection = Thread.projection({
        messages: runs.map((run) => run.final.message),
        turnItems: [...runs.flatMap((run) => [run.anchor, run.final.item]), backgroundRunning],
      });

      return Story.make({ name: "deferred-targeted-jump-and-reconcile", hosts: [box] })(
        Thread.open(box, {
          bounded: () => Thread.boundedSnapshot(20, initialProjection, 1200),
          history: (url) => {
            const matched = runs.find((run) => run.cursor === url.searchParams.get("cursor"));
            return matched === undefined
              ? Thread.httpStatus(404, "Not found")
              : Thread.historyPage(20, [matched.expandedAnchor, matched.mid.item], {
                  messages: [matched.mid.message],
                  deferredTurn: true,
                  gate: "run1",
                });
          },
          initialItems: () => [Thread.synced()],
          getTurnItem: (itemId) => (itemId === backgroundRunning.id ? backgroundCompleted : null),
        }),
        Thread.openLive(box, THREAD_ID),
        Thread.acceptSub(box),

        Thread.loadEarlier(box, THREAD_ID, {
          as: "jump1",
          throughEntryId: "msg-jump-1-mid",
          range: { detach: true, runId: runs[0]!.runId },
        }),
        Thread.awaitGate(box, "run1"),
        Thread.expect(box, THREAD_ID, { history: { loading: true } }),

        Thread.reconcilePendingWork(box, THREAD_ID),
        Thread.expect(box, THREAD_ID, {
          history: { loading: true },
          itemStatus: { [backgroundRunning.id]: "completed" },
        }),
        Thread.expectHost(box, { getTurnItemCalls: [backgroundRunning.id] }),

        Thread.releaseGate(box, "run1"),
        Thread.awaitTask(box, "jump1", { expect: "loaded" }),
        Thread.expectHost(box, {
          historyCount: 1,
          lastHistoryParams: {
            view: "work",
            cursor: "cursor-jump-1",
            throughEntryId: "item-jump-1-anchor",
          },
        }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false, error: null },
          visibleItemsPrefix: ["item-jump-1-anchor", "item-jump-1-mid", "item-jump-1-final"],
          messagesInclude: ["msg-jump-1-mid"],
          expandedItems: ["item-jump-1-anchor"],
          itemStatus: { [backgroundRunning.id]: "completed" },
          deferredItems: [
            "item-jump-2-anchor",
            "item-jump-3-anchor",
            "item-jump-4-anchor",
            "item-jump-5-anchor",
          ],
        }),
      );
    },
  );

  it.effect(
    "caps untargeted deferred-turn jumps at 2 folds, retries 503s, and stops after exhausting folds",
    () => {
      const box = Thread.box("env-deferred-untargeted-jumps");
      const runs = [2, 3, 4, 5].map((index) => Thread.deferredRun(`jump-${index}`, index * 200));
      const initialProjection = Thread.projection({
        messages: runs.map((run) => run.final.message),
        turnItems: runs.flatMap((run) => [run.anchor, run.final.item]),
      });
      let failRun3Once = true;

      return Story.make({ name: "deferred-untargeted-jumps", hosts: [box] })(
        Thread.open(box, {
          bounded: () => Thread.boundedSnapshot(20, initialProjection, 1200),
          history: (url) => {
            const matched = runs.find((run) => run.cursor === url.searchParams.get("cursor"));
            if (matched === undefined) return Thread.httpStatus(404, "Not found");
            if (matched.cursor === "cursor-jump-3" && failRun3Once) {
              failRun3Once = false;
              return Thread.httpStatus(503, "Unavailable");
            }
            return Thread.historyPage(20, [matched.expandedAnchor, matched.mid.item], {
              messages: [matched.mid.message],
              deferredTurn: true,
            });
          },
          initialItems: () => [Thread.synced()],
        }),
        Thread.openLive(box, THREAD_ID),
        Thread.acceptSub(box),

        // Untargeted jump without runId caps at 2 folds (jump-5, jump-4).
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-jump-3-mid",
          range: { detach: true },
          expect: "loaded",
        }),
        Thread.expectHost(box, { historyCursors: ["cursor-jump-5", "cursor-jump-4"] }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false },
          deferredItems: ["item-jump-2-anchor", "item-jump-3-anchor"],
        }),

        // Transient 503 fails the attempt; retry succeeds on jump-3 while leaving jump-2 deferred.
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
        Thread.expectHost(box, {
          historyCursors: ["cursor-jump-5", "cursor-jump-4", "cursor-jump-3", "cursor-jump-3"],
        }),
        Thread.expect(box, THREAD_ID, {
          messagesInclude: ["msg-jump-3-mid"],
          deferredItems: ["item-jump-2-anchor"],
        }),

        // Untargeted miss expands remaining jump-2 -> noop; repeat miss issues 0 extra fetches.
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectHost(box, {
          historyCursors: [
            "cursor-jump-5",
            "cursor-jump-4",
            "cursor-jump-3",
            "cursor-jump-3",
            "cursor-jump-2",
          ],
        }),
        Thread.expect(box, THREAD_ID, {
          history: { loading: false, error: null },
          deferredItems: [],
        }),
        Thread.loadEarlier(box, THREAD_ID, {
          throughEntryId: "msg-does-not-exist",
          range: { detach: true },
          expect: "noop",
        }),
        Thread.expectHost(box, { historyCount: 5 }),
      );
    },
  );

  it.effect(
    "aborts an in-flight deferred jump cleanly when a replacement WS snapshot arrives",
    () => {
      const box = Thread.box("env-deferred-replace");
      const replaceThreadId = ThreadId.make("thread-deferred-replace");
      const replaceRun = Thread.deferredRun("replace", 200, { threadId: replaceThreadId });
      const initialProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.anchor, replaceRun.final.item],
      });
      const replacementProjection = Thread.projection({
        threadId: replaceThreadId,
        messages: [replaceRun.final.message],
        turnItems: [replaceRun.final.item],
      });

      return Story.make({ name: "deferred-replace-snapshot-abort", hosts: [box] })(
        Thread.open(box, {
          bounded: () => Thread.boundedSnapshot(20, initialProjection, 360),
          history: () =>
            Thread.historyPage(20, [replaceRun.expandedAnchor, replaceRun.mid.item], {
              threadId: replaceThreadId,
              messages: [replaceRun.mid.message],
              deferredTurn: true,
              gate: "replace",
            }),
          initialItems: () => [Thread.synced()],
        }),
        Thread.openLive(box, replaceThreadId),
        Thread.acceptSub(box),
        Thread.loadEarlier(box, replaceThreadId, {
          as: "replaceJump",
          throughEntryId: "msg-replace-mid",
          range: { detach: true },
        }),
        Thread.awaitGate(box, "replace"),
        Thread.push(box, Thread.snapshot(25, replacementProjection)),
        Thread.await(box, replaceThreadId, { visibleItems: [replaceRun.final.item.id] }),
        Thread.releaseGate(box, "replace"),
        Thread.awaitTask(box, "replaceJump", { expect: "noop" }),
        Thread.expect(box, replaceThreadId, {
          history: { loading: false, error: null },
          visibleItems: [replaceRun.final.item.id],
        }),
      );
    },
  );

  it.effect(
    "reloads without deferTurns on a downgraded server, pages off-window folds, and omits deferTurns afterwards",
    () => {
      const box = Thread.box("env-downgrade-window");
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
      const initialProjection = Thread.projection({
        threadId: windowThreadId,
        messages: [windowRun.final.message, newerReply.message],
        turnItems: [windowRun.anchor, windowRun.final.item, newerItem, newerReply.item],
      });
      const reloadedProjection = Thread.projection({
        threadId: windowThreadId,
        messages: [newerReply.message],
        turnItems: [newerItem, newerReply.item],
      });

      return Story.make({ name: "downgrade-window-recovery", hosts: [box] })(
        Thread.open(box, {
          bounded: (url) => {
            const withoutDeferTurns = url.searchParams.get("deferTurns") !== "1";
            return Thread.boundedSnapshot(
              40,
              withoutDeferTurns ? reloadedProjection : initialProjection,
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
        Thread.expectHost(box, {
          boundedDeferTurns: ["1", null],
          historyCursors: [deferredCursor, olderCursor, legacyCursor],
        }),
        Thread.expect(box, windowThreadId, {
          visibleItems: [
            "item-window-anchor",
            "item-window-mid",
            "item-window-work-2",
            "item-window-final",
            "item-window-newer",
            "item-window-newer-reply",
          ],
          messages: ["msg-window-mid", "msg-window-final", "msg-window-newer"],
          expandedItems: ["item-window-anchor"],
        }),
        Thread.loadEarlier(box, windowThreadId, { expect: "loaded" }),
        Thread.expectHost(box, {
          lastHistoryParams: { cursor: "earlier-cursor", deferTurns: null },
        }),
      );
    },
  );

  it.effect(
    "ignores a stale downgrade-reload 404 after a newer WS snapshot replaces the thread",
    () => {
      const box = Thread.box("env-downgrade-stale-404");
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
      const initialProjection = Thread.projection({
        threadId: staleThreadId,
        messages: [staleRun.final.message],
        turnItems: [staleRun.anchor, staleRun.final.item],
      });
      const restoredProjection = Thread.projection({
        threadId: staleThreadId,
        messages: [restored.message],
        turnItems: [restored.item],
      });

      return Story.make({ name: "downgrade-stale-404", hosts: [box] })(
        Thread.open(box, {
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
              : Thread.boundedSnapshot(50, initialProjection, 3),
          history: () =>
            Thread.historyPage(50, [staleRun.expandedAnchor], { threadId: staleThreadId }),
          initialItems: () => [Thread.synced()],
        }),
        Thread.openLive(box, staleThreadId),
        Thread.acceptSub(box),
        Thread.loadEarlier(box, staleThreadId, { as: "expand", workAnchorId: staleRun.anchorId }),
        Thread.awaitGate(box, "reload"),
        Thread.push(box, Thread.snapshot(51, restoredProjection)),
        Thread.await(box, staleThreadId, { turnItems: [restored.item.id] }),
        Thread.releaseGate(box, "reload"),
        Thread.awaitTask(box, "expand", { expect: "noop" }),
        Thread.expect(box, staleThreadId, {
          notStatus: "deleted",
          turnItems: ["item-stale404-restored"],
        }),
        Thread.expectHost(box, { threadRemoves: 0 }),
      );
    },
  );

  it.effect(
    "rewinds sequence under applyLock, invalidates prior stream attempt, and replays missed events on resubscribe",
    () => {
      const box = Thread.box("env-downgrade-rewind");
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
      const initialProjection = Thread.projection({
        threadId: rewindThreadId,
        activeRunId: "run-rewind-active",
        messages: [rewindRun.final.message],
        turnItems: [rewindRun.anchor, rewindRun.final.item, bgRunning1, bgRunning2],
      });
      const reloadedProjection = Thread.projection({
        threadId: rewindThreadId,
        activeRunId: "run-rewind-active",
        messages: [rewindRun.mid.message, rewindRun.final.message],
        turnItems: [
          rewindRun.expandedAnchor,
          rewindRun.mid.item,
          rewindRun.final.item,
          bgRunning1,
          bgRunning2,
        ],
      });
      const [event11, event12, event13, event14] = [11, 12, 13, 14].map((seq, idx) =>
        Thread.workItemEvent(
          rewindThreadId,
          rewindRun.runId,
          seq,
          `item-rewind-live-${seq}`,
          7 + idx,
        ),
      );
      const replayableEvents = [event11!, event12!, event13!] as const;

      return Story.make({ name: "downgrade-sequence-rewind", hosts: [box] })(
        Thread.open(box, {
          bounded: (url) =>
            url.searchParams.get("deferTurns") !== "1"
              ? Thread.boundedSnapshot(10, reloadedProjection, 6, { signal: "reloadResolved" })
              : Thread.boundedSnapshot(10, initialProjection, 6),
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
          gateStorageLoad: { threadId: rewindThreadId, gate: "lock", skipFirst: 1 },
        }),
        Thread.openLive(box, rewindThreadId),
        Thread.acceptSub(box, { as: "first" }),
        Thread.await(box, rewindThreadId, { sequence: 10 }),

        Thread.pushOn(box, "first", event11!),
        Thread.pushOn(box, "first", event12!),
        Thread.await(box, rewindThreadId, { sequence: 12 }),

        Thread.reconcilePendingWork(box, rewindThreadId, { as: "reconcile" }),
        Thread.awaitGate(box, "lock"),
        Thread.loadEarlier(box, rewindThreadId, { as: "expand", workAnchorId: rewindRun.anchorId }),
        Thread.awaitGate(box, "reloadResolved"),
        Thread.flushMicrotasks(),

        Thread.pushOn(box, "first", event13!),
        Thread.flushMicrotasks(),

        Thread.releaseGate(box, "lock"),
        Thread.awaitTask(box, "reconcile"),
        Thread.awaitTask(box, "expand", { expect: "loaded" }),

        Thread.acceptSub(box, { as: "second" }),
        Thread.await(box, rewindThreadId, {
          status: "live",
          minSequence: 13,
          visibleItemsInclude: [
            "item-rewind-mid",
            "item-rewind-live-11",
            "item-rewind-live-12",
            "item-rewind-live-13",
          ],
        }),
        Thread.expectHost(box, {
          subscribeInputs: [
            { afterSequence: 10, acceptDeferredTurns: true },
            { afterSequence: 10, acceptDeferredTurns: undefined },
          ],
        }),

        Thread.pushOn(box, "second", event14!),
        Thread.await(box, rewindThreadId, {
          status: "live",
          sequence: 14,
          visibleItemsInclude: ["item-rewind-live-14"],
        }),
      );
    },
  );
});
