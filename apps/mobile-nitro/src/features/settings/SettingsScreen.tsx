import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import { useMessages, type MessageResolver } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { NOT_AVAILABLE_YET } from "./controls.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { filterSettingsSections } from "./settingsSearch.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

interface SettingsListRow {
  readonly id: string;
  readonly icon: string;
  readonly title: string;
  readonly terms?: ReadonlyArray<string>;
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

/** apps/mobile's settings list, in its groups. Terms mirror its settings search keywords. */
function settingsSections(input: {
  readonly environmentCount: number;
  readonly accountLabel: string;
  readonly accountLoaded: boolean;
  readonly noServerTargets: boolean;
  readonly m: MessageResolver;
}): ReadonlyArray<SettingsListSection> {
  const m = input.m;
  const noServer = input.noServerTargets;
  return [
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
            msg("sign in", { $context: "settings search keyword" }),
            msg("sign out", { $context: "settings search keyword" }),
            msg("login", { $context: "settings search keyword" }),
            "clerk",
            msg("connect", { $context: "settings search keyword" }),
          ],
          open: () => openAccount(),
        },
        {
          id: "environments",
          icon: "desktopcomputer",
          title: m(msg("Environments")),
          detail: String(input.environmentCount),
          terms: [
            msg("servers", { $context: "settings search keyword" }),
            msg("connections", { $context: "settings search keyword" }),
            msg("pair", { $context: "settings search keyword" }),
            msg("add environment", { $context: "settings search keyword" }),
            msg("remote", { $context: "settings search keyword" }),
            "tailscale",
          ],
          open: (navigation) => navigation.push("Environments", undefined),
        },
        {
          id: "notifications",
          icon: "bell.badge",
          title: m(msg("Notifications")),
          terms: [
            msg("push", { $context: "settings search keyword" }),
            msg("alerts", { $context: "settings search keyword" }),
            msg("live activity", { $context: "settings search keyword" }),
            msg("agent activity", { $context: "settings search keyword" }),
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
            msg("language", { $context: "settings search keyword" }),
            msg("locale", { $context: "settings search keyword" }),
            msg("project grouping", { $context: "settings search keyword" }),
            msg("group projects", { $context: "settings search keyword" }),
            msg("organization", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("General", undefined),
        },
        {
          id: "appearance",
          icon: "paintbrush",
          title: m(msg("Appearance")),
          terms: [
            msg("theme", { $context: "settings search keyword" }),
            msg("dark mode", { $context: "settings search keyword" }),
            msg("light mode", { $context: "settings search keyword" }),
            msg("colors", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("Appearance", undefined),
        },
        {
          id: "chat",
          icon: "bubble.left.and.bubble.right",
          title: m(msg("Chat")),
          terms: [
            msg("follow-ups", { $context: "settings search keyword" }),
            msg("queue", { $context: "settings search keyword" }),
            msg("steer", { $context: "settings search keyword" }),
            msg("while the agent is running", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("Chat", undefined),
        },
        {
          id: "keyboard",
          icon: "keyboard",
          title: m(msg("Keyboard")),
          terms: [
            msg("return key", { $context: "settings search keyword" }),
            msg("send message", { $context: "settings search keyword" }),
            msg("new line", { $context: "settings search keyword" }),
            msg("hardware keyboard", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("Keyboard", undefined),
        },
        {
          id: "voice",
          icon: "mic",
          title: m(msg("Voice")),
          terms: [
            msg("microphone", { $context: "settings search keyword" }),
            msg("dictation", { $context: "settings search keyword" }),
            msg("transcription", { $context: "settings search keyword" }),
            msg("transcription model", { $context: "settings search keyword" }),
            msg("on-device", { $context: "settings search keyword" }),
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
            msg("provider accounts", { $context: "settings search keyword" }),
            "codex",
            "claude",
            "cursor",
            "opencode",
            msg("sign in", { $context: "settings search keyword" }),
            msg("auth", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("Providers", undefined),
        },
        {
          id: "threads",
          icon: "text.bubble",
          title: m(msg("Threads")),
          disabled: noServer,
          terms: [
            msg("new threads", { $context: "settings search keyword" }),
            msg("default workspace", { $context: "settings search keyword" }),
            msg("default permissions", { $context: "settings search keyword" }),
            msg("response streaming", { $context: "settings search keyword" }),
            msg("browser access", { $context: "settings search keyword" }),
            msg("auto-settle", { $context: "settings search keyword" }),
          ],
          open: serverPage("threads"),
        },
        {
          id: "scheduled-tasks",
          icon: "clock",
          title: m(msg("Scheduled tasks")),
          terms: [
            msg("automations", { $context: "settings search keyword" }),
            msg("schedule", { $context: "settings search keyword" }),
            "cron",
            msg("recurring", { $context: "settings search keyword" }),
            msg("webhook", { $context: "settings search keyword" }),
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
            msg("project", { $context: "settings search keyword" }),
            msg("overview", { $context: "settings search keyword" }),
            msg("checkouts", { $context: "settings search keyword" }),
            msg("delete project", { $context: "settings search keyword" }),
            msg("pin", { $context: "settings search keyword" }),
            msg("archive", { $context: "settings search keyword" }),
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
            msg("pull requests", { $context: "settings search keyword" }),
            msg("agent credits", { $context: "settings search keyword" }),
            msg("default branch", { $context: "settings search keyword" }),
            msg("automatically pull", { $context: "settings search keyword" }),
          ],
          open: serverPage("source-control"),
        },
        {
          id: "worktrees",
          icon: "square.on.square",
          title: m(msg("Worktrees")),
          disabled: noServer,
          terms: [
            msg("worktree", { $context: "settings search keyword" }),
            msg("branch naming", { $context: "settings search keyword" }),
            msg("branch prefix", { $context: "settings search keyword" }),
            msg("submodules", { $context: "settings search keyword" }),
            msg("start from remote", { $context: "settings search keyword" }),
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
            msg("updates", { $context: "settings search keyword" }),
            msg("provider updates", { $context: "settings search keyword" }),
            msg("restart", { $context: "settings search keyword" }),
            msg("manage environments", { $context: "settings search keyword" }),
            msg("keep awake", { $context: "settings search keyword" }),
          ],
          open: serverPage("maintenance"),
        },
        {
          id: "labs",
          icon: "flask",
          title: m(msg("Labs")),
          terms: [
            msg("beta", { $context: "settings search keyword" }),
            msg("linked environments", { $context: "settings search keyword" }),
            msg("fast worktree checkout", { $context: "settings search keyword" }),
            msg("agent feedback", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("Labs", undefined),
        },
        {
          id: "about",
          icon: "info.circle",
          title: m(msg("About")),
          terms: [
            msg("version", { $context: "settings search keyword" }),
            msg("client storage", { $context: "settings search keyword" }),
            msg("cache", { $context: "settings search keyword" }),
            msg("legal", { $context: "settings search keyword" }),
            msg("privacy", { $context: "settings search keyword" }),
            msg("terms", { $context: "settings search keyword" }),
            msg("open source licenses", { $context: "settings search keyword" }),
          ],
          open: (navigation) => navigation.push("About", undefined),
        },
        {
          id: "archive",
          icon: "archivebox",
          title: m(msg("Archive")),
          terms: [
            msg("archived", { $context: "settings search keyword" }),
            msg("restore", { $context: "settings search keyword" }),
            msg("unarchive", { $context: "settings search keyword" }),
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
  const environmentMenu = useSettingsEnvironmentMenu();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const sections = filterSettingsSections(
    settingsSections({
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
              {m(msg("No settings match “{query}”.", { query: query.trim() }))}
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
