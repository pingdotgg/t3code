import type { buildPreviewAnnotationPayload } from "./annotator.ts";
import { isOriginAllowedByLists, makeOpError, SHARED_HANDOVER_THREAD_ID } from "./engineShared.ts";
import type { HudHistoryEntry, HudUpdate } from "./hud.ts";
import type { OwnedTabRecord, PendingOriginApprovalRecord } from "./types.ts";

interface ExternalPointerPayload {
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

interface ExternalFramePayload {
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

export interface EngineCallbacks {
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

export interface EngineRequest {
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
}
export type EngineResponse =
  | { readonly ok: true; readonly result: unknown; readonly url?: string }
  | { readonly ok: false; readonly error: { _tag: string; message: string; detail?: unknown } };

const OWNED_TABS_SESSION_KEY = "t3_owned_tabs_v1";
const storage = () => chrome.storage.session ?? chrome.storage.local;

export interface EngineTab {
  record: OwnedTabRecord;
  loading: boolean;
  generation: number;
  assignedGroupId: number | null;
  suppressGroupDetachUntilMs: number;
  autoAllowOrigins: boolean;
  hudNonce: string;
  recentActions: HudHistoryEntry[];
  handoffWaiter: {
    readonly resolve: (outcome: "user-hand-back" | "auto-login-detected" | "cancelled") => void;
  } | null;
}

interface PendingApproval<T> {
  readonly tab: T;
  readonly record: PendingOriginApprovalRecord;
  readonly waiters: Array<(allowed: boolean) => void>;
  readonly timer: ReturnType<typeof setTimeout>;
  resolving: boolean;
}

// Tab ownership, grouping and the visible action history are independent of the browser driver.
export abstract class BrowserTabEngine<T extends EngineTab> {
  protected readonly callbacks: EngineCallbacks;
  protected readonly tabsByExternalId = new Map<string, T>();
  protected readonly tabsByChromeId = new Map<number, T>();
  private readonly approvals = new Map<string, PendingApproval<T>>();
  protected readonly activeTabByWindow = new Map<number, { current: number; previous?: number }>();
  protected platformOs = "linux";
  protected readonly refNamespace = crypto.randomUUID().slice(0, 6);
  protected snapshotCounter = 0;

  constructor(callbacks: EngineCallbacks) {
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

  protected abstract createRuntime(record: OwnedTabRecord): T;
  protected abstract refreshPage(rt: T): Promise<{
    viewport: { width: number; height: number };
    dialog?: { type: string; message: string; defaultValue: string };
  }>;

  protected async buildStatus(environmentId: string, threadId: string, rt: T | null) {
    const threadTabs = Array.from(this.tabsByExternalId.values()).filter(
      (item) => item.record.environmentId === environmentId && item.record.threadId === threadId,
    );
    const page = rt ? await this.refreshPage(rt) : undefined;
    return {
      available: true,
      visible: rt?.record.visible ?? false,
      tabId: rt?.record.externalTabId ?? null,
      url: rt?.record.url ?? null,
      title: rt?.record.title ?? null,
      loading: rt?.loading ?? false,
      ...page,
      ...(rt
        ? {
            control: {
              owner: rt.record.paused ? "human" : "agent",
              ownedByCaller: !rt.record.paused,
              generation: rt.generation,
            },
          }
        : {}),
      tabs: threadTabs.map(({ record }) => ({
        tabId: record.externalTabId,
        url: record.url,
        owner: record.paused ? "human" : "agent",
        ownedByCaller: !record.paused,
        visible: record.visible,
      })),
    };
  }

  protected registerTab(rt: T) {
    this.tabsByExternalId.set(rt.record.externalTabId, rt);
    this.tabsByChromeId.set(rt.record.chromeTabId, rt);
  }

  // A delayed close must not remove a replacement with the same browser tab id.
  protected forgetTab(rt: T) {
    if (this.tabsByExternalId.get(rt.record.externalTabId) === rt) {
      this.tabsByExternalId.delete(rt.record.externalTabId);
    }
    if (this.tabsByChromeId.get(rt.record.chromeTabId) === rt) {
      this.tabsByChromeId.delete(rt.record.chromeTabId);
    }
  }

  getTabByChromeId(chromeTabId: number): OwnedTabRecord | null {
    return this.tabsByChromeId.get(chromeTabId)?.record ?? null;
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
    for (const { record } of this.approvals.values()) {
      if (environmentId && record.environmentId !== environmentId) continue;
      out.push(record);
    }
    return out;
  }

  protected isOriginAllowed(rt: T, origin: string): boolean {
    const policy = this.callbacks.getEnvPolicy(rt.record.environmentId);
    return isOriginAllowedByLists(
      origin,
      rt.autoAllowOrigins,
      rt.record.allowedOrigins,
      policy.allowedOrigins,
    );
  }

  // Concurrent requests from the same tab share one prompt and one deadline.
  protected requestOriginApproval(tab: T, origin: string, url: string): Promise<boolean> {
    return new Promise((resolve) => {
      for (const pending of this.approvals.values()) {
        if (pending.tab === tab && pending.record.origin === origin) {
          pending.waiters.push(resolve);
          return;
        }
      }
      const { environmentId, threadId, externalTabId, chromeTabId } = tab.record;
      const approvalId = `apr:${crypto.randomUUID().slice(0, 10)}`;
      const record = {
        approvalId,
        environmentId,
        threadId,
        externalTabId,
        chromeTabId,
        origin,
        url,
        requestedAt: new Date().toISOString(),
      };
      const timer = setTimeout(() => {
        this.finishApproval(approvalId, false);
        this.callbacks.onStateChanged(environmentId);
      }, 60_000);
      this.approvals.set(approvalId, { tab, record, waiters: [resolve], timer, resolving: false });
      this.callbacks.onStateChanged(environmentId);
    });
  }

  private finishApproval(approvalId: string, allowed: boolean): void {
    const pending = this.approvals.get(approvalId);
    if (!pending) return;
    this.approvals.delete(approvalId);
    clearTimeout(pending.timer);
    for (const resolve of pending.waiters) resolve(allowed);
  }

  protected cancelTabRequests(tab: T): void {
    for (const [id, pending] of this.approvals) {
      if (pending.tab === tab) this.finishApproval(id, false);
    }
    tab.handoffWaiter?.resolve("cancelled");
    tab.handoffWaiter = null;
  }

  cancelPendingApprovals(environmentId: string): void {
    const count = this.approvals.size;
    for (const [id, { record }] of this.approvals) {
      if (record.environmentId === environmentId) this.finishApproval(id, false);
    }
    if (count !== this.approvals.size) this.callbacks.onStateChanged(environmentId);
  }

  async resolveOriginApproval(
    approvalId: string,
    decision: "allow-thread" | "allow-always" | "deny",
    environmentId?: string,
  ): Promise<void> {
    const pending = this.approvals.get(approvalId);
    if (!pending || pending.resolving) return;
    const { record, tab } = pending;
    if (environmentId !== undefined && record.environmentId !== environmentId) return;
    pending.resolving = true;
    let allowed = false;
    try {
      if (decision !== "allow-thread" && decision !== "allow-always") return;
      if (decision === "allow-always") {
        await this.callbacks.addAlwaysAllowedOrigin(record.environmentId, record.origin);
      }
      // A close, timeout or disconnect may have retired this prompt while the policy was saved.
      if (
        this.approvals.get(approvalId) !== pending ||
        this.tabsByChromeId.get(record.chromeTabId) !== tab
      ) {
        return;
      }
      if (!tab.record.allowedOrigins.includes(record.origin)) {
        tab.record = {
          ...tab.record,
          allowedOrigins: [...tab.record.allowedOrigins, record.origin],
        };
        await this.persistOwnedTabs();
      }
      allowed = true;
    } finally {
      this.finishApproval(approvalId, allowed);
      this.callbacks.onStateChanged(record.environmentId);
    }
  }

  async restoreFromSession(): Promise<void> {
    const stored = (await storage().get(OWNED_TABS_SESSION_KEY))[OWNED_TABS_SESSION_KEY] as
      | ReadonlyArray<OwnedTabRecord>
      | undefined;
    if (!Array.isArray(stored)) return;
    for (const record of stored) {
      const exists = await chrome.tabs.get(record.chromeTabId).catch(() => null);
      if (!exists) continue;
      const refreshed: OwnedTabRecord = {
        ...record,
        url: exists.url ?? record.url,
        title: exists.title ?? record.title,
      };
      this.registerTab(this.createRuntime(refreshed));
    }
    await this.persistOwnedTabs();
  }

  protected async persistOwnedTabs(): Promise<void> {
    const records = this.listTabs();
    await storage()
      .set({ [OWNED_TABS_SESSION_KEY]: records })
      .catch(() => {});
  }

  protected resolveThreadTab(
    environmentId: string,
    threadId: string,
    tabId?: string,
    claimHandover = true,
  ): T | null {
    let candidate: T | undefined;
    if (tabId) {
      candidate = this.tabsByExternalId.get(tabId);
      if (!candidate || candidate.record.environmentId !== environmentId) return null;
      if (candidate.record.threadId !== SHARED_HANDOVER_THREAD_ID) {
        return candidate.record.threadId === threadId ? candidate : null;
      }
    } else {
      const owned: T[] = [];
      for (const rt of this.tabsByExternalId.values()) {
        if (rt.record.environmentId !== environmentId) continue;
        if (rt.record.threadId === threadId) owned.push(rt);
        if (rt.record.threadId === SHARED_HANDOVER_THREAD_ID && !rt.record.paused) candidate ??= rt;
      }
      if (owned.length > 1) {
        throw makeOpError(
          "PreviewAutomationExecutionError",
          `This thread owns ${owned.length} external browser tabs (${owned.map((rt) => rt.record.externalTabId).join(", ")}). Pass tabId explicitly.`,
        );
      }
      if (owned[0]) return owned[0];
    }
    // Status can see a shared tab, but only an action can claim it for this thread.
    if (!candidate) return null;
    if (claimHandover) {
      candidate.record = { ...candidate.record, threadId };
      void this.persistOwnedTabs();
      this.callbacks.onStateChanged(environmentId);
    }
    return candidate;
  }

  protected hudUpdate(rt: T, update: HudUpdate): HudUpdate {
    const { status } = update;
    if (status) {
      rt.record = { ...rt.record, lastAction: status };
      const entry = { text: status, atMs: Date.now() };
      if (rt.recentActions[0]?.text === status) rt.recentActions[0] = entry;
      else {
        rt.recentActions.unshift(entry);
        if (rt.recentActions.length > 6) rt.recentActions.length = 6;
      }
    }
    return {
      ...update,
      meta: {
        envLabel: this.callbacks.getEnvPolicy(rt.record.environmentId).envLabel,
        autoAllowOrigins: rt.autoAllowOrigins,
        handedOverByUser: rt.record.handedOverByUser === true,
        handoffReason: rt.record.handoffReason ?? null,
        nonce: rt.hudNonce,
        history: rt.recentActions,
      },
    };
  }

  private async findExistingGroupId(
    windowId: number,
    paused: boolean,
    excludeTab: T,
  ): Promise<number | undefined> {
    for (const rt of this.tabsByExternalId.values()) {
      if (rt === excludeTab || rt.record.windowId !== windowId || rt.record.paused !== paused) {
        continue;
      }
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

  protected async syncTabGroupVisual(rt: T): Promise<void> {
    if (typeof chrome.tabs.group !== "function") return;
    // Chrome delivers tabs.onUpdated(groupId=-1) asynchronously when moving tabs between groups.
    rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    try {
      const paused = rt.record.paused;
      const existingGroupId = await this.findExistingGroupId(rt.record.windowId, paused, rt);
      const groupId = await chrome.tabs.group({
        tabIds: [rt.record.chromeTabId],
        ...(existingGroupId === undefined ? {} : { groupId: existingGroupId }),
      });
      rt.assignedGroupId = typeof groupId === "number" && groupId >= 0 ? groupId : null;
      if (typeof chrome.tabGroups?.update === "function") {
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
}
