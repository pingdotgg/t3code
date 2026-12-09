import { useRef, useState } from "react";
import { observeResize } from "../../lib/observeResize";

interface CachedComposerMetrics {
  expandedWidth: number;
  lineHeight: number;
  editorWidth: number;
}

function readComposerMetrics(body: HTMLElement, editor: HTMLElement): CachedComposerMetrics | null {
  const editorWidth = editor.clientWidth;
  if (editorWidth === 0) return null;
  const bodyStyle = getComputedStyle(body);
  const expandedWidth =
    body.clientWidth -
    Number.parseFloat(bodyStyle.paddingLeft) -
    Number.parseFloat(bodyStyle.paddingRight);
  const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return null;
  return { expandedWidth, lineHeight, editorWidth };
}

function measureComposerMultilinePrompt(
  editor: HTMLElement,
  metrics: CachedComposerMetrics,
): boolean | null {
  if (metrics.editorWidth === 0) return null;
  const text = editor.textContent ?? "";
  if (text.length === 0) return false;

  // Fast-path single-line short prompts without creating a Range or forcing getComputedStyle.
  if (!text.includes("\n") && editor.childElementCount === 1) {
    const firstBlock = editor.firstElementChild;
    if (
      firstBlock instanceof HTMLElement &&
      firstBlock.scrollHeight <= metrics.lineHeight + 1 &&
      editor.scrollWidth <= metrics.expandedWidth + 1
    ) {
      return false;
    }
  }

  const range = document.createRange();
  range.selectNodeContents(editor);
  const bounds = range.getBoundingClientRect();

  // Measure against expanded width to prevent inline actions oscillating collapse.
  return bounds.height > metrics.lineHeight + 1 || bounds.width > metrics.expandedWidth + 1;
}

/** Whether the prompt wraps, and the ref callback that measures it on the composer body. */
export function useComposerMultilinePrompt(
  enabled = true,
): readonly [boolean, (body: HTMLElement | null) => (() => void) | undefined] {
  const [isMultiline, setIsMultiline] = useState(false);
  const measuredMultiline = useRef(false);
  const observeBody = (body: HTMLElement | null) => {
    if (!body || !enabled) return;
    // Measuring reads layout, so one measurement per frame runs after all of the frame's DOM
    // writes instead of forcing a layout after each mutation.
    let frame: number | null = null;
    let editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    let cachedMetrics: CachedComposerMetrics | null = null;
    let metricsDirty = true;

    const measure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!editor || !editor.isConnected) {
          editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
          metricsDirty = true;
        }
        if (!editor) return;
        const text = editor.textContent ?? "";
        if (text.length === 0) {
          if (measuredMultiline.current) {
            measuredMultiline.current = false;
            setIsMultiline(false);
          }
          return;
        }
        if (metricsDirty || cachedMetrics === null) {
          cachedMetrics = readComposerMetrics(body, editor);
          metricsDirty = false;
        }
        if (cachedMetrics === null) return;
        const next = measureComposerMultilinePrompt(editor, cachedMetrics);
        if (next === null || next === measuredMultiline.current) return;
        measuredMultiline.current = next;
        setIsMultiline(next);
      });
    };
    const onResize = () => {
      metricsDirty = true;
      measure();
    };
    measure();
    const stopObserving = observeResize(editor ? [body, editor] : body, onResize, {
      flush: false,
    });
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(body, { childList: true, characterData: true, subtree: true });
    document.fonts?.addEventListener("loadingdone", onResize);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      stopObserving();
      mutationObserver.disconnect();
      document.fonts?.removeEventListener("loadingdone", onResize);
    };
  };
  return [enabled ? isMultiline : false, observeBody] as const;
}
