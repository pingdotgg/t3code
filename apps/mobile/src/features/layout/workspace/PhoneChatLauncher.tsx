import { useAtomValue } from "@effect/atom-react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect } from "react";
import { View } from "react-native";

import { EmptyState } from "../../../components/ui/EmptyState";
import { useProjects } from "../../../state/entities";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { shellCachesReadAtom, useEnvironmentShellReadiness } from "../../../state/shell";
import { useWorkspaceState } from "../../../state/workspace";
import { deriveHomeEmptyState } from "../../home/home-empty-state";
import { openSettings } from "../../settings/settings-navigation";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { shouldLaunchPhoneChat } from "./phone-chat-launch";

// Once per app process: later visits to Home show the empty state instead of re-opening a chat.
let launched = false;

/** Takes the thread list's place on iPhone, where the app opens on a new chat. */
export function PhoneChatLauncher() {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  const homeOnly = useNavigationState((state) => state.routes.length === 1);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const projects = useProjects();
  const { environments, state } = useWorkspaceState();
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const lastProject = AsyncResult.isSuccess(preferences)
    ? preferences.value.lastThreadProject
    : undefined;
  const lastEnvironmentId =
    lastProject !== undefined
      ? (environments.find((environment) => environment.environmentId === lastProject.environmentId)
          ?.environmentId ?? null)
      : null;
  const rememberedShell = useEnvironmentShellReadiness(lastEnvironmentId);
  const rememberedShellPending =
    !rememberedShell.cacheRead || rememberedShell.status === "synchronizing";
  const ready =
    homeOnly &&
    AsyncResult.isSuccess(preferences) &&
    shouldLaunchPhoneChat(preferences.value, projects, {
      isLoadingConnections: state.isLoadingConnections,
      shellCachesRead,
      networkStatus: state.networkStatus,
      hasSyncingConnectedEnvironment: state.hasSyncingConnectedEnvironment,
      environments,
      rememberedShellPending,
    });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a cold start latches on a deep link, or opens a new chat once initial readiness settles on Home
  useEffect(() => {
    if (launched) return;
    if (!homeOnly) {
      launched = true;
      return;
    }
    if (!ready) return;
    launched = true;
    startNewTask();
  }, [homeOnly, ready, startNewTask]);

  const emptyState = deriveHomeEmptyState(state, projects.length, messages);
  const initialPending =
    !launched &&
    (state.isLoadingConnections ||
      !shellCachesRead ||
      (lastEnvironmentId !== null && rememberedShellPending) ||
      emptyState.loading);

  if (initialPending) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState variant="plain" loading title={emptyState.title} detail={emptyState.detail} />
      </View>
    );
  }

  if (emptyState.showsAddEnvironment) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          variant="plain"
          title={emptyState.title}
          detail={emptyState.detail}
          actionLabel={gt`Add environment`}
          onAction={() => openSettings(navigation, "SettingsEnvironmentNew")}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 justify-center">
      <EmptyState
        variant="plain"
        title={gt`Start a new chat`}
        detail={gt`Pick up in your last project, or open the sidebar for your projects.`}
        actionLabel={gt`New chat`}
        onAction={startNewTask}
      />
    </View>
  );
}
