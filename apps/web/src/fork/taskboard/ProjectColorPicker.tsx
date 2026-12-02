import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { cn } from "../../lib/utils";
import {
  PROJECT_COLOR_VAR_CLASS,
  PROJECT_PALETTE,
  projectColorStyle,
  type ProjectColorSlot,
} from "./taskboardColors";

const VIEWPORT_MARGIN = 8;
const SWATCH_SLOTS: ReadonlyArray<ProjectColorSlot> = [null, ...PROJECT_PALETTE.keys()];

function swatchLabel(slot: ProjectColorSlot): string {
  return slot === null ? "gray" : PROJECT_PALETTE[slot]!.id.replace("-", " ");
}

/**
 * A text-free 3×3 swatch grid opened at a pointer position: neutral gray first, then the palette.
 * It closes on a pick, a pointer press outside it, Escape, or any scroll.
 */
export function ProjectColorPicker(props: {
  readonly project: string;
  readonly x: number;
  readonly y: number;
  readonly activeSlot: ProjectColorSlot;
  readonly container?: HTMLElement | null;
  readonly onPick: (slot: ProjectColorSlot) => void;
  readonly onDismiss: (reason: "escape" | "outside") => void;
}) {
  const { project, x, y, activeSlot, container, onPick, onDismiss } = props;
  const popoverRef = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent((reason: "escape" | "outside") => onDismiss(reason));
  const portalTarget = container ?? document.body;
  const nestedInDialogPortal = portalTarget !== document.body;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clamps the popover node inside the viewport before paint, once its size is known
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const rect = popover.getBoundingClientRect();
    const maxLeft = window.innerWidth - rect.width - VIEWPORT_MARGIN;
    const maxTop = window.innerHeight - rect.height - VIEWPORT_MARGIN;
    popover.style.left = `${Math.round(Math.max(VIEWPORT_MARGIN, Math.min(x, maxLeft)))}px`;
    popover.style.top = `${Math.round(Math.max(VIEWPORT_MARGIN, Math.min(y, maxTop)))}px`;
    popover
      .querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
      ?.focus({ preventScroll: true });
  }, [x, y]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for outside presses, Escape, and scrolls while open
  useEffect(() => {
    const popover = popoverRef.current;
    if (popover === null) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !popover.contains(event.target)) dismiss("outside");
    };
    // Capture on document runs before React's root listeners, so Escape closes only the picker.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      dismiss("escape");
    };
    const handleViewportChange = () => dismiss("outside");
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
    };
  }, []);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Color for ${project}`}
      data-slot="taskboard-color-picker"
      data-base-ui-portal={nestedInDialogPortal ? "" : undefined}
      style={{ left: x, top: y }}
      className="fixed z-[150] grid grid-cols-3 gap-1.5 rounded-lg border bg-popover p-2 shadow-lg/10 transition-[opacity,scale] duration-120 ease-out starting:scale-95 starting:opacity-0 motion-reduce:transition-none"
    >
      {SWATCH_SLOTS.map((slot) => {
        const active = slot === activeSlot;
        return (
          <button
            key={slot ?? "gray"}
            type="button"
            aria-label={swatchLabel(slot)}
            aria-pressed={active}
            onClick={() => onPick(slot)}
            style={projectColorStyle(slot)}
            className={cn(
              "size-5 cursor-pointer rounded-full bg-(--tb-proj) transition-[box-shadow,scale] duration-100 hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset motion-reduce:transition-none",
              PROJECT_COLOR_VAR_CLASS,
              active && "ring-2 ring-foreground/55 ring-offset-2 ring-offset-popover",
            )}
          />
        );
      })}
    </div>,
    portalTarget,
  );
}
