import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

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
}): ReadonlyArray<SettingsListSection> {
  const noServer = input.noServerTargets;
  return [
    {
      title: "Connections",
      rows: [
        {
          id: "account",
          icon: "person.crop.circle",
          title: "T3 Account",
          detail: input.accountLabel,
          disabled: !input.accountLoaded,
          terms: ["sign in", "sign out", "login", "clerk", "connect"],
          open: () => openAccount(),
        },
        {
          id: "environments",
          icon: "desktopcomputer",
          title: "Environments",
          detail: String(input.environmentCount),
          terms: ["servers", "connections", "pair", "add environment", "remote", "tailscale"],
          open: (navigation) => navigation.push("Environments", undefined),
        },
        {
          id: "notifications",
          icon: "bell.badge",
          title: "Notifications",
          terms: ["push", "alerts", "live activity", "agent activity"],
          open: (navigation) => navigation.push("Notifications", undefined),
        },
      ],
    },
    {
      rows: [
        {
          id: "general",
          icon: "gearshape",
          title: "General",
          terms: ["language", "locale", "project grouping", "group projects", "organization"],
          open: (navigation) => navigation.push("General", undefined),
        },
        {
          id: "appearance",
          icon: "paintbrush",
          title: "Appearance",
          terms: ["theme", "dark mode", "light mode", "colors"],
          open: (navigation) => navigation.push("Appearance", undefined),
        },
        {
          id: "chat",
          icon: "bubble.left.and.bubble.right",
          title: "Chat",
          terms: ["follow-ups", "queue", "steer", "while the agent is running"],
          open: (navigation) => navigation.push("Chat", undefined),
        },
        {
          id: "keyboard",
          icon: "keyboard",
          title: "Keyboard",
          terms: ["return key", "send message", "new line", "hardware keyboard"],
          open: (navigation) => navigation.push("Keyboard", undefined),
        },
        {
          id: "voice",
          icon: "mic",
          title: "Voice",
          terms: ["microphone", "dictation", "transcription", "transcription model", "on-device"],
          open: (navigation) => navigation.push("Voice", undefined),
        },
      ],
    },
    {
      title: "Agents",
      rows: [
        {
          id: "providers",
          icon: "person.crop.circle",
          title: "Providers",
          disabled: noServer,
          terms: ["provider accounts", "codex", "claude", "cursor", "opencode", "sign in", "auth"],
          open: (navigation) => navigation.push("Providers", undefined),
        },
        {
          id: "threads",
          icon: "text.bubble",
          title: "Threads",
          disabled: noServer,
          terms: [
            "new threads",
            "default workspace",
            "default permissions",
            "response streaming",
            "browser access",
            "auto-settle",
          ],
          open: serverPage("threads"),
        },
        {
          id: "scheduled-tasks",
          icon: "clock",
          title: "Scheduled tasks",
          terms: ["automations", "schedule", "cron", "recurring", "webhook"],
          open: (navigation) => navigation.push("ScheduledTasks", undefined),
        },
      ],
    },
    {
      title: "Code",
      rows: [
        {
          id: "projects",
          icon: "folder",
          title: "Projects",
          terms: ["project", "overview", "checkouts", "delete project", "pin", "archive"],
          open: (navigation) => navigation.push("Projects", undefined),
        },
        {
          id: "source-control",
          icon: "arrow.triangle.branch",
          title: "Source control & issues",
          disabled: noServer,
          terms: ["git", "pull requests", "agent credits", "default branch", "automatically pull"],
          open: serverPage("source-control"),
        },
        {
          id: "worktrees",
          icon: "square.on.square",
          title: "Worktrees",
          disabled: noServer,
          terms: ["worktree", "branch naming", "branch prefix", "submodules", "start from remote"],
          open: serverPage("worktrees"),
        },
      ],
    },
    {
      rows: [
        {
          id: "maintenance",
          icon: "arrow.clockwise",
          title: "Maintenance",
          disabled: noServer,
          terms: ["updates", "provider updates", "restart", "manage environments", "keep awake"],
          open: serverPage("maintenance"),
        },
        {
          id: "labs",
          icon: "flask",
          title: "Labs",
          terms: ["beta", "linked environments", "fast worktree checkout", "agent feedback"],
          open: (navigation) => navigation.push("Labs", undefined),
        },
        {
          id: "about",
          icon: "info.circle",
          title: "About",
          terms: [
            "version",
            "client storage",
            "cache",
            "legal",
            "privacy",
            "terms",
            "open source licenses",
          ],
          open: (navigation) => navigation.push("About", undefined),
        },
        {
          id: "archive",
          icon: "archivebox",
          title: "Archive",
          terms: ["archived", "restore", "unarchive"],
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
  const [query, setQuery] = useState("");
  const sections = filterSettingsSections(
    settingsSections({
      environmentCount: catalog.entries.size,
      accountLabel: !accountLoaded
        ? "Checking…"
        : account === null
          ? "Sign in"
          : (account.email ?? "Signed in"),
      accountLoaded,
      noServerTargets: environmentMenu.noServerTargets,
    }),
    query,
  );

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        title={{ text: "Settings" }}
        search={{ placeholder: "Search settings", onChange: setQuery }}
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
              {`No settings match “${query.trim()}”.`}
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
                        detail={NOT_AVAILABLE_YET}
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
