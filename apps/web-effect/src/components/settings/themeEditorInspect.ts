import { THEME_COLOR_ROLES, type ThemeColorRole } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";

import {
  clearThemeInspectorHighlights,
  clearThemeInspectorHover,
  highlightThemeRoleUsage,
  inspectThemeRoleAtElement,
  inspectThemeRoleFromUtilitiesAtElement,
  refreshThemeInspectorSpotlight,
  showThemeInspectorHover,
  type ThemeElementInspection,
} from "./themeInspector.ts";

const ThemeRole = Schema.Literals(THEME_COLOR_ROLES);
const PANEL = "[data-theme-editor-panel]";

// Each refresh snapshots the whole tree twice; throttle streaming and virtualization mutations.
const MIN_REFRESH_INTERVAL_MS = 500;

/**
 * apps/web ThemeEditorPanel's usage spotlight: dims the app around everything `roles` paints and
 * reports how many places that is, again as the page changes, resizes or scrolls.
 */
export const ShowThemeRoleUsage = Mount.makeStream(
  "ShowThemeRoleUsage",
  { args: { roles: Schema.Array(ThemeRole) } },
  (_node: HTMLElement, initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        let roles = initial.roles;
        const refreshHighlights = () => Queue.offerUnsafe(queue, highlightThemeRoleUsage(roles));
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            refreshHighlights();
            let refreshFrame: number | null = null;
            let refreshTimer: number | null = null;
            let lastRefreshAt = performance.now();
            const scheduleRefresh = () => {
              if (refreshFrame !== null || refreshTimer !== null) return;
              const wait = Math.max(
                0,
                MIN_REFRESH_INTERVAL_MS - (performance.now() - lastRefreshAt),
              );
              const run = () => {
                refreshFrame = null;
                refreshTimer = null;
                lastRefreshAt = performance.now();
                refreshHighlights();
              };
              if (wait === 0) refreshFrame = requestAnimationFrame(run);
              else refreshTimer = window.setTimeout(run, wait);
            };
            const observer = new MutationObserver((mutations) => {
              const ownOnly = mutations.every(
                (mutation) =>
                  mutation.target instanceof Element &&
                  (mutation.target.closest("#theme-inspector-spotlight") !== null ||
                    mutation.target.closest(PANEL) !== null),
              );
              if (!ownOnly) scheduleRefresh();
            });
            observer.observe(document.body, { childList: true, subtree: true });
            let spotlightFrame: number | null = null;
            const scheduleSpotlightRefresh = () => {
              if (spotlightFrame !== null) return;
              spotlightFrame = requestAnimationFrame(() => {
                spotlightFrame = null;
                refreshThemeInspectorSpotlight();
              });
            };
            window.addEventListener("resize", scheduleSpotlightRefresh);
            window.addEventListener("scroll", scheduleSpotlightRefresh, true);
            return () => {
              observer.disconnect();
              if (refreshFrame !== null) cancelAnimationFrame(refreshFrame);
              if (refreshTimer !== null) window.clearTimeout(refreshTimer);
              if (spotlightFrame !== null) cancelAnimationFrame(spotlightFrame);
              window.removeEventListener("resize", scheduleSpotlightRefresh);
              window.removeEventListener("scroll", scheduleSpotlightRefresh, true);
              clearThemeInspectorHighlights();
            };
          }),
          (cleanup) => Effect.sync(cleanup),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            roles = next.roles;
            refreshHighlights();
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export type ThemeInspectEvent =
  | { readonly _tag: "Picked"; readonly role: ThemeColorRole }
  | { readonly _tag: "Disarmed" }
  | { readonly _tag: "Cancelled" };

/**
 * apps/web ThemeEditorPanel's Inspect: hovering the app labels the color under the pointer, a
 * press picks it, and the click it starts reaches nothing. Escape leaves inspection only.
 */
export const InspectThemeColors = Mount.makeStream(
  "InspectThemeColors",
  { args: { labels: Schema.Record(Schema.String, Schema.String) } },
  (_node: HTMLElement, initial, changes) =>
    Stream.callback<ThemeInspectEvent>((queue) =>
      Effect.gen(function* () {
        let labels = initial.labels;
        const labelOf = (role: ThemeColorRole) => labels[role] ?? role;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            let shouldDisarmAfterClick = false;
            let hoverTarget: Element | null = null;
            let hoverInspection: ThemeElementInspection | null = null;
            let hoverTimer: number | null = null;
            let hoverFrame: number | null = null;
            const clearHoverTimer = () => {
              if (hoverTimer === null) return;
              window.clearTimeout(hoverTimer);
              hoverTimer = null;
            };
            const clearHover = () => {
              clearHoverTimer();
              hoverTarget = null;
              hoverInspection = null;
              clearThemeInspectorHover();
            };
            const showInspection = (inspection: ThemeElementInspection) => {
              hoverInspection = inspection;
              showThemeInspectorHover(inspection, labelOf(inspection.role));
            };
            const handlePointerOver = (event: PointerEvent) => {
              const target = event.target;
              if (!(target instanceof Element) || target.closest(PANEL)) {
                clearHover();
                return;
              }
              clearHoverTimer();
              hoverTarget = target;
              hoverInspection = null;
              const utilityInspection = inspectThemeRoleFromUtilitiesAtElement(target);
              if (utilityInspection) {
                showInspection(utilityInspection);
                return;
              }
              clearThemeInspectorHover();
              // Probing every role recalculates styles; wait for the pointer to settle.
              hoverTimer = window.setTimeout(() => {
                hoverTimer = null;
                if (hoverTarget !== target || !target.isConnected) return;
                const inspection = inspectThemeRoleAtElement(target);
                if (inspection) showInspection(inspection);
              }, 140);
            };
            const handlePointerOut = (event: PointerEvent) => {
              if (event.relatedTarget === null) clearHover();
            };
            const handlePointerDown = (event: PointerEvent) => {
              const target = event.target;
              if (!(target instanceof Element) || target.closest(PANEL)) return;
              event.preventDefault();
              event.stopPropagation();
              clearHoverTimer();
              const inspection =
                hoverTarget === target && hoverInspection
                  ? hoverInspection
                  : inspectThemeRoleAtElement(target);
              if (!inspection) return;
              clearHover();
              // preventDefault keeps focus put; blur so a focused color field commits its draft.
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
              Queue.offerUnsafe(queue, { _tag: "Picked", role: inspection.role });
              shouldDisarmAfterClick = true;
            };
            const blockInspectedClick = (event: MouseEvent) => {
              const target = event.target;
              if (!(target instanceof Element) || target.closest(PANEL)) return;
              event.preventDefault();
              event.stopPropagation();
              if (shouldDisarmAfterClick) Queue.offerUnsafe(queue, { _tag: "Disarmed" });
              shouldDisarmAfterClick = false;
            };
            const cancelInspection = (event: KeyboardEvent) => {
              if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
              // Esc leaves inspection only; Settings must not see it and close too.
              event.preventDefault();
              event.stopImmediatePropagation();
              clearHover();
              Queue.offerUnsafe(queue, { _tag: "Cancelled" });
            };
            const refreshHover = () => {
              if (!hoverInspection || hoverFrame !== null) return;
              hoverFrame = requestAnimationFrame(() => {
                hoverFrame = null;
                if (hoverInspection) showInspection(hoverInspection);
              });
            };
            const clearHoverOnScroll = () => clearHover();
            document.addEventListener("pointerover", handlePointerOver, true);
            document.addEventListener("pointerout", handlePointerOut, true);
            document.addEventListener("pointerdown", handlePointerDown, true);
            document.addEventListener("click", blockInspectedClick, true);
            document.addEventListener("keydown", cancelInspection, true);
            window.addEventListener("resize", refreshHover);
            window.addEventListener("scroll", clearHoverOnScroll, true);
            return () => {
              document.removeEventListener("pointerover", handlePointerOver, true);
              document.removeEventListener("pointerout", handlePointerOut, true);
              document.removeEventListener("pointerdown", handlePointerDown, true);
              document.removeEventListener("click", blockInspectedClick, true);
              document.removeEventListener("keydown", cancelInspection, true);
              window.removeEventListener("resize", refreshHover);
              window.removeEventListener("scroll", clearHoverOnScroll, true);
              clearHoverTimer();
              if (hoverFrame !== null) cancelAnimationFrame(hoverFrame);
              clearThemeInspectorHover();
            };
          }),
          (cleanup) => Effect.sync(cleanup),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            labels = next.labels;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/** Scrolls the editor's row for `role` into view once it is drawn, as apps/web's reveal. */
export const RevealThemeColorRow = Mount.makeStream(
  "RevealThemeColorRow",
  { args: { role: Schema.String } },
  (node: HTMLElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          // The mount sits hidden in the row; the row is what scrolls into view.
          const frame = requestAnimationFrame(() =>
            (node.parentElement ?? node).scrollIntoView({
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                ? "auto"
                : "smooth",
              block: "nearest",
            }),
          );
          return frame;
        }),
        (frame) => Effect.sync(() => cancelAnimationFrame(frame)),
      ),
    ),
);

/**
 * apps/web's theme editor focus restore: the control that opened the panel takes focus back once
 * it closes, unless something else already took focus as it closed.
 */
export const RestoreThemeEditorOpener = Mount.make(
  "RestoreThemeEditorOpener",
  { args: {} },
  (node: HTMLElement) =>
    Effect.gen(function* () {
      const owner = node.ownerDocument;
      const opener = owner.activeElement;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!(opener instanceof HTMLElement) || node.contains(opener)) return;
          // The browser drops focus to the body only once the panel has left the document.
          queueMicrotask(() => {
            const active = owner.activeElement;
            if ((active === null || active === owner.body) && opener.isConnected) {
              opener.focus({ preventScroll: true });
            }
          });
        }),
      );
      return yield* Effect.never;
    }),
);
