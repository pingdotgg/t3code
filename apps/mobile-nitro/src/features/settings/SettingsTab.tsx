import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { createSheetStackNavigator } from "../../navigation/createSheetStackNavigator.tsx";
import { routePresentation } from "../../navigation/routePresentations.ts";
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
import { ConnectOnboardingScreen } from "./ConnectOnboardingScreen.tsx";
import { ArchiveScreen } from "./ArchiveScreen.tsx";
import { LabsScreen } from "./LabsScreen.tsx";
import { NotificationsScreen } from "./NotificationsScreen.tsx";
import { ChatScreen, GeneralScreen, KeyboardScreen, LanguageScreen } from "./PreferencePages.tsx";
import { ProjectScreen, ProjectsScreen } from "./ProjectsScreen.tsx";
import { ProvidersScreen } from "./ProvidersScreen.tsx";
import { ScheduledTaskScreen, ScheduledTasksScreen } from "./ScheduledTasksScreen.tsx";
import { SERVER_SETTINGS_TITLES, ServerSettingsScreen } from "./ServerSettingsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import { IssueTrackerScreen, SourceControlProviderScreen } from "./SourceControlScreens.tsx";
import { CloudVoiceScreen, VoiceModelsScreen, VoiceScreen } from "./VoiceScreens.tsx";

const SettingsStack = createSheetStackNavigator<SettingsRoutes & AddProjectRoutes>();

export function SettingsTab() {
  const m = useMessages();
  return (
    <SettingsStack.Navigator initialRouteName="Settings" screenOptions={routePresentation}>
      <SettingsStack.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ title: m(msg("Settings")) }}
      />
      <SettingsStack.Screen
        name="Environments"
        component={EnvironmentsScreen}
        options={{ title: m(msg("Environments")) }}
      />
      <SettingsStack.Screen
        name="Environment"
        component={EnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        component={AddEnvironmentScreen}
        options={{ title: m(msg("Add Environment")) }}
      />
      <SettingsStack.Screen
        name="Notifications"
        component={NotificationsScreen}
        options={{ title: m(msg("Notifications")) }}
      />
      <SettingsStack.Screen
        name="General"
        component={GeneralScreen}
        options={{ title: m(msg("General")) }}
      />
      <SettingsStack.Screen
        name="Language"
        component={LanguageScreen}
        options={{ title: m(msg("Language")) }}
      />
      <SettingsStack.Screen
        name="Appearance"
        component={AppearanceScreen}
        options={{ title: m(msg("Appearance")) }}
      />
      <SettingsStack.Screen
        name="Chat"
        component={ChatScreen}
        options={{ title: m(msg("Chat")) }}
      />
      <SettingsStack.Screen
        name="Keyboard"
        component={KeyboardScreen}
        options={{ title: m(msg("Keyboard")) }}
      />
      <SettingsStack.Screen
        name="Voice"
        component={VoiceScreen}
        options={{ title: m(msg("Voice")) }}
      />
      <SettingsStack.Screen
        name="VoiceModels"
        component={VoiceModelsScreen}
        options={{ title: m(msg("Transcription models")) }}
      />
      <SettingsStack.Screen
        name="CloudVoice"
        component={CloudVoiceScreen}
        options={{ title: m(msg("Cloud providers")) }}
      />
      <SettingsStack.Screen
        name="Providers"
        component={ProvidersScreen}
        options={{ title: m(msg("Providers")) }}
      />
      <SettingsStack.Screen
        name="ServerSettings"
        component={ServerSettingsScreen}
        options={({ route }) => ({ title: m(SERVER_SETTINGS_TITLES[route.params.page]) })}
      />
      <SettingsStack.Screen
        name="SourceControlProvider"
        component={SourceControlProviderScreen}
        options={({ route }) => ({
          title:
            sourceControlClients.find(route.params.kind)?.label ??
            m(msg({ context: "settings page of one source control provider" })`Provider`),
        })}
      />
      <SettingsStack.Screen
        name="IssueTracker"
        component={IssueTrackerScreen}
        options={{ title: m(msg("Issue tracker")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTasks"
        component={ScheduledTasksScreen}
        options={{ title: m(msg("Scheduled tasks")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTask"
        component={ScheduledTaskScreen}
        options={({ route }) => ({
          title:
            route.params.taskId === null ? m(msg("New scheduled task")) : m(msg("Scheduled task")),
        })}
      />
      <SettingsStack.Screen
        name="Projects"
        component={ProjectsScreen}
        options={{ title: m(msg("Projects")) }}
      />
      <SettingsStack.Screen
        name="Project"
        component={ProjectScreen}
        options={{ title: m(msg("Project")) }}
      />
      <SettingsStack.Screen
        name="About"
        component={AboutScreen}
        options={{ title: m(msg("About")) }}
      />
      <SettingsStack.Screen
        name="ClientStorage"
        component={ClientStorageScreen}
        options={{ title: m(msg("Client Storage")) }}
      />
      <SettingsStack.Screen
        name="Diagnostics"
        component={DiagnosticsScreen}
        options={{ title: m(msg("Diagnostics")) }}
      />
      <SettingsStack.Screen
        name="Licenses"
        component={LicensesScreen}
        options={{ title: m(msg("Open source licenses")) }}
      />
      <SettingsStack.Screen
        name="Legal"
        component={LegalScreen}
        options={{ title: m(msg({ context: "legal documents page title" })`Legal`) }}
      />
      <SettingsStack.Screen
        name="ConnectOnboarding"
        component={ConnectOnboardingScreen}
        options={{ title: m(msg`Set up ${{ product: "T3 Connect" }}`) }}
      />
      <SettingsStack.Screen
        name="Labs"
        component={LabsScreen}
        options={{ title: m(msg("Labs")) }}
      />
      <SettingsStack.Screen
        name="Archive"
        component={ArchiveScreen}
        options={{ title: m(msg("Archived threads")) }}
      />
      {addProjectScreens(m)}
    </SettingsStack.Navigator>
  );
}
