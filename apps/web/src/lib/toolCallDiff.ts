import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { formatPatch, OMIT_HEADERS, structuredPatch } from "diff";
import { type M, mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { getRenderablePatch, resolveFileDiffPath } from "./diffRendering";

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

function toolCallPatch(
  item: Pick<FileChange, "diffStr" | "fileName" | "changes" | "operation">,
  m: M,
) {
  let patch = item.diffStr;
  if (!patch) return patch;
  const change = item.changes?.[0];
  // Multi-file `Index:` (OpenCode) and `diff --git` (Codex) patches are never raw file contents.
  const multiFilePatch =
    (item.changes?.length ?? 0) > 1 &&
    (patch.startsWith("Index: ") || patch.startsWith("diff --git "));
  const rawFileOperation =
    !multiFilePatch && (change?.operation === "add" || change?.operation === "delete");
  // OpenCode 1 omits lone add/delete changes; OpenCode 2 keeps one `added`/`deleted` entry.
  const added = item.operation === "create";
  const op = added ? "added" : item.operation === "delete" ? "deleted" : "";
  const loneChange = !change || (item.changes?.length === 1 && change.operation === op);
  const header =
    op && loneChange && !patch.includes("\ndiff --git ")
      ? /^Index: [^\r\n]+\r?\n=+\r?\n--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)(\r?\n|$)/.exec(patch)
      : null;
  if (header) {
    const body = patch.slice(header[0].length);
    const side = header[added ? 2 : 1]!.split("\t")[0]!.trim();
    const isNull = ["/dev/null", '"/dev/null"', "'/dev/null'"].includes(side);
    if (isNull || /^(?:Binary files .+ differ|GIT binary patch)\r?$/m.test(body)) return patch;
    const parsed = getRenderablePatch(patch, "tool-call-format", undefined, m);
    const file = parsed?.kind === "files" && parsed.files.length === 1 ? parsed.files[0] : null;
    const oppositeLines = added ? file?.deletionLines.length : file?.additionLines.length;
    if (file?.type !== "change" || oppositeLines) return patch;
    const eol = header[3] || "\n";
    const [a, b] = [JSON.stringify(`a/${file.name}`), JSON.stringify(`b/${file.name}`)];
    return `diff --git ${a} ${b}${eol}${added ? "new" : "deleted"} file mode 100644${eol}--- ${added ? "/dev/null" : a}${eol}+++ ${added ? b : "/dev/null"}${eol}${body}`;
  }
  if (patch.startsWith("diff --git ") || patch.startsWith("--- ")) {
    if (!rawFileOperation) return patch;
    const parsed = getRenderablePatch(patch, "tool-call-format", undefined, m);
    if (
      parsed?.kind === "files" &&
      parsed.files.every((file) => {
        const path = resolveFileDiffPath(file).replaceAll("\\", "/");
        // A multi-file patch gives an empty added or deleted file a header and no hunk.
        return (
          (file.hunks.length > 0 || (item.changes?.length ?? 0) > 1) &&
          item.changes?.some((recorded) => {
            const recordedPath = recorded.path.replaceAll("\\", "/");
            return (
              (recorded.operation === "add"
                ? file.deletionLines.length === 0
                : recorded.operation === "delete"
                  ? file.additionLines.length === 0
                  : true) &&
              (recordedPath === path || recordedPath.endsWith(`/${path}`))
            );
          })
        );
      })
    )
      return patch;
  }
  // Codex can record added/deleted file contents or bare hunks instead of a complete patch.
  if (rawFileOperation || !patch.trimStart().startsWith("@@ ")) {
    if (!rawFileOperation) return patch;
    const lines = patch.split("\n");
    const hasFinalNewline = patch.endsWith("\n");
    if (hasFinalNewline) lines.pop();
    const added = change.operation === "add";
    const range = `1,${lines.length}`;
    patch = `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines.map((line) => `${added ? "+" : "-"}${line}`).join("\n")}\n${hasFinalNewline ? "" : "\\ No newline at end of file\n"}`;
  }
  const oldPath = change?.oldPath ?? item.fileName;
  const newPath = change?.path ?? item.fileName;
  const before = change?.operation === "add" ? "/dev/null" : JSON.stringify(`a/${oldPath}`);
  const after = change?.operation === "delete" ? "/dev/null" : JSON.stringify(`b/${newPath}`);
  const mode =
    change?.operation === "add"
      ? "new file mode 100644\n"
      : change?.operation === "delete"
        ? "deleted file mode 100644\n"
        : "";
  return `diff --git ${JSON.stringify(`a/${oldPath}`)} ${JSON.stringify(`b/${newPath}`)}\n${mode}--- ${before}\n+++ ${after}\n${patch.trimStart()}`;
}

// Claude records absolute paths; name files under the workspace relative to it, as other diffs do.
// Only headers change: from the start, `diff --git`, `Index:`, or `---`/`+++` after an empty line.
function relativeHeaderPaths(patch: string | undefined, workspaceRoot: string | undefined) {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(workspaceRoot ?? "");
  const segments = workspaceRoot?.split(windows ? /[\\/]+/ : /\/+/);
  while (segments?.at(-1) === "") segments.pop();
  if (!patch || !segments?.some(Boolean)) return patch;
  // A matching POSIX header must contain the last workspace segment, raw or Git-quoted.
  const leaf = segments.at(-1)!;
  if (!windows && !patch.includes(leaf) && !patch.includes(JSON.stringify(leaf).slice(1, -1)))
    return patch;
  const separator = windows ? String.raw`[\\/]+` : "/+";
  const headerPrefix = (quoted: boolean) => {
    const root = segments
      .map((segment) => (quoted ? JSON.stringify(segment).slice(1, -1) : segment))
      .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(separator);
    return new RegExp(`^(${quoted ? '"' : ""}(?:[ab]/)?)${root}${separator}`, windows ? "i" : "");
  };
  const rawPrefix = headerPrefix(false);
  const quotedPrefix = headerPrefix(true);
  const relative = (name: string) =>
    name.replace(name.startsWith('"') ? quotedPrefix : rawPrefix, "$1");
  let inHeader = true;
  return patch
    .split("\n")
    .map((line, index, lines) => {
      if (line.startsWith("diff --git ")) {
        inHeader = true;
        // Split the names as Pierre's parser does, so a name containing a space stays whole.
        const names =
          /^diff --git ("a\/(?:[^"\\]|\\.)*"|a\/.+?) ("b\/(?:[^"\\]|\\.)*"|b\/.+?)(\r?)$/.exec(
            line,
          );
        return names ? `diff --git ${relative(names[1]!)} ${relative(names[2]!)}${names[3]}` : line;
      }
      if (line.startsWith("Index: ")) {
        inHeader = true;
        return "Index: " + relative(line.slice("Index: ".length));
      }
      if (line.startsWith("@@")) inHeader = false;
      else if (
        (lines[index - 1] === "" || lines[index - 1] === "\r") &&
        line.startsWith("--- ") &&
        lines[index + 1]?.startsWith("+++ ")
      )
        inHeader = true;
      const name = inHeader ? /^(---|\+\+\+)(\s+)(.*)$/s.exec(line) : null;
      return name ? `${name[1]}${name[2]}${relative(name[3]!)}` : line;
    })
    .join("\n");
}

function recordedText(value: string | undefined) {
  const suffix = "\n… output truncated for transport";
  const truncated = value !== undefined && value.endsWith(suffix);
  return { text: truncated ? value.slice(0, -suffix.length) : value, truncated };
}

function quotePatchHeaderPath(path: string): string {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') ? quoted : `"${quoted}"`;
}

type ToolCallDiffItem = Pick<FileChange, "diffStr" | "fileName" | "changes" | "oldStr" | "newStr"> &
  Partial<Pick<FileChange, "status" | "operation">>;

// Comparing a rewritten file can take tens of ms, and the panel asks again on each render.
const toolCallDiffs = new WeakMap<
  ToolCallDiffItem,
  {
    readonly workspaceRoot: string | undefined;
    readonly resolve: MessageResolver;
    readonly diff: ReturnType<typeof buildToolCallDiff>;
  }
>();

export function toolCallDiff(
  item: ToolCallDiffItem,
  workspaceRoot?: string,
  resolve: MessageResolver = mSource,
) {
  const known = toolCallDiffs.get(item);
  if (known && known.workspaceRoot === workspaceRoot && known.resolve === resolve) {
    return known.diff;
  }
  const diff = buildToolCallDiff(item, workspaceRoot, resolve);
  toolCallDiffs.set(item, { workspaceRoot, resolve, diff });
  return diff;
}

function buildToolCallDiff(
  item: ToolCallDiffItem,
  workspaceRoot: string | undefined,
  resolve: MessageResolver,
) {
  const diff = recordedText(item.diffStr);
  const operation = item.changes?.[0]?.operation;
  const emptyContent = diff.text === "" ? "" : undefined;
  const before = recordedText(item.oldStr ?? (operation === "delete" ? emptyContent : undefined));
  const after = recordedText(item.newStr ?? (operation === "add" ? emptyContent : undefined));
  const truncated = diff.truncated || before.truncated || after.truncated;
  const change = item.changes?.[0];
  const oldPath = change?.oldPath ?? item.fileName;
  const newPath = change?.path ?? item.fileName;
  const recordedPatch =
    !diff.text?.trim() &&
    !truncated &&
    item.status === "completed" &&
    (item.changes?.length ?? 0) <= 1 &&
    before.text !== undefined &&
    after.text !== undefined &&
    before.text !== after.text
      ? structuredPatch(oldPath, newPath, before.text, after.text, undefined, undefined, {
          context: 3,
          maxEditLength: 1_000,
        })
      : undefined;
  // A cut inside a later file's header leaves a section without a hunk, which parses as a nameless file.
  let diffText = diff.text;
  if (diff.truncated && diffText && (item.changes?.length ?? 0) > 1) {
    const lastHeader = Math.max(
      diffText.lastIndexOf("\ndiff --git "),
      diffText.lastIndexOf("\nIndex: "),
    );
    if (lastHeader >= 0 && !diffText.includes("\n@@", lastHeader))
      diffText = diffText.slice(0, lastHeader + 1);
  }
  const patch =
    recordedPatch && recordedPatch.hunks.length > 0
      ? `--- ${quotePatchHeaderPath(oldPath)}\n+++ ${quotePatchHeaderPath(newPath)}\n${formatPatch(recordedPatch, OMIT_HEADERS)}`
      : toolCallPatch(
          { ...item, ...(diffText === undefined ? {} : { diffStr: diffText }) },
          resolve,
        );
  return {
    patch: relativeHeaderPaths(patch, workspaceRoot),
    content: patch?.trim()
      ? []
      : [
          { label: resolve(msg("Recorded content before")), text: before.text },
          { label: resolve(msg("Recorded content after")), text: after.text },
        ].filter((entry): entry is { label: string; text: string } => entry.text !== undefined),
    truncated,
  };
}
