import { languageSearchTerms } from "@t3tools/client-runtime/locales";
import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import { mSource, msg, type Msg } from "gt-react-native";

import { SUPPORTED_LOCALES } from "../../i18n/locales";
import type { MessageResolver } from "../../i18n/messages";

import type { SettingsPageTarget } from "./components/settings-page-targets";

/** What each page holds besides its row's label, so search finds a setting by its own name. */
const SETTINGS_SEARCH_TERMS = {
  account: [
    msg({ context: "settings search keyword" })`sign in`,
    msg({ context: "settings search keyword" })`sign out`,
    msg({ context: "settings search keyword" })`login`,
    "clerk",
    msg({ context: "settings search keyword" })`connect`,
  ],
  SettingsEnvironments: [
    msg({ context: "settings search keyword" })`servers`,
    msg({ context: "settings search keyword" })`connections`,
    msg({ context: "settings search keyword" })`pair`,
    msg({ context: "settings search keyword" })`add environment`,
    msg({ context: "settings search keyword" })`remote`,
    msg({ context: "settings search keyword" })`linked environments`,
    msg({ context: "settings search keyword" })`link machine`,
    "tailscale",
  ],
  SettingsAccess: [
    msg({ context: "settings search keyword" })`pair`,
    msg({ context: "settings search keyword" })`pairing link`,
    msg({ context: "settings search keyword" })`QR code`,
    msg({ context: "settings search keyword" })`authorized clients`,
    msg({ context: "settings search keyword" })`devices`,
    msg({ context: "settings search keyword" })`revoke`,
    msg({ context: "settings search keyword" })`permissions`,
  ],
  SettingsNotifications: [
    msg({ context: "settings search keyword" })`push`,
    msg({ context: "settings search keyword" })`alerts`,
    msg({ context: "settings search keyword" })`live activity`,
    msg({ context: "settings search keyword" })`agent activity`,
  ],
  SettingsAppearance: [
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
    msg({ context: "settings search keyword" })`font size`,
    msg({ context: "settings search keyword" })`text size`,
    msg({ context: "settings search keyword" })`code`,
    msg({ context: "settings search keyword" })`diffs`,
    msg({ context: "settings search keyword" })`terminal`,
    msg({ context: "settings search keyword" })`word break`,
    msg({ context: "settings search keyword" })`math`,
    msg({ context: "settings search keyword" })`tool calls in chat`,
    msg({ context: "settings search keyword" })`hide tool calls`,
    msg({ context: "settings search keyword" })`commands edits searches`,
    msg({ context: "settings search keyword" })`work log`,
    msg({ context: "settings search keyword" })`zen`,
    msg({ context: "settings search keyword" })`final answers only`,
  ],
  SettingsThreadRows: [
    msg("Swipe actions"),
    msg("Full swipe"),
    msg({ context: "settings search keyword" })`thread list`,
    msg({ context: "settings search keyword" })`customize`,
    msg({ context: "settings search keyword" })`layout`,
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
  ],
  SettingsNavigation: [
    msg({ context: "settings search keyword" })`tabs`,
    msg({ context: "settings search keyword" })`tab order`,
    msg({ context: "settings search keyword" })`reorder`,
    msg({ context: "settings search keyword" })`hide tabs`,
  ],
  SettingsKeyboard: [
    msg({ context: "settings search keyword" })`return key`,
    msg({ context: "settings search keyword" })`send message`,
    msg({ context: "settings search keyword" })`new line`,
    msg({ context: "settings search keyword" })`hardware keyboard`,
  ],
  SettingsVoice: [
    msg("Model memory"),
    msg("Unload now"),
    msg("Raw audio"),
    msg({ context: "settings search keyword" })`microphone`,
    msg({ context: "settings search keyword" })`dictation`,
    msg({ context: "settings search keyword" })`transcription`,
    msg({ context: "settings search keyword" })`transcribe on`,
    msg({ context: "settings search keyword" })`transcription model`,
    msg({ context: "settings search keyword" })`this device`,
    msg({ context: "settings search keyword" })`environment`,
    msg({ context: "settings search keyword" })`on-device`,
    msg({ context: "settings search keyword" })`audio input`,
    msg({ context: "settings search keyword" })`preferred microphone`,
    msg({ context: "settings search keyword" })`microphone order`,
    msg({ context: "settings search keyword" })`bluetooth`,
    msg({ context: "settings search keyword" })`read aloud`,
    msg({ context: "settings search keyword" })`text to speech`,
    msg({ context: "settings search keyword" })`speech provider`,
    msg("Read aloud"),
    msg("Speech provider"),
    msg({ context: "text-to-speech model setting" })`Model`,
    msg({ context: "the speaker voice used to read text aloud" })`Voice`,
    msg("Speed"),
    msg("Background playback"),
    msg("Skip code blocks"),
    msg("Play preview"),
    msg("Stop preview"),
    msg("Local model"),
    msg("Word timing"),
    msg("Speech API key"),
  ],
  SettingsTools: [
    msg("Found in your agents"),
    "mcp",
    msg({ context: "settings search keyword" })`MCP servers`,
    msg({ context: "settings search keyword" })`sign in`,
    msg({ context: "settings search keyword" })`sign out`,
    "oauth",
    msg({ context: "settings search keyword" })`gateway`,
    msg({ context: "settings search keyword" })`connector`,
  ],
  SettingsScheduledTasks: [
    msg({ context: "settings search keyword" })`automations`,
    msg({ context: "settings search keyword" })`schedule`,
    "cron",
    msg({ context: "settings search keyword" })`recurring`,
    msg({ context: "settings search keyword" })`webhook`,
  ],
  SettingsProjectOverview: [
    msg({ context: "settings search keyword" })`project`,
    msg({ context: "settings search keyword" })`overview`,
    msg({ context: "settings search keyword" })`checkouts`,
    msg({ context: "settings search keyword" })`delete project`,
    msg({ context: "settings search keyword" })`pin`,
    msg({ context: "settings search keyword" })`pinned projects`,
    msg("Archive project"),
  ],
  SettingsOrganization: [
    msg({ context: "settings search keyword" })`language`,
    msg({ context: "settings search keyword" })`locale`,
    msg({ context: "settings search keyword" })`translation`,
    msg({ context: "settings search keyword" })`english`,
    ...languageSearchTerms(SUPPORTED_LOCALES),
    msg({ context: "settings search keyword" })`project grouping`,
    msg({ context: "settings search keyword" })`group projects`,
    msg({ context: "settings search keyword" })`organization`,
    msg({ context: "settings search keyword" })`sidebar`,
    msg({ context: "settings search keyword" })`working section`,
    msg({ context: "settings search keyword" })`new threads`,
    msg({ context: "settings search keyword" })`last project`,
  ],
  SettingsThreads: [
    msg("Auto-settle"),
    msg({ context: "settings search keyword" })`new threads`,
    msg({ context: "settings search keyword" })`default workspace`,
    msg({ context: "settings search keyword" })`default permissions`,
    msg({ context: "settings search keyword" })`access`,
    msg({ context: "settings search keyword" })`response streaming`,
    msg({ context: "settings search keyword" })`preview browser`,
    msg("Agent browser access"),
    msg({ context: "settings search keyword" })`browser access`,
    msg({ context: "settings search keyword" })`suggest next prompt`,
    msg({ context: "settings search keyword" })`tab complete`,
    msg({ context: "settings search keyword" })`autocomplete`,
    msg({ context: "settings search keyword" })`auto-settle`,
    msg({ context: "settings search keyword" })`settle`,
    msg({ context: "settings search keyword" })`snooze`,
    msg({ context: "settings search keyword" })`usage limits`,
    msg({ context: "settings search keyword" })`auto-resume`,
    msg({ context: "settings search keyword" })`thread behavior`,
  ],
  SettingsFollowUp: [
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
  SettingsArchive: [
    msg({ context: "settings search keyword" })`archive`,
    msg({ context: "settings search keyword" })`archived`,
    msg({ context: "settings search keyword" })`restore`,
    msg({ context: "settings search keyword" })`unarchive`,
  ],
  SettingsProviderAccounts: [
    msg("Show in Usage"),
    msg("Native sessions"),
    msg("Automatic updates"),
    msg("Status checks"),
    msg("Compact idle threads"),
    msg({ context: "settings field, the program a provider runs" })`Command`,
    msg("Display name"),
    msg("Config folder"),
    msg("Account folder"),
    msg("Name"),
    msg({ context: "settings search keyword" })`provider accounts`,
    "codex",
    "claude",
    "cursor",
    "opencode",
    "copilot",
    msg({ context: "settings search keyword" })`sign in`,
    msg({ context: "settings search keyword" })`login`,
    msg({ context: "settings search keyword" })`auth`,
    msg({ context: "settings search keyword" })`environment variables`,
    msg({ context: "settings search keyword" })`API key`,
    msg({ context: "settings search keyword" })`binary path`,
    msg({ context: "settings search keyword" })`models`,
  ],
  SettingsProfileRules: [
    msg({ context: "settings search keyword" })`placement profile`,
    msg({ context: "settings search keyword" })`usage limits`,
    msg({ context: "settings search keyword" })`account minimum`,
    msg({ context: "settings search keyword" })`weekly limit`,
    msg({ context: "settings search keyword" })`banked reset`,
  ],
  SettingsEnvironmentSourceControl: [
    msg("Source control providers"),
    "git",
    msg({ context: "settings search keyword" })`pull requests`,
    msg({ context: "settings search keyword" })`co-authors`,
    msg({ context: "settings search keyword" })`agent credits`,
    msg({ context: "settings search keyword" })`default branch`,
    msg({ context: "settings search keyword" })`automatically pull`,
    msg({ context: "settings search keyword" })`clone into host folders`,
    "ghq",
  ],
  SettingsWorktrees: [
    msg("Worktree branch naming"),
    msg("Branch naming instructions"),
    msg({ context: "settings search keyword" })`worktree`,
    msg({ context: "settings search keyword" })`branch naming`,
    msg({ context: "settings search keyword" })`branch prefix`,
    msg({ context: "settings search keyword" })`submodules`,
    msg({ context: "settings search keyword" })`start from remote`,
  ],
  SettingsLabs: [
    msg({ context: "settings search keyword" })`beta`,
    msg({ context: "settings search keyword" })`boring sidebar`,
    msg({ context: "settings search keyword" })`group by project`,
    msg({ context: "settings search keyword" })`project folders`,
    msg({ context: "settings search keyword" })`fast worktree checkout`,
    msg({ context: "settings search keyword" })`clone cache`,
    msg({ context: "settings search keyword" })`background compaction`,
    msg("Fold background updates"),
    msg("Delete old tool calls"),
  ],
  SettingsEnvironmentMaintenance: [
    msg({ context: "settings search keyword" })`updates`,
    msg({ context: "settings search keyword" })`provider updates`,
    msg({ context: "settings search keyword" })`restart`,
    msg({ context: "settings search keyword" })`manage environments`,
  ],
  SettingsAbout: [
    msg({ context: "settings search keyword" })`version`,
    msg({ context: "settings search keyword" })`diagnostics`,
    msg({ context: "settings search keyword" })`client storage`,
    msg({ context: "settings search keyword" })`cache`,
    msg({ context: "settings search keyword" })`legal`,
    msg({ context: "settings search keyword" })`privacy`,
    msg({ context: "settings search keyword" })`terms`,
    msg({ context: "settings search keyword" })`open source licenses`,
  ],
} satisfies Partial<Record<SettingsPageTarget | "account", readonly (string | Msg)[]>>;
const termsById: ReadonlyMap<string, readonly (string | Msg)[]> = new Map(
  Object.entries(SETTINGS_SEARCH_TERMS),
);

export interface SettingsSearchRow {
  readonly id: string;
  readonly label: string;
  readonly terms?: readonly (string | Msg)[];
}

export interface SettingsSearchSection<Row extends SettingsSearchRow> {
  readonly title?: string;
  readonly rows: readonly Row[];
}

/**
 * Keeps the rows whose label, section, or page contents match `query`, in list order, and drops
 * sections left empty. Matching is the command palette's, so both searches agree.
 */
export function filterSettingsSections<
  Row extends SettingsSearchRow,
  Section extends SettingsSearchSection<Row>,
>(sections: readonly Section[], query: string, resolve: MessageResolver = mSource): Section[] {
  const normalizedQuery = foldSearchQuery(query);
  const rows = sections.flatMap((section) =>
    section.rows.map((row) => ({ row, section: section.title })),
  );
  const matched = normalizedQuery
    ? new Set(
        rankSearchItems(rows, ({ row, section }, options) =>
          scoreSearchTerms(
            normalizedQuery,
            [
              row.label,
              ...(section ? [section] : []),
              ...(termsById.get(row.id) ?? []).map((term) => resolve(term)),
              ...(row.terms ?? []).map((term) => resolve(term)),
            ],
            options,
          ),
        ).map(({ item }) => item.row),
      )
    : null;
  return sections.flatMap((section) => {
    const kept = matched ? section.rows.filter((row) => matched.has(row)) : section.rows;
    return kept.length ? [{ ...section, rows: kept }] : [];
  });
}
