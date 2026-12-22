import { DEFAULT_BOT_ICON, effectiveBotName } from "@t3tools/contracts";
import type { SettingsPageTarget } from "./components/settings-page-targets";
import { overflowNavigationTabs } from "../layout/workspace/navigation-tab-order";
import {
  NAVIGATION_TAB_ICONS,
  WORKSPACE_TAB_LABELS,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "../layout/workspace/navigation-tabs";
import { BotPetIcon } from "../bot/BotPetIcon";
import { useActiveBotIcon, useActiveBotName } from "../../state/bot";
import { currentWorkspaceSelections } from "../layout/workspace/workspace-selection-store";
import { rememberedSettingsPage } from "../layout/workspace/workspace-tab-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { EmptyState } from "../../components/ui/EmptyState";
import { useAuth, useUser } from "@clerk/expo";
import { useNavigationState } from "@react-navigation/native";
import { use, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { deriveProjectGroupLabel } from "@t3tools/client-runtime/state/project-grouping";
import { hasToolsSettings } from "@t3tools/client-runtime/tools-settings";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection, SettingsSidebarContext } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

import { useSettingsListScope } from "./components/useSettingsListScope";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { filterSettingsSections } from "./settings-search";
import { usePaneRole } from "../../components/ui/Pane";
import { useGT, useMessages } from "gt-react-native";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { openAccount } from "../layout/account-presentation";

export function SettingsRouteScreen() {
  const list = useSettingsListPlacement();
  return <SettingsListScreen sidebar={list.sidebar} selected={list.selected} />;
}

/** The Settings list inside a workspace shell that draws its bar, title and search itself. */
export function WorkspaceSettingsList() {
  const list = useSettingsListPlacement();
  return (
    <SettingsSidebarContext value={list.sidebar ? { selected: list.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsListContent />
      </View>
    </SettingsSidebarContext>
  );
}

function useSettingsListPlacement() {
  const sidebar = usePaneRole() === "sidebar";
  // The page open beside the list: the route right above the Settings tab's route. While
  // another tab is open this list stays mounted, hidden, and must keep showing the page Settings
  // reopens on; otherwise returning shows it unselected for a frame before the page arrives.
  const selected = useNavigationState((state) => {
    const list = state.routes.findIndex((route) => route.name === "Settings");
    return list < 0
      ? rememberedSettingsPage(currentWorkspaceSelections())
      : (state.routes[list + 1]?.name ?? null);
  });
  return { sidebar, selected };
}

function SettingsListContent() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsRouteScreen /> : <LocalSettingsRouteScreen />;
}

export function SettingsListScreen(props: {
  readonly sidebar: boolean;
  readonly selected: string | null;
}) {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const settingsQuery = useWorkspaceTabsSelector((state) => state.tabs.settings.query);
  const { searchTrailing, ...scope } = useSettingsListScope();
  return (
    <SettingsSidebarContext value={props.sidebar ? { selected: props.selected } : null}>
      <View className="flex-1 bg-screen">
        <SettingsScreen
          title={gt`Settings`}
          workspaceRoot={props.sidebar}
          {...scope}
          search={
            workspace
              ? {
                  value: settingsQuery ?? "",
                  onChangeText: (query) =>
                    workspace.dispatch({ type: "query", tab: "settings", query }),
                  placeholder: gt`Search settings`,
                  trailing: searchTrailing,
                }
              : undefined
          }
        >
          <SettingsListContent />
        </SettingsScreen>
      </View>
    </SettingsSidebarContext>
  );
}

type SettingsListRow = ComponentProps<typeof SettingsRow> & { readonly id: string };

interface SettingsListSection {
  readonly title?: string;
  readonly rows: readonly SettingsListRow[];
}

function ConfiguredSettingsRouteScreen() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const accountLabel = !isLoaded
    ? gt`Checking`
    : !isSignedIn
      ? gt`Sign in`
      : (user?.primaryEmailAddress?.emailAddress ?? gt`Signed in`);

  return (
    <SettingsList
      connections={[
        {
          id: "account",
          icon: "person.crop.circle",
          label: gt`T3 Account`,
          value: accountLabel,
          disabled: !isLoaded,
          onPress: openAccount,
        },
        environmentsRow(gt`Environments`, Object.keys(savedConnectionsById).length),
        {
          id: "SettingsNotifications",
          icon: "bell.badge",
          label: gt`Notifications`,
          target: "SettingsNotifications",
        },
      ]}
    />
  );
}

function LocalSettingsRouteScreen() {
  const gt = useGT();
  const { savedConnectionsById } = useSavedRemoteConnections();
  return (
    <SettingsList
      connections={[environmentsRow(gt`Environments`, Object.keys(savedConnectionsById).length)]}
    />
  );
}

function environmentsRow(label: string, count: number): SettingsListRow {
  return {
    id: "SettingsEnvironments",
    icon: "desktopcomputer",
    label,
    value: `${count}`,
    valuePosition: "trailing",
    target: "SettingsEnvironments",
  };
}

function SettingsList(props: { readonly connections: readonly SettingsListRow[] }) {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  // UIKit's scroll-edge material takes the scroll view's own color; like the chat list, match
  // the sidebar's surface so the bar doesn't darken over content at rest.
  // Grouped cards only lift off the screen surface; the drawer is as dark as they are.
  const listSurface = use(SettingsSidebarContext) ? "bg-drawer" : "bg-screen";
  const insets = useSafeAreaInsets();
  // UIKit insets the scroll view by its column's safe area, which this context can report as 0.
  const bottomSafeArea = useNativeColumnLayoutMetrics()?.safeArea.bottom ?? insets.bottom;
  const workspace = useWorkspaceTabControls();
  const query = useWorkspaceTabsSelector((state) => state.tabs.settings.query) ?? "";
  const overflowRows = useOverflowRows();
  const indexSections = useSettingsIndexSections();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const hasMeituanIntegration = availableTargets.some(
    (target) => target.serverConfig.settings.meituanIntegrationEnabled === true,
  );
  const sections = filterSettingsSections(
    [
      { rows: overflowRows },
      {
        title: gt`Connections`,
        rows: [
          ...props.connections,
          ...(hasMeituanIntegration
            ? [
                {
                  id: "SettingsMeituan",
                  icon: "cube",
                  label: t("Meituan integration"),
                  target: "SettingsMeituan",
                } satisfies SettingsListRow,
              ]
            : []),
          {
            id: "SettingsSharingAccess",
            icon: "square.and.arrow.up",
            label: t("Sharing & access"),
            target: "SettingsSharingAccess",
          },
        ] satisfies readonly SettingsListRow[],
      },
      ...indexSections,
    ],
    query,
    t,
    m,
  );

  return (
    <View collapsable={false} className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className={`flex-1 ${listSurface}`}
        contentContainerClassName={
          Platform.OS === "android" ? "gap-6 px-3 pt-4" : "gap-4 px-5 pt-4"
        }
        contentContainerStyle={{
          // The workspace's clearance keeps the last row above its search field and keyboard.
          paddingBottom:
            Platform.OS === "ios"
              ? Math.max(Math.max(bottomSafeArea, 18) + 18, workspace?.bottomClearance ?? 0) -
                bottomSafeArea
              : Math.max(Math.max(insets.bottom, 18) + 18, workspace?.bottomClearance ?? 0),
        }}
      >
        {sections.length ? (
          sections.map((section, index) => (
            <SettingsSection
              key={section.title ?? `untitled-${index}`}
              title={section.title}
              plain={Platform.OS === "android"}
            >
              {section.rows.map(({ id, ...row }) => (
                <SettingsRow key={id} {...row} plain={Platform.OS === "android"} />
              ))}
            </SettingsSection>
          ))
        ) : (
          <EmptyState
            variant="plain"
            icon="magnifyingglass"
            title={gt`No results`}
            detail={gt`No settings match “${{ query: query.trim() }}”.`}
          />
        )}
      </ScrollView>
    </View>
  );
}

function useSettingsIndexSections(): SettingsListSection[] {
  const gt = useGT();
  const { themeVariables } = useAppearancePreferences();
  const { availableTargets, selectedTargets, projectGroups, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  const noServerTargets = selectedTargets.length === 0;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const scopedProjectMembers =
    selectedProject?.members
      .map((member) => member.project)
      .filter((project) =>
        selectedTargets.some((target) => target.environmentId === project.environmentId),
      ) ?? [];
  const projectLabel =
    selectedProject && scopedProjectMembers.length > 0
      ? deriveProjectGroupLabel({
          groupKey: selectedProject.key,
          representative: scopedProjectMembers[0]!,
          members: scopedProjectMembers,
        })
      : (selectedProject?.label ?? gt`Unavailable project`);
  const page = (
    target: SettingsPageTarget,
    icon: SettingsListRow["icon"],
    label: string,
    extra?: Pick<SettingsListRow, "disabled" | "value">,
  ): SettingsListRow => ({ id: target, icon, label, target, ...extra });
  const serverPage = (target: SettingsPageTarget, icon: SettingsListRow["icon"], label: string) =>
    page(target, icon, label, { disabled: noServerTargets });
  const botTarget =
    selectedTargets.find((target) => target.serverConfig.settings.botEnabled === true) ??
    selectedTargets[0] ??
    availableTargets[0];
  // The same pages and groups as Settings on web, minus what mobile has no setting for.
  return [
    {
      title: Platform.OS === "android" ? gt`Preferences` : undefined,
      rows: [
        page("SettingsOrganization", "gearshape", gt`General`),
        page("SettingsAppearance", "paintbrush", gt`Appearance`),
        page("SettingsThreadRows", "text.alignleft", gt`Thread rows`),
        page("SettingsThreadMenu", "ellipsis.circle", gt`Thread menu`),
        page("SettingsFollowUp", "bubble.left.and.bubble.right", gt`Chat`),
        page("SettingsNavigation", "line.3.horizontal", gt`Navigation tabs`),
        page("SettingsKeyboard", "keyboard", gt`Keyboard`),
        page("SettingsVoice", "mic", gt`Voice`),
      ],
    },
    {
      title: gt`Agents`,
      rows: [
        ...(botTarget
          ? [
              {
                id: "SettingsBot",
                leading: (
                  <BotPetIcon
                    icon={botTarget.serverConfig.settings.botIcon ?? DEFAULT_BOT_ICON}
                    size={20}
                    color={themeVariables["--color-icon"]}
                  />
                ),
                label: effectiveBotName(botTarget.serverConfig.settings.botName),
                target: "SettingsBot",
                disabled: noServerTargets,
                ...(botTarget.serverConfig.settings.botEnabled === true ? {} : { value: gt`Off` }),
              } satisfies SettingsListRow,
            ]
          : []),
        serverPage("SettingsProviderAccounts", "person.crop.circle", gt`Providers`),
        serverPage("SettingsSkills", "doc.text", gt`Skills`),
        serverPage("SettingsThreads", "text.bubble", gt`Threads`),
        page("SettingsScheduledTasks", "clock", gt`Scheduled tasks`),
        // As on web, only once an environment has MCP servers or the Labs gateway on.
        ...(selectedTargets.some((target) => hasToolsSettings(target.serverConfig.settings))
          ? [serverPage("SettingsTools", "wrench.and.screwdriver", gt`Tools`)]
          : []),
      ],
    },
    {
      title: gt`Code`,
      rows: [
        page(
          "SettingsProjectOverview",
          "folder",
          gt`Projects`,
          selectedProjectKey !== null ? { value: projectLabel } : undefined,
        ),
        serverPage("SettingsEnvironmentSourceControl", "arrow.triangle.branch", gt`Source control`),
        serverPage("SettingsWorktrees", "square.on.square", gt`Worktrees`),
      ],
    },
    {
      title: Platform.OS === "android" ? gt`Application` : undefined,
      rows: [
        serverPage("SettingsEnvironmentMaintenance", "arrow.clockwise", gt`Maintenance`),
        page("SettingsAbout", "info.circle", gt`About`),
        page("SettingsArchive", "archivebox", gt`Archive`),
      ],
    },
  ];
}

function useOverflowRows(): SettingsListRow[] {
  const m = useMessages();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const botName = useActiveBotName();
  const botIcon = useActiveBotIcon();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { androidNavigationStyle, themeVariables } = useAppearancePreferences();
  // The material bottom bar holds all five primary tabs; the split-view rail holds them too.
  const capacity = Platform.OS === "android" && androidNavigationStyle === "material" ? 5 : 4;
  const tabs =
    Platform.OS === "android" && layout.usesSplitView
      ? []
      : overflowNavigationTabs(order, hidden, capacity);
  const selectTab = useSelectWorkspaceTab();
  return tabs.map((tab) => ({
    id: tab,
    ...(tab === "bot"
      ? {
          leading: <BotPetIcon icon={botIcon} size={20} color={themeVariables["--color-icon"]} />,
        }
      : { icon: NAVIGATION_TAB_ICONS[tab] }),
    label: tab === "bot" ? botName : m(WORKSPACE_TAB_LABELS[tab]),
    onPress: () => selectTab(tab),
  }));
}
