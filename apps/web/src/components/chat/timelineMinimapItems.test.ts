import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { markdownPlainText, resolveTimelineMinimapPreview } from "./timelineMinimapItems";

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
  it("previews known model mentions as their model where the message shows them as chips", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("notes"),
      label: "model:codex/notes.md",
    });
    const known = new Set([
      "codex/o1",
      "my_codex/gpt_5_4_mini",
      "claude/claude-opus-5-5",
      "codex/gpt-5.4",
      "codex/gpt-5.5",
      "codex/o3",
      "codex/o4",
      "codex/o4[1m]",
    ]);
    const knowsModel = (instanceId: string, model: string) => known.has(`${instanceId}/${model}`);
    const preview = resolveTimelineMinimapPreview(
      {
        id: "turn-1",
        rowIndex: 0,
        userText: `# Plan for model:codex/o1\n\nAsk model:my_codex/gpt_5_4_mini and model:claude/claude-opus-5-5, not \`model:codex/gpt-5.4\` or model:missing/custom-model, about ${file}model:codex/o1\n\n- then model:codex/gpt-5.5\n\n| Model |\n| --- |\n| model:codex/o4 |\n\n\`\`\`\nmodel:codex/o3\n\`\`\``,
        // The preview's length limit falls right after `o1`, inside another model's slug.
        assistantText: `Ran model:codex/o4. ${"a".repeat(1_465)} model:codex/o1-extra`,
      },
      knowsModel,
    );
    expect(preview?.userText).toBe(
      "Plan for model:codex/o1 Ask gpt_5_4_mini and claude-opus-5-5, not model:codex/gpt-5.4 or model:missing/custom-model, about model:codex/notes.mdo1 then gpt-5.5 Model o4 model:codex/o3",
    );
    expect(preview?.assistantText).toBe(`Ran o4. ${"a".repeat(1_465)} model:codex/o1-extra`);
    // The limit falls after the closing backtick, then inside the code span.
    const link = (length: number) => `${"[Details](https://example.org/".padEnd(length, "a")})`;
    const cut = resolveTimelineMinimapPreview(
      {
        id: "turn-2",
        rowIndex: 1,
        userText: `${link(1_482)} \`model:codex/o1\`.`,
        assistantText: `${link(1_445)} model:codex/o4[1m] model:codex/o4 \`use model:codex/o1 --help\``,
      },
      knowsModel,
    );
    expect(cut?.userText).toBe("Details model:codex/o1.");
    expect(cut?.assistantText).toBe("Details o4[1m] o4 `use model:codex/o1");
    // Only the last block can continue past the limit, and a closed bracket there is no open link.
    const long = "x".repeat(2_000);
    const closed = resolveTimelineMinimapPreview(
      {
        id: "turn-3",
        rowIndex: 2,
        userText: `[draft] and a [ before model:codex/o1.\n\n[wip] model:codex/o3 ${long}`,
        assistantText: `Ask [the model:codex/o1 [docs](https://example.org/${long})`,
      },
      knowsModel,
    );
    expect(closed?.userText).toMatch(/^\[draft\] and a \[ before o1\. \[wip\] o3 x+$/);
    expect(closed?.assistantText).toMatch(/^Ask \[the model:codex\/o1 /);
    // Escaped backticks are text to the message, so they open no code block.
    const escaped = resolveTimelineMinimapPreview(
      { id: "turn-4", rowIndex: 3, userText: "\\`\\`\\`\nUse model:codex/o1", assistantText: null },
      knowsModel,
    );
    expect(escaped?.userText).toBe("``` Use o1");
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
