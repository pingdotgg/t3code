import {
  buildPreviewAnnotationPayload,
  cropPngBase64ToDataUrl,
  launchInPageAnnotator,
  type ExtensionAnnotationDraft,
} from "./annotator.ts";
import {
  buildHudRemoveExpression,
  buildHudUpdateExpression,
  buildHudVisibilityExpression,
  HUD_BINDING_NAME,
  HUD_WORLD_NAME,
  type HudHistoryEntry,
  type HudRect,
  type HudUpdate,
} from "./hud.ts";
import {
  checkHardBlockedUrl,
  normalizeInputUrl,
  parseNavigableOrigin,
  syncTabLoopbackBlockRule,
} from "./security.ts";
import { type OwnedTabRecord, type PendingOriginApprovalRecord } from "./types.ts";

const OWNED_TABS_SESSION_KEY = "t3_owned_tabs_v1";
const SHARED_HANDOVER_THREAD_ID = "__t3_shared__";
const DIAGNOSTIC_LIMIT = 200;
const MAX_SNAPSHOT_CHARS = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
const CURSOR_ACTIVE_MS = 700;
const CURSOR_GLIDE_STEPS = 8;
const CURSOR_GLIDE_STEP_MS = 18;
const SCREENCAST_MIN_ACK_MS = 200; // ≤5 fps cap for relay/T3 Connect wire budget
const DEFAULT_SCREENCAST_LEASE_MS = 30_000;
const IDLE_DETACH_MS = 90_000;
const POPUP_ADOPT_WINDOW_MS = 1_500;

export interface ExternalPointerPayload {
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly phase: "move" | "click";
  readonly x: number;
  readonly y: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly targetLabel?: string;
}

export interface ExternalFramePayload {
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly stale?: boolean;
}

export interface CdpEngineCallbacks {
  readonly getBlockedOrigins: () => ReadonlySet<string>;
  readonly getEnvPolicy: (environmentId: string) => {
    readonly envLabel: string;
    readonly loopbackShared: boolean;
    readonly allowedOrigins: ReadonlySet<string>;
    readonly allowAllOrigins: boolean;
    readonly paused: boolean;
    readonly incognito: boolean;
  };
  readonly addAlwaysAllowedOrigin: (environmentId: string, origin: string) => Promise<void>;
  readonly onStateChanged: (environmentId: string) => void;
  readonly onPointer: (payload: ExternalPointerPayload) => void;
  readonly onFrame: (payload: ExternalFramePayload) => void;
  readonly onAnnotation: (payload: {
    readonly environmentId: string;
    readonly threadId: string | null;
    readonly tabId: string | null;
    readonly annotation: ReturnType<typeof buildPreviewAnnotationPayload>;
    readonly submission: "attach" | "send";
  }) => void;
  readonly onProfilePausedByUser: () => void;
}

interface RefTarget {
  readonly backendDOMNodeId: number;
  readonly role: string;
  readonly name: string;
  readonly loaderId: string;
}

interface PendingDialogState {
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
}

interface TabRuntime {
  record: OwnedTabRecord;
  attached: boolean;
  attachPromise: Promise<void> | null;
  activeOps: number;
  lastOpEndedMs: number;
  recentWindowOpenAtMs: number;
  screencastEnabled: boolean;
  annotating: boolean;
  screencastLeaseTimer: ReturnType<typeof setTimeout> | null;
  lastScreencastAckMs: number;
  idleDetachTimer: ReturnType<typeof setTimeout> | null;
  overlayClearTimer: ReturnType<typeof setTimeout> | null;
  queue: Promise<unknown>;
  topFrameId: string;
  loaderId: string;
  loading: boolean;
  hudWorldId: number | null;
  pendingDialog: PendingDialogState | null;
  assignedGroupId: number | null;
  suppressGroupDetachUntilMs: number;
  generation: number;
  refs: Map<string, RefTarget>;
  consoleEntries: Array<{ level: string; text: string; timestamp: string }>;
  networkEntries: Array<{
    url: string;
    method: string;
    status: number | null;
    failed: boolean;
    errorText?: string;
    timestamp: string;
  }>;
  pendingRequests: Map<string, { url: string; method: string }>;
  pendingApprovalWaiters: Map<
    string,
    { resolve: (allowed: boolean) => void; url: string; method?: string }
  >;
  handoffWaiter: {
    readonly resolve: (outcome: "user-hand-back" | "auto-login-detected" | "cancelled") => void;
  } | null;
  autoAllowOrigins: boolean;
  lastCursor: { x: number; y: number } | null;
  hudNonce: string;
  recentActions: Array<HudHistoryEntry>;
}

const HIGHLIGHT_CONFIG = {
  showInfo: false,
  showStyles: false,
  showRulers: false,
  showAccessibilityInfo: false,
  contentColor: { r: 68, g: 114, b: 255, a: 0.16 },
  paddingColor: { r: 68, g: 114, b: 255, a: 0.06 },
  borderColor: { r: 68, g: 114, b: 255, a: 0.92 },
};

const POINTER_QUAD_COLOR = { r: 68, g: 114, b: 255, a: 0.98 };
const POINTER_QUAD_OUTLINE = { r: 255, g: 255, b: 255, a: 0.98 };

const MAC_EDIT_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
};

const sanitizeDataUrls = (text: string): string =>
  text.replace(/data:[^;\s"')]+;base64,[A-Za-z0-9+/=]{32,}/g, "data:<redacted>");

const makeOpError = (
  tag: string,
  message: string,
  detail?: unknown,
): { _tag: string; message: string; detail?: unknown } => ({
  _tag: tag,
  message,
  ...(detail === undefined ? {} : { detail }),
});

const inflightCdpByTab = new Map<number, Set<(error: Error) => void>>();

const rejectInflightCdpForTab = (chromeTabId: number, reason: string): void => {
  const waiters = inflightCdpByTab.get(chromeTabId);
  if (!waiters) return;
  inflightCdpByTab.delete(chromeTabId);
  const error = new Error(`Debugger detached (${reason})`);
  for (const rejectFn of waiters) rejectFn(error);
};

const sendCdp = <T = Record<string, unknown>>(
  chromeTabId: number,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 6_000,
): Promise<T> =>
  new Promise((resolve, reject) => {
    let settled = false;
    let tabSet = inflightCdpByTab.get(chromeTabId);
    if (!tabSet) {
      tabSet = new Set();
      inflightCdpByTab.set(chromeTabId, tabSet);
    }
    const abortOnDetach = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    tabSet.add(abortOnDetach);
    const cleanup = () => {
      tabSet?.delete(abortOnDetach);
      if (tabSet && tabSet.size === 0) inflightCdpByTab.delete(chromeTabId);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    chrome.debugger.sendCommand({ tabId: chromeTabId }, method, params ?? {}, (result) => {
      const err = chrome.runtime.lastError;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (err) reject(new Error(err.message ?? `CDP ${method} failed`));
      else resolve((result ?? {}) as T);
    });
  });

const attachDebugger = (chromeTabId: number, timeoutMs = 5_000): Promise<void> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`chrome.debugger.attach timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    chrome.debugger.attach({ tabId: chromeTabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(new Error(err.message ?? "chrome.debugger.attach failed"));
      else resolve();
    });
  });

const detachDebugger = (chromeTabId: number): Promise<void> =>
  new Promise((resolve) => {
    chrome.debugger.detach({ tabId: chromeTabId }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });

const downscaleImageBase64 = async (
  base64: string,
  mimeType: "image/png" | "image/jpeg",
  maxWidth: number,
): Promise<{ dataBase64: string; width: number; height: number }> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: mimeType });
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = bitmap.width > maxWidth ? maxWidth / bitmap.width : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (scale === 1) {
      return { dataBase64: base64, width, height };
    }
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return { dataBase64: base64, width: bitmap.width, height: bitmap.height };
    ctx.drawImage(bitmap, 0, 0, width, height);
    const outBlob = await canvas.convertToBlob({
      type: mimeType,
      ...(mimeType === "image/jpeg" ? { quality: 0.82 } : {}),
    });
    const outBytes = new Uint8Array(await outBlob.arrayBuffer());
    let outBinary = "";
    for (let i = 0; i < outBytes.length; i++) outBinary += String.fromCharCode(outBytes[i]!);
    return { dataBase64: btoa(outBinary), width, height };
  } finally {
    bitmap.close();
  }
};

interface AxNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value?: string };
  readonly name?: { readonly value?: string };
  readonly value?: { readonly value?: unknown };
  readonly properties?: ReadonlyArray<{
    readonly name: string;
    readonly value?: { readonly value?: unknown };
  }>;
  readonly backendDOMNodeId?: number;
  readonly childIds?: ReadonlyArray<string>;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);

const LANDMARK_ROLES = new Set([
  "RootWebArea",
  "heading",
  "navigation",
  "main",
  "banner",
  "contentinfo",
  "form",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "table",
  "row",
  "cell",
  "img",
  "list",
  "listitem",
  "StaticText",
]);

export class CdpEngine {
  private readonly callbacks: CdpEngineCallbacks;
  private readonly tabsByExternalId = new Map<string, TabRuntime>();
  private readonly tabsByChromeId = new Map<number, TabRuntime>();
  private readonly approvals = new Map<string, PendingOriginApprovalRecord>();
  private readonly refNamespace = crypto.randomUUID().slice(0, 6);
  private snapshotCounter = 0;
  private platformOs: string = "linux";

  private readonly activeTabByWindow = new Map<number, { current: number; previous?: number }>();

  constructor(callbacks: CdpEngineCallbacks) {
    this.callbacks = callbacks;
    void chrome.runtime
      .getPlatformInfo()
      .then((info) => {
        this.platformOs = info.os;
      })
      .catch(() => {});
  }

  handleChromeTabActivated(tabId: number, windowId: number): void {
    const entry = this.activeTabByWindow.get(windowId);
    if (entry?.current !== tabId) {
      this.activeTabByWindow.set(windowId, {
        current: tabId,
        ...(entry ? { previous: entry.current } : {}),
      });
    }
  }

  handleChromeTabGroupChanged(chromeTabId: number, newGroupId: number): void {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    if (Date.now() < rt.suppressGroupDetachUntilMs) {
      if (newGroupId >= 0) rt.assignedGroupId = newGroupId;
      return;
    }
    // Only treat ungrouping as Take back if we actually placed the tab into a group first.
    if (newGroupId === -1 && rt.assignedGroupId !== null) {
      rt.assignedGroupId = null;
      void this.releaseOwnedTab(rt);
    } else if (newGroupId >= 0) {
      rt.assignedGroupId = newGroupId;
    }
  }

  handleChromeTabUpdated(
    chromeTabId: number,
    changeInfo: { readonly groupId?: number; readonly url?: string; readonly title?: string },
  ): void {
    if (typeof changeInfo.groupId === "number") {
      this.handleChromeTabGroupChanged(chromeTabId, changeInfo.groupId);
    }
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    let changed = false;
    if (
      typeof changeInfo.url === "string" &&
      changeInfo.url.length > 0 &&
      changeInfo.url !== rt.record.url
    ) {
      rt.record = {
        ...rt.record,
        url: changeInfo.url,
        origin: parseNavigableOrigin(changeInfo.url)?.origin ?? rt.record.origin,
      };
      changed = true;
    }
    if (typeof changeInfo.title === "string" && changeInfo.title !== rt.record.title) {
      rt.record = { ...rt.record, title: changeInfo.title };
      changed = true;
    }
    if (changed) {
      void this.persistOwnedTabs();
      this.callbacks.onStateChanged(rt.record.environmentId);
    }
  }

  handleTurnEnded(environmentId: string, threadId: string): void {
    for (const rt of this.tabsByExternalId.values()) {
      if (
        rt.record.environmentId === environmentId &&
        rt.record.threadId === threadId &&
        !rt.record.paused
      ) {
        rt.record = { ...rt.record, lastAction: "Agent done" };
        if (rt.attached) {
          void this.updateHud(rt, {
            mode: "done",
            status: "Agent done",
            clearHighlight: true,
          }).catch(() => {});
        }
        this.callbacks.onStateChanged(environmentId);
        if (rt.attached && rt.activeOps === 0 && !rt.screencastEnabled && !rt.annotating) {
          if (rt.idleDetachTimer) clearTimeout(rt.idleDetachTimer);
          rt.idleDetachTimer = setTimeout(() => {
            rt.idleDetachTimer = null;
            if (rt.activeOps === 0 && !rt.screencastEnabled && !rt.annotating && rt.attached) {
              rt.attached = false;
              rt.hudWorldId = null;
              void detachDebugger(rt.record.chromeTabId);
            }
          }, IDLE_DETACH_MS);
        }
      }
    }
  }

  private getTabStorage(): chrome.storage.StorageArea {
    // Use chrome.storage.session so tab records clear on browser restart and never collide with recycled tab IDs.
    return chrome.storage.session ?? chrome.storage.local;
  }

  async restoreFromSession(): Promise<void> {
    const stored = (await this.getTabStorage().get(OWNED_TABS_SESSION_KEY))[
      OWNED_TABS_SESSION_KEY
    ] as ReadonlyArray<OwnedTabRecord> | undefined;
    if (!Array.isArray(stored)) return;
    for (const record of stored) {
      const exists = await chrome.tabs.get(record.chromeTabId).catch(() => null);
      if (!exists) continue;
      const refreshed: OwnedTabRecord = {
        ...record,
        url: exists.url ?? record.url,
        title: exists.title ?? record.title,
      };
      const runtime = this.createRuntime(refreshed);
      this.tabsByExternalId.set(refreshed.externalTabId, runtime);
      this.tabsByChromeId.set(refreshed.chromeTabId, runtime);
    }
    await this.persistOwnedTabs();
  }

  private async persistOwnedTabs(): Promise<void> {
    const records = Array.from(this.tabsByExternalId.values(), (rt) => rt.record);
    await this.getTabStorage()
      .set({ [OWNED_TABS_SESSION_KEY]: records })
      .catch(() => {});
  }

  private createRuntime(record: OwnedTabRecord): TabRuntime {
    return {
      record,
      attached: false,
      attachPromise: null,
      activeOps: 0,
      lastOpEndedMs: 0,
      recentWindowOpenAtMs: 0,
      screencastEnabled: false,
      annotating: false,
      screencastLeaseTimer: null,
      lastScreencastAckMs: 0,
      idleDetachTimer: null,
      overlayClearTimer: null,
      queue: Promise.resolve(),
      topFrameId: "",
      loaderId: "",
      loading: false,
      hudWorldId: null,
      pendingDialog: null,
      assignedGroupId: null,
      suppressGroupDetachUntilMs: 0,
      generation: 1,
      refs: new Map(),
      consoleEntries: [],
      networkEntries: [],
      pendingRequests: new Map(),
      pendingApprovalWaiters: new Map(),
      handoffWaiter: null,
      autoAllowOrigins: false,
      lastCursor: null,
      hudNonce: crypto.randomUUID(),
      recentActions: [],
    };
  }

  listTabs(environmentId?: string): Array<OwnedTabRecord> {
    const out: Array<OwnedTabRecord> = [];
    for (const rt of this.tabsByExternalId.values()) {
      if (environmentId && rt.record.environmentId !== environmentId) continue;
      out.push(rt.record);
    }
    return out;
  }

  listPendingApprovals(environmentId?: string): Array<PendingOriginApprovalRecord> {
    const out: Array<PendingOriginApprovalRecord> = [];
    for (const approval of this.approvals.values()) {
      if (environmentId && approval.environmentId !== environmentId) continue;
      out.push(approval);
    }
    return out;
  }

  hasActiveWork(): boolean {
    for (const rt of this.tabsByExternalId.values()) {
      if (rt.attached || rt.activeOps > 0 || rt.screencastEnabled) return true;
    }
    return false;
  }

  private async findTargetWindowId(incognito: boolean): Promise<number | undefined> {
    try {
      const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      if (lastFocused?.id !== undefined && Boolean(lastFocused.incognito) === incognito) {
        return lastFocused.id;
      }
    } catch {
      // No focused normal window (e.g. macOS with all windows closed)
    }
    try {
      const all = await chrome.windows.getAll({ windowTypes: ["normal"] });
      const matching = all.find(
        (win) => win.id !== undefined && Boolean(win.incognito) === incognito,
      );
      if (matching?.id !== undefined) return matching.id;
    } catch {
      // ignore
    }
    return undefined;
  }

  private async findExistingGroupId(
    windowId: number,
    paused: boolean,
  ): Promise<number | undefined> {
    for (const rt of this.tabsByExternalId.values()) {
      if (rt.record.windowId !== windowId || rt.record.paused !== paused) continue;
      try {
        const tab = await chrome.tabs.get(rt.record.chromeTabId);
        if (typeof tab.groupId === "number" && tab.groupId >= 0) {
          return tab.groupId;
        }
      } catch {
        // ignore stale tab
      }
    }
    return undefined;
  }

  private async syncTabGroupVisual(rt: TabRuntime): Promise<void> {
    if (!chrome.tabs.group) return;
    // Chrome delivers tabs.onUpdated(groupId=-1) asynchronously when moving tabs between groups.
    rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    try {
      const paused = rt.record.paused;
      const existingGroupId = await this.findExistingGroupId(rt.record.windowId, paused);
      const groupId =
        existingGroupId !== undefined
          ? await chrome.tabs.group({
              tabIds: [rt.record.chromeTabId],
              groupId: existingGroupId,
            })
          : await chrome.tabs.group({ tabIds: [rt.record.chromeTabId] });
      rt.assignedGroupId = typeof groupId === "number" && groupId >= 0 ? groupId : null;
      if (chrome.tabGroups?.update) {
        await chrome.tabGroups.update(groupId, {
          title: paused ? "T3 · Yours" : "T3 Agent",
          color: paused ? "yellow" : "blue",
        });
      }
    } catch {
      // Ignore on Chromium forks that disable or remap tabGroups.
      rt.assignedGroupId = null;
    } finally {
      rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    }
  }

  getTabByChromeId(chromeTabId: number): OwnedTabRecord | null {
    return this.tabsByChromeId.get(chromeTabId)?.record ?? null;
  }

  async startAnnotationByChromeTabId(chromeTabId: number): Promise<boolean> {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return false;
    await this.startAnnotationOnOwnedTab(rt);
    return true;
  }

  private async startAnnotationOnOwnedTab(rt: TabRuntime): Promise<void> {
    if (rt.idleDetachTimer) {
      clearTimeout(rt.idleDetachTimer);
      rt.idleDetachTimer = null;
    }
    rt.annotating = true;
    await this.ensureAttached(rt);
    await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
    const contextId = await this.ensureHudWorld(rt);
    const opts = {
      mode: "cdp" as const,
      bindingName: HUD_BINDING_NAME,
      nonce: rt.hudNonce,
      environmentId: rt.record.environmentId,
      threadId: rt.record.threadId === SHARED_HANDOVER_THREAD_ID ? null : rt.record.threadId,
      tabId: rt.record.externalTabId,
    };
    const expr = `(${launchInPageAnnotator.toString()})(${JSON.stringify(opts)})`;
    await sendCdp(rt.record.chromeTabId, "Runtime.evaluate", {
      expression: expr,
      ...(contextId !== undefined ? { contextId } : {}),
    });
  }

  private async handleOwnedTabAnnotationSubmit(
    rt: TabRuntime,
    drafts: ReadonlyArray<ExtensionAnnotationDraft>,
  ): Promise<void> {
    try {
      await this.setHudVisible(rt, false);
      const captured = await Promise.race([
        sendCdp<{ data?: string }>(rt.record.chromeTabId, "Page.captureScreenshot", {
          format: "png",
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_500)),
      ]).finally(() => {
        void this.setHudVisible(rt, true);
      });
      for (const draft of drafts) {
        const screenshot = captured?.data
          ? await cropPngBase64ToDataUrl(captured.data, draft)
          : null;
        const annotation = buildPreviewAnnotationPayload(draft, screenshot);
        this.callbacks.onAnnotation({
          environmentId: rt.record.environmentId,
          threadId: rt.record.threadId === SHARED_HANDOVER_THREAD_ID ? null : rt.record.threadId,
          tabId: rt.record.externalTabId,
          annotation,
          submission: draft.submission,
        });
      }
    } finally {
      rt.annotating = false;
      this.scheduleIdleDetach(rt);
    }
  }

  async handOverActiveTab(input: {
    readonly environmentId: string;
    readonly chromeTab: chrome.tabs.Tab;
  }): Promise<OwnedTabRecord> {
    const chromeTabId = input.chromeTab.id;
    const windowId = input.chromeTab.windowId;
    if (chromeTabId === undefined || windowId === undefined) {
      throw makeOpError("PreviewAutomationExecutionError", "No active tab available to share.");
    }
    const existing = this.tabsByChromeId.get(chromeTabId);
    if (existing) {
      if (existing.record.paused) {
        existing.record = { ...existing.record, paused: false };
        await this.syncTabGroupVisual(existing);
        await this.persistOwnedTabs();
        this.callbacks.onStateChanged(existing.record.environmentId);
      }
      return existing.record;
    }
    const url = input.chromeTab.url ?? "about:blank";
    const policy = this.callbacks.getEnvPolicy(input.environmentId);
    const hardBlock = checkHardBlockedUrl(url, {
      blockedOrigins: this.callbacks.getBlockedOrigins(),
      loopbackShared: policy.loopbackShared,
    });
    if (hardBlock !== null) {
      throw makeOpError("PreviewAutomationExecutionError", hardBlock);
    }
    const parsed = parseNavigableOrigin(url);
    const externalTabId = `ext:${chromeTabId}:${crypto.randomUUID().slice(0, 8)}`;
    const record: OwnedTabRecord = {
      externalTabId,
      chromeTabId,
      windowId,
      environmentId: input.environmentId,
      threadId: SHARED_HANDOVER_THREAD_ID,
      agentSessionId: null,
      url,
      title: input.chromeTab.title ?? null,
      origin: parsed?.origin ?? null,
      paused: false,
      visible: true,
      allowedOrigins: parsed ? [parsed.origin] : [],
      handedOverByUser: true,
    };
    const runtime = this.createRuntime(record);
    this.tabsByExternalId.set(externalTabId, runtime);
    this.tabsByChromeId.set(chromeTabId, runtime);
    await chrome.tabs.update(chromeTabId, { autoDiscardable: false }).catch(() => {});
    await this.syncTabGroupVisual(runtime);
    await syncTabLoopbackBlockRule(chromeTabId, !policy.loopbackShared);
    try {
      await this.ensureAttached(runtime);
      const liveMeta = await sendCdp<{ result?: { value?: { url: string; title: string } } }>(
        chromeTabId,
        "Runtime.evaluate",
        {
          expression: `(() => ({ url: location.href || "", title: document.title || "" }))()`,
          returnByValue: true,
        },
      ).catch(() => null);
      const liveUrl = liveMeta?.result?.value?.url || runtime.record.url || "about:blank";
      const liveTitle = liveMeta?.result?.value?.title || runtime.record.title;
      const liveHardBlock = checkHardBlockedUrl(liveUrl, {
        blockedOrigins: this.callbacks.getBlockedOrigins(),
        loopbackShared: policy.loopbackShared,
      });
      if (liveHardBlock !== null) {
        await this.releaseOwnedTab(runtime);
        throw makeOpError("PreviewAutomationExecutionError", liveHardBlock);
      }
      const liveParsed = parseNavigableOrigin(liveUrl);
      runtime.record = {
        ...runtime.record,
        url: liveUrl,
        title: liveTitle,
        origin: liveParsed?.origin ?? runtime.record.origin,
        allowedOrigins: liveParsed
          ? Array.from(new Set([...runtime.record.allowedOrigins, liveParsed.origin]))
          : runtime.record.allowedOrigins,
      };
      await this.updateHud(runtime, { mode: "active", status: "Shared with T3 Agent" });
    } catch (error) {
      if (this.tabsByExternalId.has(externalTabId)) {
        await this.releaseOwnedTab(runtime).catch(() => {});
      }
      throw error;
    }
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(input.environmentId);
    return runtime.record;
  }

  async releaseOwnedTab(rt: TabRuntime): Promise<void> {
    if (rt.idleDetachTimer) clearTimeout(rt.idleDetachTimer);
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    if (rt.screencastLeaseTimer) clearTimeout(rt.screencastLeaseTimer);
    rt.screencastLeaseTimer = null;
    rt.screencastEnabled = false;
    for (const [approvalId, waiter] of rt.pendingApprovalWaiters) {
      this.approvals.delete(approvalId);
      waiter.resolve(false);
    }
    rt.pendingApprovalWaiters.clear();
    if (rt.handoffWaiter) {
      const waiter = rt.handoffWaiter;
      rt.handoffWaiter = null;
      waiter.resolve("cancelled");
    }
    if (rt.attached) {
      await sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
      await this.removeHud(rt);
      rt.attached = false;
      rt.hudWorldId = null;
      await detachDebugger(rt.record.chromeTabId);
    }
    await syncTabLoopbackBlockRule(rt.record.chromeTabId, false);
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(rt.record.chromeTabId);
    rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    rt.assignedGroupId = null;
    await chrome.tabs.ungroup?.([rt.record.chromeTabId]).catch(() => {});
    await chrome.tabs
      .update(rt.record.chromeTabId, {
        autoDiscardable: true,
        ...(rt.record.handedOverByUser ? {} : { muted: false }),
      })
      .catch(() => {});
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  private async allocateTab(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly agentSessionId: string | null;
    readonly incognito: boolean;
    readonly loopbackShared: boolean;
    readonly autoAllowOrigins: boolean;
    readonly threadTitle?: string;
  }): Promise<TabRuntime> {
    // Open agent tabs inside the user's active browser window (without stealing focus) rather than
    // spawning extra browser windows; fall back to creating one window only when none exists.
    const targetWindowId = await this.findTargetWindowId(input.incognito);

    let chromeTab: chrome.tabs.Tab;
    let windowId: number;
    if (targetWindowId !== undefined) {
      const created = await chrome.tabs.create({
        windowId: targetWindowId,
        url: "about:blank",
        active: false,
      });
      if (created.id === undefined || created.windowId === undefined) {
        throw makeOpError("PreviewAutomationExecutionError", "Failed to create agent tab.");
      }
      chromeTab = created;
      windowId = created.windowId;
    } else {
      const win = await chrome.windows.create({
        url: "about:blank",
        focused: false,
        state: "normal",
        incognito: input.incognito,
        width: 1280,
        height: 860,
      });
      const firstTab = win?.tabs?.[0];
      if (!win?.id || !firstTab?.id) {
        throw makeOpError(
          "PreviewAutomationExecutionError",
          input.incognito
            ? "Could not open an Incognito agent window. Enable 'Allow in incognito' in extension settings."
            : "Could not open a browser window for the agent tab.",
        );
      }
      chromeTab = firstTab;
      windowId = win.id;
    }

    const externalTabId = `ext:${chromeTab.id}:${crypto.randomUUID().slice(0, 8)}`;
    const record: OwnedTabRecord = {
      externalTabId,
      chromeTabId: chromeTab.id!,
      windowId,
      environmentId: input.environmentId,
      threadId: input.threadId,
      agentSessionId: input.agentSessionId,
      url: "about:blank",
      title: "New Tab",
      origin: null,
      paused: false,
      ...(input.incognito ? { incognito: true } : {}),
      visible: true,
      allowedOrigins: [],
    };
    const runtime = this.createRuntime(record);
    runtime.autoAllowOrigins = input.autoAllowOrigins;
    this.tabsByExternalId.set(externalTabId, runtime);
    this.tabsByChromeId.set(chromeTab.id!, runtime);
    await chrome.tabs
      .update(chromeTab.id!, { autoDiscardable: false, muted: true })
      .catch(() => {});
    await this.syncTabGroupVisual(runtime);
    await syncTabLoopbackBlockRule(chromeTab.id!, !input.loopbackShared);
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(input.environmentId);
    return runtime;
  }

  private async ensureHudWorld(rt: TabRuntime): Promise<number | null> {
    if (!rt.attached || !rt.topFrameId) return null;
    if (rt.hudWorldId !== null) return rt.hudWorldId;
    const world = await sendCdp<{ executionContextId?: number }>(
      rt.record.chromeTabId,
      "Page.createIsolatedWorld",
      {
        frameId: rt.topFrameId,
        worldName: HUD_WORLD_NAME,
        grantUniveralAccess: false,
      },
      1_500,
    ).catch(() => null);
    if (typeof world?.executionContextId === "number") {
      rt.hudWorldId = world.executionContextId;
      return rt.hudWorldId;
    }
    return null;
  }

  private async ensureAttached(rt: TabRuntime): Promise<void> {
    if (rt.idleDetachTimer) {
      clearTimeout(rt.idleDetachTimer);
      rt.idleDetachTimer = null;
    }
    if (rt.attached) return;
    if (rt.attachPromise) return rt.attachPromise;
    rt.attachPromise = (async () => {
      try {
        await attachDebugger(rt.record.chromeTabId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/Another debugger is already attached/i.test(msg)) {
          await detachDebugger(rt.record.chromeTabId);
          await attachDebugger(rt.record.chromeTabId);
        } else if (/policy|DeveloperToolsAvailability|not allowed/i.test(msg)) {
          throw makeOpError(
            "PreviewAutomationUnavailableError",
            `Chrome enterprise policy blocks chrome.debugger on this browser (${msg}).`,
          );
        } else {
          throw makeOpError("PreviewAutomationExecutionError", `Could not attach debugger: ${msg}`);
        }
      }
      rt.attached = true;
      rt.hudWorldId = null;
      await Promise.all([
        sendCdp(rt.record.chromeTabId, "Page.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Page.setLifecycleEventsEnabled", { enabled: true }).catch(
          () => {},
        ),
        sendCdp(rt.record.chromeTabId, "DOM.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Runtime.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Runtime.addBinding", {
          name: HUD_BINDING_NAME,
          executionContextName: HUD_WORLD_NAME,
        }).catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Network.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Accessibility.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Overlay.enable").catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Page.setWebLifecycleState", { state: "active" }).catch(
          () => {},
        ),
        sendCdp(rt.record.chromeTabId, "Emulation.setFocusEmulationEnabled", {
          enabled: true,
        }).catch(() => {}),
        sendCdp(rt.record.chromeTabId, "Fetch.enable", {
          patterns: [{ resourceType: "Document", requestStage: "Request" }],
        }).catch(() => {}),
      ]);
      const frameTree = await sendCdp<{
        frameTree?: { frame?: { id?: string; loaderId?: string; url?: string } };
      }>(rt.record.chromeTabId, "Page.getFrameTree").catch(() => null);
      const topFrame = frameTree?.frameTree?.frame;
      if (topFrame?.id) rt.topFrameId = topFrame.id;
      if (topFrame?.loaderId) rt.loaderId = topFrame.loaderId;
      if (topFrame?.url) {
        const liveParsed = parseNavigableOrigin(topFrame.url);
        rt.record = {
          ...rt.record,
          url: topFrame.url,
          origin: liveParsed?.origin ?? null,
        };
      }
      await this.updateHud(rt, {
        mode: rt.record.paused ? "paused" : "active",
        status: rt.record.paused
          ? rt.record.handoffReason
            ? "Agent needs you"
            : "You have control"
          : (rt.record.lastAction ?? "T3 Agent"),
      });
    })().finally(() => {
      rt.attachPromise = null;
    });
    return rt.attachPromise;
  }

  private scheduleIdleDetach(rt: TabRuntime): void {
    if (rt.idleDetachTimer) clearTimeout(rt.idleDetachTimer);
    if (rt.activeOps > 0 || rt.screencastEnabled || rt.annotating || !rt.attached) return;
    rt.idleDetachTimer = setTimeout(() => {
      rt.idleDetachTimer = null;
      if (rt.activeOps === 0 && !rt.screencastEnabled && !rt.annotating && rt.attached) {
        rt.attached = false;
        void detachDebugger(rt.record.chromeTabId);
      }
    }, IDLE_DETACH_MS);
  }

  private isOriginAllowed(rt: TabRuntime, origin: string): boolean {
    if (rt.autoAllowOrigins) return true;
    const normalizeWww = (raw: string): string => {
      try {
        const u = new URL(raw);
        return `${u.protocol}//${u.hostname.replace(/^www\./i, "")}${u.port ? `:${u.port}` : ""}`;
      } catch {
        return raw;
      }
    };
    const normalized = normalizeWww(origin);
    if (
      rt.record.allowedOrigins.some(
        (allowed) => allowed === origin || normalizeWww(allowed) === normalized,
      )
    ) {
      return true;
    }
    const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
    for (const allowed of policy.allowedOrigins) {
      if (allowed === origin || normalizeWww(allowed) === normalized) return true;
    }
    return false;
  }

  private async requestOriginApproval(
    rt: TabRuntime,
    origin: string,
    url: string,
    method = "GET",
  ): Promise<boolean> {
    const existing = Array.from(this.approvals.values()).find(
      (item) =>
        item.environmentId === rt.record.environmentId &&
        item.chromeTabId === rt.record.chromeTabId &&
        item.origin === origin,
    );
    const approvalId = existing?.approvalId ?? `apr:${crypto.randomUUID().slice(0, 10)}`;
    if (!existing) {
      this.approvals.set(approvalId, {
        approvalId,
        environmentId: rt.record.environmentId,
        threadId: rt.record.threadId,
        externalTabId: rt.record.externalTabId,
        chromeTabId: rt.record.chromeTabId,
        origin,
        url,
        requestedAt: new Date().toISOString(),
      });
      this.callbacks.onStateChanged(rt.record.environmentId);
    }
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        rt.pendingApprovalWaiters.delete(approvalId);
        this.approvals.delete(approvalId);
        this.callbacks.onStateChanged(rt.record.environmentId);
        resolve(false);
      }, 60_000);
      rt.pendingApprovalWaiters.set(approvalId, {
        url,
        method,
        resolve: (allowed) => {
          clearTimeout(timer);
          resolve(allowed);
        },
      });
    });
  }

  async resolveOriginApproval(
    approvalId: string,
    decision: "allow-thread" | "allow-always" | "deny",
    environmentId?: string,
  ): Promise<void> {
    const record = this.approvals.get(approvalId);
    if (!record) return;
    if (environmentId !== undefined && record.environmentId !== environmentId) return;
    this.approvals.delete(approvalId);
    const rt = this.tabsByChromeId.get(record.chromeTabId);
    const allowed = decision !== "deny";
    if (allowed) {
      if (decision === "allow-always") {
        await this.callbacks.addAlwaysAllowedOrigin(record.environmentId, record.origin);
      }
      if (rt && !rt.record.allowedOrigins.includes(record.origin)) {
        rt.record = {
          ...rt.record,
          allowedOrigins: [...rt.record.allowedOrigins, record.origin],
        };
        await this.persistOwnedTabs();
      }
    }
    const waiter = rt?.pendingApprovalWaiters.get(approvalId);
    if (waiter && rt) {
      rt.pendingApprovalWaiters.delete(approvalId);
      waiter.resolve(allowed);
    } else if (allowed && rt && (!waiter || waiter.method === "GET")) {
      // Only replay idempotent GET navigations triggered outside navigate(); never convert POST to GET.
      void this.ensureAttached(rt)
        .then(() => sendCdp(rt.record.chromeTabId, "Page.navigate", { url: record.url }))
        .catch(() => {});
    }
    this.callbacks.onStateChanged(record.environmentId);
  }

  async syncEnvFullAccess(environmentId: string, allowAllOrigins: boolean): Promise<void> {
    for (const rt of this.tabsByExternalId.values()) {
      if (rt.record.environmentId !== environmentId) continue;
      if (!allowAllOrigins) rt.autoAllowOrigins = false;
      if (rt.attached) {
        await this.updateHud(rt, {}).catch(() => {});
      }
    }
    this.callbacks.onStateChanged(environmentId);
  }

  async handleControl(input: {
    readonly environmentId: string;
    readonly action: "take-control" | "resume" | "stop" | "show-window";
    readonly threadId?: string;
    readonly tabId?: string;
  }): Promise<void> {
    const targets = Array.from(this.tabsByExternalId.values()).filter(
      (rt) =>
        rt.record.environmentId === input.environmentId &&
        (input.tabId === undefined || rt.record.externalTabId === input.tabId) &&
        (input.threadId === undefined || rt.record.threadId === input.threadId),
    );
    for (const rt of targets) {
      if (input.action === "show-window") {
        await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
      } else if (input.action === "take-control") {
        rt.record = { ...rt.record, paused: true, lastAction: "You have control" };
        rt.generation++;
        rt.refs.clear();
        if (rt.attached) {
          await sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
          await this.updateHud(rt, { mode: "paused", status: "You have control" });
        }
        await this.syncTabGroupVisual(rt);
        await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
      } else if (input.action === "resume") {
        rt.record = { ...rt.record, paused: false, handoffReason: null, lastAction: "T3 Agent" };
        if (rt.attached) {
          await this.updateHud(rt, { mode: "active", status: "T3 Agent" });
        }
        await this.syncTabGroupVisual(rt);
        if (rt.handoffWaiter) {
          const waiter = rt.handoffWaiter;
          rt.handoffWaiter = null;
          waiter.resolve("user-hand-back");
        }
      } else if (input.action === "stop") {
        if (rt.record.handedOverByUser) {
          await this.releaseOwnedTab(rt);
        } else {
          await this.closeOwnedTab(rt);
        }
      }
    }
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(input.environmentId);
  }

  async setScreencast(input: {
    readonly environmentId: string;
    readonly tabId: string;
    readonly enabled: boolean;
    readonly leaseMs?: number;
  }): Promise<void> {
    const rt = this.tabsByExternalId.get(input.tabId);
    if (!rt || rt.record.environmentId !== input.environmentId) return;
    if (rt.screencastLeaseTimer) {
      clearTimeout(rt.screencastLeaseTimer);
      rt.screencastLeaseTimer = null;
    }
    const wasEnabled = rt.screencastEnabled;
    rt.screencastEnabled = input.enabled;
    if (input.enabled) {
      const leaseMs = Math.max(
        5_000,
        Math.min(input.leaseMs ?? DEFAULT_SCREENCAST_LEASE_MS, 120_000),
      );
      rt.screencastLeaseTimer = setTimeout(() => {
        rt.screencastLeaseTimer = null;
        if (!rt.screencastEnabled) return;
        rt.screencastEnabled = false;
        if (rt.attached) {
          void sendCdp(rt.record.chromeTabId, "Page.stopScreencast").catch(() => {});
          this.scheduleIdleDetach(rt);
        }
      }, leaseMs);
      if (wasEnabled && rt.attached) return;
      await this.ensureAttached(rt).catch(() => {});
      if (rt.attached) {
        await sendCdp(rt.record.chromeTabId, "Page.startScreencast", {
          format: "jpeg",
          quality: 60,
          maxWidth: MAX_SCREENSHOT_WIDTH,
          everyNthFrame: 1,
        }).catch(() => {});
      }
    } else if (rt.attached) {
      await sendCdp(rt.record.chromeTabId, "Page.stopScreencast").catch(() => {});
      this.scheduleIdleDetach(rt);
    }
  }

  async closeOwnedTab(rt: TabRuntime): Promise<void> {
    if (rt.idleDetachTimer) clearTimeout(rt.idleDetachTimer);
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    if (rt.screencastLeaseTimer) clearTimeout(rt.screencastLeaseTimer);
    rt.screencastLeaseTimer = null;
    rt.screencastEnabled = false;
    for (const [approvalId, waiter] of rt.pendingApprovalWaiters) {
      this.approvals.delete(approvalId);
      waiter.resolve(false);
    }
    rt.pendingApprovalWaiters.clear();
    if (rt.handoffWaiter) {
      const waiter = rt.handoffWaiter;
      rt.handoffWaiter = null;
      waiter.resolve("cancelled");
    }
    if (rt.attached) {
      rt.attached = false;
      rt.hudWorldId = null;
      await detachDebugger(rt.record.chromeTabId);
    }
    await syncTabLoopbackBlockRule(rt.record.chromeTabId, false);
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(rt.record.chromeTabId);
    await chrome.tabs.remove(rt.record.chromeTabId).catch(() => {});
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  async stopAll(): Promise<void> {
    const all = Array.from(this.tabsByExternalId.values());
    for (const rt of all) {
      if (rt.record.handedOverByUser) {
        await this.releaseOwnedTab(rt);
      } else {
        await this.closeOwnedTab(rt);
      }
    }
  }

  handleChromeTabRemoved(chromeTabId: number): void {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    if (rt.idleDetachTimer) clearTimeout(rt.idleDetachTimer);
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    rt.attached = false;
    rt.screencastEnabled = false;
    for (const [approvalId, waiter] of rt.pendingApprovalWaiters) {
      this.approvals.delete(approvalId);
      waiter.resolve(false);
    }
    rt.pendingApprovalWaiters.clear();
    if (rt.handoffWaiter) {
      const waiter = rt.handoffWaiter;
      rt.handoffWaiter = null;
      waiter.resolve("cancelled");
    }
    void syncTabLoopbackBlockRule(chromeTabId, false);
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(chromeTabId);
    void this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  handleChromeTabCreated(tab: chrome.tabs.Tab): void {
    if (tab.id === undefined) return;
    if (this.tabsByChromeId.has(tab.id)) return;
    const now = Date.now();
    // 1. Direct openerTabId match ONLY when opener recently fired Page.windowOpen (never user Cmd+T).
    let opener: TabRuntime | undefined =
      tab.openerTabId !== undefined ? this.tabsByChromeId.get(tab.openerTabId) : undefined;
    if (opener) {
      const fromWindowOpen =
        opener.recentWindowOpenAtMs > 0 &&
        now - opener.recentWindowOpenAtMs <= POPUP_ADOPT_WINDOW_MS;
      if (opener.record.paused || !fromWindowOpen) {
        opener = undefined;
      } else {
        opener.recentWindowOpenAtMs = 0;
      }
    }
    // 2. Fallback for background-tab target="_blank" / window.open(): Chrome sets openerTabId to the
    //    window's active tab rather than the background agent tab, so correlate via CDP Page.windowOpen.
    if (!opener) {
      let best: TabRuntime | undefined;
      for (const candidate of this.tabsByExternalId.values()) {
        if (candidate.record.paused) continue;
        if (
          candidate.recentWindowOpenAtMs > 0 &&
          now - candidate.recentWindowOpenAtMs <= POPUP_ADOPT_WINDOW_MS &&
          (!best || candidate.recentWindowOpenAtMs > best.recentWindowOpenAtMs)
        ) {
          best = candidate;
        }
      }
      if (best) {
        best.recentWindowOpenAtMs = 0;
        opener = best;
      }
    }
    if (!opener) return;

    const externalTabId = `ext:${tab.id}:${crypto.randomUUID().slice(0, 8)}`;
    const policy = this.callbacks.getEnvPolicy(opener.record.environmentId);
    const windowId = tab.windowId ?? opener.record.windowId;
    const record: OwnedTabRecord = {
      externalTabId,
      chromeTabId: tab.id,
      windowId,
      environmentId: opener.record.environmentId,
      threadId: opener.record.threadId,
      agentSessionId: opener.record.agentSessionId,
      url: tab.pendingUrl ?? tab.url ?? "about:blank",
      title: tab.title ?? null,
      origin: parseNavigableOrigin(tab.pendingUrl ?? tab.url ?? "")?.origin ?? null,
      paused: opener.record.paused,
      visible: true,
      allowedOrigins: [...opener.record.allowedOrigins],
    };
    const runtime = this.createRuntime(record);
    runtime.autoAllowOrigins = opener.autoAllowOrigins;
    this.tabsByExternalId.set(externalTabId, runtime);
    this.tabsByChromeId.set(tab.id, runtime);
    void chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true }).catch(() => {});
    // Restore user's previous active tab if the agent popup stole focus in that window.
    if (tab.active) {
      const entry = this.activeTabByWindow.get(windowId);
      const prevTabId = entry?.current === tab.id ? entry.previous : entry?.current;
      if (prevTabId !== undefined && prevTabId !== tab.id) {
        void chrome.tabs.update(prevTabId, { active: true }).catch(() => {});
      }
    }
    void this.syncTabGroupVisual(runtime);
    void syncTabLoopbackBlockRule(tab.id, !policy.loopbackShared);
    void this.persistOwnedTabs();
    this.callbacks.onStateChanged(opener.record.environmentId);
  }

  handleDebuggerDetach(source: { readonly tabId?: number }, reason: string): void {
    if (source.tabId === undefined) return;
    rejectInflightCdpForTab(source.tabId, reason);
    const rt = this.tabsByChromeId.get(source.tabId);
    if (!rt) return;
    rt.attached = false;
    rt.hudWorldId = null;
    rt.screencastEnabled = false;
    if (rt.screencastLeaseTimer) {
      clearTimeout(rt.screencastLeaseTimer);
      rt.screencastLeaseTimer = null;
    }
    rt.generation++;
    rt.refs.clear();
    if (reason === "canceled_by_user") {
      // Chrome's yellow infobar Cancel is profile-wide: pause all owned tabs and sync yellow groups.
      for (const owned of this.tabsByExternalId.values()) {
        owned.record = { ...owned.record, paused: true, lastAction: "You have control" };
        owned.generation++;
        owned.refs.clear();
        void this.syncTabGroupVisual(owned);
      }
      this.callbacks.onProfilePausedByUser();
    }
    void this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  handleDebuggerEvent(
    source: { readonly tabId?: number },
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (source.tabId === undefined) return;
    const rt = this.tabsByChromeId.get(source.tabId);
    if (!rt) return;

    if (method === "Runtime.bindingCalled" && params["name"] === HUD_BINDING_NAME) {
      const rawPayload = typeof params["payload"] === "string" ? params["payload"] : "";
      try {
        const parsed = JSON.parse(rawPayload) as {
          nonce?: unknown;
          action?: unknown;
          draft?: ExtensionAnnotationDraft;
          drafts?: ReadonlyArray<ExtensionAnnotationDraft>;
        };
        if (parsed.nonce !== rt.hudNonce) return;
        const action = parsed.action;
        if (action === "take-control" || action === "resume" || action === "stop") {
          void this.handleControl({
            environmentId: rt.record.environmentId,
            tabId: rt.record.externalTabId,
            action,
          });
        } else if (action === "annotate") {
          void this.startAnnotationOnOwnedTab(rt).catch(() => {});
        } else if (action === "annotation-cancel") {
          rt.annotating = false;
          this.scheduleIdleDetach(rt);
        } else if (action === "annotation-submit") {
          const list = Array.isArray(parsed.drafts)
            ? parsed.drafts
            : parsed.draft
              ? [parsed.draft]
              : [];
          if (list.length > 0) {
            void this.handleOwnedTabAnnotationSubmit(rt, list).catch(() => {});
          }
        }
      } catch {
        // ignore malformed binding payload
      }
      return;
    }

    if (method === "Page.windowOpen") {
      rt.recentWindowOpenAtMs = Date.now();
      return;
    }

    if (method === "Page.frameStartedLoading") {
      const frameId = params["frameId"] as string | undefined;
      if (!frameId || !rt.topFrameId || frameId === rt.topFrameId) {
        rt.loading = true;
      }
      return;
    }

    if (method === "Page.frameStoppedLoading") {
      const frameId = params["frameId"] as string | undefined;
      if (!frameId || !rt.topFrameId || frameId === rt.topFrameId) {
        rt.loading = false;
      }
      return;
    }

    if (method === "Page.javascriptDialogOpening") {
      rt.pendingDialog = {
        type: String(params["type"] ?? "alert"),
        message: String(params["message"] ?? ""),
        defaultValue: String(params["defaultPrompt"] ?? ""),
      };
      this.callbacks.onStateChanged(rt.record.environmentId);
      return;
    }

    if (method === "Page.javascriptDialogClosed") {
      rt.pendingDialog = null;
      return;
    }

    if (method === "Fetch.requestPaused") {
      const requestId = params["requestId"] as string | undefined;
      const req = params["request"] as { url?: string; method?: string } | undefined;
      const frameId = params["frameId"] as string | undefined;
      if (!requestId) return;
      // Never block user browsing while paused, and never gate embedded subframes (Stripe, OAuth, YouTube).
      const isMainFrame = !rt.topFrameId || !frameId || frameId === rt.topFrameId;
      if (rt.record.paused || !isMainFrame) {
        void sendCdp(rt.record.chromeTabId, "Fetch.continueRequest", { requestId }).catch(() => {});
        return;
      }
      const url = req?.url ?? "";
      const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
      const hardBlocked = checkHardBlockedUrl(url, {
        blockedOrigins: this.callbacks.getBlockedOrigins(),
        loopbackShared: policy.loopbackShared,
      });
      if (hardBlocked !== null) {
        void sendCdp(rt.record.chromeTabId, "Fetch.failRequest", {
          requestId,
          errorReason: "BlockedByClient",
        }).catch(() => {});
        return;
      }
      const parsed = parseNavigableOrigin(url);
      if (parsed && !this.isOriginAllowed(rt, parsed.origin)) {
        void sendCdp(rt.record.chromeTabId, "Fetch.failRequest", {
          requestId,
          errorReason: "BlockedByClient",
        }).catch(() => {});
        void this.requestOriginApproval(rt, parsed.origin, url, req?.method ?? "GET");
        return;
      }
      void sendCdp(rt.record.chromeTabId, "Fetch.continueRequest", { requestId }).catch(() => {});
      return;
    }

    if (method === "Page.frameNavigated") {
      const frame = params["frame"] as
        | {
            id?: string;
            parentId?: string;
            loaderId?: string;
            url?: string;
          }
        | undefined;
      if (frame && !frame.parentId) {
        if (frame.id) rt.topFrameId = frame.id;
        rt.loaderId = frame.loaderId ?? rt.loaderId;
        rt.hudWorldId = null;
        rt.pendingDialog = null;
        rt.lastOpEndedMs = 0;
        rt.recentWindowOpenAtMs = 0;
        rt.generation++;
        rt.refs.clear();
        rt.consoleEntries.length = 0;
        rt.networkEntries.length = 0;
        rt.pendingRequests.clear();
        const url = frame.url ?? rt.record.url ?? "about:blank";
        rt.record = {
          ...rt.record,
          url,
          origin: parseNavigableOrigin(url)?.origin ?? null,
        };
        void this.persistOwnedTabs();
        this.callbacks.onStateChanged(rt.record.environmentId);
        void this.updateHud(rt, {
          mode: rt.record.paused ? "paused" : "active",
          status: rt.record.paused
            ? rt.record.handoffReason
              ? "Agent needs you"
              : "You have control"
            : (rt.record.lastAction ?? "T3 Agent"),
          clearHighlight: true,
        });
      }
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      const args = Array.isArray(params["args"]) ? params["args"] : [];
      const text = args
        .map((arg: { value?: unknown; description?: string }) =>
          arg.value !== undefined ? String(arg.value) : (arg.description ?? ""),
        )
        .join(" ")
        .slice(0, 500);
      rt.consoleEntries.push({
        level: String(params["type"] ?? "log"),
        text,
        timestamp: new Date().toISOString(),
      });
      if (rt.consoleEntries.length > DIAGNOSTIC_LIMIT) rt.consoleEntries.shift();
      return;
    }

    if (method === "Runtime.exceptionThrown") {
      const details = params["exceptionDetails"] as { text?: string } | undefined;
      rt.consoleEntries.push({
        level: "error",
        text: (details?.text ?? "Uncaught exception").slice(0, 500),
        timestamp: new Date().toISOString(),
      });
      if (rt.consoleEntries.length > DIAGNOSTIC_LIMIT) rt.consoleEntries.shift();
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const requestId = params["requestId"] as string | undefined;
      const req = params["request"] as { url?: string; method?: string } | undefined;
      if (requestId && req?.url) {
        rt.pendingRequests.set(requestId, { url: req.url, method: req.method ?? "GET" });
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const requestId = params["requestId"] as string | undefined;
      const resp = params["response"] as { url?: string; status?: number } | undefined;
      const req = requestId ? rt.pendingRequests.get(requestId) : undefined;
      if (requestId) rt.pendingRequests.delete(requestId);
      rt.networkEntries.push({
        url: sanitizeDataUrls(resp?.url ?? req?.url ?? "").slice(0, 300),
        method: req?.method ?? "GET",
        status: typeof resp?.status === "number" ? resp.status : null,
        failed: typeof resp?.status === "number" && resp.status >= 400,
        timestamp: new Date().toISOString(),
      });
      if (rt.networkEntries.length > DIAGNOSTIC_LIMIT) rt.networkEntries.shift();
      return;
    }

    if (method === "Network.loadingFailed") {
      const requestId = params["requestId"] as string | undefined;
      const req = requestId ? rt.pendingRequests.get(requestId) : undefined;
      if (requestId) rt.pendingRequests.delete(requestId);
      rt.networkEntries.push({
        url: sanitizeDataUrls(req?.url ?? "").slice(0, 300),
        method: req?.method ?? "GET",
        status: null,
        failed: true,
        errorText: String(params["errorText"] ?? "Failed"),
        timestamp: new Date().toISOString(),
      });
      if (rt.networkEntries.length > DIAGNOSTIC_LIMIT) rt.networkEntries.shift();
      return;
    }

    if (method === "Page.screencastFrame") {
      const sessionId = params["sessionId"] as number | undefined;
      const data = params["data"] as string | undefined;
      const metadata = params["metadata"] as
        | {
            deviceWidth?: number;
            deviceHeight?: number;
          }
        | undefined;
      if (!rt.screencastEnabled || !data || sessionId === undefined) {
        if (sessionId !== undefined) {
          void sendCdp(rt.record.chromeTabId, "Page.screencastFrameAck", { sessionId }).catch(
            () => {},
          );
        }
        return;
      }
      const now = Date.now();
      const delay = Math.max(0, SCREENCAST_MIN_ACK_MS - (now - rt.lastScreencastAckMs));
      rt.lastScreencastAckMs = now + delay;
      setTimeout(() => {
        if (rt.attached) {
          void sendCdp(rt.record.chromeTabId, "Page.screencastFrameAck", { sessionId }).catch(
            () => {},
          );
        }
      }, delay);
      this.callbacks.onFrame({
        environmentId: rt.record.environmentId,
        threadId: rt.record.threadId,
        tabId: rt.record.externalTabId,
        dataBase64: data,
        width: Math.round(metadata?.deviceWidth ?? 1280),
        height: Math.round(metadata?.deviceHeight ?? 800),
        viewportWidth: metadata?.deviceWidth ?? 1280,
        viewportHeight: metadata?.deviceHeight ?? 800,
      });
    }
  }

  private async updateHud(rt: TabRuntime, update: HudUpdate): Promise<void> {
    if (update.status) {
      rt.record = { ...rt.record, lastAction: update.status };
      const latest = rt.recentActions[0];
      if (!latest || latest.text !== update.status) {
        rt.recentActions.unshift({ text: update.status, atMs: Date.now() });
        if (rt.recentActions.length > 6) rt.recentActions.length = 6;
      } else {
        rt.recentActions[0] = { text: update.status, atMs: Date.now() };
      }
    }
    if (!rt.attached) return;
    const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
    const enriched: HudUpdate = {
      ...update,
      meta: {
        envLabel: policy.envLabel,
        autoAllowOrigins: rt.autoAllowOrigins,
        handedOverByUser: rt.record.handedOverByUser === true,
        handoffReason: rt.record.handoffReason ?? null,
        nonce: rt.hudNonce,
        history: rt.recentActions,
      },
    };
    const contextId = await this.ensureHudWorld(rt);
    await sendCdp(
      rt.record.chromeTabId,
      "Runtime.evaluate",
      {
        expression: buildHudUpdateExpression(enriched),
        ...(contextId !== null ? { contextId } : {}),
        silent: true,
      },
      1_200,
    ).catch(() => {});
  }

  private async setHudVisible(rt: TabRuntime, visible: boolean): Promise<void> {
    if (!rt.attached) return;
    const contextId = rt.hudWorldId ?? (await this.ensureHudWorld(rt));
    await sendCdp(
      rt.record.chromeTabId,
      "Runtime.evaluate",
      {
        expression: buildHudVisibilityExpression(visible),
        ...(contextId !== null ? { contextId } : {}),
        silent: true,
      },
      800,
    ).catch(() => {});
  }

  private async removeHud(rt: TabRuntime): Promise<void> {
    if (!rt.attached) return;
    const contextId = rt.hudWorldId;
    await sendCdp(
      rt.record.chromeTabId,
      "Runtime.evaluate",
      {
        expression: buildHudRemoveExpression(),
        ...(contextId !== null ? { contextId } : {}),
        silent: true,
      },
      800,
    ).catch(() => {});
  }

  private async highlightNodeTemporary(rt: TabRuntime, backendNodeId: number): Promise<void> {
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    await sendCdp(rt.record.chromeTabId, "Overlay.highlightNode", {
      backendNodeId,
      highlightConfig: HIGHLIGHT_CONFIG,
    }).catch(() => {});
    rt.overlayClearTimer = setTimeout(() => {
      rt.overlayClearTimer = null;
      if (rt.attached) {
        void sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
      }
    }, CURSOR_ACTIVE_MS);
  }

  private async highlightPointerQuad(rt: TabRuntime, x: number, y: number): Promise<void> {
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    // Crisp arrow pointer quad in CSS pixels (zero DOM injection).
    const quad = [x, y, x + 15, y + 7, x + 8, y + 9, x + 5, y + 17];
    await sendCdp(rt.record.chromeTabId, "Overlay.highlightQuad", {
      quad,
      color: POINTER_QUAD_COLOR,
      outlineColor: POINTER_QUAD_OUTLINE,
    }).catch(() => {});
    rt.overlayClearTimer = setTimeout(() => {
      rt.overlayClearTimer = null;
      if (rt.attached) {
        void sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
      }
    }, CURSOR_ACTIVE_MS);
  }

  private async glideCursorTo(rt: TabRuntime, targetX: number, targetY: number): Promise<void> {
    if (rt.overlayClearTimer) clearTimeout(rt.overlayClearTimer);
    const start = rt.lastCursor ?? {
      x: Math.max(24, targetX - 96),
      y: Math.max(24, targetY - 64),
    };
    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const distance = Math.hypot(dx, dy);
    const steps = distance < 24 ? 2 : CURSOR_GLIDE_STEPS;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const eased = 1 - (1 - t) ** 3;
      const cx = start.x + dx * eased;
      const cy = start.y + dy * eased;
      const quad = [cx, cy, cx + 15, cy + 7, cx + 8, cy + 9, cx + 5, cy + 17];
      await sendCdp(rt.record.chromeTabId, "Overlay.highlightQuad", {
        quad,
        color: POINTER_QUAD_COLOR,
        outlineColor: POINTER_QUAD_OUTLINE,
      }).catch(() => {});
      if (i < steps) {
        await new Promise((resolve) => setTimeout(resolve, CURSOR_GLIDE_STEP_MS));
      }
    }
    rt.lastCursor = { x: targetX, y: targetY };
    rt.overlayClearTimer = setTimeout(() => {
      rt.overlayClearTimer = null;
      if (rt.attached) {
        void sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
      }
    }, CURSOR_ACTIVE_MS);
  }

  private async getViewportMetrics(
    rt: TabRuntime,
  ): Promise<{ width: number; height: number; dpr: number }> {
    const metrics = await sendCdp<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
    }>(rt.record.chromeTabId, "Page.getLayoutMetrics").catch(() => null);
    const width = Math.round(
      metrics?.cssLayoutViewport?.clientWidth ?? metrics?.cssVisualViewport?.clientWidth ?? 1280,
    );
    const height = Math.round(
      metrics?.cssLayoutViewport?.clientHeight ?? metrics?.cssVisualViewport?.clientHeight ?? 800,
    );
    return { width: Math.max(1, width), height: Math.max(1, height), dpr: 1 };
  }

  private resolveThreadTab(
    environmentId: string,
    threadId: string,
    tabId?: string,
    claimHandover = true,
  ): TabRuntime | null {
    if (tabId) {
      const rt = this.tabsByExternalId.get(tabId);
      if (!rt || rt.record.environmentId !== environmentId) return null;
      if (rt.record.threadId === SHARED_HANDOVER_THREAD_ID) {
        if (!claimHandover) return rt;
        rt.record = { ...rt.record, threadId };
        void this.persistOwnedTabs();
        this.callbacks.onStateChanged(environmentId);
        return rt;
      }
      if (rt.record.threadId !== threadId) return null;
      return rt;
    }
    const owned = Array.from(this.tabsByExternalId.values()).filter(
      (rt) => rt.record.environmentId === environmentId && rt.record.threadId === threadId,
    );
    if (owned.length === 1) return owned[0]!;
    if (owned.length > 1) {
      throw makeOpError(
        "PreviewAutomationExecutionError",
        `This thread owns ${owned.length} external browser tabs (${owned.map((t) => t.record.externalTabId).join(", ")}). Pass tabId explicitly.`,
      );
    }
    // Adopt a tab the user explicitly handed over to this environment when the thread has none yet.
    const shared = Array.from(this.tabsByExternalId.values()).find(
      (rt) =>
        rt.record.environmentId === environmentId &&
        rt.record.threadId === SHARED_HANDOVER_THREAD_ID &&
        !rt.record.paused,
    );
    if (shared) {
      if (!claimHandover) return shared;
      shared.record = { ...shared.record, threadId };
      void this.persistOwnedTabs();
      this.callbacks.onStateChanged(environmentId);
      return shared;
    }
    return null;
  }

  private async resolveTargetPoint(
    rt: TabRuntime,
    input: { locator?: string; selector?: string; x?: number; y?: number },
  ): Promise<{ x: number; y: number; rect?: HudRect; backendNodeId?: number; label?: string }> {
    if (typeof input.x === "number" && typeof input.y === "number") {
      return { x: input.x, y: input.y };
    }
    const locator = input.locator?.trim();
    if (locator?.startsWith("aria-ref=")) {
      const refId = locator.slice("aria-ref=".length).trim();
      const ref = rt.refs.get(refId);
      if (!ref || ref.loaderId !== rt.loaderId) {
        throw makeOpError(
          "PreviewAutomationInvalidSelectorError",
          `Stale or unknown aria-ref '${refId}'. Take a fresh preview_snapshot.`,
          { staleRef: true },
        );
      }
      await sendCdp(rt.record.chromeTabId, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId: ref.backendDOMNodeId,
      }).catch(() => {});
      const quads = await sendCdp<{ quads?: ReadonlyArray<ReadonlyArray<number>> }>(
        rt.record.chromeTabId,
        "DOM.getContentQuads",
        { backendNodeId: ref.backendDOMNodeId },
      );
      const q = quads.quads?.[0];
      if (!q || q.length < 8) {
        throw makeOpError(
          "PreviewAutomationExecutionError",
          `Target element '${ref.name || ref.role}' is not visible or has no box.`,
        );
      }
      const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
      const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const x = (minX + maxX) / 2;
      const y = (minY + maxY) / 2;
      return {
        x,
        y,
        rect: {
          x: minX,
          y: minY,
          width: Math.max(4, maxX - minX),
          height: Math.max(4, maxY - minY),
        },
        backendNodeId: ref.backendDOMNodeId,
        label: ref.name || ref.role,
      };
    }
    const cssSelector = input.selector?.trim() ?? locator;
    if (!cssSelector) {
      throw makeOpError(
        "PreviewAutomationInvalidSelectorError",
        "Provide a locator, selector, or x/y coordinates.",
      );
    }
    const evalRes = await sendCdp<{
      result?: { value?: { x: number; y: number; rect: HudRect; label: string } | null };
    }>(rt.record.chromeTabId, "Runtime.evaluate", {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(cssSelector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return null;
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
          label: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 60)
        };
      })()`,
      returnByValue: true,
    });
    const pt = evalRes.result?.value;
    if (!pt) {
      throw makeOpError(
        "PreviewAutomationInvalidSelectorError",
        `No visible element matched selector ${JSON.stringify(cssSelector)}.`,
      );
    }
    return { x: pt.x, y: pt.y, rect: pt.rect, label: pt.label };
  }

  private async runOnTab<T>(
    rt: TabRuntime,
    fn: () => Promise<T>,
    options?: { readonly skipOriginCheck?: boolean },
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
      if (policy.paused || rt.record.paused) {
        throw makeOpError(
          "PreviewAutomationControlInterruptedError",
          rt.record.handoffReason
            ? `Waiting for user handoff (${rt.record.handoffReason}). Wait for the user to click Hand back.`
            : "Browser control is paused by the user. Resume from the extension or T3 Browser panel.",
          "humanControl",
        );
      }
      rt.activeOps++;
      try {
        await this.ensureAttached(rt);
        // Re-verify the tab's current top-frame URL after (re)attaching so an idle-detached
        // navigation to a hard-blocked or unapproved origin cannot bypass origin gates.
        if (!options?.skipOriginCheck && rt.record.url && rt.record.url !== "about:blank") {
          const hardBlock = checkHardBlockedUrl(rt.record.url, {
            blockedOrigins: this.callbacks.getBlockedOrigins(),
            loopbackShared: policy.loopbackShared,
          });
          if (hardBlock !== null) {
            throw makeOpError("PreviewAutomationExecutionError", hardBlock);
          }
          const parsed = parseNavigableOrigin(rt.record.url);
          if (parsed && !this.isOriginAllowed(rt, parsed.origin)) {
            const approved = await this.requestOriginApproval(rt, parsed.origin, rt.record.url);
            if (!approved) {
              throw makeOpError(
                "PreviewAutomationControlInterruptedError",
                `Access to ${parsed.origin} requires user approval.`,
                "humanControl",
              );
            }
          }
        }
        return await fn();
      } finally {
        rt.activeOps = Math.max(0, rt.activeOps - 1);
        this.scheduleIdleDetach(rt);
      }
    };
    const next = rt.queue.then(run, run);
    rt.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async buildStatus(
    environmentId: string,
    threadId: string,
    rt: TabRuntime | null,
  ): Promise<Record<string, unknown>> {
    const threadTabs = Array.from(this.tabsByExternalId.values()).filter(
      (item) => item.record.environmentId === environmentId && item.record.threadId === threadId,
    );
    if (!rt) {
      return {
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        tabs: threadTabs.map((item) => ({
          tabId: item.record.externalTabId,
          url: item.record.url,
          owner: item.record.paused ? "human" : "agent",
          ownedByCaller: !item.record.paused,
          visible: item.record.visible,
        })),
      };
    }
    const viewport = rt.attached ? await this.getViewportMetrics(rt) : { width: 1280, height: 800 };
    const titleRes = rt.attached
      ? await sendCdp<{ result?: { value?: string } }>(
          rt.record.chromeTabId,
          "Runtime.evaluate",
          {
            expression: "document.title",
            returnByValue: true,
          },
          1_500,
        ).catch(() => null)
      : null;
    const title = titleRes?.result?.value ?? rt.record.title ?? "";
    rt.record = { ...rt.record, title };
    return {
      available: true,
      visible: rt.record.visible,
      tabId: rt.record.externalTabId,
      url: rt.record.url,
      title,
      loading: rt.loading,
      ...(rt.pendingDialog ? { dialog: rt.pendingDialog } : {}),
      control: {
        owner: rt.record.paused ? "human" : "agent",
        ownedByCaller: !rt.record.paused,
        generation: rt.generation,
      },
      viewport: { width: viewport.width, height: viewport.height },
      tabs: threadTabs.map((item) => ({
        tabId: item.record.externalTabId,
        url: item.record.url,
        owner: item.record.paused ? "human" : "agent",
        ownedByCaller: !item.record.paused,
        visible: item.record.visible,
      })),
    };
  }

  private async waitForSmartSettle(rt: TabRuntime, maxBudgetMs = 1_000): Promise<void> {
    // Wait until both document readiness and network have settled quietly (~120ms), capped at maxBudgetMs.
    const deadline = Date.now() + maxBudgetMs;
    let quietSince: number | null = null;
    while (Date.now() < deadline) {
      if (rt.pendingRequests.size === 0 && !rt.loading) {
        if (quietSince === null) quietSince = Date.now();
        if (Date.now() - quietSince >= 120) return;
      } else {
        quietSince = null;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  private async inspectAuthFormState(rt: TabRuntime): Promise<{
    readonly url: string;
    readonly title: string;
    readonly hasPasswordField: boolean;
    readonly hasOtpField: boolean;
    readonly hasCredentialForm: boolean;
    readonly isAuthUrl: boolean;
  }> {
    const fallbackUrl = rt.record.url ?? "about:blank";
    const fallbackTitle = rt.record.title ?? "";
    const res = await sendCdp<{
      result?: {
        value?: {
          url: string;
          title: string;
          hasPasswordField: boolean;
          hasOtpField: boolean;
          hasCredentialForm: boolean;
          isAuthUrl: boolean;
        };
      };
    }>(rt.record.chromeTabId, "Runtime.evaluate", {
      expression: `(() => {
        const isVisible = (el) => {
          if (!el || el.disabled || el.readOnly) return false;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        };
        const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
        const hasPasswordField = inputs.some((el) => (el.type || "").toLowerCase() === "password");
        const hasOtpField = inputs.some((el) => {
          const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
          const idName = ((el.name || "") + " " + (el.id || "")).toLowerCase();
          return ac.includes("one-time-code") || /(^|[^a-z])(otp|totp|2fa|mfa|passcode|verification.?code)([^a-z]|$)/i.test(idName);
        });
        const url = location.href || "";
        const host = (location.hostname || "").toLowerCase();
        const pathAndQuery = (location.pathname || "") + (location.search || "");
        const isAuthUrl =
          /^(accounts|login|signin|auth|sso|id)\\./i.test(host) ||
          /(\\/|^|[?&])(login|log-in|signin|sign-in|auth|oauth|sso|challenge|2fa|mfa|verify|otp|two-factor|checkpoint|session|consent)(\\/|\\b|$)/i.test(pathAndQuery);
        const hasLoginInput = inputs.some((el) => {
          const t = (el.type || "").toLowerCase();
          const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
          const idName = ((el.name || "") + " " + (el.id || "")).toLowerCase();
          return (
            t === "email" ||
            ac.includes("username") ||
            ac.includes("webauthn") ||
            /(user|email|login|account|identifier)/i.test(idName)
          );
        });
        return {
          url,
          title: document.title || "",
          hasPasswordField,
          hasOtpField,
          hasCredentialForm: hasPasswordField || hasOtpField || (isAuthUrl && hasLoginInput),
          isAuthUrl,
        };
      })()`,
      returnByValue: true,
    }).catch(() => null);
    return (
      res?.result?.value ?? {
        url: fallbackUrl,
        title: fallbackTitle,
        hasPasswordField: false,
        hasOtpField: false,
        hasCredentialForm: false,
        isAuthUrl: false,
      }
    );
  }

  private async focusCredentialFieldForAutofill(rt: TabRuntime): Promise<boolean> {
    const res = await sendCdp<{
      result?: { value?: { x: number; y: number } | null };
    }>(rt.record.chromeTabId, "Runtime.evaluate", {
      expression: `(() => {
        const isVisible = (el) => {
          if (!el || el.disabled || el.readOnly) return false;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };
        const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
        const isEmpty = (el) => !el.value || el.value.trim().length === 0;
        const pick = (pred) => inputs.find((el) => isEmpty(el) && pred(el)) || inputs.find(pred);
        const target =
          pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("one-time-code")) ||
          pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("webauthn")) ||
          pick((el) => {
            const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
            const t = (el.type || "").toLowerCase();
            const idName = ((el.name || "") + " " + (el.id || "")).toLowerCase();
            return t === "email" || ac.includes("username") || /(user|email|login|identifier)/i.test(idName);
          }) ||
          pick((el) => (el.type || "").toLowerCase() === "password");
        if (!target) return null;
        target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        target.focus({ preventScroll: true });
        const r = target.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: Math.round(r.left + Math.min(r.width * 0.5, 48)), y: Math.round(r.top + r.height * 0.5) };
      })()`,
      returnByValue: true,
    }).catch(() => null);
    const point = res?.result?.value;
    if (!point) return false;
    // Trusted CDP click on the credential input prompts macOS Touch ID / iCloud Passwords / 1Password / Chrome autofill.
    await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
    }).catch(() => {});
    await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    }).catch(() => {});
    await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    }).catch(() => {});
    return true;
  }

  private async navigateTab(rt: TabRuntime, rawUrl: string): Promise<void> {
    let url = normalizeInputUrl(rawUrl);
    // Strip fragments on about:blank (about:blank#... can crash Chromium/Vivaldi via CDP).
    if (/^about:blank#/i.test(url)) url = "about:blank";
    const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
    const hardBlock = checkHardBlockedUrl(url, {
      blockedOrigins: this.callbacks.getBlockedOrigins(),
      loopbackShared: policy.loopbackShared,
    });
    if (hardBlock !== null) {
      throw makeOpError("PreviewAutomationExecutionError", hardBlock);
    }
    const parsed = parseNavigableOrigin(url);
    if (parsed && !this.isOriginAllowed(rt, parsed.origin)) {
      const approved = await this.requestOriginApproval(rt, parsed.origin, url);
      if (!approved) {
        throw makeOpError(
          "PreviewAutomationControlInterruptedError",
          `Navigation to ${parsed.origin} was denied or timed out waiting for user approval.`,
          "humanControl",
        );
      }
    }
    const hostLabel = parsed ? new URL(parsed.origin).host : url.slice(0, 40);
    await this.updateHud(rt, {
      mode: "active",
      status: `Opening ${hostLabel}…`,
      clearHighlight: true,
    });
    const nav = await sendCdp<{ errorText?: string; loaderId?: string }>(
      rt.record.chromeTabId,
      "Page.navigate",
      { url },
    );
    if (nav.errorText) {
      throw makeOpError("PreviewAutomationExecutionError", `Navigation failed: ${nav.errorText}`);
    }
    if (nav.loaderId) rt.loaderId = nav.loaderId;
    rt.hudWorldId = null;
    rt.generation++;
    rt.refs.clear();
    rt.record = {
      ...rt.record,
      url,
      origin: parsed?.origin ?? null,
    };
    const readyDeadline = Date.now() + 3_500;
    while (Date.now() < readyDeadline) {
      const state = await sendCdp<{ result?: { value?: string } }>(
        rt.record.chromeTabId,
        "Runtime.evaluate",
        { expression: "document.readyState", returnByValue: true },
        1_000,
      ).catch(() => null);
      if (state?.result?.value === "interactive" || state?.result?.value === "complete") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.waitForSmartSettle(rt, 900);
    await this.updateHud(rt, { mode: "active", status: `Viewing ${hostLabel}`, scan: true });
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  private async takeSnapshot(
    rt: TabRuntime,
    input: { pixelsRequired?: boolean; fullScreenshot?: boolean },
  ): Promise<Record<string, unknown>> {
    await this.updateHud(rt, { mode: "active", status: "Reading page…", scan: true });
    const viewport = await this.getViewportMetrics(rt);
    // Drop artificial depth cap (MAX_SNAPSHOT_CHARS bounds output) so deep SPAs like GitHub/Gmail/Notion render completely.
    const axResult = await sendCdp<{ nodes?: ReadonlyArray<AxNode> }>(
      rt.record.chromeTabId,
      "Accessibility.getFullAXTree",
    );
    const nodes = axResult.nodes ?? [];
    const byId = new Map<string, AxNode>();
    for (const node of nodes) byId.set(node.nodeId, node);

    const gen = `${this.refNamespace}-${(++this.snapshotCounter).toString(36)}`;
    rt.refs.clear();
    let refIndex = 0;
    const lines: Array<string> = [];
    let totalChars = 0;

    const visit = (nodeId: string, depth: number) => {
      if (totalChars >= MAX_SNAPSHOT_CHARS) return;
      const node = byId.get(nodeId);
      if (!node) return;
      const role = node.role?.value ?? "";
      const name = sanitizeDataUrls(node.name?.value ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const isPassword = node.properties?.some(
        (p) => p.name === "password" || (p.name === "inputType" && p.value?.value === "password"),
      );
      const rawVal =
        !isPassword && node.value?.value !== undefined
          ? sanitizeDataUrls(String(node.value.value)).slice(0, 120)
          : undefined;
      const include =
        !node.ignored &&
        (INTERACTIVE_ROLES.has(role) || (LANDMARK_ROLES.has(role) && name.length > 0));
      let nextDepth = depth;
      if (include) {
        let refSuffix = "";
        if (INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined) {
          const refId = `t3-${gen}-e${++refIndex}`;
          rt.refs.set(refId, {
            backendDOMNodeId: node.backendDOMNodeId,
            role,
            name,
            loaderId: rt.loaderId,
          });
          refSuffix = ` [ref=${refId}]`;
        }
        const labelPart = name ? ` ${JSON.stringify(name.slice(0, 140))}` : "";
        const valPart = rawVal ? ` value=${JSON.stringify(rawVal)}` : "";
        const line = `${"  ".repeat(Math.min(depth, 10))}- ${role}${labelPart}${valPart}${refSuffix}`;
        lines.push(line);
        totalChars += line.length + 1;
        nextDepth = depth + 1;
      }
      for (const childId of node.childIds ?? []) {
        visit(childId, nextDepth);
        if (totalChars >= MAX_SNAPSHOT_CHARS) break;
      }
    };

    if (nodes[0]) visit(nodes[0].nodeId, 0);

    const textEval = await sendCdp<{ result?: { value?: { title: string; text: string } } }>(
      rt.record.chromeTabId,
      "Runtime.evaluate",
      {
        expression: `(() => ({
          title: document.title || "",
          text: (document.body?.innerText || "").slice(0, 16000)
        }))()`,
        returnByValue: true,
      },
    ).catch(() => null);

    const title = textEval?.result?.value?.title ?? rt.record.title ?? "";
    const visibleText = sanitizeDataUrls(textEval?.result?.value?.text ?? "");
    rt.record = { ...rt.record, title };

    const widthInt = Math.max(1, Math.round(viewport.width));
    const heightInt = Math.max(1, Math.round(viewport.height));
    const base: Record<string, unknown> = {
      url: rt.record.url ?? "about:blank",
      title,
      loading: rt.loading,
      visibleText,
      accessibilityTree: lines.join("\n"),
      consoleEntries: rt.consoleEntries.slice(-50),
      networkEntries: rt.networkEntries.slice(-50),
      actionTimeline: rt.recentActions.slice(-20).map((entry, idx) => ({
        id: `act-${idx}-${entry.atMs}`,
        action: entry.text,
        status: "succeeded",
        startedAt: new Date(entry.atMs).toISOString(),
        completedAt: new Date(entry.atMs).toISOString(),
      })),
    };

    if (input.pixelsRequired === false && input.fullScreenshot !== true) {
      return {
        ...base,
        screenshot: { width: widthInt, height: heightInt },
      };
    }

    // Hide HUD and CDP overlay for the exact duration of model screenshots so the model gets clean page pixels.
    await sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
    await this.setHudVisible(rt, false);
    const captured = await Promise.race([
      sendCdp<{ data?: string }>(rt.record.chromeTabId, "Page.captureScreenshot", {
        format: "png",
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
    ]).finally(() => {
      void this.setHudVisible(rt, true);
    });
    if (!captured?.data) {
      throw makeOpError(
        "PreviewAutomationExecutionError",
        "Could not capture screenshot because the browser window is minimized or occluded. Bring the tab to view and retry.",
      );
    }
    const shrunk = await downscaleImageBase64(captured.data, "image/png", MAX_SCREENSHOT_WIDTH);
    return {
      ...base,
      screenshot: {
        mimeType: "image/png",
        data: shrunk.dataBase64,
        width: Math.max(1, Math.round(shrunk.width)),
        height: Math.max(1, Math.round(shrunk.height)),
      },
      ...(input.fullScreenshot === true
        ? {
            fullScreenshot: {
              data: captured.data,
              width: widthInt,
              height: heightInt,
            },
          }
        : {}),
    };
  }

  private translateKeyAndModifiers(
    rawKey: string,
    modifiers?: ReadonlyArray<string>,
  ): {
    key: string;
    modifierMask: number;
    commands?: ReadonlyArray<string>;
  } {
    const isMac = this.platformOs === "mac";
    let mask = 0;
    let hasMeta = false;
    for (const mod of modifiers ?? []) {
      const m = mod === "ControlOrMeta" ? (isMac ? "Meta" : "Control") : mod;
      if (m === "Alt") mask |= 1;
      if (m === "Control") mask |= 2;
      if (m === "Meta") {
        mask |= 4;
        hasMeta = true;
      }
      if (m === "Shift") mask |= 8;
    }
    const commands =
      isMac && hasMeta && MAC_EDIT_COMMANDS[rawKey.toLowerCase()]
        ? [MAC_EDIT_COMMANDS[rawKey.toLowerCase()]!]
        : undefined;
    return { key: rawKey, modifierMask: mask, ...(commands ? { commands } : {}) };
  }

  async executeRequest(input: {
    readonly environmentId: string;
    readonly request: {
      readonly requestId: string;
      readonly threadId: string;
      readonly tabId?: string;
      readonly agentSessionId?: string;
      readonly autoAllowOrigins?: boolean;
      readonly operation: string;
      readonly input: Record<string, unknown>;
      readonly timeoutMs: number;
    };
    readonly threadTitle?: string;
  }): Promise<
    | { readonly ok: true; readonly result: unknown; readonly url?: string }
    | { readonly ok: false; readonly error: { _tag: string; message: string; detail?: unknown } }
  > {
    const { environmentId, request, threadTitle } = input;
    try {
      const op = request.operation;
      if (op === "status") {
        const rt = this.resolveThreadTab(environmentId, request.threadId, request.tabId, false);
        const status = await this.buildStatus(environmentId, request.threadId, rt);
        return {
          ok: true,
          result: status,
          ...(typeof status["url"] === "string" ? { url: status["url"] } : {}),
        };
      }

      if (op === "open") {
        const policy = this.callbacks.getEnvPolicy(environmentId);
        if (policy.paused) {
          throw makeOpError(
            "PreviewAutomationControlInterruptedError",
            "Browser host is paused by the user.",
            "humanControl",
          );
        }
        const reuseExisting = request.input["reuseExistingTab"] !== false;
        let rt = reuseExisting
          ? this.resolveThreadTab(environmentId, request.threadId, request.tabId)
          : null;
        const effectiveAutoAllow = policy.allowAllOrigins && request.autoAllowOrigins === true;
        if (!rt) {
          rt = await this.allocateTab({
            environmentId,
            threadId: request.threadId,
            agentSessionId: request.agentSessionId ?? null,
            incognito: policy.incognito,
            loopbackShared: policy.loopbackShared,
            autoAllowOrigins: effectiveAutoAllow,
            ...(threadTitle ? { threadTitle } : {}),
          });
        }
        rt.autoAllowOrigins = effectiveAutoAllow;
        const url = typeof request.input["url"] === "string" ? request.input["url"] : undefined;
        const result = await this.runOnTab(
          rt,
          async () => {
            if (url) await this.navigateTab(rt!, url);
            return this.buildStatus(environmentId, request.threadId, rt!);
          },
          { skipOriginCheck: Boolean(url) },
        );
        return {
          ok: true,
          result,
          ...(typeof result["url"] === "string" ? { url: result["url"] } : {}),
        };
      }

      const rt = this.resolveThreadTab(environmentId, request.threadId, request.tabId);
      if (!rt) {
        throw makeOpError(
          "PreviewAutomationTabNotFoundError",
          "No owned external browser tab found for this thread. Call preview_open with browserHostId first.",
        );
      }

      const policy = this.callbacks.getEnvPolicy(environmentId);
      if (op === "close") {
        if (policy.paused || rt.record.paused) {
          throw makeOpError(
            "PreviewAutomationControlInterruptedError",
            "Cannot close tab while user has control. Wait for Hand back.",
            "humanControl",
          );
        }
        if (rt.record.handedOverByUser) {
          await this.releaseOwnedTab(rt);
        } else {
          await this.closeOwnedTab(rt);
        }
        return { ok: true, result: {} };
      }

      rt.autoAllowOrigins = policy.allowAllOrigins && request.autoAllowOrigins === true;

      const result = await this.runOnTab(
        rt,
        async () => {
          switch (op) {
            case "navigate": {
              const rawUrl = request.input["url"];
              if (typeof rawUrl !== "string") {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  "External browser tabs require an explicit http(s) url.",
                );
              }
              await this.navigateTab(rt, rawUrl);
              return this.buildStatus(environmentId, request.threadId, rt);
            }

            case "snapshot":
              return this.takeSnapshot(rt, {
                ...(typeof request.input["pixelsRequired"] === "boolean"
                  ? { pixelsRequired: request.input["pixelsRequired"] }
                  : {}),
                ...(typeof request.input["fullScreenshot"] === "boolean"
                  ? { fullScreenshot: request.input["fullScreenshot"] }
                  : {}),
              });

            case "click":
            case "hover": {
              const target = await this.resolveTargetPoint(
                rt,
                request.input as {
                  locator?: string;
                  selector?: string;
                  x?: number;
                  y?: number;
                },
              );
              const viewport = await this.getViewportMetrics(rt);
              const expectedLoader = rt.loaderId;
              const labelShort = target.label ? target.label.slice(0, 36) : undefined;
              const verb = op === "click" ? "Clicking" : "Hovering";
              const statusText = labelShort ? `${verb} "${labelShort}"` : `${verb} target`;
              await this.updateHud(rt, {
                mode: "active",
                status: statusText,
                cursor: {
                  x: target.x,
                  y: target.y,
                  ...(labelShort ? { label: labelShort } : {}),
                },
                ...(target.rect ? { highlight: target.rect } : {}),
              });
              // Let the smooth CSS cursor glide visibly to the target before dispatching the click.
              await new Promise((resolve) => setTimeout(resolve, 230));
              this.callbacks.onPointer({
                environmentId,
                threadId: request.threadId,
                tabId: rt.record.externalTabId,
                phase: "move",
                x: target.x,
                y: target.y,
                viewportWidth: viewport.width,
                viewportHeight: viewport.height,
                ...(target.label ? { targetLabel: target.label } : {}),
              });
              await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: target.x,
                y: target.y,
              });
              if (op === "click") {
                if (rt.loaderId !== expectedLoader) {
                  throw makeOpError(
                    "PreviewAutomationControlInterruptedError",
                    "Page navigated before click could be dispatched. Take a fresh snapshot.",
                  );
                }
                await this.updateHud(rt, {
                  mode: "active",
                  status: statusText,
                  cursor: {
                    x: target.x,
                    y: target.y,
                    ...(labelShort ? { label: labelShort } : {}),
                    click: true,
                  },
                  ...(target.rect ? { highlight: target.rect } : {}),
                });
                this.callbacks.onPointer({
                  environmentId,
                  threadId: request.threadId,
                  tabId: rt.record.externalTabId,
                  phase: "click",
                  x: target.x,
                  y: target.y,
                  viewportWidth: viewport.width,
                  viewportHeight: viewport.height,
                  ...(target.label ? { targetLabel: target.label } : {}),
                });
                const button = (request.input["button"] as string | undefined) ?? "left";
                const clickCount =
                  typeof request.input["clickCount"] === "number" ? request.input["clickCount"] : 1;
                await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: target.x,
                  y: target.y,
                  button,
                  clickCount,
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: target.x,
                  y: target.y,
                  button,
                  clickCount,
                });
                rt.lastOpEndedMs = Date.now();
              }
              return {};
            }

            case "type": {
              const text = String(request.input["text"] ?? "");
              const clear = request.input["clear"] === true;
              if (
                request.input["locator"] ||
                request.input["selector"] ||
                (typeof request.input["x"] === "number" && typeof request.input["y"] === "number")
              ) {
                const target = await this.resolveTargetPoint(
                  rt,
                  request.input as {
                    locator?: string;
                    selector?: string;
                    x?: number;
                    y?: number;
                  },
                );
                const viewport = await this.getViewportMetrics(rt);
                const labelShort = target.label ? target.label.slice(0, 32) : undefined;
                await this.updateHud(rt, {
                  mode: "active",
                  status: labelShort ? `Typing into "${labelShort}"` : "Typing…",
                  cursor: {
                    x: target.x,
                    y: target.y,
                    ...(labelShort ? { label: labelShort } : {}),
                    click: true,
                  },
                  ...(target.rect ? { highlight: target.rect } : {}),
                });
                await new Promise((resolve) => setTimeout(resolve, 200));
                this.callbacks.onPointer({
                  environmentId,
                  threadId: request.threadId,
                  tabId: rt.record.externalTabId,
                  phase: "click",
                  x: target.x,
                  y: target.y,
                  viewportWidth: viewport.width,
                  viewportHeight: viewport.height,
                  ...(target.label ? { targetLabel: target.label } : {}),
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: target.x,
                  y: target.y,
                  button: "left",
                  clickCount: 1,
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: target.x,
                  y: target.y,
                  button: "left",
                  clickCount: 1,
                });
              } else {
                await this.updateHud(rt, { mode: "active", status: "Typing…" });
              }
              if (clear) {
                const selectAll = this.translateKeyAndModifiers("a", ["ControlOrMeta"]);
                await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: "a",
                  code: "KeyA",
                  windowsVirtualKeyCode: 65,
                  nativeVirtualKeyCode: 65,
                  modifiers: selectAll.modifierMask,
                  commands: ["selectAll"],
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: "a",
                  code: "KeyA",
                  windowsVirtualKeyCode: 65,
                  nativeVirtualKeyCode: 65,
                  modifiers: selectAll.modifierMask,
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: "Backspace",
                  code: "Backspace",
                  windowsVirtualKeyCode: 8,
                  nativeVirtualKeyCode: 8,
                });
                await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: "Backspace",
                  code: "Backspace",
                  windowsVirtualKeyCode: 8,
                  nativeVirtualKeyCode: 8,
                });
                // Belt-and-suspenders DOM clear when background-tab key chords don't trigger selectAll.
                await sendCdp(rt.record.chromeTabId, "Runtime.evaluate", {
                  expression: `(() => {
                  const el = document.activeElement;
                  if (!el) return;
                  if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.value) {
                    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
                    if (setter) setter.call(el, "");
                    else el.value = "";
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                  } else if (el.isContentEditable && el.textContent) {
                    el.textContent = "";
                    el.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                })()`,
                  returnByValue: true,
                }).catch(() => {});
              }
              if (text.length > 0) {
                await sendCdp(rt.record.chromeTabId, "Input.insertText", { text });
              }
              return {};
            }

            case "press": {
              const rawKey = String(request.input["key"] ?? "");
              const mods = Array.isArray(request.input["modifiers"])
                ? (request.input["modifiers"] as ReadonlyArray<string>)
                : undefined;
              await this.updateHud(rt, { mode: "active", status: `Pressing ${rawKey}` });
              const translated = this.translateKeyAndModifiers(rawKey, mods);
              await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                type: "keyDown",
                key: translated.key,
                modifiers: translated.modifierMask,
                ...(translated.commands ? { commands: translated.commands } : {}),
              });
              await sendCdp(rt.record.chromeTabId, "Input.dispatchKeyEvent", {
                type: "keyUp",
                key: translated.key,
                modifiers: translated.modifierMask,
              });
              rt.lastOpEndedMs = Date.now();
              return {};
            }

            case "scroll": {
              const deltaX =
                typeof request.input["deltaX"] === "number" ? request.input["deltaX"] : 0;
              const deltaY =
                typeof request.input["deltaY"] === "number" ? request.input["deltaY"] : 0;
              const viewport = await this.getViewportMetrics(rt);
              const pt =
                request.input["locator"] || request.input["selector"]
                  ? await this.resolveTargetPoint(
                      rt,
                      request.input as { locator?: string; selector?: string },
                    )
                  : { x: viewport.width / 2, y: viewport.height / 2 };
              const dir = deltaY > 0 ? "Scrolling down" : deltaY < 0 ? "Scrolling up" : "Scrolling";
              await this.updateHud(rt, {
                mode: "active",
                status: dir,
                clearHighlight: true,
                cursor: { x: pt.x, y: pt.y, label: dir },
              });
              // Capture pre-scroll position so background tabs (where Chromium defers compositor wheel
              // animations) still scroll deterministically before the agent's next snapshot/evaluate.
              const beforeScroll = await sendCdp<{ result?: { value?: { x: number; y: number } } }>(
                rt.record.chromeTabId,
                "Runtime.evaluate",
                {
                  expression: `(() => ({ x: window.scrollX, y: window.scrollY }))()`,
                  returnByValue: true,
                },
              ).catch(() => null);
              await sendCdp(rt.record.chromeTabId, "Input.dispatchMouseEvent", {
                type: "mouseWheel",
                x: pt.x,
                y: pt.y,
                deltaX,
                deltaY,
              });
              await new Promise((r) => setTimeout(r, 60));
              await sendCdp(rt.record.chromeTabId, "Runtime.evaluate", {
                expression: `(() => {
                const bx = ${JSON.stringify(beforeScroll?.result?.value?.x ?? 0)};
                const by = ${JSON.stringify(beforeScroll?.result?.value?.y ?? 0)};
                if (window.scrollX !== bx || window.scrollY !== by) return;
                const dx = ${JSON.stringify(deltaX)};
                const dy = ${JSON.stringify(deltaY)};
                let el = document.elementFromPoint(${JSON.stringify(pt.x)}, ${JSON.stringify(pt.y)});
                while (el && el !== document.documentElement && el !== document.body) {
                  const st = getComputedStyle(el);
                  const canY = dy !== 0 && el.scrollHeight > el.clientHeight && /(auto|scroll|overlay)/.test(st.overflowY);
                  const canX = dx !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll|overlay)/.test(st.overflowX);
                  if (canY || canX) {
                    const prevTop = el.scrollTop;
                    const prevLeft = el.scrollLeft;
                    el.scrollBy({ left: dx, top: dy, behavior: "instant" });
                    if (el.scrollTop !== prevTop || el.scrollLeft !== prevLeft) return;
                  }
                  el = el.parentElement;
                }
                window.scrollBy({ left: dx, top: dy, behavior: "instant" });
              })()`,
                returnByValue: true,
              }).catch(() => {});
              return {};
            }

            case "select": {
              const values = Array.isArray(request.input["values"])
                ? (request.input["values"] as ReadonlyArray<string>)
                : [];
              const target = await this.resolveTargetPoint(
                rt,
                request.input as {
                  locator?: string;
                  selector?: string;
                },
              );
              if (target.backendNodeId === undefined) {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  "select requires a ref locator.",
                );
              }
              const resolved = await sendCdp<{ object?: { objectId?: string } }>(
                rt.record.chromeTabId,
                "DOM.resolveNode",
                { backendNodeId: target.backendNodeId },
              );
              const objectId = resolved.object?.objectId;
              if (!objectId) {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  "Could not resolve <select> element.",
                );
              }
              await this.highlightNodeTemporary(rt, target.backendNodeId);
              const res = await sendCdp<{ result?: { value?: Array<string> } }>(
                rt.record.chromeTabId,
                "Runtime.callFunctionOn",
                {
                  objectId,
                  functionDeclaration: `function(wanted) {
                  if (this.tagName !== "SELECT") throw new Error("Target is not a <select> element");
                  const selected = [];
                  for (const opt of Array.from(this.options)) {
                    const match = wanted.includes(opt.value) || wanted.includes(opt.label) || wanted.includes(opt.text.trim());
                    opt.selected = match;
                    if (match) selected.push(opt.value);
                  }
                  this.dispatchEvent(new Event("input", { bubbles: true }));
                  this.dispatchEvent(new Event("change", { bubbles: true }));
                  return selected;
                }`,
                  arguments: [{ value: values }],
                  returnByValue: true,
                },
              );
              return { selected: res.result?.value ?? [] };
            }

            case "evaluate": {
              await this.updateHud(rt, { mode: "active", status: "Inspecting page…" });
              const expression = String(request.input["expression"] ?? "");
              const evalRes = await sendCdp<{
                result?: { value?: unknown };
                exceptionDetails?: { text?: string };
              }>(rt.record.chromeTabId, "Runtime.evaluate", {
                expression,
                awaitPromise: true,
                returnByValue: true,
              });
              if (evalRes.exceptionDetails) {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  evalRes.exceptionDetails.text ?? "JavaScript evaluation threw an exception.",
                );
              }
              const serialized = JSON.stringify(evalRes.result?.value ?? null) ?? "null";
              if (serialized.length > 64_000) {
                throw makeOpError(
                  "PreviewAutomationResultTooLargeError",
                  "Evaluation result exceeded 64 KB limit.",
                  { maximumBytes: 64_000 },
                );
              }
              return evalRes.result?.value ?? null;
            }

            case "waitFor": {
              const deadline = Date.now() + Math.min(request.timeoutMs, 30_000);
              const text =
                typeof request.input["text"] === "string" ? request.input["text"] : undefined;
              const selector =
                typeof request.input["selector"] === "string"
                  ? request.input["selector"]
                  : undefined;
              const urlPattern =
                typeof request.input["url"] === "string" ? request.input["url"] : undefined;
              while (Date.now() < deadline) {
                const check = await sendCdp<{ result?: { value?: boolean } }>(
                  rt.record.chromeTabId,
                  "Runtime.evaluate",
                  {
                    expression: `(() => {
                    const textOk = ${JSON.stringify(text ?? null)} === null || (document.body?.innerText || "").includes(${JSON.stringify(text ?? "")});
                    const selOk = ${JSON.stringify(selector ?? null)} === null || document.querySelector(${JSON.stringify(selector ?? "")}) !== null;
                    const urlOk = ${JSON.stringify(urlPattern ?? null)} === null || location.href.includes(${JSON.stringify(urlPattern ?? "")});
                    return textOk && selOk && urlOk;
                  })()`,
                    returnByValue: true,
                  },
                ).catch(() => ({ result: { value: false } }));
                if (check.result?.value === true) return {};
                await new Promise((r) => setTimeout(r, 150));
              }
              throw makeOpError("PreviewAutomationTimeoutError", "waitFor condition timed out.", {
                timeoutMs: request.timeoutMs,
              });
            }

            case "setColorScheme": {
              const scheme = String(request.input["colorScheme"] ?? "system");
              await sendCdp(rt.record.chromeTabId, "Emulation.setEmulatedMedia", {
                features:
                  scheme === "system" ? [] : [{ name: "prefers-color-scheme", value: scheme }],
              });
              return { colorScheme: scheme };
            }

            case "dialog": {
              const accept = request.input["accept"] !== false;
              const promptText =
                typeof request.input["promptText"] === "string"
                  ? request.input["promptText"]
                  : undefined;
              await sendCdp(rt.record.chromeTabId, "Page.handleJavaScriptDialog", {
                accept,
                ...(promptText !== undefined ? { promptText } : {}),
              });
              rt.pendingDialog = null;
              this.callbacks.onStateChanged(rt.record.environmentId);
              return { handled: true, accept };
            }

            case "handoff": {
              const reason =
                typeof request.input["reason"] === "string" &&
                request.input["reason"].trim().length > 0
                  ? request.input["reason"].trim().slice(0, 400)
                  : "Complete the step in your browser; the agent will resume automatically once signed in.";
              const initialState = await this.inspectAuthFormState(rt);
              rt.record = {
                ...rt.record,
                paused: true,
                handoffReason: reason,
                lastAction: `Needs you: ${reason.slice(0, 48)}`,
              };
              rt.generation++;
              rt.refs.clear();
              await sendCdp(rt.record.chromeTabId, "Overlay.hideHighlight").catch(() => {});
              await this.updateHud(rt, {
                mode: "paused",
                status: "Agent needs you",
                clearHighlight: true,
              });
              await this.syncTabGroupVisual(rt);
              await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
              await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
              await this.persistOwnedTabs();
              this.callbacks.onStateChanged(rt.record.environmentId);

              // Wait briefly for window focus to settle, then focus/click the credential input so
              // macOS Touch ID / iCloud Passwords / 1Password / Chrome autofill prompts automatically.
              await new Promise((r) => setTimeout(r, 150));
              if (rt.attached && rt.record.paused) {
                await this.focusCredentialFieldForAutofill(rt).catch(() => {});
              }

              const waitBudgetMs = Math.max(15_000, request.timeoutMs - 5_000);
              const outcome = await new Promise<
                "user-hand-back" | "auto-login-detected" | "cancelled" | "timeout"
              >((resolve) => {
                let settled = false;
                let lastStepUrl = initialState.url;
                let lastHadPassword = initialState.hasPasswordField;
                let lastHadOtp = initialState.hasOtpField;
                let clearSinceMs: number | null = null;
                let polling = false;

                const finish = (
                  value: "user-hand-back" | "auto-login-detected" | "cancelled" | "timeout",
                ) => {
                  if (settled) return;
                  settled = true;
                  clearInterval(pollTimer);
                  clearTimeout(timeoutTimer);
                  if (rt.handoffWaiter?.resolve === finish) {
                    rt.handoffWaiter = null;
                  }
                  resolve(value);
                };

                if (rt.handoffWaiter) {
                  rt.handoffWaiter.resolve("cancelled");
                }
                rt.handoffWaiter = { resolve: finish };

                const timeoutTimer = setTimeout(() => finish("timeout"), waitBudgetMs);
                const pollTimer = setInterval(() => {
                  if (settled || polling) return;
                  if (!rt.record.paused) {
                    finish("user-hand-back");
                    return;
                  }
                  if (!rt.attached || rt.loading) {
                    clearSinceMs = null;
                    return;
                  }
                  polling = true;
                  void this.inspectAuthFormState(rt)
                    .then(async (cur) => {
                      if (settled || !rt.record.paused) return;
                      // Multi-step sign-in (username -> password -> 2FA/OTP): re-trigger autofill on new step.
                      const enteredNewAuthStep =
                        cur.hasCredentialForm &&
                        (cur.url !== lastStepUrl ||
                          (cur.hasPasswordField && !lastHadPassword) ||
                          (cur.hasOtpField && !lastHadOtp));
                      if (enteredNewAuthStep) {
                        lastStepUrl = cur.url;
                        lastHadPassword = cur.hasPasswordField;
                        lastHadOtp = cur.hasOtpField;
                        clearSinceMs = null;
                        await this.focusCredentialFieldForAutofill(rt).catch(() => {});
                        return;
                      }
                      const leftAuthStep =
                        !cur.hasPasswordField &&
                        !cur.hasOtpField &&
                        !cur.isAuthUrl &&
                        (cur.url !== initialState.url ||
                          (initialState.hasCredentialForm && !cur.hasCredentialForm));
                      if (leftAuthStep) {
                        clearSinceMs ??= Date.now();
                        if (Date.now() - clearSinceMs >= 1_200) {
                          finish("auto-login-detected");
                        }
                      } else {
                        clearSinceMs = null;
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      polling = false;
                    });
                }, 600);
              });

              if (outcome === "cancelled") {
                throw makeOpError(
                  "PreviewAutomationControlInterruptedError",
                  "Tab was closed or taken back during handoff.",
                  "humanControl",
                );
              }
              if (outcome === "auto-login-detected") {
                const postLoginOrigin = parseNavigableOrigin(
                  (rt.attached ? (await this.inspectAuthFormState(rt)).url : rt.record.url) ?? "",
                )?.origin;
                rt.record = {
                  ...rt.record,
                  paused: false,
                  handoffReason: null,
                  lastAction: "Signed in, resuming",
                  ...(postLoginOrigin && !rt.record.allowedOrigins.includes(postLoginOrigin)
                    ? { allowedOrigins: [...rt.record.allowedOrigins, postLoginOrigin] }
                    : {}),
                };
                rt.generation++;
                rt.refs.clear();
                if (rt.attached) {
                  await this.updateHud(rt, { mode: "active", status: "Signed in, resuming…" });
                }
                await this.syncTabGroupVisual(rt);
                await this.persistOwnedTabs();
                this.callbacks.onStateChanged(rt.record.environmentId);
              }
              const resumed = outcome === "user-hand-back" || outcome === "auto-login-detected";
              const finalState =
                resumed && rt.attached ? await this.inspectAuthFormState(rt) : null;
              return {
                handedOff: true,
                resumed,
                resumedBy: outcome,
                tabId: rt.record.externalTabId,
                url: finalState?.url ?? rt.record.url,
                title: finalState?.title ?? rt.record.title,
                reason,
              };
            }

            default:
              throw makeOpError(
                "PreviewAutomationUnsupportedClientError",
                `Operation '${op}' is not supported by the external Chromium extension host.`,
              );
          }
        },
        { skipOriginCheck: op === "navigate" || op === "dialog" || op === "handoff" },
      );

      return {
        ok: true,
        result,
        ...(rt.record.url ? { url: rt.record.url } : {}),
      };
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "_tag" in error &&
        "message" in error &&
        typeof error._tag === "string" &&
        typeof error.message === "string"
      ) {
        return { ok: false, error: error as { _tag: string; message: string; detail?: unknown } };
      }
      return {
        ok: false,
        error: makeOpError(
          "PreviewAutomationExecutionError",
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }
}
