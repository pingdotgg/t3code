import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { createPopoutContainer, preparePopoutDocument } from "~/threadPopoutStore";

export interface BrowserPopout {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly floatHost: ScopedThreadRef;
  readonly window: Window;
  readonly content: HTMLElement;
  readonly popups: HTMLElement;
  readonly close: () => void;
  readonly reveal: () => void;
}

export const useBrowserPopouts = create<readonly BrowserPopout[]>(() => []);
const opening = new Set<string>();
let nextWindow = 0;

export function useBrowserPopout(runtimeTabId: string | null) {
  return useBrowserPopouts((windows) => windows.find((entry) => entry.key === runtimeTabId));
}

export async function openBrowserPopout(
  threadRef: ScopedThreadRef,
  tabId: string,
  key: string,
  floatHost: ScopedThreadRef,
) {
  const existing = useBrowserPopouts.getState().find((entry) => entry.key === key);
  if (existing) return existing.reveal();
  if (opening.has(key)) return;
  opening.add(key);
  try {
    const name = `t3-browser-popout:${++nextWindow}`;
    // Web browsers require window.open in the original click, before any await.
    if (window.desktopBridge) await window.desktopBridge.allowThreadPopout(name);
    const width = Math.min(1200, Math.round(window.screen.availWidth * 0.9));
    const height = Math.min(800, Math.round(window.screen.availHeight * 0.9));
    const child = window.open(
      "about:blank",
      window.desktopBridge ? name : "_blank",
      `popup,width=${width},height=${height}`,
    );
    if (!child) throw new Error("Could not open the browser window.");
    const stopMirroring = preparePopoutDocument(child.document);
    const close = () => {
      child.removeEventListener("pagehide", close);
      window.removeEventListener("pagehide", close);
      stopMirroring();
      useBrowserPopouts.setState(
        (windows) => windows.filter((entry) => entry.window !== child),
        true,
      );
      child.close();
    };
    child.addEventListener("pagehide", close);
    window.addEventListener("pagehide", close);
    const popout: BrowserPopout = {
      key,
      threadRef,
      tabId,
      floatHost,
      window: child,
      content: createPopoutContainer(child.document),
      popups: createPopoutContainer(child.document),
      close,
      reveal: () => {
        if (window.desktopBridge) void window.desktopBridge.revealThreadPopout(name);
        else child.focus();
      },
    };
    useBrowserPopouts.setState((windows) => [...windows, popout], true);
  } finally {
    opening.delete(key);
  }
}
