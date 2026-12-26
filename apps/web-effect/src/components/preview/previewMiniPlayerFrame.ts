import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type PreviewMiniPlayerGesture,
  stepPreviewMiniPlayerGesture,
} from "./previewMiniPlayerGesture.ts";
import { resolveChatCanvasLayout } from "./chatCanvasLayout.ts";
import {
  PREVIEW_MINI_PLAYER_EDGE_GAP,
  type PreviewMiniPlayerFrame,
  type PreviewMiniPlayerObstacles,
  type PreviewMiniPlayerPosition,
  type PreviewMiniPlayerResizeDirection,
  resolveDeviceMiniPlayerCornerRadius,
} from "./previewMiniPlayerLayout.ts";

export const MINI_PLAYER_DRAG_ATTRIBUTE = "data-preview-mini-player-drag";
export const MINI_PLAYER_RESIZE_ATTRIBUTE = "data-preview-mini-player-resize";

interface Placement {
  readonly position: PreviewMiniPlayerPosition | null;
  readonly width: number | null;
}

const remPx = (value: string) => {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.trim().endsWith("rem")
    ? amount * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    : amount;
};

// For the page's life, as apps/web's previewMiniPlayerStore: per thread, dropped when the player closes.
const placements = new Map<string, Placement>();

export const forgetPreviewMiniPlayerPlacement = (threadId: string) => {
  placements.delete(threadId);
};

// Where the inline card sits at full density, per canvas: a compacted card, or one a player
// pushed into popover mode, must not let the player in under it, or the two would trade places
// every frame (apps/web keeps the measured fullContentHeight and the preferred placement).
const fullCards = new WeakMap<Element, number>();

const detailsCardObstacle = (
  overlay: HTMLElement,
  bounds: DOMRect,
): PreviewMiniPlayerObstacles["detailsCard"] => {
  const canvas = overlay.closest("[data-chat-canvas]");
  // apps/web counts the card only while it is open inline (or pushed out by the player).
  if (canvas === null || !canvas.hasAttribute("data-details-inline")) return null;
  const aside = canvas.querySelector<HTMLElement>("[data-thread-details-panel=inline]");
  const card = aside?.querySelector<HTMLElement>("[data-thread-details-card]") ?? null;
  const rect = card?.getBoundingClientRect();
  if (card && aside && rect && rect.width > 0 && rect.bottom > bounds.top) {
    const density = aside.getAttribute("data-density");
    // The content's height, not the box: a player above caps the box, which must not move this.
    const bottom =
      rect.top - bounds.top + card.scrollHeight + (card.offsetHeight - card.clientHeight);
    if (density === "full" || !fullCards.has(canvas)) fullCards.set(canvas, bottom);
    return {
      left: rect.left - bounds.left,
      right: rect.right - bounds.left,
      bottom: Math.max(fullCards.get(canvas) ?? bottom, bottom),
    };
  }
  const bottom = fullCards.get(canvas);
  if (bottom === undefined) return null;
  const width = remPx(getComputedStyle(canvas).getPropertyValue("--thread-details-panel-width"));
  const right = bounds.width - PREVIEW_MINI_PLAYER_EDGE_GAP;
  return { left: right - width, right, bottom };
};

/** Where the closed card would sit once opened; before it has measured, it fills its column. */
const closedDetailsCard = (
  overlay: HTMLElement,
  bounds: DOMRect,
): PreviewMiniPlayerObstacles["detailsCard"] => {
  const canvas = overlay.closest("[data-chat-canvas]");
  if (canvas === null) return null;
  const width = remPx(getComputedStyle(canvas).getPropertyValue("--thread-details-panel-width"));
  const right = bounds.width - PREVIEW_MINI_PLAYER_EDGE_GAP;
  const bottom = fullCards.get(canvas) ?? bounds.height - PREVIEW_MINI_PLAYER_EDGE_GAP;
  return { left: right - width, right, bottom };
};

/**
 * Places the player (the overlay's first child) inside the overlay, which covers the chat canvas
 * (conversation and composer), and drags it by its corner handle or resizes it from its edges, as apps/web's MiniPlayerShell.
 * The frame is written to the player's style, so a gesture never re-renders the component.
 */
export const FloatPreviewMiniPlayer = Mount.makeStream(
  "FloatPreviewMiniPlayer",
  {
    args: {
      threadId: Schema.String,
      /** The page size the player keeps the shape of. */
      sourceWidth: Schema.Number,
      sourceHeight: Schema.Number,
      /** The control bar the frame holds below the page; none when omitted. */
      sourceBarHeight: Schema.optional(Schema.Number),
      /** A floating device's platform, whose frame clips at the device's corners. */
      devicePlatform: Schema.optional(Schema.Literals(["ios", "android"])),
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
          gesture?.source ?? {
            width: args.sourceWidth,
            height: args.sourceHeight,
            barHeight: args.sourceBarHeight ?? 0,
          };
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
          if (args.devicePlatform !== undefined) {
            element.style.borderRadius = `${resolveDeviceMiniPlayerCornerRadius(args.devicePlatform, next)}px`;
          }
          element.dataset.placed = "";
          // The desktop webview follows its slot on resize and scroll; a move alone is neither.
          if (moved) element.dispatchEvent(new Event("scroll"));
        };

        // apps/web's chat canvas: the player keeps the chat a 40rem lane while there is room,
        // and the chat narrows beside it; the lane CSS reads the column's right edge.
        const canvas = () => overlay.closest<HTMLElement>("[data-chat-canvas]");
        // The composer shares the overlay's area, as in apps/web: the player sits beside it
        // when the chat narrows enough, and above it otherwise.
        const composer = () =>
          overlay.parentElement?.querySelector<HTMLElement>("[data-workspace-area=composer]") ??
          null;
        const layout = () => {
          const size = container();
          if (size.width === 0 || size.height === 0) return;
          const placement = placements.get(args.threadId) ?? { position: null, width: null };
          const styles = getComputedStyle(canvas() ?? overlay);
          const bounds = overlay.getBoundingClientRect();
          const input = {
            container: size,
            preview: {
              key: args.threadId,
              width: placement.width,
              position: placement.position,
              source: source(),
            },
            padding: remPx(matchMedia("(min-width: 640px)").matches ? "3rem" : "0.75rem"),
            maxChatWidth: remPx(styles.getPropertyValue("--chat-content-max-width") || "46rem"),
            minChatWidth: remPx("40rem"),
            composerHeight: composer()?.getBoundingClientRect().height ?? 0,
          };
          const card = detailsCardObstacle(overlay, bounds);
          const result = resolveChatCanvasLayout({ ...input, detailsCard: card });
          if (result.frame) draw(result.frame);
          // apps/web: a closed card reports the presentation it would open in; otherwise opening
          // it under a dragged preview lands inline, flips to a closed popover, and the click
          // does nothing.
          const closedCard = card === null ? closedDetailsCard(overlay, bounds) : null;
          const opened =
            closedCard === null
              ? result
              : resolveChatCanvasLayout({ ...input, detailsCard: closedCard });
          // apps/web: a player over the inline card leaves it only the height above the player,
          // so the card steps down to a compact layout (FitDetailsDensity).
          const area = canvas();
          if (area && opened.frame && opened.overlapsDetailsCard) {
            const top = bounds.top - area.getBoundingClientRect().top;
            area.style.setProperty("--details-card-pip-top", `${top + opened.frame.y}px`);
          } else {
            area?.style.removeProperty("--details-card-pip-top");
          }
          canvas()?.style.setProperty(
            "--chat-lane-preview-right",
            `${result.chat.left + result.chat.width}px`,
          );
          // apps/web: past a resized player on the left the chat moves to its right instead.
          if (result.chat.insetStart > 0) {
            canvas()?.style.setProperty("--chat-lane-inset-start", `${result.chat.insetStart}px`);
            canvas()?.style.setProperty("--chat-lane-inset-end", `${result.chat.insetEnd}px`);
          } else {
            canvas()?.style.removeProperty("--chat-lane-inset-start");
            canvas()?.style.removeProperty("--chat-lane-inset-end");
          }
        };

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next;
            layout();
          }),
        ).pipe(Effect.forkScoped);

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            // The element a gesture captured the pointer on: the drag handle or a resize edge.
            let captured: Element | null = null;
            const handle = () =>
              overlay.querySelector<HTMLElement>(`[${MINI_PLAYER_DRAG_ATTRIBUTE}]`);
            const end = (tapped = false) => {
              const current = gesture;
              if (current === null) return;
              gesture = null;
              if (captured?.hasPointerCapture(current.pointerId)) {
                captured.releasePointerCapture(current.pointerId);
              }
              captured = null;
              // apps/web: a touch tap on the handle toggles its pill, which hover opens elsewhere.
              const pill = handle();
              if (
                tapped &&
                pill &&
                current.direction === null &&
                current.pointerType === "touch" &&
                !current.moved
              ) {
                pill.toggleAttribute("data-pill-open");
              }
              layout();
            };
            const closePill = (event: PointerEvent) => {
              const pill = handle();
              if (pill?.hasAttribute("data-pill-open") && !pill.contains(event.target as Node)) {
                pill.removeAttribute("data-pill-open");
              }
            };
            const onDown = (event: PointerEvent) => {
              const element = player();
              const target = event.target as Element;
              if (event.button !== 0 || frame === null || !element) return;
              const edge = target.closest(`[${MINI_PLAYER_RESIZE_ATTRIBUTE}]`);
              const direction = (edge?.getAttribute(MINI_PLAYER_RESIZE_ATTRIBUTE) ??
                null) as PreviewMiniPlayerResizeDirection | null;
              const grip =
                direction === null ? target.closest(`[${MINI_PLAYER_DRAG_ATTRIBUTE}]`) : edge;
              if (grip === null) return;
              if (direction === null && target.closest("button")) return;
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
              captured = grip;
              grip.setPointerCapture(event.pointerId);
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
              } else {
                placements.set(args.threadId, {
                  position: { x: step.frame.x, y: step.frame.y },
                  width: step.frame.width,
                });
              }
              layout();
            };
            const onEnd = (event: PointerEvent) => {
              if (gesture?.pointerId === event.pointerId) end(event.type === "pointerup");
            };

            const resizes = new ResizeObserver(layout);
            resizes.observe(overlay);
            const composerElement = composer();
            if (composerElement) resizes.observe(composerElement);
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
            const onBlur = () => end();
            window.addEventListener("blur", onBlur);
            document.addEventListener("pointerdown", closePill, true);
            const lane = canvas();
            if (lane)
              mutations.observe(lane, {
                attributes: true,
                attributeFilter: ["data-details-inline"],
              });
            return () => {
              lane?.style.removeProperty("--chat-lane-preview-right");
              lane?.style.removeProperty("--chat-lane-inset-start");
              lane?.style.removeProperty("--chat-lane-inset-end");
              lane?.style.removeProperty("--details-card-pip-top");
              resizes.disconnect();
              mutations.disconnect();
              overlay.removeEventListener("pointerdown", onDown);
              overlay.removeEventListener("pointermove", onMove);
              overlay.removeEventListener("pointerup", onEnd);
              overlay.removeEventListener("pointercancel", onEnd);
              overlay.removeEventListener("lostpointercapture", onEnd);
              window.removeEventListener("blur", onBlur);
              document.removeEventListener("pointerdown", closePill, true);
            };
          }),
          (release) => Effect.sync(release),
        );
      }),
    ),
);
