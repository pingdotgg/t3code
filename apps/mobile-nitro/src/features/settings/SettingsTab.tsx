import { PROBLEM_REPORT_COPY } from "@t3tools/client-runtime/problem-reports";
import { TEXT_SETTINGS } from "@t3tools/client-runtime/settings-text";
import { sourceControlProviderName } from "@t3tools/client-runtime/source-control-clients";
import { BotsScreen } from "../bots/BotsScreen.tsx";
import { MessagingScreen } from "../messaging/MessagingScreen.tsx";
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
import { EnvironmentDiagnosisScreen } from "./EnvironmentDiagnosisScreen.tsx";
import { EnvironmentRouteScreen } from "./EnvironmentRouteScreen.tsx";
import { EnvironmentsScreen } from "./EnvironmentsScreen.tsx";
import { LabsScreen } from "./LabsScreen.tsx";
import { LinkedEnvironmentsScreen } from "./LinkedEnvironmentsScreen.tsx";
import { LinkEnvironmentScreen } from "./LinkEnvironmentScreen.tsx";
import { PullRequestRoutingScreen } from "./PullRequestRoutingScreen.tsx";
import { ThemeEditorScreen } from "./ThemeEditorScreen.tsx";
import {
  TextGeneratorFormScreen,
  TextGeneratorModelsScreen,
  TextGeneratorScreen,
} from "./TextGeneratorScreens.tsx";
import { TandemScreen } from "./TandemScreen.tsx";
import { UsageSourceFormScreen, UsageSourceScreen } from "./UsageSourceScreens.tsx";
import { McpServerScreen, McpServerVariableScreen } from "./McpServerScreen.tsx";
import { NavigationTabsScreen } from "./NavigationTabsScreen.tsx";
import { NotificationsScreen } from "./NotificationsScreen.tsx";
import { PairingLinkScreen } from "./PairingLinkScreen.tsx";
import { ChatScreen, GeneralScreen, KeyboardScreen, LanguageScreen } from "./PreferencePages.tsx";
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
import { SettingsScreen } from "./SettingsScreen.tsx";
import {
  IssueTrackerOverviewScreen,
  IssueTrackerScreen,
  SourceControlHostScreen,
  SourceControlProviderScreen,
} from "./SourceControlScreens.tsx";
import { SourceControlCredentialScreen } from "./SourceControlCredentials.tsx";
import { WritingInstructionsScreen } from "./SourceControlWriting.tsx";
import { ReportProblemScreen } from "./ReportProblemScreen.tsx";
import { TextSettingScreen } from "./TextSettingScreen.tsx";
import { ThreadRowsScreen } from "./ThreadRowsScreen.tsx";
import { TOOLS_TITLE, ToolsScreen } from "./ToolsScreen.tsx";
import { IntegrationsScreen } from "./IntegrationsScreen.tsx";
import { ToolsServerScreen } from "./ToolsServerScreen.tsx";
import {
  CloudVoiceScreen,
  VoiceAdvancedScreen,
  VoiceModelsScreen,
  VoiceScreen,
} from "./VoiceScreens.tsx";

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

const StandardEnvironmentDiagnosisScreen = standardSettings(EnvironmentDiagnosisScreen);
const StandardLinkedEnvironmentsScreen = standardSettings(LinkedEnvironmentsScreen);
const StandardPullRequestRoutingScreen = standardSettings(PullRequestRoutingScreen);
const StandardNotificationsScreen = standardSettings(NotificationsScreen);
const StandardGeneralScreen = standardSettings(GeneralScreen);
const StandardLanguageScreen = standardSettings(LanguageScreen);
const StandardAppearanceScreen = standardSettings(AppearanceScreen);
const StandardThreadRowsScreen = standardSettings(ThreadRowsScreen);
const StandardNavigationTabsScreen = standardSettings(NavigationTabsScreen);
const StandardChatScreen = standardSettings(ChatScreen);
const StandardKeyboardScreen = standardSettings(KeyboardScreen);
const StandardVoiceScreen = standardSettings(VoiceScreen);
const StandardVoiceAdvancedScreen = standardSettings(VoiceAdvancedScreen);
const StandardVoiceModelsScreen = standardSettings(VoiceModelsScreen);
const StandardCloudVoiceScreen = standardSettings(CloudVoiceScreen);
const StandardSourceControlHostScreen = standardSettings(SourceControlHostScreen);
const StandardSourceControlProviderScreen = standardSettings(SourceControlProviderScreen);
const StandardIssueTrackerOverviewScreen = standardSettings(IssueTrackerOverviewScreen);
const StandardIssueTrackerScreen = standardSettings(IssueTrackerScreen);
const StandardScheduledTasksScreen = standardSettings(ScheduledTasksScreen);
const StandardHomeWidgetsScreen = standardSettings(HomeWidgetsScreen);
const StandardScheduledTaskScreen = standardSettings(ScheduledTaskScreen);
const StandardProjectsScreen = standardSettings(ProjectsScreen);
const StandardProjectScreen = standardSettings(ProjectScreen);
const StandardAboutScreen = standardSettings(AboutScreen);
const StandardClientStorageScreen = standardSettings(ClientStorageScreen);
const StandardDiagnosticsScreen = standardSettings(DiagnosticsScreen);
const StandardLicenseDetailScreen = standardSettings(LicenseDetailScreen);
const StandardDiffsScreen = standardSettings(DiffsScreen);
const StandardLabsScreen = standardSettings(LabsScreen);
const StandardTandemScreen = standardSettings(TandemScreen);
const StandardIntegrationsScreen = standardSettings(IntegrationsScreen);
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
        component={EnvironmentScreen}
        // The machine itself is the page's headline.
        options={{ title: "" }}
      />
      <SettingsStack.Screen
        name="EnvironmentRoute"
        component={EnvironmentRouteScreen}
        options={{ title: m(msg({ context: "a way to reach a machine" })`Route`) }}
      />
      <SettingsStack.Screen
        name="EnvironmentDiagnosis"
        component={StandardEnvironmentDiagnosisScreen}
        options={{ title: m(msg("What went wrong")) }}
      />
      <SettingsStack.Screen
        name="LinkedEnvironments"
        component={StandardLinkedEnvironmentsScreen}
        options={{ title: m(msg("Linked environments")) }}
      />
      <SettingsStack.Screen
        name="PullRequestRouting"
        component={StandardPullRequestRoutingScreen}
        options={{ title: m(msg("Pull request routing")) }}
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
        options={({ route }) => ({
          title: m(
            route.params?.routeFor === undefined ? msg("Add Environment") : msg("Add route"),
          ),
        })}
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
        component={StandardVoiceAdvancedScreen}
        getId={() => "VoiceAdvanced"}
        options={{ title: m(msg("Advanced")) }}
      />
      <SettingsStack.Screen
        name="VoiceModels"
        component={StandardVoiceModelsScreen}
        options={{ title: m(msg("Transcription models")) }}
      />
      <SettingsStack.Screen
        name="CloudVoice"
        component={StandardCloudVoiceScreen}
        options={{ title: m(msg("Cloud providers")) }}
      />
      <SettingsStack.Screen
        name="Providers"
        component={ProvidersScreen}
        getId={() => "Providers"}
        options={{ title: m(msg("Providers")) }}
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
        name="UsageSourceForm"
        component={UsageSourceFormScreen}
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
        name="Diffs"
        component={StandardDiffsScreen}
        getId={() => "Diffs"}
        options={{ title: m(msg("Diffs")) }}
      />
      <SettingsStack.Screen
        name="WritingInstructions"
        component={WritingInstructionsScreen}
        options={{ title: m(msg("Instructions")) }}
      />
      <SettingsStack.Screen
        name="ReportProblem"
        component={ReportProblemScreen}
        options={{ title: m(PROBLEM_REPORT_COPY.reportTitle) }}
      />
      <SettingsStack.Screen
        name="TextSetting"
        component={TextSettingScreen}
        options={({ route }) => ({ title: m(TEXT_SETTINGS[route.params.setting].title) })}
      />
      <SettingsStack.Screen
        name="SourceControlHost"
        component={StandardSourceControlHostScreen}
        options={({ route }) => ({ title: sourceControlProviderName(route.params.kind) })}
      />
      <SettingsStack.Screen
        name="SourceControlProvider"
        component={StandardSourceControlProviderScreen}
        options={({ route }) => ({ title: sourceControlProviderName(route.params.kind) })}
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
        component={StandardScheduledTasksScreen}
        getId={() => "ScheduledTasks"}
        options={{ title: m(msg("Scheduled tasks")) }}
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
        component={StandardLabsScreen}
        getId={() => "Labs"}
        options={{ title: m(msg("Labs")) }}
      />
      <SettingsStack.Screen
        name="Tandem"
        component={StandardTandemScreen}
        getId={() => "Tandem"}
        options={{ title: m(msg("Tandem")) }}
      />
      <SettingsStack.Screen
        name="Integrations"
        component={StandardIntegrationsScreen}
        getId={() => "Integrations"}
        options={{ title: m(msg("Integrations")) }}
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
        options={{ title: m(msg({ context: "navigation tab, list of chat threads" })`Threads`) }}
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
        name="OverflowMessaging"
        component={MessagingScreen}
        getId={() => "OverflowMessaging"}
        options={{ title: m(msg({ context: "navigation tab" })`Ping`) }}
      />
      <SettingsStack.Screen
        name="OverflowBots"
        component={BotsScreen}
        getId={() => "OverflowBots"}
        options={{ title: m(msg({ context: "navigation tab" })`Bots`) }}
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
