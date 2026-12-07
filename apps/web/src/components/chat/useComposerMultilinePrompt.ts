import { useRef, useState } from "react";
import { observeResize } from "../../lib/observeResize";

const EXPAND_PROMPT_LINE_THRESHOLD = 3.5;

interface ComposerPromptLayoutState {
  readonly isMultiline: boolean;
  readonly isExpandable: boolean;
}

function measureComposerMultilinePrompt(body: HTMLElement): ComposerPromptLayoutState | null {
  const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  if (!editor || editor.clientWidth === 0) return null;

  const bodyStyle = getComputedStyle(body);
  const expandedWidth =
    body.clientWidth -
    Number.parseFloat(bodyStyle.paddingLeft) -
    Number.parseFloat(bodyStyle.paddingRight);
  const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
  const range = document.createRange();
  range.selectNodeContents(editor);
  const bounds = range.getBoundingClientRect();

  // Measure against expanded width to prevent inline actions oscillating collapse.
  return {
    isMultiline: bounds.height > lineHeight + 1 || bounds.width > expandedWidth + 1,
    isExpandable: bounds.height > lineHeight * EXPAND_PROMPT_LINE_THRESHOLD + 1,
  };
}

/** Whether the prompt wraps or fills enough lines to expand, and the ref callback that measures it. */
export function useComposerMultilinePrompt(): readonly [
  boolean,
  boolean,
  (body: HTMLElement | null) => (() => void) | undefined,
] {
  const [layout, setLayout] = useState<ComposerPromptLayoutState>({
    isMultiline: false,
    isExpandable: false,
  });
  const measured = useRef<ComposerPromptLayoutState>({
    isMultiline: false,
    isExpandable: false,
  });
  const observeBody = (body: HTMLElement | null) => {
    if (!body) return;
    // Measuring reads layout, so one measurement per frame runs after all of the frame's DOM
    // writes instead of forcing a layout after each mutation.
    let frame: number | null = null;
    const measure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const next = measureComposerMultilinePrompt(body);
        if (
          next === null ||
          (next.isMultiline === measured.current.isMultiline &&
            next.isExpandable === measured.current.isExpandable)
        ) {
          return;
        }
        measured.current = next;
        setLayout(next);
      });
    };
    measure();
    const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    const stopObserving = observeResize(editor ? [body, editor] : body, measure);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(body, { childList: true, characterData: true, subtree: true });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      stopObserving();
      mutationObserver.disconnect();
    };
  };
  return [layout.isMultiline, layout.isExpandable, observeBody] as const;
}
