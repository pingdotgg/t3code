import { useNavigation } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { NewThreadButton } from "../../components/NewThreadButton";
import { FloatingActionButton } from "../../components/ui/FloatingActionButton";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useWorkspaceState } from "../../state/workspace";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectComputerPicker } from "../connection/T3ConnectComputerPicker";
import { openSettings } from "../settings/settings-navigation";
import { workspaceUsesColumns, type WorkspaceTab } from "./workspace/workspace-tabs-state";

export function WorkspaceEmptyDetail(props: {
  readonly tab?: WorkspaceTab | "settings";
  readonly onStartNewTask?: () => void;
  readonly onAddConnection?: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { state: catalogState } = useWorkspaceState();
  const [setupInProgress, setSetupInProgress] = useState(false);
  const pullRequests = props.tab === "pullRequests";
  const issues = props.tab === "issues";
  const settings = props.tab === "settings";
  if (props.tab !== undefined && props.tab !== "settings" && !workspaceUsesColumns(props.tab))
    return <View className="flex-1 bg-screen" />;

  const showFirstRunConnect =
    !settings &&
    hasCloudPublicConfig() &&
    (setupInProgress || (!catalogState.isLoadingConnections && !catalogState.hasConnections));

  if (showFirstRunConnect) {
    return (
      <ScreenContent surface="screen">
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className={Platform.OS === "android" ? "flex-1" : "flex-1 bg-screen"}
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            alignItems: "center",
            paddingHorizontal: 32,
            paddingVertical: 24,
          }}
        >
          <View className="w-full max-w-[430px]">
            <T3ConnectComputerPicker
              variant="landing"
              active
              onSelectionStart={() => setSetupInProgress(true)}
              onSelectedLive={() => setSetupInProgress(false)}
              onAdvanced={() => {
                setSetupInProgress(false);
                openSettings(navigation, "SettingsEnvironmentNew", { mode: "direct" });
              }}
            />
          </View>
        </ScrollView>
      </ScreenContent>
    );
  }

  return (
    <ScreenContent surface="screen">
      <View
        className={
          Platform.OS === "android"
            ? "flex-1 items-center justify-center px-10"
            : "flex-1 items-center justify-center bg-screen px-10"
        }
      >
        {props.onAddConnection ? (
          <View className="w-full max-w-[430px]">
            <EmptyState
              title={gt`No environments connected`}
              detail={gt`Add an environment to load projects and start coding sessions.`}
              variant="plain"
              action={
                <FloatingActionButton
                  label={gt`Add environment`}
                  icon="plus"
                  variant="extended"
                  tone="primary"
                  onPress={props.onAddConnection}
                />
              }
            />
          </View>
        ) : (
          <View className="max-w-[360px] items-center gap-3">
            <SymbolView
              name="sidebar.left"
              size={34}
              tintColorClassName="accent-icon-subtle"
              type="hierarchical"
            />
            <Text className="text-center text-xl font-t3-bold">
              {settings
                ? gt`Select a setting`
                : pullRequests
                  ? gt`Select a pull request`
                  : issues
                    ? gt`Select an issue`
                    : gt`Select a thread`}
            </Text>
            <Text className="text-center text-base text-foreground-muted">
              {settings
                ? gt`Choose a page from the sidebar.`
                : pullRequests
                  ? gt`Choose a pull request from the sidebar to review it.`
                  : issues
                    ? gt`Choose an issue from the sidebar to read it.`
                    : Platform.OS === "android"
                      ? gt`Choose a thread from the sidebar or start a new thread.`
                      : gt`Choose a thread from the sidebar or start a new task.`}
            </Text>
            {props.onStartNewTask && !pullRequests && !issues && !settings ? (
              Platform.OS === "android" ? (
                <NewThreadButton extended className="mt-2" onPress={props.onStartNewTask} />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  className="mt-2 flex-row items-center gap-2 rounded-full bg-primary px-5 py-3 active:opacity-70"
                  onPress={props.onStartNewTask}
                >
                  <Text className="text-base font-t3-bold text-primary-foreground">
                    <T>New thread</T>
                  </Text>
                </Pressable>
              )
            ) : null}
          </View>
        )}
      </View>
    </ScreenContent>
  );
}
