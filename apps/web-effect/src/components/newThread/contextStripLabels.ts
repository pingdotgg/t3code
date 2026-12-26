import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";

/** apps/web's ADD_TO_MACHINE_LABEL_CLASS: the action reads quieter than the machines. */
export const ADD_TO_MACHINE_LABEL =
  "flex min-w-0 items-center gap-1.5 opacity-55 in-data-highlighted:opacity-100 in-data-popup-open:opacity-100";

/** apps/web's ComposerControl at size xs: a control in the composer's context strip. */
export const STRIP_CONTROL =
  "relative inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-(--control-radius) border border-transparent px-1.75 text-sm font-normal text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 data-popup-open:bg-accent data-popup-open:text-foreground sm:h-6 sm:text-xs [&_svg]:size-3 [&_svg]:shrink-0";

/** A strip control that cannot change, such as a started thread's machine. */
export const LOCKED_ROW =
  "inline-flex h-7 min-w-0 max-w-full cursor-default items-center gap-1.5 border border-transparent px-1.75 text-sm font-normal text-muted-foreground/70 outline-none sm:h-6 sm:text-xs [&_svg]:size-3 [&_svg]:shrink-0";

const LABEL_SELECTOR = "[data-composer-label]";
const MOTION_DURATION_MS = 180;
const MOTION_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
// apps/web's CONTEXT_STRIP_COMPACT_EXPAND_HYSTERESIS_PX: labels return only with room to spare.
const EXPAND_HYSTERESIS_PX = 16;

/** apps/web's resolveContextStripLabelsCompact. */
export const labelsCompact = (input: {
  readonly compact: boolean;
  readonly neededWidth: number;
  readonly availableWidth: number;
}) =>
  input.compact
    ? input.neededWidth > input.availableWidth - EXPAND_HYSTERESIS_PX
    : input.neededWidth > input.availableWidth;

const px = (value: string) => Number.parseFloat(value) || 0;

/** A hidden or squeezed label's scrollWidth loses its tail, so its text is measured instead. */
const labelTextWidth = (label: HTMLElement, range: Range) => {
  const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
  let width = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    width += range.getBoundingClientRect().width;
  }
  const motion = label.querySelector<HTMLElement>("[data-composer-label-motion]");
  const maxWidth = motion ? Number.parseFloat(getComputedStyle(motion).maxWidth) : NaN;
  return Number.isFinite(maxWidth) ? Math.min(width, maxWidth) : width;
};

/** A `display: contents` wrapper has no box of its own; its children are laid out in its place. */
const laidOutChildren = (element: Element): ReadonlyArray<HTMLElement> =>
  [...element.children].flatMap((child) =>
    !(child instanceof HTMLElement)
      ? []
      : getComputedStyle(child).display === "contents"
        ? laidOutChildren(child)
        : [child],
  );

const contentWidth = (parent: Element) => {
  const gap = px(getComputedStyle(parent).columnGap);
  let width = 0;
  let counted = 0;
  for (const child of laidOutChildren(parent)) {
    if (child.offsetWidth === 0) continue;
    const style = getComputedStyle(child);
    if (style.position === "absolute" || style.position === "fixed") continue;
    width += child.offsetWidth + px(style.marginInlineStart) + px(style.marginInlineEnd);
    counted += 1;
  }
  return width + gap * Math.max(0, counted - 1);
};

/** What the strip's controls need with every label at its natural width. */
const neededWidth = (strip: HTMLElement) => {
  let needed = 0;
  let groups = 0;
  for (const child of strip.children) {
    const width = contentWidth(child);
    if (width <= 1) continue;
    groups += 1;
    needed += width;
  }
  needed += px(getComputedStyle(strip).columnGap) * Math.max(0, groups - 1);
  const range = document.createRange();
  for (const label of strip.querySelectorAll<HTMLElement>(LABEL_SELECTOR)) {
    needed += Math.max(0, labelTextWidth(label, range) - label.getBoundingClientRect().width);
  }
  return needed;
};

const animateLabelWidths = (
  previous: ReadonlyMap<HTMLElement, DOMRect>,
  animations: Map<HTMLElement, Animation>,
) => {
  for (const animation of animations.values()) animation.cancel();
  animations.clear();
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const [label, rect] of previous) {
    if (!label.isConnected) continue;
    const next = label.getBoundingClientRect().width;
    if (Math.abs(rect.width - next) < 0.5) continue;
    const animation = label.animate(
      [
        { width: `${rect.width}px`, maxWidth: `${rect.width}px` },
        { width: `${next}px`, maxWidth: `${next}px` },
      ],
      { duration: MOTION_DURATION_MS, easing: MOTION_EASING, fill: "backwards" },
    );
    animations.set(label, animation);
    animation.addEventListener(
      "finish",
      () => {
        if (animations.get(label) === animation) animations.delete(label);
      },
      { once: true },
    );
  }
};

/**
 * apps/web's useLabelsOverflow: the composer context strip's labels collapse to their icons once
 * they stop fitting, and come back when there is room. `data-compact` on the strip is the state;
 * the labels read it through `group-data-[compact]/composer-context`. The strip is measured when
 * it, a control group or a label resizes, when its text or children change, and when fonts load.
 */
export const CollapseContextStripLabels = Mount.make(
  "CollapseContextStripLabels",
  { args: {} },
  (strip: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const animations = new Map<HTMLElement, Animation>();
        const measure = () => {
          const width = strip.clientWidth;
          if (width === 0) return;
          const style = getComputedStyle(strip);
          const compact = strip.hasAttribute("data-compact");
          const next = labelsCompact({
            compact,
            neededWidth: neededWidth(strip),
            availableWidth: width - px(style.paddingInlineStart) - px(style.paddingInlineEnd),
          });
          if (next === compact) return;
          const labels = strip.querySelectorAll<HTMLElement>(LABEL_SELECTOR);
          const previous = new Map(
            Array.from(labels, (label) => [label, label.getBoundingClientRect()] as const),
          );
          strip.toggleAttribute("data-compact", next);
          animateLabelWidths(previous, animations);
        };
        const resize = new ResizeObserver(measure);
        const observeSizes = () => {
          resize.disconnect();
          for (const element of [
            strip,
            ...strip.children,
            ...strip.querySelectorAll(LABEL_SELECTOR),
          ]) {
            resize.observe(element);
          }
        };
        observeSizes();
        // Text and control changes alter natural widths without resizing a hidden or squeezed
        // label. Only added or removed elements change the observed set; observing delivers a
        // measure itself.
        const mutations = new MutationObserver((records) => {
          const elementsChanged = records.some((record) =>
            [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element),
          );
          if (elementsChanged) observeSizes();
          else measure();
        });
        mutations.observe(strip, { childList: true, characterData: true, subtree: true });
        document.fonts.addEventListener("loadingdone", measure);
        return () => {
          resize.disconnect();
          mutations.disconnect();
          document.fonts.removeEventListener("loadingdone", measure);
          for (const animation of animations.values()) animation.cancel();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.as(Component.noop)),
);
