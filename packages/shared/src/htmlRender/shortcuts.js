import {
  EVENT_CODE_SHORTCUT_KEYS,
  isMacPlatform,
  settingsAcceleratorLetterKey,
  shiftedBracketKey,
} from "../keybindingMatching.ts";
import { KEY_DOWN_METHOD, SHORTCUTS_METHOD } from "./protocol.ts";

function candidateKeys(event) {
  const key = event.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return [key];
  const code = event.code || "";
  const keys = [key];
  const bracket = shiftedBracketKey(event);
  if (bracket) keys.push(bracket);
  // The frame has no keyboard layout map, so only macOS drops the letter for the Settings chord.
  const settingsLetter = settingsAcceleratorLetterKey(event, isMacPlatform(navigator.platform));
  if (
    (event.key.length === 1 || event.key === "Dead") &&
    /^Key[A-Z]$/.test(code) &&
    !settingsLetter
  ) {
    keys.push(code.slice(3).toLowerCase());
  }
  const dedicatedPlus =
    key === "+" && !event.shiftKey && !event.altKey && !code.startsWith("Digit");
  if (!dedicatedPlus && Object.hasOwn(EVENT_CODE_SHORTCUT_KEYS, code)) {
    keys.push(EVENT_CODE_SHORTCUT_KEYS[code]);
  }
  return keys;
}

export function listenForShortcuts() {
  let shortcuts = [];
  let blocked = [];
  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0" || data.method !== SHORTCUTS_METHOD)
      return;
    const params = data.params;
    if (Array.isArray(params?.shortcuts) && Array.isArray(params.blocked)) {
      shortcuts = params.shortcuts;
      blocked = params.blocked;
    }
  });

  window.addEventListener(
    "keydown",
    (event) => {
      const target = event.composedPath()[0];
      if (
        !event.isTrusted ||
        event.isComposing ||
        (event.getModifierState("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) ||
        target?.isContentEditable ||
        /^(?:INPUT|TEXTAREA|SELECT)$/.test(target?.tagName)
      )
        return;

      const keys = candidateKeys(event);
      const { key, code, metaKey, ctrlKey, shiftKey, altKey, repeat } = event;
      const matches = (binding) =>
        binding &&
        binding.metaKey === metaKey &&
        binding.ctrlKey === ctrlKey &&
        binding.shiftKey === shiftKey &&
        binding.altKey === altKey &&
        keys.includes(binding.key);
      if (!shortcuts.some(matches) || blocked.some(matches)) return;

      const forward = (bubbled) => {
        window.removeEventListener("keydown", forward);
        if (bubbled !== event || event.defaultPrevented) return;
        event.preventDefault();
        window.parent.postMessage(
          {
            jsonrpc: "2.0",
            method: KEY_DOWN_METHOD,
            params: { key, code: code || "", metaKey, ctrlKey, shiftKey, altKey, repeat },
          },
          "*",
        );
      };
      window.addEventListener("keydown", forward);
      setTimeout(() => window.removeEventListener("keydown", forward));
    },
    true,
  );
}
