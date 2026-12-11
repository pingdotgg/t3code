import {
  ComposerContextId,
  EnvironmentId,
  ScheduledTaskId,
  SlackChannelId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  buildComposerPromptHistoryEntries,
  recallableComposerPrompt,
  stepComposerPromptHistory,
  type ComposerPromptHistoryPosition,
} from "./composerPromptHistory";

const entries = buildComposerPromptHistoryEntries([
  { id: "m1", role: "user", text: "first" },
  { id: "a1", role: "assistant", text: "reply" },
  { id: "m2", role: "user", text: "second" },
  { id: "m3", role: "user", text: "third" },
]);

function backward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "backward", entries, position, currentPrompt });
}

function forward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "forward", entries, position, currentPrompt });
}

describe("recallableComposerPrompt", () => {
  it("removes canonical references without restoring dangling chips", () => {
    const sent =
      "Look at [Terminal](t3-context://v1/terminal/term-1) please\n    indented  code\n![image](t3-context://v1/image/img-1)";
    expect(recallableComposerPrompt(sent)).toBe("Look at please\n    indented  code");
    expect(recallableComposerPrompt("![image](t3-context://v1/image/img-1)")).toBe("");
  });
});

describe("buildComposerPromptHistoryEntries", () => {
  it("keeps only the thread, machine, and Slack records referenced in the recalled prompt", () => {
    const environmentId = EnvironmentId.make("env-1");
    const thread = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-1") },
      "Correct invoice charge categories",
    );
    const unmentioned = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-2") },
      "Removed before send",
    );
    const machine = {
      version: 1,
      kind: "environment",
      contextId: ComposerContextId.make("environment_env-1"),
      label: "Build box",
      environmentId,
    } as const;
    const slack = {
      version: 1,
      kind: "slack",
      contextId: ComposerContextId.make("slack_C0000000001"),
      label: "#deploys",
      channelId: SlackChannelId.make("C0000000001"),
    } as const;
    const unreferencedSlack = {
      ...slack,
      contextId: ComposerContextId.make("slack_C0000000002"),
      label: "#incidents",
      channelId: SlackChannelId.make("C0000000002"),
    };
    const threadChip = formatComposerContextReference(thread);
    const machineChip = formatComposerContextReference(machine);
    const prompt = `Agent in ${threadChip} finished on ${machineChip}. See [#deploys](t3-context://v1/slack/slack_C0000000001) for details.`;
    const [entry] = buildComposerPromptHistoryEntries([
      {
        id: "m1",
        role: "user",
        text: `${prompt} [Gone](t3-context://v1/thread/gone) [Gone](t3-context://v1/slack/gone) ![shot](t3-context://v1/image/img-1)`,
        context: { version: 1, records: [thread, unmentioned, machine, slack, unreferencedSlack] },
      },
    ]);
    expect(entry).toEqual({
      id: "m1",
      prompt,
      mentions: {
        threadContexts: [thread],
        environmentContexts: [machine],
        slackContexts: [slack],
      },
    });
    const recalled = stepComposerPromptHistory({
      direction: "backward",
      entries: [entry!],
      position: null,
      currentPrompt: "",
    });
    expect(recalled?.mentions).toEqual({
      threadContexts: [thread],
      environmentContexts: [machine],
      slackContexts: [slack],
    });
  });

  it("keeps a recalled Slack chip and restores the delimiter for a trailing file chip", () => {
    const [entry] = buildComposerPromptHistoryEntries([
      {
        id: "m1",
        role: "user",
        text: "Check [#deploys](t3-context://v1/slack/slack_C0000000001) against @README.md",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "slack",
              contextId: ComposerContextId.make("slack_C0000000001"),
              label: "#deploys",
              channelId: SlackChannelId.make("C0000000001"),
            },
          ],
        },
      },
    ]);
    expect(entry?.prompt).toBe(
      "Check [#deploys](t3-context://v1/slack/slack_C0000000001) against @README.md ",
    );
  });

  it("skips messages sent by automations, agents, and RuCode", () => {
    const typed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "typed" },
      { id: "m2", role: "user", text: "scheduled", scheduledTaskId: ScheduledTaskId.make("task") },
      {
        id: "scheduled-task-message:task:1:scheduled",
        role: "user",
        text: "[Triggered by schedule task: Daily]\n\nlegacy scheduled",
      },
      { id: "m3", role: "user", text: "from agent", createdBy: "agent", creationSource: "mcp" },
      { id: "m4", role: "user", text: "from server", createdBy: "agent", creationSource: "server" },
    ]);
    expect(typed.map((entry) => entry.id)).toEqual(["m1"]);
  });
});

describe("stepComposerPromptHistory", () => {
  it("walks back from the newest entry", () => {
    const first = backward(null, "");
    expect(first).toMatchObject({
      position: { entryId: "m3", recalled: "third" },
      prompt: "third",
    });
    expect(backward(first!.position, "third")?.prompt).toBe("second");
  });

  it("walks forward and empties the composer past the newest entry", () => {
    const newer = forward({ entryId: "m2", recalled: "second" }, "second");
    expect(newer?.prompt).toBe("third");
    expect(forward(newer!.position, "third")).toEqual({
      position: null,
      prompt: "",
      mentions: { threadContexts: [], environmentContexts: [], slackContexts: [] },
    });
  });

  it("treats an edited recall as a fresh draft", () => {
    const position: ComposerPromptHistoryPosition = { entryId: "m3", recalled: "third" };
    expect(backward(position, "third edited")).toBeNull();
    expect(forward(position, "third edited")).toBeNull();
    expect(backward(position, "")?.position).toEqual({ entryId: "m3", recalled: "third" });
  });
});
