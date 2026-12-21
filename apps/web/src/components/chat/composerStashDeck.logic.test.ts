import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import type { PromptStashEntry } from "../../promptStashStore";
import {
  FRONT_COMPOSER_Z_INDEX,
  MAX_VISIBLE_STASH_CARDS,
  STASH_CARD_PEEK_PX,
  STASH_CARD_PULL_PX,
  STASH_OVERFLOW_PILL_ROW_PX,
  buildStashCardPresentation,
  buildStashedEntrySendPayload,
  computeStashCardLayout,
  computeStashDeckStageHeightPx,
  partitionVisibleStashCards,
} from "./composerStashDeck.logic";

function makeEntry(overrides: Partial<PromptStashEntry> & { id: string }): PromptStashEntry {
  return {
    createdAt: "2026-12-20T00:00:00.000Z",
    prompt: `Prompt ${overrides.id}`,
    attachments: [],
    droppedImageNames: [],
    ...overrides,
  };
}

describe("composerStashDeck.logic", () => {
  it("caps directly visible back-row cards at 3 and reports overflow count", () => {
    expect(partitionVisibleStashCards([])).toEqual({ visible: [], overflowCount: 0 });

    const three = [makeEntry({ id: "1" }), makeEntry({ id: "2" }), makeEntry({ id: "3" })];
    const partThree = partitionVisibleStashCards(three);
    expect(partThree.visible.map((entry) => entry.id)).toEqual(["1", "2", "3"]);
    expect(partThree.overflowCount).toBe(0);

    const five = [...three, makeEntry({ id: "4" }), makeEntry({ id: "5" })];
    const partFive = partitionVisibleStashCards(five);
    expect(partFive.visible).toHaveLength(MAX_VISIBLE_STASH_CARDS);
    expect(partFive.visible.map((entry) => entry.id)).toEqual(["1", "2", "3"]);
    expect(partFive.overflowCount).toBe(2);
  });

  it("enforces strictly monotonic z-index (Front > #1 > #2 > #3) across every hover state", () => {
    for (const activeIndex of [null, 0, 1, 2] as const) {
      const card1 = computeStashCardLayout({ index: 0, activeIndex });
      const card2 = computeStashCardLayout({ index: 1, activeIndex });
      const card3 = computeStashCardLayout({ index: 2, activeIndex });

      expect(FRONT_COMPOSER_Z_INDEX).toBeGreaterThan(card1.zIndex);
      expect(card1.zIndex).toBeGreaterThan(card2.zIndex);
      expect(card2.zIndex).toBeGreaterThan(card3.zIndex);
      expect(card3.zIndex).toBeGreaterThan(0);
    }
  });

  it("elevates only the hovered card and cards behind it while keeping front cards anchored", () => {
    const rest = [0, 1, 2].map((index) => computeStashCardLayout({ index, activeIndex: null }));
    expect(rest.map((card) => card.translateYPx)).toEqual([0, 0, 0]);
    expect(rest.map((card) => card.isElevated)).toEqual([false, false, false]);
    expect(rest.map((card) => card.restingPeekOffsetPx)).toEqual([
      STASH_CARD_PEEK_PX,
      STASH_CARD_PEEK_PX * 2,
      STASH_CARD_PEEK_PX * 3,
    ]);

    const hoverCard1 = [0, 1, 2].map((index) => computeStashCardLayout({ index, activeIndex: 0 }));
    expect(hoverCard1.map((card) => card.translateYPx)).toEqual([
      -STASH_CARD_PULL_PX,
      -STASH_CARD_PULL_PX,
      -STASH_CARD_PULL_PX,
    ]);
    expect(hoverCard1.map((card) => card.isActive)).toEqual([true, false, false]);

    const hoverCard2 = [0, 1, 2].map((index) => computeStashCardLayout({ index, activeIndex: 1 }));
    expect(hoverCard2.map((card) => card.translateYPx)).toEqual([
      0,
      -STASH_CARD_PULL_PX,
      -STASH_CARD_PULL_PX,
    ]);
    expect(hoverCard2.map((card) => card.isElevated)).toEqual([false, true, true]);
    expect(hoverCard2.map((card) => card.isActive)).toEqual([false, true, false]);

    const hoverCard3 = [0, 1, 2].map((index) => computeStashCardLayout({ index, activeIndex: 2 }));
    expect(hoverCard3.map((card) => card.translateYPx)).toEqual([0, 0, -STASH_CARD_PULL_PX]);
    expect(hoverCard3.map((card) => card.isElevated)).toEqual([false, false, true]);
    expect(hoverCard3.map((card) => card.isActive)).toEqual([false, false, true]);
  });

  it("reserves stage height for visible card peeks and the overflow trigger", () => {
    expect(computeStashDeckStageHeightPx({ visibleCount: 0, overflowCount: 0 })).toBe(0);
    expect(computeStashDeckStageHeightPx({ visibleCount: 2, overflowCount: 0 })).toBe(
      2 * STASH_CARD_PEEK_PX,
    );
    expect(computeStashDeckStageHeightPx({ visibleCount: 3, overflowCount: 2 })).toBe(
      3 * STASH_CARD_PEEK_PX + STASH_OVERFLOW_PILL_ROW_PX,
    );
  });

  it("formats inline context references cleanly for resting single-line and hovered multi-line preview", () => {
    const entry = makeEntry({
      id: "rich",
      prompt:
        "Inspect [Terminal 1](t3-context://v1/terminal/ctx-1)\nThen check line 2\nAnd line 3\nAnd line 4",
      attachments: [
        {
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 64,
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        },
      ],
    });
    const presentation = buildStashCardPresentation(entry);
    expect(presentation.hasText).toBe(true);
    expect(presentation.singleLine).toBe(
      "Inspect Terminal 1 Then check line 2 And line 3 And line 4",
    );
    expect(presentation.previewText).toContain("Inspect Terminal 1\nThen check line 2");
    expect(presentation.imageCount).toBe(1);
    expect(presentation.fileCount).toBe(0);
  });

  it("unpacks a stashed card into a self-contained detached send payload", () => {
    const envId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");
    const otherThreadId = ThreadId.make("thread-2");
    const entry = makeEntry({
      id: "send-card",
      prompt: "Ship the migration",
      attachments: [
        {
          id: "img-1",
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: 68,
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        },
      ],
      files: [
        {
          id: "file-1",
          name: "schema.sql",
          mimeType: "text/plain",
          sizeBytes: 120,
          attachmentId: "att-1",
          environmentId: envId,
        },
      ],
      records: [
        {
          version: 1,
          contextId: toKindScopedComposerContextId("terminal", "term-1"),
          kind: "terminal",
          label: "Terminal 1",
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 5,
          text: "ok",
        },
        {
          version: 1,
          contextId: toKindScopedComposerContextId("thread", "foreign"),
          kind: "thread",
          label: "Other env thread",
          title: "Other env thread",
          environmentId: EnvironmentId.make("unlinked-env"),
          threadId: otherThreadId,
        },
      ],
    });

    const payload = buildStashedEntrySendPayload({
      entry,
      environmentId: envId,
      threadId,
      linkedEnvironments: new Map(),
    });
    expect(payload.prompt).toBe("Ship the migration");
    expect(payload.images).toHaveLength(1);
    expect(payload.images[0]?.id).toBe("img-1");
    expect(payload.files).toEqual([
      expect.objectContaining({
        id: "file-1",
        uploadedAttachmentId: "att-1",
        uploadEnvironmentId: envId,
      }),
    ]);
    expect(payload.terminalContexts).toHaveLength(1);
    expect(payload.threadContexts).toEqual([]);
    for (const image of payload.images) {
      if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
    }
  });
});
