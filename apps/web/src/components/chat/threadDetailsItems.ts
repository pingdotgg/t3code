import type { ClientSettings } from "@t3tools/contracts";
import { arrayMove } from "@dnd-kit/sortable";
import { msg, type Msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: msg("Environment and worktree"), defaultVisible: true },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: true },
  { id: "scripts", label: msg("Project scripts"), defaultVisible: true },
  { id: "branch", label: msg("Branch and pull request"), defaultVisible: true },
  { id: "gitActions", label: msg("Git actions"), defaultVisible: true },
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
  { id: "usage", label: msg("Usage limits"), defaultVisible: true },
  { id: "context", label: msg("Context window"), defaultVisible: true },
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

function defaultVisible(item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) {
  if (item.id === "repositories") return settings.threadDetailsItems.gitActions ?? true;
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
  return item.id === "gitActions" && rest.repositories === undefined
    ? { ...next, repositories: settings.threadDetailsItems.gitActions ?? true }
    : next;
}

export function isDefaultThreadDetailsVisibility(visibility: ThreadDetailsVisibility) {
  return THREAD_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);
}

// The card's movable blocks, in the redesign's default order: the workspace tray's rows, then its
// meters, then the cards.
// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_BLOCKS = [
  { id: "environment", group: "workspace", label: msg("Environment and worktree") },
  { id: "openIn", group: "workspace", label: msg("Open in editor") },
  { id: "branch", group: "versionControl", label: msg("Branch and pull request") },
  { id: "git", group: "versionControl", label: msg("Git actions") },
  { id: "repositories", group: "versionControl", label: msg("Repositories") },
  { id: "scripts", group: "workspace", label: msg("Project scripts") },
  { id: "usage", group: null, label: msg("Usage limits") },
  { id: "context", group: null, label: msg("Context window") },
  {
    id: "machineLoad",
    group: null,
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
  },
  {
    id: "servers",
    group: null,
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
  },
  { id: "automations", group: null, label: msg("Automations") },
  { id: "relationships", group: null, label: msg("Lineage and side chats") },
  { id: "tasks", group: null, label: msg("Agent tasks") },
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

/** Where the redesign kept its card order before the order became a client setting. */
export const LEGACY_THREAD_DETAILS_ORDER_KEY = "thread-details:card-order";

// That order named cards by their titles, in the language the user had then.
const LEGACY_CARD_TITLES = [
  {
    block: "servers",
    english: "Servers",
    title: msg({ context: "thread details section: running dev servers" })`Servers`,
  },
  { block: "automations", english: "Automations", title: msg("Automations") },
  {
    block: "relationships",
    english: "Lineage",
    title: msg({ context: "thread details section: parent and child agents" })`Lineage`,
  },
  { block: "relationships", english: "Side chats", title: msg("Side chats") },
] as const;

/**
 * The legacy order as a block order: the cards it names take the places cards hold today, in its
 * sequence. Null when it names no card it knows.
 */
export function legacyThreadDetailsOrder(
  saved: unknown,
  translate: (message: string | Msg) => string,
): ClientSettings["threadDetailsOrder"] | null {
  if (!Array.isArray(saved)) return null;
  const named = [
    ...new Set(
      saved.flatMap((entry): ThreadDetailsBlockId[] => {
        const card = LEGACY_CARD_TITLES.find(
          (candidate) => entry === candidate.english || entry === translate(candidate.title),
        );
        return card ? [card.block] : [];
      }),
    ),
  ];
  if (named.length === 0) return null;
  const order: ThreadDetailsBlockId[] = [...DEFAULT_BLOCK_ORDER];
  const slots = order.flatMap((id, index) => (named.includes(id) ? [index] : []));
  slots.forEach((slot, index) => {
    order[slot] = named[index]!;
  });
  return isDefaultThreadDetailsOrder(order) ? [] : order;
}

/** Restore the canvas defaults and clear the retired Labs flag. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsUsageEnabled: false,
} satisfies Partial<ClientSettings>;

export function shouldShowComposerWorkspace({
  isServerThread,
  embedded,
  visibility,
}: {
  isServerThread: boolean;
  embedded: boolean;
  visibility: ThreadDetailsVisibility;
}) {
  return !isServerThread || embedded || !visibility.branch || !visibility.environment;
}
