import { mSource, msg } from "gt-react";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { markdownProseDirection, type TextDirection } from "~/textDirection";
import type { OrchestrationV2ThreadReference } from "@t3tools/contracts";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import type { MessageResolver } from "../../i18n/messages";
import { type TimelineWorkEntry } from "./timelineRowContext";

export function workToneIconClassName(tone: TimelineWorkEntry["tone"]): string {
  if (tone === "thinking") return "text-icon-muted";
  if (tone === "info") return "text-muted-foreground";
  return "text-foreground/92";
}

export function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

/** Whether a notice's summary names something at this spot: in quotes, or as one of a list. */
const isListedName = (text: string, start: number, end: number) =>
  /(?:[:,] |[("])$/u.test(text.slice(0, start)) && /^(?:[,)"]|$)/u.test(text.slice(end));

/**
 * Cuts `text` around each thread it names, so the names can link, wherever they come in it. The
 * threads it does not name are left over.
 */
export function splitThreadNames(
  text: string,
  threads: ReadonlyArray<OrchestrationV2ThreadReference>,
): {
  readonly parts: ReadonlyArray<string | OrchestrationV2ThreadReference>;
  readonly unnamed: ReadonlyArray<OrchestrationV2ThreadReference>;
} {
  const names: Array<{ start: number; end: number; thread: OrchestrationV2ThreadReference }> = [];
  // Longest first, so a title that is part of a longer one cannot claim its place there.
  const byLength = threads.toSorted(
    (left, right) => (right.title?.length ?? 0) - (left.title?.length ?? 0),
  );
  for (const thread of byLength) {
    const title = thread.title ?? "";
    let start = title === "" ? -1 : text.indexOf(title);
    while (
      start !== -1 &&
      (!isListedName(text, start, start + title.length) ||
        names.some((name) => start < name.end && name.start < start + title.length))
    )
      start = text.indexOf(title, start + 1);
    if (start !== -1) names.push({ start, end: start + title.length, thread });
  }
  const parts: Array<string | OrchestrationV2ThreadReference> = [];
  let cursor = 0;
  for (const { start, end, thread } of names.sort((left, right) => left.start - right.start)) {
    parts.push(text.slice(cursor, start), thread);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return {
    parts,
    unnamed: threads.filter((thread) => !names.some((name) => name.thread === thread)),
  };
}

export function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  visibleLabel: string,
  viewedImagePath: string | null,
  resolve: MessageResolver = mSource,
): string | null {
  const blocks: string[] = [];
  const seen = new Set<string>([visibleLabel.trim()]);
  const addBlock = (value: string | null | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  };
  if (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) {
    const input =
      workEntry.structuredPayload?.type === "dynamic_tool"
        ? workEntry.structuredPayload.input
        : workEntry.toolData !== null &&
            typeof workEntry.toolData === "object" &&
            "input" in workEntry.toolData
          ? workEntry.toolData.input
          : undefined;
    if (input !== undefined) {
      addBlock(
        resolve(msg`Tool input
${{ input: JSON.stringify(input, null, 2) }}`),
      );
    }
  }
  const command = workEntry.command?.trim();
  const raw = workEntryRawCommand(workEntry);
  if (command === visibleLabel.trim()) {
    seen.add(command);
  } else {
    addBlock(raw ?? command);
  }
  const detail = workEntry.detail?.trim();
  if (detail !== viewedImagePath?.trim()) {
    addBlock(detail);
  }
  const viewedImagePaths = new Set(
    viewedImagePath
      ? [viewedImagePath.trim(), formatWorkspaceRelativePath(viewedImagePath, workspaceRoot)]
      : [],
  );
  const changedFiles = (workEntry.changedFiles ?? []).flatMap((filePath) => {
    const formattedPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
    return viewedImagePaths.has(filePath) ||
      viewedImagePaths.has(formattedPath) ||
      filePath.trim() === detail ||
      formattedPath === detail
      ? []
      : [formattedPath];
  });
  if (changedFiles.length > 0) {
    addBlock([...new Set(changedFiles)].join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

// Look past the visible label so long destinations and inline delimiters can close.
// This is bounded lookahead, not document-wide Markdown parity: a closing delimiter
// or reference definition beyond this prefix remains unresolved by the parser.
const THOUGHT_PREVIEW_SOURCE_MAX_LENGTH = 8_192;
const THOUGHT_PREVIEW_MAX_LENGTH = 2_048;

export function sliceThoughtPreviewSource(text: string): string {
  return text.slice(
    0,
    splitsSurrogatePair(text, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)
      ? THOUGHT_PREVIEW_SOURCE_MAX_LENGTH - 1
      : THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  );
}

/** Reads only what the preview shows, so link targets and text cut from it cannot turn it around. */
export function thoughtPreviewDirection(source: string): TextDirection | undefined {
  const shown = source.replace(/(?<=\])\([^()`\n]*\)/g, "").slice(0, THOUGHT_PREVIEW_MAX_LENGTH);
  return markdownProseDirection(shown, { flatten: true });
}

const thoughtPreviews = new Map<string, MarkdownExtensions>();

/**
 * Compact reasoning keeps formulas while flattening other Markdown into label text.
 * Already-flattened text passes "text", so a `<Button>` from its code spans still shows.
 */
export function thoughtPreviewMarkdown(fallback: string, html?: "text"): MarkdownExtensions {
  const key = `${html ?? ""}:${fallback}`;
  let extensions = thoughtPreviews.get(key);
  if (!extensions) {
    extensions = {
      preview: { fallback, maxLength: THOUGHT_PREVIEW_MAX_LENGTH, ...(html && { html }) },
    };
    thoughtPreviews.set(key, extensions);
  }
  return extensions;
}
