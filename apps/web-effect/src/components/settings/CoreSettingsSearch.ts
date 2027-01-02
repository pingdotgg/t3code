import { resolveEventKeys, type ShortcutEventLike } from "@t3tools/shared/keybindings";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { isMacPlatform } from "@t3tools/shared/keybindings";

import { isElectron } from "../../lib/desktop.ts";
import { hostedAppChannel } from "../../lib/hostedApp.ts";
import { type KeybindingCommand, STATIC_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";

import { commandLabel } from "./CoreKeybindingsLogic.ts";
import {
  CORE_SETTINGS_SEARCH_INDEX,
  CORE_SETTINGS_SUBSECTIONS,
} from "./CoreSettingsSearchIndex.ts";

// Ported from apps/web/src/components/settings/settingsSearch.ts: sidebar order, labels and search.
// Labels and titles hold `msg()` text, resolved where they render.

const untranslated = ((message: string) => message) as Messages;

export interface CoreSettingsSearchEntry {
  readonly id: string;
  readonly title: Marked;
  /** The route section, such as "general". */
  readonly to: string;
  readonly targetId?: string;
  readonly searchTerms?: ReadonlyArray<Marked>;
  readonly secondary?: boolean;
  /** Availability flags from apps/web's settingsSearch.ts; every one must hold for the row to show. */
  readonly requires?: ReadonlyArray<SettingsRequirement>;
  /** The scope that owns the setting, when it differs from its page's. */
  readonly scope?: SettingsSearchScope;
  /** A keybinding row's command, whose shortcut the command palette shows beside it. */
  readonly keybindingCommand?: KeybindingCommand;
}

/** apps/web's SettingsSearchScope: which "Applying settings for" targets can show a setting. */
export type SettingsSearchScope =
  | "environment"
  | "environment-defaults"
  | "project-defaults"
  | "project"
  | "checkout"
  | "connections";

/** What the scope sentence has picked, as apps/web's ResolvedSettingsScope kinds. */
export type SettingsScopeKind = "all" | "environment" | "project" | "checkout";

// apps/web's SETTINGS_CATEGORY_SCOPES: a page's own scope, for settings without one.
const SECTION_SCOPES: Readonly<Record<string, SettingsSearchScope>> = {
  diagnostics: "environment",
  projects: "project",
  "source-control": "environment-defaults",
  worktrees: "project-defaults",
  connections: "connections",
  access: "connections",
  archived: "project-defaults",
};

/**
 * apps/web's getSettingsSearchTargetScope: the setting a search target names (by id, else by the
 * row it jumps to), with the scope that owns it.
 */
export function settingsSearchTargetScope(targetId: string) {
  const item =
    SETTINGS_SEARCH_ITEMS.find((candidate) => candidate.id === targetId) ??
    SETTINGS_SEARCH_ITEMS.find((candidate) => candidate.targetId === targetId);
  return item === undefined
    ? null
    : {
        title: item.title,
        scope: item.scope ?? SECTION_SCOPES[item.to] ?? null,
        requiresThreadAutoSettlement: (item.requires ?? []).includes(
          "requiresThreadAutoSettlement",
        ),
        agentFeedbackOnly: (item.requires ?? []).includes("agentFeedbackOnly"),
      };
}

/** apps/web's isSettingsSearchScopeAvailable. */
export function isSettingsSearchScopeAvailable(
  required: SettingsSearchScope | null,
  kind: SettingsScopeKind,
): boolean {
  switch (required) {
    case null:
    case "connections":
      return true;
    case "environment":
    case "checkout":
      return required === kind;
    case "project":
      return kind === "project" || kind === "checkout";
    case "environment-defaults":
      return kind === "environment" || kind === "all";
    case "project-defaults":
      return true;
  }
}

export type SettingsRequirement =
  | "cloudOnly"
  | "environmentOnly"
  | "providerSettingsOnly"
  | "localBackendManagementOnly"
  | "localEnvironmentOnly"
  | "primaryEnvironmentOnly"
  | "wslAvailableOnly"
  | "managedTunnelOnly"
  | "peerLinksOnly"
  | "fastWorktreeCheckoutOnly"
  | "deleteOldToolCallsOnly"
  | "phoneAlertHoldOnly"
  /** apps/web's hiddenOnly: listed only while the hidden Labs section shows. */
  | "hiddenSettingsOnly"
  | "agentFeedbackOnly"
  | "textGeneratorsOnly"
  | "secretProvidersOnly"
  | "releaseChannelOnly"
  | "desktopOnly"
  | "requiresThreadAutoSettlement"
  | "macOnly"
  | "windowsOnly";

/**
 * What the connected environment and this build offer. The web build has no desktop
 * backend, WSL or release channel, so those stay false.
 */
export interface SettingsAvailability {
  readonly hasEnvironment: boolean;
  /** This build has T3 Connect. */
  readonly cloud?: boolean | undefined;
  /** The primary environment's T3 Connect tunnel is on. */
  readonly managedTunnel?: boolean | undefined;
  /** The desktop reports WSL (or failed to read it), as apps/web's isWslSettingsRowVisible. */
  readonly wsl?: boolean | undefined;
  /** This window is the desktop app; this build's own window unless set. */
  readonly desktop?: boolean | undefined;
  readonly agentFeedback: boolean;
  readonly fastWorktreeCheckout: boolean;
  readonly deleteOldToolCalls: boolean;
  /** A connected environment holds phone alerts and publishes activity (phoneAlertHoldTargets). */
  readonly phoneAlertHold?: boolean | undefined;
  readonly textGenerators: boolean;
  readonly secretProviders: boolean;
  /** This device shows the hidden Labs section (hiddenSettingsVisible). */
  readonly hiddenSettings?: boolean | undefined;
}

export const NO_ENVIRONMENT_AVAILABILITY: SettingsAvailability = {
  hasEnvironment: false,
  agentFeedback: false,
  fastWorktreeCheckout: false,
  deleteOldToolCalls: false,
  textGenerators: false,
  secretProviders: false,
};

function requirementHolds(requirement: SettingsRequirement, availability: SettingsAvailability) {
  switch (requirement) {
    case "environmentOnly":
    case "providerSettingsOnly":
    case "requiresThreadAutoSettlement":
      return availability.hasEnvironment;
    case "primaryEnvironmentOnly":
    case "localEnvironmentOnly":
      return true;
    case "macOnly":
      return typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
    case "windowsOnly":
      return typeof navigator !== "undefined" && /^win(dows)?/i.test(navigator.platform);
    case "agentFeedbackOnly":
      return availability.agentFeedback;
    case "fastWorktreeCheckoutOnly":
      return availability.fastWorktreeCheckout;
    case "deleteOldToolCallsOnly":
      return availability.deleteOldToolCalls;
    case "phoneAlertHoldOnly":
      return availability.phoneAlertHold === true;
    case "hiddenSettingsOnly":
      return availability.hiddenSettings === true;
    case "textGeneratorsOnly":
      return availability.textGenerators;
    case "secretProvidersOnly":
      return availability.secretProviders;
    case "cloudOnly":
      return availability.cloud === true;
    case "managedTunnelOnly":
      return availability.managedTunnel === true;
    case "releaseChannelOnly":
      // The hosted app (app.t3.codes) has an update track too, not only desktop.
      return (availability.desktop ?? isElectron) || hostedAppChannel() !== null;
    case "localBackendManagementOnly":
    case "desktopOnly":
      return availability.desktop ?? isElectron;
    case "wslAvailableOnly":
      return availability.wsl === true;
    case "peerLinksOnly":
      return false;
  }
}

export function availableSettingsSearchItems(
  availability: SettingsAvailability,
): ReadonlyArray<CoreSettingsSearchEntry> {
  return SETTINGS_SEARCH_ITEMS.filter((item) =>
    (item.requires ?? []).every((requirement) => requirementHolds(requirement, availability)),
  );
}

/** Sidebar groups, as in apps/web: Secrets shows only when the server enables secret providers. */
export function settingsNavGroups(
  availability: SettingsAvailability,
): ReadonlyArray<SettingsNavGroup> {
  return availability.secretProviders ? SETTINGS_NAV_GROUPS : NAV_GROUPS_WITHOUT_SECRETS;
}

export const SETTINGS_SECTION_LABELS: Readonly<Record<string, Marked>> = {
  diagnostics: msg("Diagnostics"),
  projects: msg("Projects"),
  general: msg("General"),
  appearance: msg("Appearance"),
  chat: msg("Chat"),
  diffs: msg("Diffs & pull requests"),
  keybindings: msg("Keybindings"),
  "snap-shot": msg("SnapShots"),
  providers: msg("Providers"),
  tools: msg("Tools"),
  threads: msg("Threads"),
  browser: msg("Browser"),
  devices: msg("Devices"),
  "scheduled-tasks": msg("Scheduled tasks"),
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  connections: msg("Environments"),
  access: msg("Sharing & access"),
  secrets: msg("Secrets"),
  maintenance: msg("Maintenance"),
  labs: msg("Labs"),
  about: msg("About"),
  voice: msg("Voice"),
  archived: msg({ context: "noun, settings page of archived threads" })`Archive`,
};

/** Sidebar labels; an entry of its own lets a translator shorten one below its page title. */
export const SETTINGS_NAV_LABELS: Readonly<Record<string, Marked>> = {
  ...SETTINGS_SECTION_LABELS,
  "source-control": msg({ context: "settings navigation item" })`Source control & issues`,
  access: msg({ context: "settings navigation item" })`Sharing & access`,
};

/** Breadcrumb titles also cover detail pages that have no sidebar entry. */
export const SETTINGS_BREADCRUMB_LABELS: Readonly<Record<string, Marked>> = {
  ...SETTINGS_SECTION_LABELS,
  "open-source-licenses": msg("Open source licenses"),
};

export interface SettingsNavGroup {
  readonly heading: string;
  readonly headingHidden: boolean;
  readonly sections: ReadonlyArray<string>;
}

export const SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    heading: msg("Preferences"),
    headingHidden: true,
    sections: ["general", "appearance", "chat", "diffs", "keybindings", "voice", "snap-shot"],
  },
  {
    heading: msg("Agents"),
    headingHidden: false,
    sections: ["providers", "tools", "threads", "browser", "devices", "scheduled-tasks"],
  },
  {
    heading: msg("Code"),
    headingHidden: false,
    sections: ["projects", "source-control", "worktrees"],
  },
  {
    heading: msg("Connections"),
    headingHidden: false,
    sections: ["connections", "access", "secrets"],
  },
  {
    heading: msg("More"),
    headingHidden: true,
    sections: ["maintenance", "labs", "about", "archived"],
  },
];

const navGroupsWithout = (hidden: ReadonlySet<string>) =>
  SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    sections: group.sections.filter((section) => !hidden.has(section)),
  }));

/** Built once per combination, so the sidebar gets a stable list. */
const NAV_GROUPS_WITHOUT_SECRETS = navGroupsWithout(new Set(["secrets"]));

const RENAMED_SETTINGS_SECTIONS: ReadonlyMap<string, string> = new Map([
  ["beta", "labs"],
  ["integrations", "browser"],
  ["storage", "maintenance"],
]);

/** The page an old link's section moved to, as apps/web redirects it. */
export const renamedSettingsSection = (section: string): string | undefined =>
  RENAMED_SETTINGS_SECTIONS.get(section);

/** Detail pages without a nav entry highlight the page that links to them. */
export const SETTINGS_DETAIL_PAGE_PARENTS: Readonly<Record<string, string>> = {
  diagnostics: "maintenance",
  "open-source-licenses": "about",
};

export function resolveSettingsSection(section: string): string {
  if (Object.hasOwn(SETTINGS_BREADCRUMB_LABELS, section)) return section;
  return renamedSettingsSection(section) ?? "general";
}

export function keybindingSearchAnchorId(command: string): string {
  return `keybinding-${command}`;
}

// Titles keep the encoded message so search can match both English and the active language.
const KEYBINDING_SEARCH_ITEMS: ReadonlyArray<CoreSettingsSearchEntry> =
  STATIC_KEYBINDING_COMMANDS.toSorted((left, right) =>
    commandLabel(left).localeCompare(commandLabel(right)),
  ).map((command) => {
    const defaultKeys = DEFAULT_KEYBINDINGS.filter((binding) => binding.command === command).map(
      (binding) => binding.key,
    );
    return {
      id: keybindingSearchAnchorId(command),
      title: commandLabel(command, untranslated),
      to: "keybindings",
      searchTerms: [command, ...defaultKeys],
      secondary: true,
      keybindingCommand: command,
    };
  });

const headingByRow = new Map<string, Marked>(
  Object.values(CORE_SETTINGS_SUBSECTIONS).flatMap(({ title, rows }) =>
    rows.map((id) => [id, title] as const),
  ),
);

export const SETTINGS_SEARCH_ITEMS: ReadonlyArray<CoreSettingsSearchEntry> = [
  ...CORE_SETTINGS_SEARCH_INDEX.map((item) => {
    const heading = headingByRow.get(item.id);
    return heading === undefined
      ? item
      : { ...item, searchTerms: [heading, ...(item.searchTerms ?? [])] };
  }),
  ...KEYBINDING_SEARCH_ITEMS,
];

const TITLES_BY_ID = new Map(SETTINGS_SEARCH_ITEMS.map((item) => [item.id, item.title]));

/** A row's title, shared with its search result, in `resolve`'s language. */
export function settingTitle(id: string, resolve: Messages = mSource): string {
  const title = TITLES_BY_ID.get(id);
  return title === undefined ? id : resolve(title);
}

export function sectionLabel(section: string, resolve: Messages = mSource): string {
  const label = SETTINGS_BREADCRUMB_LABELS[section];
  return label === undefined ? section : resolve(label);
}

function titleMatchRank(title: string, query: string, tokens: ReadonlyArray<string>): number {
  if (title === query) return 5;
  if (title.startsWith(query)) return 4;
  if (title.includes(query)) return 3;
  return tokens.every((token) => title.includes(token)) ? 2 : 0;
}

/** Matches the English text and, through `translate`, the active language, as apps/web does. */
export function searchSettings(
  query: string,
  items: ReadonlyArray<CoreSettingsSearchEntry> = SETTINGS_SEARCH_ITEMS,
  translate: Messages = mSource,
): ReadonlyArray<CoreSettingsSearchEntry> {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return [];
  const tokens = normalizedQuery.split(" ");
  return items
    .flatMap((item, index) => {
      const title = normalizeSearchText(mSource(item.title));
      // The title as displayed, so search also ranks in the active language.
      const displayedTitle = normalizeSearchText(translate(item.title));
      const section = SETTINGS_SECTION_LABELS[item.to] ?? item.to;
      const fields = [
        title,
        normalizeSearchText(mSource(section)),
        displayedTitle,
        normalizeSearchText(translate(section)),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(mSource(term))),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(translate(term))),
      ];
      if (!tokens.every((token) => fields.some((field) => field.includes(token)))) return [];
      const rank = Math.max(
        titleMatchRank(title, normalizedQuery, tokens),
        titleMatchRank(displayedTitle, normalizedQuery, tokens),
        fields.some((field) => field.includes(normalizedQuery)) ? 1 : 0,
      );
      return [{ item, index, rank }];
    })
    .toSorted(
      (left, right) =>
        Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false) ||
        right.rank - left.rank ||
        left.index - right.index,
    )
    .map(({ item }) => item);
}

/**
 * apps/web's settings search shortcut: Cmd/Ctrl+F, or "/" outside a text field. The physical key
 * stands in for F on a non-Latin layout, as Select All does.
 */
export const settingsSearchShortcut = (event: ShortcutEventLike): "find" | "slash" | null =>
  resolveEventKeys(event).has("f") &&
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey
    ? "find"
    : event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey
      ? "slash"
      : null;
