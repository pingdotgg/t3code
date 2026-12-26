import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

// apps/web threadDetailsItems: what the details card shows, from the client setting Settings →
// Appearance writes. Settings keeps its own copy of this list in its lazy page.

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

/** The client settings the card's visibility and block order read. */
export const ThreadDetailsItemSettings = Schema.Struct({
  threadDetailsItems: Schema.Record(Schema.String, Schema.Boolean),
  threadDetailsOrder: Schema.Array(Schema.String),
  threadDetailsUsageEnabled: Schema.Boolean,
});
export type ThreadDetailsItemSettings = typeof ThreadDetailsItemSettings.Type;

export const itemSettingsOf = (settings: ClientSettings): ThreadDetailsItemSettings => ({
  threadDetailsItems: settings.threadDetailsItems,
  threadDetailsOrder: settings.threadDetailsOrder,
  threadDetailsUsageEnabled: settings.threadDetailsUsageEnabled,
});

type ThreadDetailsItem = (typeof THREAD_DETAILS_ITEMS)[number];

// Items split out of an older one start as that one was set, until changed here.
const SPLIT_FROM = { repositories: "gitActions", workspace: "environment" } as const;

// People who turned on the retired Labs toggle keep Usage and Context until they change them here.
const defaultVisible = (item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) => {
  if (item.id === "usage" || item.id === "context") return settings.threadDetailsUsageEnabled;
  if (item.id === "repositories" || item.id === "workspace")
    return settings.threadDetailsItems[SPLIT_FROM[item.id]] ?? true;
  return item.defaultVisible;
};

export function resolveThreadDetailsVisibility(
  settings: ThreadDetailsItemSettings,
): ThreadDetailsVisibility {
  const visible = (item: ThreadDetailsItem) =>
    settings.threadDetailsItems[item.id] ?? defaultVisible(item, settings);
  return {
    environment: visible(THREAD_DETAILS_ITEMS[0]),
    workspace: visible(THREAD_DETAILS_ITEMS[1]),
    openIn: visible(THREAD_DETAILS_ITEMS[2]),
    scripts: visible(THREAD_DETAILS_ITEMS[3]),
    branch: visible(THREAD_DETAILS_ITEMS[4]),
    gitActions: visible(THREAD_DETAILS_ITEMS[5]),
    repositories: visible(THREAD_DETAILS_ITEMS[6]),
    changes: visible(THREAD_DETAILS_ITEMS[7]),
    servers: visible(THREAD_DETAILS_ITEMS[8]),
    automations: visible(THREAD_DETAILS_ITEMS[9]),
    lineage: visible(THREAD_DETAILS_ITEMS[10]),
    sideChats: visible(THREAD_DETAILS_ITEMS[11]),
    tasks: visible(THREAD_DETAILS_ITEMS[12]),
    usage: visible(THREAD_DETAILS_ITEMS[13]),
    context: visible(THREAD_DETAILS_ITEMS[14]),
    machineLoad: visible(THREAD_DETAILS_ITEMS[15]),
  };
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setThreadDetailsItem(
  settings: ThreadDetailsItemSettings,
  id: string,
  visible: boolean,
): ClientSettingsPatch {
  const item = THREAD_DETAILS_ITEMS.find((entry) => entry.id === id);
  if (item === undefined) return {};
  const { [item.id]: _previous, ...rest } = settings.threadDetailsItems;
  const next = visible === defaultVisible(item, settings) ? rest : { ...rest, [item.id]: visible };
  // Changing the older item would otherwise change the split one's default with it.
  const split =
    item.id === "gitActions" ? "repositories" : item.id === "environment" ? "workspace" : null;
  return {
    threadDetailsItems:
      split !== null && rest[split] === undefined
        ? { ...next, [split]: settings.threadDetailsItems[item.id] ?? true }
        : next,
  };
}

export const isDefaultThreadDetailsVisibility = (visibility: ThreadDetailsVisibility) =>
  THREAD_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);

// apps/web THREAD_DETAILS_BLOCKS: the card's movable blocks. A block in a group shares one section
// with group neighbors next to it. Ids are stored in client settings, so never rename one; the
// list keeps apps/web's blocks this card does not draw yet, so an order saved here keeps them.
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

export type ThreadDetailsBlock = (typeof THREAD_DETAILS_BLOCKS)[number];
export type ThreadDetailsBlockId = ThreadDetailsBlock["id"];

const DEFAULT_BLOCK_ORDER: ReadonlyArray<ThreadDetailsBlockId> = THREAD_DETAILS_BLOCKS.map(
  (block) => block.id,
);
const isBlockId = (id: string): id is ThreadDetailsBlockId =>
  DEFAULT_BLOCK_ORDER.includes(id as ThreadDetailsBlockId);

/** Saved order first; a block it never mentions, such as one added later, keeps its default neighbor. */
export function resolveThreadDetailsOrder(
  settings: Pick<ThreadDetailsItemSettings, "threadDetailsOrder">,
): ReadonlyArray<ThreadDetailsBlockId> {
  const order = [...new Set(settings.threadDetailsOrder.filter(isBlockId))];
  DEFAULT_BLOCK_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_BLOCK_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });
  return order;
}

export const isDefaultThreadDetailsOrder = (order: ReadonlyArray<ThreadDetailsBlockId>) =>
  order.join() === DEFAULT_BLOCK_ORDER.join();

/** Moves a block to where `target` is, so one moved down lands after it; the default saves as `[]`. */
export function moveThreadDetailsBlock(
  order: ReadonlyArray<ThreadDetailsBlockId>,
  id: ThreadDetailsBlockId,
  target: ThreadDetailsBlockId,
): ClientSettingsPatch {
  const next = order.filter((other) => other !== id);
  next.splice(order.indexOf(target), 0, id);
  return { threadDetailsOrder: isDefaultThreadDetailsOrder(next) ? [] : next };
}

/** Also clears the retired Labs flag, so Usage and Context return to off. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsUsageEnabled: false,
} satisfies ClientSettingsPatch;
