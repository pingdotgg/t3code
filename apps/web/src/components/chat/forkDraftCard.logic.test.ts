import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "../../markdown/wordsHast";
import {
  buildDraftBatchText,
  buildDraftSendText,
  findSentDraftText,
  parseDraftFence,
  parseDraftSendText,
  scanDraftFenceLabels,
} from "./forkDraftCard.logic";
import { extractFenceLanguage, extractPreCodeMeta } from "./MarkdownCodeBlock.logic";

const parsedFence = (source: string) => {
  const [pre] = wordsHast(source, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  }).children;
  const code = pre?.type === "element" ? pre.children[0] : undefined;
  if (pre?.type !== "element" || code?.type !== "element") {
    throw new Error("Expected a parsed code block");
  }
  const className = Array.isArray(code.properties.className)
    ? code.properties.className.join(" ")
    : undefined;
  return parseDraftFence(extractFenceLanguage(className), extractPreCodeMeta(pre));
};

describe("parseDraftFence", () => {
  it("reads the target label from the rendered fence's info string", () => {
    expect(parsedFence("```draft Slack · #ssi-team · reply in Ohad's thread\nHi\n```")).toEqual({
      label: "Slack · #ssi-team · reply in Ohad's thread",
    });
    expect(parsedFence("```draft\nHi\n```")).toEqual({ label: null });
    expect(parsedFence("```ts\nconst a = 1;\n```")).toBeNull();
    expect(parsedFence("```\nplain\n```")).toBeNull();
  });

  it("finds draft labels in a message, skipping fences nested in other code", () => {
    const message = [
      "Two drafts:",
      "```draft GitHub · #60823",
      "Approving.",
      "```",
      "````md",
      "```draft not a card",
      "```",
      "````",
      "> ```draft",
      "> quoted",
      "> ```",
    ].join("\n");
    expect(scanDraftFenceLabels(message)).toEqual(["GitHub · #60823", null]);
  });
});

describe("draft send text", () => {
  it("round-trips the label and body, fencing past backticks in the body", () => {
    const body = "Use ```ts fences``` here\n";
    const text = buildDraftSendText("Slack · #ssi-team", body);
    expect(text).toBe(
      "Post this draft exactly as written, with no changes. Target: Slack · #ssi-team\n\n````\nUse ```ts fences``` here\n````",
    );
    expect(parseDraftSendText(text)).toEqual({
      label: "Slack · #ssi-team",
      body: "Use ```ts fences``` here",
    });
    expect(parseDraftSendText(buildDraftSendText(null, "Hi"))).toEqual({ label: null, body: "Hi" });
    expect(parseDraftSendText("Post this draft please")).toBeNull();
  });

  it("restores only the selected edits, even for repeated targets and fenced text", () => {
    const body = "Example:\n```ts\nconst ok = true;\n```";
    const text = buildDraftBatchText([
      { original: "Original", offset: 80, id: "b", label: "Slack", body: "Second reply" },
      { original: "Original", offset: 10, id: "a", label: "Slack", body },
    ]);
    expect(text.indexOf(body)).toBeLessThan(text.indexOf("Second reply"));
    const find = (id: string) =>
      findSentDraftText({
        id,
        label: "Slack",
        original: "Original",
        sameLabelCount: 3,
        laterUserTexts: [text],
      });
    expect(find("a")).toBe(body);
    expect(find("b")).toBe("Second reply");
    expect(find("c")).toBeNull();
  });

  it("matches a later send by its exact text, then by label when the label is unique", () => {
    const later = [
      "unrelated",
      buildDraftSendText("Slack", "Edited reply"),
      buildDraftSendText("GitHub", "Approving."),
    ];
    const find = (label: string, original: string, sameLabelCount = 1) =>
      findSentDraftText({ id: "abc", label, original, sameLabelCount, laterUserTexts: later });
    expect(find("GitHub", "Approving.\n")).toBe("Approving.");
    expect(find("Slack", "Original reply")).toBe("Edited reply");
    expect(find("Slack", "Original reply", 2)).toBeNull();
    expect(find("Email", "Hi")).toBeNull();
  });
});
