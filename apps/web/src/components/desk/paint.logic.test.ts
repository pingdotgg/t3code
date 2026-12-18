import { describe, expect, it } from "vite-plus/test";

import { paintColumn, paintWatch } from "./paint.logic";

describe("paintColumn", () => {
  it("links the quiet thread and draws no card", () => {
    expect(paintColumn({ show: false, threadId: "thread-quiet", items: [] })).toEqual({
      state: "empty",
      threadId: "thread-quiet",
    });
  });

  it("paints one Slack card with the suggested reply", () => {
    expect(
      paintColumn({
        show: true,
        threadId: "thread-slack",
        items: [
          {
            id: "slack-1",
            title: "Can you look at this?",
            reason: "Asked in #kernel",
            suggested: "I'll take it this afternoon.",
          },
        ],
      }),
    ).toEqual({
      state: "cards",
      cards: [
        {
          id: "slack-1",
          title: "Can you look at this?",
          reason: "Asked in #kernel",
          suggested: "I'll take it this afternoon.",
          threadId: "thread-slack",
        },
      ],
    });
  });

  it("keeps the Slack thread a card opens", () => {
    expect(
      paintColumn({
        show: true,
        threadId: "thread-slack",
        items: [
          {
            id: "slack-C1-100.1",
            title: "@evan can you check this?",
            reason: "Slack",
            channel: "C1",
            threadTs: "100.1",
            messageTs: "100.4",
          },
        ],
      }),
    ).toEqual({
      state: "cards",
      cards: [
        {
          id: "slack-C1-100.1",
          title: "@evan can you check this?",
          reason: "Slack",
          channel: "C1",
          threadTs: "100.1",
          messageTs: "100.4",
          threadId: "thread-slack",
        },
      ],
    });
  });

  it("omits a hidden item", () => {
    expect(
      paintColumn({
        show: true,
        threadId: "thread-slack",
        items: [
          { id: "slack-1", title: "Closed", reason: "Handled", hidden: true },
          { id: "slack-2", title: "Still open", reason: "Asked in #kernel" },
        ],
      }),
    ).toEqual({
      state: "cards",
      cards: [
        {
          id: "slack-2",
          title: "Still open",
          reason: "Asked in #kernel",
          threadId: "thread-slack",
        },
      ],
    });
  });
});

describe("paintWatch", () => {
  it("renders a watch with no thread", () => {
    expect(paintWatch({ id: "watch-1", title: "KERNEL-1700" })).toEqual({
      id: "watch-1",
      title: "KERNEL-1700",
    });
  });
});
