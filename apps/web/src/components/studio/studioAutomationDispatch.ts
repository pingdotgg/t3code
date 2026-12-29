/* oxlint-disable t3code/no-untranslated-copy -- Errors here go to the calling agent, not to a person. */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isStudioWorkspaceRelativePath,
  studioApp,
  studioAppForPath,
  studioAppImports,
  studioAppImportsPack,
  studioTabReachableFrom,
  type StudioAppId,
  type StudioAutomationRequest,
  type StudioHostStatus,
  type StudioSaveToOutcome,
  type StudioSaveToReply,
  type StudioTabStatus,
} from "@t3tools/contracts/studio";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";

import type { StudioAgentCursorCommand, StudioAppConnection } from "./studioAgentCursorCapture";
import {
  beginStudioAgentCall,
  type StudioConnectionEntry,
  type StudioFrameStatus,
} from "./studioConnections";
import type { StudioWrite } from "./studioDocumentLogic";
import { studioTabOwnerKey, type StudioDocument } from "./studioStore";

/** A Studio tab running in this window: its scope, its owner and who it is shared with. */
export interface StudioWindowTab {
  readonly scope: string;
  readonly tabId: string;
  readonly owner: ScopedThreadRef;
  /** Thread ids of the owner's environment whose panels also show the tab. */
  readonly sharedWith: ReadonlyArray<string>;
}

/** What one environment's host can see and do in this window. Everything is injected for tests. */
export interface StudioAutomationWindow {
  readonly environmentId: EnvironmentId;
  /** A dedicated Studio window: its one tab, if it has an owner, and never a new one. */
  readonly studioWindow?: boolean;
  readonly entries: () => ReadonlyMap<string, StudioConnectionEntry>;
  readonly subscribe: (listener: () => void) => () => void;
  /** The window has focus and is visible. */
  readonly focused: () => boolean;
  /** The page is hidden (minimized, or a background browser tab), so its frames are stopped. */
  readonly hidden: () => boolean;
  /** Keeps `scope`'s app answering while an agent call needs it, until the returned release runs. */
  readonly keepAwake: (scope: string) => () => void;
  /** Every Studio tab running in this window, on screen or not. */
  readonly tabs: () => ReadonlyArray<StudioWindowTab>;
  /** The thread's worktree, else its project's root; null while either is unknown. */
  readonly workspaceRoot: (ref: ScopedThreadRef) => string | null;
  readonly selectApp: (scope: string, appId: StudioAppId) => void;
  readonly openDocument: (scope: string, appId: StudioAppId, document: StudioDocument) => void;
  /**
   * The thread's Studio tab to use, one it owns or one shared with it: its selected one, else the
   * most recent (showing `appId` first). `owned` leaves out tabs shared with it.
   */
  readonly studioTabScope: (
    thread: ScopedThreadRef,
    appId?: StudioAppId,
    owned?: boolean,
  ) => string | null;
  /**
   * The scope a new Studio tab owned by the thread will have once `showStudio` adds it; null when
   * this window can't add one.
   */
  readonly newStudioTabScope: (thread: ScopedThreadRef) => string | null;
  /**
   * Shows `scope`'s tab in the thread's panel, adding it if needed, and starts its app in this
   * window whether or not the thread is on screen.
   */
  readonly showStudio: (thread: ScopedThreadRef, scope: string) => void;
  /** The agent cursor's captures for a request in `scope`, or null when nothing shows it. */
  readonly agentCursor: (
    scope: string,
    connection: StudioAppConnection,
  ) => StudioAgentCursorCommand | null;
  /**
   * Writes a file through `scope`'s save flow, asking the user first, as an app's export does.
   * Nothing is written once `signal` aborts, even if the user confirms after.
   */
  readonly saveFile: (
    scope: string,
    file: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly bytes: ArrayBuffer;
      readonly signal?: AbortSignal;
    },
  ) => Promise<StudioFileWriteOutcome>;
  /** Reads a workspace file or chat attachment through `scope`'s document flow; rejects when it can't. */
  readonly readFile: (
    scope: string,
    file: StudioFileSource & { readonly signal: AbortSignal },
  ) => Promise<ArrayBuffer>;
}

/**
 * A file to import: a workspace file, a chat attachment the server checked the caller may use, or
 * an instrument pack the server installed, fetched from its public pack route.
 */
export type StudioFileSource =
  | { readonly cwd: string; readonly relativePath: string }
  | { readonly attachmentId: string; readonly name: string }
  | { readonly packPath: string; readonly name: string };

const PACK_ROUTE = "/api/studio/packs/";

export type StudioFileWriteOutcome =
  | { readonly status: "saved" }
  | { readonly status: "declined" }
  | { readonly status: "failed"; readonly reason: string };

export type StudioAutomationResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string };

/** A failed write as a sentence for an agent; the panel shows its own translated notices. */
export function studioWriteFailureReason(
  failure: Extract<StudioWrite, { status: "failed" }>,
): string {
  switch (failure.cause) {
    case "late":
      return "The call timed out before the user answered, so nothing was written.";
    case "offline":
      return "The environment is not connected.";
    case "bad-url":
      return "The environment returned an invalid save URL.";
    case "server":
      return failure.detail ? `${failure.detail}.` : "The save failed.";
  }
}

const NO_FRAME: StudioFrameStatus = {
  appId: null,
  documentPath: null,
  dirty: false,
  files: false,
  api: false,
};

const threadRef = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: threadId as ThreadId,
});

/** This environment's tabs; another environment's tab answers only to its own. */
const environmentTabs = (win: StudioAutomationWindow) =>
  win.tabs().filter((tab) => tab.owner.environmentId === win.environmentId);

const tabStatus = (win: StudioAutomationWindow, tab: StudioWindowTab): StudioTabStatus => ({
  tabId: tab.tabId,
  ownerThreadId: tab.owner.threadId,
  sharedWith: tab.sharedWith,
  ...(win.entries().get(tab.scope)?.status ?? NO_FRAME),
});

/** Every tab of this environment the window runs, for the broker to route by thread. */
export const windowStudioStatus = (win: StudioAutomationWindow): StudioHostStatus => ({
  focused: win.focused(),
  tabs: environmentTabs(win).map((tab) => tabStatus(win, tab)),
  ...(win.studioWindow === true ? { window: true } : {}),
});

/** Whether `thread` owns the tab at `scope`: by the running tab, else by the scope's owner key. */
const ownsScope = (win: StudioAutomationWindow, scope: string, thread: ScopedThreadRef) => {
  const tab = win.tabs().find((candidate) => candidate.scope === scope);
  return tab
    ? scopedThreadKey(tab.owner) === scopedThreadKey(thread)
    : studioTabOwnerKey(scope) === scopedThreadKey(thread);
};

/** The tab at `scope` when `threadId` may drive it. */
const reachableTab = (win: StudioAutomationWindow, scope: string | null, threadId: string) => {
  if (scope === null) return null;
  const tab = environmentTabs(win).find((candidate) => candidate.scope === scope);
  return tab && studioTabReachableFrom(tabStatus(win, tab), threadId) ? tab : null;
};

/** The caller's own or shared tab it would drive, if this window runs it. */
const callerTabScope = (win: StudioAutomationWindow, threadId: string | null) =>
  threadId === null
    ? null
    : (reachableTab(win, win.studioTabScope(threadRef(win.environmentId, threadId)), threadId)
        ?.scope ?? null);

const NO_THREAD_ERROR = "Studio tabs belong to threads; call Studio tools from a thread.";
const NO_TAB_ERROR =
  "This thread has no Studio tab open in this Hub window. Call studio_open_app first.";

/**
 * Why an app stopped answering, when this window can tell: a hidden page draws no frames, and most
 * apps answer only from a frame. A request already sent stays queued in the app until then.
 */
const hiddenWindowHint = (win: StudioAutomationWindow, appId: StudioAppId | null | undefined) =>
  win.hidden()
    ? ` This Hub window is hidden (minimized, or in a background browser tab), and ${appId ? studioApp(appId).name : "the app"} answers only while the window can draw. Ask the user to bring The Hub to the front; anything already sent runs then.`
    : "";

/**
 * The app's timer fires this much before the broker gives up on the window, so its answer, which
 * says why, arrives first: a hidden page runs timers only once a second.
 */
const APP_TIMER_LEAD_MS = 1_500;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message
    ? error.message
    : typeof error === "string" && error
      ? error
      : fallback;

/** Resolves with the first non-null `check()`, re-checked on registry changes, or null at the deadline. */
function waitForEntry<T>(
  win: StudioAutomationWindow,
  check: () => T | null,
  timeoutMs: number,
): Promise<T | null> {
  const now = check();
  if (now !== null) return Promise.resolve(now);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(value);
    };
    const unsubscribe = win.subscribe(() => {
      const value = check();
      if (value !== null) finish(value);
    });
    const timer = setTimeout(() => finish(null), Math.max(0, timeoutMs));
  });
}

async function open(
  win: StudioAutomationWindow,
  request: StudioAutomationRequest,
): Promise<StudioAutomationResponse> {
  if (request.threadId === null) return { ok: false, error: NO_THREAD_ERROR };
  const path = request.path;
  if (path !== undefined && !isStudioWorkspaceRelativePath(path)) {
    return {
      ok: false,
      error: "studio_open_app takes a path relative to the project, such as assets/logo.svg.",
    };
  }
  const thread = threadRef(win.environmentId, request.threadId);
  const appId = request.appId ?? (path === undefined ? undefined : studioAppForPath(path)?.id);
  if (request.import === true && request.pack !== undefined) {
    const { name, path: packPath } = request.pack;
    // Only the environment's own pack route: `//host/…` would leave its origin.
    if (
      path !== undefined ||
      request.attachment !== undefined ||
      request.appId === undefined ||
      !packPath.startsWith(PACK_ROUTE)
    ) {
      return {
        ok: false,
        error: "A pack import takes the pack alone, with appId, from the environment's pack route.",
      };
    }
    const appId = request.appId;
    return importOnce(win, thread, request.importKey, () =>
      importInto(win, thread, appId, name, request.timeoutMs, () => ({ packPath, name }), true),
    );
  }
  if (request.import === true && request.attachment !== undefined) {
    const { id, name } = request.attachment;
    const attachmentAppId = request.appId ?? studioAppForPath(name)?.id;
    if (path !== undefined || attachmentAppId === undefined) {
      return {
        ok: false,
        error: "import takes a path or an attachment, and appId to choose the app.",
      };
    }
    return importOnce(win, thread, request.importKey, () =>
      importInto(win, thread, attachmentAppId, name, request.timeoutMs, () => ({
        attachmentId: id,
        name,
      })),
    );
  }
  if (request.import === true) {
    if (path === undefined || appId === undefined) {
      return {
        ok: false,
        error: "import takes a path, and appId when the file's type doesn't name the app.",
      };
    }
    return importOnce(win, thread, request.importKey, () =>
      importInto(win, thread, appId, path, request.timeoutMs, (cwd) =>
        cwd === null ? null : { cwd, relativePath: path },
      ),
    );
  }
  const replacesIn = (scope: string | null) =>
    scope !== null &&
    (path !== undefined ||
      (appId !== undefined && win.entries().get(scope)?.status.appId !== appId));
  // A tab shared with the caller shows another thread's work: the caller may drive it, but a new
  // document or app goes to a tab of its own.
  const chosen = win.studioTabScope(thread, appId);
  const shared = chosen !== null && !ownsScope(win, chosen, thread);
  const scope =
    (shared && replacesIn(chosen) ? win.studioTabScope(thread, appId, true) : chosen) ??
    win.newStudioTabScope(thread);
  if (scope === null) {
    return {
      ok: false,
      error:
        "This Studio window is not this thread's, so it takes no new document or app. Call studio_open_app again to use a tab of this thread's own.",
    };
  }
  const current = win.entries().get(scope)?.status;
  // An agent never discards the user's unsaved work; the user saves or discards it first.
  if (replacesIn(scope) && current?.dirty === true) {
    return {
      ok: false,
      error:
        "That Studio tab has unsaved changes. Ask the user to save or discard them, then call studio_open_app again.",
    };
  }
  if (path !== undefined) {
    if (appId === undefined) return { ok: false, error: `No Studio app opens ${path}.` };
    const cwd = win.workspaceRoot(thread);
    if (cwd === null) {
      return {
        ok: false,
        error: `This Hub window can't find the thread's workspace to open ${path}.`,
      };
    }
    win.selectApp(scope, appId);
    win.openDocument(scope, appId, {
      environmentId: win.environmentId,
      cwd,
      relativePath: path,
    });
  } else if (appId !== undefined) {
    win.selectApp(scope, appId);
  }
  win.showStudio(thread, scope);
  const release = win.keepAwake(scope);
  try {
    return await awaitOpened(win, thread, scope, appId, request.timeoutMs);
  } finally {
    release();
  }
}

async function awaitOpened(
  win: StudioAutomationWindow,
  thread: ScopedThreadRef,
  scope: string,
  appId: StudioAppId | undefined,
  timeoutMs: number,
): Promise<StudioAutomationResponse> {
  const matchesApp = (status: StudioFrameStatus) =>
    status.appId !== null && (appId === undefined || status.appId === appId);
  const result = () => {
    const tab = reachableTab(win, scope, thread.threadId);
    return tab === null ? null : tabStatus(win, tab);
  };
  const ready = await waitForEntry(
    win,
    () => {
      const entry = win.entries().get(scope);
      const { status } = entry ?? {};
      return entry &&
        status &&
        matchesApp(status) &&
        (status.api || (status.files && entry.apiSettled !== false))
        ? entry
        : null;
    },
    timeoutMs,
  );
  if (ready) primeAgentCursor(win, scope);
  const loaded = win.entries().get(scope);
  // The app loaded but has neither bridge nor page API yet: report what it shows.
  const opened = ready || (loaded && matchesApp(loaded.status)) ? result() : null;
  if (opened) return { ok: true, result: opened };
  const name = appId === undefined ? "Studio" : studioApp(appId).name;
  return {
    ok: false,
    error: `${name} didn't open in this Hub window within ${Math.round(timeoutMs / 1000)}s.${hiddenWindowHint(win, appId)}`,
  };
}

/** Imports by agent key, per window: oldest first out past the cap. */
const IMPORT_KEYS_KEPT = 200;
const importsByKey = new WeakMap<
  StudioAutomationWindow,
  Map<string, Promise<StudioAutomationResponse>>
>();

/**
 * Runs an import once per thread and `importKey`. A retry, even one sent while the first still
 * runs, gets the first's answer; a failed import is forgotten, so its retry runs again.
 */
function importOnce(
  win: StudioAutomationWindow,
  thread: ScopedThreadRef,
  importKey: string | undefined,
  run: () => Promise<StudioAutomationResponse>,
): Promise<StudioAutomationResponse> {
  if (importKey === undefined) return run();
  const imports = importsByKey.get(win) ?? new Map<string, Promise<StudioAutomationResponse>>();
  importsByKey.set(win, imports);
  const key = `${thread.threadId}\u0000${importKey}`;
  const earlier = imports.get(key);
  if (earlier !== undefined) return earlier;
  const started = run().then(
    (response) => {
      if (!response.ok) imports.delete(key);
      return response;
    },
    (error: unknown) => {
      imports.delete(key);
      throw error;
    },
  );
  imports.set(key, started);
  if (imports.size > IMPORT_KEYS_KEPT) imports.delete(imports.keys().next().value!);
  return started;
}

/**
 * Adds a file to the document open in the caller's tab of `appId`, through the app's host `open`.
 * `name` decides whether the app adds it, and is the name the app gets, so the two never differ.
 */
async function importInto(
  win: StudioAutomationWindow,
  thread: ScopedThreadRef,
  appId: StudioAppId,
  name: string,
  timeoutMs: number,
  source: (cwd: string | null) => StudioFileSource | null,
  pack = false,
): Promise<StudioAutomationResponse> {
  const app = studioApp(appId);
  // A pack's types are taken only from a pack, never from a workspace file or attachment.
  if (pack ? !studioAppImportsPack(app, name) : !studioAppImports(app, name)) {
    const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    return {
      ok: false,
      error: pack
        ? `${app.name} can't import the instrument pack ${name}.`
        : `${app.name} can't import .${extension} files into an open document. Leave import off to open it in place of the document.`,
    };
  }
  const tab = reachableTab(win, win.studioTabScope(thread, appId), thread.threadId);
  const entry = tab === null ? undefined : win.entries().get(tab.scope);
  if (tab === null || entry?.status.appId !== appId) {
    return {
      ok: false,
      error: `This thread has no ${app.name} tab open to import into. Call studio_open_app with appId ${appId} first, then import.`,
    };
  }
  // A workspace file comes from the caller's workspace, even when the tab is shared from another thread.
  const file = source(win.workspaceRoot(thread));
  if (file === null) {
    return {
      ok: false,
      error: `This Hub window can't find the thread's workspace to import ${name}.`,
    };
  }
  const release = win.keepAwake(tab.scope);
  try {
    const signal = AbortSignal.timeout(Math.max(0, timeoutMs));
    const bytes =
      "attachmentId" in file || "packPath" in file
        ? await win.readFile(tab.scope, { ...file, signal }).catch((error: unknown) => {
            throw new Error(
              `Couldn't read ${name}: ${errorMessage(error, "the download failed.")}`,
            );
          })
        : await win.readFile(tab.scope, { ...file, signal });
    entry.connection.open(
      name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1),
      bytes,
    );
    return { ok: true, result: tabStatus(win, tab) };
  } finally {
    release();
  }
}

/**
 * The file a command returned as base64 `dataBase64`, as exports do; `null` bytes when that isn't
 * base64. Text `data` is left alone: some results carry base64 under it, and text reaches the agent.
 */
function returnedFile(result: unknown): { readonly bytes: ArrayBuffer | null } | null {
  if (typeof result !== "object" || result === null) return null;
  const data = (result as Record<string, unknown>).dataBase64;
  if (typeof data !== "string") return null;
  try {
    const binary = atob(data.replace(/^data:[^,]*;base64,/u, ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return { bytes: bytes.buffer };
  } catch {
    return { bytes: null };
  }
}

async function saveReturnedFile(
  win: StudioAutomationWindow,
  scope: string,
  cwd: string,
  path: string,
  result: unknown,
  signal: AbortSignal,
): Promise<StudioSaveToReply> {
  const file = returnedFile(result);
  if (file === null) return { result, saveTo: { status: "no-data" } };
  let saveTo: StudioSaveToOutcome;
  if (file.bytes === null) {
    saveTo = { status: "failed", path, reason: "dataBase64 isn't valid base64." };
  } else {
    const written = await win.saveFile(scope, {
      cwd,
      relativePath: path,
      bytes: file.bytes,
      signal,
    });
    saveTo =
      written.status === "saved"
        ? { status: "saved", path, bytes: file.bytes.byteLength }
        : written.status === "declined"
          ? { status: "declined", path }
          : { status: "failed", path, reason: written.reason };
  }
  // The agent can't use the bytes, and they would flood its context.
  const size = file.bytes === null ? "" : `${file.bytes.byteLength} bytes, `;
  const marker = saveTo.status === "saved" ? `[${size}saved to ${path}]` : `[${size}not saved]`;
  return { result: { ...(result as object), dataBase64: marker }, saveTo };
}

/** Takes the cursor's baseline frame of `scope` in the background, if it has none yet. */
function primeAgentCursor(win: StudioAutomationWindow, scope: string | null): void {
  const entry = scope === null ? undefined : win.entries().get(scope);
  if (scope !== null && entry?.status.api === true)
    win.agentCursor(scope, entry.connection)?.prime();
}

async function callApp(
  win: StudioAutomationWindow,
  request: StudioAutomationRequest,
): Promise<StudioAutomationResponse> {
  if (request.threadId === null) return { ok: false, error: NO_THREAD_ERROR };
  if (!request.method) return { ok: false, error: "Name the app method to call." };
  const saveTo = request.saveTo;
  if (saveTo !== undefined && !isStudioWorkspaceRelativePath(saveTo)) {
    return {
      ok: false,
      error: "saveTo takes a path relative to the project, such as assets/logo.svg.",
    };
  }
  const thread = threadRef(win.environmentId, request.threadId);
  const { expectAppId } = request;
  const tab = reachableTab(win, win.studioTabScope(thread, expectAppId), thread.threadId);
  const entry = tab === null ? undefined : win.entries().get(tab.scope);
  if (!entry || tab === null) return { ok: false, error: NO_TAB_ERROR };
  if (expectAppId !== undefined && entry.status.appId !== expectAppId) {
    const open = entry.status.appId === null ? "No app" : studioApp(entry.status.appId).name;
    return {
      ok: false,
      error: `${open} is open in this thread's Studio tab, not ${studioApp(expectAppId).name}. Nothing ran; call studio_open_app first.`,
    };
  }
  const { scope } = tab;
  // The caller's workspace, even when it drives a tab another thread shared with it.
  const cwd = win.workspaceRoot(thread);
  // Checked before the command runs: commands are not idempotent, so a bad saveTo must not run one.
  if (saveTo !== undefined && cwd === null) {
    return {
      ok: false,
      error: `This Hub window can't find the thread's workspace to save ${saveTo}. Nothing ran.`,
    };
  }
  const release = win.keepAwake(scope);
  const endCall = beginStudioAgentCall(scope);
  try {
    return await runInTab(win, request, request.method, scope, entry, cwd);
  } finally {
    endCall();
    release();
  }
}

async function runInTab(
  win: StudioAutomationWindow,
  request: StudioAutomationRequest,
  method: string,
  scope: string,
  entry: StudioConnectionEntry,
  cwd: string | null,
): Promise<StudioAutomationResponse> {
  const { saveTo } = request;
  // Only commands move the cursor, to where the app visibly changed. Any request takes a
  // baseline in the background, so a command rarely waits for its "before" frame.
  const cursor = win.agentCursor(scope, entry.connection);
  const isCommand = method === "engine.execute";
  if (!isCommand) cursor?.prime();
  const before = isCommand && cursor !== null ? await cursor.before() : null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(0, request.timeoutMs));
  try {
    let result: unknown;
    try {
      result = await entry.connection.request(
        method,
        request.params,
        Math.max(Math.min(request.timeoutMs, 1_000), request.timeoutMs - APP_TIMER_LEAD_MS),
      );
    } catch (error) {
      const message = errorMessage(error, "The app refused the request.");
      const timedOut = message.startsWith("The app did not answer");
      return {
        ok: false,
        error: timedOut ? message + hiddenWindowHint(win, entry.status.appId) : message,
      };
    }
    // Compared after the response, never before it; not after a save prompt the user may sit on.
    if (isCommand) cursor?.after(before);
    if (saveTo === undefined || cwd === null) return { ok: true, result };
    return {
      ok: true,
      result: await saveReturnedFile(win, scope, cwd, saveTo, result, deadline.signal),
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "Studio couldn't save the file.") };
  } finally {
    clearTimeout(timer);
  }
}

/** The tabs `threadId` may drive, as the agent's status. */
const threadStatus = (win: StudioAutomationWindow, threadId: string | null): StudioHostStatus => {
  const status = windowStudioStatus(win);
  return {
    focused: status.focused,
    tabs:
      threadId === null ? [] : status.tabs.filter((tab) => studioTabReachableFrom(tab, threadId)),
  };
};

/** Runs one broker request against this window's Studio tabs. Never rejects. */
export async function dispatchStudioAutomationRequest(
  win: StudioAutomationWindow,
  request: StudioAutomationRequest,
): Promise<StudioAutomationResponse> {
  try {
    switch (request.operation) {
      case "status":
        primeAgentCursor(win, callerTabScope(win, request.threadId));
        return { ok: true, result: threadStatus(win, request.threadId) };
      case "open":
        return await open(win, request);
      case "request":
        return await callApp(win, request);
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error, "Studio couldn't run the request.") };
  }
}
