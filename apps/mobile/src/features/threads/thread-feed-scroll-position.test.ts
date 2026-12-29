import { describe, expect, it } from "vite-plus/test";
import {
  followsEndAfterScroll,
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
} from "./thread-feed-scroll-position";

it("follows streamed text until the reader scrolls up, and again once they return", () => {
  const scroll = (following: boolean, from: number, to: number, contentHeight: number) =>
    followsEndAfterScroll(following, from, {
      contentOffset: { y: to },
      contentSize: { height: contentHeight },
      layoutMeasurement: { height: 384 },
    });
  // The pin to 116 lands after the content grew again.
  expect(scroll(true, 0, 116, 560)).toBe(true);
  expect(scroll(true, 116, 116, 560)).toBe(true);
  expect(scroll(true, 176, 150, 560)).toBe(false);
  // Scrolling back down does not follow until it reaches the end.
  expect(scroll(false, 100, 140, 560)).toBe(false);
  expect(scroll(false, 140, 175, 560)).toBe(true);
});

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
