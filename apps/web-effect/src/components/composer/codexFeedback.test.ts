import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { ThreadRow } from "../../domain/thread/timeline.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { withFeedbackRows } from "./codexFeedback.ts";

const user = (id: string, createdAt: string) =>
  ThreadRow.UserMessage({
    id,
    messageId: id,
    runId: null,
    text: id,
    createdAt,
    attachments: [],
    images: [],
    context: [],
    guest: null,
    attribution: null,
    sender: null,
    intent: "turn_start",
    unread: false,
    rewind: null,
  });

describe("withFeedbackRows", () => {
  it("places the /feedback exchange by when it was sent, its reply after the command", () => {
    const rows = [
      user("first", "2026-12-01T10:00:00.000Z"),
      user("later", "2026-12-01T12:00:00.000Z"),
    ];
    const placed = withFeedbackRows(
      rows,
      [
        {
          id: MessageId.make("feedback-1"),
          command: "/feedback slow",
          createdAt: "2026-12-01T11:00:00.000Z",
          status: "sent",
          feedbackId: "fb_1",
        },
      ],
      messagesFor("en"),
    );
    expect(placed.map((row) => row.id)).toEqual([
      "first",
      "feedback-1",
      "feedback-1:feedback",
      "later",
    ]);
    const reply = placed[2];
    expect(reply?._tag === "AssistantMessage" && reply.text).toContain("fb_1");
  });

  it("leaves the rows as they are without submissions", () => {
    const rows = [user("first", "2026-12-01T10:00:00.000Z")];
    expect(withFeedbackRows(rows, [], messagesFor("en"))).toBe(rows);
  });
});
