import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";

type HubRow = Omit<ComponentProps<typeof SettingsRow>, "target"> & { readonly id: string };

/**
 * Halo's Workspace tab on iPhone: agent activity, review work, automations and project tools.
 * Its pages push over the tabs, so Back returns here rather than to Settings.
 */
export function WorkspaceHubScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const selectTab = useSelectWorkspaceTab();
  const insets = useSafeAreaInsets();
  const workspace = useWorkspaceTabControls();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const offline = selectedTargets.length === 0;
  const push = (route: "AgentActivity" | HubPage) => () => {
    // A quick second tap would stack the page twice.
    if (navigation.getState()?.routes.at(-1)?.name === route) return;
    navigation.dispatch(StackActions.push(route));
  };
  const serverRow = (row: HubRow): HubRow =>
    offline
      ? { ...row, disabled: true, value: gt({ context: "connection status" })`Offline` }
      : row;
  const sections: ReadonlyArray<{ readonly title: string; readonly rows: readonly HubRow[] }> = [
    {
      title: gt`Agents`,
      rows: [
        {
          id: "activity",
          icon: "bolt.circle",
          label: gt`Agent activity`,
          onPress: push("AgentActivity"),
        },
        {
          id: "permissions",
          icon: "exclamationmark.shield",
          label: gt`Permissions`,
          onPress: push("SettingsPermissions"),
        },
        {
          id: "automations",
          icon: "clock",
          label: gt`Automations`,
          onPress: push("SettingsScheduledTasks"),
        },
      ],
    },
    {
      title: gt`Code review`,
      rows: [
        {
          id: "pull-requests",
          icon: PullRequestGlyph.pullRequest,
          label: gt`Pull requests`,
          onPress: () => selectTab("pullRequests"),
        },
        {
          id: "issues",
          icon: "git.issue",
          label: gt({ context: "navigation tab, issues from an issue tracker" })`Issues`,
          onPress: () => selectTab("issues"),
        },
      ],
    },
    {
      title: gt`Projects`,
      rows: [
        {
          id: "projects",
          icon: "folder",
          label: gt`Projects`,
          onPress: push("SettingsProjectOverview"),
        },
        serverRow({
          id: "source-control",
          icon: "arrow.triangle.branch",
          label: gt`Source control & issues`,
          onPress: push("SettingsEnvironmentSourceControl"),
        }),
        serverRow({
          id: "worktrees",
          icon: "square.on.square",
          label: gt`Worktrees`,
          onPress: push("SettingsWorktrees"),
        }),
      ],
    },
  ];
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1 bg-screen"
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{
        paddingBottom: Math.max(insets.bottom + 18, workspace?.bottomClearance ?? 0),
      }}
    >
      {sections.map((section) => (
        <SettingsSection key={section.title} title={section.title}>
          {section.rows.map(({ id, ...row }, index) => (
            <View key={id}>
              {index > 0 ? <View className="ml-14 border-t border-border-subtle" /> : null}
              <SettingsRow {...row} />
            </View>
          ))}
        </SettingsSection>
      ))}
    </ScrollView>
  );
}

type HubPage =
  | "SettingsPermissions"
  | "SettingsScheduledTasks"
  | "SettingsProjectOverview"
  | "SettingsEnvironmentSourceControl"
  | "SettingsWorktrees";
