// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { GlobalShortcut } from "electron";
import { isQuickChatShortcut } from "@t3tools/shared/quickChat";

export function createQuickChatController(
  registry: Pick<GlobalShortcut, "register" | "unregister">,
  toggle: () => void,
) {
  let registered: string | null = null;
  function setShortcut(shortcut: string | null) {
    if (registered !== null && shortcut !== registered) {
      registry.unregister(registered);
      registered = null;
    }
    if (registered === null && shortcut !== null && isQuickChatShortcut(shortcut)) {
      try {
        if (registry.register(shortcut, toggle)) registered = shortcut;
      } catch {
        // Some desktops reject unsupported global accelerators by throwing.
      }
    }
    return { shortcut, registered: registered !== null };
  }
  return { setShortcut, dispose: () => setShortcut(null) };
}
