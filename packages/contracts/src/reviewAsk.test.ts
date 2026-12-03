import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ReviewAskSearchPeopleInput, ReviewAskSendInput } from "./reviewAsk.ts";

const sendRequest = {
  threadId: "thread-1",
  prUrl: "https://gitlab.example/team/project/-/merge_requests/42",
  reviewer: { slackUserId: "U01", name: "Ada" },
  where: { kind: "dm" },
  message: "Could you review this?",
  markReadyFirst: false,
  mode: "send",
  headSha: null,
};

describe("ReviewAskSendInput", () => {
  const decode = Schema.decodeUnknownSync(ReviewAskSendInput);

  it("requires a reviewer Slack ID", () => {
    expect(() => decode({ ...sendRequest, reviewer: { name: "Ada" } })).toThrow(/slackUserId/);
  });

  it.each(["", "C01", "u01", "U0", "U-1", null, 1])(
    "rejects %j as a reviewer Slack ID",
    (slackUserId) => {
      const reviewer = { ...sendRequest.reviewer, slackUserId };
      expect(() => decode({ ...sendRequest, reviewer })).toThrow(/slackUserId/);
    },
  );

  it.each(["U01", "W01"])("accepts reviewer Slack ID %s for a DM", (slackUserId) => {
    const request = { ...sendRequest, reviewer: { ...sendRequest.reviewer, slackUserId } };
    expect(decode(request)).toStrictEqual(request);
  });

  it("requires a timestamp for a thread destination", () => {
    const where = { kind: "thread", channelId: "C01" };
    expect(() => decode({ ...sendRequest, where })).toThrow(/threadTs/);
  });

  it.each(["", "1700000000.12345", null, 1700000000.123456])(
    "rejects %j as a thread timestamp",
    (threadTs) => {
      const where = { kind: "thread", channelId: "C01", threadTs };
      expect(() => decode({ ...sendRequest, where })).toThrow(/threadTs/);
    },
  );

  it.each([undefined, "https://example.slack.com/archives/C01/p1700000000123456"])(
    "accepts a Slack thread with permalink %j",
    (permalink) => {
      const where = {
        kind: "thread",
        channelId: "C01",
        threadTs: "1700000000.123456",
        ...(permalink === undefined ? {} : { permalink }),
      };
      const request = { ...sendRequest, where };
      expect(decode(request)).toStrictEqual(request);
    },
  );

  it("requires a message", () => {
    const { message: _message, ...request } = sendRequest;
    expect(() => decode(request)).toThrow(/message/);
  });

  it.each([null, 1])("rejects non-string message %j", (message) => {
    expect(() => decode({ ...sendRequest, message })).toThrow(/message/);
  });

  it.each([0, 4_001])("rejects a message of length %i", (length) => {
    const message = "x".repeat(length);
    expect(() => decode({ ...sendRequest, message })).toThrow(/message/);
  });

  it.each([1, 4_000])("preserves a message of length %i", (length) => {
    const message = "x".repeat(length);
    expect(decode({ ...sendRequest, message }).message).toBe(message);
  });

  it("preserves message whitespace", () => {
    const message = " Review this?\nThanks! ";
    expect(decode({ ...sendRequest, message }).message).toBe(message);
  });
});

describe("ReviewAskSearchPeopleInput", () => {
  const decode = Schema.decodeUnknownSync(ReviewAskSearchPeopleInput);

  it("requires a search query", () => {
    expect(() => decode({})).toThrow(/query/);
  });

  it.each([null, 1])("rejects non-string search query %j", (query) => {
    expect(() => decode({ query })).toThrow(/query/);
  });

  it.each([0, 81])("rejects a search query of length %i", (length) => {
    const query = "x".repeat(length);
    expect(() => decode({ query })).toThrow(/query/);
  });

  it.each([1, 80])("accepts a search query of length %i", (length) => {
    const query = "x".repeat(length);
    expect(decode({ query })).toStrictEqual({ query });
  });
});
