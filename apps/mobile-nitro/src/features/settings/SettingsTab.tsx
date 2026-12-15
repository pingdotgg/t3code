import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg } from "gt-i18n";
import type { ComponentType } from "react";
import { Platform } from "nitro-ui-core";

import { useMessages } from "../../i18n/messages.ts";
import { createSheetSplitNavigator } from "../../navigation/createSheetSplitNavigator.tsx";
import { detailScreens } from "../../navigation/detailScreens.tsx";
import { lazyScreen } from "../../navigation/lazyScreen.ts";
import { routePresentation } from "../../navigation/routePresentations.ts";
import { SplitEmptyDetail } from "../../navigation/SplitEmptyDetail.tsx";
import type { DetailRoutes, SettingsRoutes, UsageRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { HomeScreen } from "../home/HomeScreen.tsx";
import { SERVER_SETTINGS_TITLES } from "./serverSettingsTitles.ts";
import { SettingsScreen } from "./SettingsScreen.tsx";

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

function lazyStandardSettings<P extends object = object>(
  load: () => ComponentType<P>,
): () => ComponentType<P> {
  return lazyScreen(() => standardSettings(load()));
}

const getEnvironmentsScreen = lazyScreen(
  () =>
    (require("./EnvironmentsScreen.tsx") as typeof import("./EnvironmentsScreen.tsx"))
      .EnvironmentsScreen,
);
const getStandardEnvironmentScreen = lazyStandardSettings(
  () =>
    (require("./EnvironmentScreen.tsx") as typeof import("./EnvironmentScreen.tsx"))
      .EnvironmentScreen,
);
const getAddEnvironmentScreen = lazyScreen(
  () =>
    (require("./AddEnvironmentScreen.tsx") as typeof import("./AddEnvironmentScreen.tsx"))
      .AddEnvironmentScreen,
);
const getStandardNotificationsScreen = lazyStandardSettings(
  () =>
    (require("./NotificationsScreen.tsx") as typeof import("./NotificationsScreen.tsx"))
      .NotificationsScreen,
);
const getStandardGeneralScreen = lazyStandardSettings(
  () => (require("./PreferencePages.tsx") as typeof import("./PreferencePages.tsx")).GeneralScreen,
);
const getStandardLanguageScreen = lazyStandardSettings(
  () => (require("./PreferencePages.tsx") as typeof import("./PreferencePages.tsx")).LanguageScreen,
);
const getStandardAppearanceScreen = lazyStandardSettings(
  () =>
    (require("./AppearanceScreen.tsx") as typeof import("./AppearanceScreen.tsx")).AppearanceScreen,
);
const getStandardThreadRowsScreen = lazyStandardSettings(
  () =>
    (require("./ThreadRowsScreen.tsx") as typeof import("./ThreadRowsScreen.tsx")).ThreadRowsScreen,
);
const getStandardNavigationTabsScreen = lazyStandardSettings(
  () =>
    (require("./NavigationTabsScreen.tsx") as typeof import("./NavigationTabsScreen.tsx"))
      .NavigationTabsScreen,
);
const getStandardChatScreen = lazyStandardSettings(
  () => (require("./PreferencePages.tsx") as typeof import("./PreferencePages.tsx")).ChatScreen,
);
const getStandardKeyboardScreen = lazyStandardSettings(
  () => (require("./PreferencePages.tsx") as typeof import("./PreferencePages.tsx")).KeyboardScreen,
);
const getStandardVoiceScreen = lazyStandardSettings(
  () => (require("./VoiceScreens.tsx") as typeof import("./VoiceScreens.tsx")).VoiceScreen,
);
const getStandardVoiceAdvancedScreen = lazyStandardSettings(
  () => (require("./VoiceScreens.tsx") as typeof import("./VoiceScreens.tsx")).VoiceAdvancedScreen,
);
const getStandardVoiceModelsScreen = lazyStandardSettings(
  () => (require("./VoiceScreens.tsx") as typeof import("./VoiceScreens.tsx")).VoiceModelsScreen,
);
const getStandardCloudVoiceScreen = lazyStandardSettings(
  () => (require("./VoiceScreens.tsx") as typeof import("./VoiceScreens.tsx")).CloudVoiceScreen,
);
const getStandardProvidersScreen = lazyStandardSettings(
  () =>
    (require("./ProvidersScreen.tsx") as typeof import("./ProvidersScreen.tsx")).ProvidersScreen,
);
const getServerSettingsScreen = lazyScreen(
  () =>
    (require("./ServerSettingsScreen.tsx") as typeof import("./ServerSettingsScreen.tsx"))
      .ServerSettingsScreen,
);
const getStandardSourceControlProviderScreen = lazyStandardSettings(
  () =>
    (require("./SourceControlScreens.tsx") as typeof import("./SourceControlScreens.tsx"))
      .SourceControlProviderScreen,
);
const getStandardIssueTrackerScreen = lazyStandardSettings(
  () =>
    (require("./SourceControlScreens.tsx") as typeof import("./SourceControlScreens.tsx"))
      .IssueTrackerScreen,
);
const getStandardScheduledTasksScreen = lazyStandardSettings(
  () =>
    (require("./ScheduledTasksScreen.tsx") as typeof import("./ScheduledTasksScreen.tsx"))
      .ScheduledTasksScreen,
);
const getStandardHomeWidgetsScreen = lazyStandardSettings(
  () =>
    (require("./HomeWidgetsScreen.tsx") as typeof import("./HomeWidgetsScreen.tsx"))
      .HomeWidgetsScreen,
);
const getStandardScheduledTaskScreen = lazyStandardSettings(
  () =>
    (require("./ScheduledTasksScreen.tsx") as typeof import("./ScheduledTasksScreen.tsx"))
      .ScheduledTaskScreen,
);
const getScheduledTaskBranchScreen = lazyScreen(
  () =>
    (require("./ScheduledTaskPickers.tsx") as typeof import("./ScheduledTaskPickers.tsx"))
      .ScheduledTaskBranchScreen,
);
const getScheduledTaskThreadScreen = lazyScreen(
  () =>
    (require("./ScheduledTaskPickers.tsx") as typeof import("./ScheduledTaskPickers.tsx"))
      .ScheduledTaskThreadScreen,
);
const getStandardProjectsScreen = lazyStandardSettings(
  () => (require("./ProjectsScreen.tsx") as typeof import("./ProjectsScreen.tsx")).ProjectsScreen,
);
const getStandardProjectScreen = lazyStandardSettings(
  () => (require("./ProjectsScreen.tsx") as typeof import("./ProjectsScreen.tsx")).ProjectScreen,
);
const getStandardAboutScreen = lazyStandardSettings(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).AboutScreen,
);
const getStandardClientStorageScreen = lazyStandardSettings(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).ClientStorageScreen,
);
const getStandardDiagnosticsScreen = lazyStandardSettings(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).DiagnosticsScreen,
);
const getLicensesScreen = lazyScreen(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).LicensesScreen,
);
const getStandardLicenseDetailScreen = lazyStandardSettings(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).LicenseDetailScreen,
);
const getLegalScreen = lazyScreen(
  () => (require("./AboutScreens.tsx") as typeof import("./AboutScreens.tsx")).LegalScreen,
);
const getConnectOnboardingScreen = lazyScreen(
  () =>
    (require("./ConnectOnboardingScreen.tsx") as typeof import("./ConnectOnboardingScreen.tsx"))
      .ConnectOnboardingScreen,
);
const getStandardLabsScreen = lazyStandardSettings(
  () => (require("./LabsScreen.tsx") as typeof import("./LabsScreen.tsx")).LabsScreen,
);
const getArchiveScreen = lazyScreen(
  () => (require("./ArchiveScreen.tsx") as typeof import("./ArchiveScreen.tsx")).ArchiveScreen,
);
const getPullRequestsScreen = lazyScreen(
  () =>
    (
      require("../pull-requests/PullRequestsScreen.tsx") as typeof import("../pull-requests/PullRequestsScreen.tsx")
    ).PullRequestsScreen,
);
const getIssuesScreen = lazyScreen(
  () =>
    (require("../issues/IssuesScreen.tsx") as typeof import("../issues/IssuesScreen.tsx"))
      .IssuesScreen,
);
const getUsageScreen = lazyScreen(
  () =>
    (require("../usage/UsageScreen.tsx") as typeof import("../usage/UsageScreen.tsx")).UsageScreen,
);
const getStandardUsageAccountScreen = lazyStandardSettings(
  () =>
    (require("../usage/UsageAccountScreen.tsx") as typeof import("../usage/UsageAccountScreen.tsx"))
      .UsageAccountScreen,
);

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
        getComponent={getEnvironmentsScreen}
        getId={() => "Environments"}
        options={{ title: m(msg("Environments")) }}
      />
      <SettingsStack.Screen
        name="Environment"
        getComponent={getStandardEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        getComponent={getAddEnvironmentScreen}
        getId={() => "AddEnvironment"}
        options={{ title: m(msg("Add Environment")) }}
      />
      <SettingsStack.Screen
        name="Notifications"
        getComponent={getStandardNotificationsScreen}
        getId={() => "Notifications"}
        options={{ title: m(msg("Notifications")) }}
      />
      <SettingsStack.Screen
        name="General"
        getComponent={getStandardGeneralScreen}
        getId={() => "General"}
        options={{ title: m(msg("General")) }}
      />
      <SettingsStack.Screen
        name="Language"
        getComponent={getStandardLanguageScreen}
        options={{ title: m(msg("Language")) }}
      />
      <SettingsStack.Screen
        name="Appearance"
        getComponent={getStandardAppearanceScreen}
        getId={() => "Appearance"}
        options={{ title: m(msg("Appearance")) }}
      />
      <SettingsStack.Screen
        name="ThreadRows"
        getComponent={getStandardThreadRowsScreen}
        getId={() => "ThreadRows"}
        options={{ title: m(msg("Thread rows")) }}
      />
      <SettingsStack.Screen
        name="NavigationTabs"
        getComponent={getStandardNavigationTabsScreen}
        getId={() => "NavigationTabs"}
        options={{ title: m(msg("Navigation tabs")) }}
      />
      <SettingsStack.Screen
        name="Chat"
        getComponent={getStandardChatScreen}
        getId={() => "Chat"}
        options={{ title: m(msg("Chat")) }}
      />
      <SettingsStack.Screen
        name="Keyboard"
        getComponent={getStandardKeyboardScreen}
        getId={() => "Keyboard"}
        options={{ title: m(msg("Keyboard")) }}
      />
      <SettingsStack.Screen
        name="Voice"
        getComponent={getStandardVoiceScreen}
        getId={() => "Voice"}
        options={{ title: m(msg("Voice")) }}
      />
      <SettingsStack.Screen
        name="VoiceAdvanced"
        getComponent={getStandardVoiceAdvancedScreen}
        getId={() => "VoiceAdvanced"}
        options={{ title: m(msg("Advanced")) }}
      />
      <SettingsStack.Screen
        name="VoiceModels"
        getComponent={getStandardVoiceModelsScreen}
        options={{ title: m(msg("Transcription models")) }}
      />
      <SettingsStack.Screen
        name="CloudVoice"
        getComponent={getStandardCloudVoiceScreen}
        options={{ title: m(msg("Cloud providers")) }}
      />
      <SettingsStack.Screen
        name="Providers"
        getComponent={getStandardProvidersScreen}
        getId={() => "Providers"}
        options={{ title: m(msg("Providers")) }}
      />
      <SettingsStack.Screen
        name="ServerSettings"
        getComponent={getServerSettingsScreen}
        getId={({ params }) => params.page}
        options={({ route }) => ({ title: m(SERVER_SETTINGS_TITLES[route.params.page]) })}
      />
      <SettingsStack.Screen
        name="SourceControlProvider"
        getComponent={getStandardSourceControlProviderScreen}
        options={({ route }) => ({
          title:
            sourceControlClients.find(route.params.kind)?.label ??
            m(msg({ context: "settings page of one source control provider" })`Provider`),
        })}
      />
      <SettingsStack.Screen
        name="IssueTracker"
        getComponent={getStandardIssueTrackerScreen}
        options={{ title: m(msg("Issue tracker")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTasks"
        getComponent={getStandardScheduledTasksScreen}
        getId={() => "ScheduledTasks"}
        options={{ title: m(msg("Scheduled tasks")) }}
      />
      <SettingsStack.Screen
        name="HomeWidgets"
        getComponent={getStandardHomeWidgetsScreen}
        getId={() => "HomeWidgets"}
        options={{ title: m(msg("Home Screen widgets")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTask"
        getComponent={getStandardScheduledTaskScreen}
        options={({ route }) => ({
          title:
            route.params.taskId === null ? m(msg("New scheduled task")) : m(msg("Scheduled task")),
        })}
      />
      <SettingsStack.Screen
        name="ScheduledTaskBranch"
        getComponent={getScheduledTaskBranchScreen}
        options={{ title: m(msg("Base branch")) }}
      />
      <SettingsStack.Screen
        name="ScheduledTaskThread"
        getComponent={getScheduledTaskThreadScreen}
        options={{ title: m(msg("Destination")) }}
      />
      <SettingsStack.Screen
        name="Projects"
        getComponent={getStandardProjectsScreen}
        getId={() => "Projects"}
        options={{ title: m(msg("Projects")) }}
      />
      <SettingsStack.Screen
        name="Project"
        getComponent={getStandardProjectScreen}
        options={{ title: m(msg("Project")) }}
      />
      <SettingsStack.Screen
        name="About"
        getComponent={getStandardAboutScreen}
        getId={() => "About"}
        options={{ title: m(msg("About")) }}
      />
      <SettingsStack.Screen
        name="ClientStorage"
        getComponent={getStandardClientStorageScreen}
        options={{ title: m(msg("Client Storage")) }}
      />
      <SettingsStack.Screen
        name="Diagnostics"
        getComponent={getStandardDiagnosticsScreen}
        options={{ title: m(msg("Diagnostics")) }}
      />
      <SettingsStack.Screen
        name="Licenses"
        getComponent={getLicensesScreen}
        options={{ title: m(msg("Open source licenses")) }}
      />
      <SettingsStack.Screen
        name="LicenseDetail"
        getComponent={getStandardLicenseDetailScreen}
        options={{ title: m(msg("License notice")) }}
      />
      <SettingsStack.Screen
        name="Legal"
        getComponent={getLegalScreen}
        options={{ title: m(msg({ context: "legal documents page title" })`Legal`) }}
      />
      <SettingsStack.Screen
        name="ConnectOnboarding"
        getComponent={getConnectOnboardingScreen}
        options={{ title: m(msg`Set up ${{ product: "T3 Connect" }}`) }}
      />
      <SettingsStack.Screen
        name="Labs"
        getComponent={getStandardLabsScreen}
        getId={() => "Labs"}
        options={{ title: m(msg("Labs")) }}
      />
      <SettingsStack.Screen
        name="Archive"
        getComponent={getArchiveScreen}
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
        getComponent={getPullRequestsScreen}
        getId={() => "OverflowPullRequests"}
        options={{ title: m(msg("Pull requests")) }}
      />
      <SettingsStack.Screen
        name="OverflowIssues"
        getComponent={getIssuesScreen}
        getId={() => "OverflowIssues"}
        options={{ title: m(msg({ context: "screen title, list of issues" })`Issues`) }}
      />
      <SettingsStack.Screen
        name="OverflowUsage"
        getComponent={getUsageScreen}
        getId={() => "OverflowUsage"}
        options={{ title: m(msg({ context: "navigation tab, provider usage limits" })`Usage`) }}
      />
      <SettingsStack.Screen
        name="UsageAccount"
        getComponent={getStandardUsageAccountScreen}
        options={{ title: m(msg({ context: "screen title" })`Account`) }}
      />
      {detailScreens(m)}
    </SettingsStack.Navigator>
  );
}
