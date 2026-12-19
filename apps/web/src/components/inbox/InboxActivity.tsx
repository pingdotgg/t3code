import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isTerminalFocused } from "~/lib/terminalFocus";
import {
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
  TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR,
} from "../chat/composerFocusRedirect";
import { holdLinkedNodeInView } from "../pullRequest/holdLinkedNodeInView";
import type { useInboxActivity } from "./useInbox";

export function newActivityFilter(activity: NonNullable<ReturnType<typeof useInboxActivity>>) {
  const viewer = activity.viewer.toLowerCase();
  const after = activity.doneAt === undefined ? -Infinity : Date.parse(activity.doneAt);
  return (at: string, author: string | undefined) =>
    author?.toLowerCase() !== viewer && Date.parse(at) > after;
}

export function InboxActivityDot({ id }: { id?: string }) {
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`New activity`}
      data-inbox-activity={id}
      tabIndex={id === undefined ? undefined : -1}
      className="inline-block size-2 shrink-0 rounded-full bg-info focus:scale-150 focus:ring-1 focus:ring-inset focus:ring-foreground focus:outline-none"
    />
  );
}

export function useInboxNavigation(
  targets: ReadonlyMap<string, number>,
  scroller: () => HTMLElement | null | undefined,
  scrollToRow?: (index: number) => Promise<void> | void,
) {
  const [jump, setJump] = useState<{ id: string; row: number; count: number } | null>(null);
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    if (
      (key !== "n" && key !== "p") ||
      event.defaultPrevented ||
      event.isComposing ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.shiftKey
    )
      return;
    const panel = scroller();
    const element = event.target;
    if (
      !panel ||
      !panel.checkVisibility({ visibilityProperty: true }) ||
      !(element instanceof HTMLElement) ||
      (element !== document.body &&
        element.closest("[data-workspace-area]") !== panel.closest("[data-workspace-area]")) ||
      element.closest(TYPE_TO_FOCUS_EDITABLE_SELECTOR) ||
      document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) ||
      isCommandPaletteOpen() ||
      isTerminalFocused()
    )
      return;
    const ids = Array.from(targets.keys());
    const current = jump ? ids.indexOf(jump.id) : -1;
    const index = key === "n" ? current + 1 : current < 0 ? ids.length - 1 : current - 1;
    const id = ids.at(index % ids.length);
    if (!id) return;
    event.preventDefault();
    setJump({ id, row: targets.get(id)!, count: (jump?.count ?? 0) + 1 });
  });
  const enabled = targets.size !== 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The list can retain focus while the adjacent preview is navigated.
  useEffect(() => {
    if (!enabled) return;
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled]);

  const reveal = useEffectEvent((target: NonNullable<typeof jump>) => {
    let stopped = false;
    let stop: (() => void) | undefined;
    const align = () => {
      if (stopped) return;
      const panel = scroller();
      const dot = panel?.querySelector<HTMLElement>(
        `[data-inbox-activity="${CSS.escape(target.id)}"]`,
      );
      if (panel && dot) stop = holdLinkedNodeInView(dot, panel, () => 64);
    };
    const scroll = scrollToRow?.(target.row);
    if (scroll) void scroll.then(align);
    else align();
    return () => {
      stopped = true;
      stop?.();
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scroll after the destination's disclosure opens, including virtualized rows.
  useLayoutEffect(() => (jump ? reveal(jump) : undefined), [jump]);
  return jump;
}
