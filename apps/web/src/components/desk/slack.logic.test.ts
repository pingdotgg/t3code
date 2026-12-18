import { describe, expect, it } from "vite-plus/test";

import { mergeSlackItems, slackCards, slackWake } from "./slack.logic";

const at = (iso: string) => new Date(iso);

describe("slackCards", () => {
  const evan = "UEVAN";

  it("points a top-level ask at its own timestamp", () => {
    expect(
      slackCards(
        [{ channel: "C1", ts: "100.1", user: "U2", text: "<@UEVAN> can you look?" }],
        evan,
      ),
    ).toEqual([
      {
        id: "slack-C1-100.1",
        text: "@evan can you look?",
        where: "Slack",
        channel: "C1",
        threadTs: "100.1",
        messageTs: "100.1",
        senderId: "U2",
      },
    ]);
  });

  it("keeps one card per thread and titles it with the latest ask", () => {
    expect(
      slackCards(
        [
          { channel: "C1", ts: "100.1", user: "U2", text: "<@UEVAN> can you look?" },
          {
            channel: "C1",
            ts: "100.2",
            user: "U3",
            threadTs: "100.1",
            text: "<@UEVAN> please also check the quote",
          },
          { channel: "C1", ts: "100.3", user: "UEVAN", threadTs: "100.1", text: "looking" },
          { channel: "C1", ts: "200.1", user: "U2", text: "<@UEVAN> can you sign off?" },
        ],
        evan,
      ),
    ).toEqual([
      {
        id: "slack-C1-200.1",
        text: "@evan can you sign off?",
        where: "Slack",
        channel: "C1",
        threadTs: "200.1",
        messageTs: "200.1",
        senderId: "U2",
      },
      {
        id: "slack-C1-100.1",
        text: "@evan please also check the quote",
        where: "Slack",
        channel: "C1",
        threadTs: "100.1",
        messageTs: "100.2",
        senderId: "U3",
      },
    ]);
  });

  it("uses the parent timestamp when only a reply asks", () => {
    expect(
      slackCards(
        [
          { channel: "C1", ts: "100.1", user: "U2", text: "deposit landed" },
          {
            channel: "C1",
            ts: "100.4",
            user: "U3",
            threadTs: "100.1",
            text: "<@UEVAN> can you check this?",
          },
        ],
        evan,
      ),
    ).toEqual([
      {
        id: "slack-C1-100.1",
        text: "@evan can you check this?",
        where: "Slack",
        channel: "C1",
        threadTs: "100.1",
        messageTs: "100.4",
        senderId: "U3",
      },
    ]);
  });
});

describe("mergeSlackItems", () => {
  it("keeps a stored thread when the new hour has no ask", () => {
    expect(
      mergeSlackItems(
        [
          {
            id: "slack-C1-100.1",
            title: "Earlier ask",
            reason: "Slack",
            channel: "C1",
            threadTs: "100.1",
            messageTs: "100.4",
            suggested: "Reply",
          },
        ],
        [],
      ),
    ).toEqual([
      {
        id: "slack-C1-100.1",
        title: "Earlier ask",
        reason: "Slack",
        channel: "C1",
        threadTs: "100.1",
        messageTs: "100.4",
        suggested: "Reply",
      },
    ]);
  });
});

describe("slackWake", () => {
  it("does not start a thread at Thursday 23:00 Europe/Dublin", () => {
    expect(
      slackWake({
        now: at("2026-12-17T23:00:00.000Z"),
        lastCovered: at("2026-12-17T21:00:00.000Z"),
        messages: [{ id: "slack-1", text: "Can you look?", where: "#kernel" }],
        threadId: "thread-slack",
      }),
    ).toEqual({ wake: false });
  });

  it("stores a quiet hour as an empty result on a new thread", () => {
    expect(
      slackWake({
        now: at("2026-12-18T12:00:00.000Z"),
        lastCovered: at("2026-12-18T11:00:00.000Z"),
        messages: [],
        threadId: "thread-quiet",
      }),
    ).toEqual({
      wake: true,
      span: { from: "2026-12-18T11:00:00.000Z", to: "2026-12-18T12:00:00.000Z" },
      result: { show: false, threadId: "thread-quiet", items: [] },
    });
  });

  it("stores an ask and a suggestion without any secret", () => {
    const wake = slackWake({
      now: at("2026-12-18T12:00:00.000Z"),
      lastCovered: at("2026-12-18T11:00:00.000Z"),
      messages: [{ id: "slack-1", text: "Can you look at this?", where: "Asked in #kernel" }],
      threadId: "thread-slack",
      suggestions: { "slack-1": "I'll take it this afternoon." },
    });
    expect(wake).toEqual({
      wake: true,
      span: { from: "2026-12-18T11:00:00.000Z", to: "2026-12-18T12:00:00.000Z" },
      result: {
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
      },
    });
    expect(JSON.stringify(wake)).not.toContain("token");
  });
});
