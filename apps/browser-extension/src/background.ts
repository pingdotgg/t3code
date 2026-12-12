import {
  detectPlatformOs,
  EnvironmentSessionExpiredError,
  loadEnvironments,
  loadSettings,
  mintExternalBrowserWsUrl,
  pairEnvironment,
  parsePairingInput,
  saveEnvironments,
  saveSettings,
  selectReachableRoute,
} from "./auth.ts";
import {
  buildPreviewAnnotationPayload,
  cropPngBase64ToDataUrl,
  launchInPageAnnotator,
  type ExtensionAnnotationDraft,
} from "./annotator.ts";
import type { EngineCallbacks } from "./browserTabEngine.ts";
import { CdpEngine } from "./cdpEngine.ts";
import { DomEngine } from "./domEngine.ts";
import {
  getConnectSnapshot,
  mintConnectEnvironmentSession,
  saveConnectProfileHint,
  signOutConnect,
  startConnectSignIn,
  syncConnectEnvironments,
} from "./connect.ts";
import { checkHardBlockedUrl } from "./security.ts";
import {
  PROTOCOL_VERSION,
  SUPPORTED_OPERATIONS,
  type EnvironmentConnectionStatus,
  type ExtensionSettings,
  type PairedEnvironment,
  type PopupSnapshot,
  type SyncedThreadSummary,
  type SyncedThreadTab,
} from "./types.ts";

const HEARTBEAT_MS = 10_000;
const WATCHDOG_ALARM = "t3-browser-host-watchdog";

interface EnvRuntime {
  env: PairedEnvironment;
  ws: WebSocket | null;
  connectPromise: Promise<void> | null;
  state: "connected" | "connecting" | "disconnected" | "error";
  lastError?: string;
  retryDelayMs: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  lastActivityMs: number;
  syncedThreads: ReadonlyArray<SyncedThreadSummary>;
}

let settings: ExtensionSettings | null = null;
let platformOs = "unknown";
let initPromise: Promise<void> | null = null;
const envRuntimes = new Map<string, EnvRuntime>();

const hasCdpDebugger =
  typeof (
    chrome as {
      debugger?: { attach?: unknown; onEvent?: { addListener?: unknown } };
    }
  ).debugger?.attach === "function" &&
  typeof (
    chrome as {
      debugger?: { onEvent?: { addListener?: unknown } };
    }
  ).debugger?.onEvent?.addListener === "function";

const detectCrossBrowserName = async (): Promise<string | null> => {
  const browserApi = (
    globalThis as {
      browser?: { runtime?: { getBrowserInfo?: () => Promise<{ name?: string }> } };
    }
  ).browser;
  if (typeof browserApi?.runtime?.getBrowserInfo === "function") {
    try {
      const info = await browserApi.runtime.getBrowserInfo();
      const name = info?.name?.trim();
      if (name) {
        if (/zen/i.test(name)) return "Zen";
        if (/firefox/i.test(name)) return "Firefox";
        return name;
      }
    } catch {
      // fall through to UA detection
    }
  }
  const ua = navigator.userAgent;
  if (/\bZen\//i.test(ua)) return "Zen";
  if (/\bFirefox\//i.test(ua) || /\bFxiOS\//i.test(ua)) return "Firefox";
  if (/\bSafari\//i.test(ua) && !/\b(Chrome|Chromium|CriOS|Edg|OPR|Vivaldi)\//i.test(ua)) {
    return "Safari";
  }
  return null;
};

const loadNormalizedSettings = async (): Promise<ExtensionSettings> => {
  const loaded = await loadSettings();
  const detected = await detectCrossBrowserName();
  if (!detected || loaded.browserName === detected) return loaded;
  const shouldRewriteLabel = /^(Chromium|Chrome)\b/.test(loaded.deviceLabel);
  return saveSettings({
    browserName: detected,
    ...(shouldRewriteLabel
      ? { deviceLabel: loaded.deviceLabel.replace(/^(Chromium|Chrome)\b/, detected) }
      : {}),
  });
};

const isExtensionPageUrl = (url?: string): boolean =>
  typeof url === "string" &&
  (url.startsWith("chrome-extension://") ||
    url.startsWith("moz-extension://") ||
    url.startsWith("safari-web-extension://"));

const getBlockedOrigins = (): ReadonlySet<string> => {
  const origins = new Set<string>(["https://app.t3.codes"]);
  for (const rt of envRuntimes.values()) {
    for (const route of rt.env.routes) {
      try {
        origins.add(new URL(route).origin);
      } catch {
        // ignore invalid saved route
      }
    }
  }
  return origins;
};

const sendJson = (ws: WebSocket | null, payload: unknown): void => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // socket closing
  }
};

const updateBadge = (): void => {
  const totalTabs = engine.listTabs().length;
  const pendingCount = engine.listPendingApprovals().length;
  const anyConnected = Array.from(envRuntimes.values()).some((rt) => rt.state === "connected");
  if (pendingCount > 0) {
    void chrome.action.setBadgeText({ text: `!${pendingCount}` });
    void chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else if (settings?.paused) {
    void chrome.action.setBadgeText({ text: "II" });
    void chrome.action.setBadgeBackgroundColor({ color: "#71717a" });
  } else if (totalTabs > 0) {
    void chrome.action.setBadgeText({ text: String(totalTabs) });
    void chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  } else if (anyConnected) {
    void chrome.action.setBadgeText({ text: "ON" });
    void chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    void chrome.action.setBadgeText({ text: "" });
  }
};

const pushStateToEnvironment = (environmentId: string): void => {
  const rt = envRuntimes.get(environmentId);
  if (!rt?.ws || rt.ws.readyState !== WebSocket.OPEN) return;
  const tabs = engine.listTabs(environmentId).map((tab) => ({
    tabId: tab.externalTabId,
    threadId: tab.threadId,
    url: tab.url,
    title: tab.title,
    origin: tab.origin,
    active: tab.visible,
    visible: tab.visible,
    paused: tab.paused,
    ...(tab.incognito ? { incognito: true } : {}),
    ...(tab.handoffReason ? { handoffReason: tab.handoffReason } : {}),
  }));
  const pendingApprovals = engine.listPendingApprovals(environmentId).map((approval) => ({
    approvalId: approval.approvalId,
    threadId: approval.threadId,
    tabId: approval.externalTabId,
    origin: approval.origin,
    url: approval.url,
    requestedAt: approval.requestedAt,
  }));
  sendJson(rt.ws, {
    type: "state",
    paused: settings?.paused ?? false,
    incognito: settings?.incognito ?? false,
    tabs,
    pendingApprovals,
  });
  updateBadge();
};

const engineCallbacks: EngineCallbacks = {
  getBlockedOrigins,
  getEnvPolicy: (environmentId) => {
    const rt = envRuntimes.get(environmentId);
    return {
      envLabel: rt?.env.label ?? "T3 Code",
      loopbackShared: rt?.env.loopbackShared ?? false,
      allowedOrigins: new Set(rt?.env.allowedOrigins ?? []),
      allowAllOrigins: rt?.env.allowAllOrigins !== false,
      paused: settings?.paused ?? false,
      incognito: settings?.incognito ?? false,
    };
  },
  addAlwaysAllowedOrigin: async (environmentId, origin) => {
    const rt = envRuntimes.get(environmentId);
    if (!rt || rt.env.allowedOrigins.includes(origin)) return;
    const updated: PairedEnvironment = {
      ...rt.env,
      allowedOrigins: [...rt.env.allowedOrigins, origin],
    };
    rt.env = updated;
    const all = await loadEnvironments();
    await saveEnvironments(
      all.map((item) => (item.environmentId === environmentId ? updated : item)),
    );
  },
  onStateChanged: (environmentId) => {
    pushStateToEnvironment(environmentId);
  },
  onPointer: (payload) => {
    const rt = envRuntimes.get(payload.environmentId);
    sendJson(rt?.ws ?? null, {
      type: "pointer",
      threadId: payload.threadId,
      tabId: payload.tabId,
      phase: payload.phase,
      x: payload.x,
      y: payload.y,
      viewportWidth: payload.viewportWidth,
      viewportHeight: payload.viewportHeight,
      ...(payload.targetLabel ? { targetLabel: payload.targetLabel } : {}),
    });
  },
  onFrame: (payload) => {
    const rt = envRuntimes.get(payload.environmentId);
    sendJson(rt?.ws ?? null, {
      type: "frame",
      threadId: payload.threadId,
      tabId: payload.tabId,
      dataBase64: payload.dataBase64,
      width: payload.width,
      height: payload.height,
      viewportWidth: payload.viewportWidth,
      viewportHeight: payload.viewportHeight,
      ...(payload.stale === undefined ? {} : { stale: payload.stale }),
    });
  },
  onAnnotation: (payload) => {
    const rt = envRuntimes.get(payload.environmentId);
    sendJson(rt?.ws ?? null, {
      type: "annotation",
      threadId: payload.threadId,
      tabId: payload.tabId,
      annotation: payload.annotation,
      submission: payload.submission,
    });
  },
  onProfilePausedByUser: () => {
    void saveSettings({ paused: true }).then((next) => {
      settings = next;
      for (const envId of envRuntimes.keys()) pushStateToEnvironment(envId);
    });
  },
};

const engine: CdpEngine | DomEngine = hasCdpDebugger
  ? new CdpEngine(engineCallbacks)
  : new DomEngine(engineCallbacks);

const cleanupSocket = (rt: EnvRuntime): void => {
  engine.cancelPendingApprovals(rt.env.environmentId);
  if (rt.heartbeatTimer) {
    clearInterval(rt.heartbeatTimer);
    rt.heartbeatTimer = null;
  }
  if (rt.ws) {
    const socket = rt.ws;
    rt.ws = null;
    try {
      socket.close();
    } catch {
      // ignore
    }
  }
};

const scheduleReconnect = (rt: EnvRuntime): void => {
  if (!rt.env.enabled || rt.retryTimer) return;
  const jitter = Math.round(rt.retryDelayMs * (0.8 + Math.random() * 0.4));
  rt.retryDelayMs = Math.min(rt.retryDelayMs * 2, 30_000);
  rt.retryTimer = setTimeout(() => {
    rt.retryTimer = null;
    void connectEnvironment(rt);
  }, jitter);
};

const persistEnvPatch = async (
  environmentId: string,
  patch: Partial<PairedEnvironment>,
): Promise<void> => {
  const all = await loadEnvironments();
  await saveEnvironments(
    all.map((item) => (item.environmentId === environmentId ? { ...item, ...patch } : item)),
  );
};

const connectEnvironment = async (rt: EnvRuntime): Promise<void> => {
  if (!rt.env.enabled || rt.env.needsRepair) return;
  if (rt.connectPromise) return rt.connectPromise;
  if (rt.ws && (rt.ws.readyState === WebSocket.OPEN || rt.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const run = (async () => {
    if (rt.retryTimer) {
      clearTimeout(rt.retryTimer);
      rt.retryTimer = null;
    }
    cleanupSocket(rt);
    rt.state = "connecting";
    delete rt.lastError;
    updateBadge();

    try {
      const currentSettings = settings ?? (settings = await loadNormalizedSettings());
      if (
        rt.env.source === "connect" &&
        (!rt.env.accessToken || Date.now() > rt.env.expiresAtMs - 10 * 60_000)
      ) {
        rt.env = await mintConnectEnvironmentSession(
          rt.env.environmentId,
          currentSettings,
          rt.env.label,
        );
      }
      const verified = await selectReachableRoute(rt.env);
      const { wsUrl, env: freshEnv } = await mintExternalBrowserWsUrl(rt.env, verified.route);
      rt.env = {
        ...freshEnv,
        activeRoute: verified.route,
        ...(rt.env.allowAllOrigins !== undefined
          ? { allowAllOrigins: rt.env.allowAllOrigins }
          : {}),
        enabled: rt.env.enabled,
      };

      const ws = new WebSocket(wsUrl);
      rt.ws = ws;
      rt.lastActivityMs = Date.now();

      ws.onopen = () => {
        if (rt.ws !== ws) return;
        rt.state = "connected";
        rt.retryDelayMs = 1_500;
        delete rt.lastError;
        sendJson(ws, {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          clientId: currentSettings.clientId,
          label: currentSettings.deviceLabel,
          browserName: currentSettings.browserName,
          os: platformOs,
          loopbackShared: rt.env.loopbackShared,
          incognito: currentSettings.incognito,
          supportedOperations: [...SUPPORTED_OPERATIONS],
        });
        pushStateToEnvironment(rt.env.environmentId);
        rt.heartbeatTimer = setInterval(() => {
          if (rt.ws !== ws) return;
          if (Date.now() - rt.lastActivityMs > 25_000) {
            cleanupSocket(rt);
            rt.state = "disconnected";
            scheduleReconnect(rt);
            return;
          }
          sendJson(ws, { type: "ping" });
        }, HEARTBEAT_MS);
      };

      ws.onmessage = (event) => {
        if (rt.ws !== ws) return;
        rt.lastActivityMs = Date.now();
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg["type"] === "ping") {
          sendJson(ws, { type: "pong" });
          return;
        }
        if (msg["type"] === "pong" || msg["type"] === "welcome") {
          if (msg["type"] === "welcome") {
            pushStateToEnvironment(rt.env.environmentId);
          }
          return;
        }
        if (msg["type"] === "request" && typeof msg["request"] === "object" && msg["request"]) {
          const req = msg["request"] as {
            requestId: string;
            threadId: string;
            tabId?: string;
            agentSessionId?: string;
            autoAllowOrigins?: boolean;
            operation: string;
            input: Record<string, unknown>;
            timeoutMs: number;
          };
          const threadTitle =
            typeof msg["threadTitle"] === "string" ? msg["threadTitle"] : undefined;
          void engine
            .executeRequest({
              environmentId: rt.env.environmentId,
              request: req,
              ...(threadTitle ? { threadTitle } : {}),
            })
            .then((outcome) => {
              if (rt.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
              if (outcome.ok) {
                sendJson(ws, {
                  type: "response",
                  requestId: req.requestId,
                  ok: true,
                  result: outcome.result,
                  ...(outcome.url ? { url: outcome.url } : {}),
                });
              } else {
                sendJson(ws, {
                  type: "response",
                  requestId: req.requestId,
                  ok: false,
                  error: outcome.error,
                });
              }
            })
            .catch((error) => {
              if (rt.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
              sendJson(ws, {
                type: "response",
                requestId: req.requestId,
                ok: false,
                error: {
                  _tag: "PreviewAutomationExecutionError",
                  message: error instanceof Error ? error.message : String(error),
                },
              });
            });
          return;
        }
        if (msg["type"] === "control") {
          const action = msg["action"] as "take-control" | "resume" | "stop" | "show-window";
          void engine.handleControl({
            environmentId: rt.env.environmentId,
            action,
            ...(typeof msg["threadId"] === "string" ? { threadId: msg["threadId"] } : {}),
            ...(typeof msg["tabId"] === "string" ? { tabId: msg["tabId"] } : {}),
          });
          return;
        }
        if (msg["type"] === "originDecision") {
          const approvalId = String(msg["approvalId"] ?? "");
          const decision = msg["decision"] as "allow-thread" | "allow-always" | "deny";
          void engine.resolveOriginApproval(approvalId, decision, rt.env.environmentId);
          return;
        }
        if (msg["type"] === "screencast") {
          const tabId = String(msg["tabId"] ?? "");
          const enabled = msg["enabled"] === true;
          const leaseMs = typeof msg["leaseMs"] === "number" ? msg["leaseMs"] : undefined;
          void engine.setScreencast({
            environmentId: rt.env.environmentId,
            tabId,
            enabled,
            ...(leaseMs !== undefined ? { leaseMs } : {}),
          });
          return;
        }
        if (msg["type"] === "turnEnded" && typeof msg["threadId"] === "string") {
          engine.handleTurnEnded(rt.env.environmentId, msg["threadId"]);
          return;
        }
        if (msg["type"] === "syncState") {
          const currentClientId = settings?.clientId;
          const incomingThreads = Array.isArray(msg["threads"])
            ? (msg["threads"] as Array<Record<string, unknown>>).flatMap((entry) => {
                const threadId = typeof entry["threadId"] === "string" ? entry["threadId"] : "";
                const sourceClientId =
                  typeof entry["sourceClientId"] === "string" ? entry["sourceClientId"] : "";
                const sourceLabel =
                  typeof entry["sourceLabel"] === "string" ? entry["sourceLabel"] : "Other browser";
                const updatedAt = typeof entry["updatedAt"] === "string" ? entry["updatedAt"] : "";
                const rawTabs = Array.isArray(entry["tabs"])
                  ? (entry["tabs"] as Array<Record<string, unknown>>)
                  : [];
                if (!threadId || !sourceClientId || sourceClientId === currentClientId) return [];
                const tabs: Array<SyncedThreadTab> = rawTabs.flatMap((t) => {
                  if (typeof t["url"] !== "string" || !t["url"]) return [];
                  return [
                    {
                      url: t["url"],
                      title: typeof t["title"] === "string" ? t["title"] : null,
                      origin: typeof t["origin"] === "string" ? t["origin"] : null,
                      active: t["active"] === true,
                      ...(typeof t["scrollX"] === "number" ? { scrollX: t["scrollX"] } : {}),
                      ...(typeof t["scrollY"] === "number" ? { scrollY: t["scrollY"] } : {}),
                    },
                  ];
                });
                if (tabs.length === 0) return [];
                return [
                  {
                    environmentId: rt.env.environmentId,
                    environmentLabel: rt.env.label,
                    threadId,
                    sourceClientId,
                    sourceLabel,
                    updatedAt,
                    tabs,
                  } satisfies SyncedThreadSummary,
                ];
              })
            : [];
          rt.syncedThreads = incomingThreads;
          return;
        }
        if (
          msg["type"] === "syncRestore" &&
          typeof msg["threadId"] === "string" &&
          Array.isArray(msg["tabs"])
        ) {
          const restoreThreadId = msg["threadId"];
          const rawTabs = msg["tabs"] as Array<Record<string, unknown>>;
          void restoreSyncedTabs(
            rt,
            restoreThreadId,
            rawTabs.flatMap((t) =>
              typeof t["url"] === "string" && t["url"]
                ? [
                    {
                      url: t["url"],
                      title: typeof t["title"] === "string" ? t["title"] : null,
                      origin: typeof t["origin"] === "string" ? t["origin"] : null,
                      active: t["active"] === true,
                      ...(typeof t["scrollX"] === "number" ? { scrollX: t["scrollX"] } : {}),
                      ...(typeof t["scrollY"] === "number" ? { scrollY: t["scrollY"] } : {}),
                    },
                  ]
                : [],
            ),
          );
        }
      };

      ws.onclose = (event) => {
        if (rt.ws !== ws) return;
        cleanupSocket(rt);
        if (event.code === 4401) {
          rt.state = "error";
          rt.lastError = "Session revoked on server. Pair again.";
          rt.env = { ...rt.env, enabled: false, needsRepair: true };
          void persistEnvPatch(rt.env.environmentId, { enabled: false, needsRepair: true });
        } else {
          rt.state = "disconnected";
          scheduleReconnect(rt);
        }
        updateBadge();
      };

      ws.onerror = () => {
        // onclose handles cleanup & backoff
      };
    } catch (error) {
      rt.state = "error";
      rt.lastError = error instanceof Error ? error.message : String(error);
      if (error instanceof EnvironmentSessionExpiredError) {
        rt.env = { ...rt.env, enabled: false, needsRepair: true };
        void persistEnvPatch(rt.env.environmentId, { enabled: false, needsRepair: true });
      } else {
        scheduleReconnect(rt);
      }
      updateBadge();
    }
  })();
  rt.connectPromise = run;
  try {
    await run;
  } finally {
    if (rt.connectPromise === run) rt.connectPromise = null;
  }
};

const syncEnvironments = async (): Promise<void> => {
  settings = await loadNormalizedSettings();
  platformOs = await detectPlatformOs();
  const envs = await loadEnvironments();
  const validIds = new Set(envs.map((env) => env.environmentId));
  for (const [envId, rt] of envRuntimes) {
    if (!validIds.has(envId)) {
      cleanupSocket(rt);
      if (rt.retryTimer) clearTimeout(rt.retryTimer);
      envRuntimes.delete(envId);
    }
  }
  for (const env of envs) {
    const existing = envRuntimes.get(env.environmentId);
    if (existing) {
      existing.env = env;
      if (!env.enabled) {
        cleanupSocket(existing);
        existing.state = "disconnected";
      } else if (!existing.ws || existing.ws.readyState !== WebSocket.OPEN) {
        void connectEnvironment(existing);
      }
    } else {
      const rt: EnvRuntime = {
        env,
        ws: null,
        connectPromise: null,
        state: "disconnected",
        retryDelayMs: 1_500,
        retryTimer: null,
        heartbeatTimer: null,
        lastActivityMs: Date.now(),
        syncedThreads: [],
      };
      envRuntimes.set(env.environmentId, rt);
      if (env.enabled && !env.needsRepair) void connectEnvironment(rt);
    }
  }
  updateBadge();
};

const probeAllConnections = (): void => {
  for (const rt of envRuntimes.values()) {
    if (!rt.env.enabled || rt.env.needsRepair) continue;
    if (!rt.ws || rt.ws.readyState !== WebSocket.OPEN) {
      void connectEnvironment(rt);
    } else {
      sendJson(rt.ws, { type: "ping" });
    }
  }
};

const restoreSyncedTabs = async (
  rt: EnvRuntime,
  threadId: string,
  tabs: ReadonlyArray<SyncedThreadTab>,
): Promise<void> => {
  const existingForThread = engine
    .listTabs(rt.env.environmentId)
    .filter((tab) => tab.threadId === threadId);
  if (existingForThread.length > 0 || tabs.length === 0) return;
  const activeTab = tabs.find((tab) => tab.active) ?? tabs[0]!;
  const toOpen = [activeTab, ...tabs.filter((tab) => tab !== activeTab)].slice(0, 3);
  for (let i = 0; i < toOpen.length; i += 1) {
    const tab = toOpen[i]!;
    const blocked = checkHardBlockedUrl(tab.url, {
      blockedOrigins: getBlockedOrigins(),
      loopbackShared: rt.env.loopbackShared,
    });
    if (blocked) continue;
    const outcome = await engine.executeRequest({
      environmentId: rt.env.environmentId,
      request: {
        requestId: `sync-restore-${Date.now().toString(36)}-${i}`,
        threadId,
        autoAllowOrigins: false,
        operation: "open",
        input: { url: tab.url, open: i === 0, reuseExistingTab: false },
        timeoutMs: 15_000,
      },
    });
    if (outcome.ok && ((tab.scrollX ?? 0) > 0 || (tab.scrollY ?? 0) > 0)) {
      const openedTabId =
        typeof outcome.result === "object" &&
        outcome.result !== null &&
        "tabId" in outcome.result &&
        typeof (outcome.result as { tabId?: unknown }).tabId === "string"
          ? (outcome.result as { tabId: string }).tabId
          : undefined;
      if (openedTabId) {
        await engine
          .executeRequest({
            environmentId: rt.env.environmentId,
            request: {
              requestId: `sync-scroll-${Date.now().toString(36)}-${i}`,
              threadId,
              tabId: openedTabId,
              autoAllowOrigins: false,
              operation: "scroll",
              input: { deltaX: tab.scrollX ?? 0, deltaY: tab.scrollY ?? 0 },
              timeoutMs: 5_000,
            },
          })
          .catch(() => {});
      }
    }
  }
  pushStateToEnvironment(rt.env.environmentId);
};

const buildPopupSnapshot = async (): Promise<PopupSnapshot> => {
  const currentSettings = settings ?? (settings = await loadNormalizedSettings());
  const localTabs = engine.listTabs();
  const localThreadIds = new Set(localTabs.map((tab) => `${tab.environmentId}:${tab.threadId}`));
  const syncedThreads: Array<SyncedThreadSummary> = [];
  for (const rt of envRuntimes.values()) {
    if (rt.state !== "connected") continue;
    for (const entry of rt.syncedThreads) {
      if (localThreadIds.has(`${entry.environmentId}:${entry.threadId}`)) continue;
      syncedThreads.push(entry);
    }
  }
  const environments: Array<EnvironmentConnectionStatus> = Array.from(envRuntimes.values()).map(
    (rt) => ({
      environmentId: rt.env.environmentId,
      label: rt.env.label,
      activeRoute: rt.env.activeRoute,
      loopbackShared: rt.env.loopbackShared,
      enabled: rt.env.enabled,
      allowAllOrigins: rt.env.allowAllOrigins !== false,
      needsRepair: rt.env.needsRepair === true,
      state: rt.state,
      ...(rt.lastError ? { lastError: rt.lastError } : {}),
      ...(rt.env.source ? { source: rt.env.source } : {}),
    }),
  );
  return {
    settings: currentSettings,
    environments,
    tabs: localTabs,
    syncedThreads,
    pendingApprovals: engine.listPendingApprovals(),
    connect: await getConnectSnapshot(),
  };
};

const queryActiveBrowserTab = async (explicitTabId?: number): Promise<chrome.tabs.Tab | null> => {
  if (typeof explicitTabId === "number") {
    return chrome.tabs.get(explicitTabId).catch(() => null);
  }
  const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const focusedTab = focused.find((t) => t.id !== undefined && !isExtensionPageUrl(t.url));
  if (focusedTab) return focusedTab;
  const normal = await chrome.tabs.query({ active: true, windowType: "normal" });
  return normal.find((t) => t.id !== undefined && !isExtensionPageUrl(t.url)) ?? focused[0] ?? null;
};

// Register all WebExtension listeners synchronously at the top level of the MV3 background script.
if (engine instanceof CdpEngine) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    engine.handleDebuggerEvent(source, method, (params ?? {}) as Record<string, unknown>);
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    engine.handleDebuggerDetach(source, reason);
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  runtimeAnnotatorNonces.delete(tabId);
  engine.handleChromeTabRemoved(tabId);
});

chrome.tabs.onCreated.addListener((tab) => {
  engine.handleChromeTabCreated(tab);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  engine.handleChromeTabActivated(tabId, windowId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  engine.handleChromeTabUpdated(tabId, changeInfo);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM) probeAllConnections();
});

chrome.idle?.onStateChanged?.addListener((newState) => {
  if (newState === "active") probeAllConnections();
});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  void init();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  void init();
});

const runtimeAnnotatorNonces = new Map<
  number,
  { readonly nonce: string; readonly expiresAtMs: number }
>();

const hasValidAnnotatorNonce = (
  chromeTabId: number | undefined,
  rawNonce: unknown,
  consume: boolean,
): boolean => {
  if (typeof chromeTabId !== "number" || typeof rawNonce !== "string" || rawNonce.length === 0) {
    return false;
  }
  const direct = runtimeAnnotatorNonces.get(chromeTabId);
  if (direct && direct.nonce === rawNonce && Date.now() <= direct.expiresAtMs) {
    if (consume) runtimeAnnotatorNonces.delete(chromeTabId);
    return true;
  }
  return engine instanceof DomEngine && engine.verifyAnnotatorNonce(chromeTabId, rawNonce, consume);
};

chrome.runtime.onMessage.addListener((message: Record<string, unknown>, sender, sendResponse) => {
  const senderInfo = sender as { id?: string; tab?: { id?: number } } | undefined;
  if (senderInfo?.id && senderInfo.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized sender." });
    return false;
  }
  const isFromContentTab = senderInfo?.tab !== undefined;
  void (async () => {
    try {
      const msgType = message["type"];
      if (
        isFromContentTab &&
        msgType !== "hudAction" &&
        msgType !== "submitAnnotation" &&
        msgType !== "cancelAnnotation"
      ) {
        sendResponse({ ok: false, error: "Privileged extension actions require the popup." });
        return;
      }
      switch (msgType) {
        case "cancelAnnotation": {
          hasValidAnnotatorNonce(senderInfo?.tab?.id, message["nonce"], true);
          sendResponse({ ok: true });
          return;
        }
        case "hudAction": {
          const senderTabId = senderInfo?.tab?.id;
          if (typeof senderTabId === "number" && engine instanceof DomEngine) {
            await engine.handleHudAction(senderTabId, {
              action: message["action"],
              nonce: message["nonce"],
            });
          }
          sendResponse({ ok: true });
          return;
        }
        case "getSnapshot":
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        case "pair": {
          const currentSettings = settings ?? (settings = await loadNormalizedSettings());
          const bundle = parsePairingInput(
            String(message["raw"] ?? ""),
            typeof message["fallbackUrl"] === "string" ? message["fallbackUrl"] : undefined,
          );
          const paired = await pairEnvironment(
            {
              ...bundle,
              ...(typeof message["loopbackShared"] === "boolean"
                ? { loopbackShared: message["loopbackShared"] }
                : {}),
            },
            currentSettings,
          );
          await syncEnvironments();
          sendResponse({
            ok: true,
            environmentId: paired.environmentId,
            snapshot: await buildPopupSnapshot(),
          });
          return;
        }
        case "pairBundle": {
          const currentSettings = settings ?? (settings = await loadNormalizedSettings());
          const bundleInput = message["bundle"] as {
            routes?: Array<string>;
            token?: string;
            environmentId?: string;
            expectedEnvironmentId?: string;
            label?: string;
            loopbackShared?: boolean;
          };
          if (!bundleInput || !Array.isArray(bundleInput.routes) || !bundleInput.token) {
            throw new Error("Incomplete pairing bundle.");
          }
          const expectedEnvironmentId =
            bundleInput.expectedEnvironmentId ?? bundleInput.environmentId;
          const paired = await pairEnvironment(
            {
              routes: bundleInput.routes,
              token: bundleInput.token,
              ...(expectedEnvironmentId ? { expectedEnvironmentId } : {}),
              ...(bundleInput.label ? { label: bundleInput.label } : {}),
              ...(typeof bundleInput.loopbackShared === "boolean"
                ? { loopbackShared: bundleInput.loopbackShared }
                : {}),
            },
            currentSettings,
          );
          await syncEnvironments();
          sendResponse({
            ok: true,
            environmentId: paired.environmentId,
            snapshot: await buildPopupSnapshot(),
          });
          return;
        }
        case "unpair": {
          const envId = String(message["environmentId"] ?? "");
          const remaining = (await loadEnvironments()).filter((env) => env.environmentId !== envId);
          await saveEnvironments(remaining);
          await syncEnvironments();
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "toggleEnv": {
          const envId = String(message["environmentId"] ?? "");
          const enabled = message["enabled"] === true;
          const all = await loadEnvironments();
          await saveEnvironments(
            all.map((env) =>
              env.environmentId === envId
                ? { ...env, enabled, ...(enabled ? { needsRepair: false } : {}) }
                : env,
            ),
          );
          await syncEnvironments();
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "setEnvFullAccess": {
          const envId = String(message["environmentId"] ?? "");
          const allowAllOrigins = message["allowAllOrigins"] === true;
          const all = await loadEnvironments();
          await saveEnvironments(
            all.map((env) => (env.environmentId === envId ? { ...env, allowAllOrigins } : env)),
          );
          const rt = envRuntimes.get(envId);
          if (rt) rt.env = { ...rt.env, allowAllOrigins };
          await engine.syncEnvFullAccess(envId, allowAllOrigins);
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "setConnectProfileHint": {
          await saveConnectProfileHint({
            ...(typeof message["avatarUrl"] === "string"
              ? { avatarUrl: message["avatarUrl"] }
              : {}),
            ...(typeof message["initials"] === "string" ? { initials: message["initials"] } : {}),
          });
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "updateSettings": {
          settings = await saveSettings({
            ...(typeof message["deviceLabel"] === "string"
              ? { deviceLabel: message["deviceLabel"].trim() }
              : {}),
            ...(typeof message["incognito"] === "boolean"
              ? { incognito: message["incognito"] }
              : {}),
            ...(typeof message["paused"] === "boolean" ? { paused: message["paused"] } : {}),
          });
          for (const envId of envRuntimes.keys()) pushStateToEnvironment(envId);
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "resolveApproval": {
          await engine.resolveOriginApproval(
            String(message["approvalId"] ?? ""),
            message["decision"] as "allow-thread" | "allow-always" | "deny",
          );
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "control": {
          await engine.handleControl({
            environmentId: String(message["environmentId"] ?? ""),
            action: message["action"] as "take-control" | "resume" | "stop" | "show-window",
            ...(typeof message["tabId"] === "string" ? { tabId: message["tabId"] } : {}),
          });
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "stopAll": {
          await engine.stopAll();
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "continueSyncedThread": {
          const envId = String(message["environmentId"] ?? "");
          const threadId = String(message["threadId"] ?? "");
          const rt = envRuntimes.get(envId);
          if (!rt || rt.state !== "connected") {
            throw new Error("Environment is not connected.");
          }
          const synced = rt.syncedThreads.find((entry) => entry.threadId === threadId);
          if (!synced || synced.tabs.length === 0) {
            throw new Error("Synced session is no longer available.");
          }
          await restoreSyncedTabs(rt, threadId, synced.tabs);
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "getActiveTabInfo": {
          const tab = await queryActiveBrowserTab(
            typeof message["chromeTabId"] === "number" ? message["chromeTabId"] : undefined,
          );
          if (!tab?.id) {
            sendResponse({ ok: true, activeTab: null });
            return;
          }
          const ownedTab = engine.getTabByChromeId(tab.id);
          const url = tab.url ?? "";
          const connectedEnv = Array.from(envRuntimes.values()).find(
            (rt) => rt.state === "connected",
          );
          const blockedReason =
            url && connectedEnv
              ? checkHardBlockedUrl(url, {
                  blockedOrigins: getBlockedOrigins(),
                  loopbackShared: connectedEnv.env.loopbackShared,
                })
              : url
                ? checkHardBlockedUrl(url, {
                    blockedOrigins: getBlockedOrigins(),
                    loopbackShared: true,
                  })
                : "No URL";
          sendResponse({
            ok: true,
            activeTab: {
              chromeTabId: tab.id,
              title: tab.title ?? "",
              url,
              ownedTab,
              canHandOver: Boolean(connectedEnv && !ownedTab && url && blockedReason === null),
              ...(blockedReason ? { blockedReason } : {}),
            },
          });
          return;
        }
        case "handOverActiveTab": {
          const requestedEnvId =
            typeof message["environmentId"] === "string" ? message["environmentId"] : undefined;
          const targetRt =
            (requestedEnvId ? envRuntimes.get(requestedEnvId) : undefined) ??
            Array.from(envRuntimes.values()).find((rt) => rt.state === "connected");
          if (!targetRt) {
            throw new Error("Connect an environment first.");
          }
          const tab = await queryActiveBrowserTab(
            typeof message["chromeTabId"] === "number" ? message["chromeTabId"] : undefined,
          );
          if (!tab?.id) {
            throw new Error("No active browser tab found.");
          }
          const handed = await engine.handOverActiveTab({
            environmentId: targetRt.env.environmentId,
            chromeTab: tab,
          });
          if (targetRt.ws && targetRt.ws.readyState === WebSocket.OPEN) {
            targetRt.ws.send(
              JSON.stringify({
                type: "handover",
                tabId: handed.externalTabId,
                url: handed.url,
                ...(handed.title ? { title: handed.title } : {}),
              }),
            );
          }
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "startAnnotation": {
          const requestedEnvId =
            typeof message["environmentId"] === "string" ? message["environmentId"] : undefined;
          const targetRt =
            (requestedEnvId ? envRuntimes.get(requestedEnvId) : undefined) ??
            Array.from(envRuntimes.values()).find((rt) => rt.state === "connected");
          if (!targetRt) {
            throw new Error("Connect an environment first.");
          }
          const tab = await queryActiveBrowserTab(
            typeof message["chromeTabId"] === "number" ? message["chromeTabId"] : undefined,
          );
          if (!tab?.id) {
            throw new Error("No active browser tab found.");
          }
          const startedOwned = await engine.startAnnotationByChromeTabId(tab.id);
          if (!startedOwned) {
            const nonce = crypto.randomUUID();
            runtimeAnnotatorNonces.set(tab.id, { nonce, expiresAtMs: Date.now() + 10 * 60_000 });
            await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              ...(hasCdpDebugger ? { world: "ISOLATED" as const } : {}),
              args: [
                {
                  mode: "runtime" as const,
                  nonce,
                  environmentId: targetRt.env.environmentId,
                  threadId: null,
                  tabId: null,
                },
              ],
              func: launchInPageAnnotator,
            });
          }
          sendResponse({ ok: true });
          return;
        }
        case "submitAnnotation": {
          if (
            isFromContentTab &&
            !hasValidAnnotatorNonce(senderInfo?.tab?.id, message["nonce"], false)
          ) {
            sendResponse({ ok: false, error: "Annotation session expired. Reopen Annotate." });
            return;
          }
          const envId =
            typeof message["environmentId"] === "string" ? message["environmentId"] : undefined;
          const targetRt =
            (envId ? envRuntimes.get(envId) : undefined) ??
            Array.from(envRuntimes.values()).find((rt) => rt.state === "connected");
          const rawDrafts = Array.isArray(message["drafts"])
            ? (message["drafts"] as ReadonlyArray<ExtensionAnnotationDraft>)
            : message["draft"]
              ? [message["draft"] as ExtensionAnnotationDraft]
              : [];
          if (!targetRt || rawDrafts.length === 0) {
            sendResponse({ ok: false, error: "No connected environment for annotation." });
            return;
          }
          const senderTab = (sender as { tab?: { id?: number; windowId?: number } } | undefined)
            ?.tab;
          if (typeof senderTab?.id === "number" && engine instanceof DomEngine) {
            await engine.setHudVisibleByChromeTabId(senderTab.id, false);
          }
          let rawDataUrl: string | null = null;
          try {
            rawDataUrl =
              typeof chrome.tabs.captureVisibleTab === "function"
                ? await chrome.tabs
                    .captureVisibleTab(senderTab?.windowId, { format: "png" })
                    .catch(() => null)
                : null;
          } finally {
            if (typeof senderTab?.id === "number" && engine instanceof DomEngine) {
              await engine.setHudVisibleByChromeTabId(senderTab.id, true);
            }
          }
          for (const draft of rawDrafts) {
            const screenshot = rawDataUrl ? await cropPngBase64ToDataUrl(rawDataUrl, draft) : null;
            const annotation = buildPreviewAnnotationPayload(draft, screenshot);
            sendJson(targetRt.ws, {
              type: "annotation",
              threadId: typeof message["threadId"] === "string" ? message["threadId"] : null,
              tabId: typeof message["tabId"] === "string" ? message["tabId"] : null,
              annotation,
              submission: draft.submission,
            });
          }
          if (isFromContentTab) {
            hasValidAnnotatorNonce(senderInfo?.tab?.id, message["nonce"], true);
          }
          sendResponse({ ok: true });
          return;
        }
        case "connectSignIn": {
          const currentSettings = settings ?? (settings = await loadNormalizedSettings());
          const outcome = await startConnectSignIn(currentSettings, syncEnvironments);
          sendResponse({
            ok: true,
            openedHostedApp: outcome.openedHostedApp,
            snapshot: await buildPopupSnapshot(),
          });
          return;
        }
        case "connectSync": {
          const currentSettings = settings ?? (settings = await loadNormalizedSettings());
          await syncConnectEnvironments(currentSettings, syncEnvironments);
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        case "connectSignOut": {
          await signOutConnect();
          await syncEnvironments();
          sendResponse({ ok: true, snapshot: await buildPopupSnapshot() });
          return;
        }
        default:
          sendResponse({ ok: false, error: "Unknown popup command." });
      }
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
  return true;
});

const init = (): Promise<void> => {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 }).catch(() => {});
    await engine.restoreFromSession();
    await syncEnvironments();
  })().finally(() => {
    initPromise = null;
  });
  return initPromise;
};

void init();
