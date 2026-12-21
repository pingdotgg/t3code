import { msg, type Msg } from "gt-react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";

export const THREAD_CONTEXT_MENU_ZONES = ["quick", "primary", "secondary", "hidden"] as const;
export type ThreadContextMenuZone = (typeof THREAD_CONTEXT_MENU_ZONES)[number];

export const MAX_QUICK_MENU_ITEMS = 5;

export type ThreadContextMenuItemId =
  | "pin"
  | "rename"
  | "copy-thread"
  | "archive"
  | "delete"
  | "snooze"
  | "new-thread-on-branch"
  | "continue-elsewhere"
  | "select"
  | "mark-unread"
  | "settle"
  | "share-guest"
  | "move-workspace"
  | "group"
  | "turn-into-project"
  | "regenerate-title"
  | "copy-thread-id"
  | "arrange"
  | "auto-settle"
  | "auto-merge-settle"
  | "bot";

export interface ThreadContextMenuItemSpec {
  readonly id: ThreadContextMenuItemId;
  readonly label: string | Msg;
  readonly icon: AppSymbolName;
  readonly destructive?: boolean;
  readonly submenu?: boolean;
}

export const THREAD_CONTEXT_MENU_ITEMS: ReadonlyArray<ThreadContextMenuItemSpec> = [
  { id: "pin", label: msg({ context: "verb, thread action" })`Pin`, icon: "pin" },
  { id: "rename", label: msg({ context: "verb, thread action" })`Rename`, icon: "pencil" },
  { id: "copy-thread", label: msg("Copy thread"), icon: "doc.on.doc" },
  { id: "archive", label: msg({ context: "verb, thread action" })`Archive`, icon: "archivebox" },
  {
    id: "delete",
    label: msg({ context: "verb, thread action" })`Delete`,
    icon: "trash",
    destructive: true,
  },
  {
    id: "snooze",
    label: msg({ context: "verb, thread action" })`Snooze`,
    icon: "clock",
    submenu: true,
  },
  {
    id: "new-thread-on-branch",
    label: msg("New thread on branch"),
    icon: "square.and.pencil",
  },
  {
    id: "continue-elsewhere",
    label: msg("Continue on another machine"),
    icon: "arrow.up.right",
  },
  {
    id: "select",
    label: msg({ context: "verb, enters multi-select mode for threads" })`Select`,
    icon: "checkmark.circle",
  },
  { id: "mark-unread", label: msg("Mark unread"), icon: "envelope.badge" },
  { id: "settle", label: msg({ context: "verb, thread action" })`Settle`, icon: "checkmark" },
  { id: "share-guest", label: msg("Share with guest"), icon: "person.badge.plus" },
  { id: "move-workspace", label: msg("Move to project…"), icon: "folder" },
  {
    id: "group",
    label: msg("Thread group"),
    icon: "list.bullet.indent",
    submenu: true,
  },
  { id: "turn-into-project", label: msg("Turn into project"), icon: "folder.badge.plus" },
  { id: "regenerate-title", label: msg("Regenerate title"), icon: "arrow.clockwise" },
  { id: "copy-thread-id", label: msg("Copy thread ID"), icon: "doc.on.doc" },
  {
    id: "arrange",
    label: msg({ context: "submenu for reordering threads" })`Arrange`,
    icon: "arrow.up.arrow.down",
    submenu: true,
  },
  {
    id: "auto-settle",
    label: msg("Auto-settle behavior"),
    icon: "timer",
    submenu: true,
  },
  {
    id: "auto-merge-settle",
    label: msg("Merge & settle when checks pass"),
    icon: PullRequestGlyph.merged,
  },
  {
    id: "bot",
    label: msg({ context: "thread menu item for bot supervision" })`Bot supervision`,
    icon: "eye.slash",
  },
];

export const THREAD_CONTEXT_MENU_ITEM_BY_ID: Readonly<
  Record<ThreadContextMenuItemId, ThreadContextMenuItemSpec>
> = Object.fromEntries(THREAD_CONTEXT_MENU_ITEMS.map((item) => [item.id, item])) as Readonly<
  Record<ThreadContextMenuItemId, ThreadContextMenuItemSpec>
>;

export interface ThreadContextMenuLayout {
  readonly quick: ReadonlyArray<ThreadContextMenuItemId>;
  readonly primary: ReadonlyArray<ThreadContextMenuItemId>;
  readonly secondary: ReadonlyArray<ThreadContextMenuItemId>;
  readonly hidden: ReadonlyArray<ThreadContextMenuItemId>;
}

export type StoredThreadContextMenuLayout = Readonly<Record<string, ReadonlyArray<string>>>;

export const DEFAULT_THREAD_CONTEXT_MENU_LAYOUT: ThreadContextMenuLayout = {
  quick: ["pin", "rename", "copy-thread", "archive", "delete"],
  primary: [
    "snooze",
    "new-thread-on-branch",
    "continue-elsewhere",
    "select",
    "auto-merge-settle",
    "bot",
  ],
  secondary: [
    "settle",
    "share-guest",
    "move-workspace",
    "group",
    "turn-into-project",
    "regenerate-title",
    "copy-thread-id",
    "arrange",
    "auto-settle",
    "mark-unread",
  ],
  hidden: [],
};

const KNOWN_ITEM_IDS = new Set<string>(THREAD_CONTEXT_MENU_ITEMS.map((item) => item.id));

function isKnownMenuItemId(value: string): value is ThreadContextMenuItemId {
  return KNOWN_ITEM_IDS.has(value);
}

function defaultZoneOf(id: ThreadContextMenuItemId): ThreadContextMenuZone {
  for (const zone of THREAD_CONTEXT_MENU_ZONES) {
    if (DEFAULT_THREAD_CONTEXT_MENU_LAYOUT[zone].includes(id)) return zone;
  }
  return "secondary";
}

export function resolveThreadContextMenuLayout(
  stored: StoredThreadContextMenuLayout | undefined,
): ThreadContextMenuLayout {
  const hasStoredZones =
    stored !== undefined && THREAD_CONTEXT_MENU_ZONES.some((zone) => Array.isArray(stored[zone]));
  if (!hasStoredZones) return DEFAULT_THREAD_CONTEXT_MENU_LAYOUT;

  const seen = new Set<ThreadContextMenuItemId>();
  const buckets: Record<ThreadContextMenuZone, ThreadContextMenuItemId[]> = {
    quick: [],
    primary: [],
    secondary: [],
    hidden: [],
  };

  for (const zone of THREAD_CONTEXT_MENU_ZONES) {
    const raw = stored[zone];
    if (!Array.isArray(raw)) continue;
    for (const id of raw) {
      if (typeof id !== "string" || !isKnownMenuItemId(id) || seen.has(id)) continue;
      seen.add(id);
      buckets[zone].push(id);
    }
  }

  for (const item of THREAD_CONTEXT_MENU_ITEMS) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    buckets[defaultZoneOf(item.id)].push(item.id);
  }

  if (buckets.quick.length > MAX_QUICK_MENU_ITEMS) {
    const overflow = buckets.quick.splice(MAX_QUICK_MENU_ITEMS);
    buckets.primary.unshift(...overflow);
  }

  return buckets;
}

export function isDefaultThreadContextMenuLayout(layout: ThreadContextMenuLayout): boolean {
  return THREAD_CONTEXT_MENU_ZONES.every((zone) => {
    const current = layout[zone];
    const fallback = DEFAULT_THREAD_CONTEXT_MENU_LAYOUT[zone];
    return (
      current.length === fallback.length && current.every((id, index) => id === fallback[index])
    );
  });
}

export function storedThreadContextMenuLayout(
  layout: ThreadContextMenuLayout,
): StoredThreadContextMenuLayout {
  if (isDefaultThreadContextMenuLayout(layout)) return {};
  return {
    quick: [...layout.quick],
    primary: [...layout.primary],
    secondary: [...layout.secondary],
    hidden: [...layout.hidden],
  };
}

export function findThreadContextMenuItemZone(
  layout: ThreadContextMenuLayout,
  id: ThreadContextMenuItemId,
): ThreadContextMenuZone {
  for (const zone of THREAD_CONTEXT_MENU_ZONES) {
    if (layout[zone].includes(id)) return zone;
  }
  return "secondary";
}

export function moveThreadContextMenuItem(
  layout: ThreadContextMenuLayout,
  id: ThreadContextMenuItemId,
  targetZone: ThreadContextMenuZone,
  targetIndex = Number.POSITIVE_INFINITY,
): ThreadContextMenuLayout {
  const currentZone = findThreadContextMenuItemZone(layout, id);
  if (
    targetZone === "quick" &&
    currentZone !== "quick" &&
    layout.quick.length >= MAX_QUICK_MENU_ITEMS
  ) {
    return layout;
  }

  const next: Record<ThreadContextMenuZone, ThreadContextMenuItemId[]> = {
    quick: layout.quick.filter((entry) => entry !== id),
    primary: layout.primary.filter((entry) => entry !== id),
    secondary: layout.secondary.filter((entry) => entry !== id),
    hidden: layout.hidden.filter((entry) => entry !== id),
  };
  const destination = next[targetZone];
  const clampedIndex = Math.max(0, Math.min(targetIndex, destination.length));
  destination.splice(clampedIndex, 0, id);
  return next;
}

export function reorderThreadContextMenuItem(
  layout: ThreadContextMenuLayout,
  id: ThreadContextMenuItemId,
  delta: -1 | 1,
): ThreadContextMenuLayout {
  const zone = findThreadContextMenuItemZone(layout, id);
  const list = layout[zone];
  const currentIndex = list.indexOf(id);
  const nextIndex = currentIndex + delta;
  if (currentIndex === -1 || nextIndex < 0 || nextIndex >= list.length) return layout;
  return moveThreadContextMenuItem(layout, id, zone, nextIndex);
}
