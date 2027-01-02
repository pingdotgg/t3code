import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";

// The two rects can disagree by float rounding (~0.00001px on phones); real overflow is at least
// one layout unit, 1/64 of a device pixel.
const SUBPIXEL_ROUNDING = 0.001;

/**
 * apps/web ComposerBannerStack's NoticeText: marks its `display: contents` wrapper
 * `data-clipped` while the notice text is cut off, or hidden by a narrow banner, so the wrapper's
 * details button shows. Once shown it stays until the banner gets wider than where it appeared,
 * since the button can wrap the actions row and give the text the room that hides it again.
 */
export const MarkClippedNotice = Mount.make(
  "MarkClippedNotice",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const text = node.firstElementChild;
        const view = node.ownerDocument.defaultView;
        if (!(text instanceof HTMLElement) || view === null) return null;
        const banner = text.closest("[data-slot=composer-banner]");
        const range = node.ownerDocument.createRange();
        let shownAt: number | null = null;
        const measure = () => {
          // The button's own width can't sustain an overflow the text would otherwise not have.
          const details = node.querySelector<HTMLElement>("[data-notice-details]");
          const recoveredWidth = shownAt !== null && details ? details.offsetWidth + 4 : 0;
          const hidden =
            view.getComputedStyle(text).position === "absolute" &&
            Boolean(text.textContent?.trim());
          const overflowing =
            hidden ||
            [text, ...text.querySelectorAll("*")].some((element) => {
              // A range spans laid-out content only; scrollWidth also counts positioned layers.
              range.selectNodeContents(element);
              return (
                range.getBoundingClientRect().width >
                element.getBoundingClientRect().width + recoveredWidth + SUBPIXEL_ROUNDING
              );
            });
          const width = banner?.clientWidth ?? text.clientWidth;
          shownAt = overflowing
            ? (shownAt ?? width)
            : banner && shownAt !== null && width <= shownAt
              ? shownAt
              : null;
          node.toggleAttribute("data-clipped", shownAt !== null);
        };
        const resize = new view.ResizeObserver(measure);
        resize.observe(text);
        if (banner !== null) resize.observe(banner);
        let content = text.textContent;
        const mutations = new view.MutationObserver(() => {
          if (text.textContent !== content) {
            content = text.textContent;
            shownAt = null;
          }
          measure();
        });
        mutations.observe(text, { childList: true, subtree: true, characterData: true });
        return { resize, mutations };
      }),
      (observers) =>
        Effect.sync(() => {
          observers?.resize.disconnect();
          observers?.mutations.disconnect();
        }),
    ).pipe(Effect.as(Component.noop)),
);
