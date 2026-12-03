import {
  effectiveHiddenSurfaces,
  isSettingsSectionVisible,
  PLANA_DEFAULT_HIDDEN_SURFACES,
  type KeybindingCommand,
  type ManagedPolicyUi,
  type ResolvedKeybindingsConfig,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";

export { effectiveHiddenSurfaces, PLANA_DEFAULT_HIDDEN_SURFACES };

export interface UiSurfaces {
  readonly shell: UiShell;
  readonly visible: (surface: UiSurface) => boolean;
  readonly settingsSectionVisible: (pathname: string) => boolean;
}

export function resolveUiSurfaces(ui: ManagedPolicyUi | undefined): UiSurfaces {
  const shell = ui?.shell ?? "plana";
  const hidden = effectiveHiddenSurfaces(ui);
  return {
    // This fork ships Plana; a policy can still choose the default T3 Code shell.
    shell,
    visible: (surface) => !hidden.includes(surface),
    settingsSectionVisible: (pathname) => isSettingsSectionVisible(ui, pathname),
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
  const hidden = effectiveHiddenSurfaces(ui);
  if (hidden.length === 0) return keybindings;
  return keybindings.filter((binding) => {
    const surface = keybindingCommandSurface(binding.command);
    return surface === undefined || !hidden.includes(surface);
  });
}
