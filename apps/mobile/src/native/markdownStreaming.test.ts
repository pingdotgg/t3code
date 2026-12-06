import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "../lib/enrichedLinkPresentation";
import {
  deferPendingStreamingTableBreak,
  markdownForNativeRendering,
  markdownReferenceDefinitions,
  markdownWithTextDirection,
  withReferenceDefinitions,
} from "../lib/markdownDocument";
import {
  isAssistantMessageStreaming,
  isStreamingMarkdownBlock,
  resolveMarkdownStreamingConfig,
} from "./markdownStreaming";

describe("resolveMarkdownStreamingConfig", () => {
  it("enables smooth pacing and word fade when reduce motion is off", () => {
    const config = resolveMarkdownStreamingConfig(false);

    expect(config).toEqual({
      smooth: true,
      animation: { type: "fade", duration: 180 },
      codeBlockMode: "progressive",
      tableMode: "progressive",
      mediaMode: "progressive",
    });
    expect(resolveMarkdownStreamingConfig(false)).toBe(config);
  });

  it("disables smooth pacing and fade animation when reduce motion is enabled", () => {
    const config = resolveMarkdownStreamingConfig(true);

    expect(config).toEqual({
      smooth: false,
      animation: "none",
      codeBlockMode: "progressive",
      tableMode: "progressive",
      mediaMode: "progressive",
    });
    expect(resolveMarkdownStreamingConfig(true)).toBe(config);
  });
});

describe("isStreamingMarkdownBlock", () => {
  it("marks only the last block as streaming", () => {
    expect(isStreamingMarkdownBlock(true, 0, 1)).toBe(true);
    expect(isStreamingMarkdownBlock(true, 0, 2)).toBe(false);
    expect(isStreamingMarkdownBlock(true, 1, 2)).toBe(true);
    expect(isStreamingMarkdownBlock(false, 0, 1)).toBe(false);
    expect(isStreamingMarkdownBlock(undefined, 0, 1)).toBe(false);
    expect(isStreamingMarkdownBlock(true, 0, 0)).toBe(false);
  });
});

describe("isAssistantMessageStreaming", () => {
  const runA = RunId.make("run-a");
  const runB = RunId.make("run-b");

  it("streams only while the message and its run are still active", () => {
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, runA)).toBe(true);
    expect(isAssistantMessageStreaming({ streaming: true, runId: null }, null)).toBe(true);
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, null)).toBe(false);
    expect(isAssistantMessageStreaming({ streaming: true, runId: runA }, runB)).toBe(false);
    expect(isAssistantMessageStreaming({ streaming: false, runId: runA }, runA)).toBe(false);
  });
});

function nativeStreamingString(
  fragment: string,
  fullReply: string,
  streaming: boolean,
  splitReply = false,
): string {
  const withRefs = splitReply
    ? withReferenceDefinitions(fragment, markdownReferenceDefinitions(fullReply))
    : fragment;
  const source = streaming ? deferPendingStreamingTableBreak(withRefs) : withRefs;
  return markdownWithTextDirection(
    markdownForNativeRendering(source, ENRICHED_INLINE_FILE_LINK_REGEX),
  );
}

describe("native streaming prefix continuity", () => {
  it("preserves append-only prefixes when a GFM table starts directly under a paragraph", () => {
    const steps: ReadonlyArray<{ readonly text: string; readonly streaming: boolean }> = [
      { text: "Summary:\n", streaming: true },
      { text: "Summary:\n| Name | Value |\n", streaming: true },
      { text: "Summary:\n| Name | Value |\n| --", streaming: true },
      { text: "Summary:\n| Name | Value |\n| --- | --- |\n", streaming: true },
      { text: "Summary:\n| Name | Value |\n| --- | --- |\n| A | 1 |\n", streaming: true },
      { text: "Summary:\n| Name | Value |\n| --- | --- |\n| A | 1 |\n", streaming: false },
    ];
    const outputs = steps.map((step) =>
      nativeStreamingString(step.text, step.text, step.streaming),
    );
    for (let index = 1; index < outputs.length; index += 1) {
      expect(outputs[index]!.startsWith(outputs[index - 1]!)).toBe(true);
    }
    expect(outputs.at(-1)).toBe("Summary:\n\n| Name | Value |\n| --- | --- |\n| A | 1 |\n");
  });

  it("releases a held pipe line cleanly when prose follows or the stream ends, and never retracts prose with mid-line or escaped pipes", () => {
    const proseSteps = [
      { text: "Choices:\n| foo | bar\n", streaming: true },
      { text: "Choices:\n| foo | bar\nPick one.", streaming: true },
      { text: "Choices:\n| foo | bar\nPick one.", streaming: false },
    ];
    const proseOutputs = proseSteps.map((step) =>
      nativeStreamingString(step.text, step.text, step.streaming),
    );
    expect(proseOutputs[1]!.startsWith(proseOutputs[0]!)).toBe(true);
    expect(proseOutputs[2]).toBe("Choices:\n| foo | bar\nPick one.");

    const endWhilePipe = nativeStreamingString(
      "Choices:\n| foo | bar",
      "Choices:\n| foo | bar",
      true,
    );
    const closedPipe = nativeStreamingString(
      "Choices:\n| foo | bar",
      "Choices:\n| foo | bar",
      false,
    );
    expect(closedPipe.startsWith(endWhilePipe)).toBe(true);
    expect(closedPipe).toBe("Choices:\n| foo | bar");

    const midLineBeforePipe = nativeStreamingString("Summary:\nName", "Summary:\nName", true);
    const midLineAfterPipe = nativeStreamingString("Summary:\nName |", "Summary:\nName |", true);
    expect(midLineAfterPipe.startsWith(midLineBeforePipe)).toBe(true);
    expect(midLineAfterPipe).toBe("Summary:\nName |");

    const escapedPipe = nativeStreamingString(
      "Summary:\n\\| not a table",
      "Summary:\n\\| not a table",
      true,
    );
    expect(escapedPipe).toBe("Summary:\n\\| not a table");
  });

  it("preserves append-only prefixes when a split reply streams a reference definition", () => {
    const prefix =
      "<details><summary>Context</summary>\n\n[base]: https://base.example\n\n</details>\n\n";
    const fragments = [
      { text: "See [base] and [docs].\n", streaming: true },
      { text: "See [base] and [docs].\n[docs]: https://ex", streaming: true },
      { text: "See [base] and [docs].\n[docs]: https://example.com/guide", streaming: true },
      { text: "See [base] and [docs].\n[docs]: https://example.com/guide", streaming: false },
    ];
    const outputs = fragments.map((step) =>
      nativeStreamingString(step.text, `${prefix}${step.text}`, step.streaming, true),
    );
    for (let index = 1; index < outputs.length; index += 1) {
      expect(outputs[index]!.startsWith(outputs[index - 1]!)).toBe(true);
    }
    expect(outputs.at(-1)).toBe(
      "[base]: https://base.example\n\nSee [base] and [docs].\n[docs]: https://example.com/guide",
    );
  });
});
