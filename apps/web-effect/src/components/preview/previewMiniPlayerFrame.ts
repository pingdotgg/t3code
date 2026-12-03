import { Mount } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type PreviewMiniPlayerGesture,
  stepPreviewMiniPlayerGesture,
} from "./previewMiniPlayerGesture.ts";
import {
  placePreviewMiniPlayer,
  type PreviewMiniPlayerFrame,
  type PreviewMiniPlayerObstacles,
  type PreviewMiniPlayerPosition,
  type PreviewMiniPlayerResizeDirection,
} from "./previewMiniPlayerLayout.ts";

export const MINI_PLAYER_DRAG_ATTRIBUTE = "data-preview-mini-player-drag";
export const MINI_PLAYER_RESIZE_ATTRIBUTE = "data-preview-mini-player-resize";

interface Placement {
  readonly position: PreviewMiniPlayerPosition | null;
  readonly width: number | null;
}

// For the page's life, as apps/web's previewMiniPlayerStore: per thread, dropped when the player closes.
const placements = new Map<string, Placement>();

export const forgetPreviewMiniPlayerPlacement = (threadId: string) => {
  placements.delete(threadId);
};

const detailsCardObstacle = (
  overlay: HTMLElement,
  bounds: DOMRect,
): PreviewMiniPlayerObstacles["detailsCard"] => {
  const card = overlay
    .closest("[data-thread-view]")
    ?.querySelector<HTMLElement>("[data-thread-details-card]");
  if (!card) return null;
  const rect = card.getBoundingClientRect();
  if (rect.width === 0 || rect.bottom <= bounds.top) return null;
  return {
    left: rect.left - bounds.left,
    right: rect.right - bounds.left,
    bottom: rect.bottom - bounds.top,
  };
};

/**
 * Places the player (the overlay's first child) inside the overlay, which covers the conversation
 * area, and drags it by its header or resizes it from its edges, as apps/web's MiniPlayerShell.
 * The frame is written to the player's style, so a gesture never re-renders the component.
 */
export const FloatPreviewMiniPlayer = Mount.makeStream(
  "FloatPreviewMiniPlayer",
  {
    args: {
      threadId: Schema.String,
      /** The size the player keeps the shape of, header included. */
      sourceWidth: Schema.Number,
      sourceHeight: Schema.Number,
    },
  },
  (overlay: HTMLElement, initial, changes) =>
    Stream.callback<never>(() =>
      Effect.gen(function* () {
        let args = initial;
        let gesture: PreviewMiniPlayerGesture | null = null;
        let frame: PreviewMiniPlayerFrame | null = null;
        const player = () => overlay.firstElementChild as HTMLElement | null;
        const source = () =>
          gesture?.source ?? { width: args.sourceWidth, height: args.sourceHeight };
        const container = () => ({ width: overlay.clientWidth, height: overlay.clientHeight });

        const draw = (next: PreviewMiniPlayerFrame) => {
          const element = player();
          if (!element) return;
          const moved = frame === null || frame.x !== next.x || frame.y !== next.y;
          frame = next;
          element.style.left = `${next.x}px`;
          element.style.top = `${next.y}px`;
          element.style.width = `${next.width}px`;
          element.style.height = `${next.height}px`;
          element.dataset.placed = "";
          // The desktop webview follows its slot on resize and scroll; a move alone is neither.
          if (moved) element.dispatchEvent(new Event("scroll"));
        };

        const layout = () => {
          if (gesture !== null) return;
          const size = container();
          if (size.width === 0 || size.height === 0) return;
          const placement = placements.get(args.threadId) ?? { position: null, width: null };
          draw(
            placePreviewMiniPlayer({
              ...placement,
              source: source(),
              container: size,
              obstacles: {
                composer: null,
                detailsCard: detailsCardObstacle(overlay, overlay.getBoundingClientRect()),
              },
            }),
          );
        };

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next;
            layout();
          }),
        ).pipe(Effect.forkScoped);

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const end = () => {
              const current = gesture;
              if (current === null) return;
              gesture = null;
              const element = player();
              if (element?.hasPointerCapture(current.pointerId)) {
                element.releasePointerCapture(current.pointerId);
              }
              layout();
            };
            const onDown = (event: PointerEvent) => {
              const element = player();
              const target = event.target as Element;
              if (event.button !== 0 || frame === null || !element) return;
              const handle = target.closest(`[${MINI_PLAYER_RESIZE_ATTRIBUTE}]`);
              const direction = (handle?.getAttribute(MINI_PLAYER_RESIZE_ATTRIBUTE) ??
                null) as PreviewMiniPlayerResizeDirection | null;
              if (direction === null) {
                if (!target.closest(`[${MINI_PLAYER_DRAG_ATTRIBUTE}]`)) return;
                if (target.closest("button")) return;
              }
              end();
              gesture = {
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                pointerX: event.clientX,
                pointerY: event.clientY,
                frame,
                direction,
                source: source(),
                moved: false,
              };
              element.setPointerCapture(event.pointerId);
              event.preventDefault();
            };
            const onMove = (event: PointerEvent) => {
              const current = gesture;
              if (current === null) return;
              const step = stepPreviewMiniPlayerGesture(current, event, container());
              if (step.kind === "ignore") return;
              if (step.kind === "end") return end();
              if (!current.moved) gesture = { ...current, moved: true };
              const placement = placements.get(args.threadId) ?? { position: null, width: null };
              if (step.kind === "move") {
                placements.set(args.threadId, { ...placement, position: step.position });
                draw({ ...current.frame, ...step.position });
                return;
              }
              placements.set(args.threadId, {
                position: { x: step.frame.x, y: step.frame.y },
                width: step.frame.width,
              });
              draw(step.frame);
            };
            const onEnd = (event: PointerEvent) => {
              if (gesture?.pointerId === event.pointerId) end();
            };

            const resizes = new ResizeObserver(layout);
            resizes.observe(overlay);
            let card: Element | null = null;
            const watchCard = () => {
              const next =
                overlay
                  .closest("[data-thread-view]")
                  ?.querySelector("[data-thread-details-card]") ?? null;
              if (next === card) return;
              if (card) resizes.unobserve(card);
              card = next;
              if (card) {
                resizes.observe(card);
                // The find bar moves the card down without resizing it.
                if (card.parentElement) {
                  mutations.observe(card.parentElement, {
                    attributes: true,
                    attributeFilter: ["class"],
                  });
                }
              }
              layout();
            };
            // The details card mounts and unmounts beside the conversation area.
            const mutations = new MutationObserver(() => {
              watchCard();
              layout();
            });
            const view = overlay.closest("[data-thread-view]");
            if (view) mutations.observe(view, { childList: true });
            watchCard();
            layout();

            overlay.addEventListener("pointerdown", onDown);
            overlay.addEventListener("pointermove", onMove);
            overlay.addEventListener("pointerup", onEnd);
            overlay.addEventListener("pointercancel", onEnd);
            overlay.addEventListener("lostpointercapture", onEnd);
            window.addEventListener("blur", end);
            return () => {
              resizes.disconnect();
              mutations.disconnect();
              overlay.removeEventListener("pointerdown", onDown);
              overlay.removeEventListener("pointermove", onMove);
              overlay.removeEventListener("pointerup", onEnd);
              overlay.removeEventListener("pointercancel", onEnd);
              overlay.removeEventListener("lostpointercapture", onEnd);
              window.removeEventListener("blur", end);
            };
          }),
          (release) => Effect.sync(release),
        );
      }),
    ),
);
