import type { HaloWorkspacePage } from "../workspace-hub/haloWorkspacePages";

const WORKSPACE_PAGES: ReadonlySet<string> = new Set<HaloWorkspacePage>([
  "SettingsPermissions",
  "SettingsScheduledTasks",
  "SettingsUsage",
  "SettingsProjectOverview",
  "SettingsEnvironmentSourceControl",
  "SettingsWorktrees",
]);

interface Row {
  readonly id: string;
  readonly target?: string;
  readonly onPress?: () => void;
}

interface Section<R extends Row> {
  readonly title?: string;
  readonly rows: readonly R[];
}

/**
 * The iPhone Settings list: pages the Workspace and Usage tabs hold leave it, and Notifications
 * joins the top group. Search still finds the moved pages and opens them where they now live.
 * The bar's order is fixed on iPhone, so Navigation tabs has nothing to change.
 */
export function haloPhoneSettingsSections<R extends Row, S extends Section<R>>(
  sections: readonly S[],
  searching: boolean,
  openPage: (page: HaloWorkspacePage) => void,
): S[] {
  const notifications = sections
    .flatMap((section) => section.rows)
    .filter((row) => row.id === "SettingsNotifications");
  const kept = sections.map((section, index) => {
    const rows = section.rows.flatMap((row): R[] => {
      if (row.id === "SettingsNavigation") return [];
      if (row.id === "SettingsNotifications") return [];
      if (!WORKSPACE_PAGES.has(row.id)) return [row];
      if (!searching) return [];
      return [{ ...row, target: undefined, onPress: () => openPage(row.id as HaloWorkspacePage) }];
    });
    return { ...section, rows: index === 0 ? [...rows, ...notifications] : rows };
  });
  return kept.filter((section) => section.rows.length > 0);
}
