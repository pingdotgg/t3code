import type { PluginCommand, PluginInstallation } from "@t3tools/contracts";
import {
  matchesKeybindingShortcut,
  parseKeybindingShortcut,
  type ShortcutEventLike,
} from "@t3tools/shared/keybindings";

export function matchPluginShortcut(
  plugins: readonly PluginInstallation[],
  event: ShortcutEventLike,
  platform: string,
): PluginCommand | undefined {
  if (event.key === "Enter" || event.key === "Escape" || event.getModifierState?.("AltGraph")) {
    return;
  }
  let match: PluginCommand | undefined;
  for (const { enabled, manifest } of plugins) {
    if (!enabled) continue;
    for (const command of manifest.contributes?.commands ?? []) {
      const shortcut = command.shortcut && parseKeybindingShortcut(command.shortcut);
      if (
        !shortcut ||
        !(shortcut.modKey || ((shortcut.metaKey || shortcut.ctrlKey) && shortcut.shiftKey)) ||
        !matchesKeybindingShortcut(event, shortcut, platform)
      ) {
        continue;
      }
      if (match) return;
      match = command;
    }
  }
  return match;
}
