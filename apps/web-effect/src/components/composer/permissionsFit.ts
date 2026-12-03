import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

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

const contentWidth = (element: HTMLElement) => {
  const style = getComputedStyle(element);
  return (
    element.clientWidth -
    (Number.parseFloat(style.paddingInlineStart) || 0) -
    (Number.parseFloat(style.paddingInlineEnd) || 0)
  );
};

/**
 * apps/web's useRestingComposerControlsLayout: whether the permissions chip still fits beside the
 * model picker at its natural width, or moves into "More composer controls". `host` gives the row's
 * width: the row itself in the footer, its parent in the resting row, which sizes to its content.
 */
export const MeasurePermissionsFit = Mount.makeStream(
  "MeasurePermissionsFit",
  { args: { host: Schema.Literals(["self", "parent"]) } },
  (node: HTMLElement, args) =>
    Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const view = node.ownerDocument.defaultView ?? window;
          const host = args.host === "self" ? node : (node.parentElement ?? node);
          let overflow: boolean | null = null;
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
            for (const child of node.children) {
              if (child === chip || child === menu || !(child instanceof HTMLElement)) continue;
              const childWidth = naturalWidth(child);
              if (childWidth === 0) continue;
              fixed += childWidth;
              count += 1;
            }
            const needed = fixed + outerWidth(chip) + gap * count;
            const next = needed > width - (overflow === true ? SLACK_PX : 0);
            if (next !== overflow) {
              overflow = next;
              Queue.offerUnsafe(queue, next);
            }
          };
          const resize = new view.ResizeObserver(measure);
          const observe = () => {
            resize.disconnect();
            resize.observe(host);
            resize.observe(node);
            for (const child of node.children) resize.observe(child);
            const label = node.querySelector("[data-chat-provider-model-picker-label]");
            if (label !== null) resize.observe(label);
            measure();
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
