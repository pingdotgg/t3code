const motionTiming = { duration: 150, easing: "ease-out" };
// Reveal group members from the heading, without resizing or remounting the open row.
const groupTiming = { duration: 150, easing: "cubic-bezier(.2,.7,.2,1)" };
const folded = "inset(0 0 100% 0)";
const reveal = (visible: number) => `inset(0 0 ${(1 - visible) * 100}% 0)`;
const rowGroup = (row: HTMLElement) =>
  row.querySelector<HTMLElement>('[data-sidebar-parent^="group:"]')?.dataset.sidebarParent;
const rowTravel = (height: number) => Math.min(height, 40);
// Fades clone removed rows and animate clones and entries; intervening layout reads force reflows.
const MAX_FADED_ROWS_PER_UPDATE = 40;
// Animating an offscreen row defeats its content-visibility: auto.
const VIEWPORT_ANIMATION_OVERSCAN_PX = 100;

type RowPosition = {
  top: number;
  left: number;
  width: number;
  height: number;
  section: string | undefined;
};

// Starting or finishing a run can carry a row across the whole list, so it fades out at its old
// place and in at its new one instead of sliding.
const crossesWorking = (from: RowPosition, to: RowPosition) =>
  from.section !== to.section && (from.section === "working" || to.section === "working");

function progress(animation: Animation) {
  return animation.playState === "finished"
    ? 1
    : (animation.effect?.getComputedTiming().progress ?? 0);
}

/** Position the list so all direct children's offsetTop share an origin. */
export function createSidebarListMotion(parent: HTMLUListElement) {
  let positions: Map<HTMLElement, RowPosition> | null = null;
  let disposed = false;
  const reducedMotion = parent.ownerDocument.defaultView?.matchMedia(
    "(prefers-reduced-motion: reduce)",
  );
  const running = new Map<HTMLElement, { animation: Animation; offset: number }>();
  const entering = new Map<HTMLElement, { animation: Animation; travel: number; start: number }>();
  const exiting = new Map<HTMLElement, Animation>();
  // A rapid reopen can mount a new element for a member still fading out.
  const folding = new Map<
    string,
    { clone: HTMLElement; from: number; animation: Animation; group: string }
  >();
  const stopFold = (key: string, returningGroup?: string) => {
    const exit = folding.get(key);
    if (!exit) return 0;
    const visible = exit.from * (1 - progress(exit.animation));
    folding.delete(key);
    exiting.delete(exit.clone);
    exit.animation.cancel();
    exit.clone.remove();
    return exit.group === returningGroup ? visible : 0;
  };
  let released: { tops: Map<HTMLElement, number>; scrollTop: number } | null = null;
  const scroller = parent.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const originalPaddingBottom = parent.style.paddingBottom;
  let releasePadding = 0;
  let scrollTop = scroller?.scrollTop ?? 0;
  const setReleasePadding = (padding: number) => {
    releasePadding = padding;
    parent.style.paddingBottom = padding > 0 ? `${padding}px` : originalPaddingBottom;
  };
  const trimReleasePadding = () => {
    if (!scroller || releasePadding === 0) return;
    const top = scroller.scrollTop;
    const kept = releasePadding - (scroller.scrollHeight - scroller.clientHeight - top);
    // A short list fills the viewport, so padding shrinks its free space before it adds scroll
    // range and leaves no spare to measure. Keep it only while the position still needs it.
    setReleasePadding(0);
    if (top > scroller.scrollHeight - scroller.clientHeight) {
      setReleasePadding(kept);
      scroller.scrollTop = top;
    }
  };
  const trackScroll = () => {
    const nextTop = scroller?.scrollTop ?? 0;
    if (nextTop < scrollTop) trimReleasePadding();
    scrollTop = nextTop;
  };
  scroller?.addEventListener("scroll", trackScroll, { passive: true });

  const remainingOffset = (node: HTMLElement) => {
    const current = running.get(node);
    const run = current ? current.offset * (1 - progress(current.animation)) : 0;
    const entry = entering.get(node);
    const enter = entry ? entry.travel * (1 - progress(entry.animation)) : 0;
    return run + enter;
  };
  const clearFades = () => {
    for (const entry of entering.values()) entry.animation.cancel();
    for (const animation of exiting.values()) animation.cancel();
    for (const node of exiting.keys()) node.remove();
    entering.clear();
    exiting.clear();
    folding.clear();
  };
  const fadeOut = (
    node: HTMLElement,
    position: RowPosition,
    travel: number,
    shift: number,
    crossing: boolean,
  ) => {
    if (position.height === 0) return;
    const group = crossing ? undefined : rowGroup(node);
    const key = group ? node.dataset.threadItem : undefined;
    if (key) stopFold(key);
    const clone = node.cloneNode(true) as HTMLElement;
    for (const element of [clone, ...clone.querySelectorAll("*")]) {
      for (const attribute of Array.from(element.attributes)) {
        if (
          (attribute.name === "id" && element.namespaceURI !== "http://www.w3.org/2000/svg") ||
          attribute.name === "data-thread-item" ||
          attribute.name === "data-thread-selection-safe" ||
          attribute.name === "data-testid"
        ) {
          element.removeAttribute(attribute.name);
        }
      }
    }
    clone.setAttribute("aria-hidden", "true");
    clone.inert = true;
    Object.assign(clone.style, {
      position: "absolute",
      top: `${position.top + remainingOffset(node) + shift}px`,
      left: `${position.left}px`,
      width: `${position.width}px`,
      height: `${position.height}px`,
      margin: "0",
      boxSizing: "border-box",
      contentVisibility: "visible",
      transform: "none",
      transition: "none",
      pointerEvents: "none",
    });
    parent.append(clone);
    const entry = entering.get(node);
    const entryProgress = entry ? entry.start + (1 - entry.start) * progress(entry.animation) : 1;
    // The clone already includes the unfinished entry offset.
    const exitTravel = key ? travel * entryProgress : travel;
    const animation = clone.animate(
      [
        {
          opacity: entryProgress,
          transform: "translateY(0px)",
          ...(key && { clipPath: reveal(entryProgress) }),
        },
        { opacity: 0, transform: `translateY(${exitTravel}px)`, ...(key && { clipPath: folded }) },
      ],
      key ? groupTiming : motionTiming,
    );
    if (key && group) folding.set(key, { clone, from: entryProgress, animation, group });
    exiting.set(clone, animation);
    const cleanup = () => {
      clone.remove();
      exiting.delete(clone);
      if (key && folding.get(key)?.clone === clone) folding.delete(key);
    };
    animation.addEventListener("finish", cleanup, { once: true });
    animation.addEventListener("cancel", cleanup, { once: true });
  };

  const cancel = (node: HTMLElement) => {
    running.get(node)?.animation.cancel();
    running.delete(node);
  };
  const suspend = () => {
    for (const node of running.keys()) cancel(node);
    clearFades();
    positions = null;
    released = null;
  };
  const move = (node: HTMLElement, offset: number) => {
    cancel(node);
    const entry = entering.get(node);
    if (entry) entry.travel = 0;
    if (offset === 0 && !entry) return;
    const animation = node.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0px)" }],
      motionTiming,
    );
    running.set(node, { animation, offset });
    animation.addEventListener(
      "finish",
      () => {
        if (running.get(node)?.animation === animation) running.delete(node);
      },
      { once: true },
    );
  };

  return {
    update(animate: boolean) {
      if (disposed) return;
      // A hidden list (the closed narrow sheet stays mounted) reports zero
      // offsets, which would make the first pass after it opens animate every row.
      if (parent.getClientRects().length === 0) {
        suspend();
        return;
      }
      if (released !== null && scroller !== null) {
        // Removing drag-only overflow can clamp the viewport. Keep only the space the release
        // position needs; scrolling back up removes it without moving any visible row.
        const missing = released.scrollTop - (scroller.scrollHeight - scroller.clientHeight);
        if (missing > 0) setReleasePadding(releasePadding + missing);
        scroller.scrollTop = released.scrollTop;
      }
      trimReleasePadding();
      const next = new Map(
        Array.from(parent.children)
          .filter((node): node is HTMLElement => node instanceof HTMLElement && !exiting.has(node))
          .map((node) => [
            node,
            {
              top: node.offsetTop,
              left: node.offsetLeft,
              width: node.offsetWidth,
              height: node.offsetHeight,
              section: node.dataset.sidebarSection,
            },
          ]),
      );
      // Rows that fade out and back in instead of moving.
      const crossed = new Set<HTMLElement>();
      // Remounts in the same update (e.g. moving to Working) still need both fades.
      const arriving = new Set<string>();
      let fadeCount = 0;
      if (positions !== null) {
        for (const [node, position] of positions) {
          const nextPosition = next.get(node);
          if (nextPosition !== undefined && crossesWorking(position, nextPosition)) {
            crossed.add(node);
          }
          if ((!nextPosition || crossed.has(node)) && position.height > 0) fadeCount++;
        }
        for (const [node, position] of next) {
          if (!positions.has(node) || crossed.has(node)) {
            if (position.height > 0) fadeCount++;
            if (node.dataset.threadItem) arriving.add(node.dataset.threadItem);
          }
        }
      }
      const kept = (node: HTMLElement) => next.has(node) && !crossed.has(node);
      const shouldAnimate =
        animate &&
        positions !== null &&
        !reducedMotion?.matches &&
        fadeCount <= MAX_FADED_ROWS_PER_UPDATE;
      // A removal near the bottom shrinks the list and the browser clamps scrollTop, moving
      // every row on screen; offsets include that shift so those rows slide instead of jump.
      let shift = 0;
      if (scroller !== null) {
        const max = scroller.scrollHeight - scroller.clientHeight;
        if (scrollTop > max && scroller.scrollTop >= max - 1)
          shift = scroller.scrollTop - scrollTop;
      }
      const visibleTop =
        scroller === null
          ? -Infinity
          : scroller.getBoundingClientRect().top - parent.getBoundingClientRect().top;
      const visibleBottom = scroller === null ? Infinity : visibleTop + scroller.clientHeight;
      // Covers the whole path: a row can cross the viewport with both ends outside it.
      const passesViewport = (top: number, offset: number, height: number) =>
        top + Math.max(offset, 0) + height >= visibleTop - VIEWPORT_ANIMATION_OVERSCAN_PX &&
        top + Math.min(offset, 0) <= visibleBottom + VIEWPORT_ANIMATION_OVERSCAN_PX;
      const movedDelta = new Map<HTMLElement, number>();
      const nextOrder = [...next.keys()];
      const oldOrder = positions === null ? [] : [...positions.keys()];
      const ridingDelta = (
        order: readonly HTMLElement[],
        index: number,
        retained: (node: HTMLElement) => boolean,
      ) => {
        for (let cursor = index - 1; cursor >= 0; cursor--) {
          const node = order[cursor]!;
          const delta = movedDelta.get(node);
          if (delta !== undefined) return delta;
          if (retained(node)) return remainingOffset(node);
        }
        return undefined;
      };
      if (!shouldAnimate) clearFades();
      else {
        for (const [node, position] of next) {
          const previousTop = crossed.has(node) ? undefined : positions!.get(node)?.top;
          if (previousTop === undefined || previousTop + shift === position.top) continue;
          movedDelta.set(node, previousTop + remainingOffset(node) - position.top + shift);
        }
        for (const [node, position] of positions!) {
          if (kept(node)) continue;
          const delta = ridingDelta(oldOrder, oldOrder.indexOf(node), kept);
          const travel = delta === undefined ? rowTravel(position.height) : -delta;
          const startTop = position.top + remainingOffset(node) + shift;
          if (passesViewport(startTop, travel, position.height)) {
            fadeOut(node, position, travel, shift, arriving.has(node.dataset.threadItem ?? ""));
          }
        }
        // The clones above read these animations, so they stop only now.
        for (const node of crossed) {
          cancel(node);
          entering.get(node)?.animation.cancel();
          entering.delete(node);
        }
      }
      for (const [node, entry] of entering) {
        if (!next.has(node)) {
          entry.animation.cancel();
          entering.delete(node);
        }
      }
      for (const node of running.keys()) {
        if (!shouldAnimate || !next.has(node)) cancel(node);
      }
      if (shouldAnimate) {
        for (const [index, node] of nextOrder.entries()) {
          const position = next.get(node)!;
          const previousTop = positions!.get(node)?.top;
          if (previousTop === undefined || crossed.has(node)) {
            const key = node.dataset.threadItem;
            const group = crossed.has(node) ? undefined : rowGroup(node);
            const start = key ? stopFold(key, group) : 0;
            if (position.height > 0) {
              const delta = ridingDelta(
                nextOrder,
                index,
                (n) => positions!.has(n) && !crossed.has(n),
              );
              const travel =
                (delta === undefined ? -rowTravel(position.height) : delta) * (1 - start);
              if (!passesViewport(position.top, travel, position.height)) continue;
              const fold = group !== undefined;
              const animation = node.animate(
                [
                  {
                    opacity: start,
                    transform: `translateY(${travel}px)`,
                    ...(fold && { clipPath: reveal(start) }),
                  },
                  {
                    opacity: 1,
                    transform: "translateY(0px)",
                    ...(fold && { clipPath: reveal(1) }),
                  },
                ],
                fold ? groupTiming : motionTiming,
              );
              entering.set(node, { animation, travel, start });
              animation.addEventListener(
                "finish",
                () => {
                  if (entering.get(node)?.animation === animation) entering.delete(node);
                },
                { once: true },
              );
            }
            continue;
          }
          const delta = movedDelta.get(node);
          // Computed progress includes easing; carry forward only our translation, never dnd-kit's
          // transforms.
          if (delta === undefined) continue;
          if (passesViewport(position.top, delta, position.height)) move(node, delta);
          else cancel(node);
        }
      }
      if (released !== null) {
        if (!reducedMotion?.matches) {
          for (const [node, position] of next) {
            const top = released.tops.get(node);
            if (top === undefined) continue;
            const offset = top - position.top;
            if (passesViewport(position.top, offset, position.height)) move(node, offset);
          }
        }
        released = null;
      }
      positions = next;
      if (scroller !== null) scrollTop = scroller.scrollTop;
    },
    release(labelHeight: number) {
      suspend();
      const offset = Math.min(labelHeight, scroller?.scrollTop ?? 0);
      const origin = parent.getBoundingClientRect().top + offset;
      released = {
        tops: new Map(
          Array.from(parent.children)
            .filter(
              (node): node is HTMLElement => node instanceof HTMLElement && !exiting.has(node),
            )
            .map((node) => [node, node.getBoundingClientRect().top - origin]),
        ),
        scrollTop: (scroller?.scrollTop ?? 0) - offset,
      };
    },
    suspend,
    dispose() {
      suspend();
      scroller?.removeEventListener("scroll", trackScroll);
      parent.style.paddingBottom = originalPaddingBottom;
      disposed = true;
    },
  };
}
