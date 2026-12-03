import * as Schema from "effect/Schema";
import {
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { getLocalStorageItem, setLocalStorageItem } from "../../../hooks/useLocalStorage";
import { useResizeDrag } from "../../../hooks/useResizeDrag";
import { observeResize } from "../../../lib/observeResize";
import { cn } from "../../../lib/utils";
import {
  clampDividerPosition,
  resolveVisibleSplitWidths,
  splitPaneStorageKey,
  toggleSplitCollapse,
  type SplitCollapsedSide,
  type SplitPaneSide,
  type SplitWidths,
} from "./rightPanelSplit.logic";

const WIDTH_SCHEMA = Schema.Finite;
const KEYBOARD_STEP = 16;
const KEYBOARD_LARGE_STEP = 64;

export interface RightPanelSplitViewProps {
  /** Thread-scoped base key; per-pane keys are derived as `<base>:left` / `<base>:right`. */
  readonly storageKey: string;
  /** The two independent surfaces. Each is rendered in its own sized, scrolling frame. */
  readonly left: ReactNode;
  readonly right: ReactNode;
  readonly leftLabel?: string | undefined;
  readonly rightLabel?: string | undefined;
  readonly defaultLeftWidth?: number | undefined;
  readonly defaultRightWidth?: number | undefined;
  readonly minPaneWidth?: number | undefined;
  readonly dividerWidth?: number | undefined;
  readonly collapsedRailWidth?: number | undefined;
  /** Controlled collapse state. Omit to let the component own it. */
  readonly collapsed?: SplitCollapsedSide | undefined;
  readonly defaultCollapsed?: SplitCollapsedSide | undefined;
  readonly onCollapsedChange?: ((side: SplitCollapsedSide) => void) | undefined;
  readonly onWidthsChange?: ((widths: SplitWidths) => void) | undefined;
  readonly className?: string | undefined;
}

interface SavedWidths extends SplitWidths {
  readonly storageKey: string;
}

function readWidths(
  storageKey: string,
  defaultLeftWidth: number,
  defaultRightWidth: number,
): SavedWidths {
  const read = (side: SplitPaneSide, fallback: number): number => {
    try {
      return getLocalStorageItem(splitPaneStorageKey(storageKey, side), WIDTH_SCHEMA) ?? fallback;
    } catch (error) {
      console.error("Could not read split pane width.", error);
      return fallback;
    }
  };
  return {
    storageKey,
    left: read("left", defaultLeftWidth),
    right: read("right", defaultRightWidth),
  };
}

function SplitPaneFrame(props: {
  readonly side: SplitPaneSide;
  readonly label: string;
  readonly width: number;
  readonly collapsed: boolean;
  readonly children: ReactNode;
  readonly onToggleCollapse: () => void;
}) {
  const CollapseIcon =
    props.side === "left"
      ? props.collapsed
        ? PanelLeftOpen
        : PanelLeftClose
      : props.collapsed
        ? PanelRightOpen
        : PanelRightClose;
  const action = props.collapsed ? `Expand ${props.label}` : `Collapse ${props.label}`;
  return (
    <section
      aria-label={props.label}
      data-split-pane={props.side}
      data-collapsed={props.collapsed || undefined}
      style={{ width: props.width, flex: "0 0 auto" }}
      className="flex min-h-0 shrink-0 flex-col overflow-hidden"
    >
      <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-b px-1">
        {props.collapsed ? null : (
          <span className="min-w-0 truncate text-muted-foreground text-xs">{props.label}</span>
        )}
        <button
          type="button"
          aria-label={action}
          title={action}
          onClick={props.onToggleCollapse}
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <CollapseIcon className="size-3.5" />
        </button>
      </div>
      {props.collapsed ? null : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{props.children}</div>
      )}
    </section>
  );
}

/**
 * Phase-1 E6 layout: two right-panel surfaces side by side in the same window.
 * Each pane owns a persisted width; the divider moves pixels between them and a
 * per-pane control collapses one surface to a rail so the other can use the row.
 */
export function RightPanelSplitView(props: RightPanelSplitViewProps) {
  const {
    storageKey,
    leftLabel = "Left surface",
    rightLabel = "Right surface",
    defaultLeftWidth = 360,
    defaultRightWidth = 360,
    minPaneWidth = 240,
    dividerWidth = 6,
    collapsedRailWidth = 32,
    collapsed,
    defaultCollapsed = null,
    onCollapsedChange,
    onWidthsChange,
    className,
  } = props;

  const [widths, setWidths] = useState(() =>
    readWidths(storageKey, defaultLeftWidth, defaultRightWidth),
  );
  if (widths.storageKey !== storageKey) {
    setWidths(readWidths(storageKey, defaultLeftWidth, defaultRightWidth));
  }
  const [internalCollapsed, setInternalCollapsed] = useState<SplitCollapsedSide>(defaultCollapsed);
  const collapsedSide = collapsed !== undefined ? collapsed : internalCollapsed;

  const rootRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(
    defaultLeftWidth + defaultRightWidth + dividerWidth,
  );
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => setContainerWidth(root.clientWidth);
    measure();
    return observeResize(root, measure);
  }, []);

  const visible = resolveVisibleSplitWidths({
    left: widths.left,
    right: widths.right,
    containerWidth,
    dividerWidth,
    minPaneWidth,
    defaultLeftWidth,
    defaultRightWidth,
    collapsed: collapsedSide,
    collapsedRailWidth,
  });
  const movableTotal = visible.left + visible.right;

  const commitWidths = useCallback(
    (next: SplitWidths, key: string) => {
      setWidths({ storageKey: key, ...next });
      for (const side of ["left", "right"] as const) {
        try {
          setLocalStorageItem(splitPaneStorageKey(key, side), next[side], WIDTH_SCHEMA);
        } catch (error) {
          console.error("Could not persist split pane width.", error);
        }
      }
      onWidthsChange?.(next);
    },
    [onWidthsChange],
  );

  const drag = useResizeDrag<HTMLDivElement>(() => {
    if (collapsedSide !== null || movableTotal < minPaneWidth * 2) return null;
    const startKey = storageKey;
    const start = clampDividerPosition(visible.left, movableTotal, minPaneWidth);
    return {
      width: start.left,
      edge: "right",
      bounds: { min: minPaneWidth, max: movableTotal - minPaneWidth },
      resize: (nextLeft) => {
        const next = clampDividerPosition(nextLeft, movableTotal, minPaneWidth);
        setWidths({ storageKey: startKey, ...next });
        return next.left;
      },
      finish: (finalLeft, moved) => {
        if (moved) commitWidths(clampDividerPosition(finalLeft, movableTotal, minPaneWidth), startKey);
      },
      cleanup: (committed) => {
        if (!committed) setWidths({ storageKey: startKey, ...start });
      },
    };
  });

  const onDividerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (collapsedSide !== null || movableTotal < minPaneWidth * 2) return;
    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let target: number | null = null;
    if (event.key === "ArrowLeft") target = visible.left - step;
    else if (event.key === "ArrowRight") target = visible.left + step;
    else if (event.key === "Home") target = minPaneWidth;
    else if (event.key === "End") target = movableTotal - minPaneWidth;
    if (target === null) return;
    event.preventDefault();
    commitWidths(clampDividerPosition(target, movableTotal, minPaneWidth), storageKey);
  };

  const toggleCollapse = (side: SplitPaneSide) => {
    const next = toggleSplitCollapse(collapsedSide, side);
    if (collapsed === undefined) setInternalCollapsed(next);
    onCollapsedChange?.(next);
  };

  const {
    ref: dividerRef,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
  } = drag;

  return (
    <div
      ref={rootRef}
      data-right-panel-split
      className={cn("flex h-full min-h-0 w-full overflow-hidden", className)}
    >
      <SplitPaneFrame
        side="left"
        label={leftLabel}
        width={visible.left}
        collapsed={collapsedSide === "left"}
        onToggleCollapse={() => toggleCollapse("left")}
      >
        {props.left}
      </SplitPaneFrame>
      {collapsedSide === null ? (
        <div
          ref={dividerRef}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize split surfaces"
          aria-valuemin={minPaneWidth}
          aria-valuemax={movableTotal - minPaneWidth}
          aria-valuenow={visible.left}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onLostPointerCapture}
          onKeyDown={onDividerKeyDown}
          onDoubleClick={() =>
            commitWidths(
              { left: defaultLeftWidth, right: defaultRightWidth },
              storageKey,
            )
          }
          className="group relative flex shrink-0 cursor-col-resize items-center justify-center bg-border/60 outline-none hover:bg-border focus-visible:bg-border"
          style={{ width: dividerWidth }}
        >
          <span
            aria-hidden
            className="h-8 w-0.5 rounded-full bg-muted-foreground/50 group-hover:bg-foreground/70 group-focus-visible:bg-foreground/70"
          />
        </div>
      ) : null}
      <SplitPaneFrame
        side="right"
        label={rightLabel}
        width={visible.right}
        collapsed={collapsedSide === "right"}
        onToggleCollapse={() => toggleCollapse("right")}
      >
        {props.right}
      </SplitPaneFrame>
    </div>
  );
}
