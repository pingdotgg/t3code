// @effect-diagnostics globalTimers:off - The extension runs without an Effect runtime.
// @effect-diagnostics globalDate:off - The extension runs without an Effect runtime.
import type {
  ChromeExtensionCloseReason,
  ChromeExtensionOperation,
  ChromeExtensionServerFrame,
  ChromeNativeHostFrame,
} from "@t3tools/contracts";
import {
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_NATIVE_HOST_NAME,
} from "@t3tools/shared/chromeExtension";

import type { ActionInput } from "./actions.ts";
import { act, debuggedTabs, detach, detachAll, evaluate, read, type TabSession } from "./page.ts";
import { browserInfo, profileEmail, profileKey, profileLabel, setProfileLabel } from "./profile.ts";
import type { ConnectionState, PopupRequest, PopupResponse, PopupView } from "./popupProtocol.ts";
import { agentDownloads, trackAgentDownloads } from "./downloads.ts";
import { ANY_CHAT, type ChatRef, groupTitle, recentChats } from "./groups.ts";
import {
  ChromeFailure,
  claimTab,
  closeTab,
  forgetGroup,
  forgetSharedTab,
  getTab,
  goTab,
  inspectTab,
  isAgentTab,
  listAgentTabs,
  listOtherTabs,
  navigateTab,
  noteChat,
  openTab,
  requireChatTab,
  seenChats,
  shareTab,
  SiteChanged,
  tabOwner,
  unshareTab,
  webOrigin,
} from "./tabs.ts";
import { updateTo } from "./update.ts";

const PING_INTERVAL_MS = 20_000;
const MAX_RETRY_MS = 60_000;
const RECONNECT_ALARM = "reconnect";
const PAUSED_KEY = "paused";

let port: chrome.runtime.Port | undefined;
let connection: ConnectionState = "disconnected";
let retryDelayMs = 1_000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let starting = false;
/** The port that has sent its hello; the host takes a port's first message as the hello. */
let greeted: chrome.runtime.Port | undefined;
/** Requests running now, so a cancel or Pause can end them between steps. */
const inflight = new Map<string, AbortController>();

const abortAll = () => {
  for (const controller of inflight.values()) controller.abort();
  inflight.clear();
};

/** What one native port told us before it closed. */
interface PortReport {
  hostState?: Extract<ChromeNativeHostFrame, { type: "host" }>["state"];
  closedReason?: ChromeExtensionCloseReason;
}

const WAITS_FOR_USER: ReadonlySet<ConnectionState> = new Set(["paused", "unsupported"]);

const setConnection = (next: ConnectionState) => {
  connection = next;
};

const send = (frame: object) => port?.postMessage(frame);

const scheduleRetry = () => {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void connect(), retryDelayMs);
  retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_MS);
};

const onDisconnect = (closed: chrome.runtime.Port, report: PortReport) => {
  if (port !== closed) return;
  const error = chrome.runtime.lastError?.message ?? "";
  port = undefined;
  clearInterval(pingTimer);
  // Nobody is left to answer; end the work and drop files sent for it.
  abortAll();
  blobs.clear();
  const next: ConnectionState =
    report.closedReason ??
    (report.hostState === "server_not_running"
      ? "server_not_running"
      : report.hostState === "unsupported_origin" || /not found|forbidden/i.test(error)
        ? "host_missing"
        : "disconnected");
  setConnection(next);
  if (!WAITS_FOR_USER.has(next)) scheduleRetry();
};

const connect = async () => {
  if (port !== undefined || starting || WAITS_FOR_USER.has(connection)) return;
  starting = true;
  try {
    if ((await chrome.storage.local.get(PAUSED_KEY))[PAUSED_KEY] === true) {
      setConnection("paused");
      return;
    }
  } finally {
    starting = false;
  }
  if (port !== undefined) return;
  clearTimeout(retryTimer);
  setConnection("connecting");
  const opened = chrome.runtime.connectNative(CHROME_NATIVE_HOST_NAME);
  const report: PortReport = {};
  port = opened;
  opened.onMessage.addListener((frame: ChromeExtensionServerFrame | ChromeNativeHostFrame) => {
    if (port === opened) onFrame(frame, report);
  });
  opened.onDisconnect.addListener(() => onDisconnect(opened, report));
  const [key, label, email, browser] = await Promise.all([
    profileKey(),
    profileLabel(),
    profileEmail(),
    browserInfo(),
  ]);
  if (port !== opened) return;
  greeted = opened;
  send({
    type: "hello",
    protocol: CHROME_EXTENSION_PROTOCOL_VERSION,
    version: chrome.runtime.getManifest().version,
    browser,
    profile: {
      key,
      ...(label === "" ? {} : { label }),
      ...(email === undefined ? {} : { email }),
    },
  });
};

const disconnect = (next: ConnectionState) => {
  const current = port;
  port = undefined;
  clearInterval(pingTimer);
  clearTimeout(retryTimer);
  abortAll();
  blobs.clear();
  current?.disconnect();
  setConnection(next);
};

/** Files the server sends ahead of the request that uses them, as base64 pieces. */
const blobs = new Map<string, { pieces: string[]; complete: boolean; at: number }>();
// A file whose request never came is dropped after this, so failed sends cannot pile up.
const BLOB_TTL_MS = 120_000;

const receiveBlob = (frame: Extract<ChromeExtensionServerFrame, { type: "blob" }>) => {
  const now = Date.now();
  for (const [id, blob] of blobs) if (now - blob.at > BLOB_TTL_MS) blobs.delete(id);
  const blob = blobs.get(frame.id) ?? { pieces: [], complete: false, at: now };
  blob.pieces[frame.index] = frame.data;
  blob.complete = frame.last;
  blobs.set(frame.id, blob);
};

/** The blob ids a request's actions name, so they go once the request ends however it ends. */
const blobIdsOf = (input: unknown): ReadonlyArray<string> => {
  const actions = (input as { readonly actions?: unknown } | null)?.actions;
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((action) => {
    const blob = (action as { readonly image?: { readonly blob?: unknown } } | null)?.image?.blob;
    return typeof blob === "string" ? [blob] : [];
  });
};

const takeBlob = (id: string) => {
  const blob = blobs.get(id);
  blobs.delete(id);
  if (blob === undefined || !blob.complete)
    throw new ChromeFailure("failed", "The file did not arrive.");
  return blob.pieces.join("");
};

const required = <A>(value: A | undefined, what: string): A => {
  if (value === undefined) throw new ChromeFailure("failed", `Missing ${what}.`);
  return value;
};

const httpUrl = (value: unknown) => {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new ChromeFailure("failed", "Only http(s) URLs can be opened.");
  }
  return url.toString();
};

/**
 * Origins the server allowed this request on. Without a list nothing is checked; with one, a tab
 * that moves to another site stops the request before it reads or touches the new page.
 */
const sitesOf = (value: unknown): ReadonlySet<string> | undefined =>
  Array.isArray(value)
    ? new Set(value.filter((entry): entry is string => typeof entry === "string"))
    : undefined;

/** The chat a request is for. Without one, only the tabs shared with every chat. */
const chatOf = (value: unknown): ChatRef => {
  const chat = (value ?? {}) as { readonly id?: unknown; readonly title?: unknown };
  return typeof chat.id === "string" && chat.id !== ""
    ? { id: chat.id, title: typeof chat.title === "string" ? chat.title : "" }
    : { id: ANY_CHAT, title: "" };
};

const TAB_OPERATIONS: ReadonlySet<ChromeExtensionOperation> = new Set([
  "navigate",
  "snapshot",
  "act",
  "evaluate",
  "close",
]);

const HISTORY_MOVES: ReadonlySet<unknown> = new Set(["back", "forward", "reload"]);

/** Lets a chat's tabs go when its work ends, so Chrome's debugging banner leaves them. */
const releaseChat = async (chatId: string) => {
  for (const tabId of await debuggedTabs()) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const owner = tab === undefined ? undefined : await tabOwner(tab);
    if (tab === undefined || owner === undefined || owner === chatId || owner === ANY_CHAT) {
      await detach(tabId);
    }
  }
};

const dispatch = async (
  operation: ChromeExtensionOperation,
  rawInput: unknown,
  signal: AbortSignal,
) => {
  const input = (rawInput ?? {}) as Record<string, unknown>;
  const tabId = () => required(input.tabId as number | undefined, "tabId");
  const chat = chatOf(input.thread);
  const sites = sitesOf(input.sites);
  await noteChat(chat);
  if (TAB_OPERATIONS.has(operation)) await requireChatTab(tabId(), chat.id);
  // Checked before every debugger command: the user can stop sharing, the server cancel, or the
  // page go to a site nobody allowed, mid-request.
  const session = (): TabSession => {
    const id = tabId();
    return {
      tabId: id,
      guard: async () => {
        if (signal.aborted) throw new ChromeFailure("stopped");
        const tab = await requireChatTab(id, chat.id);
        const origin = webOrigin(tab.pendingUrl ?? tab.url);
        if (sites !== undefined && origin !== undefined && !sites.has(origin)) {
          throw new SiteChanged(origin);
        }
      },
    };
  };
  switch (operation) {
    case "status":
      return {
        extensionVersion: chrome.runtime.getManifest().version,
        tabs: await listAgentTabs(chat.id),
        ...(input.openTabs === true ? { otherTabs: await listOtherTabs() } : {}),
        downloads: await agentDownloads(chat.id),
      };
    case "inspect":
      return inspectTab(tabId(), chat.id);
    case "claim":
      return claimTab(tabId(), chat);
    case "release":
      if (chat.id !== ANY_CHAT) await releaseChat(chat.id);
      return null;
    case "open":
      return openTab(
        httpUrl(input.url),
        input.active === true,
        chat,
        typeof input.group === "string" ? input.group : undefined,
      );
    case "navigate":
      return HISTORY_MOVES.has(input.go)
        ? goTab(tabId(), input.go as "back" | "forward" | "reload")
        : navigateTab(tabId(), httpUrl(input.url));
    case "snapshot":
      return read(
        session(),
        input.mode === "screenshot" || input.mode === "both" ? input.mode : "tree",
      );
    case "act": {
      const actions = (input.actions ?? []) as ReadonlyArray<
        Omit<ActionInput, "image"> & {
          readonly image?: {
            readonly blob: string;
            readonly name: string;
            readonly mimeType: string;
          };
        }
      >;
      return act(
        session(),
        actions.map(({ image, ...action }) =>
          image === undefined
            ? action
            : { ...action, image: { ...image, data: takeBlob(image.blob) } },
        ),
        input.snapshot !== false,
      );
    }
    case "evaluate":
      return evaluate(session(), String(input.expression ?? ""), input.awaitPromise !== false);
    case "close":
      await closeTab(tabId());
      return null;
  }
};

const handleRequest = async (frame: Extract<ChromeExtensionServerFrame, { type: "request" }>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  inflight.set(frame.id, controller);
  try {
    const result = await Promise.race([
      dispatch(frame.operation, frame.input, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Ends the work too, not only the wait for it.
          controller.abort();
          reject(new ChromeFailure("timeout"));
        }, frame.timeoutMs);
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new ChromeFailure("stopped")), {
          once: true,
        });
      }),
    ]);
    send({ type: "response", id: frame.id, ok: true, result: result ?? null });
  } catch (error) {
    const failure =
      error instanceof ChromeFailure
        ? error
        : new ChromeFailure("failed", error instanceof Error ? error.message : String(error));
    send({
      type: "response",
      id: frame.id,
      ok: false,
      reason: failure.reason,
      ...(failure.message === failure.reason ? {} : { detail: failure.message }),
    });
  } finally {
    clearTimeout(timer);
    inflight.delete(frame.id);
    for (const id of blobIdsOf(frame.input)) blobs.delete(id);
  }
};

const onFrame = (frame: ChromeExtensionServerFrame | ChromeNativeHostFrame, report: PortReport) => {
  switch (frame.type) {
    case "ready":
      retryDelayMs = 1_000;
      setConnection("connected");
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS);
      return;
    case "request":
      void handleRequest(frame);
      return;
    case "cancel":
      inflight.get(frame.id)?.abort();
      return;
    case "blob":
      receiveBlob(frame);
      return;
    case "closed":
      report.closedReason = frame.reason;
      return;
    case "host":
      report.hostState = frame.state;
      return;
    case "bundle":
      void updateTo(frame.build).catch(() => undefined);
      return;
    case "pong":
      return;
  }
};

const EVERY_CHAT = { id: ANY_CHAT, title: "Any chat" };

const view = async (): Promise<PopupView> => {
  const [[active], agentTabs, label, email, browser, seen] = await Promise.all([
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    listAgentTabs(),
    profileLabel(),
    profileEmail(),
    browserInfo(),
    seenChats(),
  ]);
  const chats = [...recentChats(seen), EVERY_CHAT];
  const owner = active === undefined ? undefined : await tabOwner(active);
  return {
    connection,
    profile: { label, email, browser: browser.name ?? "Chrome" },
    agentTabCount: agentTabs.length,
    chats,
    tab:
      active?.id === undefined
        ? undefined
        : {
            id: active.id,
            sharedWith:
              owner === undefined
                ? undefined
                : (chats.find((chat) => chat.id === owner) ?? {
                    id: owner,
                    title: groupTitle(seen[owner]?.title ?? "", owner),
                  }),
            shareable: /^https?:/.test(active.url ?? "") && !active.pinned,
          },
  };
};

const announceProfile = async () => {
  const [label, email] = await Promise.all([profileLabel(), profileEmail()]);
  // Before the hello it would be taken for one; the hello itself carries the profile.
  if (port === undefined || port !== greeted) return;
  send({
    type: "profile",
    ...(label === "" ? {} : { label }),
    ...(email === undefined ? {} : { email }),
  });
};

const handlePopup = async (request: PopupRequest): Promise<PopupResponse> => {
  try {
    switch (request.type) {
      case "share":
        await shareTab(request.tabId, request.chat);
        break;
      case "unshare":
        await detach(request.tabId);
        await unshareTab(request.tabId);
        break;
      case "pause":
        await chrome.storage.local.set({ [PAUSED_KEY]: true });
        disconnect("paused");
        await detachAll();
        break;
      case "resume":
        await chrome.storage.local.set({ [PAUSED_KEY]: false });
        retryDelayMs = 1_000;
        setConnection("disconnected");
        await connect();
        break;
      case "label":
        await setProfileLabel(request.label);
        await announceProfile();
        break;
      case "view":
        break;
    }
    return { ok: true, view: await view() };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      view: await view(),
    };
  }
};

chrome.runtime.onMessage.addListener((request: PopupRequest, sender, respond) => {
  // No content scripts, so only this extension's own pages can send.
  if (sender.id !== chrome.runtime.id) return false;
  void handlePopup(request).then(respond);
  return true;
});

// Leaving the group, by drag or "Stop sharing", ends the agent's debugger session on that tab.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.groupId === undefined) return;
  void getTab(tabId)
    .then(async (tab) => {
      if (!(await isAgentTab(tab))) await detach(tabId);
    })
    .catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => void forgetSharedTab(tabId).catch(() => undefined));

// Chrome never reuses a group id in a session, so a removed group's record only takes space.
chrome.tabGroups.onRemoved.addListener(
  (group) => void forgetGroup(group.id).catch(() => undefined),
);

trackAgentDownloads();

// Signing in or out of the profile changes which account agents see it as.
chrome.identity.onSignInChanged.addListener(() => void announceProfile());

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
void connect();
