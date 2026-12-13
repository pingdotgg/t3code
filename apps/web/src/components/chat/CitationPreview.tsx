import type { AssistantCitation } from "@t3tools/contracts";
import {
  readSnapshot,
  type CitationRun,
  type CitationTable,
  type CitationSnapshot,
} from "~/lib/citationSnapshots";
import { useGT } from "gt-react";
import { CornerDownRightIcon, QuoteIcon } from "lucide-react";
import { useState, useEffect, useLayoutEffect, useRef, type ReactElement } from "react";
import { resolveAssistantCitationRange } from "~/lib/assistantTextSelection";
import { cn } from "~/lib/utils";
import { excerpt } from "~/lib/messageSnapshot";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";

export function useCitationSourceLabel(citation: AssistantCitation) {
  const gt = useGT();
  const source = citation.source;
  if (!source) return gt`Assistant response`;
  const kind = {
    user: gt`User message`,
    card: gt`Card`,
    draft: gt`Draft`,
    html: gt`HTML preview`,
    file: gt`File`,
    diff: gt`Diff`,
    terminal: gt`Terminal`,
    pdf: gt`PDF`,
    app: gt`App`,
    tool: gt`Tool`,
  }[source.kind];
  const title = source.title || source.path;
  const location =
    source.page != null
      ? gt`Page ${{ page: source.page }}`
      : source.line != null
        ? gt`Line ${{ line: source.line }}`
        : null;
  return [kind, title !== kind && title, location].filter(Boolean).join(" / ");
}

const highlight = "box-decoration-clone rounded-sm bg-warning/35 text-foreground";

function readPreview(citation: AssistantCitation, savedRuns?: CitationRun[]) {
  const source = citation.source;
  const root = Array.from(
    document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ).find(
    (el) =>
      el.dataset.assistantCitationSource === citation.messageId &&
      el.dataset.assistantCitationEnvironment === citation.environmentId &&
      el.dataset.assistantCitationThread === citation.threadId &&
      el.closest<HTMLElement>("[data-citation-kind]")?.dataset.citationKind === source?.kind &&
      el.checkVisibility({ visibilityProperty: true }),
  );
  if (!root) return null;
  const revision = root.closest<HTMLElement>("[data-citation-revision]")?.dataset.citationRevision;
  if (source?.revision && revision && revision !== source.revision) return { changed: true };
  if (citation.snapshotId && (!savedRuns || source || !root.querySelector("table"))) return null;
  // Never expand a saved quote with nearby terminal output, tool payloads or application data.
  if (source && !["user", "card", "draft"].includes(source.kind)) return null;
  // A disclosure can be closed or virtualized. Do not open it just to show a preview.
  const scope = source?.region
    ? root.querySelector<HTMLElement>(`[data-citation-region="${CSS.escape(source.region)}"]`)
    : root;
  if (!scope) return null;
  const range = resolveAssistantCitationRange(root, citation);
  if (!range) return null;
  const content = excerpt(scope, range);
  // Older saved excerpts lack cell boundaries. Only recover layout when every
  // original run, including its formatting and selection, still matches.
  if (savedRuns) {
    if (
      !content ||
      !("runs" in content) ||
      !content.tables ||
      root.querySelector("td:empty, th:empty") ||
      JSON.stringify(savedRuns) !== JSON.stringify(content.runs)
    )
      return null;
  }
  return { changed: false, content };
}

export function CitationComment({ comment, wrap = false }: { comment: string; wrap?: boolean }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5 text-sm font-medium text-foreground">
      <CornerDownRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span dir="auto" className={wrap ? "min-w-0 whitespace-pre-wrap wrap-anywhere" : "truncate"}>
        {comment}
      </span>
    </span>
  );
}

// Snapshot order is immutable. Identical words, rows, and cells may repeat.
/* oxlint-disable react/no-array-index-key */
function FormattedExcerpt({
  runs,
  tables,
}: {
  runs: CitationRun[];
  tables?: CitationTable[] | undefined;
}) {
  const renderRuns = (values: CitationRun[], inCell = false) =>
    values.map((run, i) => {
      const Tag = run.change ?? (inCell && run.code ? "code" : "span");
      return (
        <Tag
          key={i}
          style={{ color: run.color, fontSize: run.size }}
          className={cn(
            run.bold && "font-semibold text-foreground",
            run.italic && "italic",
            run.code && "font-mono text-xs",
            run.change === "ins" && "bg-diff-addition/15 text-diff-addition-foreground",
            run.change === "del" && "bg-diff-deletion/15 text-diff-deletion-foreground",
          )}
        >
          {run.mark ? <mark className={highlight}>{run.text}</mark> : run.text}
        </Tag>
      );
    });
  if (!tables?.length) return renderRuns(runs);
  let cursor = 0;
  const parts = [];
  for (const table of tables) {
    parts.push(renderRuns(runs.slice(cursor, table.start)));
    parts.push(
      <table
        key={table.start}
        className="w-full border-collapse text-xs leading-5 whitespace-normal"
        data-citation-table=""
      >
        <tbody>
          {table.rows.map((row, i) => (
            <tr key={i} className="border-b border-border last:border-0">
              {row.map((cell, j) => {
                const Cell = cell.header ? "th" : "td";
                return (
                  <Cell
                    key={j}
                    style={{ textAlign: cell.align }}
                    className={cn(
                      "px-2 py-1.5 align-top",
                      cell.header && "bg-muted font-semibold text-foreground",
                    )}
                  >
                    <div className="inline-block w-max max-w-56 align-top whitespace-pre-wrap wrap-anywhere">
                      {renderRuns(runs.slice(cell.start, cell.end), true)}
                    </div>
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>,
    );
    cursor = table.end;
  }
  parts.push(renderRuns(runs.slice(cursor)));
  return parts;
}

function Original({ snapshot, quote }: { snapshot: CitationSnapshot; quote: string }) {
  const viewport = useRef<HTMLDivElement>(null);
  const center = () => {
    const node = viewport.current;
    if (!node) return;
    const target = node.querySelector("mark");
    const rect = target?.getBoundingClientRect();
    const bounds = node.getBoundingClientRect();
    if (rect) {
      node.scrollTop += rect.top - bounds.top - Math.max(0, (node.clientHeight - rect.height) / 2);
      if (rect.right > bounds.right || rect.left < bounds.left)
        node.scrollLeft +=
          rect.left - bounds.left - Math.max(0, (node.clientWidth - rect.width) / 2);
    } else if ("image" in snapshot)
      node.scrollTop = node.scrollHeight * snapshot.focusY - node.clientHeight / 2;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- position only the passive local scroller, never the thread
  useLayoutEffect(center, [snapshot]);
  return (
    <div
      ref={viewport}
      className={cn(
        "max-h-[min(15rem,32dvh)] overflow-auto overscroll-contain",
        "runs" in snapshot && snapshot.viewport && "whitespace-pre font-mono text-xs leading-5",
      )}
    >
      {"image" in snapshot ? (
        <img src={snapshot.image} alt={quote} onLoad={center} className="w-full" />
      ) : "table" in snapshot ? (
        <table className="w-full text-xs">
          <tbody>
            {snapshot.table.map((row, i) => (
              <tr
                key={i}
                className={cn(i === 0 && "font-semibold", i === snapshot.selectedRow && "bg-muted")}
              >
                {row.map((cell, j) => (
                  <td className="px-2 py-1 whitespace-nowrap" key={j}>
                    {i === snapshot.selectedRow && j === snapshot.selectedColumn ? (
                      <mark className={highlight}>{cell}</mark>
                    ) : (
                      cell
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <FormattedExcerpt runs={snapshot.runs} tables={snapshot.tables} />
      )}
    </div>
  );
}

/* oxlint-enable react/no-array-index-key */

function CitationPreviewBody({
  citation,
  title,
}: {
  citation: AssistantCitation;
  title?: string | undefined;
}) {
  const gt = useGT();
  const label = useCitationSourceLabel(citation);
  const [preview] = useState(() => readPreview(citation));
  const [original, setOriginal] = useState<CitationSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the local original only while this preview is mounted
  useEffect(() => {
    let active = true;
    if (citation.snapshotId)
      void readSnapshot(citation)
        .then((value) => {
          if (active)
            setOriginal(
              value && "runs" in value && !value.tables && !citation.source
                ? (readPreview(citation, value.runs)?.content ?? value)
                : value,
            );
        })
        .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [citation]);
  const snapshot = original ?? preview?.content;
  return (
    <div className="flex max-h-[min(24rem,55dvh,var(--available-height))] flex-col overflow-hidden rounded-lg">
      <div className="flex items-center gap-1.5 px-3 pt-3 text-xs text-muted-foreground">
        <QuoteIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate font-medium" dir="auto">
          {label}
        </span>
        {preview?.changed && (
          <span className="ms-auto shrink-0 text-2xs">{gt`Source changed - original quote`}</span>
        )}
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pt-1.5 pb-3 text-sm leading-relaxed wrap-anywhere">
        {title && (
          <div className="mb-2 font-medium" dir="auto">
            {title}
          </div>
        )}
        <div className="whitespace-pre-wrap text-foreground/80" dir="auto">
          {snapshot ? (
            <Original snapshot={snapshot} quote={citation.text} />
          ) : (
            <>
              {citation.prefix}
              <mark className={highlight}>{citation.text}</mark>
              {citation.suffix}
            </>
          )}
        </div>
        {citation.comment && (
          <div className="mt-2">
            <CitationComment comment={citation.comment} wrap />
          </div>
        )}
      </div>
    </div>
  );
}

export function CitationPreview({
  citation,
  children,
  title,
  disabled,
}: {
  citation: AssistantCitation;
  children: ReactElement;
  title?: string | undefined;
  disabled?: boolean;
}) {
  return (
    <PreviewCard>
      <PreviewCardTrigger delay={250} closeDelay={100} render={children} />
      {!disabled && (
        <PreviewCardPopup
          align="center"
          className={cn(
            "max-w-[calc(100vw-1.5rem)] has-[[data-citation-table]]:w-[44rem]",
            citation.snapshotId &&
              citation.source &&
              ["html", "pdf", "diff", "file", "terminal"].includes(citation.source.kind)
              ? "w-[36rem]"
              : "w-[26rem]",
          )}
          data-thread-find-ignore
        >
          <CitationPreviewBody
            key={citation.snapshotId ?? citation.messageId}
            citation={citation}
            title={title}
          />
        </PreviewCardPopup>
      )}
    </PreviewCard>
  );
}
