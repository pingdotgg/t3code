import type { AssistantCitation } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import { CornerDownRightIcon, QuoteIcon } from "lucide-react";
import { useState, type ReactElement, type ReactNode } from "react";
import { resolveAssistantCitationRange } from "~/lib/assistantTextSelection";
import { cn } from "~/lib/utils";
import { MARKDOWN_CHROME_SELECTOR } from "~/markdown-clipboard";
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

// Build passive text runs, never clone DOM, URLs, styles, or event handlers from the source.
function excerpt(root: HTMLElement, range: Range): ReactNode | null {
  if (!(range.startContainer instanceof Text) || !(range.endContainer instanceof Text)) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  let before = range.startOffset;
  const radius = 180;
  while (before < radius && walker.previousNode()) before += (walker.currentNode as Text).length;
  let after = radius;
  let phase: "before" | "quote" | "after" = "before";
  let previousBlock: Element | null = null;
  const runs: ReactNode[] = [];
  do {
    const node = walker.currentNode as Text;
    const parent = node.parentElement!;
    const first = node === range.startContainer;
    const last = node === range.endContainer;
    if (first) phase = "quote";
    const start = first ? range.startOffset : 0;
    const end = last ? range.endOffset : node.length;
    let from = Math.max(0, before - radius);
    let to = Math.min(node.length, (last ? end : 0) + after);
    if (splitsSurrogatePair(node.data, from)) from++;
    if (splitsSurrogatePair(node.data, to)) to--;
    const visible =
      !parent.closest(
        `button, input, textarea, select, script, style, template, svg, [contenteditable], [role=button], [hidden], [inert], [aria-hidden=true], [data-markdown-math], .sr-only, ${MARKDOWN_CHROME_SELECTOR}`,
      ) && parent.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    if (!visible && phase === "quote") return null;
    if (visible) {
      const block = parent.closest("p, li, div, pre, tr, h1, h2, h3, h4, h5, h6, blockquote");
      const heading = parent.closest("strong, b, h1, h2, h3, h4, h5, h6");
      const code = parent.closest("code, pre, kbd");
      runs.push(
        <span
          key={runs.length}
          className={cn(
            heading && "font-semibold text-foreground",
            code && "rounded bg-muted font-mono text-xs",
            parent.closest("em, i") && "italic",
          )}
        >
          {previousBlock && previousBlock !== block ? "\n" : null}
          {phase === "before" || first ? node.data.slice(from, first ? start : node.length) : null}
          {phase === "quote" && <mark className={highlight}>{node.data.slice(start, end)}</mark>}
          {last || phase === "after" ? node.data.slice(last ? end : 0, to) : null}
        </span>,
      );
      previousBlock = block;
    }
    before -= node.length;
    if (last) phase = "after";
    if (phase === "after") after -= node.length - (last ? end : 0);
  } while (after > 0 && walker.nextNode());
  return runs;
}

function readPreview(citation: AssistantCitation) {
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
  // Never expand a saved quote with nearby terminal output, tool payloads or application data.
  if (source && !["user", "card", "draft"].includes(source.kind)) return null;
  // A disclosure can be closed or virtualized. Do not open it just to show a preview.
  const scope = source?.region
    ? root.querySelector<HTMLElement>(`[data-citation-region="${CSS.escape(source.region)}"]`)
    : root;
  if (!scope) return null;
  const range = resolveAssistantCitationRange(root, citation);
  if (!range) return null;
  return { changed: false, content: excerpt(scope, range) };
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
  return (
    <div className="flex max-h-[min(24rem,55dvh,var(--available-height))] flex-col overflow-hidden rounded-lg">
      <div className="flex items-center gap-1.5 px-3 pt-3 text-xs text-muted-foreground">
        <QuoteIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate font-medium" dir="auto">
          {label}
        </span>
        {!preview?.content && (
          <span className="ms-auto shrink-0 text-2xs">
            {preview?.changed ? gt`Source changed - original quote` : gt`Saved quote`}
          </span>
        )}
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pt-1.5 pb-3 text-sm leading-relaxed wrap-anywhere">
        {title && (
          <div className="mb-2 font-medium" dir="auto">
            {title}
          </div>
        )}
        <div className="whitespace-pre-wrap text-foreground/80" dir="auto">
          {preview?.content ?? (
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
          className="w-[26rem] max-w-[calc(100vw-1.5rem)]"
          data-thread-find-ignore
        >
          <CitationPreviewBody citation={citation} title={title} />
        </PreviewCardPopup>
      )}
    </PreviewCard>
  );
}
