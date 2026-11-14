import { ScheduledTaskId } from "@t2code/contracts/baseSchemas";
import { EnvironmentId, ThreadId } from "@t2code/contracts";
import { formatComposerContextReference, threadContextRecord } from "@t2code/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { buildComposerPromptHistoryEntries, recallableComposerPrompt, stepComposerPromptHistory, type ComposerPromptHistoryPosition } from "./composerPromptHistory";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { environmentContextRecord } from "../../lib/composerContextRecords";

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
  it.each([
    "Render <preview_annotation>",
    "Render\n<preview_annotation>\nhere",
    "Render &lt;preview_annotation&gt;",
  ])("strips an annotation whose comment contains a literal opening tag: %s", (comment) => {
    expect(
      recallableComposerPrompt(
        `Prompt\n<preview_annotation>\nComment: ${comment}\n</preview_annotation>`,
      ),
    ).toBe("Prompt");
  });

  it("preserves a malformed annotation containing a nested opening tag", () => {
    const text =
      "Prompt\n<preview_annotation>\nouter literal\n<preview_annotation>\ninner\n</preview_annotation>";
    expect(recallableComposerPrompt(text)).toBe(text);
  });
  it("does not strip a terminal label embedded in ordinary prose", () => {
    expect(
      recallableComposerPrompt(
        "email@build:7\n<terminal_context>\n- Build line 7:\n  output\n</terminal_context>",
      ),
    ).toBe("email@build:7");
  });
  it("strips legacy send-time context blocks and the ultrathink prefix", () => {
    const sent =
      "Ultrathink:\nInvestigate this\n\n<terminal_context>\n- Terminal 1 lines 12-13:\n  12 | git status\n  13 | On branch main\n</terminal_context>\n\n<element_context>\n- <button>:\n  url: https://example.com\n</element_context>";
    expect(recallableComposerPrompt(sent)).toBe("Investigate this");
  });

  it.each([
    ["Look at @terminal-1:4 please", "Look at please"],
    [
      "@terminal-1:4 typed twice: @terminal-1:4\n    indented  code",
      "typed twice: @terminal-1:4\n    indented  code",
    ],
    [
      "see @terminal-1:40 and @terminal-1:4-12 then @terminal-1:4",
      "see @terminal-1:40 and @terminal-1:4-12 then",
    ],
  ])("removes only the matching legacy terminal label from %s", (typed, expected) => {
    const sent =
      typed + "\n\n<terminal_context>\n- Terminal 1 line 4:\n  4 | ls\n</terminal_context>";
    expect(recallableComposerPrompt(sent)).toBe(expected);
  });

  it("strips only review comments appended at the end", () => {
    const block = '<review_comment filePath="src/app.ts">Keep this configurable.</review_comment>';
    expect(recallableComposerPrompt("Please update this.\n\n" + block)).toBe("Please update this.");
    const midPrompt = "Before\n\n" + block + "\n\nAfter";
    expect(recallableComposerPrompt(midPrompt)).toBe(midPrompt);
    expect(recallableComposerPrompt(midPrompt + "\n\n" + block)).toBe(midPrompt);
  });

  it("removes canonical references without restoring dangling chips", () => {
    const sent =
      "Look at [Terminal](t2-context://v1/terminal/term-1) please\n    indented  code\n![image](t2-context://v1/image/img-1)";
    expect(recallableComposerPrompt(sent)).toBe("Look at please\n    indented  code");
    expect(recallableComposerPrompt("![image](t2-context://v1/image/img-1)")).toBe("");
  });

  it("keeps the first line's indentation", () => {
    const code = '    if ready:\n        print("go")';
    expect(recallableComposerPrompt(code)).toBe(code);
    expect(recallableComposerPrompt(`Ultrathink:\n${code}`)).toBe(code);
    expect(recallableComposerPrompt(`![image](t3-context://v1/image/img-1)\n${code}`)).toBe(code);
  });

  it("strips only real trailing review comments", () => {
    const review = (note: string) =>
      `<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">${note}</review_comment>`;
    const prose = "Handle <review_comment> tags:";
    expect(recallableComposerPrompt(`${prose}\n\n${review("note")}`)).toBe(prose);
    const fenced = review("\n```diff\n+</review_comment>\n```\n");
    expect(recallableComposerPrompt(`Fix\n${review("a")}\n${fenced}`)).toBe("Fix");
    const bigDiff = review(`\n\`\`\`diff\n${"x".repeat(32_001)}\n\`\`\`\n`);
    expect(recallableComposerPrompt(`Fix\n${bigDiff}`)).toBe("Fix");
    const example = "Use <review_comment>example</review_comment>";
    expect(recallableComposerPrompt(example)).toBe(example);
  });

  it("strips appended context blocks back to the text the user wrote", () => {
    const terminal = (line: number) =>
      `<terminal_context>\n- shell line ${line}:\n  okay\n</terminal_context>`;
    const kept = `Why does this fail?\n${terminal(1)}\nIs it the shell?`;
    expect(recallableComposerPrompt(`${kept}\n\n${terminal(4)}`)).toBe(kept);
    expect(
      recallableComposerPrompt(`Explain @shell:4 now\n\n${terminal(4)}\n\n${terminal(7)}`),
    ).toBe("Explain now");
    for (const [sent, expected] of [
      ["version @shell:4.5", "version @shell:4.5"],
      ["请看@shell:4", "请看@shell:4"],
      ["see @shell:4px and @shell:4", "see @shell:4px and"],
      ["Check @shell:4.", "Check."],
    ]) {
      expect(recallableComposerPrompt(`${sent}\n\n${terminal(4)}`)).toBe(expected);
    }
    const inline = "Write <preview_annotation>\na\n</preview_annotation> or <preview_annotation>";
    expect(recallableComposerPrompt(`${inline}\nb\n</preview_annotation>`)).toBe(
      `${inline}\nb\n</preview_annotation>`,
    );
  });
});

describe("buildComposerPromptHistoryEntries", () => {
  it("collapses consecutive duplicates onto the newest message id", () => {
    const collapsed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "same" },
      { id: "m2", role: "user", text: "same" },
      { id: "m3", role: "user", text: "other" },
      { id: "m4", role: "user", text: "same" },
    ]);
    expect(collapsed.map(({ id, prompt }) => ({ id, prompt }))).toEqual([
      { id: "m2", prompt: "same" },
      { id: "m3", prompt: "other" },
      { id: "m4", prompt: "same" },
    ]);
  });

  it("keeps thread and machine mentions with the records the draft needs to resolve them", () => {
    const environmentId = EnvironmentId.make("env-1");
    const thread = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-1") },
      "Correct invoice charge categories",
    );
    const unmentioned = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-2") },
      "Removed before send",
    );
    const machine = environmentContextRecord(environmentId, "Build box");
    const threadChip = formatComposerContextReference(thread);
    const machineChip = formatComposerContextReference(machine);
    const [entry] = buildComposerPromptHistoryEntries([
      {
        id: "m1",
        role: "user",
        text: `Agent in ${threadChip} finished on ${machineChip}. See [Gone](t2-context://v1/thread/gone) ![shot](t2-context://v1/image/img-1)`,
        context: { version: 1, records: [thread, unmentioned, machine] },
      },
    ]);
    expect(entry).toEqual({
      id: "m1",
      prompt: `Agent in ${threadChip} finished on ${machineChip}. See`,
      mentions: { threadContexts: [thread], environmentContexts: [machine] },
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
    });
  });

  it("gives a recalled message ending in a file chip the space that keeps it a chip", () => {
    const [entry] = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "Check @README.md" },
    ]);
    expect(entry?.prompt).toBe("Check @README.md ");
    expect(collectComposerPromptInlineTokens(entry!.prompt).map((token) => token.source)).toEqual([
      "@README.md",
    ]);
  });

  it("skips messages sent by automations, agents, and T2 Code", () => {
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
      mentions: { threadContexts: [], environmentContexts: [] },
    });
  });

  it("treats an edited recall as a fresh draft", () => {
    const position: ComposerPromptHistoryPosition = { entryId: "m3", recalled: "third" };
    expect(backward(position, "third edited")).toBeNull();
    expect(forward(position, "third edited")).toBeNull();
    expect(backward(position, "")?.position).toEqual({ entryId: "m3", recalled: "third" });
  });

  it("follows the entry by id when the list changes under it", () => {
    const grown = buildComposerPromptHistoryEntries([
      { id: "m0", role: "user", text: "zeroth" },
      { id: "m1", role: "user", text: "A" },
      { id: "m2", role: "user", text: "B" },
      { id: "m3", role: "user", text: "A" },
    ]);
    const older = stepComposerPromptHistory({
      direction: "backward",
      entries: grown,
      position: { entryId: "m1", recalled: "A" },
      currentPrompt: "A",
    });
    expect(older?.prompt).toBe("zeroth");
    const missing = stepComposerPromptHistory({
      direction: "forward",
      entries: grown,
      position: { entryId: "gone", recalled: "not sent" },
      currentPrompt: "not sent",
    });
    expect(missing).toBeNull();
  });

  it("falls back to matching text when a duplicate collapse retires the id", () => {
    const collapsed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "first" },
      { id: "m3", role: "user", text: "A" },
    ]);
    const step = stepComposerPromptHistory({
      direction: "backward",
      entries: collapsed,
      position: { entryId: "m2", recalled: "A" },
      currentPrompt: "A",
    });
    expect(step?.prompt).toBe("first");
  });
});
