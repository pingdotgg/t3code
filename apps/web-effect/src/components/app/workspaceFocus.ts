// apps/web's lib/workspaceFocus.ts: F6 and Shift+F6 move focus between the workspace's areas
// (sidebar, conversation, composer, details, panel, terminal), each marked with
// `data-workspace-area` and ordered by `data-workspace-order`. Focus history holds elements, so
// it lives in the WorkspaceFocus service App provides rather than in a model.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const AREA_SELECTOR = "[data-workspace-area]";
const FOCUS_BOUNDARY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]';

/** The attributes that make an element one stop in the F6 cycle. */
export const workspaceAreaAttrs = (name: string, order: number) =>
  ({ "data-workspace-area": name, "data-workspace-order": String(order), tabindex: "-1" }) as const;

function isVisible(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.closest('[hidden], [inert], [data-closed], [aria-hidden="true"]')
  )
    return false;
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
}

function focusArea(area: HTMLElement, lastFocused: ReadonlyMap<string, HTMLElement>): boolean {
  const name = area.dataset.workspaceArea ?? "";
  const belongs = (element: HTMLElement) =>
    element.closest(AREA_SELECTOR) === area && isVisible(element) && !element.matches(":disabled");
  const previous = lastFocused.get(name);
  const preferred = Array.from(
    area.querySelectorAll<HTMLElement>(
      '[data-workspace-focus-default], [data-sidebar-row][aria-current="page"], [contenteditable="true"]',
    ),
  ).find(belongs);
  const fallback = Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
    (element) => element.tabIndex >= 0 && belongs(element),
  );
  for (const target of [
    previous && belongs(previous) ? previous : undefined,
    preferred,
    fallback,
    area,
  ]) {
    if (!target) continue;
    target.focus({ preventScroll: true });
    if (document.activeElement === target || target.contains(document.activeElement)) return true;
  }
  return false;
}

interface FocusHistory {
  readonly lastFocused: Map<string, HTMLElement>;
  lastArea: string | undefined;
}

/**
 * Moves focus to the next (1) or previous (-1) visible area. A modal or a focused popup keeps
 * focus where it is, as apps/web's controller does.
 */
function moveFocus(doc: Document, history: FocusHistory, direction: 1 | -1): boolean {
  const active = doc.activeElement;
  const boundaries = Array.from(doc.querySelectorAll<HTMLElement>(FOCUS_BOUNDARY_SELECTOR));
  if (
    boundaries.some(
      (boundary) =>
        (boundary.matches('[aria-modal="true"]') || boundary.contains(active)) &&
        isVisible(boundary),
    )
  )
    return false;
  const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR))
    .filter(isVisible)
    .sort(
      (left, right) => Number(left.dataset.workspaceOrder) - Number(right.dataset.workspaceOrder),
    );
  if (areas.length === 0) return false;
  const activeArea = active?.closest<HTMLElement>(AREA_SELECTOR) ?? null;
  const activeIndex = activeArea === null ? -1 : areas.indexOf(activeArea);
  const current =
    activeIndex === -1
      ? areas.findIndex((area) => area.dataset.workspaceArea === history.lastArea)
      : activeIndex;
  const index =
    current === -1
      ? direction === 1
        ? 0
        : areas.length - 1
      : (current + direction + areas.length) % areas.length;
  return focusArea(areas[index]!, history.lastFocused);
}

/**
 * F6 focus movement. While provided it remembers the last focused element of each area, so a
 * move returns to it.
 */
export class WorkspaceFocus extends Context.Service<
  WorkspaceFocus,
  { readonly move: (direction: 1 | -1) => Effect.Effect<boolean> }
>()("@t3tools/web-effect/components/app/workspaceFocus") {
  static readonly layer = Layer.effect(
    WorkspaceFocus,
    Effect.gen(function* () {
      if (typeof document === "undefined")
        return WorkspaceFocus.of({
          move: Effect.fn("WorkspaceFocus.move")(function* () {
            return false;
          }),
        });
      const doc = document;
      const history: FocusHistory = { lastFocused: new Map(), lastArea: undefined };
      const onFocusIn = (event: FocusEvent) => {
        if (!(event.target instanceof HTMLElement)) return;
        const name = event.target.closest<HTMLElement>(AREA_SELECTOR)?.dataset.workspaceArea;
        if (name === undefined) return;
        history.lastArea = name;
        history.lastFocused.set(name, event.target);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => doc.addEventListener("focusin", onFocusIn)),
        () => Effect.sync(() => doc.removeEventListener("focusin", onFocusIn)),
      );
      return WorkspaceFocus.of({
        move: Effect.fn("WorkspaceFocus.move")(function* (direction: 1 | -1) {
          return moveFocus(doc, history, direction);
        }),
      });
    }),
  );
}
