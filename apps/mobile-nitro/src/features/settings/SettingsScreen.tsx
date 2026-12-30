import { useAtomValue } from "@effect/atom-react";
import {
  hiddenSettingsVisible,
  isHiddenSettingsPhrase,
} from "@t3tools/client-runtime/hidden-settings";
import { languageSearchTerms } from "@t3tools/client-runtime/locales";
import { msg, type Msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { SUPPORTED_LOCALES, useMessages, type MessageResolver } from "../../i18n/messages.ts";
import {
  NAVIGATION_TAB_SETTINGS_LABELS,
  overflowNavigationTabs,
  type NavigationTab,
  unavailableNavigationTabs,
} from "../../navigation/navigationTabs.ts";
import {
  type SelectedSplitDetail,
  useSelectedSplitDetail,
} from "../../navigation/rootNavigation.ts";
import {
  selectSplitDetail,
  type SplitRole,
  useIsSplitExpanded,
  useSplitRole,
} from "../../navigation/splitView.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { useIOSChromePosture } from "../../ui/chromePosture.ts";
import { GroupedRow, GroupedSection, SidebarList } from "../../ui/Grouped.tsx";
import { rem } from "../../ui/typography.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { NavigationBar, useSearchField } from "../../ui/NavigationBar.tsx";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { NOT_AVAILABLE_YET } from "./controls.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { NAVIGATION_TAB_ICONS } from "./NavigationTabsScreen.tsx";
import { filterSettingsSections } from "./settingsSearch.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";
import { isTandemEnabled } from "@t3tools/client-runtime/tandem-settings";

type Navigation = StackNavigationProp<SettingsRoutes>;

interface SettingsListRow {
  readonly id: string;
  readonly icon: string;
  readonly title: string;
  readonly terms?: ReadonlyArray<string | Msg>;
  readonly detail?: string;
  /** Greyed out and inert, like apps/mobile's server pages while no environment is connected. */
  readonly disabled?: boolean;
  /** Unset for a page that needs native work the trial does not have yet. */
  readonly open?: (navigation: Navigation, role: SplitRole | null) => void;
}

interface SettingsListSection {
  readonly title?: string;
  readonly rows: ReadonlyArray<SettingsListRow>;
}

const openPage =
  <RouteName extends keyof SettingsRoutes & string>(
    screen: RouteName,
    ...params: undefined extends SettingsRoutes[RouteName]
      ? []
      : [params: SettingsRoutes[RouteName]]
  ) =>
  (navigation: Navigation, role: SplitRole | null) =>
    selectSplitDetail<SettingsRoutes, RouteName>(
      navigation,
      role,
      ...([screen, ...params] as unknown as undefined extends SettingsRoutes[RouteName]
        ? [screen: RouteName, params?: SettingsRoutes[RouteName]]
        : [screen: RouteName, params: SettingsRoutes[RouteName]]),
    );

const serverPage = (page: SettingsRoutes["ServerSettings"]["page"]) =>
  openPage("ServerSettings", { page });

function selectedSettingsRowId(detail: SelectedSplitDetail | null): string | null {
  if (detail === null) return null;
  switch (detail.name) {
    case "Environments":
    case "Environment":
    case "AddEnvironment":
    case "LinkEnvironment":
    case "LinkedEnvironments":
    case "EnvironmentRoute":
    case "EnvironmentDiagnosis":
    case "PullRequestRouting":
      return "environments";
    case "Access":
    case "AccessPermissions":
    case "AccessClient":
    case "PairingLink":
      return "access";
    case "Notifications":
      return "notifications";
    case "General":
    case "Language":
      return "general";
    case "Appearance":
      return "appearance";
    case "ThreadRows":
      return "thread-rows";
    case "NavigationTabs":
      return "navigation-tabs";
    case "Chat":
      return "chat";
    case "Keyboard":
      return "keyboard";
    case "Voice":
    case "VoiceModels":
    case "CloudVoice":
      return "voice";
    case "Providers":
    case "ProviderEnvironments":
    case "Provider":
    case "ProviderModels":
    case "CustomModel":
    case "CustomModelOption":
    case "CustomModelChoice":
    case "CustomModelCopy":
    case "ProviderSecret":
    case "ProviderSessions":
    case "ProviderVariable":
    case "UsageSource":
    case "UsageSourceForm":
    case "TextGenerator":
    case "TextGeneratorForm":
    case "TextGeneratorModels":
    case "AddProvider":
    case "AddProviderEnvironments":
    case "AddProviderAgent":
    case "AddProviderDetails":
    case "AddProviderVariable":
    case "AddProviderSecret":
    case "AddProviderSignIn":
      return "providers";
    case "TextSetting":
      return "threads";
    case "ReportProblem":
      return "maintenance";
    case "ServerSettings":
      return typeof detail.params.page === "string" ? detail.params.page : null;
    case "ScheduledTasks":
    case "ScheduledTask":
      return "scheduled-tasks";
    case "Tools":
    case "ToolsServer":
    case "McpServer":
    case "McpServerVariable":
      return "tools";
    case "Integrations":
      return "integrations";
    case "HomeWidgets":
      return "home-widgets";
    case "Projects":
    case "Project":
      return "projects";
    case "Diffs":
      return "diffs";
    case "Labs":
      return "labs";
    case "Tandem":
      return "tandem";
    case "About":
    case "ClientStorage":
    case "Diagnostics":
    case "Licenses":
    case "LicenseDetail":
    case "Legal":
      return "about";
    case "Archive":
      return "archive";
    case "OverflowChats":
      return "overflow-threads";
    case "OverflowPullRequests":
      return "overflow-pullRequests";
    case "OverflowIssues":
      return "overflow-issues";
    case "OverflowUsage":
      return "overflow-usage";
    case "OverflowMessaging":
      return "overflow-messaging";
    case "OverflowBots":
      return "overflow-bots";
    default:
      return null;
  }
}

const OVERFLOW_ROUTE: Readonly<
  Record<
    NavigationTab,
    | "OverflowChats"
    | "OverflowPullRequests"
    | "OverflowIssues"
    | "OverflowUsage"
    | "OverflowMessaging"
    | "OverflowBots"
  >
> = {
  threads: "OverflowChats",
  pullRequests: "OverflowPullRequests",
  issues: "OverflowIssues",
  usage: "OverflowUsage",
  messaging: "OverflowMessaging",
  bots: "OverflowBots",
};

/** apps/mobile's settings list, in its groups. Terms mirror its settings search keywords. */
function settingsSections(input: {
  readonly overflowTabs: ReadonlyArray<NavigationTab>;
  readonly environmentCount: number;
  readonly accountLabel: string;
  readonly accountLoaded: boolean;
  readonly noServerTargets: boolean;
  readonly hasAgentFeedback: boolean;
  readonly hasProblemReports: boolean;
  readonly hasTandemEnabled: boolean;
  readonly hiddenSettings: boolean;
  readonly m: MessageResolver;
}): ReadonlyArray<SettingsListSection> {
  const m = input.m;
  const noServer = input.noServerTargets;
  const overflowSection: ReadonlyArray<SettingsListSection> =
    input.overflowTabs.length === 0
      ? []
      : [
          {
            rows: input.overflowTabs.map((tab) => ({
              id: `overflow-${tab}`,
              icon: NAVIGATION_TAB_ICONS[tab],
              title: m(NAVIGATION_TAB_SETTINGS_LABELS[tab]),
              open: openPage(OVERFLOW_ROUTE[tab]),
            })),
          },
        ];
  return [
    ...overflowSection,
    {
      title: m(msg("Connections")),
      rows: [
        {
          id: "account",
          icon: "person.crop.circle",
          title: m(msg("T3 Account")),
          detail: input.accountLabel,
          disabled: !input.accountLoaded,
          terms: [
            msg({ context: "settings search keyword" })`sign in`,
            msg({ context: "settings search keyword" })`sign out`,
            msg({ context: "settings search keyword" })`login`,
            "clerk",
            msg({ context: "settings search keyword" })`connect`,
          ],
          open: () => openAccount(),
        },
        {
          id: "environments",
          icon: "desktopcomputer",
          title: m(msg("Environments")),
          detail: String(input.environmentCount),
          terms: [
            msg({ context: "settings search keyword" })`servers`,
            msg({ context: "settings search keyword" })`connections`,
            msg({ context: "settings search keyword" })`pair`,
            msg({ context: "settings search keyword" })`add environment`,
            msg({ context: "settings search keyword" })`remote`,
            "tailscale",
          ],
          open: openPage("Environments"),
        },
        {
          id: "access",
          icon: "person.2",
          title: m(msg("Sharing & access")),
          disabled: input.environmentCount === 0,
          terms: [
            msg({ context: "settings search keyword" })`pair`,
            msg({ context: "settings search keyword" })`pairing link`,
            msg({ context: "settings search keyword" })`QR code`,
            msg({ context: "settings search keyword" })`authorized clients`,
            msg({ context: "settings search keyword" })`devices`,
            msg({ context: "settings search keyword" })`revoke`,
            msg({ context: "settings search keyword" })`permissions`,
            msg("Shared threads"),
            msg({ context: "settings search keyword" })`guest link`,
            msg({ context: "settings search keyword" })`stop sharing`,
          ],
          open: openPage("Access"),
        },
        {
          id: "notifications",
          icon: "bell.badge",
          title: m(msg("Notifications")),
          terms: [
            msg({ context: "settings search keyword" })`push`,
            msg({ context: "settings search keyword" })`alerts`,
            msg({ context: "settings search keyword" })`live activity`,
            msg({ context: "settings search keyword" })`agent activity`,
          ],
          open: openPage("Notifications"),
        },
      ],
    },
    {
      rows: [
        {
          id: "general",
          icon: "gearshape",
          title: m(msg("General")),
          terms: [
            msg({ context: "settings search keyword" })`language`,
            msg({ context: "settings search keyword" })`locale`,
            ...languageSearchTerms(SUPPORTED_LOCALES),
            msg({ context: "settings search keyword" })`project grouping`,
            msg({ context: "settings search keyword" })`group projects`,
            msg({ context: "settings search keyword" })`organization`,
            msg({ context: "settings search keyword" })`working section`,
            msg({ context: "settings search keyword" })`boring sidebar`,
            msg({ context: "settings search keyword" })`group by project`,
            msg({ context: "settings search keyword" })`project folders`,
            msg({ context: "settings search keyword" })`use last project`,
            msg({ context: "settings search keyword" })`new threads`,
          ],
          open: openPage("General"),
        },
        {
          id: "appearance",
          icon: "paintbrush",
          title: m(msg("Appearance")),
          terms: [
            msg({
              context: "settings row for the typeface of code, diffs, and the terminal",
            })`Monospace font`,
            msg("Color scheme"),
            msg("Themes"),
            msg({ context: "settings search keyword" })`show usage consumed`,
            msg({ context: "settings search keyword" })`usage limits`,
            msg({ context: "settings search keyword" })`usage bars`,
            msg({ context: "settings search keyword" })`bar direction`,
            msg({ context: "settings search keyword" })`used`,
            msg({ context: "settings search keyword" })`remaining`,
            msg({ context: "settings search keyword" })`quota`,
            msg({ context: "settings search keyword" })`percent`,
            msg({ context: "settings search keyword" })`theme`,
            msg({ context: "settings search keyword" })`dark mode`,
            msg({ context: "settings search keyword" })`light mode`,
            msg({ context: "settings search keyword" })`colors`,
            msg({ context: "settings search keyword" })`tool calls`,
            msg({ context: "settings search keyword" })`zen`,
            msg({ context: "settings search keyword" })`font`,
            msg({ context: "settings search keyword" })`text size`,
            msg({ context: "settings search keyword" })`code size`,
            msg({ context: "settings search keyword" })`word break`,
            msg({ context: "settings search keyword" })`terminal size`,
            "material you",
          ],
          open: openPage("Appearance"),
        },
        {
          id: "thread-rows",
          icon: "text.alignleft",
          title: m(msg("Thread rows")),
          terms: [
            msg("Swipe actions"),
            msg("Full swipe"),
            msg({ context: "settings search keyword" })`thread list`,
            msg({ context: "settings search keyword" })`customize`,
            msg({ context: "settings search keyword" })`layout`,
            msg({ context: "settings search keyword" })`row layout`,
            msg({ context: "settings search keyword" })`sidebar`,
            msg({ context: "settings search keyword" })`card`,
            msg({ context: "settings search keyword" })`branch`,
            msg({ context: "settings search keyword" })`worktree`,
            msg({ context: "settings search keyword" })`project name`,
            msg({ context: "settings search keyword" })`environment`,
            msg({ context: "settings search keyword" })`machine`,
            msg({ context: "settings search keyword" })`pull request`,
            msg({ context: "settings search keyword" })`issues`,
            msg({ context: "settings search keyword" })`provider`,
            msg({ context: "settings search keyword" })`agents`,
            msg({ context: "settings search keyword" })`subagents`,
            msg({ context: "settings search keyword" })`spacer`,
            msg({ context: "settings search keyword" })`hide`,
            msg({ context: "settings search keyword" })`row height`,
            msg({ context: "settings search keyword" })`density`,
          ],
          open: openPage("ThreadRows"),
        },
        {
          id: "navigation-tabs",
          icon: "line.3.horizontal",
          title: m(msg("Navigation tabs")),
          terms: [
            msg({ context: "settings search keyword" })`tab bar`,
            msg({ context: "settings search keyword" })`tab order`,
            msg({ context: "settings search keyword" })`bottom tabs`,
            msg({ context: "settings search keyword" })`hide tab`,
            msg({ context: "settings search keyword" })`issues tab`,
          ],
          open: openPage("NavigationTabs"),
        },
        {
          id: "chat",
          icon: "bubble.left.and.bubble.right",
          title: m(msg("Chat")),
          terms: [
            msg({ context: "settings search keyword" })`follow-ups`,
            msg({ context: "settings search keyword" })`queue`,
            msg({ context: "settings search keyword" })`steer`,
            msg({ context: "settings search keyword" })`while the agent is running`,
            msg("Opening threads"),
            msg("Open threads at your last message"),
            msg({ context: "settings search keyword" })`attachments`,
            msg({ context: "settings search keyword" })`resize image attachments`,
            msg({ context: "settings search keyword" })`image resizing`,
            msg({ context: "settings search keyword" })`downscale`,
            msg({ context: "settings search keyword" })`2000px`,
            msg({ context: "settings search keyword" })`full resolution`,
            msg({ context: "settings search keyword" })`original size`,
            msg({ context: "settings search keyword" })`haptics`,
            msg({ context: "settings search keyword" })`streaming haptics`,
            msg({ context: "settings search keyword" })`vibration`,
            msg({ context: "settings search keyword" })`vibrate`,
          ],
          open: openPage("Chat"),
        },
        {
          id: "keyboard",
          icon: "keyboard",
          title: m(msg("Keyboard")),
          terms: [
            msg({ context: "settings search keyword" })`return key`,
            msg({ context: "settings search keyword" })`send message`,
            msg({ context: "settings search keyword" })`new line`,
            msg({ context: "settings search keyword" })`hardware keyboard`,
          ],
          open: openPage("Keyboard"),
        },
        {
          id: "voice",
          icon: "mic",
          title: m(msg("Voice")),
          terms: [
            msg("Model memory"),
            msg("Unload now"),
            msg("Raw audio"),
            msg({ context: "settings search keyword" })`microphone`,
            msg({ context: "settings search keyword" })`dictation`,
            msg({ context: "settings search keyword" })`transcription`,
            msg({ context: "settings search keyword" })`transcription model`,
            msg("Local model"),
            msg({ context: "settings search keyword" })`on-device`,
          ],
          open: openPage("Voice"),
        },
      ],
    },
    {
      title: m(msg("Agents")),
      rows: [
        {
          id: "providers",
          icon: "person.crop.circle",
          title: m(msg("Providers")),
          disabled: noServer,
          terms: [
            msg("Show in Usage"),
            msg("Native sessions"),
            msg({ context: "settings field, the program a provider runs" })`Command`,
            msg("Display name"),
            msg("Config folder"),
            msg("Account folder"),
            msg("Name"),
            msg("Automatic updates"),
            msg("Status checks"),
            msg("Compact idle threads"),
            msg({ context: "settings search keyword" })`provider accounts`,
            "codex",
            "claude",
            "cursor",
            "opencode",
            "copilot",
            msg({ context: "settings search keyword" })`sign in`,
            msg({ context: "settings search keyword" })`auth`,
            msg({ context: "settings search keyword" })`environment variables`,
            msg({ context: "settings search keyword" })`API key`,
            msg({ context: "settings search keyword" })`binary path`,
            msg({ context: "settings search keyword" })`models`,
          ],
          open: openPage("Providers"),
        },
        {
          id: "threads",
          icon: "text.bubble",
          title: m(msg("Threads")),
          disabled: noServer,
          terms: [
            msg("Auto-settle"),
            msg("Usage limits"),
            msg({ context: "settings search keyword" })`new threads`,
            msg({ context: "settings search keyword" })`default workspace`,
            msg({ context: "settings search keyword" })`default permissions`,
            msg({ context: "settings search keyword" })`response streaming`,
            msg("Agent browser access"),
            msg({ context: "settings search keyword" })`browser access`,
            msg({ context: "settings search keyword" })`suggest next prompt`,
            msg({ context: "settings search keyword" })`tab complete`,
            msg({ context: "settings search keyword" })`autocomplete`,
            msg({ context: "settings search keyword" })`auto-settle`,
            msg({ context: "settings search keyword" })`default model`,
            msg({ context: "settings search keyword" })`fallback model`,
            msg({ context: "settings search keyword" })`thread titles`,
            msg({ context: "settings search keyword" })`new projects`,
            msg("Base folder"),
          ],
          open: serverPage("threads"),
        },
        {
          id: "scheduled-tasks",
          icon: "clock",
          title: m(msg("Scheduled tasks")),
          terms: [
            msg({ context: "settings search keyword" })`automations`,
            msg({ context: "settings search keyword" })`schedule`,
            "cron",
            msg({ context: "settings search keyword" })`recurring`,
            msg({ context: "settings search keyword" })`webhook`,
          ],
          open: openPage("ScheduledTasks"),
        },
        {
          id: "tools",
          icon: "wrench.and.screwdriver",
          title: m(msg("Tools")),
          disabled: noServer,
          terms: [
            msg("Found in your agents"),
            "mcp",
            msg({ context: "settings search keyword" })`MCP servers`,
            msg({ context: "settings search keyword" })`sign in`,
            msg({ context: "settings search keyword" })`sign out`,
            "oauth",
            msg({ context: "settings search keyword" })`gateway`,
            msg({ context: "settings search keyword" })`connector`,
          ],
          open: openPage("Tools"),
        },
        {
          id: "integrations",
          icon: "link",
          title: m(msg("Integrations")),
          disabled: noServer,
          terms: [
            "slack",
            msg({ context: "settings search keyword" })`personal slack`,
            msg({ context: "settings search keyword" })`routines`,
            msg({ context: "settings search keyword" })`channels`,
            msg({ context: "settings search keyword" })`direct messages`,
            "trusphere",
          ],
          open: openPage("Integrations"),
        },
        ...(input.hasTandemEnabled
          ? [
              {
                id: "tandem",
                icon: "cursorarrow.click",
                title: m(msg("Tandem")),
                terms: [
                  msg({ context: "settings search keyword" })`desktop control`,
                  msg({ context: "settings search keyword" })`cursor`,
                  msg({ context: "settings search keyword" })`cursor style`,
                  msg({ context: "settings search keyword" })`cursor color`,
                  msg({ context: "settings search keyword" })`voice`,
                  msg("Wait for finished sentences"),
                  msg("Real-time voice (experimental)"),
                  msg("Live session (experimental)"),
                  msg("Answers on screen"),
                  msg("Tandem memory"),
                  msg("What Tandem remembers"),
                  msg({ context: "settings search keyword" })`task ledger`,
                  msg({ context: "settings search keyword" })`reader card`,
                  msg("Routines and screen capture"),
                  msg("Click finder URL"),
                  msg("Click finder key"),
                  msg("Extended tools"),
                  msg("Actor model"),
                  msg("Planner model"),
                  msg({ context: "settings search keyword" })`pill`,
                ],
                open: openPage("Tandem"),
              },
            ]
          : []),
        {
          id: "home-widgets",
          icon: "square.grid.2x2",
          title: m(msg("Home Screen widgets")),
          terms: [msg({ context: "settings search keyword" })`widget`],
          open: openPage("HomeWidgets"),
        },
      ],
    },
    {
      title: m(msg("Code")),
      rows: [
        {
          id: "projects",
          icon: "folder",
          title: m(msg("Projects")),
          terms: [
            msg({ context: "settings search keyword" })`project`,
            msg({ context: "settings search keyword" })`overview`,
            msg({ context: "settings search keyword" })`checkouts`,
            msg({ context: "settings search keyword" })`delete project`,
            msg("Remove project"),
            msg({ context: "settings search keyword" })`pin`,
            msg({ context: "settings search keyword" })`archive`,
            msg("Archive project"),
            msg("Unarchive project"),
          ],
          open: openPage("Projects"),
        },
        {
          id: "source-control",
          icon: "arrow.triangle.branch",
          title: m(msg("Source control & issues")),
          disabled: noServer,
          terms: [
            msg("Source control providers"),
            "git",
            "jj jujutsu",
            msg("Version control"),
            msg("Accounts"),
            msg({ context: "settings search keyword" })`pull requests`,
            msg("Commits & pull requests"),
            msg("Conventional Commits"),
            msg("PR templates"),
            msg("Writing model"),
            msg("Review guides"),
            msg({ context: "settings search keyword" })`merge method`,
            msg({ context: "settings search keyword" })`agent credits`,
            msg({ context: "settings search keyword" })`default branch`,
            msg({ context: "settings search keyword" })`automatically pull`,
          ],
          open: serverPage("source-control"),
        },
        {
          id: "worktrees",
          icon: "square.on.square",
          title: m(msg("Worktrees")),
          disabled: noServer,
          terms: [
            msg("Worktree branch naming"),
            msg("Branch naming instructions"),
            msg({ context: "settings search keyword" })`worktree`,
            msg({ context: "settings search keyword" })`worktree cleanup`,
            msg({ context: "settings search keyword" })`delete worktrees`,
            msg("Worktree location"),
            msg({ context: "settings search keyword" })`branch naming`,
            msg({ context: "settings search keyword" })`branch prefix`,
            msg({ context: "settings search keyword" })`submodules`,
            msg({ context: "settings search keyword" })`start from remote`,
            msg({ context: "settings search keyword" })`fast worktree checkout`,
          ],
          open: serverPage("worktrees"),
        },
        {
          id: "diffs",
          icon: "file.diff",
          title: m(msg("Diffs")),
          terms: [
            msg({ context: "settings search keyword" })`diffs`,
            msg({ context: "settings search keyword" })`whitespace`,
            msg({ context: "settings search keyword" })`collapse files`,
            msg({ context: "settings search keyword" })`colorblind`,
            msg({ context: "settings search keyword" })`review`,
            msg("Diff colors"),
          ],
          open: openPage("Diffs"),
        },
      ],
    },
    {
      rows: [
        {
          id: "maintenance",
          icon: "arrow.clockwise",
          title: m(msg("Maintenance")),
          disabled: noServer,
          terms: [
            msg({ context: "settings search keyword" })`updates`,
            msg({ context: "settings search keyword" })`provider updates`,
            msg({ context: "settings search keyword" })`restart`,
            msg({ context: "settings search keyword" })`manage environments`,
            ...(input.hasAgentFeedback
              ? [msg({ context: "settings search keyword" })`agent feedback`]
              : []),
            ...(input.hasProblemReports
              ? [msg({ context: "settings search keyword" })`report a problem`]
              : []),
            msg({ context: "settings search keyword" })`keep awake`,
            msg({ context: "settings search keyword" })`memory monitor`,
            msg({ context: "settings search keyword" })`queue heavy runs`,
          ],
          open: serverPage("maintenance"),
        },
        {
          id: "labs",
          icon: "flask",
          title: m(msg("Labs")),
          terms: [
            msg({ context: "settings search keyword" })`beta`,
            msg({ context: "settings search keyword" })`linked environments`,
            msg({ context: "settings search keyword" })`background compaction`,
            ...(input.hiddenSettings ? [msg("Fold background updates")] : []),
            msg("Delete old tool calls"),
            "tandem",
            msg({ context: "settings search keyword" })`desktop control`,
          ],
          open: openPage("Labs"),
        },
        {
          id: "about",
          icon: "info.circle",
          title: m(msg("About")),
          terms: [
            msg({ context: "settings search keyword" })`version`,
            msg({ context: "settings search keyword" })`client storage`,
            msg({ context: "settings search keyword" })`cache`,
            msg({ context: "settings search keyword" })`diagnostics`,
            msg({ context: "settings search keyword" })`crash log`,
            msg({ context: "settings search keyword" })`connection traces`,
            msg({ context: "settings search keyword" })`legal`,
            msg({ context: "settings search keyword" })`privacy`,
            msg({ context: "settings search keyword" })`terms`,
            msg({ context: "settings search keyword" })`open source licenses`,
          ],
          open: openPage("About"),
        },
        {
          id: "archive",
          icon: "archivebox",
          title: m(msg("Archive")),
          terms: [
            msg({ context: "settings search keyword" })`archived`,
            msg({ context: "settings search keyword" })`restore`,
            msg({ context: "settings search keyword" })`unarchive`,
          ],
          open: openPage("Archive"),
        },
      ],
    },
  ];
}

export function SettingsScreen() {
  const theme = useTheme();
  const listBottomPadding = useListBottomPadding(24);
  const navigation = useNavigation<Navigation>();
  const splitRole = useSplitRole();
  const splitExpanded = useIsSplitExpanded();
  const posture = useIOSChromePosture();
  const inSidebar = splitRole === "sidebar" && splitExpanded;
  const showsBrandHeader = inSidebar || posture === "duo-folded";
  const selectedSplitDetail = useSelectedSplitDetail("SettingsTab");
  const selectedRowId = inSidebar ? selectedSettingsRowId(selectedSplitDetail) : null;
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
  const environmentMenu = useSettingsEnvironmentMenu();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const searchField = useSearchField();
  const search = (text: string) => {
    if (!isHiddenSettingsPhrase(text)) return setQuery(text);
    setQuery("");
    searchField.setText("");
    dismissKeyboard();
    void savePreferences({ hiddenSettingsUnlocked: true });
    openPage("Labs")(navigation, splitRole);
  };
  const overflowTabs = overflowNavigationTabs(
    preferences.navigationTabOrder,
    unavailableNavigationTabs(
      preferences.hiddenNavigationTabs,
      preferences.accessibleNavigationTabs,
    ),
  );
  const accountLabel = !accountLoaded
    ? m(msg("Checking"))
    : account === null
      ? m(msg("Sign in"))
      : (account.email ?? m(msg("Signed in")));
  const environmentCount = catalog.entries.size;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const hasTandemEnabled = [...presentations.values()].some(
    (presentation) =>
      presentation.connection.phase === "connected" && isTandemEnabled(presentation.serverConfig),
  );
  const { noServerTargets, hasAgentFeedback, hasProblemReports } = environmentMenu;
  const hiddenSettings = hiddenSettingsVisible(preferences);
  const allSections = useMemo(
    () =>
      settingsSections({
        overflowTabs,
        environmentCount,
        accountLabel,
        accountLoaded,
        noServerTargets,
        hasAgentFeedback,
        hasProblemReports,
        hasTandemEnabled,
        hiddenSettings,
        m,
      }),
    [
      overflowTabs,
      environmentCount,
      accountLabel,
      accountLoaded,
      noServerTargets,
      hasAgentFeedback,
      hasProblemReports,
      hasTandemEnabled,
      hiddenSettings,
      m,
    ],
  );
  const sections = useMemo(
    () => (query.trim() === "" ? allSections : filterSettingsSections(allSections, query, m)),
    [allSections, query, m],
  );

  const page = (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        title={showsBrandHeader ? { text: "T3 Code", brand: true } : { text: m(msg("Settings")) }}
        railCompose
        search={{
          placeholder: m(msg("Search settings")),
          onChange: search,
          field: searchField,
        }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <ScrollPage
        // The RN app's sidebar list sits tighter: plain sections, 16 apart, 20 from the edges.
        gap={inSidebar ? rem(1) : 28}
        paddingTop={inSidebar ? rem(1) : 8}
        paddingBottom={listBottomPadding}
        paddingHorizontal={inSidebar ? rem(1.25) : 16}
        background={inSidebar ? theme.drawer : theme.screen}
      >
        {sections.length === 0 ? (
          <Text
            key="empty"
            fontSize={15}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 4 }}
          >
            {m(msg`No settings match “${{ query: query.trim() }}”.`)}
          </Text>
        ) : (
          sections.map((section, index) => (
            <GroupedSection
              key={section.title ?? `untitled-${index}`}
              {...(section.title === undefined ? {} : { title: section.title })}
            >
              {section.rows.map((row) => {
                const open = row.open;
                if (open === undefined) {
                  return (
                    <GroupedRow
                      key={row.id}
                      icon={row.icon}
                      iconColor={theme.tertiary}
                      title={row.title}
                      tint={theme.tertiary}
                      detail={m(NOT_AVAILABLE_YET)}
                    />
                  );
                }
                const disabled = row.disabled === true;
                return (
                  <GroupedRow
                    key={row.id}
                    icon={row.icon}
                    title={row.title}
                    selected={selectedRowId === row.id}
                    {...(disabled ? { tint: theme.tertiary, iconColor: theme.tertiary } : {})}
                    {...(row.detail === undefined ? {} : { detail: row.detail })}
                    chevron
                    {...(disabled ? {} : { onPress: () => open(navigation, splitRole) })}
                  />
                );
              })}
            </GroupedSection>
          ))
        )}
      </ScrollPage>
    </View>
  );
  return inSidebar ? <SidebarList>{page}</SidebarList> : page;
}
