import { T, useGT } from "gt-react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { NewThreadButton } from "../../components/NewThreadButton";
import { FloatingActionButton } from "../../components/ui/FloatingActionButton";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { workspaceUsesColumns, type WorkspaceTab } from "./workspace/workspace-tabs-state";

export function WorkspaceEmptyDetail(props: {
  readonly tab?: WorkspaceTab | "settings";
  readonly onStartNewTask?: () => void;
  readonly onAddConnection?: () => void;
}) {
  const gt = useGT();
  const bots = props.tab === "bots";
  const pullRequests = props.tab === "pullRequests";
  const issues = props.tab === "issues";
  const settings = props.tab === "settings";
  if (props.tab !== undefined && props.tab !== "settings" && !workspaceUsesColumns(props.tab))
    return <View className="flex-1 bg-screen" />;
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
              title={gt("No environments connected")}
              detail={gt("Add an environment to load projects and start coding sessions.")}
              variant="plain"
              action={
                <FloatingActionButton
                  label={gt("Add environment")}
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
                ? gt("Select a setting")
                : bots
                  ? gt("Select a bot")
                  : pullRequests
                    ? gt("Select a pull request")
                    : issues
                      ? gt("Select an issue")
                      : gt("Select a thread")}
            </Text>
            <Text className="text-center text-base text-foreground-muted">
              {settings
                ? gt("Choose a page from the sidebar.")
                : bots
                  ? gt("Choose a bot from the sidebar to inspect it or open its thread.")
                  : pullRequests
                    ? gt("Choose a pull request from the sidebar to review it.")
                    : issues
                      ? gt("Choose an issue from the sidebar to read it.")
                      : Platform.OS === "android"
                        ? gt("Choose a thread from the sidebar or start a new thread.")
                        : gt("Choose a thread from the sidebar or start a new task.")}
            </Text>
            {props.onStartNewTask && !bots && !pullRequests && !issues && !settings ? (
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
