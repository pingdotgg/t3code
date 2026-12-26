import { createContext, useContext, useEffectEvent, useLayoutEffect, useRef } from "react";

import { focusSettingsDetailTitle } from "./settingsPageTitle";

export interface SettingsDetail {
  readonly label: string;
  /** What `onBack` leads to, when that is not the page's list. */
  readonly parentLabel?: string | undefined;
  readonly onBack: () => void;
}

export const SettingsDetailContext = createContext<(detail: SettingsDetail | null) => void>(
  () => undefined,
);

/** Whether an item is open over its list, so the page head makes room for it. */
export const SettingsDetailOpenContext = createContext(false);

/**
 * One item of a settings list, open as its own page: its name joins the breadcrumb, and Escape
 * and the parent crumb go back to the list. Pass a null label while the list itself shows.
 */
export function useSettingsDetail(label: string | null, onBack: () => void, parentLabel?: string) {
  const setDetail = useContext(SettingsDetailContext);
  const goBack = useEffectEvent(onBack);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the breadcrumb lives in the page shell, above the list that knows what is open
  useLayoutEffect(() => {
    if (label === null) return;
    setDetail({ label, parentLabel, onBack: () => goBack() });
    return () => setDetail(null);
  }, [label, parentLabel, setDetail]);
  const open = label !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the row that opened the item left the page with the focus, so its title takes it
  useLayoutEffect(() => {
    if (!open) return;
    // Back from an item inside this one, the focus is already on that item's row.
    if (document.activeElement?.closest('[data-workspace-area="settings"]')) return;
    focusSettingsDetailTitle();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- an item opened inside this one changes only the parent
  }, [open, parentLabel]);
}

/**
 * Starts an opened item at its top, and goes back to where the list was, with the focus on the row
 * that opened it. The rows carry `data-settings-list-item`. Call the result as a row opens.
 */
export function useSettingsListReturn(openId: string | null) {
  const listTop = useRef(0);
  const lastOpen = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the page's own scroll and focus once the list or the item is on screen
  useLayoutEffect(() => {
    const scroller = document.querySelector<HTMLElement>("[data-settings-page-scroll]");
    if (openId !== null) {
      lastOpen.current = openId;
      if (scroller) scroller.scrollTop = 0;
      return;
    }
    if (lastOpen.current === null || !scroller) return;
    const top = listTop.current;
    // The page head comes back right after this commit and would push the list down.
    requestAnimationFrame(() => {
      scroller.scrollTop = top;
    });
    scroller
      .querySelector<HTMLElement>(
        `[data-settings-list-item="${CSS.escape(lastOpen.current)}"] button`,
      )
      ?.focus({ preventScroll: true });
    lastOpen.current = null;
  }, [openId]);
  return () => {
    listTop.current =
      document.querySelector<HTMLElement>("[data-settings-page-scroll]")?.scrollTop ?? 0;
  };
}
