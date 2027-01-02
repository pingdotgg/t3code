import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// apps/web BranchPicker's onEndReached, for the ref pickers that read more refs page by page.

/** The list's end scrolled into view. */
export const ObserveRefsEnd = Mount.makeStream(
  "ObserveRefsEnd",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (typeof IntersectionObserver === "undefined") return () => {};
          const observer = new IntersectionObserver((entries) => {
            if (entries.at(-1)?.isIntersecting === true) Queue.offerUnsafe(queue, undefined);
          });
          observer.observe(node);
          return () => observer.disconnect();
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);
