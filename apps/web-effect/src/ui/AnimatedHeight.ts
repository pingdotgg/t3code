import type * as View from "effect/ui/View";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { mergeClasses } from "./internal.ts";

// apps/web's AnimatedHeight: the box takes its content's measured height, so a content change
// runs one CSS height transition. Content is clipped only while that transition runs.

/**
 * Follows the first child's size and writes it as the box's height. The first measure only sets
 * the height; each later change starts one transition. `transitionend` ends the clipping.
 */
export const FollowContentHeight = Mount.makeStream(
  "FollowContentHeight",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let height: number | null = null;
          const content = node.firstElementChild;
          const measure = () => {
            if (!(content instanceof HTMLElement)) return;
            const next = Math.ceil(content.scrollHeight || content.getBoundingClientRect().height);
            if (next === height) return;
            // No transition (reduced motion) sends no transitionend, so it must not clip.
            const animate =
              height !== null && Number.parseFloat(getComputedStyle(node).transitionDuration) > 0;
            height = next;
            node.style.height = `${next}px`;
            node.style.overflow = animate ? "clip" : "visible";
          };
          const onTransitionEnd = (event: TransitionEvent) => {
            if (event.target === node && event.propertyName === "height") {
              node.style.overflow = "visible";
            }
          };
          // A pop-out's own window reports its resizes; the main window's reports them late.
          const observer = new (node.ownerDocument.defaultView ?? window).ResizeObserver(measure);
          if (content instanceof Element) observer.observe(content);
          node.addEventListener("transitionend", onTransitionEnd);
          measure();
          return { observer, onTransitionEnd };
        }),
        ({ observer, onTransitionEnd }) =>
          Effect.sync(() => {
            observer.disconnect();
            node.removeEventListener("transitionend", onTransitionEnd);
          }),
      ),
    ),
);

/** A box whose height eases to its content's; reduced motion makes the change instant. */
export const Root = <M, R = never>(
  h: Html.H<M>,
  options: { readonly children: View.Input<M, R> },
) =>
  h.div
    .attr("data-slot", "animated-height")
    .class(
      mergeClasses(
        "transition-[height] duration-200 ease-out motion-reduce:transition-none [overflow-clip-margin:2px]",
      ),
    )
    .onMount(FollowContentHeight({}))
    .children(h.div.children(options.children));
