import {
  ComposerContextId,
  EnvironmentId,
  SlackChannelId,
  ThreadId,
  type SlackContextRecord,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { slackChipUrl } from "./slackChip";

const slackRecord: SlackContextRecord = {
  version: 1,
  kind: "slack",
  contextId: ComposerContextId.make("slack_c0000000001"),
  channelId: SlackChannelId.make("C0000000001"),
  label: "#deploys",
};

const permalink = "https://example.slack.com/archives/C0000000001/p1764400000123456";
const maximumPermalink = `${permalink}?id=${"a".repeat(2048 - permalink.length - 4)}`;

describe("slackChipUrl", () => {
  it.each([permalink, maximumPermalink])("returns the full HTTPS permalink (%#)", (permalink) => {
    expect(slackChipUrl({ ...slackRecord, permalink })).toBe(permalink);
  });

  it("returns null when the permalink is omitted", () => {
    expect(slackChipUrl(slackRecord)).toBeNull();
  });

  it.each([
    "",
    "http://example.slack.com",
    "slack://channel?id=C0000000001",
    "javascript:void(0)",
    "https:example.slack.com",
    "HTTPS://example.slack.com",
    "slack://open?url=https://example.slack.com",
  ])("returns null for a permalink without the exact HTTPS prefix (%j)", (permalink) => {
    expect(slackChipUrl({ ...slackRecord, permalink })).toBeNull();
  });

  it("returns null for a thread record even if it carries an HTTPS permalink", () => {
    const thread: ThreadContextRecord & { readonly permalink: string } = {
      version: 1,
      kind: "thread",
      contextId: ComposerContextId.make("thread_deploys"),
      label: "Deploys",
      title: "Deploys",
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      permalink,
    };
    expect(slackChipUrl(thread)).toBeNull();
  });
});
