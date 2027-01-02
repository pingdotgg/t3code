const motionTiming = { duration: 150, easing: "ease-out" };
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

const rowId = (row: HTMLElement) =>
  row.querySelector<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow;

/** Position the list so all direct children's offsetTop share an origin. */
export function createSidebarListMotion(parent: HTMLUListElement) {
  let positions: Map<HTMLElement, RowPosition> | null = null;
  let disposed = false;
  const reducedMotion = parent.ownerDocument.defaultView?.matchMedia(
    "(prefers-reduced-motion: reduce)",
  );
  const running = new Map<HTMLElement, { animation: Animation; offset: number }>();
  const entering = new Map<HTMLElement, { animation: Animation; travel: number; from: number }>();
  const exiting = new Map<
    HTMLElement,
    { animation: Animation; from: number; id: string | undefined }
  >();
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
    for (const [clone, exit] of exiting) {
      exit.animation.cancel();
      clone.remove();
    }
    entering.clear();
    exiting.clear();
  };
  const fadeOut = (node: HTMLElement, position: RowPosition, travel: number, shift: number) => {
    if (position.height === 0) return;
    const clone = node.cloneNode(true) as HTMLElement;
    for (const element of [clone, ...clone.querySelectorAll("*")]) {
      for (const attribute of Array.from(element.attributes)) {
        if (
          (attribute.name === "id" && element.namespaceURI !== "http://www.w3.org/2000/svg") ||
          attribute.name === "data-sidebar-row" ||
          attribute.name === "data-sidebar-parent" ||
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
    const from = entry ? entry.from + (1 - entry.from) * progress(entry.animation) : 1;
    const animation = clone.animate(
      [
        { opacity: from, transform: "translateY(0px)" },
        { opacity: 0, transform: `translateY(${travel}px)` },
      ],
      motionTiming,
    );
    exiting.set(clone, { animation, from, id: rowId(node) });
    animation.addEventListener(
      "finish",
      () => {
        clone.remove();
        exiting.delete(clone);
      },
      { once: true },
    );
  };

  // Reopening a group mounts new rows while the clones of the old ones still fade. Each returning
  // row replaces its clone and continues from the clone's opacity.
  const takeOverExits = (arriving: readonly HTMLElement[]) => {
    const opacities = new Map<HTMLElement, number>();
    const rows = new Map(arriving.map((node) => [rowId(node), node]));
    for (const [clone, exit] of exiting) {
      const row = exit.id === undefined ? undefined : rows.get(exit.id);
      if (row === undefined) continue;
      opacities.set(row, exit.from * (1 - progress(exit.animation)));
      exit.animation.cancel();
      clone.remove();
      exiting.delete(clone);
    }
    return opacities;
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
          if ((!positions.has(node) || crossed.has(node)) && position.height > 0) fadeCount++;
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
      let resumed: ReadonlyMap<HTMLElement, number> = new Map();
      if (!shouldAnimate) clearFades();
      else {
        // Before this update adds its own clones: a row that changes place still fades out and in.
        if (exiting.size > 0) {
          resumed = takeOverExits(
            nextOrder.filter((node) => !positions!.has(node) || crossed.has(node)),
          );
        }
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
            fadeOut(node, position, travel, shift);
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
            if (position.height > 0) {
              const delta = ridingDelta(
                nextOrder,
                index,
                (n) => positions!.has(n) && !crossed.has(n),
              );
              const from = resumed.get(node) ?? 0;
              const travel =
                (delta === undefined ? -rowTravel(position.height) : delta) * (1 - from);
              if (!passesViewport(position.top, travel, position.height)) continue;
              const animation = node.animate(
                [
                  { opacity: from, transform: `translateY(${travel}px)` },
                  { opacity: 1, transform: "translateY(0px)" },
                ],
                motionTiming,
              );
              entering.set(node, { animation, travel, from });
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
      released = {
        tops: new Map(
          Array.from(parent.children)
            .filter(
              (node): node is HTMLElement => node instanceof HTMLElement && !exiting.has(node),
            )
            // offsetTop units, as in update(): theme CSS can zoom the sidebar, which scales rects.
            .map((node) => {
              const { m42 } = new DOMMatrixReadOnly(getComputedStyle(node).transform);
              return [node, node.offsetTop + m42 - offset];
            }),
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
