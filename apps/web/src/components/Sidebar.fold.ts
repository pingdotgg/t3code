/** One curve for everything that moves in the list, so rows, gaps and stacks move as one. */
export const SIDEBAR_MOTION = { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };

/** Cards drawn behind a stack's front card, however many threads it holds. */
export const MAX_STACK_EDGES = 2;
/** How far each card behind shows below the one in front, and how much narrower it is, in rem. */
export const STACK_EDGE_REM = { drop: 0.25, inset: 0.375 };

const SURFACE = "[data-sidebar-row]";
const CONNECTOR = "[data-group-connector]";
const EDGES = "[data-stack-edges]";
const HOLD = "sidebar-fold-hold";
const EDGE_COLOR =
  "var(--group-card-edge, color-mix(in srgb, var(--color-sidebar-foreground) 18%, var(--color-sidebar)))";
const CARD_COLOR =
  "var(--group-card, color-mix(in srgb, var(--color-sidebar-foreground) 9%, var(--color-sidebar)))";

const rem = (node: HTMLElement) =>
  Number.parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize);

/** Where the card at `rank` behind a front card rests, relative to that card's own box. */
function stackedPose(node: HTMLElement, height: number, frontHeight: number, rank: number) {
  const depth = Math.min(rank, MAX_STACK_EDGES - 1) + 1;
  const unit = rem(node);
  const surface = node.querySelector<HTMLElement>(SURFACE);
  const width = surface?.offsetWidth || node.offsetWidth || 1;
  const scale = 1 - (2 * STACK_EDGE_REM.inset * unit * depth) / width;
  const center = (surface?.offsetLeft ?? 0) + width / 2;
  return { y: frontHeight - height + STACK_EDGE_REM.drop * unit * depth, scale, center };
}

/** The solid color that `color` shows over a solid `backdrop`. */
function over(color: string, backdrop: string) {
  // A computed color names its alpha only when it is not opaque.
  const alpha = /^rgba|\//.test(color) ? Number(/([\d.]+)\)$/.exec(color)?.[1] ?? 0) : 1;
  if (alpha === 0) return backdrop;
  if (alpha === 1) return color;
  return `color-mix(in srgb, rgb(from ${color} r g b / 1) ${alpha * 100}%, ${backdrop})`;
}

/** The solid color behind a row. Themes can layer translucent colors under the sidebar. */
export function backdropOf(node: HTMLElement): string {
  const parent = node.parentElement;
  if (!parent) return "var(--color-sidebar)";
  const style = getComputedStyle(parent);
  // The noise of `surface-grain` lightens a surface by about this much.
  const color =
    parent.classList.contains("surface-grain") && !/^rgba|\//.test(style.backgroundColor)
      ? `color-mix(in srgb, rgb(188 188 188) 1.75%, ${style.backgroundColor})`
      : style.backgroundColor;
  return /^rgba|\//.test(color) ? over(color, backdropOf(parent)) : color;
}

/** The solid color a row shows at rest: the backdrop, with the tint of its group over it. */
const restingColorOf = (node: HTMLElement) =>
  over(getComputedStyle(node, "::before").backgroundColor, backdropOf(node));

/** What a fold turned around midway starts from: how the row looks at that moment. */
export function currentLook(node: HTMLElement) {
  const surface = node.querySelector(SURFACE);
  if (!surface) return null;
  const { backgroundColor, boxShadow } = getComputedStyle(surface);
  return {
    scale: new DOMMatrixReadOnly(getComputedStyle(node).transform).a,
    card: { backgroundColor, boxShadow },
  };
}
type Look = ReturnType<typeof currentLook>;

/** Rows have no background of their own, so they turn into solid cards while they overlap. */
function paintCard(node: HTMLElement, direction: "in" | "out", look: Look) {
  const clear = { backgroundColor: "transparent", boxShadow: "inset 0 0 0 1px transparent" };
  const card = { backgroundColor: CARD_COLOR, boxShadow: `inset 0 0 0 1px ${EDGE_COLOR}` };
  // Clear only at the open end, where the rows no longer overlap.
  const frames =
    direction === "in"
      ? [look?.card ?? clear, { ...card, offset: 0.15 }, card]
      : [
          look?.card ?? card,
          { ...card, backgroundColor: restingColorOf(node), offset: 0.85 },
          clear,
        ];
  node.querySelector(SURFACE)?.animate(frames, SIDEBAR_MOTION);
}

/**
 * Slides a row between `offset` from its place and its spot in the stack behind a front card.
 * `front` is that card's top relative to the row's place.
 */
export function foldRow(
  node: HTMLElement,
  input: {
    readonly direction: "in" | "out";
    readonly offset: number | null;
    readonly front: number;
    readonly height: number;
    readonly frontHeight: number;
    readonly rank: number;
    readonly look: Look;
  },
) {
  const pose = stackedPose(node, input.height, input.frontHeight, input.rank);
  // The nearest row lies on top of the ones behind it, and all of them under the front card.
  const zIndex = String(9 - Math.min(input.rank, 8));
  const transformOrigin = `${pose.center}px 100%`;
  const stacked = {
    transform: `translateY(${input.front + pose.y}px) scaleX(${pose.scale})`,
    transformOrigin,
    zIndex,
  };
  const spread = {
    transform: `translateY(${input.direction === "in" ? (input.offset ?? 0) : 0}px) scaleX(${input.direction === "in" ? (input.look?.scale ?? 1) : 1})`,
    transformOrigin,
    zIndex,
  };
  paintCard(node, input.direction, input.look);
  if (input.direction === "in") return node.animate([spread, stacked], SIDEBAR_MOTION);
  const start =
    input.offset === null
      ? stacked
      : {
          ...stacked,
          transform: `translateY(${input.offset}px) scaleX(${input.look?.scale ?? pose.scale})`,
        };
  return node.animate([start, spread], SIDEBAR_MOTION);
}

/** Keeps the front card above the rows that move behind it, and solid while they do. */
export function holdFrontCard(node: HTMLElement) {
  const surface = node.querySelector<HTMLElement>(SURFACE);
  if (!surface) return;
  // A fold turned around midway still holds the card, which hides the color it has of its own.
  for (const animation of surface.getAnimations()) if (animation.id === HOLD) animation.cancel();
  const color = getComputedStyle(surface).backgroundColor;
  const solid = { backgroundColor: over(color, restingColorOf(node)) };
  surface.animate([solid, solid], { ...SIDEBAR_MOTION, id: HOLD });
  node.animate([{ zIndex: "10" }, { zIndex: "10" }], SIDEBAR_MOTION);
  // The rows become these edges, so the edges show only once the rows are there.
  node
    .querySelector(EDGES)
    ?.animate([{ opacity: 0 }, { opacity: 0, offset: 0.95 }, { opacity: 1 }], SIDEBAR_MOTION);
}

/** Keeps a dropped group solid and above the rows it passes on its way to its place. */
export const holdLiftedRow = (node: HTMLElement) => {
  const solid = { backgroundColor: backdropOf(node), zIndex: "10" };
  node.animate([solid, solid], SIDEBAR_MOTION);
};

export const slide = (node: HTMLElement, from: number, to: number) =>
  node.animate(
    [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }],
    SIDEBAR_MOTION,
  );

/** How far a transform moves a node now. */
export const currentSlide = (node: HTMLElement) =>
  new DOMMatrixReadOnly(getComputedStyle(node).transform).m42;

type Box = { top: number; left: number; width: number; height: number };

const place = (node: HTMLElement, box: Box) =>
  Object.assign(node.style, {
    position: "absolute",
    top: `${box.top}px`,
    left: `${box.left}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  });

/**
 * A box that starts at a heading's lower edge and cuts off what slides past it. The cut itself
 * never animates: browsers run transforms and `clip-path` on different threads, so an animated
 * cut trails the row it belongs to and the row shows over the heading.
 */
export function createFoldLayer(document: Document, box: Box, zIndex: number) {
  const layer = document.createElement("li");
  layer.setAttribute("aria-hidden", "true");
  layer.dataset.foldLayer = "";
  layer.inert = true;
  place(layer, box);
  Object.assign(layer.style, {
    overflow: "hidden",
    pointerEvents: "none",
    listStyle: "none",
    zIndex: String(zIndex),
  });
  return layer;
}

/**
 * A row's branch with the rail that joins it to the heading. Each row brings the whole rail above
 * it, so the rows of a group draw one unbroken line wherever they are.
 */
export function createRailPiece(row: HTMLElement, box: Box) {
  const connector = row.querySelector(`:scope > ${CONNECTOR}`)?.cloneNode(true);
  if (!(connector instanceof HTMLElement)) return null;
  connector.style.overflow = "visible";
  const [line, open] = connector.querySelectorAll("path");
  line?.setAttribute("d", "M.5 -9999V-6.5Q.5 .5 7.5 .5");
  // Only the open thread's own branch is bright, and it brings the bright rail with it.
  open?.remove();
  const isOpen = row.dataset.openThread !== undefined;
  if (isOpen) line?.setAttribute("class", "sidebar-group-connector-open");
  const piece = row.ownerDocument.createElement("div");
  place(piece, box);
  if (isOpen) piece.style.zIndex = "1";
  // The piece sits outside its row, so it takes the group's color along.
  piece.classList.add(...tintClasses(row));
  piece.append(connector);
  return piece;
}

const tintClasses = (node: HTMLElement) =>
  [...node.classList].filter((name) => name.includes("group-tint"));

/** The color block behind a group's rows, or null for a group without a color. */
export function createGroupFill(heading: HTMLElement, box: Box) {
  const tint = tintClasses(heading);
  if (tint.length === 0) return null;
  const fill = heading.ownerDocument.createElement("div");
  fill.classList.add("sidebar-group-fill", "rounded-b-md", ...tint);
  place(fill, box);
  return fill;
}

/** An empty copy of a row, which draws the tint a group has behind its rows. */
export function createTintBlock(row: HTMLElement, box: Box) {
  const block = row.cloneNode(false) as HTMLElement;
  for (const name of ["id", "data-thread-item", "data-folding"]) block.removeAttribute(name);
  block.removeAttribute("style");
  place(block, box);
  block.style.contentVisibility = "visible";
  return block;
}
