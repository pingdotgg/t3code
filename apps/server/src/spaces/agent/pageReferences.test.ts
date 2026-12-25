import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t2code/contracts/composerContext";
import { EnvironmentId, EventId, MessageId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t2code/contracts/orchestrationV2";
import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { pageReferencesOf } from "./pageReferences.ts";

const here = EnvironmentId.make("env-here");
const elsewhere = EnvironmentId.make("env-elsewhere");
const threadId = ThreadId.make("thread-1");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

type Records = OrchestrationMessageContext["records"];

const source = (environmentId: EnvironmentId, pageId: string, blockIds: readonly string[]) => ({
  version: 1 as const,
  includeChildPages: false,
  truncated: false,
  text: "text",
  contentHash: `sha256:${"a".repeat(64)}`,
  sources: [
    {
      environmentId,
      spaceId: C.SpaceId.make("space"),
      pageId: C.SpacePageId.make(pageId),
      revision: 1,
      blockIds: blockIds.map((id) => C.SpaceBlockId.make(id)),
    },
  ],
});

const pageRecord = (environmentId: EnvironmentId, pageId: string) =>
  ({
    version: 1,
    contextId: ComposerContextId.make(`page-${environmentId}-${pageId}`),
    label: pageId,
    environmentId,
    spaceId: C.SpaceId.make("space"),
    pageId: C.SpacePageId.make(pageId),
    title: pageId,
    kind: "page",
    snapshot: source(environmentId, pageId, []),
  }) satisfies Records[number];

const blockRecord = (environmentId: EnvironmentId, pageId: string, blockId: string) =>
  ({
    version: 1,
    contextId: ComposerContextId.make(`block-${environmentId}-${blockId}`),
    label: blockId,
    environmentId,
    spaceId: C.SpaceId.make("space"),
    pageId: C.SpacePageId.make(pageId),
    title: pageId,
    kind: "block",
    blockId: C.SpaceBlockId.make(blockId),
    resolvedBlockId: C.SpaceBlockId.make(blockId),
    snapshot: source(environmentId, pageId, [blockId]),
  }) satisfies Records[number];

const message = (
  records: Records,
  overrides: { readonly role?: "user" | "assistant"; readonly streaming?: boolean } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make("event-1"),
  type: "message.updated",
  threadId,
  occurredAt: now,
  payload: {
    id: MessageId.make("message-1"),
    threadId,
    runId: null,
    nodeId: null,
    createdBy: "user",
    creationSource: "web",
    role: overrides.role ?? "user",
    text: "look at this",
    context: { version: 1, records },
    attachments: [],
    streaming: overrides.streaming ?? false,
    createdAt: now,
    updatedAt: now,
  },
});

describe("pageReferencesOf", () => {
  it("returns the pages of page and block records of this environment", () => {
    const event = message([
      pageRecord(here, "page-a"),
      blockRecord(here, "page-b", "block-1"),
      blockRecord(here, "page-a", "block-2"),
      pageRecord(elsewhere, "page-c"),
    ]);
    expect(pageReferencesOf(event, here)).toEqual({
      threadId,
      messageId: "message-1",
      pageIds: ["page-a", "page-b"],
    });
  });

  it("ignores assistant messages, streaming messages, other environments and other events", () => {
    const records = [pageRecord(here, "page-a")];
    expect(pageReferencesOf(message(records, { role: "assistant" }), here)).toBeNull();
    expect(pageReferencesOf(message(records, { streaming: true }), here)).toBeNull();
    expect(pageReferencesOf(message(records), elsewhere)).toBeNull();
    expect(pageReferencesOf(message([]), here)).toBeNull();
    expect(
      pageReferencesOf(
        {
          id: EventId.make("event-2"),
          type: "thread.visit-recorded",
          threadId,
          occurredAt: now,
          payload: { lastVisitedAt: now, opens: { openedAt: 1, score: 0, picks: [] } },
        },
        here,
      ),
    ).toBeNull();
  });

  it("keeps at most 8 pages", () => {
    const records = Array.from({ length: 12 }, (_, index) => pageRecord(here, `page-${index}`));
    expect(pageReferencesOf(message(records), here)?.pageIds).toHaveLength(8);
  });
});
