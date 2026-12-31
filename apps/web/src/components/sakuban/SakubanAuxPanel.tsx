import { useGT } from "gt-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";

import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { useCloseOnBack } from "~/components/ui/open-popups";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth";
import { observeResize } from "~/lib/observeResize";

const DEFAULT_WIDTH = 480;
const DEFAULT_MIN_WIDTH = 320;
const DEFAULT_MAX_WIDTH = 640;
const CONTENT_MIN_WIDTH = 420;

export interface SakubanAuxPanelProps {
  readonly ariaLabel: string;
  readonly panelKey: string;
  readonly onClose?: () => void;
  readonly defaultWidth?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly storageKey?: string;
  readonly children: ReactNode;
}

export function SakubanAuxPanel({
  ariaLabel,
  panelKey,
  onClose,
  defaultWidth = DEFAULT_WIDTH,
  minWidth = DEFAULT_MIN_WIDTH,
  maxWidth = DEFAULT_MAX_WIDTH,
  storageKey = "t3code.sakubanAuxPanelWidth",
  children,
}: SakubanAuxPanelProps) {
  const gt = useGT();
  const panelRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [effectiveMaxWidth, setEffectiveMaxWidth] = useState(maxWidth);
  const [responsiveDefaultWidth, setResponsiveDefaultWidth] = useState(defaultWidth);
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey,
    defaultWidth: responsiveDefaultWidth,
    minWidth,
    maxWidth: effectiveMaxWidth,
    edge: "left",
  });

  useCloseOnBack(Boolean(onClose), () => onClose?.());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus into panel content on open or view switch if a child did not take focus
  useEffect(() => {
    const root = panelRef.current;
    const content = contentRef.current;
    if (!panelKey || !root || !content) return;
    if (!content.contains(root.ownerDocument.activeElement)) {
      const target =
        content.querySelector<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
        ) ?? root;
      target.focus({ preventScroll: true });
    }
  }, [panelKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores focus to the trigger or Sakuban canvas when the auxiliary panel closes
  useEffect(() => {
    const doc = panelRef.current?.ownerDocument ?? document;
    return () => {
      const active = doc.activeElement;
      if (active !== null && active !== doc.body) return;
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected && previous.closest("[inert]") === null) {
        previous.focus({ preventScroll: true });
        return;
      }
      doc
        .querySelector<HTMLElement>('[data-sakuban="canvas-frame"], [data-sakuban="document"]')
        ?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <aside
      ref={(host) => {
        panelRef.current = host;
        if (host && previousFocusRef.current === null) {
          const active = host.ownerDocument.activeElement;
          if (
            active instanceof HTMLElement &&
            active !== host.ownerDocument.body &&
            !host.contains(active)
          ) {
            previousFocusRef.current = active;
          }
        }
        const row = host?.parentElement;
        if (!row) return;
        const measure = () => {
          const availableWidth = Math.max(minWidth, row.clientWidth - CONTENT_MIN_WIDTH);
          const nextMax = Math.max(minWidth, Math.min(maxWidth, availableWidth));
          const nextDefault = Math.max(minWidth, Math.min(defaultWidth, nextMax));
          setEffectiveMaxWidth(nextMax);
          setResponsiveDefaultWidth(nextDefault);
        };
        measure();
        return observeResize(row, measure);
      }}
      tabIndex={-1}
      data-sakuban="aux-panel"
      aria-label={ariaLabel}
      className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-border/60 bg-background focus:outline-none max-lg:absolute max-lg:inset-0 max-lg:z-50 max-lg:w-full! max-lg:border-l-0"
      style={
        {
          [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
          width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
        } as CSSProperties
      }
    >
      <RightPanelResizeHandle
        side="left"
        className="max-lg:hidden"
        handlers={handlers}
        label={gt`Resize panel`}
        tabIndex={0}
        aria-valuenow={width}
        aria-valuemin={minWidth}
        aria-valuemax={effectiveMaxWidth}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          let nextWidth: number;
          switch (event.key) {
            case "ArrowLeft":
              nextWidth = width + 16;
              break;
            case "ArrowRight":
              nextWidth = width - 16;
              break;
            case "Home":
              nextWidth = minWidth;
              break;
            case "End":
              nextWidth = effectiveMaxWidth;
              break;
            default:
              return;
          }
          event.preventDefault();
          event.stopPropagation();
          setWidth(nextWidth);
        }}
      />
      <div ref={contentRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {children}
      </div>
    </aside>
  );
}
