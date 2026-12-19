import {
  ChatAttachmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProviderDriverKind,
  RunId,
  TurnItemId,
  type GuestShareView,
  type GuestStreamEvent,
  type OrchestrationV2TurnItem,
  type ThreadGuestMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import {
  applyGuestStreamEvent,
  createGuestAttachmentUrls,
  initialGuestStreamState,
  guestFilesProblem,
  unplacedGuestMessages,
  type GuestStreamState,
} from "./guestStream.logic";

const view: GuestShareView = {
  shareId: GuestShareId.make("share-1"),
  title: "Fix login",
  guestName: "Sam",
  expiresAt: "2026-10-24T00:00:00.000Z",
  messages: [],
  model: { driver: null, name: "gpt-5.4" },
};

const projection = makeThreadProjectionFixture();
const now = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");

const base = {
  threadId: projection.thread.id,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

const reply = (id: string, text: string): OrchestrationV2TurnItem => ({
  ...base,
  id: TurnItemId.make(id),
  type: "assistant_message",
  messageId: MessageId.make(id),
  text,
  streaming: false,
});

const guestMessageRow = (id: string, guestMessageId: GuestMessageId): OrchestrationV2TurnItem => ({
  ...base,
  id: TurnItemId.make(id),
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  messageId: MessageId.make(id),
  inputIntent: "turn_start",
  text: "Why?",
  context: { version: 1, records: [], guest: { guestMessageId, name: "Sam", text: "Why?" } },
  attachments: [],
});

const snapshot = (snapshotSequence = 1): GuestStreamEvent => ({
  type: "thread",
  item: { kind: "snapshot", snapshotSequence, projection },
});

const itemEvent = (sequence: number, item: OrchestrationV2TurnItem): GuestStreamEvent => ({
  type: "thread",
  item: {
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      type: "turn-item.updated",
      threadId: projection.thread.id,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: projection.thread.providerInstanceId,
      occurredAt: now,
      payload: item,
    },
  },
});

const apply = (events: ReadonlyArray<GuestStreamEvent>, state = initialGuestStreamState) =>
  events.reduce<GuestStreamState>(applyGuestStreamEvent, state);

const itemIds = (state: GuestStreamState) =>
  state.projection?.visibleTurnItems.map((row) => row.item.id) ?? [];

describe("applyGuestStreamEvent", () => {
  it("builds the thread from the snapshot and applies each later event once", () => {
    const once = apply([{ type: "view", view }, snapshot(1), itemEvent(2, reply("a1", "Hi"))]);
    expect(itemIds(once)).toEqual(["a1"]);
    // A replayed or older event changes nothing.
    expect(apply([itemEvent(2, reply("a1", "Changed"))], once)).toBe(once);
  });

  it("merges older pages in front, only for the cursor the thread is at", () => {
    const windowed: GuestStreamEvent = {
      type: "thread",
      item: {
        kind: "snapshot",
        snapshotSequence: 1,
        projection,
        historyCursor: "cursor-1",
        hasMoreHistory: true,
      },
    };
    const page = (id: string, nextCursor: string | null) => ({
      snapshotSequence: 1,
      items: [
        {
          position: 0,
          visibility: "local" as const,
          sourceThreadId: projection.thread.id,
          sourceItemId: TurnItemId.make(id),
          item: reply(id, "Earlier"),
        },
      ],
      nextCursor,
      hasMoreHistory: nextCursor !== null,
    });
    const live = apply([windowed, itemEvent(2, reply("a1", "Hi"))]);
    expect(live.historyCursor).toBe("cursor-1");
    // A page fetched before a reconnect moved the cursor changes nothing.
    const stale = { type: "history-page" as const, cursor: "cursor-0", page: page("old", null) };
    expect(applyGuestStreamEvent(live, stale)).toBe(live);
    const merged = applyGuestStreamEvent(live, {
      type: "history-page",
      cursor: "cursor-1",
      page: page("o1", null),
    });
    expect(itemIds(merged)).toEqual(["o1", "a1"]);
    expect(merged.historyCursor).toBeNull();
  });

  it("shows queued guest messages sent directly or approved before the page opened", () => {
    const guestMessageId = GuestMessageId.make("approved");
    const runId = RunId.make("run-queued");
    const queuedSnapshot = {
      type: "thread",
      item: {
        kind: "snapshot",
        snapshotSequence: 1,
        projection: {
          ...projection,
          runs: [
            {
              id: runId,
              threadId: projection.thread.id,
              ordinal: 2,
              providerInstanceId: projection.thread.providerInstanceId,
              modelSelection: projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("m-approved"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued",
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          messages: [
            {
              id: MessageId.make("m-approved"),
              threadId: projection.thread.id,
              runId,
              nodeId: null,
              role: "user",
              createdBy: "user",
              creationSource: "web",
              text: "Why?",
              context: {
                version: 1,
                records: [],
                guest: { guestMessageId, name: "Sam", text: "Why?" },
              },
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
        },
      },
    } satisfies GuestStreamEvent;
    const sentView: GuestShareView = {
      ...view,
      messages: [
        {
          id: guestMessageId,
          text: "Why?",
          status: "sent",
          submittedAt: "2026-10-23T10:00:00.000Z",
        },
      ],
    };
    const queued = queuedSnapshot.item.projection;
    const live = apply([
      { type: "view", view: { ...sentView, permission: "trusted" } },
      { type: "thread", item: { ...queuedSnapshot.item, projection: { ...queued, messages: [] } } },
      {
        type: "thread",
        item: {
          kind: "event",
          sequence: 2,
          event: {
            id: EventId.make("trusted-queued"),
            type: "message.updated",
            threadId: projection.thread.id,
            runId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: projection.thread.providerInstanceId,
            occurredAt: now,
            payload: queued.messages[0]!,
          },
        },
      },
    ]);
    expect([...live.awaitingRowIds]).toEqual([guestMessageId]);
    const full = apply([
      { type: "view", view: { ...sentView, permission: "full" } },
      queuedSnapshot,
    ]);
    expect(full.awaitingRowIds.size).toBe(0);
    const opened = apply([{ type: "view", view: sentView }, queuedSnapshot]);
    expect([...opened.awaitingRowIds]).toEqual([guestMessageId]);
    const placed = apply([itemEvent(2, guestMessageRow("u1", guestMessageId))], opened);
    expect(placed.awaitingRowIds.size).toBe(0);
  });

  it("replaces the thread on a new snapshot, as after a reconnect", () => {
    const before = apply([snapshot(1), itemEvent(2, reply("a1", "Hi")), { type: "ended" }]);
    const after = apply([snapshot(1)], { ...before, ended: false });
    expect(itemIds(after)).toEqual([]);
  });
});

describe("unplacedGuestMessages", () => {
  const message = (id: string, status: ThreadGuestMessage["status"], submittedAt: string) => ({
    id: GuestMessageId.make(id),
    text: id,
    status,
    submittedAt,
  });

  it("shows pending ones, and resolved ones only if this page saw them waiting", () => {
    const messages = [
      message("late", "pending", "2026-10-23T10:05:00.000Z"),
      message("placed", "sent", "2026-10-23T10:00:00.000Z"),
      message("queued", "sent", "2026-10-23T09:59:00.000Z"),
      message("dismissed", "dismissed", "2026-10-23T10:01:00.000Z"),
      message("old-history", "sent", "2026-10-23T09:00:00.000Z"),
    ];
    const seen = new Set(
      ["placed", "queued", "dismissed", "late"].map((id) => GuestMessageId.make(id)),
    );
    const items = [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: projection.thread.id,
        sourceItemId: TurnItemId.make("u1"),
        item: guestMessageRow("u1", GuestMessageId.make("placed")),
      },
    ];
    expect(unplacedGuestMessages(messages, items, seen).map((m) => m.id)).toEqual([
      "queued",
      "dismissed",
      "late",
    ]);
  });
});

it("applies the owner attachment limits only to full access", () => {
  const mb = 1024 * 1024;
  const file = { type: "text/plain", size: 50 * mb };
  const image = { type: "image/png", size: 10 * mb };
  const small = { ...file, size: 1 };
  const files = Array.from({ length: 5 }, () => small);
  for (const permission of ["approval", "trusted"] as const) {
    expect(guestFilesProblem(files, permission)).not.toBeNull();
    expect(guestFilesProblem([image], permission)).toBeNull();
    expect(guestFilesProblem([image, small], permission)).not.toBeNull();
  }
  const limit = [file, file, file, file, file, { ...file, size: 6 * mb }];
  expect(guestFilesProblem(limit, "full")).toBeNull();
  expect(guestFilesProblem([...limit, small], "full")).toBe(
    "Attached files can total up to 256 MiB per message.",
  );
  expect(
    guestFilesProblem([...files, file, ...Array.from({ length: 8 }, () => image)], "full"),
  ).toBeNull();
  expect(
    guestFilesProblem(
      Array.from({ length: 9 }, () => image),
      "full",
    ),
  ).not.toBeNull();
  expect(
    guestFilesProblem(
      Array.from({ length: 101 }, () => small),
      "full",
    ),
  ).not.toBeNull();
  expect(guestFilesProblem([{ ...file, size: file.size + 1 }], "full")).not.toBeNull();
  expect(guestFilesProblem([{ ...image, size: image.size + 1 }], "full")).not.toBeNull();
  expect(guestFilesProblem([{ ...image, type: "image/svg+xml" }], "full")).not.toBeNull();
  expect(guestFilesProblem([{ ...file, size: 0 }], "full")).not.toBeNull();
});

describe("createGuestAttachmentUrls", () => {
  const rowOf = (item: OrchestrationV2TurnItem, position: number) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: projection.thread.id,
    sourceItemId: item.id,
    item,
  });

  const userWithAttachments = (id: string, attachmentIds: ReadonlyArray<string>) =>
    rowOf(
      {
        ...base,
        id: TurnItemId.make(id),
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(id),
        inputIntent: "turn_start",
        text: "Look",
        attachments: attachmentIds.map((attId) => ({
          type: "image" as const,
          id: ChatAttachmentId.make(attId),
          name: `${attId}.png`,
          mimeType: "image/png",
          sizeBytes: 100,
        })),
      },
      0,
    );

  it("keeps Map identity across streaming ticks when attachment ids are unchanged", () => {
    const resolveUrls = createGuestAttachmentUrls("share-1");
    const first = resolveUrls([userWithAttachments("u1", ["att-1"]), rowOf(reply("a1", "Hel"), 1)]);
    const second = resolveUrls([
      userWithAttachments("u1", ["att-1"]),
      rowOf(reply("a1", "Hello"), 1),
    ]);
    expect(second).toBe(first);

    const third = resolveUrls([
      userWithAttachments("u1", ["att-1", "att-2"]),
      rowOf(reply("a1", "Hello"), 1),
    ]);
    expect(third).not.toBe(first);
    expect(third.size).toBe(2);
  });
});
