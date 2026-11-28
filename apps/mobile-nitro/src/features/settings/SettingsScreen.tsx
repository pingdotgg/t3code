import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { GroupedRow, GroupedSection, LargeTitle } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { NOT_IN_TRIAL } from "./controls.tsx";
import { filterSettingsSections } from "./settingsSearch.ts";

type Navigation = StackNavigationProp<SettingsRoutes>;

interface SettingsListRow {
  readonly id: string;
  readonly icon: string;
  readonly title: string;
  readonly terms?: ReadonlyArray<string>;
  readonly detail?: string;
  /** Unset for a page that needs native work the trial does not have yet. */
  readonly open?: (navigation: Navigation) => void;
}

interface SettingsListSection {
  readonly title?: string;
  readonly rows: ReadonlyArray<SettingsListRow>;
}

const serverPage = (page: SettingsRoutes["ServerSettings"]["page"]) => (navigation: Navigation) =>
  navigation.push("ServerSettings", { page });

/** The RN app's settings list, in its groups. Terms mirror its settings search keywords. */
function settingsSections(input: {
  readonly environmentCount: number;
  readonly accountLabel: string;
}): ReadonlyArray<SettingsListSection> {
  return [
    {
      title: "Connections",
      rows: [
        {
          id: "connect",
          icon: "person.crop.circle",
          title: "T3 Connect",
          detail: input.accountLabel,
          terms: ["account", "sign in", "sign out", "login", "clerk", "connect"],
          open: (navigation) => navigation.push("Connect", undefined),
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
          terms: ["provider accounts", "codex", "claude", "cursor", "opencode", "sign in", "auth"],
          open: (navigation) => navigation.push("Providers", undefined),
        },
        {
          id: "threads",
          icon: "text.bubble",
          title: "Threads",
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
          terms: ["git", "pull requests", "agent credits", "default branch", "automatically pull"],
          open: serverPage("source-control"),
        },
        {
          id: "worktrees",
          icon: "square.on.square",
          title: "Worktrees",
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
          terms: ["updates", "provider updates", "restart", "manage environments", "keep awake"],
          open: serverPage("maintenance"),
        },
        {
          id: "labs",
          icon: "flask",
          title: "Labs",
          terms: ["beta", "linked environments"],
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
  const [query, setQuery] = useState("");
  const sections = filterSettingsSections(
    settingsSections({
      environmentCount: catalog.entries.size,
      accountLabel: account === null ? "Signed out" : (account.email ?? "Signed in"),
    }),
    query,
  );

  return (
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent layout={{ paddingBottom: 24, gap: 28 }}>
        <View layout={{ gap: 4 }}>
          <LargeTitle title="Settings" topInset={0} />
          <View
            style={{ background: theme.groupedCard, cornerRadius: 18 }}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              marginLeft: 16,
              marginRight: 16,
              paddingLeft: 14,
              paddingRight: 14,
            }}
          >
            <Icon name="magnifyingglass" size={16} color={theme.secondary} />
            <TextInput
              defaultValue=""
              placeholder="Search settings"
              onTextChanged={(change) => setQuery(change.text)}
              layout={{ flex: 1, height: 40 }}
            />
          </View>
        </View>
        <View layout={{ paddingLeft: 16, paddingRight: 16, gap: 28 }}>
          {sections.length === 0 ? (
            <Text
              fontSize={15}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ paddingLeft: 4 }}
            >
              {`No settings match “${query.trim()}”.`}
            </Text>
          ) : (
            sections.map((section, index) => (
              <GroupedSection
                key={section.title ?? `untitled-${index}`}
                {...(section.title === undefined ? {} : { title: section.title })}
              >
                {section.rows.map((row) => {
                  const open = row.open;
                  return open === undefined ? (
                    <GroupedRow
                      key={row.id}
                      icon={row.icon}
                      iconColor={theme.tertiary}
                      title={row.title}
                      tint={theme.tertiary}
                      detail={NOT_IN_TRIAL}
                    />
                  ) : (
                    <GroupedRow
                      key={row.id}
                      icon={row.icon}
                      title={row.title}
                      {...(row.detail === undefined ? {} : { detail: row.detail })}
                      chevron
                      onPress={() => open(navigation)}
                    />
                  );
                })}
              </GroupedSection>
            ))
          )}
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}
