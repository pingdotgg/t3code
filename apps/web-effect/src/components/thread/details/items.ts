import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

// apps/web threadDetailsItems: what the details card shows, from the client setting Settings →
// Appearance writes. Settings keeps its own copy of this list in its lazy page.

// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: msg("Environment and worktree"), defaultVisible: true },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: true },
  { id: "scripts", label: msg("Project scripts"), defaultVisible: true },
  { id: "branch", label: msg("Branch and pull request"), defaultVisible: true },
  { id: "gitActions", label: msg("Git actions"), defaultVisible: true },
  {
    id: "changes",
    label: msg("Changes", { $context: "thread details item: version control changes" }),
    defaultVisible: true,
  },
  {
    id: "servers",
    label: msg("Servers", { $context: "thread details item: running dev servers" }),
    defaultVisible: true,
  },
  { id: "automations", label: msg("Automations"), defaultVisible: true },
  {
    id: "lineage",
    label: msg("Lineage", { $context: "thread details item: parent and child agents" }),
    defaultVisible: true,
  },
  { id: "sideChats", label: msg("Side chats"), defaultVisible: true },
  { id: "usage", label: msg("Usage limits"), defaultVisible: false },
  { id: "context", label: msg("Context window"), defaultVisible: false },
] as const;

export type ThreadDetailsItemId = (typeof THREAD_DETAILS_ITEMS)[number]["id"];
export type ThreadDetailsVisibility = Readonly<Record<ThreadDetailsItemId, boolean>>;

/** The two client settings the card's visibility reads. */
export const ThreadDetailsItemSettings = Schema.Struct({
  threadDetailsItems: Schema.Record(Schema.String, Schema.Boolean),
  threadDetailsUsageEnabled: Schema.Boolean,
});
export type ThreadDetailsItemSettings = typeof ThreadDetailsItemSettings.Type;

export const itemSettingsOf = (settings: ClientSettings): ThreadDetailsItemSettings => ({
  threadDetailsItems: settings.threadDetailsItems,
  threadDetailsUsageEnabled: settings.threadDetailsUsageEnabled,
});

type ThreadDetailsItem = (typeof THREAD_DETAILS_ITEMS)[number];

// People who turned on the retired Labs toggle keep Usage and Context until they change them here.
const defaultVisible = (item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) =>
  item.id === "usage" || item.id === "context"
    ? settings.threadDetailsUsageEnabled
    : item.defaultVisible;

export function resolveThreadDetailsVisibility(
  settings: ThreadDetailsItemSettings,
): ThreadDetailsVisibility {
  const visible = (item: ThreadDetailsItem) =>
    settings.threadDetailsItems[item.id] ?? defaultVisible(item, settings);
  return {
    environment: visible(THREAD_DETAILS_ITEMS[0]),
    openIn: visible(THREAD_DETAILS_ITEMS[1]),
    scripts: visible(THREAD_DETAILS_ITEMS[2]),
    branch: visible(THREAD_DETAILS_ITEMS[3]),
    gitActions: visible(THREAD_DETAILS_ITEMS[4]),
    changes: visible(THREAD_DETAILS_ITEMS[5]),
    servers: visible(THREAD_DETAILS_ITEMS[6]),
    automations: visible(THREAD_DETAILS_ITEMS[7]),
    lineage: visible(THREAD_DETAILS_ITEMS[8]),
    sideChats: visible(THREAD_DETAILS_ITEMS[9]),
    usage: visible(THREAD_DETAILS_ITEMS[10]),
    context: visible(THREAD_DETAILS_ITEMS[11]),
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
  return {
    threadDetailsItems:
      visible === defaultVisible(item, settings) ? rest : { ...rest, [item.id]: visible },
  };
}

export const isDefaultThreadDetailsVisibility = (visibility: ThreadDetailsVisibility) =>
  THREAD_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultVisible);

/** Also clears the retired Labs flag, so Usage and Context return to off. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsUsageEnabled: false,
} satisfies ClientSettingsPatch;
