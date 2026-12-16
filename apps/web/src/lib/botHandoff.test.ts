import type { EnvironmentId } from "@t3tools/contracts";
import { mFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import type { MessageResolver } from "../i18n/messages";

import {
  buildBotIssuePrompt,
  buildBotWorkItemPrompt,
  getBotHandoffVersion,
  mergeBotHandoffPrompt,
  queueBotHandoff,
  subscribeBotHandoff,
  takeBotHandoff,
} from "./botHandoff";

const environmentId = (value: string) => value as EnvironmentId;

describe("bot hand-off queue", () => {
  it("keeps pending prompts isolated per environment and drains each once", () => {
    const queued = environmentId("queue:queued");
    const untouched = environmentId("queue:untouched");

    queueBotHandoff(queued, "first prompt");

    expect(takeBotHandoff(untouched)).toBeNull();
    expect(takeBotHandoff(queued)).toBe("first prompt");
    expect(takeBotHandoff(queued)).toBeNull();
  });

  it("replaces an older prompt for the same environment", () => {
    const environment = environmentId("queue:replace");

    queueBotHandoff(environment, "older");
    queueBotHandoff(environment, "newer");

    expect(takeBotHandoff(environment)).toBe("newer");
  });

  it("notifies a mounted Bot page and bumps the version on every hand-off", () => {
    const environment = environmentId("queue:subscribed");
    const versions: number[] = [];
    const unsubscribe = subscribeBotHandoff(() => versions.push(getBotHandoffVersion()));
    const before = getBotHandoffVersion();

    queueBotHandoff(environment, "first");
    queueBotHandoff(environment, "second");

    expect(getBotHandoffVersion()).toBe(before + 2);
    expect(versions).toEqual([before + 1, before + 2]);

    unsubscribe();
    queueBotHandoff(environment, "third");
    expect(versions).toHaveLength(2);
    expect(takeBotHandoff(environment)).toBe("third");
  });
});

describe("mergeBotHandoffPrompt", () => {
  it("writes the hand-off verbatim into an empty draft", () => {
    expect(mergeBotHandoffPrompt(null, "take this")).toBe("take this");
    expect(mergeBotHandoffPrompt(undefined, "take this")).toBe("take this");
    expect(mergeBotHandoffPrompt("   \n", "take this")).toBe("take this");
  });

  it("appends to an existing draft instead of replacing what the reader typed", () => {
    expect(mergeBotHandoffPrompt("my own note", "hand-off")).toBe("my own note\n\nhand-off");
    expect(mergeBotHandoffPrompt("  keep spacing  ", "hand-off")).toBe(
      "  keep spacing  \n\nhand-off",
    );
  });

  it("keeps the existing draft when the incoming prompt is blank", () => {
    expect(mergeBotHandoffPrompt("my own note", "   ")).toBe("my own note");
    expect(mergeBotHandoffPrompt(null, "")).toBe("");
  });
});

describe("localized Bot handoff prompts", () => {
  it("builds English work item prompts by default", () => {
    expect(
      buildBotWorkItemPrompt({
        title: "Fix the build",
        workItemId: "wi:1",
        projectTitle: "Platform",
        intent: "implement",
      }),
    ).toBe(
      [
        "Pick up this work item and drive it to delivery.",
        "Work item: Fix the build",
        "Work item id: wi:1",
        "Project: Platform",
      ].join("\n"),
    );
  });

  it("resolves work item and issue prompts through the supplied message resolver", () => {
    const translate = ((message: Parameters<MessageResolver>[0]) => {
      const english = mFallback(message);
      if (typeof english !== "string") return english;
      if (english.startsWith("Pick up this work item")) return "接手这个工作项并推进到交付。";
      if (english.startsWith("Research this issue")) return "调研这个问题并在改代码前汇报影响面。";
      return english.replace("Work item", "工作项").replace("Issue", "问题");
    }) as MessageResolver;

    expect(
      buildBotWorkItemPrompt(
        {
          title: "Fix the build",
          workItemId: "wi:1",
          intent: "implement",
        },
        translate,
      ),
    ).toBe(["接手这个工作项并推进到交付。", "工作项: Fix the build", "工作项 id: wi:1"].join("\n"));

    expect(
      buildBotIssuePrompt(
        {
          provider: "github",
          issueId: "42",
          url: "https://github.com/acme/app/issues/42",
          intent: "research",
        },
        translate,
      ),
    ).toContain("调研这个问题并在改代码前汇报影响面。");
  });
});
