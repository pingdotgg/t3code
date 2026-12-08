import {
  isSettingsSectionVisible,
  type KeybindingCommand,
  type ManagedPolicyUi,
  type ResolvedKeybindingsConfig,
  type UiSurface,
} from "@t3tools/contracts";

import { hiddenSettingRowIds } from "./plana/policyAdminSettings";

export interface UiSurfaces {
  readonly visible: (surface: UiSurface) => boolean;
  readonly settingsSectionVisible: (pathname: string) => boolean;
  /** Whether a Settings row, by its search id, survives the policy's hidden settings. */
  readonly settingRowVisible: (rowId: string | undefined) => boolean;
}

export function resolveUiSurfaces(ui: ManagedPolicyUi | undefined): UiSurfaces {
  const hidden = ui?.hidden ?? [];
  const hiddenRows = hiddenSettingRowIds(ui?.hiddenSettings ?? []);
  return {
    visible: (surface) => !hidden.includes(surface),
    settingsSectionVisible: (pathname) => isSettingsSectionVisible(ui, pathname),
    settingRowVisible: (rowId) => rowId === undefined || !hiddenRows.has(rowId),
  };
}

const KEYBINDING_SURFACE_PREFIXES: ReadonlyArray<readonly [prefix: string, surface: UiSurface]> = [
  ["terminal.", "dev"],
  ["rightPanel.", "dev"],
  ["threadPanel.", "workspaceDetails"],
  ["diff.", "dev"],
  ["preview.", "dev"],
  ["filePicker.", "dev"],
  ["projectSearch.", "dev"],
  ["usage.", "dev"],
  ["themeEditor.", "dev"],
  ["editor.", "dev"],
  ["script.", "dev"],
  ["thread.copyReference", "dev"],
  ["pullRequest.", "git"],
  ["composer.branch", "git"],
  ["composer.workspace", "git"],
  ["composer.previousWorktree", "git"],
  ["composer.host", "git"],
  ["composer.cycleHost", "git"],
  ["modelPicker.", "modelPicker"],
  ["composer.effort", "modelPicker"],
  ["composer.increaseEffort", "modelPicker"],
  ["composer.decreaseEffort", "modelPicker"],
  ["composer.mode", "accessControls"],
];

function keybindingCommandSurface(command: KeybindingCommand): UiSurface | undefined {
  return KEYBINDING_SURFACE_PREFIXES.find(([prefix]) => command.startsWith(prefix))?.[1];
}

/** Drops shortcuts whose command opens a hidden surface, so every shortcut handler skips them. */
export function withoutHiddenKeybindings(
  keybindings: ResolvedKeybindingsConfig,
  ui: ManagedPolicyUi | undefined,
): ResolvedKeybindingsConfig {
  const hidden = ui?.hidden ?? [];
  if (hidden.length === 0) return keybindings;
  return keybindings.filter((binding) => {
    const surface = keybindingCommandSurface(binding.command);
    return surface === undefined || !hidden.includes(surface);
  });
}
