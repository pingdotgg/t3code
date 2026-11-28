import { createStackNavigator } from "react-nitro-navigation";

import type { SettingsRoutes } from "../../routes.ts";
import { AboutScreen, ClientStorageScreen, LegalScreen, LicensesScreen } from "./AboutScreens.tsx";
import { AddEnvironmentScreen } from "./AddEnvironmentScreen.tsx";
import { ConnectScreen } from "./ConnectScreen.tsx";
import { EnvironmentScreen } from "./EnvironmentScreen.tsx";
import { EnvironmentsScreen } from "./EnvironmentsScreen.tsx";
import { AppearanceScreen, ChatScreen, GeneralScreen } from "./PreferencePages.tsx";
import { ProjectScreen, ProjectsScreen } from "./ProjectsScreen.tsx";
import { ProvidersScreen } from "./ProvidersScreen.tsx";
import { ScheduledTaskScreen, ScheduledTasksScreen } from "./ScheduledTasksScreen.tsx";
import { SERVER_SETTINGS_TITLES, ServerSettingsScreen } from "./ServerSettingsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import { VoiceModelsScreen, VoiceScreen } from "./VoiceScreens.tsx";
import { sideSafe } from "../../ui/sideSafe.tsx";

const SettingsStack = createStackNavigator<SettingsRoutes>();

export function SettingsTab() {
  return (
    <SettingsStack.Navigator initialRouteName="Settings">
      <SettingsStack.Screen
        name="Settings"
        component={sideSafe(SettingsScreen)}
        options={{ title: "Settings" }}
      />
      <SettingsStack.Screen
        name="Environments"
        component={sideSafe(EnvironmentsScreen)}
        options={{ title: "Environments" }}
      />
      <SettingsStack.Screen
        name="Environment"
        component={sideSafe(EnvironmentScreen)}
        options={{ title: "Environment" }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        component={sideSafe(AddEnvironmentScreen)}
        options={{ title: "Pair with a link" }}
      />
      <SettingsStack.Screen
        name="Connect"
        component={sideSafe(ConnectScreen)}
        options={{ title: "T3 Connect" }}
      />
      <SettingsStack.Screen
        name="General"
        component={sideSafe(GeneralScreen)}
        options={{ title: "General" }}
      />
      <SettingsStack.Screen
        name="Appearance"
        component={sideSafe(AppearanceScreen)}
        options={{ title: "Appearance" }}
      />
      <SettingsStack.Screen
        name="Chat"
        component={sideSafe(ChatScreen)}
        options={{ title: "Chat" }}
      />
      <SettingsStack.Screen
        name="Voice"
        component={sideSafe(VoiceScreen)}
        options={{ title: "Voice" }}
      />
      <SettingsStack.Screen
        name="VoiceModels"
        component={sideSafe(VoiceModelsScreen)}
        options={{ title: "Transcription models" }}
      />
      <SettingsStack.Screen
        name="Providers"
        component={sideSafe(ProvidersScreen)}
        options={{ title: "Providers" }}
      />
      <SettingsStack.Screen
        name="ServerSettings"
        component={sideSafe(ServerSettingsScreen)}
        options={({ route }) => ({ title: SERVER_SETTINGS_TITLES[route.params.page] })}
      />
      <SettingsStack.Screen
        name="ScheduledTasks"
        component={sideSafe(ScheduledTasksScreen)}
        options={{ title: "Scheduled tasks" }}
      />
      <SettingsStack.Screen
        name="ScheduledTask"
        component={sideSafe(ScheduledTaskScreen)}
        options={({ route }) => ({
          title: route.params.taskId === null ? "New scheduled task" : "Scheduled task",
        })}
      />
      <SettingsStack.Screen
        name="Projects"
        component={sideSafe(ProjectsScreen)}
        options={{ title: "Projects" }}
      />
      <SettingsStack.Screen
        name="Project"
        component={sideSafe(ProjectScreen)}
        options={{ title: "Project" }}
      />
      <SettingsStack.Screen
        name="About"
        component={sideSafe(AboutScreen)}
        options={{ title: "About" }}
      />
      <SettingsStack.Screen
        name="ClientStorage"
        component={sideSafe(ClientStorageScreen)}
        options={{ title: "Client storage" }}
      />
      <SettingsStack.Screen
        name="Licenses"
        component={sideSafe(LicensesScreen)}
        options={{ title: "Open source licenses" }}
      />
      <SettingsStack.Screen
        name="Legal"
        component={sideSafe(LegalScreen)}
        options={{ title: "Legal" }}
      />
    </SettingsStack.Navigator>
  );
}
