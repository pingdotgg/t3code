import { TEXT_SETTINGS } from "@t3tools/client-runtime/settings-text";
import { ScheduledTaskSignatureScreen } from "./ScheduledTaskSignatureScreen.tsx";
import {
  ScheduledTaskDeliveriesScreen,
  ScheduledTaskDeliveryScreen,
} from "./ScheduledTaskDeliveryScreens.tsx";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg } from "gt-i18n";
import type { ComponentType } from "react";
import { Platform } from "nitro-ui-core";

import { useMessages } from "../../i18n/messages.ts";
import { createSheetSplitNavigator } from "../../navigation/createSheetSplitNavigator.tsx";
import { detailScreens } from "../../navigation/detailScreens.tsx";
import { routePresentation } from "../../navigation/routePresentations.ts";
import { SplitEmptyDetail } from "../../navigation/SplitEmptyDetail.tsx";
import type { DetailRoutes, SettingsRoutes, UsageRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { HomeScreen } from "../home/HomeScreen.tsx";
import { IssuesScreen } from "../issues/IssuesScreen.tsx";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen.tsx";
import { UsageAccountScreen } from "../usage/UsageAccountScreen.tsx";
import { UsageScreen } from "../usage/UsageScreen.tsx";
import {
  AboutScreen,
  ClientStorageScreen,
  DiagnosticsScreen,
  LegalScreen,
  LicenseDetailScreen,
  LicensesScreen,
} from "./AboutScreens.tsx";
import { AccessClientScreen } from "./AccessClientScreen.tsx";
import { AccessPermissionsScreen, AccessScreen } from "./AccessScreen.tsx";
import { AddEnvironmentScreen } from "./AddEnvironmentScreen.tsx";
import { AppearanceScreen } from "./AppearanceScreen.tsx";
import { ArchiveScreen } from "./ArchiveScreen.tsx";
import { ConnectOnboardingScreen } from "./ConnectOnboardingScreen.tsx";
import { DiffsScreen } from "./DiffsScreen.tsx";
import { EnvironmentScreen } from "./EnvironmentScreen.tsx";
import { EnvironmentsScreen } from "./EnvironmentsScreen.tsx";
import { LabsScreen } from "./LabsScreen.tsx";
import {
  TextGeneratorFormScreen,
  TextGeneratorModelsScreen,
  TextGeneratorScreen,
} from "./TextGeneratorScreens.tsx";
import { AddUsageSourceScreen, UsageSourceScreen } from "./UsageSourceScreens.tsx";
import { LinkEnvironmentScreen } from "./LinkEnvironmentScreen.tsx";
import { ThemeEditorScreen } from "./ThemeEditorScreen.tsx";
import { KeyboardShortcutsScreen } from "./KeyboardShortcutsScreen.tsx";
import { McpServerScreen, McpServerVariableScreen } from "./McpServerScreen.tsx";
import { NavigationTabsScreen } from "./NavigationTabsScreen.tsx";
import { NotificationsScreen } from "./NotificationsScreen.tsx";
import { PairingLinkScreen } from "./PairingLinkScreen.tsx";
import { ChatScreen, GeneralScreen, KeyboardScreen, LanguageScreen } from "./PreferencePages.tsx";
import { ProjectActionScreen } from "./ProjectActionScreens.tsx";
import { ProjectFolderScreen } from "./ProjectFolderScreens.tsx";
import { ProjectIconFileScreen, ProjectIconScreen } from "./ProjectIconScreens.tsx";
import { ProjectScreen, ProjectsScreen } from "./ProjectsScreen.tsx";
import {
  AddProviderScreen,
  AddProviderEnvironmentsScreen,
  AddProviderAgentScreen,
  AddProviderDetailsScreen,
  AddProviderVariableScreen,
  AddProviderSecretScreen,
  AddProviderSignInScreen,
} from "./AddProviderScreens.tsx";
import { ProviderSecretScreen, ProviderVariableScreen } from "./ProviderSecretScreens.tsx";
import { SettingSourcesScreen } from "./SettingSourcesScreen.tsx";
import { ProviderEnvironmentsScreen } from "./ProviderEnvironmentsScreen.tsx";
import {
  CustomModelChoiceScreen,
  CustomModelCopyScreen,
  CustomModelOptionScreen,
  CustomModelScreen,
} from "./CustomModelScreens.tsx";
import { ProviderModelsScreen } from "./ProviderModelsScreen.tsx";
import { ProviderScreen } from "./ProviderScreen.tsx";
import { ProviderSessionsScreen } from "./ProviderSessionsScreen.tsx";
import { ProvidersScreen } from "./ProvidersScreen.tsx";
import { ScheduledTaskBranchScreen, ScheduledTaskThreadScreen } from "./ScheduledTaskPickers.tsx";
import { ScheduledTaskScreen, ScheduledTasksScreen } from "./ScheduledTasksScreen.tsx";
import { HomeWidgetsScreen } from "./HomeWidgetsScreen.tsx";
import { SERVER_SETTINGS_TITLES, ServerSettingsScreen } from "./ServerSettingsScreen.tsx";
import { SecretProviderScreen, SecretsScreen } from "./SecretsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import {
  IssueTrackerOverviewScreen,
  IssueTrackerScreen,
  SourceControlHostScreen,
  SourceControlProviderScreen,
} from "./SourceControlScreens.tsx";
import { TextSettingScreen } from "./TextSettingScreen.tsx";
import { WritingInstructionsScreen } from "./SourceControlWriting.tsx";
import { SourceControlCredentialScreen } from "./SourceControlCredentials.tsx";
import { ThreadRowsScreen } from "./ThreadRowsScreen.tsx";
import { DevicesScreen } from "./DevicesScreen.tsx";
import { DeviceSourceScreen } from "./DeviceSourceScreen.tsx";
import { ServerDiagnosticsScreen } from "./ServerDiagnosticsScreen.tsx";
import { ServerProcessScreen } from "./ServerProcessScreen.tsx";
import { ServerResourcesScreen } from "./ServerResourcesScreen.tsx";
import { ServerTracesScreen } from "./ServerTracesScreen.tsx";
import { TelemetryExportScreen } from "./TelemetryExportScreen.tsx";
import { TOOLS_TITLE, ToolsScreen } from "./ToolsScreen.tsx";
import { ToolsServerScreen } from "./ToolsServerScreen.tsx";
import { VoiceModelsScreen } from "./VoiceModelsScreen.tsx";
import { VoiceDictionaryScreen, VoiceWordScreen } from "./VoiceDictionaryScreens.tsx";
import { CloudVoiceKeyScreen, CloudVoiceScreen } from "./CloudVoiceScreens.tsx";
import { VoiceAdvancedScreen, VoiceScreen } from "./VoiceScreens.tsx";

const SettingsStack = createSheetSplitNavigator<
  SettingsRoutes & DetailRoutes & Pick<UsageRoutes, "UsageAccount">
>();

/** Matches apps/mobile's pageRoute({ itemStyle: "standard" }) on iOS Settings pages without their own NavigationBar. */
function standardSettings<P extends object>(Component: ComponentType<P>): ComponentType<P> {
  return function StandardSettingsScreen(props: P) {
    return (
      <>
        {Platform.OS === "ios" ? <NavigationBar itemStyle="standard" /> : null}
        <Component {...props} />
      </>
    );
  };
}

const StandardEnvironmentScreen = standardSettings(EnvironmentScreen);
const StandardNotificationsScreen = standardSettings(NotificationsScreen);
const StandardGeneralScreen = standardSettings(GeneralScreen);
const StandardLanguageScreen = standardSettings(LanguageScreen);
const StandardAppearanceScreen = standardSettings(AppearanceScreen);
const StandardThreadRowsScreen = standardSettings(ThreadRowsScreen);
const StandardNavigationTabsScreen = standardSettings(NavigationTabsScreen);
const StandardChatScreen = standardSettings(ChatScreen);
const StandardKeyboardScreen = standardSettings(KeyboardScreen);
const StandardVoiceScreen = standardSettings(VoiceScreen);
const StandardCloudVoiceScreen = standardSettings(CloudVoiceScreen);
const StandardSourceControlHostScreen = standardSettings(SourceControlHostScreen);
const StandardSourceControlProviderScreen = standardSettings(SourceControlProviderScreen);
const StandardIssueTrackerOverviewScreen = standardSettings(IssueTrackerOverviewScreen);
const StandardIssueTrackerScreen = standardSettings(IssueTrackerScreen);
const StandardHomeWidgetsScreen = standardSettings(HomeWidgetsScreen);
const StandardScheduledTaskScreen = standardSettings(ScheduledTaskScreen);
const StandardDeliveriesScreen = standardSettings(ScheduledTaskDeliveriesScreen);
const StandardSignatureScreen = standardSettings(ScheduledTaskSignatureScreen);
const StandardDeliveryScreen = standardSettings(ScheduledTaskDeliveryScreen);
const StandardProjectsScreen = standardSettings(ProjectsScreen);
const StandardProjectScreen = standardSettings(ProjectScreen);
const StandardAboutScreen = standardSettings(AboutScreen);
const StandardClientStorageScreen = standardSettings(ClientStorageScreen);
const StandardDiagnosticsScreen = standardSettings(DiagnosticsScreen);
const StandardLicenseDetailScreen = standardSettings(LicenseDetailScreen);
const StandardDiffsScreen = standardSettings(DiffsScreen);
const StandardUsageAccountScreen = standardSettings(UsageAccountScreen);

export function SettingsTab() {
  const m = useMessages();
  return (
    <SettingsStack.Navigator
      tabName="SettingsTab"
      initialRouteName="Settings"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="settings" />}
    >
      <SettingsStack.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ title: m(msg("Settings")) }}
      />
      <SettingsStack.Screen
        name="Environments"
        component={EnvironmentsScreen}
        getId={() => "Environments"}
        options={{ title: m(msg("Environments")) }}
      />
      <SettingsStack.Screen
        name="Environment"
        component={StandardEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      <SettingsStack.Screen
        name="Access"
        component={AccessScreen}
        options={{ title: m(msg("Sharing & access")) }}
      />
      <SettingsStack.Screen
        name="AccessPermissions"
        component={AccessPermissionsScreen}
        options={{ title: m(msg("Your permissions")) }}
      />
      <SettingsStack.Screen
        name="AccessClient"
        component={AccessClientScreen}
        options={{ title: m(msg("Client")) }}
      />
      <SettingsStack.Screen
        name="PairingLink"
        component={PairingLinkScreen}
        options={{ title: m(msg("New pairing link")) }}
      />
      <SettingsStack.Screen
        name="LinkEnvironment"
        component={LinkEnvironmentScreen}
        options={{ title: m(msg("Link an environment")) }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        component={AddEnvironmentScreen}
        getId={() => "AddEnvironment"}
        options={{ title: m(msg("Add Environment")) }}
      />
      <SettingsStack.Screen
        name="Notifications"
        component={StandardNotificationsScreen}
        getId={() => "Notifications"}
        options={{ title: m(msg("Notifications")) }}
      />
      <SettingsStack.Screen
        name="General"
        component={StandardGeneralScreen}
        getId={() => "General"}
        options={{ title: m(msg("General")) }}
      />
      <SettingsStack.Screen
        name="Language"
        component={StandardLanguageScreen}
        options={{ title: m(msg("Language")) }}
      />
      <SettingsStack.Screen
        name="Appearance"
        component={StandardAppearanceScreen}
        getId={() => "Appearance"}
        options={{ title: m(msg("Appearance")) }}
      />
      <SettingsStack.Screen
        name="ThreadRows"
        component={StandardThreadRowsScreen}
        getId={() => "ThreadRows"}
        options={{ title: m(msg("Thread rows")) }}
      />
      <SettingsStack.Screen
        name="NavigationTabs"
        component={StandardNavigationTabsScreen}
        getId={() => "NavigationTabs"}
        options={{ title: m(msg("Navigation tabs")) }}
      />
      <SettingsStack.Screen
        name="Chat"
        component={StandardChatScreen}
        getId={() => "Chat"}
        options={{ title: m(msg("Chat")) }}
      />
      <SettingsStack.Screen
        name="Keyboard"
        component={StandardKeyboardScreen}
        getId={() => "Keyboard"}
        options={{ title: m(msg("Keyboard")) }}
      />
      <SettingsStack.Screen
        name="Voice"
        component={StandardVoiceScreen}
        getId={() => "Voice"}
        options={{ title: m(msg("Voice")) }}
      />
      <SettingsStack.Screen
        name="VoiceAdvanced"
        component={VoiceAdvancedScreen}
        getId={() => "VoiceAdvanced"}
        options={{ title: m(msg("Advanced")) }}
      />
      <SettingsStack.Screen
        name="VoiceDictionary"
        component={VoiceDictionaryScreen}
        options={{ title: m(msg({ context: "words dictation should know" })`Dictionary`) }}
      />
      <SettingsStack.Screen
        name="VoiceWord"
        component={VoiceWordScreen}
        options={{ title: m(msg({ context: "words dictation should know" })`Dictionary`) }}
      />
      <SettingsStack.Screen
        name="VoiceModels"
        component={VoiceModelsScreen}
        options={{ title: m(msg("Transcription models")) }}
      />
      <SettingsStack.Screen
        name="CloudVoice"
        component={StandardCloudVoiceScreen}
        options={{ title: m(msg("Cloud providers")) }}
      />
      <SettingsStack.Screen
        name="CloudVoiceKey"
        component={CloudVoiceKeyScreen}
        options={{ title: m(msg("API key")) }}
      />
      <SettingsStack.Screen
        name="Providers"
        component={ProvidersScreen}
        getId={() => "Providers"}
        options={{ title: m(msg("Providers")) }}
      />
      <SettingsStack.Screen
        name="Secrets"
        component={SecretsScreen}
        getId={() => "Secrets"}
        options={{ title: m(msg("Secrets")) }}
      />
      <SettingsStack.Screen
        name="SecretProvider"
        component={SecretProviderScreen}
        options={{ title: m(msg("Secrets")) }}
      />
      <SettingsStack.Screen
        name="ProviderEnvironments"
        component={ProviderEnvironmentsScreen}
        options={{ title: m(msg("Account")) }}
      />
      <SettingsStack.Screen
        name="Provider"
        component={ProviderScreen}
        options={{
          title: m(msg({ context: "settings page of one coding agent provider" })`Provider`),
        }}
      />
      <SettingsStack.Screen
        name="ProviderModels"
        component={ProviderModelsScreen}
        options={{ title: m(msg("Models")) }}
      />
      <SettingsStack.Screen
        name="CustomModel"
        component={CustomModelScreen}
        options={{ title: m(msg("Custom model")) }}
      />
      <SettingsStack.Screen
        name="CustomModelOption"
        component={CustomModelOptionScreen}
        options={{ title: m(msg("Option")) }}
      />
      <SettingsStack.Screen
        name="CustomModelChoice"
        component={CustomModelChoiceScreen}
        options={{ title: m(msg("Choice")) }}
      />
      <SettingsStack.Screen
        name="CustomModelCopy"
        component={CustomModelCopyScreen}
        options={{ title: m(msg("Copy options")) }}
      />
      <SettingsStack.Screen
        name="ProviderSessions"
        component={ProviderSessionsScreen}
        options={{ title: m(msg("Native sessions")) }}
      />
      <SettingsStack.Screen
        name="ProviderSecret"
        component={ProviderSecretScreen}
        options={{
          title: m(msg({ context: "settings page of one coding agent provider" })`Provider`),
        }}
      />
      <SettingsStack.Screen
        name="ProviderVariable"
        component={ProviderVariableScreen}
        options={{ title: m(msg("Environment variable")) }}
      />
      <SettingsStack.Screen
        name="TextGenerator"
        component={TextGeneratorScreen}
        options={{ title: m(msg("Text generator")) }}
      />
      <SettingsStack.Screen
        name="TextGeneratorModels"
        component={TextGeneratorModelsScreen}
        options={{ title: m(msg("Models")) }}
      />
      <SettingsStack.Screen
        name="TextGeneratorForm"
        component={TextGeneratorFormScreen}
        options={{ title: m(msg("Text generator")) }}
      />
      <SettingsStack.Screen
        name="UsageSource"
        component={UsageSourceScreen}
        options={{ title: m(msg("Usage source")) }}
      />
      <SettingsStack.Screen
        name="AddUsageSource"
        component={AddUsageSourceScreen}
        options={{ title: m(msg("Add usage source")) }}
      />
      <SettingsStack.Screen
        name="AddProvider"
        component={AddProviderScreen}
        options={{ title: m(msg({ context: "verb, adds a provider" })`Add provider`) }}
      />
      <SettingsStack.Screen
        name="AddProviderEnvironments"
        component={AddProviderEnvironmentsScreen}
        options={{ title: m(msg("Where to add it")) }}
      />
      <SettingsStack.Screen
        name="AddProviderAgent"
        component={AddProviderAgentScreen}
        options={{ title: m(msg("Choose an agent")) }}
      />
      <SettingsStack.Screen
        name="AddProviderVariable"
        component={AddProviderVariableScreen}
        options={{ title: m(msg("Environment variable")) }}
      />
      <SettingsStack.Screen
        name="AddProviderDetails"
        component={AddProviderDetailsScreen}
        options={{
          title: m(msg({ context: "settings page of one coding agent provider" })`Provider`),
        }}
      />
      <SettingsStack.Screen
        name="AddProviderSecret"
        component={AddProviderSecretScreen}
        options={{
          title: m(msg({ context: "settings page of one coding agent provider" })`Provider`),
        }}
      />
      <SettingsStack.Screen
        name="AddProviderSignIn"
        component={AddProviderSignInScreen}
        options={{ title: m(msg("Sign in")) }}
      />
      <SettingsStack.Screen
        name="ServerSettings"
        component={ServerSettingsScreen}
        getId={({ params }) => params.page}
        options={({ route }) => ({ title: m(SERVER_SETTINGS_TITLES[route.params.page]) })}
      />
      <SettingsStack.Screen
        name="TextSetting"
        component={TextSettingScreen}
        options={({ route }) => ({ title: m(TEXT_SETTINGS[route.params.setting].title) })}
      />
      <SettingsStack.Screen
        name="WritingInstructions"
        component={WritingInstructionsScreen}
        options={{ title: m(msg("Instructions")) }}
      />
      <SettingsStack.Screen
        name="SettingSources"
        component={SettingSourcesScreen}
        getId={({ params }) => `${params.page}:${params.setting ?? ""}`}
        options={{ title: m(msg("Defaults and overrides")) }}
      />
      <SettingsStack.Screen
        name="Diffs"
        component={StandardDiffsScreen}
        getId={() => "Diffs"}
        options={{ title: m(msg("Diffs")) }}
      />
      <SettingsStack.Screen
        name="SourceControlHost"
        component={StandardSourceControlHostScreen}
        options={({ route }) => ({
          title:
            sourceControlClients.find(route.params.kind)?.label ??
            m(msg({ context: "settings page of one source control provider" })`Provider`),
        })}
      />
      <SettingsStack.Screen
        name="SourceControlProvider"
        component={StandardSourceControlProviderScreen}
        options={({ route }) => ({
          title:
            sourceControlClients.find(route.params.kind)?.label ??
            m(msg({ context: "settings page of one source control provider" })`Provider`),
        })}
      />
      <SettingsStack.Screen
        name="SourceControlCredential"
        component={SourceControlCredentialScreen}
        options={{ title: m(msg("Credentials")) }}
      />
      <SettingsStack.Screen
        name="IssueTrackerOverview"
        component={StandardIssueTrackerOverviewScreen}
        options={({ route }) => ({ title: route.params.name })}
      />
      <SettingsStack.Screen
        name="IssueTracker"
        component={StandardIssueTrackerScreen}
        options={{ title: m(msg("Issue tracker")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTasks"
        component={ScheduledTasksScreen}
        getId={() => "ScheduledTasks"}
        options={{ title: m(msg("Scheduled tasks")) }}
      />
      <SettingsStack.Screen
        name="Devices"
        component={DevicesScreen}
        getId={() => "Devices"}
        options={{ title: m(msg("Devices")) }}
      />
      <SettingsStack.Screen
        name="DeviceSource"
        component={DeviceSourceScreen}
        options={{ title: m(msg("Device source")) }}
      />
      <SettingsStack.Screen
        name="ServerDiagnostics"
        component={ServerDiagnosticsScreen}
        getId={() => "ServerDiagnostics"}
        options={{ title: m(msg("Server diagnostics")) }}
      />
      <SettingsStack.Screen
        name="ServerProcess"
        component={ServerProcessScreen}
        options={{ title: m(msg("Process")) }}
      />
      <SettingsStack.Screen
        name="ServerResources"
        component={ServerResourcesScreen}
        options={{ title: m(msg("Resources")) }}
      />
      <SettingsStack.Screen
        name="ServerTraces"
        component={ServerTracesScreen}
        options={{ title: m(msg("Traces")) }}
      />
      <SettingsStack.Screen
        name="TelemetryExport"
        component={TelemetryExportScreen}
        options={{ title: m(msg("OpenTelemetry export")) }}
      />
      <SettingsStack.Screen
        name="Tools"
        component={ToolsScreen}
        getId={() => "Tools"}
        options={{ title: m(TOOLS_TITLE) }}
      />
      <SettingsStack.Screen
        name="ToolsServer"
        component={ToolsServerScreen}
        options={{ title: m(msg("MCP server")) }}
      />
      <SettingsStack.Screen
        name="McpServer"
        component={McpServerScreen}
        options={{ title: m(msg("MCP servers")) }}
      />
      <SettingsStack.Screen
        name="ThemeEditor"
        component={ThemeEditorScreen}
        options={{ title: m(msg("Edit theme")) }}
      />
      <SettingsStack.Screen
        name="KeyboardShortcuts"
        component={KeyboardShortcutsScreen}
        options={{ title: m(msg("Keyboard shortcuts")) }}
      />
      <SettingsStack.Screen
        name="McpServerVariable"
        component={McpServerVariableScreen}
        options={{ title: m(msg("Environment variable")) }}
      />
      <SettingsStack.Screen
        name="HomeWidgets"
        component={StandardHomeWidgetsScreen}
        getId={() => "HomeWidgets"}
        options={{ title: m(msg("Home Screen widgets")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTask"
        component={StandardScheduledTaskScreen}
        options={({ route }) => ({
          title:
            route.params.taskId === null ? m(msg("New scheduled task")) : m(msg("Scheduled task")),
        })}
      />
      <SettingsStack.Screen
        name="ScheduledTaskSignature"
        component={StandardSignatureScreen}
        options={{ title: m(msg("Signature")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTaskDeliveries"
        component={StandardDeliveriesScreen}
        options={{ title: m(msg("Deliveries")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTaskDelivery"
        component={StandardDeliveryScreen}
        options={{ title: m(msg({ context: "one webhook request" })`Delivery`) }}
      />
      <SettingsStack.Screen
        name="ScheduledTaskBranch"
        component={ScheduledTaskBranchScreen}
        options={{ title: m(msg("Base branch")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTaskThread"
        component={ScheduledTaskThreadScreen}
        options={{ title: m(msg("Destination")) }}
      />
      <SettingsStack.Screen
        name="Projects"
        component={StandardProjectsScreen}
        getId={() => "Projects"}
        options={{ title: m(msg("Projects")) }}
      />
      <SettingsStack.Screen
        name="Project"
        component={StandardProjectScreen}
        options={{ title: m(msg("Project")) }}
      />
      <SettingsStack.Screen
        name="ProjectAction"
        component={ProjectActionScreen}
        options={{ title: m(msg("Action")) }}
      />
      <SettingsStack.Screen
        name="ProjectFolder"
        component={ProjectFolderScreen}
        options={{ title: m(msg("Add folder")) }}
      />
      <SettingsStack.Screen
        name="ProjectIcon"
        component={ProjectIconScreen}
        options={{ title: m(msg("Project icon")) }}
      />
      <SettingsStack.Screen
        name="ProjectIconFile"
        component={ProjectIconFileScreen}
        options={{ title: m(msg("Image file")) }}
      />
      <SettingsStack.Screen
        name="About"
        component={StandardAboutScreen}
        getId={() => "About"}
        options={{ title: m(msg("About")) }}
      />
      <SettingsStack.Screen
        name="ClientStorage"
        component={StandardClientStorageScreen}
        options={{ title: m(msg("Client Storage")) }}
      />
      <SettingsStack.Screen
        name="Diagnostics"
        component={StandardDiagnosticsScreen}
        options={{ title: m(msg("Diagnostics")) }}
      />
      <SettingsStack.Screen
        name="Licenses"
        component={LicensesScreen}
        options={{ title: m(msg("Open source licenses")) }}
      />
      <SettingsStack.Screen
        name="LicenseDetail"
        component={StandardLicenseDetailScreen}
        options={{ title: m(msg("License notice")) }}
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
        getId={() => "Labs"}
        options={{ title: m(msg("Labs")) }}
      />
      <SettingsStack.Screen
        name="Archive"
        component={ArchiveScreen}
        getId={() => "Archive"}
        options={{ title: m(msg("Archived threads")) }}
      />
      <SettingsStack.Screen
        name="OverflowChats"
        component={HomeScreen}
        getId={() => "OverflowChats"}
        options={{ title: m(msg({ context: "navigation tab, list of chat threads" })`Chats`) }}
      />
      <SettingsStack.Screen
        name="OverflowPullRequests"
        component={PullRequestsScreen}
        getId={() => "OverflowPullRequests"}
        options={{ title: m(msg("Pull requests")) }}
      />
      <SettingsStack.Screen
        name="OverflowIssues"
        component={IssuesScreen}
        getId={() => "OverflowIssues"}
        options={{ title: m(msg({ context: "screen title, list of issues" })`Issues`) }}
      />
      <SettingsStack.Screen
        name="OverflowUsage"
        component={UsageScreen}
        getId={() => "OverflowUsage"}
        options={{ title: m(msg({ context: "navigation tab, provider usage limits" })`Usage`) }}
      />
      <SettingsStack.Screen
        name="UsageAccount"
        component={StandardUsageAccountScreen}
        options={{ title: m(msg({ context: "screen title" })`Account`) }}
      />
      {detailScreens(m)}
    </SettingsStack.Navigator>
  );
}
