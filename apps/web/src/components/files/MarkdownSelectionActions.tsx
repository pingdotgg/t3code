import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { joinMarkdownChunks, type MarkdownChunk } from "@t3tools/shared/markdownChunks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useGT, useMessages } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useState } from "react";

import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { formatFileCommentRange, nextFileCommentId } from "./fileCommentAnnotations";
import {
  FileSelectionToolbar,
  type FileLineSelectionRange,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import { countLineBreaks } from "./fullFileText";
import type { ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

function sourceLine(chunks: readonly MarkdownChunk[], node: Node, offset: number, end: boolean) {
  const row = node.parentElement?.closest<HTMLElement>("[data-markdown-find-row]");
  if (!row) return null;
  const index = Number(row.dataset.markdownFindRow);
  const chunk = chunks[index];
  if (!chunk) return null;
  const text = node.nodeValue;
  if (!text || node.parentElement?.closest("button, [role=button]")) return null;
  const source = maskMarkdownFrontmatter(chunk.text).replace(/\r\n?/g, "\n");
  const point = Math.max(0, end ? offset - 1 : offset);
  const start = text.slice(0, point).lastIndexOf("\n") + 1;
  const target = text.slice(start).split("\n", 1)[0]!.trim();
  if (!target) return null;
  let match = source.indexOf(target);
  if (match < 0) return null;
  if (match !== source.lastIndexOf(target)) {
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let cursor = 0;
    const following: string[] = [];
    let pastTarget = false;
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (current.parentElement?.closest("button, [role=button]")) continue;
      const parts = current.nodeValue?.split("\n") ?? [];
      let partStart = 0;
      for (const part of parts) {
        const selected = current === node && partStart === start;
        partStart += part.length + 1;
        if (selected) {
          pastTarget = true;
          continue;
        }
        const token = part.trim();
        if (!token) continue;
        if (pastTarget) {
          following.push(token);
          continue;
        }
        const found = source.indexOf(token, cursor);
        if (found >= 0) cursor = found + token.length;
      }
    }
    match = source.indexOf(target, cursor);
    if (!pastTarget || match < 0) return null;
    let limit = source.length;
    for (const token of following.reverse()) {
      const found = source.lastIndexOf(token, limit - token.length);
      if (found >= 0) limit = found;
    }
    const latest = source.lastIndexOf(target, limit - target.length);
    if (latest < match || source.slice(match, latest).includes("\n")) return null;
  }
  let line = 1 + countLineBreaks(source.slice(0, match));
  for (let previous = 0; previous < index; previous++) line += chunks[previous]!.lines;
  return line;
}

export function MarkdownSelectionActions({
  container,
  chunks,
  environmentId,
  projectId,
  onQuoteSelection,
}: {
  container: HTMLElement | null;
  chunks: readonly MarkdownChunk[];
  environmentId: EnvironmentId;
  projectId: ProjectId | undefined;
  onQuoteSelection: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [draft, setDraft] = useState<(ReadOnlySourceQuoteSelection & { id: string }) | null>(null);
  const resolveSelection = () => {
    const selection = container?.ownerDocument.getSelection();
    if (!container || !selection?.rangeCount || selection.isCollapsed) return null;
    const selected = selection.getRangeAt(0);
    if (!container.contains(selected.commonAncestorContainer)) return null;
    const placement = resolveVisibleSelectionPlacement(
      container.getBoundingClientRect(),
      Array.from(selected.getClientRects()),
    );
    if (!placement) return null;
    const startLine = sourceLine(chunks, selected.startContainer, selected.startOffset, false);
    const endLine = sourceLine(chunks, selected.endContainer, selected.endOffset, true);
    if (startLine === null || endLine === null || endLine < startLine) return null;
    return { range: { startLine, endLine }, placement };
  };
  const capture = (range: FileLineSelectionRange) => {
    container?.ownerDocument.getSelection()?.removeAllRanges();
    return { ...range, contents: joinMarkdownChunks(chunks) };
  };
  const submit = (comment: string) => {
    if (!draft) return;
    onQuoteSelection({ ...draft, comment });
    setDraft(null);
  };
  const rangeLabel = draft ? formatFileCommentRange(draft.startLine, draft.endLine, messages) : "";
  return (
    <>
      <FileSelectionToolbar
        container={container}
        disabled={draft !== null}
        resolveSelection={resolveSelection}
        onQuote={(range) => onQuoteSelection(capture(range))}
        onComment={(range) => setDraft({ ...capture(range), id: nextFileCommentId() })}
      />
      {draft && (
        <div className="shrink-0 border-t border-border bg-primary/5">
          <div className="px-3 pt-2 font-mono text-xs text-muted-foreground">{rangeLabel}</div>
          <DiffCommentAnnotation
            kind="draft"
            text=""
            environmentId={environmentId}
            projectId={projectId}
            ownerKey={draft.id}
            rangeLabel={rangeLabel}
            onCancel={() => setDraft(null)}
            onComment={submit}
            secondaryAction={{
              label: gt({ context: "verb, quotes selected code into the prompt" })`Quote`,
              icon: <QuoteIcon className="size-3" aria-hidden="true" />,
              allowEmpty: true,
              onAction: submit,
            }}
          />
        </div>
      )}
    </>
  );
}
