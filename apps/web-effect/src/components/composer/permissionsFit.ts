import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";

// apps/web's resolveRestingComposerControlsLayout: 1px of slack before a hidden control comes back,
// so natural-width jitter cannot flip it in and out.
const SLACK_PX = 1;

const outerWidth = (element: Element) => {
  const width = element.getBoundingClientRect().width;
  if (width === 0) return 0;
  const style = getComputedStyle(element);
  return (
    width +
    (Number.parseFloat(style.marginInlineStart) || 0) +
    (Number.parseFloat(style.marginInlineEnd) || 0)
  );
};

/** apps/web's providerModelPickerNaturalWidth: the picker with its label untruncated. */
const naturalWidth = (element: HTMLElement) => {
  const width = outerWidth(element);
  const label = element.querySelector<HTMLElement>("[data-chat-provider-model-picker-label]");
  if (width === 0 || label === null) return width;
  const labelMax = Number.parseFloat(getComputedStyle(label).maxWidth);
  const hidden = Math.max(
    0,
    Math.min(label.scrollWidth, Number.isFinite(labelMax) ? labelMax : Infinity) -
      label.clientWidth,
  );
  const max = Number.parseFloat(getComputedStyle(element).maxWidth);
  return Math.min(width + hidden, Number.isFinite(max) ? max : Infinity);
};

/** The row's flex items: a `display: contents` wrapper (a keyed model picker) lays out its children. */
const laidOutChildren = (element: Element, readStyle: boolean): ReadonlyArray<HTMLElement> =>
  [...element.children].flatMap((child) =>
    !(child instanceof HTMLElement)
      ? []
      : child.classList.contains("contents") ||
          child.style.display === "contents" ||
          (readStyle && getComputedStyle(child).display === "contents")
        ? laidOutChildren(child, readStyle)
        : [child],
  );

/**
 * apps/web's controlBlockWidths for the chip: its width with the label and with the icon alone.
 * A compact chip's label is out of flow but keeps its width; the resting chip has no measured label.
 */
const chipStepWidths = (chip: HTMLElement) => {
  const width = outerWidth(chip);
  const label = chip.querySelector<HTMLElement>("[data-composer-control-label]");
  if (label === null) return { natural: width, iconOnly: width };
  const gap = Number.parseFloat(getComputedStyle(label.parentElement ?? label).columnGap) || 0;
  if (getComputedStyle(label).position === "absolute") {
    return { natural: width + label.scrollWidth + gap, iconOnly: width };
  }
  return { natural: width, iconOnly: width - label.getBoundingClientRect().width - gap };
};

const contentWidth = (element: HTMLElement) => {
  const style = getComputedStyle(element);
  return (
    element.clientWidth -
    (Number.parseFloat(style.paddingInlineStart) || 0) -
    (Number.parseFloat(style.paddingInlineEnd) || 0)
  );
};

/**
 * apps/web's useRestingComposerControlsLayout: whether the permissions chip fits beside the model
 * picker at its natural width, fits as its icon alone, or moves into "More composer controls". `host` gives the row's
 * width: the row itself in the footer, its parent in the resting row, which sizes to its content.
 */
export const MeasurePermissionsFit = Mount.makeStream(
  "MeasurePermissionsFit",
  { args: { host: Schema.Literals(["self", "parent"]) } },
  (node: HTMLElement, args) =>
    Stream.callback<{ readonly overflow: boolean; readonly compact: boolean }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const view = node.ownerDocument.defaultView ?? window;
          const host = args.host === "self" ? node : (node.parentElement ?? node);
          // apps/web's resting-controls steps: 0 the full chip, 1 its icon alone, 2 the "…" menu.
          let step: number | null = null;
          const measure = () => {
            const width = contentWidth(host);
            // A kept-alive thread in the background measures 0; its last layout stands.
            if (width === 0) return;
            const chip = node.querySelector<HTMLElement>(":scope > [data-permissions-chip]");
            const menu = node.querySelector<HTMLElement>(":scope > [data-permissions-overflow]");
            if (chip === null || menu === null) return;
            const gap = Number.parseFloat(getComputedStyle(node).columnGap) || 0;
            let fixed = 0;
            let count = 0;
            for (const child of laidOutChildren(node, true)) {
              if (child === chip || child === menu) continue;
              const childWidth = naturalWidth(child);
              if (childWidth === 0) continue;
              fixed += childWidth;
              count += 1;
            }
            const chipWidths = chipStepWidths(chip);
            const widths = [chipWidths.natural, chipWidths.iconOnly, outerWidth(menu)];
            let next = 0;
            while (
              next < 2 &&
              fixed + gap * count + (widths[next] ?? 0) >
                width - (step !== null && next < step ? SLACK_PX : 0)
            ) {
              next += 1;
            }
            if (next !== step) {
              step = next;
              Queue.offerUnsafe(queue, { overflow: next === 2, compact: next === 1 });
            }
          };
          const resize = new view.ResizeObserver(measure);
          const observe = () => {
            resize.disconnect();
            resize.observe(host);
            resize.observe(node);
            for (const child of laidOutChildren(node, false)) resize.observe(child);
            const label = node.querySelector("[data-chat-provider-model-picker-label]");
            if (label !== null) resize.observe(label);
            const chipLabel = node.querySelector("[data-composer-control-label]");
            if (chipLabel !== null) resize.observe(chipLabel);
            // Each newly observed element reports after layout, before paint; measuring here would
            // force a layout of the composer while it is being built.
          };
          // A new model name or mode swaps the row's elements, which the observer must follow.
          const mutations = new view.MutationObserver(observe);
          mutations.observe(node, { childList: true, subtree: true, characterData: true });
          node.ownerDocument.fonts?.addEventListener("loadingdone", measure);
          observe();
          return { resize, mutations, measure };
        }),
        ({ resize, mutations, measure }) =>
          Effect.sync(() => {
            resize.disconnect();
            mutations.disconnect();
            node.ownerDocument.fonts?.removeEventListener("loadingdone", measure);
          }),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);
