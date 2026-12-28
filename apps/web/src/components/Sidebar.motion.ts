import {
  createFoldLayer,
  createGroupFill,
  createRailPiece,
  createTintBlock,
  currentLook,
  currentSlide,
  foldRow,
  holdFrontCard,
  holdLiftedRow,
  SIDEBAR_MOTION,
  slide,
} from "./Sidebar.fold";

const rowTravel = (height: number) => Math.min(height, 40);
// Rows past this many behind the front card are never seen while they gather.
const MAX_GATHERED_ROWS = 8;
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
  const entering = new Map<HTMLElement, { animation: Animation; travel: number }>();
  const exiting = new Map<HTMLElement, Animation>();
  // Rows on their way behind a lifted card. They live inside it, so they follow the pointer.
  const gathering = new Set<HTMLElement>();
  /** By heading id: what a group that opens or closes draws over its rows. */
  const folding = new Map<string, { block: HTMLElement | null; end: () => void }>();
  let released: {
    tops: Map<HTMLElement, number>;
    scrollTop: number;
    lead: HTMLElement | null;
    lifted: readonly HTMLElement[];
  } | null = null;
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
  const isLayer = (node: HTMLElement) => node.dataset.foldLayer !== undefined;
  const clearFades = () => {
    for (const fold of folding.values()) fold.end();
    for (const entry of entering.values()) entry.animation.cancel();
    for (const animation of exiting.values()) animation.cancel();
    for (const node of exiting.keys()) node.remove();
    entering.clear();
    exiting.clear();
  };
  const cloneRow = (node: HTMLElement, box: Omit<RowPosition, "section">) => {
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
      top: `${box.top}px`,
      left: `${box.left}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
      margin: "0",
      boxSizing: "border-box",
      contentVisibility: "visible",
      transform: "none",
      transition: "none",
      pointerEvents: "none",
    });
    return clone;
  };
  const leave = (clone: HTMLElement, animation: Animation) => {
    exiting.set(clone, animation);
    animation.addEventListener(
      "finish",
      () => {
        clone.remove();
        exiting.delete(clone);
      },
      { once: true },
    );
  };
  const enter = (node: HTMLElement, animation: Animation, travel: number) => {
    entering.set(node, { animation, travel });
    animation.addEventListener(
      "finish",
      () => {
        if (entering.get(node)?.animation === animation) entering.delete(node);
      },
      { once: true },
    );
  };
  const fadeOut = (node: HTMLElement, position: RowPosition, travel: number, shift: number) => {
    if (position.height === 0) return;
    const clone = cloneRow(node, {
      ...position,
      top: position.top + remainingOffset(node) + shift,
    });
    parent.append(clone);
    const entry = entering.get(node);
    const entryProgress = entry ? progress(entry.animation) : 1;
    const animation = clone.animate(
      [
        { opacity: entryProgress, transform: "translateY(0px)" },
        // Gone early, so it clears the way for the rows that close the gap.
        { opacity: 0, offset: 0.6 },
        { opacity: 0, transform: `translateY(${travel}px)` },
      ],
      SIDEBAR_MOTION,
    );
    leave(clone, animation);
  };

  const cancel = (node: HTMLElement) => {
    running.get(node)?.animation.cancel();
    running.delete(node);
  };
  const suspend = () => {
    for (const node of running.keys()) cancel(node);
    clearFades();
    for (const clone of gathering) clone.remove();
    gathering.clear();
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
      SIDEBAR_MOTION,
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

  // Off screen, only the rows whose line runs up through the list need one: the last and the open.
  const needsBranch = (row: HTMLElement, last: HTMLElement) =>
    row === last || row.dataset.openThread !== undefined;

  const isRow = (node: HTMLElement) =>
    node.dataset.threadItem !== undefined || node.dataset.threadGroupHeading !== undefined;

  /**
   * By heading: the rows of each shelf that opened or closed. A shelf that keeps the open thread's
   * row is left out, because its rows would slide over that one.
   */
  const shelfRows = (from: ReadonlyMap<HTMLElement, RowPosition>, to: typeof from) => {
    const shelves = new Map<HTMLElement, HTMLElement[]>();
    const order = [...from.keys()];
    for (const [index, heading] of order.entries()) {
      if (heading.dataset.shelfHeading === undefined || !to.has(heading)) continue;
      const rows: HTMLElement[] = [];
      let keepsRow = false;
      for (const node of order.slice(index + 1)) {
        if (!to.has(node)) rows.push(node);
        else if (isRow(node)) keepsRow = true;
        else if (node.dataset.shelfHeading !== undefined || from.get(node)!.height > 0) break;
        if (keepsRow) break;
      }
      if (rows.length > 0 && !keepsRow) shelves.set(heading, rows);
    }
    return shelves;
  };

  /**
   * A group opened or closed. With a row that stays, the others move behind its card. Without one,
   * the rows slide behind the heading as one sheet. Returns the rows it moved.
   */
  const fold = (
    before: ReadonlyMap<HTMLElement, RowPosition>,
    after: ReadonlyMap<HTMLElement, RowPosition>,
    shift: number,
    inView: (top: number, offset: number, height: number) => boolean,
    folds: {
      readonly groups: boolean;
      readonly shelvesIn: ReadonlyMap<HTMLElement, HTMLElement[]> | null;
      readonly shelvesOut: ReadonlyMap<HTMLElement, HTMLElement[]> | null;
    },
  ) => {
    const folded = new Set<HTMLElement>();
    const document = parent.ownerDocument;
    const changed = (from: ReadonlyMap<HTMLElement, RowPosition>, to: typeof from) =>
      Map.groupBy(
        [...from.keys()].filter((node) => !to.has(node) && node.dataset.threadGroup),
        (node) => node.dataset.threadGroup!,
      );
    const kept = [...after.keys()].filter((node) => before.has(node));
    const topNow = (node: HTMLElement) => before.get(node)!.top + remainingOffset(node) + shift;
    for (const [direction, from, to, shelves] of [
      ["in", before, after, folds.shelvesIn],
      ["out", after, before, folds.shelvesOut],
    ] as const) {
      const places = from;
      const sheets = [...(shelves ?? []), ...(folds.groups ? changed(from, to) : [])];
      for (const [owner, rows] of sheets) {
        const shelf = typeof owner !== "string";
        const group = shelf ? `shelf ${owner.dataset.shelfHeading}` : owner;
        const heading = shelf
          ? owner
          : kept.find((node) => node.dataset.threadGroupHeading === group);
        if (!heading || rows.every((row) => folded.has(row))) continue;
        if (shelf) {
          for (const row of rows) {
            const id = row.dataset.threadGroupHeading;
            if (id) {
              folding.get(id)?.end();
              folding.get(`line ${id}`)?.end();
            }
          }
        }
        const front = kept.find((node) => node.dataset.threadGroup === group);
        const { top, left, width, height } = after.get(heading)!;
        const edge = top + height;
        // The heading can move too, and the layers go with it.
        const ride = topNow(heading) - top;
        const previous = folding.get(group);
        const blockAt = previous?.block ? currentSlide(previous.block) : null;
        const blockHeight = previous?.block?.offsetHeight ?? 0;
        previous?.end();
        folding.get(`line ${group}`)?.end();
        const layers: HTMLElement[] = [];
        const marked = new Set<HTMLElement>();
        // Clipping to the list's own box keeps a closing bottom shelf or group from growing scrollHeight.
        const addLayer = (layerHeight: number, zIndex: number) => {
          const host = document.createElement("li");
          host.setAttribute("aria-hidden", "true");
          host.dataset.foldLayer = "";
          host.inert = true;
          Object.assign(host.style, {
            position: "absolute",
            inset: "0",
            overflow: "clip",
            pointerEvents: "none",
            listStyle: "none",
            zIndex: String(zIndex),
          });
          const layer = createFoldLayer(
            document,
            { top: edge, left, width, height: layerHeight },
            0,
          );
          layer.style.zIndex = "";
          host.append(layer);
          layers.push(host);
          if (ride !== 0) slide(layer, ride, 0);
          return { host, layer };
        };
        const begin = (block: HTMLElement | null, animation: Animation) => {
          const entry = {
            block,
            end: () => {
              // A replaced fold still finishes, when its rows can belong to the next one.
              if (folding.get(group) !== entry) return;
              folding.delete(group);
              for (const layer of layers) layer.remove();
              for (const node of marked) delete node.dataset.folding;
            },
          };
          folding.set(group, entry);
          animation.addEventListener("finish", entry.end, { once: true });
        };
        for (const row of rows) folded.add(row);
        const listed = rows.filter((row) => places.get(row)!.height > 0);
        const last = listed.at(-1);
        if (!last) continue;

        if (!front) {
          const start = direction === "in" ? before.get(heading)!.top + height : edge;
          const length = places.get(last)!.top + places.get(last)!.height - start;
          // A long shelf folds one screen of rows, so they can still be followed.
          const reach = shelf ? Math.min(length, scroller?.clientHeight ?? length) : length;
          const from = blockAt ?? (direction === "in" ? 0 : -reach);
          const toOffset = direction === "in" ? -reach : 0;
          const { host, layer } = addLayer(reach, 1);
          const sheet = document.createElement("div");
          Object.assign(sheet.style, { position: "absolute", inset: "0" });
          layer.append(sheet);
          for (const row of listed) {
            const place = places.get(row)!;
            const rowTop = place.top - start;
            const end = edge + rowTop + toOffset;
            if (rowTop >= reach || !inView(end, ride + from - toOffset, place.height)) continue;
            sheet.append(cloneRow(row, { ...place, top: rowTop, left: place.left - left }));
            // The sheet shows this row until it lands. The row itself keeps its focus and clicks.
            if (direction === "out")
              enter(row, row.animate([{ opacity: 0 }, { opacity: 0 }], SIDEBAR_MOTION), 0);
          }
          parent.append(host);
          begin(sheet, slide(sheet, from, toOffset));
          continue;
        }

        const order = [...places.keys()];
        const frontIndex = order.indexOf(front);
        const frontFrom = topNow(front);
        const frontTo = after.get(front)!;
        // Every branch of the group's line, from where its row is to where it goes.
        const branches = [{ row: front, from: frontFrom, to: frontTo.top, height: frontTo.height }];
        holdFrontCard(front);
        marked.add(front);
        for (const row of listed) {
          const place = places.get(row)!;
          // A fold turned around midway starts from where the row is now.
          const leaving = [...exiting.keys()].find(
            (clone) => clone.dataset.foldKey === row.dataset.threadItem,
          );
          const leavingTop = leaving
            ? leaving.getBoundingClientRect().top - parent.getBoundingClientRect().top
            : null;
          const closes = direction === "in";
          const turned = closes ? (entering.has(row) ? row : null) : leaving;
          const look = turned ? currentLook(turned) : null;
          if (leaving) {
            exiting.get(leaving)?.cancel();
            exiting.delete(leaving);
            leaving.remove();
          }
          const home = closes ? place.top + shift : place.top;
          const from = closes ? topNow(row) : (leavingTop ?? frontFrom);
          const to = closes ? frontTo.top : place.top;
          if (needsBranch(row, last) || inView(to, from - to, place.height))
            branches.push({ row, from, to, height: place.height });
          if (!inView(home, 0, place.height)) continue;
          let node = row;
          if (closes) {
            node = cloneRow(row, { ...place, top: home });
            node.dataset.foldKey = row.dataset.threadItem;
            parent.append(node);
          }
          marked.add(node);
          const animation = foldRow(node, {
            direction,
            offset: closes ? from - home : leavingTop === null ? null : leavingTop - home,
            front: (closes ? frontTo.top : frontFrom) - home,
            height: place.height,
            // The card's height without the edges a closed group adds under it.
            frontHeight: (closes ? before : after).get(front)!.height,
            look,
            rank: Math.abs(order.indexOf(row) - frontIndex) - 1,
          });
          if (closes) leave(node, animation);
          else enter(node, animation, from - home);
        }
        for (const node of marked) node.dataset.folding = "";
        const bottomOf = (list: typeof places, offset: number) => {
          const node = [...list.keys()].findLast((node) => node.dataset.threadGroup === group)!;
          return list.get(node)!.top + list.get(node)!.height - offset;
        };
        const bottomBefore = bottomOf(before, before.get(heading)!.top + height);
        const bottomAfter = bottomOf(after, edge);
        const reach = Math.max(bottomBefore, bottomAfter);
        const { host: railHost, layer: rail } = addLayer(reach, 11);
        for (const { row, from, to, height } of branches) {
          const piece = createRailPiece(row, { top: to - edge, left: 0, width, height });
          if (!piece) continue;
          rail.append(piece);
          slide(piece, from - to - ride, 0);
        }
        parent.append(railHost);
        // First in the list, so the rows paint over it.
        const { host: backHost, layer: back } = addLayer(reach, 0);
        const block = createTintBlock(
          order.findLast((node) => node.dataset.threadGroup === group)!,
          {
            top: 0,
            left: 0,
            width,
            height: reach,
          },
        );
        back.append(block);
        parent.prepend(backHost);
        const bottomNow = blockAt === null ? bottomBefore : blockHeight + blockAt;
        begin(block, slide(block, bottomNow - reach, bottomAfter - reach));
      }
    }
    return folded;
  };

  /** Keeps the line of each group whole while its rows slide to their places. */
  const drawLines = (
    next: ReadonlyMap<HTMLElement, RowPosition>,
    offsets: ReadonlyMap<HTMLElement, number>,
    inView: (top: number, offset: number, height: number) => boolean,
  ) => {
    for (const [heading, position] of next) {
      const group = heading.dataset.threadGroupHeading;
      if (group === undefined || folding.has(group)) continue;
      const rows = [...next.keys()].filter(
        (node) => node.dataset.threadGroup === group && next.get(node)!.height > 0,
      );
      const last = rows.at(-1);
      const ride = offsets.get(heading) ?? 0;
      // Rows that move with their heading keep their own lines.
      if (!last || rows.every((row) => (offsets.get(row) ?? 0) === ride)) continue;
      folding.get(`line ${group}`)?.end();
      const edge = position.top + position.height;
      const bottom = next.get(last)!.top + next.get(last)!.height;
      const reach = Math.max(
        bottom,
        ...rows.map((row) => {
          const { top, height } = next.get(row)!;
          return top + height + (offsets.get(row) ?? 0) - ride;
        }),
      );
      const layer = createFoldLayer(
        parent.ownerDocument,
        { top: edge, left: position.left, width: position.width, height: reach - edge },
        11,
      );
      for (const row of rows) {
        const { top, width, height } = next.get(row)!;
        const offset = offsets.get(row) ?? 0;
        row.dataset.linesDrawn = "";
        if (!needsBranch(row, last) && !inView(top, offset, height)) continue;
        const piece = createRailPiece(row, { top: top - edge, left: 0, width, height });
        if (!piece) continue;
        layer.append(piece);
        slide(piece, offset - ride, 0);
      }
      parent.append(layer);
      const box = { top: edge, left: position.left, width: position.width, height: bottom - edge };
      const fill = createGroupFill(heading, { ...box, top: 0, left: 0 });
      const back = fill && createFoldLayer(parent.ownerDocument, box, 0);
      if (fill && back) {
        back.append(fill);
        // First in the list, so the rows paint over it.
        parent.prepend(back);
        slide(back, ride, 0);
      }
      const entry = {
        block: null,
        end: () => {
          if (folding.get(`line ${group}`) !== entry) return;
          folding.delete(`line ${group}`);
          layer.remove();
          back?.remove();
          for (const row of rows) delete row.dataset.linesDrawn;
        },
      };
      folding.set(`line ${group}`, entry);
      slide(layer, ride, 0).addEventListener("finish", entry.end, { once: true });
    }
  };

  const lineHost = () => parent.querySelector<HTMLElement>(":scope > [data-group-lines]");
  let following: {
    readonly lead: HTMLElement;
    readonly nodes: readonly Element[];
    readonly layout: () => void;
    readonly sync: (target: string | null) => void;
    readonly stop: () => void;
  } | null = null;
  const dragOffset = (node: HTMLElement) =>
    Number(/translate3d\([^,]+,\s*(-?[\d.]+)px/.exec(node.style.transform)?.[1] ?? 0);
  /**
   * Draws the groups' lines for a drag. Each branch copies its row's transform and transition, so
   * the two move as one, and the lifted row gets a branch in every group it could join.
   */
  const startFollowing = (lead: HTMLElement, host: HTMLElement) => {
    const nodes = Array.from(parent.children);
    const document = parent.ownerDocument;
    const items = nodes.filter((node): node is HTMLElement => node instanceof HTMLElement);
    const box = { top: 0, left: 0, width: 0, height: 0 };
    const groups = items.flatMap((heading) => {
      const id = heading.dataset.threadGroupHeading;
      if (id === undefined) return [];
      const rows = items.filter((node) => node !== lead && node.dataset.threadGroup === id);
      const layer = createFoldLayer(document, box, 11);
      // The lifted row follows the pointer with no transition, so its branch has its own layer.
      // The open thread's bright line runs over the dim ones, whichever of the two is lifted.
      const leadLayer = createFoldLayer(
        document,
        box,
        lead.dataset.openThread === undefined ? 10 : 12,
      );
      const branches = rows.flatMap((row) => {
        const piece = createRailPiece(row, box);
        if (piece) layer.append(piece);
        return piece ? [{ row, piece }] : [];
      });
      const leadPiece = createRailPiece(lead, box);
      if (leadPiece) leadLayer.append(leadPiece);
      const backLayer = createFoldLayer(document, box, -1);
      const fill = createGroupFill(heading, box);
      if (fill) backLayer.append(fill);
      host.append(backLayer, layer, leadLayer);
      return [{ id, heading, layer, leadLayer, branches, leadPiece, backLayer, fill, reach: 0 }];
    });
    const size = (node: HTMLElement, box: { top: number; width: number; height: number }) =>
      Object.assign(node.style, {
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    const layout = () => {
      const listHeight = parent.offsetHeight;
      for (const group of groups) {
        const { heading, layer, leadLayer, branches, leadPiece, backLayer, fill } = group;
        const edge = heading.offsetTop + heading.offsetHeight;
        const measured = branches.map(({ row, piece }) => ({
          piece,
          top: row.offsetTop - edge,
          width: row.offsetWidth,
          height: row.offsetHeight,
        }));
        const leadTop = lead.offsetTop - edge;
        const leadHeight = lead.offsetHeight;
        const bottom = Math.max(0, ...measured.map(({ top, height }) => top + height));
        // Room for the gap and the lifted row. Past the list's end it would add scroll range.
        const height = Math.max(0, Math.min(bottom + 2 * leadHeight, listHeight - edge));
        // Past the slot under its last row, the lifted row has left the group.
        // The rows close up over a member's own place, so that slot is a row higher for one.
        const slot = leadTop >= 0 && leadTop < bottom ? bottom - leadHeight : bottom;
        group.reach = slot + leadHeight * 0.75 - leadTop;
        for (const node of [layer, leadLayer, backLayer]) {
          node.style.left = `${heading.offsetLeft}px`;
          size(node, { top: edge, width: heading.offsetWidth, height });
        }
        for (const { piece, ...box } of measured) size(piece, box);
        if (fill) size(fill, { top: 0, width: heading.offsetWidth, height });
        if (leadPiece)
          size(leadPiece, { top: leadTop, width: heading.offsetWidth, height: leadHeight });
      }
    };
    let target: string | null = null;
    const sync = (nextTarget: string | null) => {
      target = nextTarget;
      for (const {
        id,
        heading,
        layer,
        leadLayer,
        branches,
        leadPiece,
        reach,
        backLayer,
        fill,
      } of groups) {
        const ride = dragOffset(heading);
        layer.style.transform = leadLayer.style.transform = `translateY(${ride}px)`;
        layer.style.transition = heading.style.transition;
        layer.style.visibility = heading.style.visibility;
        if (fill) {
          // As tall as the rows the group shows, with the slot it holds open for the lifted one.
          const shown = branches.filter(({ row }) => row.style.visibility !== "hidden");
          const bottom = [...shown.map(({ row }) => row), ...(target === id ? [lead] : [])].reduce(
            (sum, row) => sum + row.offsetHeight + 1,
            0,
          );
          backLayer.style.transform = layer.style.transform;
          backLayer.style.transition = layer.style.transition;
          backLayer.style.visibility = layer.style.visibility;
          // The first pass puts it over the block it replaces, so only later ones glide.
          fill.style.transition = fill.style.transform
            ? `transform ${SIDEBAR_MOTION.duration}ms ${SIDEBAR_MOTION.easing}`
            : "none";
          fill.style.transform = `translateY(${bottom - fill.offsetHeight}px)`;
        }
        for (const { row, piece } of branches) {
          piece.style.transform = `translateY(${dragOffset(row) - ride}px)`;
          piece.style.transition = row.style.transition;
          piece.style.visibility = row.style.visibility;
        }
        leadLayer.style.visibility =
          target === id && dragOffset(lead) - ride <= reach ? "visible" : "hidden";
        if (leadPiece) {
          leadPiece.style.transform = `translateY(${dragOffset(lead) - ride}px)`;
          leadPiece.style.transition = lead.style.transition;
        }
      }
    };
    const observer = new MutationObserver(() => sync(target));
    for (const node of [
      lead,
      ...groups.flatMap((g) => [g.heading, ...g.branches.map((b) => b.row)]),
    ])
      observer.observe(node, { attributes: true, attributeFilter: ["style"] });
    return {
      lead,
      nodes,
      layout,
      sync,
      stop: () => {
        observer.disconnect();
        host.replaceChildren();
      },
    };
  };

  return {
    /** Shows the groups' lines around a lifted thread, which joins `target`. Null ends it. */
    followDrag(drag: { readonly key: string; readonly target: string | null } | null) {
      const host = lineHost();
      const lead =
        drag &&
        parent.querySelector<HTMLElement>(
          `:scope > [data-thread-item="${CSS.escape(drag.key)}"]:not([aria-hidden])`,
        );
      if (!drag || !host || !lead || disposed) {
        following?.stop();
        following = null;
        return;
      }
      const same =
        following?.lead === lead &&
        following.nodes.length === parent.children.length &&
        following.nodes.every((node, index) => node === parent.children[index]);
      if (!same) {
        following?.stop();
        following = startFollowing(lead, host);
      }
      following!.layout();
      following!.sync(drag.target);
    },
    /** `folds` marks a pass where groups or shelves opened or closed. */
    update(animate: boolean, folds = { groups: false, shelves: false }) {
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
          .filter(
            (node): node is HTMLElement =>
              node instanceof HTMLElement && !exiting.has(node) && !isLayer(node),
          )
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
      const shelvesIn = positions !== null && folds.shelves ? shelfRows(positions, next) : null;
      const shelvesOut = positions !== null && folds.shelves ? shelfRows(next, positions) : null;
      if (shelvesIn && shelvesOut) {
        for (const shelves of [shelvesIn, shelvesOut])
          for (const rows of shelves.values()) fadeCount -= rows.length;
      }
      const kept = (node: HTMLElement) => next.has(node) && !crossed.has(node);
      const shouldAnimate =
        animate &&
        positions !== null &&
        !reducedMotion?.matches &&
        (folds.groups || fadeCount <= MAX_FADED_ROWS_PER_UPDATE);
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
      const folded =
        shouldAnimate && (folds.groups || folds.shelves)
          ? fold(positions!, next, shift, passesViewport, {
              groups: folds.groups,
              shelvesIn,
              shelvesOut,
            })
          : null;
      const nextOrder = [...next.keys()];
      const oldOrder = positions === null ? [] : [...positions.keys()];
      /**
       * How far a row that comes or goes travels with the rows around it. It follows whichever
       * neighbor moves less, or it would slide over that one.
       */
      const ridingDelta = (
        order: readonly HTMLElement[],
        index: number,
        retained: (node: HTMLElement) => boolean,
      ) => {
        const neighbor = (step: 1 | -1) => {
          for (let cursor = index + step; order[cursor]; cursor += step) {
            const node = order[cursor]!;
            const delta = movedDelta.get(node);
            if (delta !== undefined) return delta;
            if (retained(node)) return remainingOffset(node);
          }
          return undefined;
        };
        const above = neighbor(-1);
        const below = neighbor(1);
        if (above === undefined) return undefined;
        return below !== undefined && Math.abs(below) < Math.abs(above) ? below : above;
      };
      if (!shouldAnimate) clearFades();
      else {
        for (const [node, position] of next) {
          const previousTop = crossed.has(node) ? undefined : positions!.get(node)?.top;
          if (previousTop === undefined || previousTop + shift === position.top) continue;
          movedDelta.set(node, previousTop + remainingOffset(node) - position.top + shift);
        }
        for (const [node, position] of positions!) {
          if (kept(node) || folded?.has(node)) continue;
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
        drawLines(next, movedDelta, passesViewport);
        for (const [index, node] of nextOrder.entries()) {
          const position = next.get(node)!;
          const previousTop = positions!.get(node)?.top;
          if (folded?.has(node)) continue;
          if (previousTop === undefined || crossed.has(node)) {
            if (position.height > 0) {
              const delta = ridingDelta(
                nextOrder,
                index,
                (n) => positions!.has(n) && !crossed.has(n),
              );
              const travel = delta === undefined ? -rowTravel(position.height) : delta;
              if (!passesViewport(position.top, travel, position.height)) continue;
              const animation = node.animate(
                [
                  { opacity: 0, transform: `translateY(${travel}px)` },
                  { opacity: 1, transform: "translateY(0px)" },
                ],
                SIDEBAR_MOTION,
              );
              enter(node, animation, travel);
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
          const { lead } = released;
          const front = lead ? next.get(lead) : undefined;
          const order = [...next.keys()];
          const { lifted } = released;
          const hold = lifted.some((node) => node.dataset.threadGroupHeading !== undefined)
            ? holdLiftedRow
            : holdFrontCard;
          for (const node of lifted) if (next.has(node)) hold(node);
          drawLines(
            next,
            new Map(
              [...next].flatMap(([node, { top }]) => {
                const from = released!.tops.get(node);
                return from === undefined ? [] : [[node, from - top] as const];
              }),
            ),
            passesViewport,
          );
          for (const [node, position] of next) {
            const top = released.tops.get(node);
            if (top === undefined) continue;
            const offset = top - position.top;
            if (!passesViewport(position.top, offset, position.height)) continue;
            if (lead && front && node.dataset.dragStacked !== undefined) {
              const animation = foldRow(node, {
                direction: "out",
                offset: null,
                front: offset,
                height: position.height,
                frontHeight: front.height,
                rank: Math.abs(order.indexOf(node) - order.indexOf(lead)) - 1,
                look: null,
              });
              enter(node, animation, offset);
            } else move(node, offset);
          }
        }
        for (const node of released.tops.keys()) delete node.dataset.dragStacked;
        released = null;
      }
      positions = next;
      if (scroller !== null) scrollTop = scroller.scrollTop;
    },
    release(labelHeight: number) {
      suspend();
      const offset = Math.min(labelHeight, scroller?.scrollTop ?? 0);
      const origin = parent.getBoundingClientRect().top + offset;
      const lead = parent.querySelector<HTMLElement>(":scope > [data-drag-stack='lead']");
      const stack = lead?.getBoundingClientRect();
      for (const node of parent.querySelectorAll<HTMLElement>(":scope > [data-drag-stack='rest']"))
        node.dataset.dragStacked = "";
      released = {
        tops: new Map(
          Array.from(parent.children)
            .filter(
              (node): node is HTMLElement =>
                node instanceof HTMLElement && !exiting.has(node) && !isLayer(node),
            )
            .map((node) => [
              node,
              (stack && node.dataset.dragStack === "rest" ? stack : node.getBoundingClientRect())
                .top - origin,
            ]),
        ),
        scrollTop: (scroller?.scrollTop ?? 0) - offset,
        lead,
        lifted: [...parent.querySelectorAll<HTMLElement>(":scope > [data-lifted]")],
      };
    },
    /** Slides the rest of a selection behind the row that was picked up. */
    gather(leadKey: string, keys: ReadonlySet<string>) {
      if (reducedMotion?.matches) return;
      const rows = Array.from(parent.children).filter(
        (node): node is HTMLElement =>
          node instanceof HTMLElement && keys.has(node.dataset.threadItem ?? ""),
      );
      const leadIndex = rows.findIndex((row) => row.dataset.threadItem === leadKey);
      const lead = rows[leadIndex];
      if (!lead) return;
      for (const [index, row] of rows.entries()) {
        const rank = Math.abs(index - leadIndex) - 1;
        if (row === lead || rank >= MAX_GATHERED_ROWS || row.offsetHeight === 0) continue;
        const top = row.offsetTop - lead.offsetTop;
        const clone = cloneRow(row, {
          top,
          left: row.offsetLeft - lead.offsetLeft,
          width: row.offsetWidth,
          height: row.offsetHeight,
        });
        const layer = parent.ownerDocument.createElement("div");
        layer.setAttribute("aria-hidden", "true");
        Object.assign(layer.style, { position: "absolute", inset: "0", zIndex: String(-1 - rank) });
        layer.append(clone);
        lead.append(layer);
        gathering.add(layer);
        foldRow(clone, {
          direction: "in",
          offset: 0,
          front: -top,
          height: row.offsetHeight,
          frontHeight: lead.offsetHeight,
          rank,
          look: null,
        }).addEventListener(
          "finish",
          () => {
            layer.remove();
            gathering.delete(layer);
          },
          { once: true },
        );
      }
    },
    suspend,
    dispose() {
      suspend();
      following?.stop();
      following = null;
      scroller?.removeEventListener("scroll", trackScroll);
      parent.style.paddingBottom = originalPaddingBottom;
      disposed = true;
    },
  };
}
