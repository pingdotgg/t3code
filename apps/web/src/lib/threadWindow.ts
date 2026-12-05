import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  DesktopThreadWindowTarget,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { buildThreadRouteParams } from "~/threadRoutes";

const THREAD_WINDOW_QUERY_PARAM = "window";
const THREAD_WINDOW_QUERY_VALUE = "thread";
const THREAD_WINDOW_OPENER_QUERY_PARAM = "opener";
const THREAD_WINDOW_SESSION_KEY = "t3code:thread-window";
const THREAD_WINDOW_OPENER_SESSION_KEY = "t3code:thread-window-opener";
const MAIN_WINDOW_NAME_PREFIX = "t3-main-window:";
const THREAD_WINDOW_CHANNEL_NAME = "t3code:thread-windows";
const THREAD_POPUP_WIDTH = 820;
const THREAD_POPUP_HEIGHT = 740;
const THREAD_POPUP_OFFSET_PX = 32;
const RETURN_TO_MAIN_ACK_TIMEOUT_MS = 200;
const MAX_OPENER_RELAY_HOPS = 8;

export interface OpenThreadPopoutOptions {
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly connect?: boolean | undefined;
}

export interface ReservedWebThreadPopout {
  readonly open: (
    threadRef: ScopedThreadRef,
    options?: OpenThreadPopoutOptions,
  ) => Promise<boolean>;
  readonly close: () => void;
}

type ComposerDraftSyncBridge = {
  readonly flush: () => void;
  readonly syncThread: (threadRef: ScopedThreadRef) => void;
};

let composerDraftSyncBridge: ComposerDraftSyncBridge | null = null;
const activeThreadWindowComposerSends = new Map<string, number>();

export function registerComposerDraftSyncBridge(bridge: ComposerDraftSyncBridge): void {
  composerDraftSyncBridge = bridge;
}

/** Tracks in-flight composer sends so returning to the main window cannot abort an active submit. */
export async function withThreadWindowComposerSend<T>(
  threadKey: string,
  work: () => Promise<T>,
): Promise<T> {
  activeThreadWindowComposerSends.set(
    threadKey,
    (activeThreadWindowComposerSends.get(threadKey) ?? 0) + 1,
  );
  try {
    return await work();
  } finally {
    const next = (activeThreadWindowComposerSends.get(threadKey) ?? 0) - 1;
    if (next <= 0) {
      activeThreadWindowComposerSends.delete(threadKey);
    } else {
      activeThreadWindowComposerSends.set(threadKey, next);
    }
  }
}

async function getPendingThreadWindowCloseBlocker(
  threadRef: ScopedThreadRef,
): Promise<"submitting" | "uploading" | null> {
  const key = scopedThreadKey(threadRef);
  if ((activeThreadWindowComposerSends.get(key) ?? 0) > 0) {
    return "submitting";
  }
  try {
    const [
      { useComposerDraftStore },
      { useAttachmentUploadStore },
      { countPreparingComposerImages },
    ] = await Promise.all([
      import("~/composerDraftStore"),
      import("~/lib/attachmentUploadQueue"),
      import("~/components/chat/preparingComposerImages"),
    ]);
    const composerState = useComposerDraftStore.getState();
    if (composerState.backgroundSubmissionThreadKeys[key] === true) {
      return "submitting";
    }
    if (countPreparingComposerImages(key) > 0) {
      return "uploading";
    }
    const draft = composerState.draftsByThreadKey[key];
    if (draft) {
      const uploadsByImageId = useAttachmentUploadStore.getState().uploadsByImageId;
      for (const image of draft.images) {
        if (uploadsByImageId[image.id]?.status === "uploading") {
          return "uploading";
        }
      }
      for (const file of draft.files) {
        if (
          uploadsByImageId[file.id]?.status === "uploading" ||
          (file.file !== null && file.uploadedAttachmentId === undefined)
        ) {
          return "uploading";
        }
      }
    }
  } catch {}
  return null;
}

type ThreadWindowBroadcastMessage =
  | {
      readonly type: "return-to-main";
      readonly requestId: string;
      readonly targetWindowId: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly viaEnvironmentId?: EnvironmentId | undefined;
      readonly connect?: boolean | undefined;
    }
  | {
      readonly type: "return-to-main-ack";
      readonly requestId: string;
    }
  | {
      readonly type: "sync-thread-draft";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };

type ThreadWindowOpenerMessage =
  | {
      readonly type: "t3code:thread-window:return-to-main";
      readonly requestId: string;
      readonly remainingHops: number;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly viaEnvironmentId?: EnvironmentId | undefined;
      readonly connect?: boolean | undefined;
    }
  | {
      readonly type: "t3code:thread-window:return-to-main-ack";
      readonly requestId: string;
      readonly directMain: boolean;
    };

let cachedIsThreadWindow: boolean | null = null;
let cachedOpenerWindowId: string | null | undefined = undefined;
let cachedMainWindowId: string | null = null;

function readInitialThreadWindowMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get(THREAD_WINDOW_QUERY_PARAM) === THREAD_WINDOW_QUERY_VALUE) {
      try {
        window.sessionStorage.setItem(THREAD_WINDOW_SESSION_KEY, "1");
        const opener = params.get(THREAD_WINDOW_OPENER_QUERY_PARAM);
        if (opener) {
          window.sessionStorage.setItem(THREAD_WINDOW_OPENER_SESSION_KEY, opener);
          cachedOpenerWindowId = opener;
        }
      } catch {}
      return true;
    }
  } catch {}
  try {
    return window.sessionStorage.getItem(THREAD_WINDOW_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

/** True when this browser/Electron window was opened as a standalone sidebar-less thread window. */
export function isThreadWindow(): boolean {
  if (cachedIsThreadWindow === null) {
    cachedIsThreadWindow = readInitialThreadWindowMode();
  }
  return cachedIsThreadWindow;
}

let nextRequestSeq = 0;

function makeRequestId(): string {
  nextRequestSeq += 1;
  return `${Date.now()}-${nextRequestSeq}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Unique per live browsing context: persists across same-tab reloads via `window.name`
 * without being copied on tab duplication (unlike `sessionStorage`).
 */
function getMainWindowId(): string | null {
  if (typeof window === "undefined") return null;
  if (cachedMainWindowId !== null) return cachedMainWindowId;
  try {
    if (window.name.startsWith(MAIN_WINDOW_NAME_PREFIX)) {
      const existing = window.name.slice(MAIN_WINDOW_NAME_PREFIX.length);
      if (existing) {
        cachedMainWindowId = existing;
        return existing;
      }
    }
    const created = makeRequestId();
    if (!window.name) {
      window.name = `${MAIN_WINDOW_NAME_PREFIX}${created}`;
    }
    cachedMainWindowId = created;
    return created;
  } catch {
    cachedMainWindowId = makeRequestId();
    return cachedMainWindowId;
  }
}

function getThreadWindowOpenerId(): string | null {
  if (cachedOpenerWindowId !== undefined) return cachedOpenerWindowId;
  if (typeof window === "undefined") return null;
  try {
    const fromQuery = new URLSearchParams(window.location.search).get(
      THREAD_WINDOW_OPENER_QUERY_PARAM,
    );
    if (fromQuery) {
      try {
        window.sessionStorage.setItem(THREAD_WINDOW_OPENER_SESSION_KEY, fromQuery);
      } catch {}
      cachedOpenerWindowId = fromQuery;
      return fromQuery;
    }
  } catch {}
  try {
    cachedOpenerWindowId = window.sessionStorage.getItem(THREAD_WINDOW_OPENER_SESSION_KEY) || null;
  } catch {
    cachedOpenerWindowId = null;
  }
  return cachedOpenerWindowId;
}

async function showThreadWindowToast(options: {
  readonly type: "error" | "warning";
  readonly title: string;
  readonly description: string;
}): Promise<void> {
  const { stackedThreadToast, toastManager } = await import("~/components/ui/toast");
  toastManager.add(stackedThreadToast(options));
}

function buildWebThreadUrl(
  threadRef: ScopedThreadRef,
  options?: {
    readonly baseHref?: string;
    readonly threadWindow?: boolean;
    readonly openerWindowId?: string | null;
    readonly viaEnvironmentId?: EnvironmentId | undefined;
    readonly connect?: boolean | undefined;
  },
): string {
  const baseHref = options?.baseHref ?? window.location.href;
  const url = new URL(baseHref);
  url.pathname =
    options?.viaEnvironmentId !== undefined
      ? `/linked/${encodeURIComponent(options.viaEnvironmentId)}/${encodeURIComponent(threadRef.environmentId)}/${encodeURIComponent(threadRef.threadId)}`
      : `/${encodeURIComponent(threadRef.environmentId)}/${encodeURIComponent(threadRef.threadId)}`;
  url.hash = "";
  const params = new URLSearchParams();
  if (options?.threadWindow === true) {
    params.set(THREAD_WINDOW_QUERY_PARAM, THREAD_WINDOW_QUERY_VALUE);
    if (options.openerWindowId) {
      params.set(THREAD_WINDOW_OPENER_QUERY_PARAM, options.openerWindowId);
    }
  }
  if (options?.viaEnvironmentId !== undefined && options.connect === true) {
    params.set("connect", "true");
  }
  const search = params.toString();
  url.search = search ? `?${search}` : "";
  return url.toString();
}

function threadPopoutWindowName(
  threadRef: ScopedThreadRef,
  options?: OpenThreadPopoutOptions,
): string {
  return options?.viaEnvironmentId !== undefined
    ? `t3-thread-window:linked:${encodeURIComponent(options.viaEnvironmentId)}:${encodeURIComponent(threadRef.environmentId)}:${encodeURIComponent(threadRef.threadId)}`
    : `t3-thread-window:${encodeURIComponent(threadRef.environmentId)}:${encodeURIComponent(threadRef.threadId)}`;
}

function buildWebPopupFeatures(): string {
  const left = Math.max(0, Math.round(window.screenX + THREAD_POPUP_OFFSET_PX));
  const top = Math.max(0, Math.round(window.screenY + THREAD_POPUP_OFFSET_PX));
  return [
    "popup=yes",
    `width=${THREAD_POPUP_WIDTH}`,
    `height=${THREAD_POPUP_HEIGHT}`,
    `left=${left}`,
    `top=${top}`,
    "resizable=yes",
    "scrollbars=yes",
  ].join(",");
}

function broadcastWebThreadDraftSync(threadRef: ScopedThreadRef): void {
  if (isElectron || typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(THREAD_WINDOW_CHANNEL_NAME);
  const message: ThreadWindowBroadcastMessage = {
    type: "sync-thread-draft",
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  channel.postMessage(message);
  channel.close();
}

async function showPopupBlockedToast(): Promise<void> {
  await showThreadWindowToast({
    type: "warning",
    title: m(msg("Pop-up blocked")),
    description: m(msg("Allow pop-ups for this site to open thread windows.")),
  });
}

function shouldNavigateWebThreadPopup(
  popup: Window,
  targetUrlString: string,
  createdBlank: boolean,
): boolean {
  if (createdBlank) return true;
  try {
    const currentUrl = new URL(popup.location.href);
    const targetUrl = new URL(targetUrlString);
    if (currentUrl.pathname !== targetUrl.pathname) {
      return true;
    }
    if (
      targetUrl.searchParams.get("connect") === "true" &&
      currentUrl.searchParams.get("connect") !== "true"
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Synchronously reserves a Web popup inside a user gesture handler before an async RPC runs
 * (e.g. forking a response or validating a parent thread), preventing browser popup blockers.
 */
export function reserveWebThreadPopoutWindow(
  threadRef: ScopedThreadRef,
  options?: OpenThreadPopoutOptions,
): ReservedWebThreadPopout {
  composerDraftSyncBridge?.flush();
  const useDesktop =
    typeof window !== "undefined" && typeof window.desktopBridge?.openThreadWindow === "function";
  if (typeof window === "undefined" || useDesktop) {
    return {
      open: (resolvedRef, resolvedOptions) =>
        openThreadInPopoutWindow(resolvedRef, resolvedOptions ?? options),
      close: () => {},
    };
  }
  const name = threadPopoutWindowName(threadRef, options);
  const popup = window.open("", name, buildWebPopupFeatures());
  const createdBlank =
    popup !== null &&
    (() => {
      try {
        return popup.location.href === "about:blank";
      } catch {
        return false;
      }
    })();
  return {
    open: async (resolvedRef, resolvedOptions) => {
      composerDraftSyncBridge?.flush();
      const openerWindowId = isThreadWindow() ? getThreadWindowOpenerId() : getMainWindowId();
      const effectiveOptions = resolvedOptions ?? options;
      const url = buildWebThreadUrl(resolvedRef, {
        threadWindow: true,
        openerWindowId,
        viaEnvironmentId: effectiveOptions?.viaEnvironmentId,
        connect: effectiveOptions?.connect,
      });
      if (popup === null || popup.closed) {
        return openThreadInPopoutWindow(resolvedRef, resolvedOptions ?? options);
      }
      broadcastWebThreadDraftSync(resolvedRef);
      try {
        if (shouldNavigateWebThreadPopup(popup, url, createdBlank)) {
          popup.location.assign(url);
        }
        popup.focus();
        return true;
      } catch {
        await showPopupBlockedToast();
        return false;
      }
    },
    close: () => {
      if (popup !== null && !popup.closed && createdBlank) {
        popup.close();
      }
    },
  };
}

export async function openThreadInPopoutWindow(
  threadRef: ScopedThreadRef,
  options?: OpenThreadPopoutOptions,
): Promise<boolean> {
  // Flush synchronously before opening so the new window hydrates unsent composer text
  // without breaking browser popup user-gesture activation.
  composerDraftSyncBridge?.flush();

  const openDesktopWindow = window.desktopBridge?.openThreadWindow;
  if (typeof openDesktopWindow === "function") {
    try {
      await openDesktopWindow({
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        ...(options?.viaEnvironmentId !== undefined
          ? { viaEnvironmentId: options.viaEnvironmentId }
          : {}),
        ...(options?.connect === true ? { connect: true } : {}),
      });
      return true;
    } catch (error) {
      await showThreadWindowToast({
        type: "error",
        title: m(msg("Could not open thread window")),
        description: error instanceof Error ? error.message : m(msg("An error occurred.")),
      });
      return false;
    }
  }

  if (typeof window === "undefined") return false;
  broadcastWebThreadDraftSync(threadRef);
  const openerWindowId = isThreadWindow() ? getThreadWindowOpenerId() : getMainWindowId();
  const url = buildWebThreadUrl(threadRef, {
    threadWindow: true,
    openerWindowId,
    viaEnvironmentId: options?.viaEnvironmentId,
    connect: options?.connect,
  });
  const name = threadPopoutWindowName(threadRef, options);
  const popup = window.open("", name, buildWebPopupFeatures());
  if (popup === null) {
    await showPopupBlockedToast();
    return false;
  }
  const createdBlank = (() => {
    try {
      return popup.location.href === "about:blank";
    } catch {
      return false;
    }
  })();
  try {
    if (shouldNavigateWebThreadPopup(popup, url, createdBlank)) {
      popup.location.assign(url);
    }
    popup.focus();
  } catch {
    await showPopupBlockedToast();
    return false;
  }
  return true;
}

function navigateToThreadTarget(router: AnyRouter, target: DesktopThreadWindowTarget): void {
  if (target.viaEnvironmentId !== undefined) {
    void router.navigate({
      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      params: {
        viaEnvironmentId: target.viaEnvironmentId,
        linkedEnvironmentId: target.environmentId,
        linkedThreadId: target.threadId,
      },
      ...(target.connect === true ? { search: { connect: true as const } } : {}),
    });
    return;
  }
  void router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(target),
  });
}

/** Targets the live opener chain directly so return-to-main survives main-tab reloads. */
function requestWebOpenerFocus(
  target: DesktopThreadWindowTarget,
  remainingHops: number = MAX_OPENER_RELAY_HOPS,
): Promise<{ readonly acked: boolean; readonly directMain: boolean }> {
  if (typeof window === "undefined" || remainingHops <= 0) {
    return Promise.resolve({ acked: false, directMain: false });
  }
  let opener: Window | null = null;
  try {
    opener = window.opener && !window.opener.closed ? (window.opener as Window) : null;
  } catch {
    return Promise.resolve({ acked: false, directMain: false });
  }
  if (opener === null || opener === window) {
    return Promise.resolve({ acked: false, directMain: false });
  }
  const origin = window.location.origin;
  if (!origin || origin === "null") {
    return Promise.resolve({ acked: false, directMain: false });
  }
  return new Promise((resolve) => {
    const requestId = makeRequestId();
    let settled = false;
    const finish = (acked: boolean, directMain: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve({ acked, directMain });
    };
    const timer = window.setTimeout(() => finish(false, false), RETURN_TO_MAIN_ACK_TIMEOUT_MS);
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== origin || event.source !== opener) return;
      const data = event.data as Partial<ThreadWindowOpenerMessage> | null;
      if (
        data?.type === "t3code:thread-window:return-to-main-ack" &&
        data.requestId === requestId
      ) {
        finish(true, data.directMain === true);
      }
    };
    window.addEventListener("message", onMessage);
    const message: ThreadWindowOpenerMessage = {
      type: "t3code:thread-window:return-to-main",
      requestId,
      remainingHops,
      environmentId: target.environmentId,
      threadId: target.threadId,
      ...(target.viaEnvironmentId !== undefined
        ? { viaEnvironmentId: target.viaEnvironmentId }
        : {}),
      ...(target.connect === true ? { connect: true } : {}),
    };
    try {
      opener.postMessage(message, origin);
    } catch {
      finish(false, false);
    }
  });
}

function requestWebMainWindowFocus(
  target: DesktopThreadWindowTarget,
  targetWindowId: string,
): Promise<boolean> {
  if (typeof BroadcastChannel === "undefined") return Promise.resolve(false);
  return new Promise((resolve) => {
    const requestId = makeRequestId();
    const channel = new BroadcastChannel(THREAD_WINDOW_CHANNEL_NAME);
    let settled = false;
    const finish = (acked: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      channel.close();
      resolve(acked);
    };
    const timer = window.setTimeout(() => finish(false), RETURN_TO_MAIN_ACK_TIMEOUT_MS);
    channel.addEventListener("message", (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<ThreadWindowBroadcastMessage> | null;
      if (data?.type === "return-to-main-ack" && data.requestId === requestId) {
        finish(true);
      }
    });
    const message: ThreadWindowBroadcastMessage = {
      type: "return-to-main",
      requestId,
      targetWindowId,
      environmentId: target.environmentId,
      threadId: target.threadId,
      ...(target.viaEnvironmentId !== undefined
        ? { viaEnvironmentId: target.viaEnvironmentId }
        : {}),
      ...(target.connect === true ? { connect: true } : {}),
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
    channel.postMessage(message);
  });
}

export async function returnThreadToMainWindow(
  threadRef: ScopedThreadRef,
  options?: OpenThreadPopoutOptions,
): Promise<void> {
  const pendingBlocker = await getPendingThreadWindowCloseBlocker(threadRef);
  if (pendingBlocker !== null) {
    await showThreadWindowToast({
      type: "warning",
      title: m(msg("Could not return to main window")),
      description:
        pendingBlocker === "submitting"
          ? m(msg("Still sending your previous message."))
          : m(msg("Wait for attachments to finish uploading, or remove failed uploads.")),
    });
    return;
  }
  composerDraftSyncBridge?.flush();
  const target: DesktopThreadWindowTarget = {
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    ...(options?.viaEnvironmentId !== undefined
      ? { viaEnvironmentId: options.viaEnvironmentId }
      : {}),
    ...(options?.connect === true ? { connect: true } : {}),
  };

  const focusDesktopMain = window.desktopBridge?.focusThreadInMainWindow;
  if (typeof focusDesktopMain === "function") {
    try {
      await focusDesktopMain(target);
      window.close();
      return;
    } catch (error) {
      await showThreadWindowToast({
        type: "error",
        title: m(msg("Could not return to main window")),
        description: error instanceof Error ? error.message : m(msg("An error occurred.")),
      });
      return;
    }
  }

  if (typeof window === "undefined") return;
  const openerResult = await requestWebOpenerFocus(target);
  const openerWindowId = openerResult.acked ? null : getThreadWindowOpenerId();
  const acked =
    openerResult.acked ||
    (openerWindowId !== null ? await requestWebMainWindowFocus(target, openerWindowId) : false);
  if (acked) {
    if (openerResult.directMain) {
      try {
        window.opener?.focus();
      } catch {}
    }
    window.close();
    return;
  }
  // Opener tab did not answer, so restore the full app shell in this window instead of hijacking other tabs.
  try {
    window.sessionStorage.removeItem(THREAD_WINDOW_SESSION_KEY);
    window.sessionStorage.removeItem(THREAD_WINDOW_OPENER_SESSION_KEY);
    // Clear the popup's target name so later pop-outs for this thread do not reuse this promoted main window.
    window.name = "";
  } catch {}
  cachedIsThreadWindow = false;
  cachedOpenerWindowId = null;
  cachedMainWindowId = null;
  window.location.assign(
    buildWebThreadUrl(threadRef, {
      threadWindow: false,
      viaEnvironmentId: options?.viaEnvironmentId,
      connect: options?.connect,
    }),
  );
}

export function exitThreadWindowToAppHome(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(THREAD_WINDOW_SESSION_KEY);
    window.sessionStorage.removeItem(THREAD_WINDOW_OPENER_SESSION_KEY);
    window.name = "";
  } catch {}
  cachedIsThreadWindow = false;
  cachedOpenerWindowId = null;
  cachedMainWindowId = null;
  const url = new URL(window.location.href);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  window.location.assign(url.toString());
}

/** Main-window listener for popped-out thread windows asking to return focus to the main window. */
export function startMainWindowThreadFocusBridge(router: AnyRouter): () => void {
  const disposers: Array<() => void> = [];
  const onFocusThread = window.desktopBridge?.onFocusThread;
  if (typeof onFocusThread === "function") {
    disposers.push(
      onFocusThread((target) => {
        composerDraftSyncBridge?.syncThread(target);
        navigateToThreadTarget(router, target);
      }),
    );
  }
  if (!isElectron && typeof window !== "undefined") {
    const origin = window.location.origin;
    const onWindowMessage = (event: MessageEvent<unknown>) => {
      if (!origin || origin === "null" || event.origin !== origin || event.source === null) {
        return;
      }
      const data = event.data as Partial<ThreadWindowOpenerMessage> | null;
      if (
        data?.type !== "t3code:thread-window:return-to-main" ||
        typeof data.requestId !== "string" ||
        typeof data.environmentId !== "string" ||
        typeof data.threadId !== "string"
      ) {
        return;
      }
      const target: DesktopThreadWindowTarget = {
        environmentId: data.environmentId as EnvironmentId,
        threadId: data.threadId as ThreadId,
        ...(typeof data.viaEnvironmentId === "string"
          ? { viaEnvironmentId: data.viaEnvironmentId as EnvironmentId }
          : {}),
        ...(data.connect === true ? { connect: true } : {}),
      };
      composerDraftSyncBridge?.syncThread(target);
      const ack: ThreadWindowOpenerMessage = {
        type: "t3code:thread-window:return-to-main-ack",
        requestId: data.requestId,
        directMain: true,
      };
      try {
        (event.source as Window).postMessage(ack, origin);
      } catch {}
      window.focus();
      navigateToThreadTarget(router, target);
    };
    window.addEventListener("message", onWindowMessage);
    disposers.push(() => window.removeEventListener("message", onWindowMessage));
  }
  if (!isElectron && typeof BroadcastChannel !== "undefined") {
    const mainWindowId = getMainWindowId();
    const channel = new BroadcastChannel(THREAD_WINDOW_CHANNEL_NAME);
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<ThreadWindowBroadcastMessage> | null;
      if (
        data?.type !== "return-to-main" ||
        typeof data.requestId !== "string" ||
        typeof data.targetWindowId !== "string" ||
        data.targetWindowId !== mainWindowId ||
        typeof data.environmentId !== "string" ||
        typeof data.threadId !== "string"
      ) {
        return;
      }
      const target: DesktopThreadWindowTarget = {
        environmentId: data.environmentId as EnvironmentId,
        threadId: data.threadId as ThreadId,
        ...(typeof data.viaEnvironmentId === "string"
          ? { viaEnvironmentId: data.viaEnvironmentId as EnvironmentId }
          : {}),
        ...(data.connect === true ? { connect: true } : {}),
      };
      composerDraftSyncBridge?.syncThread(target);
      const ack: ThreadWindowBroadcastMessage = {
        type: "return-to-main-ack",
        requestId: data.requestId,
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
      channel.postMessage(ack);
      window.focus();
      navigateToThreadTarget(router, target);
    };
    channel.addEventListener("message", onMessage);
    disposers.push(() => {
      channel.removeEventListener("message", onMessage);
      channel.close();
    });
  }
  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** Pop-out window listener that pulls updated composer drafts and relays return-to-main up the opener chain. */
export function startThreadWindowDraftSyncBridge(): () => void {
  const disposers: Array<() => void> = [];
  const onFocusThread = window.desktopBridge?.onFocusThread;
  if (typeof onFocusThread === "function") {
    disposers.push(
      onFocusThread((target) => {
        composerDraftSyncBridge?.syncThread(target);
      }),
    );
  }
  if (!isElectron && typeof window !== "undefined") {
    const origin = window.location.origin;
    const onWindowMessage = (event: MessageEvent<unknown>) => {
      if (
        !origin ||
        origin === "null" ||
        event.origin !== origin ||
        event.source === null ||
        event.source === window
      ) {
        return;
      }
      const data = event.data as Partial<ThreadWindowOpenerMessage> | null;
      if (
        data?.type !== "t3code:thread-window:return-to-main" ||
        typeof data.requestId !== "string" ||
        typeof data.remainingHops !== "number" ||
        data.remainingHops <= 1 ||
        typeof data.environmentId !== "string" ||
        typeof data.threadId !== "string"
      ) {
        return;
      }
      const replyTarget = event.source as Window;
      const requestId = data.requestId;
      const target: DesktopThreadWindowTarget = {
        environmentId: data.environmentId as EnvironmentId,
        threadId: data.threadId as ThreadId,
        ...(typeof data.viaEnvironmentId === "string"
          ? { viaEnvironmentId: data.viaEnvironmentId as EnvironmentId }
          : {}),
        ...(data.connect === true ? { connect: true } : {}),
      };
      void requestWebOpenerFocus(target, data.remainingHops - 1).then(({ acked }) => {
        if (!acked) return;
        const ack: ThreadWindowOpenerMessage = {
          type: "t3code:thread-window:return-to-main-ack",
          requestId,
          directMain: false,
        };
        try {
          replyTarget.postMessage(ack, origin);
        } catch {}
      });
    };
    window.addEventListener("message", onWindowMessage);
    disposers.push(() => window.removeEventListener("message", onWindowMessage));
  }
  if (!isElectron && typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(THREAD_WINDOW_CHANNEL_NAME);
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<ThreadWindowBroadcastMessage> | null;
      if (
        data?.type !== "sync-thread-draft" ||
        typeof data.environmentId !== "string" ||
        typeof data.threadId !== "string"
      ) {
        return;
      }
      composerDraftSyncBridge?.syncThread({
        environmentId: data.environmentId as EnvironmentId,
        threadId: data.threadId as ThreadId,
      });
    };
    channel.addEventListener("message", onMessage);
    disposers.push(() => {
      channel.removeEventListener("message", onMessage);
      channel.close();
    });
  }
  return () => {
    for (const dispose of disposers) dispose();
  };
}
