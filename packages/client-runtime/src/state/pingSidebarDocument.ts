import {
  PING_STATE_IMPORTED_AT,
  pingStateValue,
  type PingSidebarPrefs,
  type PingSidebarSection,
  type PingSidebarSort,
  type PingStateChange,
  type PingStateEntries,
} from "@t3tools/contracts/pingState";
import { fnv1a64 } from "@t3tools/shared/composerContextReferences";

import {
  sectionAssignments,
  type PingLayout,
  type PingSectionSettings,
  type PingSidebarItem,
  type PingSidebarSettings,
} from "./pingSidebar.ts";

/**
 * The one place that turns the synced `sidebar` document into the layout the sidebar draws, and
 * edits of that layout into changes to the document. Every thing about a conversation is an entry
 * of its own, so an edit writes only what it changed.
 */
type Entries = PingStateEntries<"sidebar">;
type Change = PingStateChange<"sidebar">;
export type PingSidebarChanges = ReadonlyArray<Change>;

/** The sections that are always there, by their id in the layout and in the document. */
const BUILT_IN: Readonly<Record<string, string>> = {
  pinned: "starred",
  channels: "channels",
  dms: "dms",
  confidential: "confidential",
  muted: "muted",
};
const BUILT_IN_BY_DOCUMENT_ID = new Map(
  Object.entries(BUILT_IN).map(([id, documentId]) => [documentId, id]),
);
/** Muted starts folded, as it does on a device that never synced. */
const startsCollapsed = (id: string) => id === "muted";

const DEFAULT_PREFS: PingSidebarPrefs = {
  hideInactiveDays: "never",
  unreadOnly: false,
  showMuted: true,
};

const sectionEntryId = (id: string) => `section:${BUILT_IN[id] ?? id}` as const;
const sectionAt = (entries: Entries, id: string) => pingStateValue(entries, sectionEntryId(id));
/**
 * Where a device had it before syncing says nothing once the person put it somewhere: a star and a
 * place are two entries, so the document alone doesn't settle that.
 */
const isOutdone = (entry: { readonly updatedAt: number } | undefined, other: typeof entry) =>
  entry?.updatedAt === PING_STATE_IMPORTED_AT &&
  other !== undefined &&
  other.updatedAt !== PING_STATE_IMPORTED_AT;
const isStarred = (entries: Entries, key: string) =>
  pingStateValue(entries, `star:${key}`)?.starred === true &&
  !isOutdone(entries[`star:${key}`], entries[`place:${key}`]);
const placeOf = (entries: Entries, key: string) =>
  isOutdone(entries[`place:${key}`], entries[`star:${key}`])
    ? null
    : (pingStateValue(entries, `place:${key}`)?.sectionId ?? null);
/** Still placed in a section someone removed, so it is back in its own list. */
const isStray = (entries: Entries, key: string) => {
  const section = placeOf(entries, key);
  return section !== null && !isStarred(entries, key) && !sectionAt(entries, section);
};

const isIdBefore = (a: string, b: string) => a < b;

export interface PingSidebar {
  readonly layout: PingLayout;
  readonly settings: PingSidebarSettings;
}

/** Conversation key → muted or not, where the person said so. */
export function readPingMutes(entries: Entries): ReadonlyMap<string, boolean> {
  const muted = new Map<string, boolean>();
  for (const id of Object.keys(entries)) {
    if (!id.startsWith("mute:")) continue;
    const key = id.slice("mute:".length);
    const value = pingStateValue(entries, `mute:${key}`);
    if (value) muted.set(key, value.muted);
  }
  return muted;
}

/** What the document says, as the sidebar draws it. */
export function readPingSidebar(entries: Entries): PingSidebar {
  const custom: { id: string; order: number; section: PingSidebarSection; keys: string[] }[] = [];
  const collapsed: string[] = [];
  const sections = new Map<string, PingSectionSettings>();
  const homes = new Map<string, string>();
  const pinnedConversations: string[] = [];
  const placed = new Map<string, number>();
  for (const entryId of Object.keys(entries)) {
    if (entryId.startsWith("section:")) {
      const documentId = entryId.slice("section:".length);
      const section = pingStateValue(entries, `section:${documentId}`);
      if (!section) continue;
      const builtIn = BUILT_IN_BY_DOCUMENT_ID.get(documentId);
      const id = builtIn ?? documentId;
      if (!builtIn) custom.push({ id, order: section.order, section, keys: [] });
      if (section.collapsed ?? startsCollapsed(id)) collapsed.push(id);
      sections.set(id, section);
    } else if (entryId.startsWith("star:")) {
      const key = entryId.slice("star:".length);
      if (isStarred(entries, key)) pinnedConversations.push(key);
    } else if (entryId.startsWith("place:")) {
      const key = entryId.slice("place:".length);
      const section = placeOf(entries, key);
      if (section !== null && !isStarred(entries, key)) homes.set(key, section);
    } else if (entryId.startsWith("order:")) {
      const key = entryId.slice("order:".length);
      const order = pingStateValue(entries, `order:${key}`)?.order;
      // Its number was for the section that is gone.
      if (order !== undefined && !isStray(entries, key)) placed.set(key, order);
    }
  }
  if (!sections.has("muted")) collapsed.push("muted");
  // Two computers can give two sections one number; the id then keeps the order the same on both.
  custom.sort((a, b) => a.order - b.order || (isIdBefore(a.id, b.id) ? -1 : 1));
  const byId = new Map(custom.map((section) => [section.id, section]));
  // One whose section was removed goes back to its own list.
  for (const [key, id] of homes) byId.get(id)?.keys.push(key);
  return {
    layout: {
      custom: custom.map(({ id, section: { name, emoji }, keys }) => ({
        id,
        name,
        ...(emoji ? { emoji } : {}),
        keys,
      })),
      collapsed,
      pinnedConversations,
    },
    settings: {
      prefs: pingStateValue(entries, "prefs") ?? DEFAULT_PREFS,
      sections,
      placed,
      muted: readPingMutes(entries),
    },
  };
}

const hasRoom = (low: number, high: number) => {
  const middle = (low + high) / 2;
  return middle > low && middle < high;
};

/**
 * The numbers that put `ids` in this order, changing as few of the held ones as it takes. `tied`
 * says whether two with one number are in order as they are.
 */
function orderNumbers(
  ids: ReadonlyArray<string>,
  held: ReadonlyMap<string, number>,
  tied: (before: string, after: string) => boolean = () => false,
): Map<string, number> {
  const changed = new Map<string, number>();
  let last: number | null = null;
  for (const [index, id] of ids.entries()) {
    const current = held.get(id);
    if (
      current !== undefined &&
      (last === null || current > last || (current === last && tied(ids[index - 1]!, id)))
    ) {
      last = current;
      continue;
    }
    // The first one that leaves room. Halving runs out of numbers in the end; one that is too close
    // is then in the way, and gets a number of its own when its turn comes.
    const after = ids
      .slice(index + 1)
      .map((later) => held.get(later))
      .find((order) => order !== undefined && (last === null || hasRoom(last, order)));
    const between: number =
      last === null ? (after ?? 2) - 1 : after === undefined ? last + 1 : (last + after) / 2;
    changed.set(id, between);
    last = between;
  }
  return changed;
}

/** Moves a conversation to Starred, a section or, with null, its own list; only what differs. */
function homeChanges(entries: Entries, key: string, section: string | null): PingSidebarChanges {
  const starred = isStarred(entries, key);
  if (section === "pinned") return starred ? [] : [{ id: `star:${key}`, value: { starred: true } }];
  // Unstarring is the person's own word, and outdoes a place that was only imported.
  const place =
    starred && entries[`place:${key}`]?.updatedAt === PING_STATE_IMPORTED_AT
      ? null
      : placeOf(entries, key);
  return [
    ...(starred ? [{ id: `star:${key}` as const, value: { starred: false } }] : []),
    ...(place === section
      ? []
      : [{ id: `place:${key}` as const, value: section === null ? {} : { sectionId: section } }]),
  ];
}

function sectionChange(
  entries: Entries,
  id: string,
  patch: { readonly [Field in keyof PingSidebarSection]?: PingSidebarSection[Field] | undefined },
): Change {
  const merged = { name: "", order: 0, ...sectionAt(entries, id), ...patch };
  const { name = "", order = 0, emoji, sort, filter, hideInactiveDays, collapsed } = merged;
  return {
    id: sectionEntryId(id) as Extract<Change, { id: `section:${string}` }>["id"],
    value: {
      name,
      order,
      ...(emoji ? { emoji } : {}),
      ...(sort ? { sort } : {}),
      ...(filter ? { filter } : {}),
      ...(hideInactiveDays === undefined ? {} : { hideInactiveDays }),
      ...(collapsed === undefined ? {} : { collapsed }),
    },
  };
}

/** New numbers for the sections this edit adds or moves. Any other keeps what it has. */
function sectionOrders(
  entries: Entries,
  before: PingLayout,
  after: PingLayout,
): ReadonlyMap<string, number> {
  const held = new Map<string, number>();
  for (const { id } of after.custom) {
    const order = sectionAt(entries, id)?.order;
    if (order !== undefined) held.set(id, order);
  }
  const ids = after.custom.map((section) => section.id);
  const stayed = ids.filter((id) => before.custom.some((section) => section.id === id));
  const previous = before.custom.map(({ id }) => id).filter((id) => stayed.includes(id));
  // Two computers can give two sections one number; `readPingSidebar` then goes by id.
  if (stayed.some((id, index) => id !== previous[index]))
    return orderNumbers(ids, held, isIdBefore);
  let last = Math.max(0, ...held.values());
  return new Map(ids.filter((id) => !stayed.includes(id)).map((id) => [id, ++last]));
}

/** What an edit from `before` to `after` changes in the document; only what the edit touched. */
export function layoutChanges(
  entries: Entries,
  before: PingLayout,
  after: PingLayout,
): PingSidebarChanges {
  const changes: Change[] = [];
  const kept = new Set(after.custom.map((section) => section.id));
  const previous = new Map(before.custom.map((section) => [section.id, section]));
  for (const { id } of before.custom)
    if (!kept.has(id)) changes.push({ ...sectionChange(entries, id, {}), value: null } as Change);

  const reordered = sectionOrders(entries, before, after);
  const folded = { before: new Set(before.collapsed), after: new Set(after.collapsed) };
  for (const id of [...Object.keys(BUILT_IN), ...kept]) {
    const section = after.custom.find((candidate) => candidate.id === id);
    const old = previous.get(id);
    const renamed = section && (section.name !== old?.name || section.emoji !== old.emoji);
    const refolded = folded.before.has(id) !== folded.after.has(id);
    const order = reordered.get(id);
    if (!renamed && !refolded && order === undefined) continue;
    changes.push(
      sectionChange(entries, id, {
        ...(renamed ? { name: section.name, emoji: section.emoji } : {}),
        ...(refolded ? { collapsed: folded.after.has(id) } : {}),
        ...(order === undefined ? {} : { order }),
      }),
    );
  }

  const from = sectionAssignments(before);
  const to = sectionAssignments(after);
  for (const key of new Set([...from.keys(), ...to.keys()])) {
    const [old, next] = [from.get(key), to.get(key)];
    if (old === next) continue;
    // Removing a section says nothing about what was in it.
    if (next === undefined && old !== "pinned" && !kept.has(old!)) continue;
    changes.push(...homeChanges(entries, key, next ?? null));
    if (pingStateValue(entries, `order:${key}`)) changes.push({ id: `order:${key}`, value: null });
  }
  return changes;
}

/**
 * Puts `key` into `section` (null for its own list) just above `above`, or at the end. `listed`
 * is that section's conversations as they show, so the ones above it keep their places too.
 */
export function placeConversation(
  entries: Entries,
  key: string,
  section: string | null,
  listed: ReadonlyArray<string>,
  above: string | null,
): PingSidebarChanges {
  const others = listed.filter((entry) => entry !== key);
  const index = above === null ? -1 : others.indexOf(above);
  const at = index === -1 ? others.length : index;
  const { placed } = readPingSidebar(entries).settings;
  const held = new Map([...placed].filter(([entry]) => others.includes(entry)));
  const sequence = [
    ...others.slice(0, at),
    key,
    ...others.slice(at).filter((entry) => held.has(entry)),
  ];
  return [
    ...homeChanges(entries, key, section),
    ...Array.from(orderNumbers(sequence, held)).flatMap(([entry, order]): PingSidebarChanges => [
      // Its new number counts only once it no longer points at a section that is gone.
      ...(entry !== key && isStray(entries, entry) ? homeChanges(entries, entry, null) : []),
      { id: `order:${entry}`, value: { order } },
    ]),
  ];
}

export const mutedChange = (key: string, muted: boolean): PingSidebarChanges => [
  { id: `mute:${key}`, value: { muted } },
];

export function prefsChange(
  entries: Entries,
  patch: Partial<Omit<PingSidebarPrefs, "sort">>,
): PingSidebarChanges {
  return [
    { id: "prefs", value: { ...(pingStateValue(entries, "prefs") ?? DEFAULT_PREFS), ...patch } },
  ];
}

export const sectionSettingsChange = (
  entries: Entries,
  id: string,
  patch: {
    readonly filter?: PingSectionSettings["filter"] | undefined;
    readonly hideInactiveDays?: PingSectionSettings["hideInactiveDays"] | undefined;
  },
): PingSidebarChanges => [sectionChange(entries, id, patch)];

/**
 * Sorts one section, or with `null` every section that has no sort of its own. The order someone
 * dragged those conversations into goes, or the sort would seem to do nothing.
 */
export function sortChanges(
  entries: Entries,
  rows: ReadonlyArray<Pick<PingSidebarItem, "key" | "section">>,
  id: string | null,
  sort: PingSidebarSort | undefined,
): PingSidebarChanges {
  const { layout, settings } = readPingSidebar(entries);
  const assignments = sectionAssignments(layout);
  const sorted = (section: string) =>
    id === null ? settings.sections.get(section)?.sort === undefined : section === id;
  const { sort: _held, ...prefs } = settings.prefs;
  return [
    id === null
      ? { id: "prefs", value: { ...prefs, ...(sort ? { sort } : {}) } }
      : sectionChange(entries, id, { sort }),
    ...rows
      .filter(
        ({ key, section }) => settings.placed.has(key) && sorted(assignments.get(key) ?? section),
      )
      .map(({ key }) => ({ id: `order:${key}` as const, value: null })),
  ];
}

const LEADING_EMOJI =
  /^(\p{Extended_Pictographic}[\p{Emoji_Modifier}\u{FE0F}\u{200D}\p{Extended_Pictographic}]*)\s+(?=\S)/u;

/** "🎨 Design" as this device's sections had it, with the emoji on its own. */
function splitSectionEmoji(name: string): { readonly name: string; readonly emoji?: string } {
  const emoji = LEADING_EMOJI.exec(name);
  return emoji?.[1] ? { name: name.slice(emoji[0].length), emoji: emoji[1] } : { name };
}

const fullName = ({ name, emoji }: { readonly name: string; readonly emoji?: string }) =>
  (emoji ? `${emoji} ${name}` : name).toLowerCase();

/**
 * This device's own layout and mutes, for an update with `import`, which passes over what the
 * document holds or once held. A section's id comes from its whole name, so two devices bringing
 * the same one make one, also when neither knows of the other yet.
 */
export function importChanges(
  entries: Entries,
  device: PingLayout,
  mutedHere: ReadonlyArray<string>,
): PingSidebarChanges {
  const { layout } = readPingSidebar(entries);
  const byName = new Map(layout.custom.map((section) => [fullName(section), section.id]));
  const changes: Change[] = [];
  const sectionIds = new Map<string, string>();
  const seen = new Map<string, number>();
  let order = Math.max(0, ...layout.custom.map(({ id }) => sectionAt(entries, id)?.order ?? 0));
  for (const section of device.custom) {
    const name = fullName(section);
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    const made = `device-${fnv1a64(name)}${count > 1 ? `-${count}` : ""}`;
    const isHeld = Object.hasOwn(entries, sectionEntryId(made));
    // Made by hand on another computer under the same name, it is that section.
    const same = count === 1 && !isHeld ? byName.get(name) : undefined;
    // Renamed elsewhere it is still that section; removed elsewhere it stays removed.
    if (isHeld && !sectionAt(entries, made)) continue;
    sectionIds.set(section.id, same ?? made);
    if (same !== undefined || isHeld) continue;
    const collapsed = device.collapsed.includes(section.id);
    changes.push(
      sectionChange(entries, made, {
        emoji: section.emoji,
        ...splitSectionEmoji(section.name),
        order: ++order,
        ...(collapsed ? { collapsed } : {}),
      }),
    );
  }
  for (const id of Object.keys(BUILT_IN)) {
    const collapsed = device.collapsed.includes(id);
    if (collapsed !== startsCollapsed(id)) changes.push(sectionChange(entries, id, { collapsed }));
  }
  for (const [key, assignment] of sectionAssignments(device)) {
    const section = assignment === "pinned" ? assignment : sectionIds.get(assignment);
    if (section !== undefined) changes.push(...homeChanges({}, key, section));
  }
  for (const key of mutedHere) changes.push(...mutedChange(key, true));
  return changes;
}
