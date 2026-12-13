import { useLayoutEffect, useRef, type RefObject } from "react";
import { useSidebar } from "../ui/sidebar";

export function ForkSidebarReveal({
  content,
  duration,
}: {
  content: RefObject<HTMLElement | null>;
  duration: number;
}) {
  const { state, hoverOpen } = useSidebar();
  const open = state === "expanded" || hoverOpen;
  const wasOpen = useRef(open);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read visible rows only when the sidebar opens, without subscribing the list to every hover.
  useLayoutEffect(() => {
    const entering = open && !wasOpen.current;
    wasOpen.current = open;
    const root = content.current;
    if (!root || !entering || !duration) return;
    const bounds = root.getBoundingClientRect();
    const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-sidebar-row]")).filter(
      (row) => {
        if (row.closest("[inert]")) return false;
        const rect = row.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      },
    );
    const current = Math.max(
      0,
      rows.findIndex((row) => row.getAttribute("aria-current") === "page"),
    );
    const animations = rows.map((row, i) => {
      const distance = Math.min(Math.abs(i - current), 4);
      return row.animate(
        [
          { opacity: distance ? 0.12 : 0.8, translate: distance ? "0 8px" : "0 0" },
          { opacity: 1, translate: "0 0" },
        ],
        {
          duration: duration * 0.78,
          delay: duration * distance * 0.12,
          fill: "backwards",
          easing: "cubic-bezier(.18,.86,.25,1)",
        },
      );
    });
    return () => {
      for (const animation of animations) animation.cancel();
    };
  }, [content, open, duration]);
  return null;
}
