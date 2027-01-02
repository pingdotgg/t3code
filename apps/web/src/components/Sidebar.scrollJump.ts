/**
 * Chromium renders a `content-visibility: auto` row only after painting the frame that brings it
 * near the viewport, so a jump past the rendered rows paints blank ones. `scroll` fires before that
 * paint: show the rows the jump lands on. They stay shown until the next jump leaves them behind.
 */
export function attachSidebarScrollJump(list: HTMLUListElement) {
  const scroller = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!scroller) return undefined;
  let scrollTop = scroller.scrollTop;
  let shown: HTMLElement[] = [];
  const handleScroll = () => {
    const distance = Math.abs(scroller.scrollTop - scrollTop);
    scrollTop = scroller.scrollTop;
    // Rows within a viewport of the visible ones are already rendered.
    if (distance <= scroller.clientHeight) return;
    const viewport = scroller.getBoundingClientRect();
    const landed: HTMLElement[] = [];
    for (const item of list.querySelectorAll<HTMLElement>("[data-thread-item]")) {
      const { top, bottom } = item.getBoundingClientRect();
      if (top >= viewport.bottom) break;
      if (bottom <= viewport.top) continue;
      // Grouped rows skip their surface, other rows the whole item.
      const surface = item.querySelector<HTMLElement>("[data-sidebar-row]");
      landed.push(item, ...(surface ? [surface] : []));
    }
    for (const element of shown) element.style.contentVisibility = "";
    for (const element of landed) element.style.contentVisibility = "visible";
    shown = landed;
  };
  scroller.addEventListener("scroll", handleScroll, { passive: true });
  return () => scroller.removeEventListener("scroll", handleScroll);
}
