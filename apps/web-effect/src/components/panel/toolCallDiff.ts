import { type PatchFile, splitPatchByFile } from "../../domain/patch.ts";

const TRANSPORT_TRUNCATED = "\n… output truncated for transport";

const recorded = (value: string) =>
  value.endsWith(TRANSPORT_TRUNCATED)
    ? { text: value.slice(0, -TRANSPORT_TRUNCATED.length), truncated: true }
    : { text: value, truncated: false };

/** One tool call's recorded edit, as the timeline passes it. */
export interface ToolCallEdit {
  readonly fileName: string;
  readonly diffStr: string;
  readonly oldStr: string;
  readonly newStr: string;
}

/**
 * apps/web's toolCallDiff, for what the timeline keeps of a tool call: its patch as files, or the
 * recorded file content when the provider left no patch. A bare hunk gets the file's header.
 */
export const toolCallDiff = (
  edit: ToolCallEdit,
): {
  readonly files: ReadonlyArray<PatchFile>;
  readonly content: { readonly before: string; readonly after: string } | null;
  readonly truncated: boolean;
} => {
  const diff = recorded(edit.diffStr);
  const before = recorded(edit.oldStr);
  const after = recorded(edit.newStr);
  const truncated = diff.truncated || before.truncated || after.truncated;
  // A cut inside a later file's header leaves a section without a hunk, which parses as a nameless file.
  const lastHeader = diff.text.lastIndexOf("\ndiff --git ");
  const patch = (
    diff.truncated && lastHeader >= 0 && !diff.text.includes("\n@@", lastHeader)
      ? diff.text.slice(0, lastHeader + 1)
      : diff.text
  ).trimStart();
  if (patch.length === 0) {
    return {
      files: [],
      content:
        before.text.length > 0 || after.text.length > 0
          ? { before: before.text, after: after.text }
          : null,
      truncated,
    };
  }
  // Git quotes a name with spaces or quotes; the patch parser reads it the same way.
  const side = (prefix: "a" | "b") =>
    /[\s"]/.test(edit.fileName)
      ? JSON.stringify(`${prefix}/${edit.fileName}`)
      : `${prefix}/${edit.fileName}`;
  const header = `diff --git ${side("a")} ${side("b")}\n`;
  const whole = patch.startsWith("diff --git ")
    ? patch
    : patch.startsWith("--- ")
      ? `${header}${patch}`
      : `${header}--- ${side("a")}\n+++ ${side("b")}\n${patch}`;
  return { files: splitPatchByFile(whole), content: null, truncated };
};
