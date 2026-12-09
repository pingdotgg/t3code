/** The chat a request comes from; a subagent's requests name its parent chat. */
export interface ChatRef {
  readonly id: string;
  readonly title: string;
}

/** Owner of the group the user shares with every chat. */
export const ANY_CHAT = "*";
const ANY_CHAT_TITLE = "T3 Code";
const MAX_TITLE_CHARS = 24;

export const GROUP_COLORS = [
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
  "grey",
] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export interface GroupRecord {
  readonly owner: string;
  readonly title: string;
  readonly color: GroupColor;
}

/**
 * Tab groups this extension made, by group id. Ownership lives here and never in a group's
 * title, so renaming a group in Chrome changes nothing about who may use it.
 */
export type GroupRegistry = Readonly<Record<string, GroupRecord>>;

export const groupTitle = (title: string, owner = ""): string => {
  const flat = title.replace(/\s+/g, " ").trim();
  if (flat === "") return owner === ANY_CHAT || owner === "" ? ANY_CHAT_TITLE : "T3 Code chat";
  if (flat.length <= MAX_TITLE_CHARS) return flat;
  const cut = flat.slice(0, MAX_TITLE_CHARS + 1).lastIndexOf(" ");
  return (cut >= 10 ? flat.slice(0, cut) : flat.slice(0, MAX_TITLE_CHARS)).replace(
    /[\s,.;:–-]+$/,
    "",
  );
};

/** The same chat keeps the same color in every window and after restarts. */
export const groupColor = (owner: string): GroupColor => {
  if (owner === ANY_CHAT) return "blue";
  let hash = 0;
  for (let index = 0; index < owner.length; index++) {
    hash = (Math.imul(hash, 31) + owner.charCodeAt(index)) | 0;
  }
  return GROUP_COLORS[Math.abs(hash) % GROUP_COLORS.length] ?? "grey";
};

export const newGroupRecord = (owner: string, title: string): GroupRecord => ({
  owner,
  title: groupTitle(owner === ANY_CHAT ? ANY_CHAT_TITLE : title, owner),
  color: groupColor(owner),
});

export const isT3Group = (registry: GroupRegistry, groupId: number) =>
  groupId >= 0 && registry[groupId] !== undefined;

/** A chat may use its own group's tabs and the tabs the user shared with every chat. */
export const mayUse = (registry: GroupRegistry, groupId: number, chatId: string) => {
  const owner = groupId >= 0 ? registry[groupId]?.owner : undefined;
  return owner !== undefined && (owner === chatId || owner === ANY_CHAT);
};

/** Groups a chat owns, so its new tabs join them. */
export const groupsOf = (registry: GroupRegistry, owner: string): ReadonlyArray<number> =>
  Object.entries(registry)
    .filter(([, record]) => record.owner === owner)
    .map(([groupId]) => Number(groupId));

export const withGroup = (
  registry: GroupRegistry,
  groupId: number,
  record: GroupRecord,
): GroupRegistry => ({ ...registry, [groupId]: record });

export const withoutGroup = (registry: GroupRegistry, groupId: number): GroupRegistry => {
  const { [groupId]: _removed, ...rest } = registry;
  return rest;
};

/** Chats that used this profile lately, for the popup's "share with" choice. */
export type SeenChats = Readonly<Record<string, { readonly title: string; readonly at: number }>>;
const MAX_SEEN_CHATS = 12;

export const sawChat = (chats: SeenChats, chat: ChatRef, at: number): SeenChats =>
  Object.fromEntries(
    Object.entries({ ...chats, [chat.id]: { title: chat.title, at } })
      .sort(([, left], [, right]) => right.at - left.at)
      .slice(0, MAX_SEEN_CHATS),
  );

export const recentChats = (chats: SeenChats): ReadonlyArray<ChatRef> =>
  Object.entries(chats)
    .sort(([, left], [, right]) => right.at - left.at)
    .map(([id, { title }]) => ({ id, title: groupTitle(title, id) }));

/** Renames every group a chat owns; the agent picked a name for its chat's group. */
export const renamed = (registry: GroupRegistry, owner: string, title: string): GroupRegistry =>
  Object.fromEntries(
    Object.entries(registry).map(([groupId, record]) => [
      groupId,
      record.owner === owner ? { ...record, title: groupTitle(title, owner) } : record,
    ]),
  );
