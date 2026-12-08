import { describe, expect, it, vi } from "vite-plus/test";

import { haloPhoneSettingsSections } from "./haloSettingsSections";

const row = (id: string): { id: string; target?: string; onPress?: () => void } => ({
  id,
  target: id,
});
const sections = [
  { rows: [row("SettingsAppearance")] },
  { title: "Connections", rows: [row("SettingsEnvironments")] },
  {
    title: "Agents",
    rows: [
      row("SettingsPermissions"),
      row("SettingsNotifications"),
      row("SettingsScheduledTasks"),
      row("SettingsUsage"),
    ],
  },
  { title: "Workspace", rows: [row("SettingsProjectOverview"), row("SettingsWorktrees")] },
  { rows: [row("SettingsOrganization"), row("SettingsNavigation")] },
];

describe("iPhone Settings list", () => {
  it("leaves out Workspace and Usage pages and keeps Notifications in the top group", () => {
    const result = haloPhoneSettingsSections(sections, false, () => {});
    expect(result.map((section) => section.rows.map((r) => r.id))).toEqual([
      ["SettingsAppearance", "SettingsNotifications"],
      ["SettingsEnvironments"],
      ["SettingsOrganization"],
    ]);
  });

  it("lets search find moved pages and opens them in their new place", () => {
    const open = vi.fn();
    const result = haloPhoneSettingsSections(sections, true, open);
    const worktrees = result.flatMap((s) => s.rows).find((r) => r.id === "SettingsWorktrees");
    expect(worktrees?.target).toBeUndefined();
    worktrees?.onPress?.();
    expect(open).toHaveBeenCalledWith("SettingsWorktrees");
  });
});
