import {
  createRageClickDetector,
  startProblemAnalytics,
  type RageClickTarget,
} from "@t3tools/client-runtime/problem-analytics";
import type { AnyRouter } from "@tanstack/react-router";

import { APP_VERSION } from "./branding";
import { isGuestPage } from "./guestPage";
import { getActiveLocale } from "./i18n/messages";

const SCREEN = /^\/[a-z0-9_\-/[\].]{0,79}$/i;
const QUIET_MS = 1_100;

/**
 * A TanStack route id as a screen template: pathless layouts (`_chat`) drop out and params become
 * `[param]`, so `/_chat/$environmentId/$threadId` reads `/[environmentId]/[threadId]`.
 */
export function screenTemplate(routeId: string): string | null {
  if (routeId === "__root__") return null;
  const segments = routeId
    .split("/")
    .filter((segment) => segment !== "" && !segment.startsWith("_"))
    .map((segment) =>
      segment === "$" ? "[rest]" : segment.startsWith("$") ? `[${segment.slice(1)}]` : segment,
    );
  const template = `/${segments.join("/")}`;
  return SCREEN.test(template) ? template : null;
}

/** What kind of control a click landed on, and the element that stands for it. */
export function clickedControl(
  target: EventTarget | null,
): { readonly control: Element; readonly target: RageClickTarget } | null {
  if (!(target instanceof Element)) return null;
  const kinds: ReadonlyArray<readonly [string, RageClickTarget]> = [
    ["input, textarea, select, [contenteditable='true']", "input"],
    [
      "[role='menuitem'], [role='option'], [role='menuitemcheckbox'], [role='menuitemradio']",
      "menu",
    ],
    ["button, [role='button'], [role='switch'], [role='tab'], summary", "button"],
    ["a[href]", "link"],
    ["[role='row'], [role='listitem'], [role='treeitem'], li", "row"],
  ];
  for (const [selector, kind] of kinds) {
    const control = target.closest(selector);
    if (control !== null) return { control, target: kind };
  }
  return { control: target, target: "other" };
}

/** Rage clicks anywhere on the page: a burst on one control is reported once it goes quiet. */
export function watchRageClicks(
  root: Document,
  report: (rage: { readonly target: RageClickTarget; readonly clicks: number }) => void,
): () => void {
  const detector = createRageClickDetector(report);
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const onClick = (event: MouseEvent) => {
    const clicked = clickedControl(event.target);
    if (clicked === null) return;
    detector.click(clicked.control, clicked.target, event.timeStamp);
    clearTimeout(quiet);
    quiet = setTimeout(detector.end, QUIET_MS);
  };
  const onHide = () => {
    if (root.visibilityState === "hidden") detector.end();
  };
  root.addEventListener("click", onClick, { capture: true, passive: true });
  root.addEventListener("visibilitychange", onHide);
  return () => {
    clearTimeout(quiet);
    root.removeEventListener("click", onClick, { capture: true });
    root.removeEventListener("visibilitychange", onHide);
  };
}

/**
 * Problem reports for Gils Analytics (gils-studio/t3code#239): errors, rage clicks and failed calls
 * go out over the T3 connection, only after the person switched it on in Settings → About.
 */
export function startWebProblemAnalytics(router: AnyRouter): () => void {
  if (isGuestPage()) return () => {};
  const analytics = startProblemAnalytics({
    version: APP_VERSION,
    dev: import.meta.env.DEV,
    locale: getActiveLocale,
  });
  const recordScreen = () => {
    const routeId = router.state.matches.at(-1)?.routeId;
    const template = routeId === undefined ? null : screenTemplate(routeId);
    if (template !== null) analytics.screen(template);
  };
  recordScreen();
  const stopScreens = router.subscribe("onResolved", recordScreen);
  const stopRageClicks = watchRageClicks(document, (rage) => analytics.track("rage_click", rage));
  return () => {
    stopScreens();
    stopRageClicks();
  };
}
