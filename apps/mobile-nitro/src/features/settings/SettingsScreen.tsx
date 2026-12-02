import { useAtomValue } from "@effect/atom-react";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages, type MessageResolver } from "../../i18n/messages.ts";
import {
  NAVIGATION_TAB_SETTINGS_LABELS,
  overflowNavigationTabs,
  type NavigationTab,
} from "../../navigation/navigationTabs.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { NOT_AVAILABLE_YET } from "./controls.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { NAVIGATION_TAB_ICONS } from "./NavigationTabsScreen.tsx";
import { filterSettingsSections } from "./settingsSearch.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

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
  readonly open?: (navigation: Navigation) => void;
}

interface SettingsListSection {
  readonly title?: string;
  readonly rows: ReadonlyArray<SettingsListRow>;
}

const serverPage = (page: SettingsRoutes["ServerSettings"]["page"]) => (navigation: Navigation) =>
  navigation.push("ServerSettings", { page });

const OVERFLOW_ROUTE: Readonly<
  Record<
    NavigationTab,
    "OverflowChats" | "OverflowPullRequests" | "OverflowIssues" | "OverflowUsage"
  >
> = {
  threads: "OverflowChats",
  pullRequests: "OverflowPullRequests",
  issues: "OverflowIssues",
  usage: "OverflowUsage",
};

/** apps/mobile's settings list, in its groups. Terms mirror its settings search keywords. */
function settingsSections(input: {
  readonly overflowTabs: ReadonlyArray<NavigationTab>;
  readonly environmentCount: number;
  readonly accountLabel: string;
  readonly accountLoaded: boolean;
  readonly noServerTargets: boolean;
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
              open: (navigation) => navigation.push(OVERFLOW_ROUTE[tab], undefined),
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
          open: (navigation) => navigation.push("Environments", undefined),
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
          open: (navigation) => navigation.push("Notifications", undefined),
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
            msg({ context: "settings search keyword" })`project grouping`,
            msg({ context: "settings search keyword" })`group projects`,
            msg({ context: "settings search keyword" })`organization`,
            msg({ context: "settings search keyword" })`working section`,
            msg({ context: "settings search keyword" })`use last project`,
            msg({ context: "settings search keyword" })`new threads`,
          ],
          open: (navigation) => navigation.push("General", undefined),
        },
        {
          id: "appearance",
          icon: "paintbrush",
          title: m(msg("Appearance")),
          terms: [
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
          open: (navigation) => navigation.push("Appearance", undefined),
        },
        {
          id: "thread-rows",
          icon: "text.alignleft",
          title: m(msg("Thread rows")),
          terms: [
            msg({ context: "settings search keyword" })`thread list`,
            msg({ context: "settings search keyword" })`row layout`,
            msg({ context: "settings search keyword" })`row height`,
            msg({ context: "settings search keyword" })`density`,
            msg({ context: "settings search keyword" })`spacer`,
          ],
          open: (navigation) => navigation.push("ThreadRows", undefined),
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
          open: (navigation) => navigation.push("NavigationTabs", undefined),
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
          ],
          open: (navigation) => navigation.push("Chat", undefined),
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
          open: (navigation) => navigation.push("Keyboard", undefined),
        },
        {
          id: "voice",
          icon: "mic",
          title: m(msg("Voice")),
          terms: [
            msg({ context: "settings search keyword" })`microphone`,
            msg({ context: "settings search keyword" })`dictation`,
            msg({ context: "settings search keyword" })`transcription`,
            msg({ context: "settings search keyword" })`transcription model`,
            msg({ context: "settings search keyword" })`on-device`,
          ],
          open: (navigation) => navigation.push("Voice", undefined),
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
            msg({ context: "settings search keyword" })`provider accounts`,
            "codex",
            "claude",
            "cursor",
            "opencode",
            msg({ context: "settings search keyword" })`sign in`,
            msg({ context: "settings search keyword" })`auth`,
          ],
          open: (navigation) => navigation.push("Providers", undefined),
        },
        {
          id: "threads",
          icon: "text.bubble",
          title: m(msg("Threads")),
          disabled: noServer,
          terms: [
            msg({ context: "settings search keyword" })`new threads`,
            msg({ context: "settings search keyword" })`default workspace`,
            msg({ context: "settings search keyword" })`default permissions`,
            msg({ context: "settings search keyword" })`response streaming`,
            msg({ context: "settings search keyword" })`browser access`,
            msg({ context: "settings search keyword" })`auto-settle`,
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
          open: (navigation) => navigation.push("ScheduledTasks", undefined),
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
            msg({ context: "settings search keyword" })`pin`,
            msg({ context: "settings search keyword" })`archive`,
          ],
          open: (navigation) => navigation.push("Projects", undefined),
        },
        {
          id: "source-control",
          icon: "arrow.triangle.branch",
          title: m(msg("Source control & issues")),
          disabled: noServer,
          terms: [
            "git",
            msg({ context: "settings search keyword" })`pull requests`,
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
            msg({ context: "settings search keyword" })`worktree`,
            msg({ context: "settings search keyword" })`branch naming`,
            msg({ context: "settings search keyword" })`branch prefix`,
            msg({ context: "settings search keyword" })`submodules`,
            msg({ context: "settings search keyword" })`start from remote`,
          ],
          open: serverPage("worktrees"),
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
            msg({ context: "settings search keyword" })`keep awake`,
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
            msg({ context: "settings search keyword" })`fast worktree checkout`,
            msg({ context: "settings search keyword" })`agent feedback`,
          ],
          open: (navigation) => navigation.push("Labs", undefined),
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
          open: (navigation) => navigation.push("About", undefined),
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
          open: (navigation) => navigation.push("Archive", undefined),
        },
      ],
    },
  ];
}

export function SettingsScreen() {
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
  const environmentMenu = useSettingsEnvironmentMenu();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const overflowTabs = overflowNavigationTabs(
    preferences.navigationTabOrder,
    preferences.hiddenNavigationTabs,
  );
  const sections = filterSettingsSections(
    settingsSections({
      overflowTabs,
      environmentCount: catalog.entries.size,
      accountLabel: !accountLoaded
        ? m(msg("Checking"))
        : account === null
          ? m(msg("Sign in"))
          : (account.email ?? m(msg("Signed in"))),
      accountLoaded,
      noServerTargets: environmentMenu.noServerTargets,
      m,
    }),
    query,
    m,
  );

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        title={{ text: m(msg("Settings")) }}
        search={{ placeholder: m(msg("Search settings")), onChange: setQuery }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <ScrollPage gap={28} paddingTop={8} paddingBottom={24} background={theme.screen}>
        {sections.length === 0 ? (
          <View key="empty" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <Text
              fontSize={15}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ paddingLeft: 4 }}
            >
              {m(msg`No settings match “${{ query: query.trim() }}”.`)}
            </Text>
          </View>
        ) : (
          sections.map((section, index) => (
            <View
              key={section.title ?? `untitled-${index}`}
              layout={{ paddingLeft: 16, paddingRight: 16 }}
            >
              <GroupedSection {...(section.title === undefined ? {} : { title: section.title })}>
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
                      {...(disabled ? { tint: theme.tertiary, iconColor: theme.tertiary } : {})}
                      {...(row.detail === undefined ? {} : { detail: row.detail })}
                      chevron
                      {...(disabled ? {} : { onPress: () => open(navigation) })}
                    />
                  );
                })}
              </GroupedSection>
            </View>
          ))
        )}
      </ScrollPage>
    </View>
  );
}
