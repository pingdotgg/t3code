import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { importPastedComposerText, readPastedComposerClipboard } from "./composerInlineTokenPaste";

const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const clipboard = (data: Record<string, string>) =>
  readPastedComposerClipboard({ getData: (type) => data[type] ?? "" });
const chip = (title: string) =>
  `[${title}](t3-context://v1/thread/${threadContextRecord(thread, title).contextId})`;

/** Imports every record it is offered, as the composer does for a thread its agent can read. */
const importAll =
  (imported: Array<ComposerContextClipboardFragment>) =>
  (fragment: ComposerContextClipboardFragment) => {
    imported.push(fragment);
    return new Map(fragment.records.map((record) => [record.contextId, record.contextId]));
  };

describe("importPastedComposerText", () => {
  it("pastes a copied thread link back as the chip it was copied from", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow");
    const imported: Array<ComposerContextClipboardFragment> = [];
    const paste = clipboard({
      "text/plain": `See ${target.value}`,
      [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
    });
    expect(paste.hasCopiedContext).toBe(true);
    const text = importPastedComposerText(paste, importAll(imported));
    expect(text).toBe(`See ${chip("Fix the login flow")}`);
    expect(imported.map((fragment) => fragment.records)).toEqual([target.fragment!.records]);
  });

  it("only keeps the paste inline when it references the copied thread on its machine", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow");
    const other = "https://app.t3.codes/threads/env-2/thread-1";
    const paste = (text: string) =>
      clipboard({
        "text/plain": text,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      });
    expect(paste(other).hasCopiedContext).toBe(false);
    expect(paste(`${target.value} ${other}`).hasCopiedContext).toBe(true);
    expect(paste(`${other} ${target.value}`).hasCopiedContext).toBe(true);
  });

  it("makes a chip of a v2 link pasted without T3's clipboard format", () => {
    const text = importPastedComposerText(
      clipboard({ "text/plain": "[Login](t3-thread://v2/env-1/thread-1)" }),
      importAll([]),
    );
    expect(text).toBe(chip("Login"));
    const withBrackets = clipboard({
      "text/plain": String.raw`[Fix \[login\]](https://app.t3.codes/threads/env-1/thread-1)`,
    });
    expect(importPastedComposerText(withBrackets, importAll([]))).toBe(chip("Fix login"));
  });

  it("gives a file a chip again when its line was removed from the paste as a key", () => {
    const file = (name: string) => ({
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make(`file_${name}`),
      label: name,
      attachmentId: name,
      name,
      mimeType: "text/plain",
      sizeBytes: 5,
    });
    const fileChip = (name: string) => `[${name}](t3-context://v1/file/file_${name})`;
    const paste = clipboard({
      "text/plain": `KEY=value # ${fileChip("a")}\nRead ${fileChip("b")}`,
      [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment({
        version: 1,
        source: { environmentId: thread.environmentId },
        records: [file("a"), file("b")],
      })!,
    });
    expect(importPastedComposerText(paste, importAll([]))).toBe(paste.text);
    const afterKey = { ...paste, text: `Read ${fileChip("b")}` };
    expect(importPastedComposerText(afterKey, importAll([]))).toBe(
      `Read ${fileChip("b")}\n${fileChip("a")} `,
    );
    expect(importPastedComposerText({ ...paste, text: "```\nx\n``` " }, importAll([]))).toBe(
      `\`\`\`\nx\n\`\`\` \n${fileChip("a")} ${fileChip("b")} `,
    );
    expect(importPastedComposerText({ ...paste, text: "" }, importAll([]))).toBe(
      `${fileChip("a")} ${fileChip("b")} `,
    );
  });

  it("imports CRLF and CR clipboard text with LF line breaks", () => {
    expect(
      importPastedComposerText(clipboard({ "text/plain": "x\r\n\r\ny\rz" }), () => new Map()),
    ).toBe("x\n\ny\nz");
  });
});
