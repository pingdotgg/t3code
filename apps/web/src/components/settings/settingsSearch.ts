import { HOSTED_APP_CHANNEL } from "~/branding";
import { isElectron } from "~/env";
import { isMacPlatform, isWindowsPlatform, normalizeSearchText } from "~/lib/utils";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { STATIC_KEYBINDING_COMMANDS, type KeybindingCommand } from "@t3tools/contracts/keybindings";
import { hiddenSettingsTitle } from "@t3tools/client-runtime/hidden-settings";
import { PING_FEATURE_SWITCHES, pingFeaturesTitle } from "@t3tools/client-runtime/ping-features";
import { languageSearchTerms } from "@t3tools/client-runtime/locales";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  sourceControlClients,
  type SourceControlDefinition,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { mSource, msg, useMessages, type Msg } from "gt-react";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { SUPPORTED_LOCALES } from "../../i18n/locales";
import type { MessageResolver } from "../../i18n/messages";
import { PING_SHORTCUT_COMMANDS } from "../teamRelay/ping/pingShortcutCommands";
import { commandLabel } from "./KeybindingsSettings.logic";
import type { ResolvedSettingsScope } from "./settingsScope";

export type SettingsPath =
  | "/settings/projects"
  | "/settings/general"
  | "/settings/diagnostics"
  | "/settings/voice"
  | "/settings/appearance"
  | "/settings/chat"
  | "/settings/diffs"
  | "/settings/keybindings"
  | "/settings/snap-shot"
  | "/settings/providers"
  | "/settings/tools"
  | "/settings/integrations"
  | "/settings/threads"
  | "/settings/browser"
  | "/settings/devices"
  | "/settings/tandem"
  | "/settings/scheduled-tasks"
  | "/settings/source-control"
  | "/settings/worktrees"
  | "/settings/connections"
  | "/settings/access"
  | "/settings/secrets"
  | "/settings/ping"
  | "/settings/maintenance"
  | "/settings/labs"
  | "/settings/about"
  | "/settings/archived";

export type SettingsSearchScope =
  | "environment"
  | "environment-defaults"
  | "project-defaults"
  | "project"
  | "checkout"
  | "connections";

export interface SettingsSearchItem {
  readonly id: string;
  readonly title: string | Msg;
  readonly to: SettingsPath;
  readonly targetId?: string;
  readonly keybindingCommand?: KeybindingCommand;
  readonly searchTerms?: ReadonlyArray<string | Msg>;
  readonly scope?: SettingsSearchScope;
  readonly desktopOnly?: boolean;
  readonly macOnly?: boolean;
  readonly nonMacOnly?: boolean;
  readonly windowsOnly?: boolean;
  readonly releaseChannelOnly?: boolean;
  readonly secretProvidersOnly?: boolean;
  readonly pingShortcutsOnly?: boolean;
  readonly pingNotificationsOnly?: boolean;
  readonly cloudOnly?: boolean;
  readonly environmentOnly?: boolean;
  readonly providerSettingsOnly?: boolean;
  readonly localBackendManagementOnly?: boolean;
  readonly localEnvironmentOnly?: boolean;
  readonly primaryEnvironmentOnly?: boolean;
  readonly wslAvailableOnly?: boolean;
  readonly managedTunnelOnly?: boolean;
  readonly peerLinksOnly?: boolean;
  readonly fastWorktreeCheckoutOnly?: boolean;
  readonly desktopControlOnly?: boolean;
  readonly tandemEnabledOnly?: boolean;
  readonly tandemTelemetryOnly?: boolean;
  readonly deleteOldToolCallsOnly?: boolean;
  /** Listed only while the hidden Labs section shows. */
  readonly hiddenOnly?: boolean;
  readonly agentFeedbackOnly?: boolean;
  readonly textGeneratorsOnly?: boolean;
  readonly secondary?: boolean;
  readonly requiresThreadAutoSettlement?: boolean;
}

export interface SettingsSearchAvailability {
  readonly localEnvironmentDisabled?: boolean;
  readonly hasCloudPublicConfig: boolean;
  readonly hasEnvironment: boolean;
  readonly hasProviderSettingsEnvironment: boolean;
  readonly canManageLocalBackend: boolean;
  readonly isWslSettingsRowVisible: boolean;
  readonly hasThreadAutoSettlement: boolean;
  readonly managedTunnelActive?: boolean;
  readonly hasPeerLinkHost?: boolean;
  readonly hasFastWorktreeCheckoutEnvironment?: boolean;
  readonly hasDesktopControlEnvironment?: boolean;
  readonly hasTandemEnabledEnvironment?: boolean;
  readonly hasTandemTelemetryEnvironment?: boolean;
  readonly hasDeleteOldToolCallsEnvironment?: boolean;
  readonly hiddenSettingsVisible?: boolean;
  readonly hasAgentFeedbackEnvironment?: boolean;
  /** An environment without a provider allow-list, which hides text generators. */
  readonly hasTextGeneratorsEnvironment?: boolean;
  readonly hasPrimaryEnvironment?: boolean;
  readonly hasSecretProvidersEnvironment?: boolean;
  readonly hasPingShortcutsEnvironment?: boolean;
  readonly hasPingNotificationsEnvironment?: boolean;
}

export const SETTINGS_SECTION_LABELS: Readonly<Record<SettingsPath, string | Msg>> = {
  "/settings/diagnostics": msg("Diagnostics"),
  "/settings/projects": msg("Projects"),
  "/settings/general": msg("General"),
  "/settings/appearance": msg("Appearance"),
  "/settings/chat": msg("Chat"),
  "/settings/diffs": msg("Diffs & pull requests"),
  "/settings/keybindings": msg("Keybindings"),
  "/settings/snap-shot": msg("SnapShots"),
  "/settings/providers": msg("Providers"),
  "/settings/threads": msg("Threads"),
  "/settings/browser": msg("Browser"),
  "/settings/devices": msg("Devices"),
  "/settings/tandem": msg("Tandem"),
  "/settings/scheduled-tasks": msg("Scheduled tasks"),
  "/settings/tools": msg("Tools"),
  "/settings/integrations": msg("Integrations"),
  "/settings/source-control": msg("Source control & issues"),
  "/settings/worktrees": msg("Worktrees"),
  "/settings/connections": msg("Environments"),
  "/settings/access": msg("Sharing & access"),
  "/settings/secrets": msg("Secrets"),
  "/settings/ping": msg("Ping"),
  "/settings/maintenance": msg("Maintenance"),
  "/settings/labs": msg("Labs"),
  "/settings/about": msg("About"),
  "/settings/voice": msg("Voice"),
  "/settings/archived": msg({
    context: "noun, settings page of archived threads",
  })`Archive`,
};

/** Sidebar labels; an entry of its own lets a translator shorten one below its page title. */
export const SETTINGS_NAV_LABELS: Readonly<Record<SettingsPath, string | Msg>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/source-control": msg({ context: "settings navigation item" })`Source control & issues`,
  "/settings/access": msg({ context: "settings navigation item" })`Sharing & access`,
};

type SettingsNavGroup = {
  readonly heading: string;
  readonly headingHidden?: true;
  readonly paths: ReadonlyArray<SettingsPath>;
};

/** Sidebar order. A group with a hidden heading is set apart on screen by space alone. */
const ALL_SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    heading: msg("Preferences"),
    headingHidden: true,
    paths: [
      "/settings/general",
      "/settings/ping",
      "/settings/appearance",
      "/settings/chat",
      "/settings/diffs",
      "/settings/keybindings",
      "/settings/voice",
      "/settings/snap-shot",
    ],
  },
  {
    heading: msg("Agents"),
    paths: [
      "/settings/providers",
      "/settings/tools",
      "/settings/integrations",
      "/settings/threads",
      "/settings/browser",
      "/settings/devices",
      "/settings/tandem",
      "/settings/scheduled-tasks",
    ],
  },
  {
    heading: msg("Code"),
    paths: ["/settings/projects", "/settings/source-control", "/settings/worktrees"],
  },
  {
    heading: msg("Connections"),
    paths: ["/settings/connections", "/settings/access", "/settings/secrets"],
  },
  {
    heading: msg("More"),
    headingHidden: true,
    paths: ["/settings/maintenance", "/settings/labs", "/settings/about", "/settings/archived"],
  },
];

function navGroupsWithout(...hidden: ReadonlyArray<SettingsPath>) {
  return ALL_SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    paths: group.paths.filter((path) => !hidden.includes(path)),
  }));
}

/** Built once, so the sidebar gets a stable list. */
const NAV_GROUPS_WITHOUT_SECRETS = navGroupsWithout("/settings/secrets");
const NAV_GROUPS_WITHOUT_TANDEM = navGroupsWithout("/settings/tandem");
const NAV_GROUPS_WITHOUT_SECRETS_OR_TANDEM = navGroupsWithout(
  "/settings/secrets",
  "/settings/tandem",
);

/** Sidebar groups. Secrets and Tandem show only when some environment has them turned on. */
export function settingsNavGroups(
  hasSecretProvidersEnvironment: boolean,
  hasTandemEnabledEnvironment = false,
) {
  if (hasTandemEnabledEnvironment) {
    return hasSecretProvidersEnvironment ? ALL_SETTINGS_NAV_GROUPS : NAV_GROUPS_WITHOUT_SECRETS;
  }
  return hasSecretProvidersEnvironment
    ? NAV_GROUPS_WITHOUT_TANDEM
    : NAV_GROUPS_WITHOUT_SECRETS_OR_TANDEM;
}

export function keybindingSearchAnchorId<Command extends KeybindingCommand>(command: Command) {
  return `keybinding-${command}` as const;
}

const untranslated = ((message) => message) as MessageResolver;

const KEYBINDING_SEARCH_ITEMS = STATIC_KEYBINDING_COMMANDS.toSorted((left, right) =>
  commandLabel(left).localeCompare(commandLabel(right)),
).map((command) => {
  const defaultKeys = DEFAULT_KEYBINDINGS.filter((binding) => binding.command === command).map(
    (binding) => binding.key,
  );
  return {
    id: keybindingSearchAnchorId(command),
    title: commandLabel(command, untranslated),
    to: "/settings/keybindings" as const,
    keybindingCommand: command,
    searchTerms: [command, ...defaultKeys],
    secondary: true,
    pingShortcutsOnly: PING_SHORTCUT_COMMANDS.has(command),
  };
});

export function sourceControlHostSettingsSearchId(kind: string) {
  return `source-control-host-${kind}` as const;
}

/** Each host's own settings: its accounts and token, or the fields of its settings form. */
function sourceControlHostSearchItems(
  definitions: ReadonlyArray<SourceControlDefinition>,
): ReadonlyArray<
  SettingsSearchItem & { readonly id: ReturnType<typeof sourceControlHostSettingsSearchId> }
> {
  return definitions.flatMap((definition) => {
    if (!definition.settings) return [];
    const names = [
      sourceControlProviderName(definition.kind),
      ...(definition.searchKeywords ?? []),
    ].join(" ");
    const { credentials } = definition;
    return [
      {
        id: sourceControlHostSettingsSearchId(definition.kind),
        title: credentials
          ? msg`${{ label: sourceControlProviderName(definition.kind) }} accounts and token`
          : msg`${{ label: sourceControlProviderName(definition.kind) }} credentials`,
        to: "/settings/source-control" as const,
        searchTerms: [
          credentials
            ? `${names} ${credentials.cliName} account login user host switch multiple accounts disable sign in token personal access token pat api key credential${credentials.accountRules ? " owner organization org work company per repository" : ""}`
            : `${names} ${Object.keys(definition.settings.fields).join(" ")} token credentials sign in`,
        ],
        environmentOnly: true,
        scope: "environment-defaults" as const,
      },
    ];
  });
}

/** For settings that apply to every host. */
const SOURCE_CONTROL_HOST_LABELS = sourceControlClients.definitions
  .map((definition) => definition.label)
  .join(" ");
const SOURCE_CONTROL_HOST_TERMS = sourceControlClients.definitions
  .flatMap((definition) => [definition.label, ...(definition.searchKeywords ?? [])])
  .join(" ");

const SETTINGS_ROWS = [
  {
    id: "storage-worktree-keep-when",
    targetId: "storage-worktrees",
    title: msg("Keep worktrees with local changes"),
    to: "/settings/worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg(
        "any local files uncommitted changes edited tracked files ignored env build output cleanup",
      ),
    ],
  },
  {
    id: "storage-delete-now",
    title: msg("Delete now"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("storage cleanup run now results report removed kept failed")],
  },
  {
    id: "storage-worktrees",
    title: msg("Worktree cleanup"),
    to: "/settings/worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg("Automatic worktree cleanup"),
      msg("Delete worktrees with deleted threads"),
      msg("Delete merged worktrees"),
      msg("Delete inactive worktrees"),
      msg("Delete settled worktrees"),
      msg("Delete unchanged worktrees"),
      msg(
        "disk storage automatic delete deleted archived threads old inactive merged settled unchanged worktrees retention days project inherit off custom",
      ),
    ],
  },
  {
    id: "storage-worktrees-location",
    title: msg("Worktree location"),
    to: "/settings/worktrees",
    scope: "environment-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("worktree location folder directory path drive external disk"),
    ],
  },
  {
    id: "storage-artifacts",
    title: msg("Artifacts and logs"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [
      msg("Delete old browser artifacts"),
      msg("Delete old rotated logs"),
      msg(
        "disk storage delete old browser artifacts screenshots captures rotated logs cleanup retention",
      ),
    ],
  },
  {
    id: "project-defaults",
    title: msg("Project defaults and overrides"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("model workspace environments projects inheritance checkout")],
  },
  {
    id: "project-overview",
    title: msg("Project overview"),
    to: "/settings/projects",
    searchTerms: [
      msg("Project icon"),
      msg("Checkouts"),
      msg("Archive"),
      msg({ context: "verb, archives a project" })`Archive`,
      msg("Unarchive"),
      msg("Pin"),
      msg("Pinned projects come first in project pickers."),
      msg("Remove project"),
      msg("name icon emoji image checkout remove delete"),
    ],
  },
  {
    id: "default-model",
    title: msg("Default model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("new thread project provider reasoning effort")],
  },
  {
    id: "fallback-model",
    title: msg("Fallback model"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [msg("fallback agent provider out of usage new threads")],
    environmentOnly: true,
  },
  {
    id: "default-permissions",
    title: msg("Permissions"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [
      msg("new thread default runtime mode supervised approvals auto accept edits full access"),
    ],
  },
  {
    id: "color-scheme",
    title: msg("Color scheme"),
    to: "/settings/appearance",
    searchTerms: [msg("appearance light dark system mode")],
    targetId: "appearance",
  },
  {
    id: "theme",
    title: msg("Themes"),
    to: "/settings/appearance",
    searchTerms: [msg("appearance colors palette custom import")],
    targetId: "appearance",
  },
  {
    // Prefixed because the slider control already owns the `appearance-contrast` id.
    id: "setting-appearance-contrast",
    title: msg("Contrast"),
    to: "/settings/appearance",
    searchTerms: [msg("colors borders interface")],
  },
  {
    // Prefixed because the slider control already owns the `glass-opacity` id.
    id: "setting-glass-opacity",
    title: msg("Glass opacity"),
    to: "/settings/appearance",
    searchTerms: [msg("transparent transparency solid menus dialogs composer")],
  },
  {
    id: "diff-color-scheme",
    title: msg("Diff colors"),
    to: "/settings/diffs",
    searchTerms: [
      msg("red green blue orange additions deletions changes counts palette colorblind"),
    ],
  },
  {
    id: "chat-width",
    title: msg("Chat width"),
    to: "/settings/appearance",
    searchTerms: [msg("wide full width column layout messages composer monitor")],
  },
  {
    id: "html-preview-width",
    title: msg("HTML preview width"),
    to: "/settings/appearance",
    searchTerms: [msg("wide full width inline page render chart dashboard artifact centered")],
  },
  {
    id: "thread-details-items",
    title: msg("Thread details"),
    to: "/settings/appearance",
    searchTerms: [
      msg(
        "customize show hide panel card environment editor scripts branch pull request git changes servers automations lineage usage limits 5 hour weekly quota tokens context window",
      ),
    ],
  },
  {
    id: "sidebar-row-layout",
    title: msg("Sidebar thread rows"),
    to: "/settings/appearance",
    searchTerms: [
      msg(
        "customize layout sidebar thread row card line branch worktree environment machine project pull request issues terminals agents hide move",
      ),
    ],
  },
  {
    id: "effort-display",
    title: msg("Effort display"),
    to: "/settings/appearance",
    searchTerms: [msg("reasoning effort thinking bars graph word label level composer")],
  },
  {
    id: "math-rendering",
    title: msg("Render math"),
    to: "/settings/appearance",
    searchTerms: [msg("latex tex katex equations formulas markdown")],
  },
  {
    id: "panel-animations",
    title: msg("Panel animations"),
    to: "/settings/appearance",
  },
  {
    id: "environment-identification",
    title: msg("Environment identification"),
    to: "/settings/appearance",
    searchTerms: [msg("dev nightly latest channel artwork pill label hide none")],
  },
  {
    id: "interface-font",
    title: msg("Interface font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size system sans")],
  },
  {
    id: "prompt-font",
    title: msg("Prompt font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size composer input")],
  },
  {
    id: "code-font",
    title: msg("Code font"),
    to: "/settings/appearance",
    searchTerms: [
      msg("Monospace font"),
      msg("typography family size monospace code blocks diffs file previews"),
    ],
  },
  {
    id: "terminal-font",
    title: msg("Terminal font"),
    to: "/settings/appearance",
    searchTerms: [msg("typography family size monospace output")],
  },
  {
    id: "separate-fonts",
    title: msg("Separate fonts"),
    to: "/settings/appearance",
    searchTerms: [msg("typography advanced prompt code terminal font family size individually")],
  },
  {
    id: "font-smoothing",
    title: msg("Font smoothing"),
    to: "/settings/appearance",
    searchTerms: [msg("typography text grayscale anti aliasing macos thin")],
    macOnly: true,
  },
  {
    id: "word-wrap",
    title: msg("Word wrap"),
    to: "/settings/appearance",
    searchTerms: [msg("long lines code blocks diffs file previews")],
  },
  {
    id: "composer-context",
    title: msg("Composer context"),
    to: "/settings/appearance",
  },
  {
    id: "shared-panel-width",
    title: msg("Shared panel width"),
    to: "/settings/appearance",
    searchTerms: [msg("right side panel diff changes browser resize size every all threads")],
  },
  {
    id: "project-grouping",
    title: msg("Project grouping"),
    to: "/settings/general",
    searchTerms: [msg("combine matching repositories environments sidebar")],
  },
  {
    id: "navigation-entries",
    title: msg("Navigation entries"),
    to: "/settings/general",
    searchTerms: [msg("hide show sidebar tabs pull requests issues usage")],
  },
  {
    id: "project-order",
    title: msg("Project order"),
    to: "/settings/general",
    searchTerms: [msg("sort projects sidebar manual created recent")],
  },
  {
    id: "snooze-options",
    title: msg("Snooze options"),
    to: "/settings/threads",
    searchTerms: [msg("snooze presets times later tonight tomorrow next week remind")],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "snooze-limited-threads",
    title: msg("Snooze until limits reset"),
    to: "/settings/threads",
    searchTerms: [msg("usage quota rate limit reset wake recover continue")],
  },
  {
    id: "auto-resume-limited-threads",
    title: msg("Resume after usage limits"),
    to: "/settings/threads",
    searchTerms: [msg("usage quota rate limit reset recover continue")],
  },
  {
    id: "working-shelf",
    title: msg("Working section"),
    to: "/settings/general",
    searchTerms: [msg("hide fold running monitoring threads inbox sidebar shelf")],
  },
  {
    id: "boring-sidebar",
    title: msg("Boring sidebar (group by project)"),
    to: "/settings/general",
    searchTerms: [msg("folders project tree classic sidebar")],
  },
  {
    id: "thread-groups",
    title: msg("Thread groups"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta group related threads sidebar machines add to group move to group organize by topic projects forks subagents",
      ),
    ],
  },
  {
    id: "boring-sidebar-multiline",
    title: msg("Two-line folder rows"),
    to: "/settings/general",
    // Shown inside the boring sidebar row only while it is on, so search lands on the parent.
    targetId: "boring-sidebar",
    searchTerms: [msg("boring sidebar folder rows multiline branch pull request details")],
  },
  {
    id: "broadcast-mode",
    title: msg("Broadcast mode"),
    to: "/settings/labs",
    searchTerms: [msg("streaming screen sharing privacy secrets")],
  },
  {
    id: "thread-popout-windows",
    title: msg("Thread pop-out windows"),
    to: "/settings/labs",
    searchTerms: [msg("beta popout pop out detach floating standalone thread window")],
    desktopOnly: true,
  },
  {
    id: "fold-background-updates",
    title: msg("Fold background updates"),
    to: "/settings/labs",
    hiddenOnly: true,
    searchTerms: [msg("beta collapse hide subagent review pull request watch status replies chat")],
  },

  {
    id: "open-threads-at-last-user-message",
    title: msg("Open threads at your last message"),
    to: "/settings/chat",
    searchTerms: [
      msg("Opening threads"),
      msg("scroll position anchor jump bottom end last message reply start reading"),
    ],
  },
  {
    id: "tool-call-visibility",
    title: msg("Tool calls in chat"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "hide tool calls commands edits searches work log activity quiet chat zen final answers only",
      ),
    ],
  },
  {
    id: "screen-reader-announcements",
    title: msg("Screen reader announcements"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator speech announce read aloud messages activity steps",
      ),
    ],
  },
  {
    id: "screen-reader-window-title",
    title: msg("Screen reader window title"),
    to: "/settings/chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator window title tab title alt tab taskbar thread status order working approval",
      ),
    ],
  },
  {
    id: "guest-links",
    title: msg("Guest links"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta share guest invite link teammate watch t3 connect tunnel")],
  },
  {
    id: "shared-threads",
    title: msg("Shared threads"),
    to: "/settings/access",
    searchTerms: [msg("guest link stop sharing revoke end access")],
  },
  {
    id: "workflows-beta",
    title: msg("Workflows"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta workflow durable runs automation steps schedule webhook folder")],
  },
  {
    id: "studio",
    title: msg("Studio"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta studio craft photocraft vectorcraft figcraft filmcraft soundcraft pdfcraft design image editor video editor audio vector pdf",
      ),
    ],
  },
  {
    id: "design-catalog",
    title: msg("Design pattern catalog"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "labs design pattern catalog open-ui interaction motion gesture transition animation patterns ux agent tools catalog",
      ),
    ],
  },
  {
    id: "openui",
    title: msg("Rich answers"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta openui rich answers generative ui cards tables steps forms charts buttons agent reply chat",
      ),
    ],
  },
  ...PING_FEATURE_SWITCHES.map(({ feature, title, description }) => ({
    id: `ping-feature-${feature}` as const,
    title,
    to: "/settings/labs" as const,
    scope: "environment-defaults" as const,
    searchTerms: [description, msg("labs beta messaging chat messages")],
  })),
  {
    id: "bots-beta",
    title: msg("Bots"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta bot agent assistant mention direct message tools allow deny mcp")],
  },
  {
    id: "bots-proactive-gate",
    title: msg("Ask the decision engine before proactive checks"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg("bot proactive kev decision engine gate model wake threshold engage trusphere"),
    ],
  },
  {
    id: "background-compaction-beta",
    title: msg("Background compaction"),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [
      msg("beta compact compaction context window summarize pause codex claude pi opencode"),
    ],
  },
  {
    id: "worktree-fast-checkout",
    title: msg("Fast worktree checkout"),
    to: "/settings/worktrees",
    scope: "environment",
    fastWorktreeCheckoutOnly: true,
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("fast worktree checkout clone apfs copy-on-write cache macos speed"),
    ],
  },
  {
    id: "desktop-control",
    title: msg("Tandem"),
    to: "/settings/labs",
    scope: "environment",
    desktopControlOnly: true,
    searchTerms: [
      msg(
        "tandem desktop control computer use screen mouse keyboard click type agents mac pill screenshot",
      ),
    ],
  },
  {
    id: "tandem-answer-on-screen",
    title: msg("Answers on screen"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem answers on screen ink label arrow pill reply readable")],
  },
  {
    id: "tandem-voice-replies",
    title: msg("Read replies aloud"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem voice speak replies aloud read out loud talk back mute")],
  },
  {
    id: "desktop-control-voice-provider",
    title: msg("Tandem voice"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [
      msg("tandem pill voice provider engine apple kokoro google gemini live speech conversation"),
    ],
  },
  {
    id: "tandem-voice-kokoro-voice",
    title: msg("Kokoro voice"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem kokoro voice heart bella george preview accent british american")],
  },
  {
    id: "tandem-voice-speed",
    title: msg("Speaking speed"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem kokoro voice speed rate faster slower")],
  },
  {
    id: "desktop-control-careful-voice",
    title: msg("Wait for finished sentences"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [
      msg(
        "tandem pill voice speech dictation fragments pause silence partial sentence endpointing",
      ),
    ],
  },
  {
    id: "tandem-cursor-style",
    title: msg("Cursor style"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem cursor pointer style named orb reticle lens look agent mouse")],
  },
  {
    id: "tandem-cursor-color",
    title: msg("Cursor color"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem cursor pointer color accent swatch custom")],
  },
  {
    id: "desktop-control-realtime-voice",
    title: msg("Real-time voice (experimental)"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem pill voice speech dictation real-time realtime live streaming")],
  },
  {
    id: "tandem-live-session",
    title: msg("Live session (experimental)"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem pill voice live session call bubbles board interrupt while talking")],
  },
  {
    id: "tandem-memory",
    title: msg("Tandem memory"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem memory remember learn notes mac apps shortcuts agents")],
  },
  {
    id: "tandem-task-ledger",
    title: msg("Task ledger & reader card (experimental)"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [
      msg(
        "tandem task ledger todo completion pings threads reader card long answer tandem_show_answer",
      ),
    ],
  },
  {
    id: "tandem-extended-tools",
    title: msg("Extended tools"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem extended tools read screen windows tabs browser elements")],
  },
  {
    id: "tandem-routines",
    title: msg("Routines and screen capture"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem routines record replay macro screenshot screen clip capture file")],
  },
  {
    id: "tandem-actor-model",
    title: msg("Actor model"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [
      msg("tandem actor model vision click type screenshot fast model api desktop control"),
    ],
  },
  {
    id: "tandem-planner-model",
    title: msg("Planner model"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem planner model pill requests default model desktop control")],
  },
  {
    id: "tandem-click-finder-trusphere",
    title: msg("Use TruSphere click finder"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem click finder trusphere proxy signed in holo remote")],
  },
  {
    id: "tandem-click-finder-url",
    title: msg("Click finder URL"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem click finder holo server url screen description")],
  },
  {
    id: "tandem-click-finder-key",
    title: msg("Click finder key"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem click finder api key bearer token secret")],
  },
  {
    id: "tandem-report-problem",
    title: msg("Report a problem with Tandem"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem bug broken slow feedback voice trusphere help send")],
  },
  {
    id: "tandem-usage-data",
    title: msg("Tandem usage data"),
    to: "/settings/tandem",
    scope: "environment",
    tandemTelemetryOnly: true,
    searchTerms: [msg("tandem telemetry privacy tracking snooze pause collect data opt out")],
  },
  {
    id: "tandem-stream-fps",
    title: msg("Listening screen stream"),
    to: "/settings/tandem",
    scope: "environment",
    tandemEnabledOnly: true,
    searchTerms: [msg("tandem listening screen stream frames fps mic click finder")],
  },
  {
    id: "delete-old-tool-calls",
    title: msg("Delete old tool calls"),
    to: "/settings/labs",
    scope: "environment-defaults",
    deleteOldToolCallsOnly: true,
    searchTerms: [msg("beta database size disk storage cleanup retention tool output reasoning")],
  },
  {
    id: "voice-transcription-destination",
    title: msg("Transcribe with"),
    to: "/settings/voice",
    searchTerms: [
      msg(
        "send microphone audio dictation destination speech voice stt transcription environment machine consent privacy cloud OpenAI Grok OpenRouter",
      ),
    ],
  },
  {
    id: "read-aloud",
    title: msg("Read aloud"),
    to: "/settings/voice",
    searchTerms: [
      msg("tts text to speech speak read aloud Grok OpenRouter ElevenLabs voice playback"),
      msg("Speech provider"),
      msg("Models"),
      msg({ context: "text-to-speech model setting" })`Model`,
      msg("Speed"),
      msg("Skip code blocks"),
      msg({ context: "noun, a sample of the voice" })`Preview`,
      msg("Word timing"),
    ],
  },
  {
    id: "voice-microphone",
    title: msg("Microphone"),
    to: "/settings/voice",
    searchTerms: [msg("mic input audio device order priority preferred")],
  },
  {
    id: "dictation-shortcut-mode",
    title: msg("Dictation shortcut"),
    to: "/settings/voice",
    searchTerms: [msg("Microphone"), msg("speech voice keyboard hotkey hold toggle auto")],
  },
  {
    id: "speech-language",
    title: msg("Transcription language"),
    to: "/settings/voice",
    searchTerms: [msg("speech voice translate english auto detect")],
  },
  {
    id: "speech-translate-to-english",
    title: msg("Translate to English"),
    to: "/settings/voice",
    searchTerms: [msg("Recognition")],
  },
  {
    id: "speech-dictionary",
    title: msg("Dictionary"),
    to: "/settings/voice",
    searchTerms: [
      msg("Your dictionary"),
      msg("speech voice transcription vocabulary names glossary alias"),
    ],
  },
  {
    id: "speech-project-dictionary",
    title: msg("Project dictionary"),
    to: "/settings/voice",
    scope: "project-defaults",
    searchTerms: [
      msg("Shared dictionary"),
      msg("speech voice transcription vocabulary shared dictionary team environment glossary"),
    ],
  },
  {
    id: "speech-cleanup-instructions",
    title: msg("Cleanup instructions"),
    to: "/settings/voice",
    searchTerms: [msg("Custom cleanup instructions")],
  },
  {
    id: "speech-post-processing-model",
    title: msg("Cleanup model"),
    to: "/settings/voice",
    scope: "environment",
    searchTerms: [msg("speech voice transcript cleanup provider model post-processing")],
  },
  {
    id: "speech-correction-word",
    title: msg("Correction cue"),
    to: "/settings/voice",
    searchTerms: [msg("Cleanup"), msg("speech voice cleanup sorry scratch that fix mistake")],
  },
  {
    id: "speech-silence-filtering",
    title: msg("Silence filtering"),
    to: "/settings/voice",
    searchTerms: [msg("Recognition"), msg("voice speech vad silero pauses noise")],
  },
  {
    id: "remove-filler-words",
    title: msg("Remove filler words"),
    to: "/settings/voice",
    searchTerms: [msg("Recognition"), msg("voice speech transcription hesitation um uh cleanup")],
  },
  {
    id: "speech-post-processing",
    title: msg("Clean up transcripts"),
    to: "/settings/voice",
    searchTerms: [
      msg("Cleanup"),
      msg("speech transcription polish clean provider prompt post-processing"),
    ],
  },
  {
    id: "voice-raw-audio",
    title: msg("Raw audio"),
    to: "/settings/voice",
    searchTerms: [
      msg("Attach a recording instead of transcribing it when the model supports audio."),
    ],
  },
  {
    id: "speech-models",
    title: msg("Transcription models"),
    to: "/settings/voice",
    searchTerms: [
      msg(
        "speech voice stt download whisper parakeet canary moonshine accuracy speed benchmark languages",
      ),
    ],
  },
  {
    id: "speech-hardware",
    title: msg("Transcription hardware and model unloading"),
    to: "/settings/voice",
    searchTerms: [
      msg("Recognition"),
      msg("Unload model"),
      msg("Model memory"),
      msg("Unload now"),
      msg("speech voice stt advanced gpu cpu acceleration memory unload idle"),
    ],
  },
  {
    id: "speech-streaming",
    title: msg("Streaming transcription"),
    to: "/settings/voice",
    searchTerms: [
      msg("Recognition"),
      msg("speech voice stt advanced native live preview batch after stopping slow lag"),
    ],
  },
  {
    id: "microphone-test",
    title: msg("Test microphone"),
    to: "/settings/voice",
    searchTerms: [msg("test mic audio playback loopback record input level")],
  },
  {
    id: "transcription-test",
    title: msg("Test model"),
    to: "/settings/voice",
    searchTerms: [msg("test voice speech model transcription recognition")],
  },
  {
    id: "keep-running-in-tray",
    title: msg("Keep running in tray"),
    to: "/settings/labs",
    searchTerms: [
      msg("beta system tray background close window minimize hide server agents remote"),
    ],
    desktopOnly: true,
    nonMacOnly: true,
  },
  {
    id: "auto-settle-inactive-threads",
    title: msg("Auto-settle inactive threads"),
    to: "/settings/threads",
    searchTerms: [msg("sidebar inactivity days no activity automatically")],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "compact-idle-threads",
    title: msg("Compact idle threads"),
    to: "/settings/providers",
    scope: "environment-defaults",
    searchTerms: [msg("claude context compaction idle cache tokens usage summary resume")],
  },
  {
    id: "auto-settle-merged-threads",
    title: msg("Auto-settle merged threads"),
    to: "/settings/threads",
    searchTerms: [msg("pull request merge closed automatically sidebar")],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "keep-threads-with-pull-requests",
    title: msg("Keep threads with a PR"),
    to: "/settings/threads",
    targetId: "auto-settle-inactive-threads",
    searchTerms: [msg("pull request inactivity auto-settle merge close sidebar")],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "days-before-auto-settle",
    title: msg("Days of inactivity before auto-settle"),
    to: "/settings/threads",
    targetId: "auto-settle-inactive-threads",
    searchTerms: [msg("thread timeout activity sidebar")],
    requiresThreadAutoSettlement: true,
    scope: "project-defaults",
  },
  {
    id: "thread-notifications",
    title: msg("Thread notifications"),
    to: "/settings/general",
    searchTerms: [msg("notification sound alert completion input approval desktop")],
  },
  {
    id: "workspace-focus",
    title: msg("Workspace focus"),
    to: "/settings/general",
    searchTerms: [
      msg("focus profile engineer employee bot builder org admin compliance landing first run"),
    ],
  },
  {
    id: "messaging-notifications",
    title: msg("Ping notifications"),
    to: "/settings/general",
    searchTerms: [
      msg("notification ping messaging messages chat dm direct message mention channel team relay"),
    ],
  },
  {
    id: "ping-notification-pause",
    title: msg("Pause Ping notifications"),
    to: "/settings/general",
    pingNotificationsOnly: true,
    searchTerms: [
      msg("notification ping messaging pause snooze mute quiet resume do not disturb dnd"),
    ],
  },
  {
    id: "ping-notification-schedule",
    title: msg("Ping notification schedule"),
    to: "/settings/general",
    pingNotificationsOnly: true,
    searchTerms: [
      msg("notification ping messaging work hours quiet hours days time zone schedule"),
    ],
  },
  {
    id: "ping-notification-keywords",
    title: msg("Ping keywords"),
    to: "/settings/general",
    pingNotificationsOnly: true,
    searchTerms: [msg("notification ping messaging words keyword alert highlight mention")],
  },
  {
    id: "notifications-only-when-needed",
    title: msg("Only when a thread needs you"),
    to: "/settings/general",
    searchTerms: [msg("notification sound quiet completion finished approval input failure")],
  },
  {
    id: "host-request-notifications",
    title: msg("T3 Connect join requests"),
    to: "/settings/general",
    desktopOnly: true,
    searchTerms: [msg("Add machine")],
  },
  {
    id: "in-app-notifications",
    title: msg("In-app notifications"),
    to: "/settings/general",
    searchTerms: [msg("notification toast popup completion input approval failure")],
  },
  {
    id: "telemetry",
    title: msg("Telemetry"),
    to: "/settings/general",
    searchTerms: [
      msg("Privacy & telemetry"),
      msg(
        "privacy analytics usage data tracking opt out diagnostics crash reports off minimal full",
      ),
    ],
  },
  {
    id: "language",
    title: msg("Language"),
    to: "/settings/general",
    searchTerms: [
      msg(
        "locale translation english deutsch german español spanish français french português portuguese brasil brazilian chinese 中文 japanese 日本語 korean 한국어 russian русский swedish svenska sprache idioma langue 语言 言語 언어 язык",
      ),
      ...languageSearchTerms(SUPPORTED_LOCALES),
    ],
  },
  {
    id: "usage-limits-show-used",
    title: msg("Show usage consumed"),
    to: "/settings/general",
    searchTerms: [msg("usage limits bars direction used remaining quota percent")],
  },
  {
    id: "time-format",
    title: msg("Time format"),
    to: "/settings/general",
    searchTerms: [
      msg("timestamp clock locale system browser os 12 hour 24 hour"),
      msg("System default"),
      msg("12-hour"),
      msg("24-hour"),
    ],
  },
  {
    id: "response-streaming",
    title: msg("Response streaming"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("output token paragraph buffered wait turn legacy")],
  },
  {
    id: "hide-whitespace-changes",
    title: msg("Hide whitespace changes"),
    to: "/settings/diffs",
    searchTerms: [msg("diff ignore spaces edits default")],
  },
  {
    id: "default-diff-file-state",
    title: msg("Default diff file state"),
    to: "/settings/diffs",
    searchTerms: [msg("collapsed expanded collapse expand files pull request pr code tab")],
  },
  {
    id: "diff-layout",
    title: msg("Diff layout"),
    to: "/settings/diffs",
    searchTerms: [msg("stacked split side by side unified inline view")],
  },
  {
    id: "proactive-panels",
    title: msg("Open subagents, pull requests, and changes panels proactively"),
    to: "/settings/diffs",
    searchTerms: [
      msg(
        "proactive automatically open subagents agents diff pull request pr right panel agent completion",
      ),
    ],
  },
  {
    id: "skills-in-slash-menu",
    title: msg("Show skills in slash menu"),
    to: "/settings/chat",
    searchTerms: [msg("command menu dollar $ slash /")],
  },
  {
    id: "composer-rich-text",
    title: msg("Rich text composer"),
    to: "/settings/chat",
    searchTerms: [msg("composer rich text tiptap bold italic markdown styled wysiwyg")],
  },
  {
    id: "send-shortcut",
    title: msg("Send shortcut"),
    to: "/settings/chat",
    searchTerms: [msg("enter return command ctrl multiline prompt new line composer")],
  },
  {
    id: "resize-image-attachments",
    title: msg("Resize image attachments"),
    to: "/settings/chat",
    searchTerms: [
      msg("downscale scale 2000px original full resolution photo screenshot upload composer"),
    ],
  },
  {
    id: "follow-up-behavior",
    title: msg("Follow-up behavior"),
    to: "/settings/chat",
    searchTerms: [
      msg("Follow-ups"),
      msg("queue steer running turn send default behavior composer"),
    ],
  },
  {
    id: "side-thread-open-target",
    title: msg("Open subagents and side chats in"),
    to: "/settings/chat",
    searchTerms: [
      msg("Subagents and side chats"),
      msg(
        "subagent side chat linked thread click right panel side panel main view command ctrl middle click",
      ),
    ],
  },
  {
    id: "file-link-open-target",
    title: msg("Open file links in"),
    to: "/settings/chat",
    searchTerms: [msg("click file path chip preview dialog popup modal right panel side panel")],
  },
  {
    id: "provider-update-checks",
    title: msg("Provider update checks"),
    to: "/settings/maintenance",
    searchTerms: [
      msg(
        "installed cli versions newer available codex claude cursor grok fx kiro opencode copilot",
      ),
    ],
    scope: "environment-defaults",
  },
  {
    id: "continue-threads-after-server-update",
    title: msg("Continue threads after restarts"),
    to: "/settings/maintenance",
    scope: "project-defaults",
    searchTerms: [
      msg(
        "resume running active interrupted work restart reboot machine crash desktop update automatically",
      ),
    ],
  },
  {
    id: "keep-awake-while-agents-work",
    title: msg("Keep awake while agents work"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("caffeinate sleep prevent stay awake power laptop lid inhibit")],
  },
  {
    id: "memory-monitor",
    title: msg("Memory monitor"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("ram out of memory oom warn limit stop agents test build dev server")],
  },
  {
    id: "heavy-run-queue",
    title: msg("Queue heavy runs"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("memory ram test build check install typecheck limit parallel agents pause")],
  },
  {
    id: "background-activity",
    title: msg("Background activity"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "balanced performance battery saver advanced git fetch provider health refresh host power monitor idle policy",
      ),
      msg("Balanced"),
      msg("Performance"),
      msg("Battery saver"),
      msg({ context: "background activity power profile" })`Advanced`,
    ],
  },
  {
    id: "new-threads",
    title: msg("New threads"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("default workspace mode draft local worktree")],
  },
  {
    id: "worktree-submodules",
    title: msg("Submodules"),
    to: "/settings/worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("git submodule init recursive top-level none worktree t3.json"),
    ],
  },
  {
    id: "start-from-origin",
    title: msg("Start from remote"),
    to: "/settings/worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("new worktrees start remote origin latest fetched branch local"),
    ],
  },
  {
    id: "add-project-starts-in",
    title: msg("Add project starts in"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [msg("base directory folder browser path home")],
  },
  {
    id: "ghq-clone-layout",
    title: msg("Clone into host folders"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [msg("ghq clone destination host owner repository root layout")],
  },
  {
    id: "unpin-confirmation",
    title: msg("Unpin confirmation"),
    to: "/settings/general",
    searchTerms: [msg("ask before thread pinned section")],
  },
  {
    id: "archive-confirmation",
    title: msg("Archive confirmation"),
    to: "/settings/general",
    searchTerms: [msg("ask before thread second click inline action")],
  },
  {
    id: "delete-confirmation",
    title: msg("Delete confirmation"),
    to: "/settings/general",
    searchTerms: [msg("ask before thread chat history")],
  },
  {
    id: "terminal-close-confirmation",
    title: msg("Terminal close confirmation"),
    to: "/settings/general",
    searchTerms: ["ask before delete stop process shell console history"],
  },
  {
    id: "quit-confirmation",
    title: msg("Quit shortcut"),
    to: "/settings/general",
    searchTerms: [msg("confirmation desktop app exit direct hold double click press twice")],
    desktopOnly: true,
  },
  {
    id: "text-generation-model",
    title: msg("Text generation model"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles source control content default provider")],
  },
  {
    id: "prompt-suggestions",
    title: msg("Suggest next prompt"),
    to: "/settings/threads",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "tab complete autocomplete completion predict next prompt message claude codex ghost text",
      ),
    ],
  },
  {
    id: "thread-title-instructions",
    title: msg("Thread title instructions"),
    to: "/settings/threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles prompt custom style naming rename regenerate")],
  },
  {
    id: "app-version",
    title: msg("Version"),
    to: "/settings/about",
    searchTerms: [msg("about check for updates download install upgrade release")],
  },
  {
    id: "update-track",
    title: msg("Update track"),
    to: "/settings/about",
    searchTerms: [msg("release channel stable latest nightly prerelease")],
    releaseChannelOnly: true,
  },
  {
    id: "cli-command",
    title: msg("t3 command"),
    to: "/settings/about",
    searchTerms: [msg("cli terminal shell path install command line")],
    desktopOnly: true,
  },
  {
    id: "mobile-app",
    title: msg("Mobile app"),
    to: "/settings/about",
    searchTerms: [
      msg("phone tablet iPhone iPad iOS Android TestFlight Google Play QR download install"),
    ],
  },
  {
    id: "welcome-page",
    title: msg("Welcome page"),
    to: "/settings/about",
    primaryEnvironmentOnly: true,
    searchTerms: [msg("onboarding setup first run getting started agents import projects")],
  },
  {
    id: "privacy-policy",
    title: msg("Privacy policy"),
    to: "/settings/about",
    searchTerms: [msg("Legal"), msg("telemetry analytics usage data tracking legal opt out")],
  },
  {
    id: "telemetry-export",
    title: msg("OpenTelemetry export"),
    to: "/settings/diagnostics",
    targetId: "telemetry-export",
    scope: "environment",
    searchTerms: [msg("OTel OTLP telemetry export endpoints logs traces metrics Grafana")],
  },
  {
    id: "diagnostics",
    title: msg("Diagnostics"),
    to: "/settings/maintenance",
    searchTerms: [
      msg("Trace Diagnostics"),
      msg("Span Logs"),
      msg("logs traces processes resource history failures spans cpu memory"),
      msg("Live Processes"),
      msg("Latest Failures"),
      msg("Most Common Failures"),
      msg("Slowest Spans"),
      msg("Top Span Names"),
      msg("Resource monitor"),
      msg("Host & collection"),
      msg("Resource timeline"),
      msg("Live process tree"),
      msg("Instrumented application I/O"),
    ],
  },
  {
    id: "problem-reports",
    title: msg("Problem reports"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("crash report bug trusphere work logs send problem")],
  },
  {
    id: "report-problem",
    title: msg("Report a problem"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("crash bug broken feedback trusphere help send logs")],
  },
  {
    id: "agent-feedback",
    title: msg("Agent feedback"),
    to: "/settings/maintenance",
    scope: "environment-defaults",
    agentFeedbackOnly: true,
    searchTerms: [
      msg("report bug problem t3 team send feedback agents tools automatic when i ask"),
    ],
  },
  {
    id: "open-source-licenses",
    title: msg("Open source licenses"),
    to: "/settings/about",
    searchTerms: [msg("Legal"), msg("Third-party notices")],
  },
  {
    id: "keybindings",
    title: msg("Keybindings"),
    to: "/settings/keybindings",
    searchTerms: [msg("keyboard shortcuts hotkeys commands bindings json")],
  },
  ...KEYBINDING_SEARCH_ITEMS,
  {
    id: "snap-shot-enabled",
    title: msg("SnapShots"),
    searchTerms: [msg("window capture screenshot")],
    to: "/settings/snap-shot",
  },
  {
    id: "snap-shot-accessibility",
    title: msg("Include app text"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
    searchTerms: [
      msg("capture accessibility data text UI structure elements privacy omit agent context"),
    ],
  },
  {
    id: "snap-shot-shortcut",
    title: msg("Capture shortcut"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-sound",
    title: msg("Capture sound"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-flash",
    title: msg("Capture flash"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-animations",
    title: msg("Capture animations"),
    to: "/settings/snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "providers",
    title: msg("Providers"),
    to: "/settings/providers",
    searchTerms: [
      msg("Show in Usage"),
      msg("Native sessions"),
      msg({ context: "settings field, the program a provider runs" })`Command`,
      msg("Display name"),
      msg("ChatGPT account"),
      msg("ChatGPT usage"),
      msg("Installation"),
      msg("Launch settings"),
      msg("Config folder"),
      msg("Account folder"),
      msg(
        "agents cli codex claude cursor grok fx kiro opencode github copilot antigravity google sign in sign out install subscription instances authentication api key models configuration binary path config directory codex_home shadow home endpoint arguments environment variables display name accent color custom favorite hidden auto compact native sessions import resume",
      ),
    ],
  },
  {
    id: "usage-providers",
    title: msg("Usage sources"),
    to: "/settings/providers",
    searchTerms: [
      msg(
        "usage providers CLIProxyAPI CLI proxy hub HTTP quota subscription limits management key bearer token add edit remove",
      ),
    ],
    providerSettingsOnly: true,
  },
  {
    id: "provider-failover",
    title: msg("Switch provider automatically"),
    to: "/settings/providers",
    searchTerms: [
      msg("failover fallback usage rate limit quota credits sign in expired switch provider order"),
    ],
    providerSettingsOnly: true,
  },
  {
    id: "text-generators",
    title: msg("Text generators"),
    to: "/settings/providers",
    searchTerms: [
      msg(
        "model api api key openai openrouter anthropic ollama lm studio custom endpoint base url thread titles commit messages",
      ),
    ],
    providerSettingsOnly: true,
    textGeneratorsOnly: true,
  },
  {
    id: "provider-auto-update",
    title: msg("Automatically update provider CLIs"),
    to: "/settings/providers",
    providerSettingsOnly: true,
  },
  {
    id: "provider-health-check-interval",
    title: msg("Health check interval"),
    to: "/settings/providers",
    searchTerms: [
      msg("refresh availability versions auth state models background probes seconds off"),
    ],
    providerSettingsOnly: true,
  },
  {
    id: "scheduled-tasks",
    title: msg("Scheduled tasks"),
    to: "/settings/scheduled-tasks",
  },
  {
    id: "mcp-servers",
    title: msg("MCP servers"),
    to: "/settings/tools",
    scope: "environment",
    // One entry: Found in your agents is hidden from connections that can't add servers.
    searchTerms: [
      msg("Found in your agents"),
      msg("tools mcp server add edit remove sign in sign out oauth gateway connector token revoke"),
      msg("import mcp servers claude codex grok cursor kiro antigravity config"),
    ],
  },
  {
    id: "agent-browser-access",
    title: msg("Agent browser access"),
    to: "/settings/browser",
    scope: "project-defaults",
    searchTerms: [
      msg("Agent access"),
      msg("allow disable enable open drive preview tools sessions project override"),
    ],
  },
  {
    id: "device-sources",
    title: msg("Device sources"),
    to: "/settings/devices",
    searchTerms: [
      msg(
        "device hosts ssh remote mac mini identity key connection eas expo cloud simlock pool gateway local simulators",
      ),
    ],
  },
  {
    id: "agent-device-access",
    title: msg("Agents can use devices"),
    to: "/settings/devices",
    targetId: "devices",
    searchTerms: [msg("allow simulator emulator ios android drive tools sessions")],
  },
  {
    id: "device-hub",
    title: msg("Use devices"),
    to: "/settings/devices",
    targetId: "devices",
    searchTerms: [msg("device hub simulator emulator ios android install start version")],
  },
  {
    id: "device-platform-support",
    title: msg("Local simulators"),
    to: "/settings/devices",
    targetId: "device-sources",
    searchTerms: [msg("simulator support xcode android studio sdk avd runtime")],
  },
  {
    id: "browser-profiles",
    title: msg("Browser profiles"),
    to: "/settings/browser",
    targetId: "browser",
  },
  {
    id: "browser-default-profile",
    title: msg("Default browser profile"),
    to: "/settings/browser",
    targetId: "browser-profiles",
  },
  {
    id: "browser-default-viewport",
    title: msg("Default browser viewport"),
    to: "/settings/browser",
    searchTerms: [msg("preview size width height device desktop mobile rotate")],
  },
  {
    id: "browser-default-zoom",
    title: msg("Default browser zoom"),
    to: "/settings/browser",
    searchTerms: [msg("preview page scale tabs percent")],
  },
  {
    id: "browser-default-appearance",
    title: msg("Default browser appearance"),
    to: "/settings/browser",
    searchTerms: [msg("preview color scheme light dark system os")],
  },
  {
    id: "browser-recording-frame-rate",
    title: msg("Browser recording frame rate"),
    to: "/settings/browser",
  },
  {
    id: "browser-recording-key-presses",
    title: msg("Show key presses in recordings"),
    to: "/settings/browser",
    searchTerms: [msg("browser preview keyboard shortcuts keystrokes overlay capture")],
  },
  {
    id: "browser-recording-mouse-presses",
    title: msg("Show mouse presses in recordings"),
    to: "/settings/browser",
    searchTerms: [msg("browser preview clicks buttons drag overlay capture")],
  },
  {
    id: "browser-link-target",
    title: msg("Open links in"),
    to: "/settings/browser",
    searchTerms: [msg("links default browser in-app browser external open")],
  },
  {
    id: "browser-search-engine",
    title: msg("Search engine"),
    to: "/settings/browser",
    searchTerms: [
      msg("Custom search URL"),
      msg("address bar duckduckgo google bing brave kagi ecosia custom url"),
    ],
  },
  {
    id: "pull-request-links-open-in-app",
    title: msg("Open pull requests in T3 Code"),
    to: "/settings/diffs",
    searchTerms: [
      `pr commit links ${SOURCE_CONTROL_HOST_LABELS} browser external click default pull request view panel`,
    ],
  },
  {
    id: "browser-auto-show-floating-preview",
    title: msg("Auto-show floating preview"),
    to: "/settings/browser",
    searchTerms: [msg("agent opens browser device simulator pop into view hide")],
  },
  {
    id: "automatic-pull",
    title: msg("Automatically pull"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: [msg("auto pull default branch current checkout fast forward upstream")],
  },
  {
    id: "remove-agent-credits-on-merge",
    title: msg("Remove agent credits when merging"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: [
      `pull request ${SOURCE_CONTROL_HOST_LABELS} squash co-authored-by attribution claude codex generated`,
    ],
  },
  {
    id: "pull-request-merge-method",
    title: msg("Default merge method"),
    to: "/settings/source-control",
    scope: "project-defaults",
    searchTerms: [msg("pull request merge squash rebase last selected")],
  },
  {
    id: "issue-trackers",
    title: msg("Issue trackers"),
    to: "/settings/source-control",
    scope: "environment-defaults",
    searchTerms: [msg("linear jira issues tracker team api key connect bind project")],
  },
  {
    id: "source-control",
    title: msg("Source control"),
    to: "/settings/source-control",
    scope: "environment-defaults",
    searchTerms: [
      msg("Source control providers"),
      msg("Version Control"),
      msg("Server environment"),
      `version control git ${SOURCE_CONTROL_HOST_TERMS} hosting integrations credentials scan server environment`,
    ],
  },
  {
    id: "git-fetch-interval",
    title: msg("Git fetch interval"),
    to: "/settings/maintenance",
    targetId: "background-activity",
    searchTerms: [
      msg("automatic remote branch refresh background credentials security keys seconds off"),
    ],
    environmentOnly: true,
    scope: "environment-defaults",
  },
  {
    id: "worktree-branch-naming",
    title: msg("Worktree branch naming"),
    to: "/settings/worktrees",
    searchTerms: [
      msg("Branch prefix"),
      msg("Branch naming instructions"),
      msg("Branches"),
      msg("static semantic prefix custom prompt instructions feat fix refactor chore"),
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  ...sourceControlHostSearchItems(sourceControlClients.definitions),
  {
    id: "source-control-writing-style",
    title: msg("Commit and pull request writing"),
    to: "/settings/source-control",
    searchTerms: [
      msg(
        "repository conventions conventional commits custom instructions commit messages change pr pull request merge request titles descriptions body style prompt write my own",
      ),
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "follow-change-request-templates",
    title: msg("Follow pull request templates"),
    to: "/settings/source-control",
    searchTerms: [
      msg("repository pr pull request merge request change request description structure"),
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "source-control-writer-model",
    title: msg("Source control writer model"),
    to: "/settings/source-control",
    searchTerms: [
      msg("override generated commit change request pr titles descriptions branch bookmark"),
    ],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "review-guides",
    title: msg("Review guides (beta)"),
    to: "/settings/source-control",
    searchTerms: [msg("pull request pr guided review guide tour beta experimental")],
    environmentOnly: true,
  },
  {
    id: "review-guide-model",
    title: msg("Review guide model"),
    to: "/settings/source-control",
    // Hidden until review guides are on, so a search lands on the switch that shows it.
    targetId: "review-guides",
    searchTerms: [msg("pull request pr guided review guide brief maintainer")],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "review-guide-instructions",
    title: msg("Review guide instructions"),
    to: "/settings/source-control",
    targetId: "review-guides",
    searchTerms: [msg("pull request pr guided review guide preferences taste prompt custom")],
    environmentOnly: true,
    scope: "project-defaults",
  },
  {
    id: "project-actions",
    title: msg("Actions"),
    to: "/settings/projects",
    scope: "project-defaults",
    searchTerms: [msg("commands scripts setup run dev server checkout worktree t3.json import")],
  },
  {
    id: "project-repositories",
    title: msg("Repositories"),
    to: "/settings/projects",
    searchTerms: [msg("tracked folders multi repo workspace code-workspace rescan add folder")],
  },
  {
    id: "all-clients",
    title: msg("Clients on every environment"),
    to: "/settings/access",
    searchTerms: [msg("devices browsers sessions access revoke last connected everywhere")],
  },
  {
    id: "environment-icon",
    title: msg("Environment icon"),
    to: "/settings/access",
    targetId: "connections-environment",
    searchTerms: [msg("machine glyph sidebar mac mini studio laptop desktop server cloud vm")],
  },
  {
    id: "local-environment",
    title: msg("Local environment"),
    to: "/settings/connections",
    searchTerms: [msg("turn off on disable enable local server agents remote only restart")],
    desktopOnly: true,
  },
  {
    id: "network-access",
    title: msg("Network access"),
    to: "/settings/access",
    targetId: "connections-environment",
    searchTerms: [msg("expose backend remote pairing local machine interfaces host restart")],
    localBackendManagementOnly: true,
  },
  {
    id: "tailscale-https",
    title: msg("Tailscale HTTPS"),
    to: "/settings/access",
    targetId: "connections-environment",
    searchTerms: [msg("serve magicdns endpoint remote secure network")],
    desktopOnly: true,
    localBackendManagementOnly: true,
  },
  {
    id: "wsl-backend",
    title: msg("WSL backend"),
    to: "/settings/access",
    searchTerms: [
      msg(
        "windows subsystem linux distro second server projects stop windows backend restart wsl only",
      ),
    ],
    desktopOnly: true,
    windowsOnly: true,
    localBackendManagementOnly: true,
    wslAvailableOnly: true,
  },
  {
    id: "t3-connect",
    localEnvironmentOnly: true,
    title: msg("T3 Connect"),
    to: "/settings/access",
    targetId: "access-settings",
    searchTerms: [msg("managed tunnel cloud other devices remote tunnels limit t3 chat")],
    desktopOnly: true,
    cloudOnly: true,
  },
  {
    id: "mcp-url",
    localEnvironmentOnly: true,
    title: msg("MCP URL"),
    to: "/settings/access",
    targetId: "connections-environment",
    searchTerms: [msg("outside agents chatgpt claude codex hosted bot oauth server address copy")],
  },
  {
    id: "connect-device-approval",
    title: msg("Require approval for new devices"),
    to: "/settings/access",
    targetId: "access-settings",
    searchTerms: [
      msg("t3 connect devices approve deny trust revoke pairing code security account"),
    ],
    cloudOnly: true,
    managedTunnelOnly: true,
  },
  {
    id: "hold-webhooks-while-offline",
    localEnvironmentOnly: true,
    title: msg("Hold webhooks while offline"),
    to: "/settings/access",
    targetId: "access-settings",
    searchTerms: [msg("webhook automations offline queue mailbox t3 connect")],
    cloudOnly: true,
    managedTunnelOnly: true,
  },
  {
    id: "publish-agent-activity",
    localEnvironmentOnly: true,
    title: msg("Publish agent activity"),
    to: "/settings/access",
    targetId: "access-settings",
    searchTerms: [msg("mobile push notifications live activities cloud tunnel")],
    cloudOnly: true,
  },
  {
    id: "preview-tunnel",
    title: msg("Preview tunnel"),
    to: "/settings/access",
    targetId: "access-settings",
    searchTerms: [
      msg("localhost loopback port forwarding open on this device browser tabs stream security"),
    ],
  },
  {
    id: "connections-environment",
    title: msg("This machine"),
    to: "/settings/access",
    searchTerms: [
      msg(
        "connections server backend local remote access administrative permissions scope pairing links qr code authorized clients sessions revoke endpoint",
      ),
    ],
  },
  {
    id: "linked-environments",
    peerLinksOnly: true,
    title: msg("Linked environments"),
    to: "/settings/connections",
    targetId: "linked-environments",
    searchTerms: [msg("link peer another machine vps agents work there handoff pairing code")],
  },
  {
    id: "remote-environments",
    title: msg("Environments"),
    to: "/settings/connections",
    searchTerms: [msg("add pair backend host code ssh config agent tunnel saved t3 connect")],
  },
  {
    id: "load-balancing",
    title: msg("Load balancing"),
    to: "/settings/connections",
    searchTerms: [
      msg(
        "automatic machine environment resources cpu memory capacity preference weight shared projects",
      ),
    ],
  },
  {
    id: "pull-request-routing",
    title: msg("Pull request sharing"),
    to: "/settings/connections",
    searchTerms: [
      `pull request routing trusted environments shared credentials permissions read actions source control ${SOURCE_CONTROL_HOST_LABELS}`,
    ],
  },
  {
    id: "secret-providers",
    title: msg("Secret providers"),
    to: "/settings/secrets",
    searchTerms: [msg("1password vault credentials api key")],
    secretProvidersOnly: true,
  },
  {
    id: "secret-providers-add",
    title: msg("Add secret provider"),
    to: "/settings/secrets",
    targetId: "secret-providers",
    searchTerms: [msg("new 1password vault op cli account")],
    secretProvidersOnly: true,
  },
  {
    id: "messaging",
    title: msg("Ping connection"),
    to: "/settings/ping",
    searchTerms: [
      msg(
        "ping messaging messages team relay nostr url key org sign in trusphere status google client id",
      ),
    ],
  },
  {
    id: "slack",
    title: msg("Personal Slack"),
    to: "/settings/integrations",
    targetId: "slack",
    searchTerms: [
      msg(
        "slack personal dm channels threads mentions search routines trusphere connect disconnect",
      ),
    ],
  },
  {
    id: "slack-routines",
    title: msg("Routine Slack access"),
    to: "/settings/integrations",
    targetId: "slack-routines",
    searchTerms: [msg("slack inbox triage scheduled routines bot toggle switch")],
  },
  {
    id: "trusphere-connection",
    title: msg("TruSphere connection"),
    to: "/settings/ping",
    searchTerms: [
      msg("trusphere connect binding kev work sign in not connected expired ping messaging"),
    ],
  },
  {
    id: "team-relay-remote-access",
    title: msg("Reach this computer from your phone"),
    to: "/settings/ping",
    searchTerms: [msg("mobile remote access tunnel team relay iphone android connect")],
  },
  {
    id: "messaging-presence",
    title: msg("Ping presence and read receipts"),
    to: "/settings/ping",
    searchTerms: [
      msg(
        "ping messaging messages do not disturb dnd busy status online away seen read receipts typing",
      ),
    ],
  },
  {
    id: "messaging-comms",
    title: msg("Ping: people, bots and org admin"),
    to: "/settings/ping",
    searchTerms: [
      msg(
        "ping messaging messages people roles invite requests user groups bots approve directory org settings confidential mode full access thread shares compliance officer legal hold ediscovery search export retention",
      ),
    ],
  },
  {
    id: "archive",
    title: msg("Archived threads"),
    to: "/settings/archived",
    searchTerms: [msg("restore reopen deleted history projects")],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;

export type SettingsSearchItemId = (typeof SETTINGS_ROWS)[number]["id"];

// Panels take their section headings from here, so search finds each row by the heading shown above it.
const SETTINGS_SUBSECTIONS = {
  "tandem-cursor": {
    title: msg("Cursor"),
    rows: ["tandem-cursor-style", "tandem-cursor-color"],
  },
  "tandem-voice": {
    title: msg("Voice"),
    rows: [
      "tandem-voice-replies",
      "desktop-control-voice-provider",
      "tandem-voice-kokoro-voice",
      "tandem-voice-speed",
      "desktop-control-careful-voice",
      "desktop-control-realtime-voice",
      "tandem-live-session",
    ],
  },
  "tandem-answers": {
    title: msg("Answers & memory"),
    rows: ["tandem-answer-on-screen", "tandem-memory", "tandem-task-ledger"],
  },
  "tandem-tools": {
    title: msg("Tools"),
    rows: ["tandem-extended-tools"],
  },
  "tandem-routines": {
    title: msg("Routines and capture"),
    rows: ["tandem-routines"],
  },
  "tandem-models": {
    title: msg("Models"),
    rows: ["tandem-actor-model", "tandem-planner-model"],
  },
  "tandem-click-finder": {
    title: msg("Click finder"),
    rows: [
      "tandem-click-finder-trusphere",
      "tandem-click-finder-url",
      "tandem-click-finder-key",
      "tandem-stream-fps",
    ],
  },
  "tandem-report": {
    title: msg("Help and usage data"),
    rows: ["tandem-report-problem", "tandem-usage-data"],
  },
  workspace: { title: msg("Workspace"), rows: ["workspace-focus"] },
  notifications: {
    title: msg("Notifications"),
    rows: [
      "thread-notifications",
      "notifications-only-when-needed",
      "in-app-notifications",
      "host-request-notifications",
    ],
  },
  sidebar: {
    title: msg("Sidebar"),
    rows: [
      "navigation-entries",
      "project-grouping",
      "project-order",
      "working-shelf",
      "boring-sidebar",
      "boring-sidebar-multiline",
    ],
  },
  confirmations: {
    title: msg("Confirmations"),
    rows: [
      "unpin-confirmation",
      "archive-confirmation",
      "delete-confirmation",
      "terminal-close-confirmation",
      "quit-confirmation",
    ],
  },
  display: { title: msg("Display"), rows: ["usage-limits-show-used", "language", "time-format"] },
  composer: {
    title: msg("Composer"),
    rows: [
      "composer-rich-text",
      "send-shortcut",
      "resize-image-attachments",
      "skills-in-slash-menu",
    ],
  },
  "file-links": { title: msg("File links"), rows: ["file-link-open-target"] },
  activity: { title: msg("Activity"), rows: ["tool-call-visibility"] },
  "screen-reader": {
    title: msg("Screen reader"),
    rows: ["screen-reader-announcements", "screen-reader-window-title"],
  },
  "new-projects": {
    title: msg("New projects"),
    rows: ["add-project-starts-in", "ghq-clone-layout"],
  },
  "usage-limits": {
    title: msg("Usage limits"),
    rows: ["auto-resume-limited-threads", "snooze-limited-threads"],
  },
  "auto-settle": {
    title: msg("Auto-settle"),
    rows: [
      "auto-settle-merged-threads",
      "auto-settle-inactive-threads",
      "days-before-auto-settle",
      "keep-threads-with-pull-requests",
    ],
  },
  "text-generation": {
    title: msg("Text generation"),
    rows: [
      "text-generation-model",
      "prompt-suggestions",
      "thread-title-instructions",
      "response-streaming",
    ],
  },
  updates: {
    title: msg("Updates"),
    rows: ["provider-update-checks", "continue-threads-after-server-update"],
  },
  background: {
    title: msg("Background activity"),
    rows: [
      "background-activity",
      "keep-awake-while-agents-work",
      "memory-monitor",
      "heavy-run-queue",
      "git-fetch-interval",
    ],
  },
  "diagnostics-section": {
    title: msg("Diagnostics"),
    rows: ["agent-feedback", "problem-reports", "report-problem", "diagnostics"],
  },
  browser: {
    title: msg("Browsing"),
    rows: [
      "browser-profiles",
      "browser-default-profile",
      "browser-link-target",
      "browser-auto-show-floating-preview",
      "browser-search-engine",
      "browser-default-viewport",
      "browser-default-zoom",
      "browser-default-appearance",
    ],
  },
  "browser-recordings": {
    title: msg("Recordings"),
    rows: [
      "browser-recording-frame-rate",
      "browser-recording-key-presses",
      "browser-recording-mouse-presses",
    ],
  },
  "source-control-text-generation": {
    title: msg("Commits & pull requests"),
    rows: [
      "source-control-writing-style",
      "review-guides",
      "review-guide-model",
      "review-guide-instructions",
      "follow-change-request-templates",
      "source-control-writer-model",
    ],
  },
  "source-control-defaults": {
    title: msg("Repositories"),
    rows: ["automatic-pull", "remove-agent-credits-on-merge", "pull-request-merge-method"],
  },
  "project-defaults": {
    title: msg("New threads"),
    rows: [
      "project-defaults",
      "default-model",
      "fallback-model",
      "new-threads",
      "default-permissions",
    ],
  },
  "providers-advanced": {
    title: msg("Advanced"),
    rows: ["provider-auto-update", "provider-health-check-interval", "compact-idle-threads"],
  },
  "device-sources": {
    title: msg("Device sources"),
    rows: ["device-sources", "device-platform-support"],
  },
  appearance: { title: msg("Colors & themes"), rows: ["color-scheme", "theme"] },
  "appearance-interface": {
    title: msg("Interface"),
    rows: [
      "setting-appearance-contrast",
      "setting-glass-opacity",
      "shared-panel-width",
      "chat-width",
      "html-preview-width",
      "thread-details-items",
      "sidebar-row-layout",
      "effort-display",
      "math-rendering",
      "panel-animations",
      "environment-identification",
      "composer-context",
    ],
  },
  typography: {
    title: msg("Typography"),
    rows: [
      "interface-font",
      "prompt-font",
      "code-font",
      "terminal-font",
      "word-wrap",
      "separate-fonts",
      "font-smoothing",
    ],
  },
  "voice-transcription": {
    title: msg("Transcription"),
    rows: [
      "voice-transcription-destination",
      "speech-language",
      "speech-dictionary",
      "speech-post-processing",
      "voice-raw-audio",
      "voice-microphone",
      "microphone-test",
      "dictation-shortcut-mode",
      "speech-translate-to-english",
      "speech-silence-filtering",
      "remove-filler-words",
      "speech-streaming",
      "speech-hardware",
      "speech-models",
      "transcription-test",
      "speech-project-dictionary",
      "speech-cleanup-instructions",
      "speech-post-processing-model",
      "speech-correction-word",
    ],
  },
  "this-app": { title: msg("This app"), rows: ["local-environment"] },
  beta: {
    title: msg("Beta"),
    rows: [
      "thread-groups",
      "broadcast-mode",
      "thread-popout-windows",
      "guest-links",
      "workflows-beta",
      "background-compaction-beta",
      "keep-running-in-tray",
      "delete-old-tool-calls",
    ],
  },
  "ping-features": {
    title: pingFeaturesTitle,
    rows: PING_FEATURE_SWITCHES.map(({ feature }) => `ping-feature-${feature}` as const),
  },
  "hidden-settings": { title: hiddenSettingsTitle, rows: ["fold-background-updates"] },
  about: {
    title: msg("App"),
    rows: ["app-version", "update-track", "cli-command", "mobile-app", "welcome-page"],
  },
} satisfies Record<string, { title: string | Msg; rows: SettingsSearchItemId[] }>;

export function useSettingsSubsection() {
  const m = useMessages();
  return (id: keyof typeof SETTINGS_SUBSECTIONS) => ({
    id,
    title: m(SETTINGS_SUBSECTIONS[id].title),
  });
}

const headingByRow = new Map<string, string | Msg>(
  Object.values(SETTINGS_SUBSECTIONS).flatMap(({ title, rows }) =>
    rows.map((id) => [id, title] as const),
  ),
);

const SETTINGS_SEARCH_ITEMS = SETTINGS_ROWS.map((item: SettingsSearchItem) => {
  const heading = headingByRow.get(item.id);
  return heading ? { ...item, searchTerms: [heading, ...(item.searchTerms ?? [])] } : item;
});

const SEARCH_ITEMS_BY_ID = new Map(SETTINGS_SEARCH_ITEMS.map((item) => [item.id, item] as const));

const SETTINGS_CATEGORY_SCOPES: Readonly<Record<SettingsPath, SettingsSearchScope | null>> = {
  "/settings/diagnostics": "environment",
  "/settings/projects": "project",
  "/settings/general": null,
  "/settings/voice": null,
  "/settings/appearance": null,
  "/settings/chat": null,
  "/settings/diffs": null,
  "/settings/snap-shot": null,
  "/settings/keybindings": null,
  "/settings/providers": null,
  "/settings/threads": null,
  "/settings/browser": null,
  "/settings/devices": null,
  "/settings/tandem": null,
  "/settings/source-control": "environment-defaults",
  "/settings/worktrees": "project-defaults",
  "/settings/connections": "connections",
  "/settings/access": "connections",
  "/settings/secrets": null,
  "/settings/ping": null,
  "/settings/scheduled-tasks": null,
  "/settings/tools": null,
  "/settings/integrations": null,
  "/settings/maintenance": null,
  "/settings/labs": null,
  "/settings/about": null,
  "/settings/archived": "project-defaults",
};

const RENAMED_SETTINGS_PATHS: ReadonlyMap<string, SettingsPath> = new Map([
  ["/settings/storage", "/settings/maintenance"],
  ["/settings/beta", "/settings/labs"],
  ["/settings/messaging", "/settings/ping"],
]);
const SPLIT_SETTINGS_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/source-control",
  "/settings/connections",
  "/settings/labs",
  ...RENAMED_SETTINGS_PATHS.keys(),
]);
// Section anchors that moved but are not search results themselves.
const MOVED_SECTION_ANCHORS: ReadonlyMap<string, SettingsPath> = new Map([
  ["authorized-clients", "/settings/access"],
  ["text-generation", "/settings/threads"],
  ["about", "/settings/about"],
]);

/** Where an old settings link now lives. Its anchor finds the page its row moved to. */
export function movedSettingsPath(pathname: string, hash: string): SettingsPath | null {
  if (!SPLIT_SETTINGS_PATHS.has(pathname)) return null;
  const items: readonly SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS;
  const anchored = hash
    ? (items.find((item) => item.id === hash) ?? items.find((item) => item.targetId === hash))
    : undefined;
  const to =
    anchored?.to ?? MOVED_SECTION_ANCHORS.get(hash) ?? RENAMED_SETTINGS_PATHS.get(pathname) ?? null;
  return to === pathname ? null : to;
}

export function getSettingsSearchTargetScope(targetId: string) {
  const items: readonly SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS;
  const item =
    items.find((candidate) => candidate.id === targetId) ??
    items.find((candidate) => candidate.targetId === targetId);
  return item
    ? {
        title: item.title,
        scope: item.scope ?? SETTINGS_CATEGORY_SCOPES[item.to],
        ...(item.requiresThreadAutoSettlement ? { requiresThreadAutoSettlement: true } : {}),
        ...(item.agentFeedbackOnly ? { agentFeedbackOnly: true } : {}),
      }
    : null;
}

interface AutoSettlementSearchEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}

export function getThreadAutoSettlementSearchAvailability(
  environments: readonly AutoSettlementSearchEnvironment[],
  scope?: Pick<ResolvedSettingsScope, "kind" | "environmentIds">,
) {
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const eligibleEnvironmentIds = connected.map((environment) => environment.environmentId);
  const selected = connected.filter((environment) =>
    scope?.environmentIds.includes(environment.environmentId),
  );
  return {
    eligibleEnvironmentIds,
    isTargetAvailable:
      scope !== undefined &&
      scope.kind !== "unavailable" &&
      selected.length > 0 &&
      selected.every((environment) => eligibleEnvironmentIds.includes(environment.environmentId)),
  };
}

export function isSettingsSearchScopeAvailable(
  requiredScope: SettingsSearchScope | null,
  scopeKind: ResolvedSettingsScope["kind"],
): boolean {
  switch (requiredScope) {
    case null:
    case "connections":
      return true;
    case "environment":
    case "checkout":
      return requiredScope === scopeKind;
    case "project":
      return scopeKind === "project" || scopeKind === "checkout";
    case "environment-defaults":
      return scopeKind === "environment" || scopeKind === "all";
    case "project-defaults":
      return (
        scopeKind === "environment" ||
        scopeKind === "all" ||
        scopeKind === "project" ||
        scopeKind === "checkout"
      );
  }
}

function searchableSetting(id: SettingsSearchItemId): {
  readonly id: string;
  readonly title: string | Msg;
} {
  const { id: anchorId, title } = SEARCH_ITEMS_BY_ID.get(id)!;
  return { id: anchorId, title };
}

/** `searchableSetting` with its title in the active language, for spreading onto a row. */
export function useSearchableSetting() {
  const m = useMessages();
  return (id: SettingsSearchItemId) => {
    const setting = searchableSetting(id);
    return { ...setting, title: m(setting.title) };
  };
}

export function filterAvailableSettingsSearchItems(
  availability: SettingsSearchAvailability,
): ReadonlyArray<SettingsSearchItem> {
  const items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS;
  return items.filter(
    (item) =>
      (!item.cloudOnly || availability.hasCloudPublicConfig) &&
      (!item.environmentOnly || availability.hasEnvironment) &&
      (!item.providerSettingsOnly || availability.hasProviderSettingsEnvironment) &&
      (!item.localBackendManagementOnly || availability.canManageLocalBackend) &&
      (!item.localEnvironmentOnly || !availability.localEnvironmentDisabled) &&
      (!item.primaryEnvironmentOnly || availability.hasPrimaryEnvironment === true) &&
      (!item.wslAvailableOnly || availability.isWslSettingsRowVisible) &&
      (!item.requiresThreadAutoSettlement || availability.hasThreadAutoSettlement) &&
      (!item.managedTunnelOnly || availability.managedTunnelActive === true) &&
      (!item.peerLinksOnly || availability.hasPeerLinkHost === true) &&
      (!item.fastWorktreeCheckoutOnly ||
        availability.hasFastWorktreeCheckoutEnvironment === true) &&
      (!item.deleteOldToolCallsOnly || availability.hasDeleteOldToolCallsEnvironment === true) &&
      (!item.hiddenOnly || availability.hiddenSettingsVisible === true) &&
      (!item.agentFeedbackOnly || availability.hasAgentFeedbackEnvironment === true) &&
      (!item.desktopControlOnly || availability.hasDesktopControlEnvironment === true) &&
      (!item.tandemEnabledOnly || availability.hasTandemEnabledEnvironment === true) &&
      (!item.tandemTelemetryOnly || availability.hasTandemTelemetryEnvironment === true) &&
      (!item.textGeneratorsOnly || availability.hasTextGeneratorsEnvironment === true) &&
      (!item.secretProvidersOnly || availability.hasSecretProvidersEnvironment === true) &&
      (!item.pingShortcutsOnly || availability.hasPingShortcutsEnvironment === true) &&
      (!item.pingNotificationsOnly || availability.hasPingNotificationsEnvironment === true),
  );
}

/** The settings that exist on this platform and app channel. */
export function settingsForThisPlatform(
  items: ReadonlyArray<SettingsSearchItem>,
): ReadonlyArray<SettingsSearchItem> {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  return items.filter(
    (item) =>
      (isElectron || item.desktopOnly !== true) &&
      (!item.releaseChannelOnly || isElectron || HOSTED_APP_CHANNEL !== null) &&
      (!item.macOnly || isMacPlatform(platform)) &&
      (!item.nonMacOnly || !isMacPlatform(platform)) &&
      (!item.windowsOnly || isWindowsPlatform(platform)),
  );
}

function titleMatchRank(title: string, query: string, queryTokens: ReadonlyArray<string>): number {
  if (title === query) return 5;
  if (title.startsWith(query)) return 4;
  if (title.includes(query)) return 3;
  return queryTokens.every((token) => title.includes(token)) ? 2 : 0;
}

export function searchSettings(
  query: string,
  items: ReadonlyArray<SettingsSearchItem> = SETTINGS_SEARCH_ITEMS,
  translate: (message: string | Msg) => string = mSource,
): ReadonlyArray<SettingsSearchItem> {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length === 0) return [];
  const queryTokens = normalizedQuery.split(" ");

  return settingsForThisPlatform(items)
    .flatMap((item, index) => {
      const title = normalizeSearchText(mSource(item.title));
      // The title as displayed, so search also works in the active language.
      const displayedTitle = normalizeSearchText(translate(item.title));
      const navLabel = SETTINGS_NAV_LABELS[item.to];
      const displayedNavLabel = translate(navLabel);
      const fields = [
        title,
        normalizeSearchText(mSource(SETTINGS_SECTION_LABELS[item.to])),
        displayedTitle,
        normalizeSearchText(translate(SETTINGS_SECTION_LABELS[item.to])),
        normalizeSearchText(displayedNavLabel),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(mSource(term))),
        ...(item.searchTerms ?? []).map((term) => normalizeSearchText(translate(term))),
      ];
      if (!queryTokens.every((token) => fields.some((field) => field.includes(token)))) return [];

      const rank = Math.max(
        titleMatchRank(title, normalizedQuery, queryTokens),
        titleMatchRank(displayedTitle, normalizedQuery, queryTokens),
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

// These rows only exist with separate fonts on, so a search jump to one turns them on.
const ADVANCED_TYPOGRAPHY_TARGET_IDS: ReadonlySet<string> = new Set([
  "prompt-font",
  "terminal-font",
]);

export function isAdvancedTypographyTarget(targetId: string): boolean {
  return ADVANCED_TYPOGRAPHY_TARGET_IDS.has(targetId);
}

/**
 * Opens the persisted section a search result lives in before jumping to it, so
 * its row is mounted to scroll to. The terminal reads the same flag, so it must
 * stay on after the jump.
 */
export function revealSettingsSearchTarget(targetId: string): void {
  if (isAdvancedTypographyTarget(targetId)) {
    writeLocalStorageValue(TYPOGRAPHY_ADVANCED_STORAGE_KEY, true, false, Schema.Boolean);
  }
}
