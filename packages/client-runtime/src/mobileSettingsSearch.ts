import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, type Msg, msg } from "gt-i18n";

type MobileClient = "react-native" | "nitro";

/** The pages of the mobile Settings list that hold single settings. */
export type MobileSettingsPage =
  | "notifications"
  | "general"
  | "appearance"
  | "thread-rows"
  | "chat"
  | "keyboard"
  | "voice"
  | "threads"
  | "source-control"
  | "worktrees"
  | "maintenance"
  | "labs"
  | "about";

interface MobileSetting {
  readonly page: MobileSettingsPage;
  /** Exactly the title of its section or row: the page scrolls to what has this title. */
  readonly title: string | Msg;
  readonly terms?: ReadonlyArray<string | Msg>;
  /** Only this app has it. */
  readonly only?: MobileClient;
}

const beta = (feature: string | Msg, m: M) => msg`Beta: ${{ feature: m(feature) }}`;

const mobileSettings = (m: M): ReadonlyArray<MobileSetting> => [
  { page: "notifications", title: msg("Device Notifications"), terms: [msg("Notifications")] },
  { page: "notifications", title: msg("Only when a thread needs you") },
  {
    page: "general",
    title: msg("Language"),
    terms: [
      msg({ context: "settings search keyword" })`locale`,
      msg({ context: "settings search keyword" })`translation`,
    ],
  },
  { page: "general", title: msg("Project grouping") },
  { page: "general", title: msg("Working section") },
  { page: "general", title: msg("Use last project"), terms: [msg("New threads")] },
  {
    page: "appearance",
    title: msg("Color scheme"),
    terms: [
      msg({ context: "settings search keyword" })`dark mode`,
      msg({ context: "settings search keyword" })`light mode`,
    ],
  },
  {
    page: "appearance",
    title: msg("Themes"),
    terms: [msg({ context: "settings search keyword" })`colors`],
  },
  {
    page: "appearance",
    title: msg("Tool calls in chat"),
    terms: [
      msg({ context: "settings search keyword" })`zen`,
      msg({ context: "settings search keyword" })`work log`,
    ],
  },
  {
    page: "appearance",
    title: msg("Text size"),
    terms: [msg({ context: "settings search keyword" })`font size`],
  },
  { page: "appearance", title: msg({ context: "settings row for the app typeface" })`Font` },
  {
    page: "appearance",
    title: msg({
      context: "settings row for the typeface of code, diffs, and the terminal",
    })`Monospace font`,
  },
  { page: "appearance", title: msg("Render math"), only: "react-native" },
  {
    page: "appearance",
    title: msg("Code & Diffs"),
    terms: [msg({ context: "settings search keyword" })`font size`],
  },
  { page: "appearance", title: msg("Word break") },
  {
    page: "appearance",
    title: msg({ context: "settings section for the terminal" })`Terminal`,
    terms: [msg({ context: "settings search keyword" })`font size`],
  },
  {
    page: "appearance",
    title: msg("Show usage consumed"),
    terms: [
      msg({ context: "settings search keyword" })`usage limits`,
      msg({ context: "settings search keyword" })`usage bars`,
      msg({ context: "settings search keyword" })`quota`,
    ],
  },
  { page: "thread-rows", title: msg("Row height") },
  { page: "thread-rows", title: msg("Swipe actions"), terms: [msg("Full swipe")] },
  {
    page: "chat",
    title: msg("While the agent is running"),
    terms: [
      msg({ context: "settings search keyword" })`follow-ups`,
      msg({ context: "settings search keyword" })`queue`,
      msg({ context: "settings search keyword" })`steer`,
    ],
  },
  {
    page: "chat",
    title: msg("Open threads at your last message"),
    terms: [msg("Opening threads")],
  },
  {
    page: "chat",
    title: msg("Resize image attachments"),
    terms: [
      msg({ context: "settings search keyword" })`downscale`,
      msg({ context: "settings search keyword" })`full resolution`,
      msg({ context: "settings search keyword" })`2000px`,
    ],
  },
  {
    page: "chat",
    title: msg("Streaming haptics"),
    terms: [
      msg({ context: "settings search keyword" })`vibration`,
      msg({ context: "settings search keyword" })`vibrate`,
    ],
  },
  {
    page: "keyboard",
    title: msg("Return key"),
    terms: [
      msg({ context: "settings search keyword" })`send message`,
      msg({ context: "settings search keyword" })`new line`,
    ],
  },
  {
    page: "voice",
    title: msg("Enable dictation"),
    terms: [msg({ context: "settings search keyword" })`transcription`],
  },
  { page: "voice", title: msg("Transcribe on") },
  { page: "voice", title: msg("Raw audio") },
  {
    page: "voice",
    title: msg("Read aloud"),
    terms: [
      msg({ context: "settings search keyword" })`text to speech`,
      msg("Speech provider"),
      msg("Background playback"),
      msg("Skip code blocks"),
    ],
    only: "react-native",
  },
  { page: "threads", title: msg("Default workspace"), terms: [msg("New worktree")] },
  {
    page: "threads",
    title: msg("Default permissions"),
    terms: [msg({ context: "settings search keyword" })`access`],
  },
  { page: "threads", title: msg("Response streaming") },
  {
    page: "threads",
    title: msg("Suggest next prompt"),
    terms: [
      msg({ context: "settings search keyword" })`tab complete`,
      msg({ context: "settings search keyword" })`autocomplete`,
    ],
  },
  { page: "threads", title: msg("Agent browser access"), terms: [msg("Preview browser")] },
  {
    page: "threads",
    title: msg("Resume after usage limits"),
    terms: [msg({ context: "settings search keyword" })`auto-resume`],
  },
  { page: "threads", title: msg("Snooze until limits reset"), terms: [msg("Usage limits")] },
  { page: "threads", title: msg("Auto-settle merged threads") },
  { page: "threads", title: msg("Auto-settle inactive threads") },
  {
    page: "source-control",
    title: msg("Remove agent credits when merging"),
    terms: [msg("Pull requests")],
  },
  { page: "source-control", title: msg("Automatically pull"), terms: [msg("Default branch")] },
  { page: "source-control", title: msg("Clone into host folders"), terms: ["ghq"] },
  { page: "worktrees", title: msg("Start from remote"), terms: [msg("New worktrees")] },
  { page: "worktrees", title: msg("Worktree submodules") },
  {
    page: "worktrees",
    title: msg("Worktree branch naming"),
    terms: [msg({ context: "settings search keyword" })`branch prefix`],
  },
  { page: "maintenance", title: msg("Check provider updates") },
  { page: "maintenance", title: msg("Continue after restart") },
  { page: "maintenance", title: msg("Keep awake while agents work") },
  {
    page: "labs",
    title: msg("Boring sidebar (group by project)"),
    terms: [msg({ context: "settings search keyword" })`project folders`],
  },
  { page: "labs", title: msg("Group color background") },
  { page: "labs", title: beta(msg("Thread groups"), m) },
  {
    page: "labs",
    title: beta(msg("Fast worktree checkout"), m),
    terms: [msg({ context: "settings search keyword" })`clone cache`],
  },
  { page: "labs", title: beta(msg("Delete old tool calls"), m) },
  { page: "labs", title: beta(msg("Background compaction"), m) },
  {
    page: "about",
    title: msg("Client Storage"),
    terms: [msg({ context: "settings search keyword" })`cache`],
  },
  { page: "about", title: msg("Diagnostics") },
  { page: "about", title: msg("Open source licenses") },
  {
    page: "about",
    title: msg("Legal"),
    terms: [
      msg({ context: "settings search keyword" })`privacy`,
      msg({ context: "settings search keyword" })`terms`,
    ],
  },
];

interface SettingsListSection<Row> {
  readonly title?: string;
  readonly rows: ReadonlyArray<Row>;
}

/** How an app describes a row of its Settings list. */
interface SettingsListRowText {
  readonly title: string;
  readonly page?: MobileSettingsPage | undefined;
  /** What the page holds that is no setting of its own, such as provider names. */
  readonly terms?: ReadonlyArray<string | Msg> | undefined;
}

/**
 * The pages and the single settings that match `query`, as in the command palette. A page that
 * only matches by what is on it gives way to the settings found there.
 */
export function searchMobileSettings<Row, Section extends SettingsListSection<Row>>(
  sections: ReadonlyArray<Section>,
  describe: (row: Row) => SettingsListRowText,
  query: string,
  client: MobileClient,
  resolve: M,
): {
  readonly sections: ReadonlyArray<Section>;
  /** Each with the row of its page, best match first. */
  readonly settings: ReadonlyArray<{ readonly title: string; readonly row: Row }>;
} {
  const normalized = foldSearchQuery(query);
  if (normalized === "") return { sections, settings: [] };
  const described = new Map(
    sections.flatMap(({ rows }) => rows.map((row) => [row, describe(row)] as const)),
  );
  const rowOf = new Map(
    [...described].flatMap(([row, { page }]) => (page === undefined ? [] : [[page, row] as const])),
  );
  const settings = rankSearchItems(
    mobileSettings(resolve).flatMap((setting) => {
      const row = rowOf.get(setting.page);
      return row === undefined || (setting.only !== undefined && setting.only !== client)
        ? []
        : [{ ...setting, title: resolve(setting.title), row }];
    }),
    ({ title, terms = [] }, options) =>
      scoreSearchTerms(normalized, [title, ...terms.map((term) => resolve(term))], options),
  ).map(({ item }) => item);
  const found = new Set(settings.map(({ page }) => page));
  const rows = [...described].map(([row, text]) => ({ row, ...text }));
  const sectionOf = new Map(
    sections.flatMap(({ title, rows: held }) => held.map((row) => [row, title] as const)),
  );
  const matched = new Set(
    rankSearchItems(rows, ({ row, title, page, terms = [] }, options) => {
      const section = sectionOf.get(row);
      return scoreSearchTerms(
        normalized,
        [
          title,
          ...(section === undefined ? [] : [section]),
          ...(page !== undefined && found.has(page) ? [] : terms.map((term) => resolve(term))),
        ],
        options,
      );
    }).map(({ item }) => item.row),
  );
  return {
    sections: sections.flatMap((section) => {
      const kept = section.rows.filter((row) => matched.has(row));
      return kept.length > 0 ? [{ ...section, rows: kept }] : [];
    }),
    settings: settings.map(({ title, row }) => ({ title, row })),
  };
}

/** The setting picked in the search, for the page that opens to scroll to. */
export const settingsJumpAtom = Atom.make<{ readonly title: string } | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-settings:jump"),
);

/** Long enough for a page that draws its lower half after opening. */
const JUMP_MS = 1500;

/** Call right before opening the page. It ends by itself, also when the page lacks the setting. */
export function startSettingsJump(registry: AtomRegistry.AtomRegistry, title: string): void {
  const jump = { title };
  registry.set(settingsJumpAtom, jump);
  // oxlint-disable-next-line effecttsgo/global-timers -- runs from a tap handler, outside any Effect
  setTimeout(() => {
    if (registry.get(settingsJumpAtom) === jump) registry.set(settingsJumpAtom, null);
  }, JUMP_MS);
}

/** Whether a React element, or one written inside it, has `title` as its title, label or text. */
export function hasSettingTitle(node: unknown, title: string): boolean {
  if (typeof node === "string") return node === title;
  if (Array.isArray(node)) return node.some((child) => hasSettingTitle(child, title));
  if (typeof node !== "object" || node === null || !("props" in node)) return false;
  const props = node.props as {
    readonly title?: unknown;
    readonly label?: unknown;
    readonly children?: unknown;
  };
  return props.title === title || props.label === title || hasSettingTitle(props.children, title);
}
