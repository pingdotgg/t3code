/** Marks the box of a row that carries `content-visibility: auto`. */
export const SKIPS_OFFSCREEN = { "data-skips-offscreen": "" } as const;

/**
 * `content-visibility: auto` renders rows well ahead of ordinary scrolling, but finds out one frame
 * late that a jump landed on others, and paints that frame empty. Scroll events run before the
 * frame's layout, so after a jump this shows the rows in view that are still skipped, and hands
 * them back at the next jump. The list must be positioned, with its children in order.
 */
export function createSidebarRowVisibility(list: HTMLElement) {
  const scroller = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const shown = new Map<HTMLElement, HTMLElement>();
  let scrollTop = scroller?.scrollTop ?? 0;
  const showRowsAfterJump = () => {
    if (!scroller) return;
    const distance = Math.abs(scroller.scrollTop - scrollTop);
    scrollTop = scroller.scrollTop;
    if (distance <= scroller.clientHeight) return;
    const rows = list.children as HTMLCollectionOf<HTMLElement>;
    const top = scroller.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const bottom = top + scroller.clientHeight;
    let first = 0;
    for (let end = rows.length; first < end;) {
      const middle = (first + end) >> 1;
      const row = rows[middle]!;
      if (row.offsetTop + row.offsetHeight <= top) first = middle + 1;
      else end = middle;
    }
    const inView = new Set<HTMLElement>();
    const skipped: Array<[HTMLElement, HTMLElement]> = [];
    for (let row = rows[first]; row && row.offsetTop < bottom; row = rows[++first]) {
      inView.add(row);
      if (shown.has(row)) continue;
      const box = row.matches("[data-skips-offscreen]")
        ? row
        : row.querySelector<HTMLElement>("[data-skips-offscreen]");
      if (box?.firstElementChild?.checkVisibility({ contentVisibilityAuto: true }) === false) {
        skipped.push([row, box]);
      }
    }
    for (const [row, box] of shown) {
      if (inView.has(row)) continue;
      box.style.contentVisibility = "";
      shown.delete(row);
    }
    for (const [row, box] of skipped) {
      box.style.contentVisibility = "visible";
      shown.set(row, box);
    }
  };
  scroller?.addEventListener("scroll", showRowsAfterJump, { passive: true });
  return {
    dispose() {
      scroller?.removeEventListener("scroll", showRowsAfterJump);
      for (const box of shown.values()) box.style.contentVisibility = "";
    },
  };
}
