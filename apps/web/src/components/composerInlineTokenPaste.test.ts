import {
  threadChipCopyTarget,
  threadsChipCopyTarget,
} from "@t3tools/client-runtime/thread-reference";
import { type ComposerContextClipboardFragment, EnvironmentId, ThreadId } from "@t3tools/contracts";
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
    const text = importPastedComposerText(
      clipboard({
        "text/plain": `See ${target.value}`,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      }),
      importAll(imported),
    );
    expect(text).toBe(`See ${chip("Fix the login flow")}`);
    expect(imported.map((fragment) => fragment.records)).toEqual([target.fragment!.records]);
  });

  it("pastes multiple copied threads back as chips, leaving unreadable environments as links", () => {
    const second = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-2"),
    };
    const otherEnv = {
      environmentId: EnvironmentId.make("env-2"),
      threadId: ThreadId.make("thread-3"),
    };
    const target = threadsChipCopyTarget([
      { threadRef: thread, title: "Fix the login flow" },
      { threadRef: second, title: "Add dark mode" },
      { threadRef: otherEnv, title: "Remote only" },
    ])!;
    const text = importPastedComposerText(
      clipboard({
        "text/plain": target.value,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      }),
      (fragment) =>
        new Map(
          fragment.records
            .filter(
              (record) =>
                record.kind === "thread" &&
                "environmentId" in record &&
                record.environmentId === "env-1",
            )
            .map((record) => [record.contextId, record.contextId]),
        ),
    );
    expect(text).toBe(
      [
        chip("Fix the login flow"),
        `[Add dark mode](t3-context://v1/thread/${threadContextRecord(second, "Add dark mode").contextId})`,
        "https://app.t3.codes/threads/env-2/thread-3",
      ].join("\n"),
    );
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

  it("imports CRLF and CR clipboard text with LF line breaks", () => {
    expect(
      importPastedComposerText(clipboard({ "text/plain": "x\r\n\r\ny\rz" }), () => new Map()),
    ).toBe("x\n\ny\nz");
  });
});
