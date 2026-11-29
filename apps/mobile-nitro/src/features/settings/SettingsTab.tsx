import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { createStackNavigator } from "react-nitro-navigation";

import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { addProjectScreens } from "../projects/addProjectStack.tsx";
import {
  AboutScreen,
  ClientStorageScreen,
  DiagnosticsScreen,
  LegalScreen,
  LicensesScreen,
} from "./AboutScreens.tsx";
import { AddEnvironmentScreen } from "./AddEnvironmentScreen.tsx";
import { EnvironmentScreen } from "./EnvironmentScreen.tsx";
import { EnvironmentsScreen } from "./EnvironmentsScreen.tsx";
import { AppearanceScreen } from "./AppearanceScreen.tsx";
import { ArchiveScreen } from "./ArchiveScreen.tsx";
import { LabsScreen } from "./LabsScreen.tsx";
import { NotificationsScreen } from "./NotificationsScreen.tsx";
import { ChatScreen, GeneralScreen, KeyboardScreen } from "./PreferencePages.tsx";
import { ProjectScreen, ProjectsScreen } from "./ProjectsScreen.tsx";
import { ProvidersScreen } from "./ProvidersScreen.tsx";
import { ScheduledTaskScreen, ScheduledTasksScreen } from "./ScheduledTasksScreen.tsx";
import { SERVER_SETTINGS_TITLES, ServerSettingsScreen } from "./ServerSettingsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import { IssueTrackerScreen, SourceControlProviderScreen } from "./SourceControlScreens.tsx";
import { VoiceModelsScreen, VoiceScreen } from "./VoiceScreens.tsx";

const SettingsStack = createStackNavigator<SettingsRoutes & AddProjectRoutes>();

export function SettingsTab() {
  return (
    <SettingsStack.Navigator initialRouteName="Settings">
      <SettingsStack.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ title: "Settings" }}
      />
      <SettingsStack.Screen
        name="Environments"
        component={EnvironmentsScreen}
        options={{ title: "Environments" }}
      />
      <SettingsStack.Screen
        name="Environment"
        component={EnvironmentScreen}
        options={{ title: "Environment" }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        component={AddEnvironmentScreen}
        options={{ title: "Add Environment" }}
      />
      <SettingsStack.Screen
        name="Notifications"
        component={NotificationsScreen}
        options={{ title: "Notifications" }}
      />
      <SettingsStack.Screen
        name="General"
        component={GeneralScreen}
        options={{ title: "General" }}
      />
      <SettingsStack.Screen
        name="Appearance"
        component={AppearanceScreen}
        options={{ title: "Appearance" }}
      />
      <SettingsStack.Screen name="Chat" component={ChatScreen} options={{ title: "Chat" }} />
      <SettingsStack.Screen
        name="Keyboard"
        component={KeyboardScreen}
        options={{ title: "Keyboard" }}
      />
      <SettingsStack.Screen name="Voice" component={VoiceScreen} options={{ title: "Voice" }} />
      <SettingsStack.Screen
        name="VoiceModels"
        component={VoiceModelsScreen}
        options={{ title: "Transcription models" }}
      />
      <SettingsStack.Screen
        name="Providers"
        component={ProvidersScreen}
        options={{ title: "Providers" }}
      />
      <SettingsStack.Screen
        name="ServerSettings"
        component={ServerSettingsScreen}
        options={({ route }) => ({ title: SERVER_SETTINGS_TITLES[route.params.page] })}
      />
      <SettingsStack.Screen
        name="SourceControlProvider"
        component={SourceControlProviderScreen}
        options={({ route }) => ({
          title: sourceControlClients.find(route.params.kind)?.label ?? "Provider",
        })}
      />
      <SettingsStack.Screen
        name="IssueTracker"
        component={IssueTrackerScreen}
        options={{ title: "Issue tracker" }}
      />
      <SettingsStack.Screen
        name="ScheduledTasks"
        component={ScheduledTasksScreen}
        options={{ title: "Scheduled tasks" }}
      />
      <SettingsStack.Screen
        name="ScheduledTask"
        component={ScheduledTaskScreen}
        options={({ route }) => ({
          title: route.params.taskId === null ? "New scheduled task" : "Scheduled task",
        })}
      />
      <SettingsStack.Screen
        name="Projects"
        component={ProjectsScreen}
        options={{ title: "Projects" }}
      />
      <SettingsStack.Screen
        name="Project"
        component={ProjectScreen}
        options={{ title: "Project" }}
      />
      <SettingsStack.Screen name="About" component={AboutScreen} options={{ title: "About" }} />
      <SettingsStack.Screen
        name="ClientStorage"
        component={ClientStorageScreen}
        options={{ title: "Client storage" }}
      />
      <SettingsStack.Screen
        name="Diagnostics"
        component={DiagnosticsScreen}
        options={{ title: "Diagnostics" }}
      />
      <SettingsStack.Screen
        name="Licenses"
        component={LicensesScreen}
        options={{ title: "Open source licenses" }}
      />
      <SettingsStack.Screen name="Legal" component={LegalScreen} options={{ title: "Legal" }} />
      <SettingsStack.Screen name="Labs" component={LabsScreen} options={{ title: "Labs" }} />
      <SettingsStack.Screen
        name="Archive"
        component={ArchiveScreen}
        options={{ title: "Archived threads" }}
      />
      {addProjectScreens()}
    </SettingsStack.Navigator>
  );
}
