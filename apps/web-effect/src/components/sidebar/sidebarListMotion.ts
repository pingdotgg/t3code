// apps/web's Sidebar.motion: when the thread list's rows change, moved rows slide from their old
// place, new rows fade in and removed rows fade out as clones. Each animation is one short run
// (150ms), never a loop, and reduced motion turns them all off.

const motionTiming = { duration: 150, easing: "ease-out" };
const rowTravel = (height: number) => Math.min(height, 40);
// Fades clone removed rows and animate clones and entries; intervening layout reads force reflows.
const MAX_FADED_ROWS_PER_UPDATE = 40;
// Offscreen rows animate for nothing; a long list would start an animation per row.
const VIEWPORT_ANIMATION_OVERSCAN_PX = 100;

interface RowPosition {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly section: string | undefined;
}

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
  row.dataset.sidebarRow ??
  row.querySelector<HTMLElement>("[data-sidebar-row]")?.dataset.sidebarRow;

/**
 * Animates `list`'s direct children after each change to them. The list is its own scroller and
 * positioned, so every row's offsetTop shares its origin. Its `data-motion` names the list's
 * shape: a change to it (a shelf opening, a drag starting) moves rows without animating them, and
 * "off" (a drag, search results) stops motion until it changes again.
 */
export function observeSidebarListMotion(list: HTMLElement): () => void {
  const view = list.ownerDocument.defaultView;
  if (view === null || typeof list.animate !== "function") return () => {};
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  let positions: Map<HTMLElement, RowPosition> | null = null;
  let scrollTop = list.scrollTop;
  const running = new Map<HTMLElement, { animation: Animation; offset: number }>();
  const entering = new Map<HTMLElement, { animation: Animation; travel: number; from: number }>();
  const exiting = new Map<
    HTMLElement,
    { animation: Animation; from: number; id: string | undefined }
  >();
  // The fading copies this list adds and removes, which start no pass of their own.
  const clones = new WeakSet<Node>();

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
    const id = rowId(node);
    const clone = node.cloneNode(true);
    if (!(clone instanceof HTMLElement)) return;
    for (const element of [clone, ...clone.querySelectorAll("*")]) {
      for (const attribute of Array.from(element.attributes)) {
        if (
          (attribute.name === "id" && element.namespaceURI !== "http://www.w3.org/2000/svg") ||
          attribute.name === "data-thread-item" ||
          attribute.name === "data-sidebar-row"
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
    clones.add(clone);
    list.append(clone);
    const entry = entering.get(node);
    const from = entry ? entry.from + (1 - entry.from) * progress(entry.animation) : 1;
    const animation = clone.animate(
      [
        { opacity: from, transform: "translateY(0px)" },
        { opacity: 0, transform: `translateY(${travel}px)` },
      ],
      motionTiming,
    );
    exiting.set(clone, { animation, from, id });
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
  const takeOverExits = (arriving: ReadonlyArray<HTMLElement>) => {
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

  const update = () => {
    // A hidden list (the closed narrow sheet stays mounted) reports zero offsets, which would
    // make the first pass after it opens animate every row.
    if (list.getClientRects().length === 0 || list.dataset.motion === "off") {
      suspend();
      return;
    }
    const next = new Map<HTMLElement, RowPosition>();
    for (const node of list.children) {
      if (!(node instanceof HTMLElement) || clones.has(node)) continue;
      next.set(node, {
        top: node.offsetTop,
        left: node.offsetLeft,
        width: node.offsetWidth,
        height: node.offsetHeight,
        section: node.dataset.sidebarSection,
      });
    }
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
    const previous = positions;
    const kept = (node: HTMLElement) => next.has(node) && !crossed.has(node);
    const shouldAnimate =
      previous !== null && !reducedMotion.matches && fadeCount <= MAX_FADED_ROWS_PER_UPDATE;
    // A removal near the bottom shrinks the list and the browser clamps scrollTop, moving every
    // row on screen; offsets include that shift so those rows slide instead of jump.
    let shift = 0;
    const max = list.scrollHeight - list.clientHeight;
    if (scrollTop > max && list.scrollTop >= max - 1) shift = list.scrollTop - scrollTop;
    const visibleTop = list.scrollTop;
    const visibleBottom = visibleTop + list.clientHeight;
    // Covers the whole path: a row can cross the viewport with both ends outside it.
    const passesViewport = (top: number, offset: number, height: number) =>
      top + Math.max(offset, 0) + height >= visibleTop - VIEWPORT_ANIMATION_OVERSCAN_PX &&
      top + Math.min(offset, 0) <= visibleBottom + VIEWPORT_ANIMATION_OVERSCAN_PX;
    const movedDelta = new Map<HTMLElement, number>();
    const nextOrder = [...next.keys()];
    const oldOrder = previous === null ? [] : [...previous.keys()];
    const ridingDelta = (
      order: ReadonlyArray<HTMLElement>,
      index: number,
      retained: (node: HTMLElement) => boolean,
    ) => {
      for (let cursor = index - 1; cursor >= 0; cursor--) {
        const node = order[cursor];
        if (node === undefined) continue;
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
          nextOrder.filter((node) => !previous.has(node) || crossed.has(node)),
        );
      }
      for (const [node, position] of next) {
        const previousTop = crossed.has(node) ? undefined : previous.get(node)?.top;
        if (previousTop === undefined || previousTop + shift === position.top) continue;
        movedDelta.set(node, previousTop + remainingOffset(node) - position.top + shift);
      }
      for (const [node, position] of previous) {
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
        const position = next.get(node);
        if (position === undefined) continue;
        const previousTop = previous.get(node)?.top;
        if (previousTop === undefined || crossed.has(node)) {
          if (position.height > 0) {
            const delta = ridingDelta(
              nextOrder,
              index,
              (row) => previous.has(row) && !crossed.has(row),
            );
            const from = resumed.get(node) ?? 0;
            const travel = (delta === undefined ? -rowTravel(position.height) : delta) * (1 - from);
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
        if (delta === undefined) continue;
        if (passesViewport(position.top, delta, position.height)) move(node, delta);
        else cancel(node);
      }
    }
    positions = next;
    scrollTop = list.scrollTop;
  };

  // Only rows coming, going or moving start a pass, never a streamed change inside a row. The
  // observer reports after the patch and before paint, so rows start from their old place.
  const observer = new MutationObserver((records) => {
    const ours = (nodes: NodeList) => Array.from(nodes).every((node) => clones.has(node));
    if (records.some((record) => record.type === "attributes")) suspend();
    else if (records.every((record) => ours(record.addedNodes) && ours(record.removedNodes)))
      return;
    update();
  });
  const onScroll = () => {
    scrollTop = list.scrollTop;
  };
  observer.observe(list, { childList: true, attributes: true, attributeFilter: ["data-motion"] });
  list.addEventListener("scroll", onScroll, { passive: true });
  update();
  return () => {
    observer.disconnect();
    list.removeEventListener("scroll", onScroll);
    suspend();
  };
}
