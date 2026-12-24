/* oxlint-disable eslint/no-restricted-imports -- This is the single styled adapter around Pierre's raw viewer. */
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewProps,
  type ControlledCodeViewProps,
  type UncontrolledCodeViewProps,
} from "@pierre/diffs/react";
/* oxlint-enable eslint/no-restricted-imports */
import { useGT } from "gt-react";
import { type Ref, useEffect, useRef, useState } from "react";

import diffThemeCss from "~/lib/diffTheme.css?inline";
import diffLineLabelsCss from "./diffLineLabels.css?inline";
import { DiffTextSelection } from "./diffTextSelection";
import styledDiffCodeViewCss from "./styledDiffCodeView.css?inline";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { isScopedSelectAllEvent } from "../files/fileSurfaceChrome";
import { isEditableOrSearchTarget } from "../files/sourceSelection";

export const DIFF_VIEW_UNSAFE_CSS = diffThemeCss + "\n" + styledDiffCodeViewCss;

const codeViewCss = DIFF_VIEW_UNSAFE_CSS + "\n" + diffLineLabelsCss;

const SCREEN_READER_MAX_LINE_CHARS = 100_000;

/**
 * With an assistive app running, Chromium describes every row of a wrapped line before it paints:
 * a one-line file of 3 MB froze the window for 50 s. Such a line leaves a note on its number instead.
 */
export function useLongLineNotes(lineKinds: Readonly<Record<string, string>> = {}) {
  const gt = useGT();
  const note = gt`This line is too long for screen readers. Disable line wrapping to read it.`;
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
  const removed = gt({ context: "diff line, read by screen readers" })`Removed`;
  const added = gt({ context: "diff line, read by screen readers" })`Added`;
  const noteLongLines = useLongLineNotes({ "change-deletion": removed, "change-addition": added });
  // Typed once for files and once for diffs, and a wrapper is called with either.
  const onPostRender = options?.onPostRender as ((...args: unknown[]) => unknown) | undefined;
  const viewer = useRef<HTMLDivElement>(null);
  const [selection] = useState(() => new DiffTextSelection<LAnnotation>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the document's selection, which only it reports
  useEffect(() => {
    const element = viewer.current;
    if (!element) return;
    const sync = () => selection.sync(element);
    const press = (event: PointerEvent) => selection.press(element, event);
    const copy = (event: ClipboardEvent) => selection.copy(element, event);
    // A drag that autoscrolls is usually released outside the viewer.
    const release = () => selection.release(element);
    // The viewer's own document: a thread pop-out is another one.
    const doc = element.ownerDocument;
    const view = doc.defaultView ?? window;
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("copy", copy);
    view.addEventListener("pointerdown", press, true);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    return () => {
      doc.removeEventListener("selectionchange", sync);
      doc.removeEventListener("copy", copy);
      view.removeEventListener("pointerdown", press, true);
      view.removeEventListener("pointerup", release, true);
      view.removeEventListener("pointercancel", release, true);
    };
  }, [selection]);
  return (
    <div
      ref={viewer}
      className="contents"
      onKeyDown={(event) => {
        if (!isScopedSelectAllEvent(event) || isEditableOrSearchTarget(event.nativeEvent)) return;
        if (selection.selectAll(event.currentTarget)) event.preventDefault();
      }}
      // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
      onScrollCapture={(event) => selection.sync(event.currentTarget)}
    >
      <DiffWorkerPoolProvider>
        <CodeView<LAnnotation>
          {...props}
          style={{
            ...props.style,
            ["--diff-removed-label" as string]: JSON.stringify(removed),
            ["--diff-added-label" as string]: JSON.stringify(added),
          }}
          {...(viewerRef ? { ref: viewerRef } : {})}
          className={
            className
              ? `diff-render-surface [--code-background:var(--background)] outline-none ${className}`
              : "diff-render-surface [--code-background:var(--background)] outline-none"
          }
          options={{
            ...options,
            onPostRender: (container, instance, phase) => {
              noteLongLines(container);
              if ("fileDiff" in instance) selection.onPostRender(container, instance, phase);
              return onPostRender?.(container, instance, phase);
            },
            unsafeCSS: unsafeCSSExtra ? codeViewCss + "\n" + unsafeCSSExtra : codeViewCss,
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
