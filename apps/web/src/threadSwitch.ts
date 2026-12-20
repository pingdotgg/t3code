import { flushSync } from "react-dom";
import { create } from "zustand";

import { dismissChatOverlays } from "./components/chat/threadOverlayRetention";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "./threadRoutes";

// In WebKit, resuming a retained timeline and focusing its editor costs more
// than updating a single chat in place, especially during a run.
export const keepRecentChats = globalThis.navigator?.vendor !== "Apple Computer, Inc.";

export const usePendingThread = create<ThreadRouteTarget | null>(() => null);
export const preparedChats = new WeakMap<
  HTMLElement,
  { portals: HTMLElement; show: () => Set<() => void> }
>();

let finish: (() => void) | undefined;
let pendingFocus: (() => void) | undefined;

// Focusing the new editor forces layout. An early key also finishes the
// switch, so it still reaches the new editor before dispatch.
export function focusAfterThreadSwitch(focus: () => void) {
  if (finish) pendingFocus = focus;
  else focus();
}

// Finish before the window's shortcut handlers can send input to the old chat.
function finishSwitch() {
  finish?.();
}
if (keepRecentChats && typeof window !== "undefined") {
  window.addEventListener("keydown", finishSwitch, true);
  window.addEventListener("pointerdown", finishSwitch, true);
  window.addEventListener("paste", finishSwitch, true);
}

export function loadThreadRoute(path: string, load: () => Promise<void>): Promise<void> {
  finishSwitch();
  if (typeof document === "undefined" || document.hidden) return load();
  const parts = path.replace(/\/$/, "").split("/");
  if (parts.length !== 3) return load();
  let environmentId, threadId;
  try {
    environmentId = decodeURIComponent(parts[1]!);
    threadId = decodeURIComponent(parts[2]!);
  } catch {
    return load();
  }
  const shown = document.querySelectorAll<HTMLElement>(
    "[data-thread-slot]:not([inert], [inert] *)",
  );
  const current = shown[0];
  if (
    shown.length !== 1 ||
    !current ||
    !current.parentElement ||
    current.querySelector("[data-browser-surface-slot]")
  )
    return load();

  const draft = environmentId === "draft";
  const route = `${environmentId}:${threadId}`;
  if (current.dataset.threadRoute === route) return load();
  const target = current.parentElement.querySelector<HTMLElement>(
    `[data-thread-route="${CSS.escape(route)}"][inert]`,
  );
  // A cold route still goes through ThreadRouteView's visibility checks.
  // Only advance the chat on a known thread path, never a settings or project page.
  if (!target && current.dataset.threadEnvironment !== environmentId) return load();
  const next = resolveThreadRouteTarget(
    draft ? { draftId: threadId } : { environmentId, threadId },
  );
  if (!next) return load();
  return new Promise<void>((resolve) => {
    const commit = () => {
      if (finish !== commit) return;
      finish = undefined;
      const focus = pendingFocus;
      pendingFocus = undefined;
      focus?.();
      if (usePendingThread.getState() !== next)
        flushSync(() => usePendingThread.setState(next, true));
      resolve(
        load().finally(() => {
          if (usePendingThread.getState() === next) usePendingThread.setState(null);
        }),
      );
    };
    finish = commit;
    if (target) {
      const onShow = preparedChats.get(target)?.show();
      if (!target.isConnected) return commit();
      if (current.dataset.threadSlot) dismissChatOverlays(current.dataset.threadSlot, current);
      preparedChats.get(current)?.portals.remove();
      current.inert = true;
      current.ariaHidden = "true";
      target.inert = false;
      target.ariaHidden = "false";
      if (onShow) for (const start of onShow) start();
    } else {
      usePendingThread.setState(next, true);
    }
    requestAnimationFrame(() => setTimeout(commit, 0));
  });
}
