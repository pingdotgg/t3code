// @effect-diagnostics globalTimers:off - The extension runs without an Effect runtime.
// @effect-diagnostics extendsNativeError:off - Failures cross chrome.runtime as plain reasons.
// @effect-diagnostics globalDate:off - The extension runs without an Effect runtime.
import type {
  ChromeActOutcome,
  ChromeDialog,
  ChromeExtensionErrorReason,
  ChromeTab,
} from "@t3tools/contracts";

import {
  ANY_CHAT,
  type ChatRef,
  type GroupRegistry,
  type SeenChats,
  groupsOf,
  isT3Group,
  mayUse,
  newGroupRecord,
  renamed,
  sawChat,
  withGroup,
  withoutGroup,
} from "./groups.ts";
import { sessionRestored } from "./update.ts";

const GROUPS_KEY = "groups";
const CHATS_KEY = "chats";
/** Tab id → the origin it had when the user shared it; sharing a tab allows its site. */
const SHARED_KEY = "shared";
const LOAD_TIMEOUT_MS = 20_000;
const NOTE_CHAT_EVERY_MS = 60_000;

export class ChromeFailure extends Error {
  readonly reason: ChromeExtensionErrorReason;
  constructor(reason: ChromeExtensionErrorReason, detail?: string) {
    super(detail ?? reason);
    this.reason = reason;
  }
}

/** A dialog blocks the page; the request reports it rather than failing or hanging. */
export class DialogOpen extends ChromeFailure {
  readonly dialog: ChromeDialog;
  /** Outcomes of the actions that ran before the batch stopped at the dialog. */
  outcomes: ReadonlyArray<ChromeActOutcome> = [];
  constructor(dialog: ChromeDialog) {
    super(
      "failed",
      `A JavaScript ${dialog.type} is open. Answer it with chrome_act action dialog.`,
    );
    this.dialog = dialog;
  }
}

/** The tab went to a site the request did not allow; what ran before it stays reported. */
export class SiteChanged extends ChromeFailure {
  readonly origin: string;
  outcomes: ReadonlyArray<ChromeActOutcome> = [];
  constructor(origin: string) {
    super("site_not_allowed", origin);
    this.origin = origin;
  }
}

/** The site of an http(s) URL; other pages (blank, chrome://) have none. */
export const webOrigin = (url: string | undefined): string | undefined => {
  const parsed = url === undefined ? null : URL.parse(url);
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:")
    ? parsed.origin
    : undefined;
};

/** Session storage forgets groups when Chrome restarts, as Chrome forgets their ids. */
const readSession = async <A>(key: string, fallback: A): Promise<A> => {
  await sessionRestored;
  const stored = (await chrome.storage.session.get(key))[key];
  return typeof stored === "object" && stored !== null ? (stored as A) : fallback;
};

export const groupRegistry = () => readSession<GroupRegistry>(GROUPS_KEY, {});

const saveRegistry = (registry: GroupRegistry) =>
  chrome.storage.session.set({ [GROUPS_KEY]: registry });

let registryLock: Promise<unknown> = Promise.resolve();

/** Runs registry read-modify-writes one at a time, so parallel opens never drop a group. */
const withRegistryLock = <A>(work: () => Promise<A>): Promise<A> => {
  const run = registryLock.then(work, work);
  registryLock = run.catch(() => undefined);
  return run;
};

export const seenChats = () => readSession<SeenChats>(CHATS_KEY, {});

/** Remembers the chats that use this profile, so the popup can offer to share a tab with one. */
export const noteChat = async (chat: ChatRef) => {
  if (chat.id === ANY_CHAT) return;
  const chats = await seenChats();
  const now = Date.now();
  const known = chats[chat.id];
  if (known?.title === chat.title && now - known.at < NOTE_CHAT_EVERY_MS) return;
  await chrome.storage.session.set({ [CHATS_KEY]: sawChat(chats, chat, now) });
};

/** Who a tab is shared with: a chat id, ANY_CHAT, or undefined outside T3 Code's groups. */
export const tabOwner = async (tab: chrome.tabs.Tab) =>
  tab.groupId >= 0 ? (await groupRegistry())[tab.groupId]?.owner : undefined;

export const isAgentTab = async (tab: chrome.tabs.Tab) =>
  isT3Group(await groupRegistry(), tab.groupId);

export const describeTab = (tab: chrome.tabs.Tab): ChromeTab => ({
  tabId: tab.id ?? -1,
  url: tab.url ?? tab.pendingUrl ?? "",
  title: tab.title ?? "",
  active: tab.active,
  loading: tab.status !== "complete",
});

export const getTab = async (tabId: number) => {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new ChromeFailure("tab_not_found");
  }
};

/** The only gate on agent access: a tab must sit in a group T3 Code made for this chat or every chat. */
export const requireChatTab = async (tabId: number, chatId: string) => {
  const tab = await getTab(tabId);
  if (!mayUse(await groupRegistry(), tab.groupId, chatId)) {
    throw new ChromeFailure("tab_not_allowed");
  }
  return tab;
};

/** Every chat's tabs; without a chat, all of T3 Code's. */
export const listAgentTabs = async (chatId?: string) => {
  const [tabs, registry] = await Promise.all([chrome.tabs.query({}), groupRegistry()]);
  return tabs
    .filter((tab) =>
      chatId === undefined
        ? isT3Group(registry, tab.groupId)
        : mayUse(registry, tab.groupId, chatId),
    )
    .map(describeTab);
};

const liveGroups = async (registry: GroupRegistry, owner: string) =>
  (
    await Promise.all(
      groupsOf(registry, owner).map((groupId) =>
        chrome.tabGroups.get(groupId).catch(() => undefined),
      ),
    )
  ).filter((group) => group !== undefined);

/** Puts a tab into its owner's group in that window, making the group the first time. */
const addToGroup = (tabId: number, windowId: number, owner: string, title: string) =>
  withRegistryLock(() => addToGroupNow(tabId, windowId, owner, title));

const addToGroupNow = async (tabId: number, windowId: number, owner: string, title: string) => {
  const registry = await groupRegistry();
  const existing = (await liveGroups(registry, owner)).find((group) => group.windowId === windowId);
  if (existing) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return;
  }
  const known = groupsOf(registry, owner)
    .map((groupId) => registry[groupId])
    .find((record) => record !== undefined);
  const record = known ?? newGroupRecord(owner, title);
  const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
  await saveRegistry(withGroup(await groupRegistry(), groupId, record));
  await chrome.tabGroups.update(groupId, { title: record.title, color: record.color });
};

/** Names every group a chat owns; groups the user renamed in Chrome take the new name too. */
const renameGroups = async (owner: string, title: string) => {
  const registry = await withRegistryLock(async () => {
    const next = renamed(await groupRegistry(), owner, title);
    await saveRegistry(next);
    return next;
  });
  await Promise.all(
    groupsOf(registry, owner).map((groupId) =>
      chrome.tabGroups
        .update(groupId, { title: registry[groupId]?.title ?? "" })
        .catch(() => undefined),
    ),
  );
};

/** Chrome drops a group when its last tab leaves; its id is never handed out again this session. */
export const forgetGroup = (groupId: number) =>
  withRegistryLock(async () => saveRegistry(withoutGroup(await groupRegistry(), groupId)));

const sharedOrigins = () => readSession<Readonly<Record<string, string>>>(SHARED_KEY, {});

const setSharedOrigin = (tabId: number, origin: string | undefined) =>
  withRegistryLock(async () => {
    const { [tabId]: _previous, ...rest } = await sharedOrigins();
    await chrome.storage.session.set({
      [SHARED_KEY]: origin === undefined ? rest : { ...rest, [tabId]: origin },
    });
  });

export const forgetSharedTab = (tabId: number) => setSharedOrigin(tabId, undefined);

/** A tab that can join a group: an unpinned web page. */
const groupable = (tab: chrome.tabs.Tab, verb: "share" | "claim") => {
  if (tab.pinned) throw new ChromeFailure("failed", `Unpin the tab to ${verb} it.`);
  if (webOrigin(tab.url) === undefined) {
    throw new ChromeFailure("failed", `Only web pages can be ${verb}d.`);
  }
};

export const shareTab = async (tabId: number, owner: string) => {
  const tab = await getTab(tabId);
  groupable(tab, "share");
  const title = owner === ANY_CHAT ? "" : ((await seenChats())[owner]?.title ?? "");
  await addToGroup(tabId, tab.windowId, owner, title);
  await setSharedOrigin(tabId, webOrigin(tab.url));
};

export const unshareTab = async (tabId: number) => {
  const tab = await getTab(tabId);
  if (!(await isAgentTab(tab))) throw new ChromeFailure("tab_not_allowed");
  if (tab.id !== undefined) await chrome.tabs.ungroup(tab.id);
  await forgetSharedTab(tabId);
};

/** What the server checks before a chat uses a tab: its address and who may use it, no content. */
export const inspectTab = async (tabId: number, chatId: string) => {
  const [tab, registry, shared] = await Promise.all([
    getTab(tabId),
    groupRegistry(),
    sharedOrigins(),
  ]);
  const { url, title } = describeTab(tab);
  const sharedOrigin = shared[tabId];
  return {
    tabId,
    url,
    title,
    mayUse: mayUse(registry, tab.groupId, chatId),
    ...(sharedOrigin === undefined ? {} : { sharedOrigin }),
  };
};

/** The user's web tabs a chat could claim: none of its own, and none another chat holds. */
export const listOtherTabs = async () => {
  const [tabs, registry] = await Promise.all([chrome.tabs.query({}), groupRegistry()]);
  return tabs
    .filter(
      (tab) => !isT3Group(registry, tab.groupId) && !tab.pinned && webOrigin(tab.url) !== undefined,
    )
    .map(describeTab);
};

/** Moves one of the user's tabs into the chat's group; the server allowed its site first. */
export const claimTab = async (tabId: number, chat: ChatRef) => {
  const tab = await getTab(tabId);
  const registry = await groupRegistry();
  if (mayUse(registry, tab.groupId, chat.id)) return describeTab(tab);
  if (isT3Group(registry, tab.groupId)) {
    throw new ChromeFailure("tab_not_allowed", "That tab belongs to another chat.");
  }
  groupable(tab, "claim");
  await addToGroup(tabId, tab.windowId, chat.id, chat.title);
  return describeTab(await getTab(tabId));
};

/** Resolves when the tab finishes loading, or with what it has after the load timeout. */
export const waitForLoad = (tabId: number, start: () => Promise<unknown>) =>
  new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error !== undefined) reject(error);
      else getTab(tabId).then(resolve, reject);
    };
    const onUpdated = (updatedId: number, change: { status?: string }) => {
      if (updatedId === tabId && change.status === "complete") finish();
    };
    const onRemoved = (removedId: number) => {
      if (removedId === tabId) finish(new ChromeFailure("tab_not_found"));
    };
    const timer = setTimeout(() => finish(), LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    // A fast page can finish before the listener is added.
    start()
      .then(() => chrome.tabs.get(tabId))
      .then((tab) => {
        if (tab.status === "complete" && tab.pendingUrl === undefined) finish();
      })
      .catch(finish);
  });

/** Opens beside the chat's other tabs when it has some, else in the window the user last used. */
export const openTab = async (url: string, active: boolean, chat: ChatRef, group?: string) => {
  if (group !== undefined && group.trim() !== "") await renameGroups(chat.id, group);
  const own = await liveGroups(await groupRegistry(), chat.id);
  const window =
    own[0] === undefined
      ? await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined)
      : { id: own[0].windowId };
  const created =
    window?.id === undefined
      ? (await chrome.windows.create({ url, focused: false }))?.tabs?.[0]
      : await chrome.tabs.create({ windowId: window.id, url, active });
  if (created?.id === undefined) throw new ChromeFailure("failed", "Chrome did not open a tab.");
  const tabId = created.id;
  await addToGroup(tabId, created.windowId, chat.id, group ?? chat.title);
  const loaded = await waitForLoad(tabId, async () => undefined);
  return describeTab(loaded);
};

export const navigateTab = async (tabId: number, url: string) =>
  describeTab(await waitForLoad(tabId, () => chrome.tabs.update(tabId, { url })));

/** History back or forward, or a reload; without history to go to, the tab stays as it is. */
export const goTab = async (tabId: number, go: "back" | "forward" | "reload") =>
  describeTab(
    await waitForLoad(tabId, () =>
      go === "reload"
        ? chrome.tabs.reload(tabId)
        : (go === "back" ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId)).catch(() => {
            throw new ChromeFailure("failed", `There is no page to go ${go} to.`);
          }),
    ),
  );

export const closeTab = (tabId: number) => chrome.tabs.remove(tabId);
