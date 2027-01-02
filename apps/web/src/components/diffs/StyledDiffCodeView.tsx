/* oxlint-disable eslint/no-restricted-imports -- This is the single styled adapter around Pierre's raw viewer. */
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewProps,
  type ControlledCodeViewProps,
  type UncontrolledCodeViewProps,
} from "@pierre/diffs/react";
/* oxlint-enable eslint/no-restricted-imports */
import { wrapCoreCSS } from "@pierre/diffs";
import { useGT } from "gt-react";
import { type Ref, useEffect, useState } from "react";

import { DIFF_SURFACE_THEME_UNSAFE_CSS } from "~/lib/diffRendering";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { isScopedSelectAllEvent } from "../files/fileSurfaceChrome";
import { isEditableOrSearchTarget } from "../files/sourceSelection";
import { DiffTextSelection } from "./diffTextSelection";

const CROSS_DOCUMENT_PIERRE_CORE_CSS = wrapCoreCSS();

export function restoreCrossDocumentPierreCoreCss(
  node: HTMLElement,
  phase: "mount" | "update" | "unmount",
) {
  if (phase === "unmount" || node.ownerDocument === document) return;
  const shadow = node.shadowRoot;
  if (!shadow || shadow.querySelector("[data-pierre-core],[data-core-css],[data-history-core]")) {
    return;
  }
  const style = node.ownerDocument.createElement("style");
  style.dataset.pierreCore = "";
  style.textContent = CROSS_DOCUMENT_PIERRE_CORE_CSS;
  shadow.prepend(style);
}

export const DIFF_VIEW_UNSAFE_CSS = `${DIFF_SURFACE_THEME_UNSAFE_CSS}
/* A 1fr track's automatic minimum grows with the currently mounted lines. In split
   wrap mode that shifts width between columns, rewraps rows and makes the virtualizer
   repeatedly correct the scroll position. Keep both code columns at the same width. */
[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}

/* Translucent find matches keep the syntax colours under them. */
:host {
  --diffs-bg-search-match-override: light-dark(#ff963288, #ff963266);
  --diffs-bg-search-match-current-override: color-mix(
    in lab,
    var(--diffs-modified-base) 45%,
    transparent
  );
  --diffs-fg-search-match-override: currentColor;
}

:is(
  [data-line],
  [data-line-annotation],
  [data-merge-conflict],
  [data-merge-conflict-actions],
  [data-no-newline]
)[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--code-background) 88%,
      color-mix(in srgb, var(--code-background) 50%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--code-background) 80%,
      color-mix(in srgb, var(--code-background) 70%, var(--diffs-modified-base))
    )
  ) !important;
}

:is([data-gutter-buffer], [data-column-number])[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--code-background) 91%,
      color-mix(in srgb, var(--code-background) 35%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--code-background) 85%,
      color-mix(in srgb, var(--code-background) 60%, var(--diffs-modified-base))
    )
  ) !important;
}

[data-indicators="bars"]
  :is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line] {
  position: relative;
}

[data-indicators="bars"]
  :is([data-column-number], [data-gutter-buffer="annotation"])[data-selected-line]::before {
  position: absolute !important;
  inset-block: 0 !important;
  inset-inline-start: 0 !important;
  display: block !important;
  width: 4px !important;
  min-width: 4px !important;
  max-width: 4px !important;
  height: auto !important;
  padding: 0 !important;
  content: "" !important;
  background-color: var(--diffs-modified-base) !important;
  background-image: none !important;
}

[data-file-info] {
  background-color: var(--code-background) !important;
  border-block-color: transparent !important;
  color: var(--code-foreground) !important;
}

[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  background-color: var(--code-background) !important;
  border-bottom-color: transparent !important;
  align-items: center !important;
  font-family: var(--font-sans) !important;
  font-size: 12px !important;
  line-height: 1 !important;
  /* Collapsed items are never remeasured: the painted header must match diffHeaderHeight.
     Center controls in that height instead of adding padding to their intrinsic height. */
  height: 32px !important;
  min-height: 32px !important;
  padding-block: 0 !important;
  padding-inline: 8px 12px !important;
}

[data-diffs-header]:hover {
  /* A native scrollbar gutter cannot be painted by descendants. Use an inset edge cue instead
     of a full-width band that would look accidentally clipped at the gutter. */
  background-color: var(--code-background) !important;
  box-shadow: inset 3px 0 color-mix(in srgb, var(--code-foreground) 24%, transparent);
}

/* Hunk separators are the way to the unchanged lines between hunks. They keep the library's
   layout, with the expand button in its own cell, but sit one step off the code surface so they
   read as quiet controls; hover brings them forward. */
:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  /* Exact and margin-free: the virtualizer places rows from hunkSeparatorHeight below. */
  height: 24px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: color-mix(in srgb, var(--code-background) 97%, var(--code-foreground));
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
  font-family: var(--font-sans) !important;
  font-size: 11px !important;
  text-decoration: none !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-expand-button] {
  color: color-mix(in srgb, var(--code-foreground) 50%, var(--code-background)) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])[data-expand-index]
  :is([data-separator-content], [data-expand-button]):hover {
  color: var(--code-foreground) !important;
  background-color: color-mix(
    in srgb,
    var(--code-background) 92%,
    var(--code-foreground)
  ) !important;
}

[data-diffs-header] [data-header-content] {
  align-items: center !important;
  line-height: 1 !important;
}

/* Pierre clips file names with overflow: hidden for its start ellipsis. A 1em line box cuts off
   descenders; give the clipped names room inside the fixed-height header. */
[data-diffs-header] :is([data-title], [data-prev-name]) {
  line-height: 16px !important;
}

[data-diffs-header] [data-metadata] {
  align-items: center !important;
  line-height: 1 !important;
  font-variant-numeric: tabular-nums;
}

[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-variant-numeric: tabular-nums;
  line-height: 1 !important;
}

[data-diffs-header] [data-change-icon],
[data-diffs-header] [data-rename-icon] {
  display: block;
  flex-shrink: 0;
}

[data-title] {
  cursor: pointer;
  transition: color 120ms ease;
  font-family: var(--font-sans) !important;
}

[data-title]:hover {
  color: color-mix(in srgb, var(--code-foreground) 84%, var(--primary)) !important;
}

/* Expanding a file mounts its body all at once; easing it in matches the 200ms the app's
   collapsibles take. Appearance only: the viewer owns geometry, so height cannot animate.
   Departing content cuts, the same one-way rule the pull request chrome fold follows. */
[data-diff],
[data-file] {
  transition: opacity 200ms ease-out;
}

@starting-style {
  [data-diff],
  [data-file] {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  [data-diff],
  [data-file] {
    transition: none;
  }
}
`;

const SCREEN_READER_MAX_LINE_CHARS = 100_000;

/**
 * With an assistive app running, Chromium describes every row of a wrapped line before it paints:
 * a one-line file of 3 MB froze the window for 50 s. Such a line leaves a note on its number instead.
 */
export function useLongLineNotes(lineKinds: Readonly<Record<string, string>> = {}) {
  const gt = useGT();
  const note = gt("This line is too long for screen readers. Disable line wrapping to read it.");
  return (container: HTMLElement) => {
    const pre = container.shadowRoot?.querySelector("pre");
    const wraps = pre?.dataset.overflow === "wrap";
    for (const line of pre?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
      const tooLong = wraps && (line.textContent?.length ?? 0) > SCREEN_READER_MAX_LINE_CHARS;
      // Rows are reused, so a line that is short again, or no longer wrapped, is given back.
      if (!tooLong && line.ariaHidden === null) continue;
      const hidden = tooLong ? "true" : null;
      if (line.ariaHidden !== hidden) line.ariaHidden = hidden;
      const kind = lineKinds[line.dataset.lineType ?? ""];
      const label = tooLong ? (kind ? `${kind}. ${note}` : note) : null;
      const number = line.parentElement?.previousElementSibling?.querySelector(
        `[data-line-index="${line.dataset.lineIndex}"]`,
      );
      if (!number || number.ariaLabel === label) continue;
      number.role = tooLong ? "note" : null;
      number.ariaLabel = label;
    }
  };
}

export type StyledDiffCodeViewOptions<LAnnotation> = Omit<
  NonNullable<CodeViewProps<LAnnotation, undefined>["options"]>,
  "unsafeCSS" | "itemMetrics" | "layout"
>;

type StyledDiffCodeViewProps<LAnnotation> = (
  | Omit<ControlledCodeViewProps<LAnnotation, undefined>, "options">
  | Omit<UncontrolledCodeViewProps<LAnnotation, undefined>, "options">
) & {
  readonly options?: StyledDiffCodeViewOptions<LAnnotation>;
  readonly viewerRef?: Ref<CodeViewHandle<LAnnotation, undefined>>;
  readonly unsafeCSSExtra?: string;
};

export function StyledDiffCodeView<LAnnotation = undefined>({
  options,
  viewerRef,
  className,
  unsafeCSSExtra,
  ...props
}: StyledDiffCodeViewProps<LAnnotation>) {
  const gt = useGT();
  const removed = gt("Removed", { $context: "diff line, read by screen readers" });
  const added = gt("Added", { $context: "diff line, read by screen readers" });
  const noteLongLines = useLongLineNotes({ "change-deletion": removed, "change-addition": added });
  // The change bars are colour alone; this names each changed line for screen readers.
  const lineKindCss = `[data-indicators="bars"] [data-line][data-line-type="change-deletion"]::before {
  content: "" / ${JSON.stringify(removed)};
}
[data-indicators="bars"] [data-line][data-line-type="change-addition"]::before {
  content: "" / ${JSON.stringify(added)};
}`;
  const [selection] = useState(() => new DiffTextSelection<LAnnotation>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the document listeners a press added
  useEffect(() => () => selection.stop(), [selection]);
  return (
    <div
      className="contents"
      onKeyDown={(event) => {
        if (!isScopedSelectAllEvent(event) || isEditableOrSearchTarget(event.nativeEvent)) return;
        if (selection.selectAll(event.currentTarget)) event.preventDefault();
      }}
      onPointerDown={(event) => selection.press(event.currentTarget, event.nativeEvent)}
    >
      <DiffWorkerPoolProvider>
        <CodeView<LAnnotation>
          {...props}
          {...(viewerRef ? { ref: viewerRef } : {})}
          className={
            className
              ? `diff-render-surface [--code-background:var(--background)] outline-none ${className}`
              : "diff-render-surface [--code-background:var(--background)] outline-none"
          }
          options={{
            ...options,
            onPostRender: (node, instance, phase, complete) => {
              restoreCrossDocumentPierreCoreCss(node, phase);
              noteLongLines(node);
              if ("fileDiff" in instance) selection.onPostRender(node, instance, phase);
              const postRender = options?.onPostRender as
                | ((
                    target: HTMLElement,
                    rendered: typeof instance,
                    currentPhase: typeof phase,
                    done: typeof complete,
                  ) => void)
                | undefined;
              postRender?.(node, instance, phase, complete);
            },
            unsafeCSS: unsafeCSSExtra
              ? `${DIFF_VIEW_UNSAFE_CSS}\n${lineKindCss}\n${unsafeCSSExtra}`
              : `${DIFF_VIEW_UNSAFE_CSS}\n${lineKindCss}`,
            itemMetrics: {
              diffHeaderHeight: 32,
              hunkSeparatorHeight: 24,
              // Zero both spacing and paddingTop; Pierre's expanded-file fallback otherwise adds an 8px header
              // gap.
              spacing: 0,
              paddingTop: 0,
              // Include Pierre's 8px --diffs-gap-fallback in metrics or each expanded file loses a scrollable
              // row.
              paddingBottom: 8,
            },
            layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
          }}
        />
      </DiffWorkerPoolProvider>
    </div>
  );
}
