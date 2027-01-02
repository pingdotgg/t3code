// Generated from apps/web/src/components/settings/settingsSearch.ts; desktop-only items carry `desktopOnly`.
// Keybinding rows are added at runtime from STATIC_KEYBINDING_COMMANDS.
// Every msg() keeps apps/web's text and $context byte for byte, so its translations apply.
// Plain-string search terms list host names, which stay English.
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import { hiddenSettingsTitle } from "@t3tools/client-runtime/hidden-settings";
import { PHONE_ALERT_HOLD_TITLE } from "@t3tools/client-runtime/phone-alert-hold";
import { languageSearchTerms } from "@t3tools/client-runtime/locales";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";

import { SUPPORTED_LOCALES } from "../../i18n/messages.ts";
import type { CoreSettingsSearchEntry } from "./CoreSettingsSearch.ts";

/** For settings that apply to every host. */
const SOURCE_CONTROL_HOST_LABELS = sourceControlClients.definitions
  .map((definition) => definition.label)
  .join(" ");
const SOURCE_CONTROL_HOST_TERMS = sourceControlClients.definitions
  .flatMap((definition) => [definition.label, ...(definition.searchKeywords ?? [])])
  .join(" ");

export const CORE_SETTINGS_SEARCH_INDEX: ReadonlyArray<CoreSettingsSearchEntry> = [
  {
    id: "storage-worktree-keep-when",
    title: msg("Keep worktrees with local changes"),
    to: "worktrees",
    scope: "project-defaults",
    targetId: "storage-worktrees",
    searchTerms: [
      msg(
        "any local files uncommitted changes edited tracked files ignored env build output cleanup",
      ),
    ],
  },
  {
    id: "storage-delete-now",
    title: msg("Delete now"),
    to: "maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("storage cleanup run now results report removed kept failed")],
  },
  {
    id: "storage-worktrees",
    title: msg("Worktree cleanup"),
    to: "worktrees",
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
    to: "worktrees",
    scope: "environment-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("worktree location folder directory path drive external disk"),
    ],
  },
  {
    id: "storage-artifacts",
    title: msg("Artifacts and logs"),
    to: "maintenance",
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
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("model workspace environments projects inheritance checkout")],
  },
  {
    id: "project-overview",
    title: msg("Project overview"),
    to: "projects",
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
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("new thread project provider reasoning effort")],
  },
  {
    id: "fallback-model",
    title: msg("Fallback model"),
    to: "threads",
    scope: "environment-defaults",
    searchTerms: [msg("fallback agent provider out of usage new threads")],
    requires: ["environmentOnly"],
  },
  {
    id: "default-permissions",
    title: msg("Permissions"),
    to: "threads",
    scope: "project-defaults",
    searchTerms: [
      msg("new thread default runtime mode supervised approvals auto accept edits full access"),
    ],
  },
  {
    id: "color-scheme",
    title: msg("Color scheme"),
    to: "appearance",
    targetId: "appearance",
    searchTerms: [msg("appearance light dark system mode")],
  },
  {
    id: "theme",
    title: msg("Themes"),
    to: "appearance",
    targetId: "appearance",
    searchTerms: [msg("appearance colors palette custom import")],
  },
  {
    id: "setting-appearance-contrast",
    title: msg("Contrast"),
    to: "appearance",
    searchTerms: [msg("colors borders interface")],
  },
  {
    id: "setting-glass-opacity",
    title: msg("Glass opacity"),
    to: "appearance",
    searchTerms: [msg("transparent transparency solid menus dialogs composer")],
  },
  {
    id: "diff-color-scheme",
    title: msg("Diff colors"),
    to: "diffs",
    searchTerms: [
      msg("red green blue orange additions deletions changes counts palette colorblind"),
    ],
  },
  {
    id: "shared-panel-width",
    title: msg("Shared panel width"),
    to: "appearance",
    searchTerms: [msg("right side panel diff changes browser resize size every all threads")],
  },
  {
    id: "chat-width",
    title: msg("Chat width"),
    to: "appearance",
    searchTerms: [msg("wide full width column layout messages composer monitor")],
  },
  {
    id: "html-preview-width",
    title: msg("HTML preview width"),
    to: "appearance",
    searchTerms: [msg("wide full width inline page render chart dashboard artifact centered")],
  },
  {
    id: "thread-details-items",
    title: msg("Thread details"),
    to: "appearance",
    searchTerms: [
      msg(
        "customize show hide panel card environment editor scripts branch pull request git changes servers automations lineage usage limits 5 hour weekly quota tokens context window",
      ),
    ],
  },
  {
    id: "sidebar-row-layout",
    title: msg("Sidebar thread rows"),
    to: "appearance",
    searchTerms: [
      msg(
        "customize layout sidebar thread row card line branch worktree environment machine project pull request issues terminals agents hide move",
      ),
    ],
  },
  {
    id: "effort-display",
    title: msg("Effort display"),
    to: "appearance",
    searchTerms: [msg("reasoning effort thinking bars graph word label level composer")],
  },
  {
    id: "math-rendering",
    title: msg("Render math"),
    to: "appearance",
    searchTerms: [msg("latex tex katex equations formulas markdown")],
  },
  { id: "panel-animations", title: msg("Panel animations"), to: "appearance" },
  {
    id: "environment-identification",
    title: msg("Environment identification"),
    to: "appearance",
    searchTerms: [msg("dev nightly latest channel artwork pill label hide none")],
  },
  {
    id: "interface-font",
    title: msg("Interface font"),
    to: "appearance",
    searchTerms: [msg("typography family size system sans")],
  },
  {
    id: "prompt-font",
    title: msg("Prompt font"),
    to: "appearance",
    searchTerms: [msg("typography family size composer input")],
  },
  {
    id: "code-font",
    title: msg("Code font"),
    to: "appearance",
    searchTerms: [
      msg("Monospace font"),
      msg("typography family size monospace code blocks diffs file previews"),
    ],
  },
  {
    id: "terminal-font",
    title: msg("Terminal font"),
    to: "appearance",
    searchTerms: [msg("typography family size monospace output")],
  },
  {
    id: "separate-fonts",
    title: msg("Separate fonts"),
    to: "appearance",
    searchTerms: [msg("typography advanced prompt code terminal font family size individually")],
  },
  {
    id: "font-smoothing",
    title: msg("Font smoothing"),
    to: "appearance",
    searchTerms: [msg("typography text grayscale anti aliasing macos thin")],
    requires: ["macOnly"],
  },
  {
    id: "word-wrap",
    title: msg("Word wrap"),
    to: "appearance",
    searchTerms: [msg("long lines code blocks diffs file previews")],
  },
  { id: "composer-context", title: msg("Composer context"), to: "appearance" },
  {
    id: "navigation-entries",
    title: msg("Navigation entries"),
    to: "general",
    searchTerms: [msg("hide show sidebar tabs pull requests issues usage")],
  },
  {
    id: "project-grouping",
    title: msg("Project grouping"),
    to: "general",
    searchTerms: [msg("combine matching repositories environments sidebar")],
  },
  {
    id: "project-order",
    title: msg("Project order"),
    to: "general",
    searchTerms: [msg("sort projects sidebar manual created recent")],
  },
  {
    id: "snooze-options",
    title: msg("Snooze options"),
    to: "threads",
    scope: "environment-defaults",
    searchTerms: [msg("snooze presets times later tonight tomorrow next week remind")],
    requires: ["environmentOnly"],
  },
  {
    id: "snooze-limited-threads",
    title: msg("Snooze until limits reset"),
    to: "threads",
    searchTerms: [msg("usage quota rate limit reset wake recover continue")],
  },
  {
    id: "auto-resume-limited-threads",
    title: msg("Resume after usage limits"),
    to: "threads",
    searchTerms: [msg("usage quota rate limit reset recover continue")],
  },
  {
    id: "working-shelf",
    title: msg("Working section"),
    to: "general",
    searchTerms: [msg("hide fold running monitoring threads inbox sidebar shelf")],
  },
  {
    id: "boring-sidebar",
    title: msg("Boring sidebar (group by project)"),
    to: "general",
    searchTerms: [msg("folders project tree classic sidebar")],
  },
  {
    id: "boring-sidebar-multiline",
    title: msg("Two-line folder rows"),
    to: "general",
    targetId: "boring-sidebar",
    searchTerms: [msg("boring sidebar folder rows multiline branch pull request details")],
  },
  {
    id: "thread-popout-windows",
    title: msg("Thread pop-out windows"),
    to: "labs",
    searchTerms: [msg("beta popout pop out detach floating standalone thread window")],
    requires: ["desktopOnly"],
  },
  {
    id: "thread-groups",
    title: msg("Thread groups"),
    to: "labs",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "beta group related threads sidebar machines add to group move to group organize by topic projects forks subagents",
      ),
    ],
  },
  {
    id: "broadcast-mode",
    title: msg("Broadcast mode"),
    to: "labs",
    searchTerms: [msg("streaming screen sharing privacy secrets")],
  },
  {
    id: "fold-background-updates",
    title: msg("Fold background updates"),
    to: "labs",
    searchTerms: [msg("beta collapse hide subagent review pull request watch status replies chat")],
    requires: ["hiddenSettingsOnly"],
  },
  {
    id: "tool-call-visibility",
    title: msg("Tool calls in chat"),
    to: "chat",
    searchTerms: [
      msg(
        "hide tool calls commands edits searches work log activity quiet chat zen final answers only",
      ),
    ],
  },
  {
    id: "screen-reader-announcements",
    title: msg("Screen reader announcements"),
    to: "chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator speech announce read aloud messages activity steps",
      ),
    ],
  },
  {
    id: "screen-reader-window-title",
    title: msg("Screen reader window title"),
    to: "chat",
    searchTerms: [
      msg(
        "accessibility a11y screen reader nvda jaws voiceover orca narrator window title tab title alt tab taskbar thread status order working approval",
      ),
    ],
  },
  {
    id: "guest-links",
    title: msg("Guest links"),
    to: "labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta share guest invite link teammate watch t3 connect tunnel")],
  },
  {
    id: "shared-threads",
    title: msg("Shared threads"),
    to: "access",
    searchTerms: [msg("guest link stop sharing revoke end access")],
  },
  {
    id: "workflows-beta",
    title: msg("Workflows"),
    to: "labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta workflow durable runs automation steps schedule webhook folder")],
  },
  {
    id: "background-compaction-beta",
    title: msg("Background compaction"),
    to: "labs",
    scope: "environment-defaults",
    searchTerms: [
      msg("beta compact compaction context window summarize pause codex claude pi opencode"),
    ],
  },
  {
    id: "worktree-fast-checkout",
    title: msg("Fast worktree checkout"),
    to: "worktrees",
    scope: "environment",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("fast worktree checkout clone apfs copy-on-write cache macos speed"),
    ],
    requires: ["fastWorktreeCheckoutOnly"],
  },
  {
    id: "delete-old-tool-calls",
    title: msg("Delete old tool calls"),
    to: "labs",
    scope: "environment-defaults",
    searchTerms: [msg("beta database size disk storage cleanup retention tool output reasoning")],
    requires: ["deleteOldToolCallsOnly"],
  },
  {
    id: "voice-transcription-destination",
    title: msg("Transcribe with"),
    to: "voice",
    searchTerms: [
      msg(
        "send microphone audio dictation destination speech voice stt transcription environment machine consent privacy cloud OpenAI Grok OpenRouter",
      ),
    ],
  },
  {
    id: "read-aloud",
    title: msg("Read aloud"),
    to: "voice",
    searchTerms: [
      msg("tts text to speech speak read aloud Grok OpenRouter ElevenLabs voice playback"),
    ],
  },
  {
    id: "voice-microphone",
    title: msg("Microphone"),
    to: "voice",
    searchTerms: [msg("mic input audio device order priority preferred")],
  },
  {
    id: "dictation-shortcut-mode",
    title: msg("Dictation shortcut"),
    to: "voice",
    searchTerms: [msg("Microphone"), msg("speech voice keyboard hotkey hold toggle auto")],
  },
  {
    id: "speech-language",
    title: msg("Transcription language"),
    to: "voice",
    searchTerms: [msg("speech voice translate english auto detect")],
  },
  {
    id: "speech-translate-to-english",
    title: msg("Translate to English"),
    to: "voice",
    searchTerms: [msg("Recognition")],
  },
  {
    id: "speech-dictionary",
    title: msg("Dictionary"),
    to: "voice",
    searchTerms: [
      msg("Your dictionary"),
      msg("speech voice transcription vocabulary names glossary alias"),
    ],
  },
  {
    id: "speech-project-dictionary",
    title: msg("Project dictionary"),
    to: "voice",
    scope: "project-defaults",
    searchTerms: [
      msg("Shared dictionary"),
      msg("speech voice transcription vocabulary shared dictionary team environment glossary"),
    ],
  },
  {
    id: "speech-cleanup-instructions",
    title: msg("Cleanup instructions"),
    to: "voice",
    searchTerms: [msg("Custom cleanup instructions")],
  },
  {
    id: "speech-post-processing-model",
    title: msg("Cleanup model"),
    to: "voice",
    scope: "environment-defaults",
    searchTerms: [msg("speech voice transcript cleanup provider model post-processing")],
  },
  {
    id: "speech-correction-word",
    title: msg("Correction cue"),
    to: "voice",
    searchTerms: [msg("Cleanup"), msg("speech voice cleanup sorry scratch that fix mistake")],
  },
  {
    id: "speech-silence-filtering",
    title: msg("Silence filtering"),
    to: "voice",
    searchTerms: [msg("Recognition"), msg("voice speech vad silero pauses noise")],
  },
  {
    id: "remove-filler-words",
    title: msg("Remove filler words"),
    to: "voice",
    searchTerms: [msg("Recognition"), msg("voice speech transcription hesitation um uh cleanup")],
  },
  {
    id: "speech-post-processing",
    title: msg("Clean up transcripts"),
    to: "voice",
    searchTerms: [
      msg("Cleanup"),
      msg("speech transcription polish clean provider prompt post-processing"),
    ],
  },
  {
    id: "voice-raw-audio",
    title: msg("Raw audio"),
    to: "voice",
    searchTerms: [
      msg("Attach a recording instead of transcribing it when the model supports audio."),
    ],
  },
  {
    id: "speech-models",
    title: msg("Transcription models"),
    to: "voice",
    searchTerms: [
      msg(
        "speech voice stt download whisper parakeet canary moonshine accuracy speed benchmark languages",
      ),
    ],
  },
  {
    id: "speech-hardware",
    title: msg("Transcription hardware and model unloading"),
    to: "voice",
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
    to: "voice",
    searchTerms: [
      msg("Recognition"),
      msg("speech voice stt advanced native live preview batch after stopping slow lag"),
    ],
  },
  {
    id: "microphone-test",
    title: msg("Test microphone"),
    to: "voice",
    searchTerms: [msg("test mic audio playback loopback record input level")],
  },
  {
    id: "transcription-test",
    title: msg("Test model"),
    to: "voice",
    searchTerms: [msg("test voice speech model transcription recognition")],
  },
  {
    id: "auto-settle-inactive-threads",
    title: msg("Auto-settle inactive threads"),
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("sidebar inactivity days no activity automatically")],
    requires: ["requiresThreadAutoSettlement"],
  },
  {
    id: "compact-idle-threads",
    title: msg("Compact idle threads"),
    to: "providers",
    scope: "environment-defaults",
    searchTerms: [msg("claude context compaction idle cache tokens usage summary resume")],
  },
  {
    id: "auto-settle-merged-threads",
    title: msg("Auto-settle merged threads"),
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("pull request merge closed automatically sidebar")],
    requires: ["requiresThreadAutoSettlement"],
  },
  {
    id: "keep-threads-with-pull-requests",
    title: msg("Keep threads with a PR"),
    to: "threads",
    scope: "project-defaults",
    targetId: "auto-settle-inactive-threads",
    searchTerms: [msg("pull request inactivity auto-settle merge close sidebar")],
    requires: ["requiresThreadAutoSettlement"],
  },
  {
    id: "days-before-auto-settle",
    title: msg("Days of inactivity before auto-settle"),
    to: "threads",
    scope: "project-defaults",
    targetId: "auto-settle-inactive-threads",
    searchTerms: [msg("thread timeout activity sidebar")],
    requires: ["requiresThreadAutoSettlement"],
  },
  {
    id: "thread-notifications",
    title: msg("Thread notifications"),
    to: "general",
    searchTerms: [msg("notification sound alert completion input approval desktop")],
  },
  {
    id: "notifications-only-when-needed",
    title: msg("Only when a thread needs you"),
    to: "general",
    searchTerms: [msg("notification sound quiet completion finished approval input failure")],
  },
  {
    id: "phone-alert-hold",
    title: PHONE_ALERT_HOLD_TITLE,
    to: "general",
    searchTerms: [msg("mobile push notification delay quiet mute read active desk away")],
    requires: ["phoneAlertHoldOnly"],
  },
  {
    id: "host-request-notifications",
    title: msg("T3 Connect join requests"),
    to: "general",
    searchTerms: [msg("Add machine")],
    requires: ["desktopOnly"],
  },
  {
    id: "in-app-notifications",
    title: msg("In-app notifications"),
    to: "general",
    searchTerms: [msg("notification toast popup completion input approval failure")],
  },
  {
    id: "telemetry",
    title: msg("Telemetry"),
    to: "general",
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
    to: "general",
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
    to: "general",
    searchTerms: [msg("usage limits bars direction used remaining quota percent")],
  },
  {
    id: "time-format",
    title: msg("Time format"),
    to: "general",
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
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("output token paragraph buffered wait turn legacy")],
  },
  {
    id: "hide-whitespace-changes",
    title: msg("Hide whitespace changes"),
    to: "diffs",
    searchTerms: [msg("diff ignore spaces edits default")],
  },
  {
    id: "default-diff-file-state",
    title: msg("Default diff file state"),
    to: "diffs",
    searchTerms: [msg("collapsed expanded collapse expand files pull request pr code tab")],
  },
  {
    id: "diff-layout",
    title: msg("Diff layout"),
    to: "diffs",
    searchTerms: [msg("stacked split side by side unified inline view")],
  },
  {
    id: "proactive-panels",
    title: msg("Open pull requests and changes panels proactively"),
    to: "diffs",
    searchTerms: [
      msg("proactive automatically open diff pull request pr right panel agent completion"),
    ],
  },
  {
    id: "skills-in-slash-menu",
    title: msg("Show skills in slash menu"),
    to: "chat",
    searchTerms: [msg("command menu dollar $ slash /")],
  },
  {
    id: "composer-rich-text",
    title: msg("Rich text composer"),
    to: "chat",
    searchTerms: [msg("composer rich text tiptap bold italic markdown styled wysiwyg")],
  },
  {
    id: "send-shortcut",
    title: msg("Send shortcut"),
    to: "chat",
    searchTerms: [msg("enter return command ctrl multiline prompt new line composer")],
  },
  {
    id: "resize-image-attachments",
    title: msg("Resize image attachments"),
    to: "chat",
    searchTerms: [
      msg("downscale scale 2000px original full resolution photo screenshot upload composer"),
    ],
  },
  {
    id: "follow-up-behavior",
    title: msg("Follow-up behavior"),
    to: "chat",
    searchTerms: [
      msg("Follow-ups"),
      msg("queue steer running turn send default behavior composer"),
    ],
  },
  {
    id: "open-threads-at-last-user-message",
    title: msg("Open threads at your last message"),
    to: "chat",
    searchTerms: [
      msg("Opening threads"),
      msg("scroll position anchor jump bottom end last message reply start reading"),
    ],
  },
  {
    id: "file-link-open-target",
    title: msg("Open file links in"),
    to: "chat",
    searchTerms: [msg("click file path chip preview dialog popup modal right panel side panel")],
  },
  {
    id: "side-thread-open-target",
    title: msg("Open subagents and side chats in"),
    to: "chat",
    searchTerms: [
      msg("Subagents and side chats"),
      msg(
        "subagent side chat linked thread click right panel side panel main view command ctrl middle click",
      ),
    ],
  },
  {
    id: "provider-update-checks",
    title: msg("Provider update checks"),
    to: "maintenance",
    scope: "environment-defaults",
    searchTerms: [
      msg(
        "installed cli versions newer available codex claude cursor grok fx kiro opencode copilot",
      ),
    ],
  },
  {
    id: "continue-threads-after-server-update",
    title: msg("Continue threads after restarts"),
    to: "maintenance",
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
    to: "maintenance",
    scope: "environment-defaults",
    searchTerms: [msg("caffeinate sleep prevent stay awake power laptop lid inhibit")],
  },
  {
    id: "background-activity",
    title: msg("Background activity"),
    to: "maintenance",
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
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("default workspace mode draft local worktree")],
  },
  {
    id: "worktree-submodules",
    title: msg("Submodules"),
    to: "worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("git submodule init recursive top-level none worktree t3.json"),
    ],
  },
  {
    id: "start-from-origin",
    title: msg("Start from remote"),
    to: "worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg({ context: "settings section about creating worktrees" })`Creation`,
      msg("new worktrees start remote origin latest fetched branch local"),
    ],
  },
  {
    id: "add-project-starts-in",
    title: msg("Projects folder"),
    to: "threads",
    scope: "environment-defaults",
    searchTerms: [msg("base directory folder browser path home")],
  },
  {
    id: "ghq-clone-layout",
    title: msg("Clone into host folders"),
    to: "threads",
    scope: "environment-defaults",
    searchTerms: [msg("ghq clone destination host owner repository root layout")],
  },
  {
    id: "unpin-confirmation",
    title: msg("Unpin confirmation"),
    to: "general",
    searchTerms: [msg("ask before thread pinned section")],
  },
  {
    id: "archive-confirmation",
    title: msg("Archive confirmation"),
    to: "general",
    searchTerms: [msg("ask before thread second click inline action")],
  },
  {
    id: "delete-confirmation",
    title: msg("Delete confirmation"),
    to: "general",
    searchTerms: [msg("ask before thread chat history")],
  },
  {
    id: "terminal-close-confirmation",
    title: msg("Terminal close confirmation"),
    to: "general",
    searchTerms: ["ask before delete stop process shell console history"],
  },
  {
    id: "quit-confirmation",
    title: msg("Quit shortcut"),
    to: "general",
    searchTerms: [msg("confirmation desktop app exit direct hold double click press twice")],
    requires: ["desktopOnly"],
  },
  {
    id: "text-generation-model",
    title: msg("Text generation model"),
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles source control content default provider")],
  },
  {
    id: "prompt-suggestions",
    title: msg("Suggest next prompt"),
    to: "threads",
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
    to: "threads",
    scope: "project-defaults",
    searchTerms: [msg("generated thread titles prompt custom style naming rename regenerate")],
  },
  {
    id: "app-version",
    title: msg("Version"),
    to: "about",
    searchTerms: [msg("about check for updates download install upgrade release")],
  },
  {
    id: "update-track",
    title: msg("Update track"),
    to: "about",
    searchTerms: [msg("release channel stable latest nightly prerelease")],
    requires: ["releaseChannelOnly"],
  },
  {
    id: "cli-command",
    title: msg("t3 command"),
    to: "about",
    searchTerms: [msg("cli terminal shell path install command line")],
    requires: ["desktopOnly"],
  },
  {
    id: "mobile-app",
    title: msg("Mobile app"),
    to: "about",
    searchTerms: [msg("phone tablet iPhone iPad iOS Android App Store Google Play QR")],
  },
  {
    id: "welcome-page",
    title: msg("Welcome page"),
    to: "about",
    searchTerms: [msg("onboarding setup first run getting started agents import projects")],
    requires: ["primaryEnvironmentOnly"],
  },
  {
    id: "privacy-policy",
    title: msg("Privacy policy"),
    to: "about",
    searchTerms: [msg("Legal"), msg("telemetry analytics usage data tracking legal opt out")],
  },
  {
    id: "telemetry-export",
    title: msg("OpenTelemetry export"),
    to: "diagnostics",
    scope: "environment",
    targetId: "telemetry-export",
    searchTerms: [msg("OTel OTLP telemetry export endpoints logs traces metrics Grafana")],
  },
  {
    id: "diagnostics",
    title: msg("Diagnostics"),
    to: "maintenance",
    searchTerms: [
      msg("Trace Diagnostics"),
      msg("Span Logs"),
      msg("logs traces processes resource history failures spans cpu memory"),
      msg("Live Processes"),
      msg("Latest Failures"),
      msg("Most Common Failures"),
      msg("Slowest Spans"),
      msg("Top Span Names"),
    ],
  },
  {
    id: "agent-feedback",
    title: msg("Agent feedback"),
    to: "maintenance",
    scope: "environment-defaults",
    searchTerms: [
      msg("report bug problem t3 team send feedback agents tools automatic when i ask"),
    ],
    requires: ["agentFeedbackOnly"],
  },
  {
    id: "open-source-licenses",
    title: msg("Open source licenses"),
    to: "about",
    searchTerms: [msg("Legal"), msg("Third-party notices")],
  },
  {
    id: "keybindings",
    title: msg("Keybindings"),
    to: "keybindings",
    searchTerms: [msg("keyboard shortcuts hotkeys commands bindings json")],
  },
  {
    id: "snap-shot-enabled",
    title: msg("SnapShots"),
    to: "snap-shot",
    searchTerms: [msg("window capture screenshot")],
  },
  {
    id: "snap-shot-accessibility",
    title: msg("Include app text"),
    to: "snap-shot",
    targetId: "snap-shot-enabled",
    searchTerms: [
      msg("capture accessibility data text UI structure elements privacy omit agent context"),
    ],
  },
  {
    id: "snap-shot-shortcut",
    title: msg("Capture shortcut"),
    to: "snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-sound",
    title: msg("Capture sound"),
    to: "snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-flash",
    title: msg("Capture flash"),
    to: "snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "snap-shot-animations",
    title: msg("Capture animations"),
    to: "snap-shot",
    targetId: "snap-shot-enabled",
  },
  {
    id: "providers",
    title: msg("Providers"),
    to: "providers",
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
    to: "providers",
    searchTerms: [
      msg(
        "usage providers CLIProxyAPI CLI proxy hub HTTP quota subscription limits management key bearer token add edit remove",
      ),
    ],
    requires: ["providerSettingsOnly"],
  },
  {
    id: "text-generators",
    title: msg("Text generators"),
    to: "providers",
    searchTerms: [
      msg(
        "model api api key openai openrouter anthropic ollama lm studio custom endpoint base url thread titles commit messages",
      ),
    ],
    requires: ["providerSettingsOnly", "textGeneratorsOnly"],
  },
  {
    id: "provider-auto-update",
    title: msg("Automatically update provider CLIs"),
    to: "providers",
    requires: ["providerSettingsOnly"],
  },
  {
    id: "provider-health-check-interval",
    title: msg("Health check interval"),
    to: "providers",
    searchTerms: [
      msg("refresh availability versions auth state models background probes seconds off"),
    ],
    requires: ["providerSettingsOnly"],
  },
  { id: "scheduled-tasks", title: msg("Scheduled tasks"), to: "scheduled-tasks" },
  {
    id: "mcp-servers",
    title: msg("MCP servers"),
    to: "tools",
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
    to: "browser",
    scope: "project-defaults",
    searchTerms: [
      msg("Agent access"),
      msg("allow disable enable open drive preview tools sessions project override"),
    ],
  },
  {
    id: "device-sources",
    title: msg("Device sources"),
    to: "devices",
    searchTerms: [
      msg(
        "device hosts ssh remote mac mini identity key connection eas expo cloud simlock pool gateway local simulators",
      ),
    ],
  },
  {
    id: "agent-device-access",
    title: msg("Agents can use devices"),
    to: "devices",
    targetId: "devices",
    searchTerms: [msg("allow simulator emulator ios android drive tools sessions")],
  },
  {
    id: "device-hub",
    title: msg("Use devices"),
    to: "devices",
    targetId: "devices",
    searchTerms: [msg("device hub simulator emulator ios android install start version")],
  },
  {
    id: "device-platform-support",
    title: msg("Local simulators"),
    to: "devices",
    targetId: "device-sources",
    searchTerms: [msg("simulator support xcode android studio sdk avd runtime")],
  },
  { id: "browser-profiles", title: msg("Browser profiles"), to: "browser", targetId: "browser" },
  {
    id: "browser-default-profile",
    title: msg("Default browser profile"),
    to: "browser",
    targetId: "browser-profiles",
  },
  {
    id: "browser-default-viewport",
    title: msg("Default browser viewport"),
    to: "browser",
    searchTerms: [msg("preview size width height device desktop mobile rotate")],
  },
  {
    id: "browser-default-zoom",
    title: msg("Default browser zoom"),
    to: "browser",
    searchTerms: [msg("preview page scale tabs percent")],
  },
  {
    id: "browser-default-appearance",
    title: msg("Default browser appearance"),
    to: "browser",
    searchTerms: [msg("preview color scheme light dark system os")],
  },
  {
    id: "browser-recording-frame-rate",
    title: msg("Browser recording frame rate"),
    to: "browser",
  },
  {
    id: "browser-recording-key-presses",
    title: msg("Show key presses in recordings"),
    to: "browser",
    searchTerms: [msg("browser preview keyboard shortcuts keystrokes overlay capture")],
  },
  {
    id: "browser-recording-mouse-presses",
    title: msg("Show mouse presses in recordings"),
    to: "browser",
    searchTerms: [msg("browser preview clicks buttons drag overlay capture")],
  },
  {
    id: "browser-link-target",
    title: msg("Open links in"),
    to: "browser",
    searchTerms: [msg("links default browser in-app browser external open")],
  },
  {
    id: "browser-search-engine",
    title: msg("Search engine"),
    to: "browser",
    searchTerms: [
      msg("Custom search URL"),
      msg("address bar duckduckgo google bing brave kagi ecosia custom url"),
    ],
  },
  {
    id: "pull-request-links-open-in-app",
    title: msg("Open pull requests in T3 Code"),
    to: "diffs",
    searchTerms: [
      `pr commit links ${SOURCE_CONTROL_HOST_LABELS} browser external click default pull request view panel`,
    ],
  },
  {
    id: "browser-auto-show-floating-preview",
    title: msg("Auto-show floating preview"),
    to: "browser",
    searchTerms: [msg("agent opens browser device simulator pop into view hide")],
  },
  {
    id: "automatic-pull",
    title: msg("Automatically pull"),
    to: "source-control",
    scope: "project-defaults",
    searchTerms: [msg("auto pull default branch current checkout fast forward upstream")],
  },
  {
    id: "remove-agent-credits-on-merge",
    title: msg("Remove agent credits when merging"),
    to: "source-control",
    scope: "project-defaults",
    searchTerms: [
      `pull request ${SOURCE_CONTROL_HOST_LABELS} squash co-authored-by attribution claude codex generated`,
    ],
  },
  {
    id: "pull-request-merge-method",
    title: msg("Default merge method"),
    to: "source-control",
    scope: "project-defaults",
    searchTerms: [msg("pull request merge squash rebase last selected")],
  },
  {
    id: "issue-trackers",
    title: msg("Issue trackers"),
    to: "source-control",
    scope: "environment-defaults",
    searchTerms: [msg("linear jira issues tracker team api key connect bind project")],
  },
  {
    id: "source-control",
    title: msg("Source control"),
    to: "source-control",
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
    to: "maintenance",
    scope: "environment-defaults",
    targetId: "background-activity",
    searchTerms: [
      msg("automatic remote branch refresh background credentials security keys seconds off"),
    ],
    requires: ["environmentOnly"],
  },
  {
    id: "worktree-branch-naming",
    title: msg("Worktree branch naming"),
    to: "worktrees",
    scope: "project-defaults",
    searchTerms: [
      msg("Branch prefix"),
      msg("Branch naming instructions"),
      msg("static semantic prefix custom prompt instructions feat fix refactor chore"),
    ],
    requires: ["environmentOnly"],
  },
  // Each host's own settings: its accounts and token, or the fields of its settings form.
  ...sourceControlClients.definitions.flatMap(
    (definition): ReadonlyArray<CoreSettingsSearchEntry> => {
      if (!definition.settings) return [];
      const names = [
        sourceControlProviderName(definition.kind),
        ...(definition.searchKeywords ?? []),
      ].join(" ");
      const { credentials } = definition;
      return [
        {
          id: `source-control-host-${definition.kind}`,
          title: credentials
            ? msg`${{ label: sourceControlProviderName(definition.kind) }} accounts and token`
            : msg`${{ label: sourceControlProviderName(definition.kind) }} credentials`,
          to: "source-control",
          searchTerms: [
            credentials
              ? `${names} ${credentials.cliName} account login user host switch multiple accounts disable sign in token personal access token pat api key credential`
              : `${names} ${Object.keys(definition.settings.fields).join(" ")} token credentials sign in`,
          ],
          requires: ["environmentOnly"],
        },
      ];
    },
  ),
  {
    id: "source-control-writing-style",
    title: msg("Commit and pull request writing"),
    to: "source-control",
    searchTerms: [
      msg(
        "repository conventions conventional commits custom instructions commit messages change pr pull request merge request titles descriptions body style prompt write my own",
      ),
    ],
    requires: ["environmentOnly"],
    scope: "project-defaults",
  },
  {
    id: "follow-change-request-templates",
    title: msg("Follow pull request templates"),
    to: "source-control",
    searchTerms: [
      msg("repository pr pull request merge request change request description structure"),
    ],
    requires: ["environmentOnly"],
    scope: "project-defaults",
  },
  {
    id: "source-control-writer-model",
    title: msg("Source control writer model"),
    to: "source-control",
    scope: "project-defaults",
    searchTerms: [
      msg("override generated commit change request pr titles descriptions branch bookmark"),
    ],
    requires: ["environmentOnly"],
  },
  {
    id: "review-guides",
    title: msg("Review guides (beta)"),
    to: "source-control",
    searchTerms: [msg("pull request pr guided review guide tour beta experimental")],
    requires: ["environmentOnly"],
  },
  {
    id: "review-guide-model",
    title: msg("Review guide model"),
    to: "source-control",
    scope: "project-defaults",
    targetId: "review-guides",
    searchTerms: [msg("pull request pr guided review guide brief maintainer")],
    requires: ["environmentOnly"],
  },
  {
    id: "review-guide-instructions",
    title: msg("Review guide instructions"),
    to: "source-control",
    scope: "project-defaults",
    targetId: "review-guides",
    searchTerms: [msg("pull request pr guided review guide preferences taste prompt custom")],
    requires: ["environmentOnly"],
  },
  {
    id: "project-actions",
    title: msg("Actions"),
    to: "projects",
    scope: "project-defaults",
    searchTerms: [msg("commands scripts setup run dev server checkout worktree t3.json import")],
  },
  {
    id: "project-repositories",
    title: msg("Repositories"),
    to: "projects",
    searchTerms: [msg("tracked folders multi repo workspace code-workspace rescan add folder")],
  },
  {
    id: "all-clients",
    title: msg("Clients on every environment"),
    to: "access",
    searchTerms: [msg("devices browsers sessions access revoke last connected everywhere")],
  },
  {
    id: "environment-icon",
    title: msg("Environment icon"),
    to: "access",
    targetId: "connections-environment",
    searchTerms: [msg("machine glyph sidebar mac mini studio laptop desktop server cloud vm")],
  },
  {
    id: "local-environment",
    title: msg("Local environment"),
    to: "connections",
    searchTerms: [msg("turn off on disable enable local server agents remote only restart")],
    requires: ["desktopOnly"],
  },
  {
    id: "network-access",
    title: msg("Network access"),
    to: "access",
    targetId: "connections-environment",
    searchTerms: [msg("expose backend remote pairing local machine interfaces host restart")],
    requires: ["localBackendManagementOnly"],
  },
  {
    id: "tailscale-https",
    title: msg("Tailscale HTTPS"),
    to: "access",
    targetId: "connections-environment",
    searchTerms: [msg("serve magicdns endpoint remote secure network")],
    requires: ["desktopOnly", "localBackendManagementOnly"],
  },
  {
    id: "wsl-backend",
    title: msg("WSL backend"),
    to: "access",
    searchTerms: [
      msg(
        "windows subsystem linux distro second server projects stop windows backend restart wsl only",
      ),
    ],
    requires: ["desktopOnly", "windowsOnly", "localBackendManagementOnly", "wslAvailableOnly"],
  },
  {
    id: "t3-connect",
    title: msg("T3 Connect"),
    to: "access",
    targetId: "access-settings",
    searchTerms: [msg("managed tunnel cloud other devices remote tunnels limit t3 chat")],
    requires: ["localEnvironmentOnly", "desktopOnly", "cloudOnly"],
  },
  {
    id: "mcp-url",
    title: msg("MCP URL"),
    to: "access",
    targetId: "connections-environment",
    searchTerms: [msg("outside agents chatgpt claude codex hosted bot oauth server address copy")],
    requires: ["localEnvironmentOnly"],
  },
  {
    id: "connect-device-approval",
    title: msg("Require approval for new devices"),
    to: "access",
    targetId: "access-settings",
    searchTerms: [
      msg("t3 connect devices approve deny trust revoke pairing code security account"),
    ],
    requires: ["cloudOnly", "managedTunnelOnly"],
  },
  {
    id: "hold-webhooks-while-offline",
    title: msg("Hold webhooks while offline"),
    to: "access",
    targetId: "access-settings",
    searchTerms: [msg("webhook automations offline queue mailbox t3 connect")],
    requires: ["cloudOnly", "localEnvironmentOnly", "managedTunnelOnly"],
  },
  {
    id: "publish-agent-activity",
    title: msg("Publish agent activity"),
    to: "access",
    targetId: "access-settings",
    searchTerms: [msg("mobile push notifications live activities cloud tunnel")],
    requires: ["cloudOnly", "localEnvironmentOnly"],
  },
  {
    id: "preview-tunnel",
    title: msg("Preview tunnel"),
    to: "access",
    targetId: "access-settings",
    searchTerms: [
      msg("localhost loopback port forwarding open on this device browser tabs stream security"),
    ],
  },
  {
    id: "connections-environment",
    title: msg("This machine"),
    to: "access",
    searchTerms: [
      msg(
        "connections server backend local remote access administrative permissions scope pairing links qr code authorized clients sessions revoke endpoint",
      ),
    ],
  },
  {
    id: "linked-environments",
    title: msg("Linked environments"),
    to: "connections",
    targetId: "linked-environments",
    searchTerms: [msg("link peer another machine vps agents work there handoff pairing code")],
    requires: ["peerLinksOnly"],
  },
  {
    id: "remote-environments",
    title: msg("Environments"),
    to: "connections",
    targetId: "remote-environments",
    searchTerms: [msg("add pair backend host code ssh config agent tunnel saved t3 connect")],
  },
  {
    id: "load-balancing",
    title: msg("Load balancing"),
    to: "connections",
    searchTerms: [
      msg(
        "automatic machine environment resources cpu memory capacity preference weight shared projects",
      ),
    ],
  },
  {
    id: "pull-request-routing",
    title: msg("Pull request sharing"),
    to: "connections",
    searchTerms: [
      `pull request routing trusted environments shared credentials permissions read actions source control ${SOURCE_CONTROL_HOST_LABELS}`,
    ],
  },
  {
    id: "secret-providers",
    title: msg("Secret providers"),
    to: "secrets",
    searchTerms: [msg("1password vault credentials api key")],
    requires: ["secretProvidersOnly"],
  },
  {
    id: "secret-providers-add",
    title: msg("Add secret provider"),
    to: "secrets",
    targetId: "secret-providers",
    searchTerms: [msg("new 1password vault op cli account")],
    requires: ["secretProvidersOnly"],
  },
  {
    id: "archive",
    title: msg("Archived threads"),
    to: "archived",
    searchTerms: [msg("restore reopen deleted history projects")],
  },
];

/** Section headings and the rows under them, as apps/web's SETTINGS_SUBSECTIONS: search finds each row by its heading. */
export const CORE_SETTINGS_SUBSECTIONS: Readonly<
  Record<string, { readonly title: Marked; readonly rows: ReadonlyArray<string> }>
> = {
  notifications: {
    title: msg("Notifications"),
    rows: [
      "thread-notifications",
      "notifications-only-when-needed",
      "phone-alert-hold",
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
    rows: ["background-activity", "keep-awake-while-agents-work", "git-fetch-interval"],
  },
  "diagnostics-section": { title: msg("Diagnostics"), rows: ["agent-feedback", "diagnostics"] },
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
      "delete-old-tool-calls",
    ],
  },
  "hidden-settings": { title: hiddenSettingsTitle, rows: ["fold-background-updates"] },
  about: {
    title: msg("App"),
    rows: ["app-version", "update-track", "cli-command", "mobile-app", "welcome-page"],
  },
};
