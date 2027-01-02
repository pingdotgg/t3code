import type { ComputerWindow } from "@t3tools/contracts/computer";

const SYSTEM_SETTINGS_APP =
  /^(?:com\.apple\.systempreferences|com\.apple\.systemsettings|system settings|system preferences)$/i;

// Sidebar pane IDs (not localized). Anything else, including security, privacy, accounts,
// network and sharing, stays off limits.
const ALLOWED_PANES = new Set([
  "com.apple.Accessibility-Settings.extension",
  "com.apple.Appearance-Settings.extension",
  "com.apple.Battery-Settings.extension",
  "com.apple.BluetoothSettings",
  "com.apple.ControlCenter-Settings.extension",
  "com.apple.Desktop-Settings.extension",
  "com.apple.Displays-Settings.extension",
  "com.apple.Focus-Settings.extension",
  "com.apple.Keyboard-Settings.extension",
  "com.apple.Mouse-Settings.extension",
  "com.apple.Notifications-Settings.extension",
  "com.apple.Print-Scan-Settings.extension",
  "com.apple.ScreenSaver-Settings.extension",
  "com.apple.Siri-Settings.extension",
  "com.apple.Sound-Settings.extension",
  "com.apple.Spotlight-Settings.extension",
  "com.apple.Trackpad-Settings.extension",
  "com.apple.Wallpaper-Settings.extension",
]);

export const SYSTEM_SETTINGS_UNVERIFIED =
  "System Settings is protected until T3 Code checks which pane is open. Act on its window directly.";

export const isSystemSettingsWindow = (win: ComputerWindow): boolean =>
  SYSTEM_SETTINGS_APP.test(win.bundleId ?? "") || SYSTEM_SETTINGS_APP.test(win.appName.trim());

export const systemSettingsPaneArgs = (win: ComputerWindow) => ({
  pid: win.pid,
  window_id: Number(win.windowId),
  tree_format: "both",
  include_screenshot: false,
  max_depth: 5,
});

interface PaneElement {
  readonly element_index: number;
  readonly parent_index?: number;
  readonly role?: string;
  readonly selected?: boolean;
  readonly label?: string;
}

const GENERAL_PANE = "com.apple.systempreferences.GeneralSettings";

/**
 * Why the System Settings window in a `get_window_state` read (`tree_format: "both"`) is off
 * limits, or null when its pane is allowed. The pane is the selected sidebar row's ID; window
 * titles are localized and ambiguous (Privacy & Security › Accessibility is titled
 * "Accessibility").
 */
export const systemSettingsDenyReason = (structuredJson: string | undefined): string | null => {
  let state: {
    elements?: ReadonlyArray<PaneElement>;
    tree_markdown?: string;
    window_title?: string;
  };
  try {
    state = JSON.parse(structuredJson ?? "");
  } catch {
    return SYSTEM_SETTINGS_PANE_DENIED;
  }
  const elements = state.elements ?? [];
  const sidebar = elements.find((el) => el.role === "AXOutline");
  const selected = elements.filter(
    (el) =>
      el.role === "AXRow" && el.parent_index === sidebar?.element_index && el.selected === true,
  );
  const label =
    selected.length === 1
      ? elements.find(
          (el) => el.role === "AXStaticText" && el.parent_index === selected[0]!.element_index,
        )
      : undefined;
  if (label === undefined) return SYSTEM_SETTINGS_PANE_DENIED;
  const line = (state.tree_markdown ?? "")
    .split("\n")
    .find((row) => row.trimStart().startsWith(`- [${label.element_index}] `));
  const pane = line?.match(/\[id=([^\s\]]+)/)?.[1]?.split(/[*:]/, 1)[0];
  if (pane !== undefined && ALLOWED_PANES.has(pane)) return null;
  // General's overview only links to its subpanes (Sharing, Login Items, Transfer or Reset…),
  // which keep General selected but take their own title.
  const title = state.window_title?.trim() ?? "";
  if (pane === GENERAL_PANE && (title === "" || title === label.label)) return null;
  return SYSTEM_SETTINGS_PANE_DENIED;
};

const SYSTEM_SETTINGS_PANE_DENIED =
  "Agents can only use everyday System Settings panes such as Appearance, Desktop & Dock, Keyboard, Displays, Sound, Notifications and Accessibility. Security, privacy, account, network and sharing panes stay off limits. To leave this pane, quit System Settings and launch it again with computer_app: it opens on General, where you can pick a pane in the sidebar.";
