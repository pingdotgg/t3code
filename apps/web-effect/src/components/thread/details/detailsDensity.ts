import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const ThreadDetailsDensity = Schema.Literals(["full", "compact", "essential"]);
export type ThreadDetailsDensity = typeof ThreadDetailsDensity.Type;

/** apps/web `resolveThreadDetailsCardDensity`: an unmeasured density counts as fitting. */
export const resolveThreadDetailsDensity = (
  height: number,
  content: { readonly full: number; readonly compact: number },
): ThreadDetailsDensity => {
  if (content.full === 0 || content.full <= height) return "full";
  if (content.compact === 0 || content.compact <= height) return "compact";
  return "essential";
};

// apps/web THREAD_DETAILS_CARD_GAP: between the card and the canvas edge or a floating preview.
const GAP = 12;

// Lists scroll as they grow; counting them would hide controls when the user asks to see more.
const LISTS =
  "[data-thread-relationships-panel], [data-thread-side-chats-panel], [data-thread-details-pr-list], [data-thread-details-issue-list], [data-thread-automations-panel], [data-thread-details-server-overflow], [data-thread-details-repository-overflow], [data-thread-details-task-list]";

/**
 * The environment and workspace rows stay at compact density, reachable by scrolling, so they
 * don't count against fitting: a card that was compact before they stayed doesn't drop to essential.
 */
function retainedWorkspaceHeight(card: HTMLElement) {
  const counted = new Set<HTMLElement>();
  let total = 0;
  for (const block of card.querySelectorAll<HTMLElement>(
    "[data-thread-details-block-id='environment'], [data-thread-details-block-id='workspace']",
  )) {
    const unit = block.closest<HTMLElement>("[data-thread-details-unit]");
    if (unit && counted.has(unit)) continue;
    const unitHasOthers =
      unit !== null &&
      Array.from(unit.querySelectorAll<HTMLElement>("[data-thread-details-block-id]")).some(
        (other) =>
          other.dataset.threadDetailsBlockId !== "environment" &&
          other.dataset.threadDetailsBlockId !== "workspace" &&
          other.offsetHeight > 0,
      );
    if (unit && !unitHasOthers) {
      counted.add(unit);
      total += unit.offsetHeight;
    } else {
      total += block.offsetHeight;
    }
  }
  return total;
}

/**
 * apps/web ThreadDetailsCard's density: the card's height is what the canvas leaves below its
 * top (above a floating preview that overlaps it, `--details-card-pip-top` on the canvas), and
 * each density's content height is measured as it renders, so the card steps down to compact or
 * essential only when the fuller layout doesn't fit.
 */
export const FitDetailsDensity = Mount.makeStream(
  "FitDetailsDensity",
  { args: { density: ThreadDetailsDensity } },
  (card: HTMLElement, initial, changes) =>
    Stream.callback<ThreadDetailsDensity>((queue) =>
      Effect.gen(function* () {
        let density = initial.density;
        let heights = { full: 0, compact: 0 };
        let width = 0;
        let lastPipTop: string | null = null;
        let lastMaxHeight = "";
        const aside = () => card.parentElement;
        // Finding `[data-chat-canvas]` via the DOM avoids reading `offsetParent`, which forces layout on mount.
        const canvas = () =>
          aside()?.closest<HTMLElement>("[data-chat-canvas]") ??
          (aside()?.offsetParent as HTMLElement | null);
        const available = () => {
          const frame = aside();
          const area = canvas();
          if (!frame || !area || area.clientHeight === 0) return null;
          const top = frame.offsetTop;
          const below = area.clientHeight - top - GAP;
          const preview = Number.parseFloat(area.style.getPropertyValue("--details-card-pip-top"));
          return Number.isFinite(preview) ? Math.min(below, preview - top - GAP) : below;
        };
        const measure = () => {
          const height = available();
          if (height === null) return;
          const nextMaxHeight = `${Math.max(0, height)}px`;
          if (nextMaxHeight !== lastMaxHeight) {
            lastMaxHeight = nextMaxHeight;
            card.style.maxHeight = nextMaxHeight;
          }
          const cardWidth = card.offsetWidth;
          if (cardWidth !== width) {
            width = cardWidth;
            heights = { full: 0, compact: 0 };
          }
          if (density !== "essential") {
            const lists = Array.from(card.querySelectorAll<HTMLElement>(LISTS));
            const fitting = Math.max(
              0,
              card.scrollHeight +
                (card.offsetHeight - card.clientHeight) -
                lists.reduce((sum, list) => sum + list.offsetHeight, 0) -
                (density === "compact" ? retainedWorkspaceHeight(card) : 0),
            );
            heights = { ...heights, [density]: fitting };
          }
          const next = resolveThreadDetailsDensity(height, heights);
          if (next !== density) Queue.offerUnsafe(queue, next);
        };

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            density = next.density;
            measure();
          }),
        ).pipe(Effect.forkScoped);

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            // A pop-out's own window reports its resizes; the main window's reports them late.
            const sizes = new (card.ownerDocument.defaultView ?? window).ResizeObserver(measure);
            const watch = () => {
              sizes.disconnect();
              sizes.observe(card);
              for (const child of Array.from(card.children)) sizes.observe(child);
              const area = canvas();
              if (area) sizes.observe(area);
            };
            const rows = new MutationObserver(watch);
            rows.observe(card, { childList: true });
            const area = canvas();
            lastPipTop = area?.style.getPropertyValue("--details-card-pip-top") ?? null;
            const preview = new MutationObserver(() => {
              const currentArea = canvas();
              const pipTop = currentArea?.style.getPropertyValue("--details-card-pip-top") ?? null;
              if (pipTop === lastPipTop) return;
              lastPipTop = pipTop;
              measure();
            });
            if (area) preview.observe(area, { attributes: true, attributeFilter: ["style"] });
            // No measure here: the observer's first report comes after layout, before paint,
            // instead of forcing a layout of the card while the view is still being built.
            watch();
            return () => {
              sizes.disconnect();
              rows.disconnect();
              preview.disconnect();
            };
          }),
          (stop) => Effect.sync(stop),
        );
        return yield* Effect.never;
      }),
    ),
);
