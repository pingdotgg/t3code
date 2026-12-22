import type { ClientSettings } from "@t3tools/contracts";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_ITEMS = [
  // The composer already names and changes these two for a new thread, and they are fixed after that.
  { id: "environment", label: msg("Environment"), defaultVisible: false },
  { id: "workspace", label: msg("Local checkout or worktree"), defaultVisible: false },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: false },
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
  { id: "threadUsage", label: msg("Thread usage"), defaultVisible: true },
  { id: "mcp", label: msg("MCP"), defaultVisible: true },
  { id: "sideChats", label: msg("Side chats"), defaultVisible: true },
  { id: "tasks", label: msg("Agent tasks"), defaultVisible: false },
  { id: "usage", label: msg("Usage limits"), defaultVisible: true },
  { id: "context", label: msg("Context window"), defaultVisible: false },
  {
    id: "machineLoad",
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
  },
] as const;

export type ThreadDetailsItemId = (typeof THREAD_DETAILS_ITEMS)[number]["id"];
export type ThreadDetailsVisibility = Readonly<Record<ThreadDetailsItemId, boolean>>;

type ThreadDetailsItem = (typeof THREAD_DETAILS_ITEMS)[number];
type ThreadDetailsItemSettings = Pick<
  ClientSettings,
  "threadDetailsItems" | "threadDetailsUsageEnabled"
>;

// Items split out of an older one start as that one was set, until changed here.
const SPLIT_FROM = { repositories: "gitActions", workspace: "environment" } as const;

// People who turned on the retired Labs toggle keep Context until they change it here.
function defaultVisible(item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) {
  if (item.id === "context") return settings.threadDetailsUsageEnabled;
  if (item.id === "repositories" || item.id === "workspace")
    return settings.threadDetailsItems[SPLIT_FROM[item.id]] ?? item.defaultVisible;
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
  const split = THREAD_DETAILS_ITEMS.find(
    ({ id }) => id in SPLIT_FROM && SPLIT_FROM[id as keyof typeof SPLIT_FROM] === item.id,
  );
  return split !== undefined && rest[split.id] === undefined
    ? { ...next, [split.id]: defaultVisible(split, settings) }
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
  { id: "threadUsage", group: null, label: msg("Thread usage") },
  { id: "usage", group: null, label: msg("Usage limits") },
  { id: "mcp", group: null, label: msg("MCP") },
  { id: "tasks", group: null, label: msg("Agent tasks") },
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

export function isDefaultThreadDetailsOrder(order: ReadonlyArray<ThreadDetailsBlockId>) {
  return order.join() === DEFAULT_BLOCK_ORDER.join();
}

/** Also clears the retired Labs flag, so Context returns to off. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsUsageEnabled: false,
} satisfies Partial<ClientSettings>;
