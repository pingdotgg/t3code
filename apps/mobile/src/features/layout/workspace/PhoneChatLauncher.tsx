import { useAtomValue } from "@effect/atom-react";
import { useNavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { View } from "react-native";

import { EmptyState } from "../../../components/ui/EmptyState";
import { useProjects } from "../../../state/entities";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { shouldLaunchPhoneChat } from "./phone-chat-launch";

// Once per app process: later visits to Home show the empty state instead of re-opening a chat.
let launched = false;

/** Takes the thread list's place on iPhone, where the app opens on a new chat. */
export function PhoneChatLauncher() {
  const gt = useGT();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  const homeOnly = useNavigationState((state) => state.routes.length === 1);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const projects = useProjects();
  const ready =
    homeOnly &&
    AsyncResult.isSuccess(preferences) &&
    shouldLaunchPhoneChat(preferences.value, projects);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a cold start opens a new chat once the remembered project has loaded
  useEffect(() => {
    if (!ready || launched) return;
    launched = true;
    startNewTask();
  }, [ready, startNewTask]);

  return (
    <View className="flex-1 justify-center">
      <EmptyState
        variant="plain"
        title={gt("Start a new chat")}
        detail={gt("Pick up in your last project, or open the sidebar for your projects.")}
        actionLabel={gt("New chat")}
        onAction={startNewTask}
      />
    </View>
  );
}
