import { createDraftQueue } from "./pingDrafts.ts";
import type { TeamRelayGroupMention } from "@t3tools/contracts/teamRelayChat";
import * as Schema from "effect/Schema";
import {
  matchesPingName,
  newClientOperationId,
  type MessagingSectionId,
  type PingRow,
} from "./teamRelayMessaging.ts";
import * as Atom from "effect/reactivity/Atom";
import type {
  TeamRelayAttachment,
  TeamRelayChatPerson,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import type {
  PingSidebarFilter,
  PingSidebarPrefs,
  PingSidebarSection,
  PingSidebarSort,
} from "@t3tools/contracts/pingState";
import { msg, type M } from "gt-i18n";
import { sharedThreadRows } from "./teamRelaySharedThreads.ts";

const CustomSection = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  emoji: Schema.optionalKey(Schema.String),
  keys: Schema.Array(Schema.String),
});
export type CustomSection = typeof CustomSection.Type;

export const PingSections = Schema.Struct({
  custom: Schema.Array(CustomSection),
  collapsed: Schema.Array(Schema.String),
});
export type PingSections = typeof PingSections.Type;
export const EMPTY_SECTIONS: PingSections = { custom: [], collapsed: ["muted"] };

export const PingLayout = Schema.Struct({
  ...PingSections.fields,
  pinnedConversations: Schema.Array(Schema.String),
});
export type PingLayout = typeof PingLayout.Type;
export const EMPTY_LAYOUT: PingLayout = { ...EMPTY_SECTIONS, pinnedConversations: [] };

export const pingScope = (environmentId: string, me: string) => JSON.stringify([environmentId, me]);

export function validSectionName(layout: PingSections, name: string, except?: string) {
  const trimmed = name.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 48 &&
    !layout.custom.some(
      (section) => section.id !== except && section.name.toLowerCase() === trimmed.toLowerCase(),
    )
  );
}

export function toggleSection(layout: PingLayout, id: string): PingLayout {
  return {
    ...layout,
    collapsed: layout.collapsed.includes(id)
      ? layout.collapsed.filter((entry) => entry !== id)
      : [...layout.collapsed, id],
  };
}

/** A conversation has one home. Moving it also reveals its destination. */
export function moveConversation(
  layout: PingLayout,
  key: string,
  destination: string | null,
): PingLayout {
  const pinned = layout.pinnedConversations.filter((entry) => entry !== key);
  return {
    pinnedConversations: destination === "pinned" ? [key, ...pinned] : pinned,
    collapsed: layout.collapsed.filter((id) => id !== destination),
    custom: layout.custom.map((section) => {
      const keys = section.keys.filter((entry) => entry !== key);
      return { ...section, keys: section.id === destination ? [...keys, key] : keys };
    }),
  };
}

export function saveSection(
  layout: PingLayout,
  id: string,
  name: string,
  key?: string,
  /** Left out it stays as it is; an empty one takes it away. */
  emoji?: string,
): PingLayout {
  if (!validSectionName(layout, name, id)) return layout;
  const save = ({ emoji: held, ...section }: CustomSection): CustomSection => {
    const next = emoji ?? held;
    return { ...section, name: name.trim(), ...(next ? { emoji: next } : {}) };
  };
  const custom = layout.custom.some((s) => s.id === id)
    ? layout.custom.map((s) => (s.id === id ? save(s) : s))
    : [...layout.custom, save({ id, name, keys: [] })];
  const next = { ...layout, custom };
  return key ? moveConversation(next, key, id) : next;
}

export function removeSection(layout: PingLayout, id: string): PingLayout {
  return {
    ...layout,
    custom: layout.custom.filter((s) => s.id !== id),
    collapsed: layout.collapsed.filter((entry) => entry !== id),
  };
}

export function reorderSection(layout: PingLayout, id: string, step: 1 | -1): PingLayout {
  const custom = [...layout.custom];
  const index = custom.findIndex((section) => section.id === id);
  const section = custom[index];
  if (!section || !custom[index + step]) return layout;
  custom.splice(index, 1);
  custom.splice(index + step, 0, section);
  return { ...layout, custom };
}

export type PingGroup = MessagingSectionId | "pinned" | "muted" | "custom" | "archived";

/** What a person set for one section; anything left out follows the whole sidebar. */
export type PingSectionSettings = Pick<PingSidebarSection, "sort" | "filter" | "hideInactiveDays">;

/** The synced half of the sidebar that a device's own layout has no room for. */
export interface PingSidebarSettings {
  readonly prefs: PingSidebarPrefs;
  /** By layout section id. */
  readonly sections: ReadonlyMap<string, PingSectionSettings>;
  /** Conversation key → its place among the ones dragged into an order. */
  readonly placed: ReadonlyMap<string, number>;
  /** Conversation key → muted or not, where the person said so. */
  readonly muted: ReadonlyMap<string, boolean>;
}

export interface PingSidebarView {
  readonly settings: PingSidebarSettings;
  /** Epoch milliseconds. */
  readonly now: number;
  /** The overview's `activityKnown`; until it is, nothing hides for being quiet. */
  readonly activityKnown: boolean;
  /** Conversations open beside the selected one. */
  readonly open?: ReadonlySet<string>;
  readonly drafts?: ReadonlySet<string>;
  /** Sections showing their inactive conversations too. */
  readonly revealed?: ReadonlySet<string>;
}

export interface PingSidebarItem {
  readonly key: string;
  readonly section: MessagingSectionId;
  readonly muted: boolean;
  /** Mentions count here though it is muted. */
  readonly mutedMentions?: boolean;
  readonly unreadCount: number;
  readonly mentionCount: number;
  readonly fresh?: boolean;
  readonly archived?: boolean;
  readonly title?: string;
  /** Unix seconds; zero or absent when nothing says. */
  readonly lastActivityAt?: number;
}

/** What the Unreads list, the unread-only filter and the unread shortcuts all go by. */
export const isPingRowUnread = (row: PingSidebarItem) =>
  row.muted
    ? row.mutedMentions === true && row.mentionCount > 0
    : row.unreadCount > 0 || row.mentionCount > 0 || row.fresh === true;

const byRecent = (a: PingSidebarItem, b: PingSidebarItem) =>
  (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
const rank = (row: PingSidebarItem) => (row.mentionCount > 0 ? 0 : isPingRowUnread(row) ? 1 : 2);
const SORTS: Record<PingSidebarSort, (a: PingSidebarItem, b: PingSidebarItem) => number> = {
  recent: byRecent,
  name: (a, b) => (a.title ?? "").localeCompare(b.title ?? ""),
  priority: (a, b) => rank(a) - rank(b) || byRecent(a, b),
};

/** The rows someone put in an order first, then the rest by the sort, or as they came. */
function sortRows<Row extends PingSidebarItem>(
  rows: readonly Row[],
  placed: ReadonlyMap<string, number>,
  sort: PingSidebarSort | undefined,
): readonly Row[] {
  if (!sort && !rows.some((row) => placed.has(row.key))) return rows;
  const place = (row: Row) => placed.get(row.key) ?? Number.POSITIVE_INFINITY;
  return [...rows].sort((a, b) => {
    const [left, right] = [place(a), place(b)];
    if (left !== right) return left < right ? -1 : 1;
    return sort ? SORTS[sort](a, b) : 0;
  });
}

/** Starred, muted and archived conversations never hide for being quiet. */
const HIDES_INACTIVE: ReadonlySet<PingGroup> = new Set([
  "channels",
  "dms",
  "confidential",
  "custom",
]);

const DAY_SECONDS = 86_400;

/** The section each conversation was put in; one that isn't here stays in its own list. */
export function sectionAssignments(layout: PingLayout) {
  const assignments = new Map<string, string>();
  for (const section of layout.custom)
    for (const key of section.keys) assignments.set(key, section.id);
  for (const key of layout.pinnedConversations) assignments.set(key, "pinned");
  return assignments;
}

/**
 * The sidebar's sections in order. Without `view` they show as a device's own layout says; with
 * it, the synced sorts, filters and hiding apply. Searching looks through everything.
 */
export function groupPingRows<Row extends PingSidebarItem>(
  rows: readonly Row[],
  layout: PingLayout,
  options: {
    readonly searching: boolean;
    readonly selected?: string | null;
    readonly showEmpty?: boolean;
    readonly confidentialMode?: boolean;
    readonly view?: PingSidebarView | undefined;
  },
) {
  const assignments = sectionAssignments(layout);
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const id = row.archived
      ? "archived"
      : row.muted
        ? "muted"
        : (assignments.get(row.key) ?? row.section);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  const definitions: { id: string; kind: PingGroup; name?: string; emoji?: string }[] = [
    { id: "pinned", kind: "pinned" },
    ...layout.custom.map(({ id, name, emoji }) => ({
      id,
      name,
      kind: "custom" as const,
      ...(emoji ? { emoji } : {}),
    })),
    { id: "channels", kind: "channels" },
    { id: "dms", kind: "dms" },
    { id: "confidential", kind: "confidential" },
    { id: "muted", kind: "muted" },
    { id: "archived", kind: "archived" },
  ];
  const view = options.searching ? undefined : options.view;
  const onScreen = (row: Row) => row.key === options.selected || view?.open?.has(row.key) === true;
  return definitions.flatMap((section) => {
    const members = groups.get(section.id) ?? [];
    const keepEmpty =
      section.kind === "custom" ||
      (options.showEmpty &&
        (section.kind === "channels" ||
          section.kind === "dms" ||
          (section.kind === "confidential" && options.confidentialMode)));
    if (!members.length && (options.searching || !keepEmpty)) return [];
    const open = options.searching || !layout.collapsed.includes(section.id);
    const revealed = view?.revealed?.has(section.id) === true;
    let shown: readonly Row[] = members;
    let inactive = 0;
    if (view) {
      const { prefs, sections, placed } = view.settings;
      const own = sections.get(section.id);
      if (section.kind === "muted" && !prefs.showMuted) {
        shown = members.filter(onScreen);
        if (!shown.length) return [];
      }
      const filter: PingSidebarFilter = own?.filter ?? (prefs.unreadOnly ? "unread" : "all");
      const days =
        own?.hideInactiveDays === undefined || own.hideInactiveDays === "default"
          ? prefs.hideInactiveDays
          : own.hideInactiveDays;
      if (filter === "unread") {
        shown = shown.filter((row) => isPingRowUnread(row) || onScreen(row));
        // The section's own filter keeps its heading, which is the way back out of it.
        if (!shown.length && own?.filter === undefined) return [];
      } else if (days !== "never" && view.activityKnown && HIDES_INACTIVE.has(section.kind)) {
        const since = view.now / 1000 - days * DAY_SECONDS;
        const active = members.filter(
          (row) =>
            // Without a time there is no telling how long it was quiet.
            !row.lastActivityAt ||
            row.lastActivityAt >= since ||
            isPingRowUnread(row) ||
            onScreen(row) ||
            view.drafts?.has(row.key) === true,
        );
        inactive = members.length - active.length;
        if (!revealed) shown = active;
      }
      shown = sortRows(shown, placed, own?.sort ?? prefs.sort);
    }
    return [
      {
        ...section,
        open,
        count: members.length,
        unread: members.filter(isPingRowUnread).length,
        rows: open ? shown : shown.filter((row) => onScreen(row) || isPingRowUnread(row)),
        /** Conversations quiet for too long, hidden unless `revealed`. */
        inactive,
        revealed,
      },
    ];
  });
}

/**
 * What the sidebar lists: the sections, or what a search, Unreads or Mentions leaves of them.
 * The list draws this and the keys walk it, so a key never opens what isn't listed.
 */
export function listPingRows<Row extends PingSidebarItem>(
  rows: readonly Row[],
  layout: PingLayout,
  {
    query,
    only,
    ...options
  }: Omit<Parameters<typeof groupPingRows>[2], "searching" | "showEmpty"> & {
    readonly query: string;
    readonly only: "unread" | "mentions" | null;
  },
) {
  const search = query.trim();
  // A search looks through everything, whatever was shown before it.
  const matches = search
    ? rows.filter((row) => matchesPingName(row.title ?? "", search, row.section))
    : only
      ? rows.filter((row) => isPingRowUnread(row) && (only === "unread" || row.mentionCount > 0))
      : rows;
  return groupPingRows(matches, layout, {
    ...options,
    searching: search !== "" || only !== null,
    showEmpty: true,
  });
}

/** The conversation above or below the one on screen, as the sidebar lists them. */
export function nextPingRow<Row extends PingSidebarItem>(
  sections: ReadonlyArray<{ readonly rows: readonly Row[] }>,
  current: string | null,
  step: 1 | -1,
  unreadOnly = false,
): Row | null {
  const rows = sections.flatMap((section) => section.rows);
  const index = rows.findIndex((row) => row.key === current);
  const start = index === -1 && step === -1 ? rows.length : index;
  if (!unreadOnly) return rows[start + step] ?? null;
  // Past the last unread one comes the first again, wherever the open conversation sits.
  for (let offset = 1; offset <= rows.length; offset += 1) {
    const row = rows[(start + step * offset + rows.length * 2) % rows.length];
    if (row && row.key !== current && isPingRowUnread(row)) return row;
  }
  return null;
}

export interface PingDraft {
  groupMention?: TeamRelayGroupMention;
  alsoToChannel?: boolean;
  replyTo?: string;
  text: string;
  picked: ReadonlyArray<TeamRelayChatPerson>;
  attachments: ReadonlyArray<TeamRelayAttachment>;
}

export type PingDestination = {
  readonly key: string;
  readonly rootId?: string;
  readonly messageId?: string;
  readonly sentId?: string;
  readonly excerpt?: string;
};

export const draftId = (key: string, rootId?: string | null) => (rootId ? key + "/" + rootId : key);

/** Session-only. Index changes notify the sidebar, ordinary keystrokes do not. */
function createActivity(scope: string) {
  const drafts = new Map<string, PingDraft>();
  const listeners = new Set<() => void>();
  let snapshot: { drafts: PingDestination[]; threads: PingDestination[]; sent: PingDestination[] } =
    { drafts: [], threads: [], sent: [] };
  const notify = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const index = () =>
    notify({
      drafts: Array.from(drafts.keys(), (id) => {
        const [key, rootId] = id.split("/");
        return { key: key!, ...(rootId ? { rootId } : {}) };
      }),
    });
  return {
    drafts: {
      scope,
      queue: createDraftQueue(),
      entries: () => drafts.entries(),
      get: (id: string) => drafts.get(id),
      set: (id: string, draft: PingDraft) => {
        const existing = drafts.has(id);
        drafts.set(id, draft);
        if (!existing) index();
      },
      delete: (id: string) => {
        if (drafts.delete(id)) index();
      },
    },
    setText(id: string, text: string) {
      const existing = drafts.get(id);
      if (text) drafts.set(id, { text, attachments: [], picked: [] });
      else drafts.delete(id);
      if (!!existing !== !!text) index();
    },
    visitThread(key: string, rootId: string, excerpt: string) {
      notify({
        threads: [
          { key, rootId, excerpt: excerpt.slice(0, 120) },
          ...snapshot.threads.filter((item) => item.rootId !== rootId),
        ].slice(0, 50),
      });
    },
    sent(destination: PingDestination) {
      notify({
        sent: [{ ...destination, sentId: newClientOperationId() }, ...snapshot.sent].slice(0, 50),
      });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => snapshot,
  };
}

export const pingActivity = Atom.family((scope: string) =>
  Atom.make(() => createActivity(scope)).pipe(Atom.keepAlive),
);

export type PingActivity = ReturnType<typeof createActivity>;

export type SectionEdit = { id?: string; name: string; key?: string; remove?: boolean };
export type PingMenuChoice = { id: string; title: string; select: () => void };

export function mobilePingList(input: {
  rows: readonly PingRow[];
  overview: TeamRelayChatOverview;
  layout: PingLayout;
  filter: string;
  query: string;
  activity: PingActivity;
  recent: ReturnType<PingActivity["read"]>;
  m: M;
  setFilter: (id: string) => void;
  change: (layout: PingLayout) => void;
  editor: SectionEdit | null;
  edit: (editor: SectionEdit | null) => void;
  directory: () => void;
  mute: (row: PingRow) => void;
}) {
  const { layout, rows, activity, recent, change, m, editor, edit } = input;
  const valid = !!editor && (editor.remove || validSectionName(layout, editor.name, editor.id));
  const submit = () => {
    if (!editor || !valid) return;
    change(
      editor.remove && editor.id
        ? removeSection(layout, editor.id)
        : saveSection(layout, editor.id ?? newClientOperationId(), editor.name, editor.key),
    );
    edit(null);
    input.setFilter("all");
  };
  const filter = input.query.trim() ? "all" : input.filter;
  const unread = rows.filter((row) => row.joined && !row.archived && !row.muted && row.badge);
  const mentions = unread.filter((row) => row.mentionCount);
  const shortcuts = [
    { id: "all", title: m(msg("All conversations")) },
    { id: "unread", title: m(msg("Unreads")) + " · " + unread.length },
    { id: "mentions", title: m(msg("Unread mentions")) + " · " + mentions.length },
    { id: "threads", title: m(msg("Threads")) },
    { id: "drafts", title: m(msg("Drafts")) + " · " + recent.drafts.length },
    { id: "sent", title: m(msg("Sent this session")) },
    { id: "saved", title: m(msg("Saved")) },
    { id: "agents", title: m(msg("Agent sessions")) },
  ];
  const actions: PingMenuChoice[] = [
    ...shortcuts.map((item) => ({ ...item, select: () => input.setFilter(item.id) })),
    { id: "directory", title: m(msg("Directories")), select: input.directory },
    { id: "new", title: m(msg("Create section")), select: () => edit({ name: "" }) },
  ];
  const title = shortcuts.find((entry) => entry.id === filter)?.title ?? "";
  const labels = {
    channels: m(msg("Channels")),
    dms: m(msg("Direct messages")),
    confidential: m(msg("Confidential")),
    pinned: m(msg("Starred")),
    muted: m(msg("Muted")),
    archived: m(msg("Archived")),
    custom: "",
  };
  const grouped = filter === "all" || filter === "unread" || filter === "mentions";
  const list = filter === "unread" ? unread : filter === "mentions" ? mentions : rows;
  const groups = grouped
    ? groupPingRows(list, layout, { searching: !!input.query.trim() || filter !== "all" })
    : [];
  const destinations: readonly PingDestination[] =
    filter === "agents"
      ? sharedThreadRows(input.overview)
      : filter === "drafts" || filter === "sent" || filter === "threads"
        ? recent[filter]
        : [];
  const titles = new Map(rows.filter((row) => row.joined).map((row) => [row.key, row.title]));
  const links = destinations.flatMap((item) => {
    const label =
      "title" in item && typeof item.title === "string" ? item.title : titles.get(item.key);
    if (!label) return [];
    const excerpt = item.key.startsWith("c:")
      ? ""
      : (item.excerpt ?? activity.drafts.get(draftId(item.key, item.rootId))?.text ?? "");
    return [{ ...item, title: label, excerpt }];
  });
  return {
    actions,
    submit,
    valid,
    confirm: editor?.remove ? m(msg("Remove section")) : m(msg("Save")),
    label: editor?.remove
      ? m(msg("Conversations will return to their original lists."))
      : m(msg("Section name")),
    title,
    links,
    filter,
    grouped,
    sections: groups.map((group) => {
      const { id } = group;
      const index = layout.custom.findIndex((section) => section.id === id);
      const name = group.name ?? labels[group.kind];
      const options: PingMenuChoice[] = [];
      if (index !== -1) {
        options.push({
          id: "rename",
          title: m(msg("Rename section")),
          select: () => edit({ id, name }),
        });
        if (index > 0)
          options.push({
            id: "up",
            title: m(msg("Move up")),
            select: () => change(reorderSection(layout, id, -1)),
          });
        if (index < layout.custom.length - 1)
          options.push({
            id: "down",
            title: m(msg("Move down")),
            select: () => change(reorderSection(layout, id, 1)),
          });
        options.push({
          id: "remove",
          title: m(msg("Remove section")),
          select: () => edit({ id, name, remove: true }),
        });
      }
      return { ...group, name, options, toggle: () => change(toggleSection(layout, id)) };
    }),
    rowMenu(row: PingRow): PingMenuChoice[] {
      if (!row.joined || row.archived) return [];
      const { key } = row;
      const mute = {
        id: "mute",
        title: row.muted ? m(msg("Unmute")) : m(msg("Mute and hide")),
        select: () => input.mute(row),
      };
      if (row.muted) return [mute];
      const move = (id: string | null) => change(moveConversation(layout, key, id));
      const starred = layout.pinnedConversations.includes(key);
      const custom = layout.custom.find((section) => section.keys.includes(key));
      return [
        {
          id: "pin",
          title: starred ? m(msg("Remove from Starred")) : m(msg("Move to Starred")),
          select: () => move(starred ? null : "pinned"),
        },
        ...layout.custom
          .filter((section) => section !== custom)
          .map(({ name, id }) => ({
            id,
            title: m(msg`Move to ${{ name }}`),
            select: () => move(id),
          })),
        { id: "new", title: m(msg("Create new section")), select: () => edit({ name: "", key }) },
        ...(custom
          ? [{ id: "remove", title: m(msg("Remove from section")), select: () => move(null) }]
          : []),
        mute,
      ];
    },
  };
}
