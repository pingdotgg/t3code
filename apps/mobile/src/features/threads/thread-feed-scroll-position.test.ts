import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadFeedPosition,
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
  threadFeedPositionHolds,
} from "./thread-feed-scroll-position";

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("anchors the first user message in a thread", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "first-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("first-message");
  });

  // regression: #7897 stop pushing follow-up messages to the top
  it("does not anchor a thread that has already started a turn", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "second-message",
        hasStartedTurn: true,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });
});

describe("resolveThreadFeedReflowAnchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const positions = [0, 100, 2100];
  const sizes = [100, 2000, 50];
  const state = {
    start: 0,
    end: 2,
    positionAtIndex: (index: number) => positions[index]!,
    sizeAtIndex: (index: number) => sizes[index]!,
  };

  // regression: #45206 width changes anchor the passage under the reading line, not a row's top
  it("anchors the reading line's place inside a long row whose top is off screen", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });

  it("finds no anchor when the reading line is past the visible rows", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 2150)).toBeUndefined();
  });
});

describe("resolveThreadFeedPosition", () => {
  const anchor = { key: "row", offset: 41.6 };

  const data = [{ id: "row" }, { id: "end" }];
  const position = { rowId: "row", offsetWithinRow: 42, endRowId: "end" };

  it("forgets the row at the end, so the feed reopens following new messages", () => {
    expect(
      resolveThreadFeedPosition({ isAtEnd: true, isFollowingEnd: false, data }, anchor),
    ).toBeNull();
    expect(
      resolveThreadFeedPosition({ isAtEnd: false, isFollowingEnd: true, data }, anchor),
    ).toBeNull();
    expect(
      resolveThreadFeedPosition({ isAtEnd: false, isFollowingEnd: false, data }, anchor),
    ).toEqual(position);
    expect(
      resolveThreadFeedPosition({ isAtEnd: false, isFollowingEnd: false, data }, undefined),
    ).toBeUndefined();
  });

  it("opens at the end once newer rows arrived or the row left the loaded history", () => {
    expect(threadFeedPositionHolds(data, position)).toBe(true);
    expect(threadFeedPositionHolds([...data, { id: "reply" }], position)).toBe(false);
    expect(threadFeedPositionHolds([{ id: "end" }], position)).toBe(false);
  });
});
