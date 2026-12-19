import { Mount } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/**
 * apps/web observeVisibleAnimation: CSS animations keyed on `--visible-animation-state` run only
 * while the element is on screen, the tab is visible and motion isn't reduced. A continuously
 * repainting shimmer off screen or in a hidden tab would otherwise peg the GPU.
 */
export const ObserveVisibleAnimation = Mount.makeStream(
  "ObserveVisibleAnimation",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            let intersecting = false;
            const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
            const update = () => {
              const running =
                intersecting && document.visibilityState === "visible" && !reducedMotion.matches;
              node.style.setProperty("--visible-animation-state", running ? "running" : "paused");
              node.style.setProperty(
                "--visible-animation-will-change",
                running ? "transform" : "auto",
              );
            };
            const observer = new IntersectionObserver((entries) => {
              for (const entry of entries) intersecting = entry.isIntersecting;
              update();
            });
            update();
            observer.observe(node);
            reducedMotion.addEventListener("change", update);
            document.addEventListener("visibilitychange", update);
            return () => {
              observer.disconnect();
              reducedMotion.removeEventListener("change", update);
              document.removeEventListener("visibilitychange", update);
            };
          }),
          (stop) => Effect.sync(stop),
        );
      }),
    ),
);
