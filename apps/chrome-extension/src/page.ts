// @effect-diagnostics globalTimers:off - The extension runs without an Effect runtime.
// @effect-diagnostics globalDate:off - The extension runs without an Effect runtime.
import type { ChromeActRead, ChromeDialog, ChromePageRead } from "@t3tools/contracts";

import { type ActionInput, type Driver, runActions } from "./actions.ts";
import { type AXNode, renderTree } from "./axTree.ts";
import { ChromeFailure, DialogOpen, SiteChanged, describeTab, getTab } from "./tabs.ts";

const PROTOCOL_VERSION = "1.3";
const MAX_EVALUATE_BYTES = 64 * 1024;
const SETTLE_MAX_MS = 5_000;
const QUIET_MAX_MS = 1_500;
const QUIET_MS = 200;
const POLL_MS = 50;
// Requests open longer than this are streams or long polls, not the page still loading.
const FRESH_REQUEST_MS = 2_000;
// An agent idle this long lets the tab go, so Chrome's debugging banner leaves with it.
const IDLE_RELEASE_MS = 30_000;
const DOWNLOAD_START_MEMORY_MS = 30_000;

/**
 * One request's hold on a tab. `guard` runs before every command, so a tab the user stops
 * sharing mid-request, or a request the server cancels, gets no further command.
 */
export interface TabSession {
  readonly tabId: number;
  readonly guard: () => Promise<void>;
}

const attached = new Set<number>();
/** Requests in flight per tab, by start time, so a read waits for the data an action fetched. */
const requests = new Map<number, Map<string, number>>();
/** The JavaScript dialog open in a tab; while it shows the page answers nothing else. */
const dialogs = new Map<number, ChromeDialog>();
const dialogWaiters = new Map<number, Set<(dialog: ChromeDialog) => void>>();
const lastUsed = new Map<number, number>();
const busy = new Map<number, number>();
const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
/** Downloads agent tabs began, by URL, so a download is credited to the tab that started it. */
const downloadStarts: Array<{ readonly url: string; readonly tabId: number; readonly at: number }> =
  [];

const forget = (tabId: number) => {
  attached.delete(tabId);
  requests.delete(tabId);
  dialogs.delete(tabId);
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
};

const DIALOG_TYPES: ReadonlySet<string> = new Set(["alert", "confirm", "prompt", "beforeunload"]);

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) forget(source.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  lastUsed.delete(tabId);
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (method === "Page.javascriptDialogOpening") {
    const opened = params as { type?: string; message?: string; defaultPrompt?: string };
    const dialog: ChromeDialog = {
      type: DIALOG_TYPES.has(opened.type ?? "") ? (opened.type as ChromeDialog["type"]) : "alert",
      message: (opened.message ?? "").slice(0, 2_000),
      ...(opened.type === "prompt" ? { defaultPrompt: opened.defaultPrompt ?? "" } : {}),
    };
    dialogs.set(tabId, dialog);
    for (const wake of dialogWaiters.get(tabId) ?? []) wake(dialog);
    return;
  }
  if (method === "Page.javascriptDialogClosed") {
    dialogs.delete(tabId);
    return;
  }
  if (method === "Page.downloadWillBegin") {
    const url = (params as { url?: string } | undefined)?.url;
    if (typeof url !== "string") return;
    const now = Date.now();
    while (downloadStarts.length > 0 && now - downloadStarts[0]!.at > DOWNLOAD_START_MEMORY_MS) {
      downloadStarts.shift();
    }
    downloadStarts.push({ url, tabId, at: now });
    return;
  }
  const event = params as { readonly requestId?: string; readonly type?: string } | undefined;
  if (event?.requestId === undefined) return;
  if (method === "Network.requestWillBeSent") {
    if (event.type === "EventSource" || event.type === "Ping") return;
    let open = requests.get(tabId);
    if (open === undefined) requests.set(tabId, (open = new Map()));
    open.set(event.requestId, Date.now());
  } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
    requests.get(tabId)?.delete(event.requestId);
  }
});

/** Ends this extension's debugger session on a tab. Always asks Chrome: a worker restart forgets. */
export const detach = async (tabId: number) => {
  forget(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
};

/** Every tab this extension still debugs, including sessions a worker restart lost track of. */
export const debuggedTabs = async (): Promise<ReadonlyArray<number>> => {
  const targets = await chrome.debugger.getTargets().catch(() => []);
  const ours = targets.flatMap((target) =>
    target.attached && target.extensionId === chrome.runtime.id && target.tabId !== undefined
      ? [target.tabId]
      : [],
  );
  return [...new Set([...attached, ...ours])];
};

export const detachAll = async () => {
  await Promise.all((await debuggedTabs()).map(detach));
};

/** The tab whose debugger session began a download at `url`, if one did lately. */
export const downloadStartedBy = (url: string): number | undefined =>
  downloadStarts.findLast(
    (start) => start.url === url && Date.now() - start.at < DOWNLOAD_START_MEMORY_MS,
  )?.tabId;

/** When an agent last sent a tab a command. */
export const lastCommandAt = (tabId: number) => lastUsed.get(tabId);

const releaseWhenIdle = (tabId: number) => {
  clearTimeout(idleTimers.get(tabId));
  idleTimers.set(
    tabId,
    setTimeout(() => {
      idleTimers.delete(tabId);
      const used = lastUsed.get(tabId) ?? 0;
      if ((busy.get(tabId) ?? 0) > 0 || Date.now() - used < IDLE_RELEASE_MS) {
        releaseWhenIdle(tabId);
        return;
      }
      void detach(tabId);
    }, IDLE_RELEASE_MS),
  );
};

/** Resolves when a dialog opens in the tab, so a command it blocks does not hang the request. */
const dialogOpened = (tabId: number) => {
  let cancel = () => undefined as void;
  const opened = new Promise<ChromeDialog>((resolve) => {
    let waiters = dialogWaiters.get(tabId);
    if (waiters === undefined) dialogWaiters.set(tabId, (waiters = new Set()));
    waiters.add(resolve);
    cancel = () => {
      waiters.delete(resolve);
      if (waiters.size === 0) dialogWaiters.delete(tabId);
    };
  });
  return { opened, cancel };
};

const attach = async (tabId: number) => {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already attached/i.test(message)) {
      throw new ChromeFailure("failed", `Could not attach to the tab: ${message}`);
    }
    // A worker restart forgets this set while Chrome keeps our session; detach fails for anyone else's.
    try {
      await chrome.debugger.detach({ tabId });
      await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
    } catch {
      throw new ChromeFailure(
        "failed",
        "Another debugger, such as DevTools, is attached to this tab.",
      );
    }
  }
  attached.add(tabId);
  // Dialog and download events come from the Page domain.
  await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => undefined);
  // Chrome holds mouse input to a tab behind the user's for seconds unless it believes it has focus.
  await chrome.debugger
    .sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true })
    .catch(() => undefined);
  // Only request timing matters here; Chrome need not keep response bodies.
  await chrome.debugger
    .sendCommand({ tabId }, "Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
    .catch(() => chrome.debugger.sendCommand({ tabId }, "Network.enable"))
    .catch(() => undefined);
};

const ANSWERS_DIALOG = "Page.handleJavaScriptDialog";

const send = async <T>(session: TabSession, method: string, params?: object): Promise<T> => {
  const { tabId } = session;
  await session.guard();
  const open = dialogs.get(tabId);
  if (open !== undefined && method !== ANSWERS_DIALOG) throw new DialogOpen(open);
  await attach(tabId);
  lastUsed.set(tabId, Date.now());
  busy.set(tabId, (busy.get(tabId) ?? 0) + 1);
  const dialog = dialogOpened(tabId);
  try {
    const command = chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;
    // When a dialog wins the race the command settles later, unheard.
    command.catch(() => undefined);
    const result = await Promise.race([
      command,
      // A click that opens alert() does not return until the alert closes.
      dialog.opened.then((opened) => {
        throw new DialogOpen(opened);
      }),
    ]);
    if (method === ANSWERS_DIALOG) dialogs.delete(tabId);
    return result;
  } catch (error) {
    if (error instanceof ChromeFailure) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (
      /No node with given id|Could not find node|Node with given id does not belong/i.test(message)
    ) {
      throw new ChromeFailure("stale_ref");
    }
    throw new ChromeFailure("failed", message);
  } finally {
    dialog.cancel();
    busy.set(tabId, (busy.get(tabId) ?? 1) - 1);
    lastUsed.set(tabId, Date.now());
    releaseWhenIdle(tabId);
  }
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isMac = /Mac/i.test(navigator.platform);

const driver = (session: TabSession): Driver => ({
  send: (method, params) => send(session, method, params),
  pause,
  mac: isMac,
});

// Page timers crawl in a background tab, so the page only records its last DOM change and the
// extension polls it.
const QUIET_EXPRESSION = `(() => {
  const key = Symbol.for("t3code.quiet");
  let state = window[key];
  if (state === undefined) {
    state = { last: Date.now() };
    Object.defineProperty(window, key, { value: state });
    new MutationObserver(() => { state.last = Date.now(); })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  return { quietMs: Date.now() - state.last, loading: document.readyState === "loading" };
})()`;

const quietState = (session: TabSession) =>
  send<{ result: { value?: { quietMs: number; loading: boolean } } }>(session, "Runtime.evaluate", {
    expression: QUIET_EXPRESSION,
    returnByValue: true,
  }).then(
    ({ result }) => result.value,
    () => undefined,
  );

const networkBusy = (tabId: number) => {
  const now = Date.now();
  for (const started of requests.get(tabId)?.values() ?? []) {
    if (now - started < FRESH_REQUEST_MS) return true;
  }
  return false;
};

/** Waits, capped, for a navigation to finish, fresh requests to end and the DOM to go quiet. */
const settle = async (session: TabSession) => {
  const { tabId } = session;
  const deadline = Date.now() + SETTLE_MAX_MS;
  let quietDeadline: number | undefined;
  await pause(POLL_MS);
  while (Date.now() < deadline) {
    await session.guard();
    if (dialogs.has(tabId)) return;
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab === undefined) return;
    if (tab.status !== "loading" && !networkBusy(tabId)) {
      quietDeadline ??= Date.now() + QUIET_MAX_MS;
      const state = await quietState(session);
      if (state !== undefined && !state.loading && state.quietMs >= QUIET_MS) return;
      if (Date.now() >= quietDeadline) return;
    }
    await pause(POLL_MS);
  }
};

const screenshot = async (session: TabSession) => {
  const { cssVisualViewport: view } = await send<{
    cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
  }>(session, "Page.getLayoutMetrics");
  const scale = await send<{ result: { value?: number } }>(session, "Runtime.evaluate", {
    expression: "devicePixelRatio",
    returnByValue: true,
  });
  const ratio = scale.result.value ?? 1;
  const shot = await send<{ data: string }>(session, "Page.captureScreenshot", {
    format: "png",
    clip: {
      x: view.pageX,
      y: view.pageY,
      width: view.clientWidth,
      height: view.clientHeight,
      scale: 1 / ratio,
    },
  });
  return {
    mimeType: "image/png" as const,
    data: shot.data,
    width: Math.round(view.clientWidth),
    height: Math.round(view.clientHeight),
  };
};

export type ReadMode = "tree" | "screenshot" | "both";

/** The tab's whole tree and, when asked, its pixels; the caller has checked the tab is the agent's. */
export const read = async (session: TabSession, mode: ReadMode): Promise<ChromePageRead> => {
  const { tabId } = session;
  try {
    const tree =
      mode === "screenshot"
        ? undefined
        : renderTree(
            (await send<{ nodes: AXNode[] }>(session, "Accessibility.getFullAXTree")).nodes,
          );
    const { url, title } = describeTab(await getTab(tabId));
    return {
      tabId,
      url,
      title,
      document: tree?.document ?? "",
      ...(tree === undefined ? {} : { tree: tree.text }),
      ...(tree?.truncated === true ? { truncated: true } : {}),
      ...(mode === "tree" ? {} : { screenshot: await screenshot(session) }),
    };
  } catch (error) {
    if (!(error instanceof DialogOpen)) throw error;
    const { url, title } = describeTab(await getTab(tabId));
    return { tabId, url, title, document: "", dialog: error.dialog };
  }
};

export const act = async (
  session: TabSession,
  actions: ReadonlyArray<ActionInput>,
  snapshot: boolean,
): Promise<ChromeActRead> => {
  if (snapshot && !dialogs.has(session.tabId)) await quietState(session);
  let results: ReadonlyArray<{ readonly action: number }>;
  try {
    results = await runActions(driver(session), actions);
  } catch (error) {
    if (error instanceof SiteChanged) {
      // The tab left the allowed site; nothing more runs or is read until the user allows it.
      return {
        ...(error.outcomes.length === 0 ? {} : { results: error.outcomes }),
        movedTo: error.origin,
      };
    }
    if (!(error instanceof DialogOpen)) throw error;
    // The action that opened the dialog ran; the rest of the batch waits for an answer.
    return {
      ...(error.outcomes.length === 0 ? {} : { results: error.outcomes }),
      dialog: error.dialog,
    };
  }
  const outcomes = results.length === 0 ? {} : { results };
  const open = dialogs.get(session.tabId);
  if (open !== undefined) return { ...outcomes, dialog: open };
  if (!snapshot) return outcomes;
  try {
    await settle(session);
    const page = await read(session, "tree");
    return page.dialog === undefined
      ? { ...outcomes, page }
      : { ...outcomes, page, dialog: page.dialog };
  } catch (error) {
    // The last action took the tab to another site; its page is not read without approval.
    if (error instanceof SiteChanged) return { ...outcomes, movedTo: error.origin };
    throw error;
  }
};

// A best-effort guard for the plain spellings; a determined script can still reach cookies.
const READS_COOKIES = /\bdocument\s*(?:\.\s*cookie\b|\[\s*["'`]cookie["'`]\s*\])|\bcookieStore\b/;

export const evaluate = async (session: TabSession, expression: string, awaitPromise: boolean) => {
  if (READS_COOKIES.test(expression)) {
    throw new ChromeFailure(
      "failed",
      "chrome_evaluate never reads cookies. Work through the page, or ask the user.",
    );
  }
  const response = await send<{
    result: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(session, "Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    throw new ChromeFailure(
      "failed",
      details.exception?.description ?? details.text ?? "Script threw.",
    );
  }
  const value = response.result.value ?? null;
  if (new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength > MAX_EVALUATE_BYTES) {
    throw new ChromeFailure("failed", "The result is over 64 KB; return less.");
  }
  return value;
};
