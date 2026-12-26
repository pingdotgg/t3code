import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import {
  resolveTimelineMinimapVisibility,
  setTimelineMinimapItem,
} from "@t3tools/client-runtime/timeline-minimap";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import {
  deriveTimelineMinimapItems,
  markdownPlainText,
  resolveTimelineMinimapPreview,
} from "./timelineMinimapItems";

describe("resolveTimelineMinimapPreview", () => {
  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "Array[int](0) misses on a cold start.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
      comment: "why *twice*?",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("init"),
      label: "__init__.py",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this **now**?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "Array[int](0) misses on a cold start. Comment: why *twice*? Where do __init__.py and math.ts cover this now?",
    );
  });
  it("keeps single tildes as the user message bubble shows them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "Deploy takes 2~3 days, review 4~5 days",
      assistantText: null,
    });
    expect(preview?.userText).toBe("Deploy takes 2~3 days, review 4~5 days");
  });
  it("leaves out a GitHub alert marker the message shows as the callout's label", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "> [!NOTE]  \n> Run the tests first.",
      assistantText: "Done.\n\n> [!warning]\n> The cache is cold.\n\n> [!TIP] Keep this.",
    });
    expect(preview?.userText).toBe("Run the tests first.");
    expect(preview?.assistantText).toBe("Done. The cache is cold. [!TIP] Keep this.");
    expect(markdownPlainText("> \\[!NOTE\\]\n> Literal.")).toBe("[!NOTE] Literal.");
  });
  it("runs the text inside inline HTML together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Press <kbd><kbd>Ctrl</kbd>+<kbd>C</kbd></kbd>, then <b>`vp test`.</b>",
    });
    expect(preview?.assistantText).toBe("Press Ctrl+C, then vp test.");
  });
  it("previews Codex citations, follow-ups and templates as the chip and label they show", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText:
        'Is <div class="x"> in :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} or `:codex-file-citation{path="/a.ts"}`?',
      assistantText:
        'See :codex-file-citation{path="/repo/src/app.ts" line_range_start="12"} and :codex-followup[**run** `vp test`]{prompt="Run the tests"}.\n\n::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/skills/hello" display_name="Hello World" artifact_kind="document"}',
    });
    expect(preview?.userText).toBe(
      'Is <div class="x"> in app.ts or :codex-file-citation{path="/a.ts"}?',
    );
    expect(preview?.assistantText).toBe(
      "See app.ts and run vp test. Hello World (Document template)",
    );
  });

  it("runs the text inside u, mark and small together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<mark>**Note**: run</mark> <u>`vp test`.</u> <small>See *docs*.</small>",
    });
    expect(preview?.assistantText).toBe("Note: run vp test. See docs.");
  });

  it("runs the text inside a details summary together, as the reply shows it", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<details>\n<summary>Test output (<code>vp test</code>)</summary>\n\nAll 12 tests passed.\n\n</details>",
    });
    expect(preview?.assistantText).toBe("Test output (vp test) All 12 tests passed.");
  });

  it("runs the text inside a definition list's terms and details together", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "<dl>\n<dt><code>--force</code>:</dt>\n<dd>Skips the <b>check</b>.</dd>\n</dl>",
    });
    expect(preview?.assistantText).toBe("--force: Skips the check.");
  });

  it("keeps raised and lowered numbers apart from the digits before them", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "Capacity is 10<sup>6</sup> rows of H<sub>2</sub>O, decay 10<sup>-3</sup>",
    });
    expect(preview?.assistantText).toBe("Capacity is 10⁶ rows of H₂O, decay 10⁻³");
  });

  it("keeps paragraphs inside a definition's details apart", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText: "<dl><dt>Term</dt><dd><p>One.</p><p>Two.</p></dd></dl>",
    });
    expect(preview?.assistantText).toBe("Term One. Two.");
  });

  it("keeps task list markers, as copied text does", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: "- [x] Ship it\n- [ ] Tell people",
      assistantText: "- [x] Tests\n\n- [ ] Docs",
    });
    expect(preview?.userText).toBe("[x] Ship it [ ] Tell people");
    expect(preview?.assistantText).toBe("[x] Tests [ ] Docs");
  });

  it("keeps adjacent badge labels apart, linked or not", () => {
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      userText: null,
      assistantText:
        "[![build](https://x/b.svg)](https://x/ci)[![coverage](https://x/c.svg)](https://x/cov)![](https://x/e.svg)![license](https://x/l.svg)",
    });
    expect(preview?.assistantText).toBe("build coverage license");
  });
});

function messageRow(
  id: string,
  role: "user" | "assistant",
  text: string,
  overrides: Partial<Extract<MessagesTimelineRow, { kind: "message" }>["message"]> = {},
): Extract<MessagesTimelineRow, { kind: "message" }> {
  return {
    id,
    kind: "message",
    createdAt: "2026-01-01T00:00:00.000Z",
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      streaming: false,
      ...overrides,
    },
  };
}

describe("deriveTimelineMinimapItems", () => {
  const rows: MessagesTimelineRow[] = [
    messageRow("own-1", "user", "Build feature X"),
    messageRow("assistant-1", "assistant", "Delegating to a worker."),
    messageRow("agent-1", "user", "Worker finished part A", {
      createdBy: "agent",
      senderThreadId: ThreadId.make("thread-worker"),
    }),
    messageRow("assistant-2", "assistant", "Worker result integrated."),
    messageRow("t3code-1", "user", "Continue on this machine", {
      createdBy: "agent",
      creationSource: "server",
    }),
    messageRow("automation-1", "user", "Nightly check", {
      scheduledTaskId: ScheduledTaskId.make("task-1"),
    }),
    messageRow("guest-1", "user", "Guest message", {
      context: {
        version: 1,
        records: [],
        guest: {
          guestMessageId: GuestMessageId.make("guest-msg-1"),
          name: "Sam",
          text: "Looks good?",
        },
      },
    }),
    messageRow("own-2", "user", "Now run tests"),
    messageRow("assistant-3", "assistant", "All tests pass."),
  ];

  it("includes every user-role message by default", () => {
    expect(
      deriveTimelineMinimapItems(rows, resolveTimelineMinimapVisibility({})).map((item) => item.id),
    ).toEqual(["own-1", "agent-1", "t3code-1", "automation-1", "guest-1", "own-2"]);
  });

  it("filters minimap items by selected message kinds without crossing turn boundaries", () => {
    const onlyOwnAndGuests = resolveTimelineMinimapVisibility({
      agent: false,
      automation: false,
      t3code: false,
    });
    expect(deriveTimelineMinimapItems(rows, onlyOwnAndGuests)).toEqual([
      {
        id: "own-1",
        rowIndex: 0,
        endRowIndex: 2,
        userText: "Build feature X",
        assistantText: "Delegating to a worker.",
      },
      {
        id: "guest-1",
        rowIndex: 6,
        endRowIndex: 7,
        userText: "Looks good?",
        assistantText: null,
      },
      {
        id: "own-2",
        rowIndex: 7,
        endRowIndex: undefined,
        userText: "Now run tests",
        assistantText: "All tests pass.",
      },
    ]);
  });
});

describe("setTimelineMinimapItem", () => {
  it("keeps sparse overrides minimal and preserves unknown keys", () => {
    const hidden = setTimelineMinimapItem({ futureKind: false }, "agent", false);
    expect(hidden).toEqual({ futureKind: false, agent: false });
    expect(setTimelineMinimapItem(hidden, "agent", true)).toEqual({ futureKind: false });
  });
});
