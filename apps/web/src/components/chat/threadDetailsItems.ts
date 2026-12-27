import type { ClientSettings } from "@t3tools/contracts/settings";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: msg("Environment"), defaultVisible: true },
  { id: "workspace", label: msg("Local checkout or worktree"), defaultVisible: true },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: true },
  { id: "scripts", label: msg("Project scripts"), defaultVisible: true },
  { id: "branch", label: msg("Branch and pull request"), defaultVisible: true },
  { id: "gitActions", label: msg("Git actions"), defaultVisible: false },
  { id: "repositories", label: msg("Repositories"), defaultVisible: true },
  {
    id: "changes",
    label: msg({ context: "thread details item: version control changes" })`Changes`,
    defaultVisible: true,
  },
  {
    id: "servers",
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
    defaultVisible: true,
  },
  { id: "automations", label: msg("Automations"), defaultVisible: true },
  {
    id: "lineage",
    label: msg({ context: "thread details item: parent and child agents" })`Lineage`,
    defaultVisible: true,
  },
  { id: "sideChats", label: msg("Side chats"), defaultVisible: true },
  { id: "tasks", label: msg("Agent tasks"), defaultVisible: false },
  { id: "usage", label: msg("Usage limits"), defaultVisible: false },
  { id: "context", label: msg("Context window"), defaultVisible: false },
  {
    id: "machineLoad",
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
  },
] as const;

export type ThreadDetailsItemId = (typeof THREAD_DETAILS_ITEMS)[number]["id"];
export type ThreadDetailsVisibility = Readonly<Record<ThreadDetailsItemId, boolean>>;

/** Toggle-menu groups, in card order. Every item belongs to exactly one group. */
export const THREAD_DETAILS_GROUPS = [
  {
    id: "workspace",
    label: msg("Workspace"),
    itemIds: ["environment", "workspace", "openIn", "scripts"],
  },
  {
    id: "versionControl",
    label: msg("Version control"),
    itemIds: ["branch", "gitActions", "repositories", "changes"],
  },
  {
    id: "activity",
    label: msg("Activity"),
    itemIds: ["servers", "automations", "tasks"],
  },
  {
    id: "relationships",
    label: msg("Relationships"),
    itemIds: ["lineage", "sideChats"],
  },
  {
    id: "usage",
    label: msg("Usage"),
    itemIds: ["usage", "context", "machineLoad"],
  },
] as const;

export type ThreadDetailsGroupId = (typeof THREAD_DETAILS_GROUPS)[number]["id"];

/** Card blocks under each toggle-menu group, in toggle-group order. */
export const THREAD_DETAILS_CARD_GROUP_BLOCKS: Record<
  ThreadDetailsGroupId,
  ReadonlyArray<ThreadDetailsBlockId>
> = {
  workspace: ["environment", "workspace", "openIn", "scripts"],
  versionControl: ["branch", "git", "repositories"],
  activity: ["servers", "automations", "tasks"],
  relationships: ["relationships"],
  usage: ["usage", "context", "machineLoad"],
};

const CARD_GROUP_BY_BLOCK: Readonly<Record<ThreadDetailsBlockId, ThreadDetailsGroupId>> =
  Object.fromEntries(
    Object.entries(THREAD_DETAILS_CARD_GROUP_BLOCKS).flatMap(([groupId, blockIds]) =>
      blockIds.map((blockId) => [blockId, groupId]),
    ),
  ) as Record<ThreadDetailsBlockId, ThreadDetailsGroupId>;

/**
 * Consecutive blocks from one card group, in the given order. Saved order is global, so a block
 * dragged across groups keeps its drop destination and renders under its own group's header.
 */
export function resolveThreadDetailsCardRuns(
  blockIds: ReadonlyArray<ThreadDetailsBlockId>,
): Array<{ groupId: ThreadDetailsGroupId; blockIds: ThreadDetailsBlockId[] }> {
  const runs: Array<{ groupId: ThreadDetailsGroupId; blockIds: ThreadDetailsBlockId[] }> = [];
  for (const blockId of blockIds) {
    const groupId = CARD_GROUP_BY_BLOCK[blockId];
    const last = runs.at(-1);
    if (last && last.groupId === groupId) last.blockIds.push(blockId);
    else runs.push({ groupId, blockIds: [blockId] });
  }
  return runs;
}

/** Groups that start collapsed on the card; the glanceable Workspace and Version control stay open. */
const DEFAULT_COLLAPSED_THREAD_DETAILS_GROUPS: ReadonlyArray<ThreadDetailsGroupId> = [
  "activity",
  "relationships",
  "usage",
];

export function resolveThreadDetailsCollapsedGroups(
  settings: Pick<ClientSettings, "threadDetailsCollapsedGroups">,
): Record<ThreadDetailsGroupId, boolean> {
  return Object.fromEntries(
    THREAD_DETAILS_GROUPS.map((group) => [
      group.id,
      settings.threadDetailsCollapsedGroups[group.id] ??
        DEFAULT_COLLAPSED_THREAD_DETAILS_GROUPS.includes(group.id),
    ]),
  ) as Record<ThreadDetailsGroupId, boolean>;
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setThreadDetailsCollapsedGroup(
  settings: Pick<ClientSettings, "threadDetailsCollapsedGroups">,
  groupId: ThreadDetailsGroupId,
  collapsed: boolean,
): ClientSettings["threadDetailsCollapsedGroups"] {
  const { [groupId]: _previous, ...rest } = settings.threadDetailsCollapsedGroups;
  return collapsed === DEFAULT_COLLAPSED_THREAD_DETAILS_GROUPS.includes(groupId)
    ? rest
    : { ...rest, [groupId]: collapsed };
}

export function resolveThreadDetailsGroupCounts(
  visibility: ThreadDetailsVisibility,
): Record<ThreadDetailsGroupId, { readonly on: number; readonly total: number }> {
  return Object.fromEntries(
    THREAD_DETAILS_GROUPS.map((group) => [
      group.id,
      {
        on: group.itemIds.filter((id) => visibility[id]).length,
        total: group.itemIds.length,
      },
    ]),
  ) as Record<ThreadDetailsGroupId, { readonly on: number; readonly total: number }>;
}

type ThreadDetailsItem = (typeof THREAD_DETAILS_ITEMS)[number];
type ThreadDetailsItemSettings = Pick<
  ClientSettings,
  "threadDetailsItems" | "threadDetailsUsageEnabled"
>;

// Items split out of an older one start as that one was set, until changed here.
const SPLIT_FROM = { repositories: "gitActions", workspace: "environment" } as const;

// People who turned on the retired Labs toggle keep Usage and Context until they change them here.
function defaultVisible(item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) {
  if (item.id === "usage" || item.id === "context") return settings.threadDetailsUsageEnabled;
  if (item.id === "repositories" || item.id === "workspace")
    return settings.threadDetailsItems[SPLIT_FROM[item.id]] ?? true;
  return item.defaultVisible;
}

export function resolveThreadDetailsVisibility(
  settings: ThreadDetailsItemSettings,
): ThreadDetailsVisibility {
  return Object.fromEntries(
    THREAD_DETAILS_ITEMS.map((item) => [
      item.id,
      settings.threadDetailsItems[item.id] ?? defaultVisible(item, settings),
    ]),
  ) as Record<ThreadDetailsItemId, boolean>;
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setThreadDetailsItem(
  settings: ThreadDetailsItemSettings,
  item: ThreadDetailsItem,
  visible: boolean,
): ClientSettings["threadDetailsItems"] {
  const { [item.id]: _previous, ...rest } = settings.threadDetailsItems;
  const next = visible === defaultVisible(item, settings) ? rest : { ...rest, [item.id]: visible };
  // Changing the older item would otherwise change the split one's default with it.
  const split = Object.entries(SPLIT_FROM).find(([, from]) => from === item.id)?.[0];
  return split !== undefined && rest[split] === undefined
    ? { ...next, [split]: settings.threadDetailsItems[item.id] ?? true }
    : next;
}

export function isDefaultThreadDetailsVisibility(visibility: ThreadDetailsVisibility) {
  return THREAD_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);
}

// The card's movable blocks. A block in a group shares one section with group neighbors next to it.
// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_BLOCKS = [
  { id: "environment", group: "workspace", label: msg("Environment") },
  { id: "workspace", group: "workspace", label: msg("Local checkout or worktree") },
  { id: "openIn", group: "workspace", label: msg("Open in editor") },
  { id: "scripts", group: "workspace", label: msg("Project scripts") },
  { id: "branch", group: "versionControl", label: msg("Branch and pull request") },
  { id: "git", group: "versionControl", label: msg("Git actions") },
  { id: "repositories", group: "versionControl", label: msg("Repositories") },
  {
    id: "servers",
    group: null,
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
  },
  { id: "automations", group: null, label: msg("Automations") },
  { id: "relationships", group: null, label: msg("Lineage and side chats") },
  { id: "tasks", group: null, label: msg("Agent tasks") },
  { id: "usage", group: null, label: msg("Usage limits") },
  { id: "context", group: null, label: msg("Context window") },
  {
    id: "machineLoad",
    group: null,
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
  },
] as const;

export type ThreadDetailsBlockId = (typeof THREAD_DETAILS_BLOCKS)[number]["id"];

const DEFAULT_BLOCK_ORDER = THREAD_DETAILS_BLOCKS.map((block) => block.id);

/** Saved order first; a block it never mentions, such as one added later, keeps its default neighbor. */
export function resolveThreadDetailsOrder(
  settings: Pick<ClientSettings, "threadDetailsOrder">,
): ReadonlyArray<ThreadDetailsBlockId> {
  const order = [
    ...new Set(
      settings.threadDetailsOrder.filter((id): id is ThreadDetailsBlockId =>
        DEFAULT_BLOCK_ORDER.includes(id as ThreadDetailsBlockId),
      ),
    ),
  ];
  DEFAULT_BLOCK_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_BLOCK_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

/** Moves a block to where `target` is; an order equal to the default saves as `[]`. */
export function moveThreadDetailsBlock(
  order: ReadonlyArray<ThreadDetailsBlockId>,
  id: ThreadDetailsBlockId,
  target: ThreadDetailsBlockId,
): ClientSettings["threadDetailsOrder"] {
  const next = arrayMove([...order], order.indexOf(id), order.indexOf(target));
  return isDefaultThreadDetailsOrder(next) ? [] : next;
}

export function isDefaultThreadDetailsCollapsedGroups(
  collapsed: Record<ThreadDetailsGroupId, boolean>,
) {
  return THREAD_DETAILS_GROUPS.every(
    (group) => collapsed[group.id] === DEFAULT_COLLAPSED_THREAD_DETAILS_GROUPS.includes(group.id),
  );
}

export function isDefaultThreadDetailsOrder(order: ReadonlyArray<ThreadDetailsBlockId>) {
  return order.join() === DEFAULT_BLOCK_ORDER.join();
}

/** Also clears the retired Labs flag, so Usage and Context return to off. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsCollapsedGroups: {},
  threadDetailsUsageEnabled: false,
} satisfies Partial<ClientSettings>;
