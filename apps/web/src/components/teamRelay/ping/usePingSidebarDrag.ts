import { useEffect, useRef, useState, type PointerEvent } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

const ACTIVATION_DISTANCE_PX = 6;
const SCROLL_EDGE_PX = 40;
const SCROLL_STEP_PX = 8;

/** Where a dragged conversation would land. */
export interface PingSidebarDrop {
  readonly section: string;
  /** The conversation it goes above, null for the section's end, absent for anywhere in it. */
  readonly above?: string | null;
}

/** The place under the pointer, from the attributes the list puts on its sections and rows. */
function dropAt(doc: Document, x: number, y: number): PingSidebarDrop | null {
  const target = doc.elementFromPoint(x, y);
  const sectionNode = target?.closest<HTMLElement>("[data-ping-section]");
  const section = sectionNode?.dataset.pingSection;
  if (!sectionNode || section === undefined) return null;
  const row = target
    ?.closest<HTMLElement>("li")
    ?.querySelector<HTMLElement>("[data-conversation-key]");
  if (!row) return { section };
  const { top, height } = row.getBoundingClientRect();
  if (y < top + height / 2) return { section, above: row.dataset.conversationKey ?? null };
  const rows = [...sectionNode.querySelectorAll<HTMLElement>("[data-conversation-key]")];
  return { section, above: rows[rows.indexOf(row) + 1]?.dataset.conversationKey ?? null };
}

function scrollParent(node: HTMLElement | null): HTMLElement | null {
  for (let parent = node?.parentElement ?? null; parent; parent = parent.parentElement)
    if (
      parent.scrollHeight > parent.clientHeight &&
      /auto|scroll/.test(getComputedStyle(parent).overflowY)
    )
      return parent;
  return null;
}

/**
 * Dragging a conversation with a mouse or pen into another section or place. It runs beside the
 * row's split drag, which only takes over once the pointer leaves the sidebar. Touch keeps
 * scrolling the list; it and the keyboard move conversations from their menu.
 */
export function usePingSidebarDrag({
  canDrop,
  onDrop,
}: {
  readonly canDrop: (key: string, drop: PingSidebarDrop) => boolean;
  readonly onDrop: (key: string, drop: PingSidebarDrop) => void;
}) {
  const [drag, setDrag] = useState<{ key: string; drop: PingSidebarDrop | null } | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const allowed = useStableCallback(canDrop);
  const commit = useStableCallback(onDrop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a drag listens on the document, which outlives the list
  useEffect(() => () => stop.current?.(), []);

  const start = (key: string, event: globalThis.PointerEvent, row: HTMLElement) => {
    const doc = row.ownerDocument;
    const { pointerId, clientX: startX, clientY: startY } = event;
    const scroller = scrollParent(row);
    let dragging = false;
    let drop: PingSidebarDrop | null = null;
    let point = { x: startX, y: startY };
    let frame = 0;

    const update = () => {
      const found = dropAt(doc, point.x, point.y);
      const next = found && allowed(key, found) ? found : null;
      if (next?.section === drop?.section && next?.above === drop?.above) return;
      drop = next;
      setDrag({ key, drop });
    };
    // Only while the pointer rests at an edge of the list, so nothing runs otherwise.
    const scroll = () => {
      frame = 0;
      const bounds = scroller?.getBoundingClientRect();
      if (!scroller || !bounds || point.x < bounds.left || point.x > bounds.right) return;
      const step =
        point.y < bounds.top + SCROLL_EDGE_PX
          ? -SCROLL_STEP_PX
          : point.y > bounds.bottom - SCROLL_EDGE_PX
            ? SCROLL_STEP_PX
            : 0;
      const before = scroller.scrollTop;
      scroller.scrollTop += step;
      if (scroller.scrollTop === before) return;
      update();
      frame = requestAnimationFrame(scroll);
    };
    const swallowClick = (click: Event) => {
      click.preventDefault();
      click.stopPropagation();
      settle();
    };
    const settle = () => {
      doc.removeEventListener("click", swallowClick, true);
      doc.removeEventListener("pointerdown", settle, true);
    };
    const end = () => {
      stop.current = null;
      cancelAnimationFrame(frame);
      doc.removeEventListener("pointermove", move, true);
      doc.removeEventListener("pointerup", up, true);
      doc.removeEventListener("pointercancel", end, true);
      doc.removeEventListener("keydown", cancel, true);
      doc.defaultView?.removeEventListener("blur", end);
      if (!dragging) return;
      setDrag(null);
      // The row is a link: letting go over it must not open it.
      doc.addEventListener("click", swallowClick, true);
      doc.addEventListener("pointerdown", settle, true);
    };
    const move = (moved: globalThis.PointerEvent) => {
      if (moved.pointerId !== pointerId) return;
      if ((moved.buttons & 1) === 0) {
        end();
        return;
      }
      point = { x: moved.clientX, y: moved.clientY };
      if (!dragging && Math.hypot(point.x - startX, point.y - startY) <= ACTIVATION_DISTANCE_PX)
        return;
      if (!dragging) {
        dragging = true;
        setDrag({ key, drop: null });
      }
      if (moved.cancelable) moved.preventDefault();
      update();
      frame ||= requestAnimationFrame(scroll);
    };
    const up = (released: globalThis.PointerEvent) => {
      if (released.pointerId !== pointerId) return;
      const landed = dragging ? drop : null;
      end();
      if (landed) commit(key, landed);
    };
    const cancel = (pressed: KeyboardEvent) => {
      if (pressed.key !== "Escape") return;
      if (dragging) pressed.preventDefault();
      end();
    };
    stop.current?.();
    stop.current = end;
    doc.addEventListener("pointermove", move, { passive: false, capture: true });
    doc.addEventListener("pointerup", up, true);
    doc.addEventListener("pointercancel", end, true);
    doc.addEventListener("keydown", cancel, true);
    doc.defaultView?.addEventListener("blur", end);
  };

  return {
    drag,
    onPointerDown: (key: string, event: PointerEvent<HTMLElement>) => {
      if (
        event.pointerType === "touch" ||
        !event.isPrimary ||
        event.button !== 0 ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      )
        return;
      start(key, event.nativeEvent, event.currentTarget);
    },
  };
}
