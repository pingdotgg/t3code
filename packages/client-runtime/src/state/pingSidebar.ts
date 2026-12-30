import * as Schema from "effect/Schema";
import {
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
import { msg, type M } from "gt-i18n";
import { sharedThreadRows } from "./teamRelaySharedThreads.ts";

const CustomSection = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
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
): PingLayout {
  if (!validSectionName(layout, name, id)) return layout;
  const custom = layout.custom.some((s) => s.id === id)
    ? layout.custom.map((s) => (s.id === id ? { ...s, name: name.trim() } : s))
    : [...layout.custom, { id, name: name.trim(), keys: [] }];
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

export function groupPingRows<
  Row extends {
    key: string;
    section: MessagingSectionId;
    muted: boolean;
    unreadCount: number;
    mentionCount: number;
    fresh?: boolean;
    archived?: boolean;
  },
>(
  rows: readonly Row[],
  layout: PingLayout,
  options: {
    readonly searching: boolean;
    readonly selected?: string | null;
    readonly showEmpty?: boolean;
    readonly confidentialMode?: boolean;
  },
) {
  const assignments = new Map<string, string>();
  for (const section of layout.custom)
    for (const key of section.keys) assignments.set(key, section.id);
  for (const key of layout.pinnedConversations) assignments.set(key, "pinned");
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
  const definitions: { id: string; kind: PingGroup; name?: string }[] = [
    { id: "pinned", kind: "pinned" },
    ...layout.custom.map(({ id, name }) => ({ id, name, kind: "custom" as const })),
    { id: "channels", kind: "channels" },
    { id: "dms", kind: "dms" },
    { id: "confidential", kind: "confidential" },
    { id: "muted", kind: "muted" },
    { id: "archived", kind: "archived" },
  ];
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
    const unread = (row: Row) =>
      !row.muted && (row.unreadCount > 0 || row.mentionCount > 0 || row.fresh === true);
    return [
      {
        ...section,
        open,
        count: members.length,
        unread: members.filter(unread).length,
        rows: open ? members : members.filter((row) => row.key === options.selected || unread(row)),
      },
    ];
  });
}

export interface PingDraft {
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
function createActivity() {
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

export const pingActivity = Atom.family((_scope: string) =>
  Atom.make(() => createActivity()).pipe(Atom.keepAlive),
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
