import { decodePairingHash, type ParsedPairingBundle } from "./auth.ts";
import { isLoopbackHost, isTrustedPairingSource } from "./security.ts";
import type { OwnedTabRecord, PopupSnapshot } from "./types.ts";

interface DetectedBridgeEnv {
  readonly environmentId: string;
  readonly label: string;
  readonly routes: ReadonlyArray<string>;
  readonly loopbackShared: boolean;
  readonly isPrimary: boolean;
}

interface ActiveTabDiscovery {
  readonly tabId: number;
  readonly hashBundle: ParsedPairingBundle | null;
  readonly bridgeEnvs: ReadonlyArray<DetectedBridgeEnv>;
}

interface ActiveTabInfo {
  readonly chromeTabId: number;
  readonly title: string;
  readonly url: string;
  readonly ownedTab: OwnedTabRecord | null;
  readonly canHandOver: boolean;
  readonly blockedReason?: string;
}

const send = <T = { ok: boolean; snapshot?: PopupSnapshot; error?: string }>(
  payload: Record<string, unknown>,
): Promise<T> =>
  new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      void chrome.runtime.lastError;
      resolve(
        (response ?? { ok: false, error: "No response from extension service worker." }) as T,
      );
    });
  });

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const createCloseIcon = (): SVGSVGElement => {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "10");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute("d", "M3 3l6 6M9 3l-6 6");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  svg.appendChild(path);
  return svg;
};

const renderActionSubtitle = (node: HTMLElement, raw: string): void => {
  node.textContent = "";
  const m = raw.match(/^([A-Za-z]+(?:\s+(?:into|to|on))?)\s+["“](.+)["”]$/);
  if (m) {
    const verb = document.createElement("span");
    verb.className = "row-sub-verb";
    verb.textContent = `${m[1]} `;
    const target = document.createElement("span");
    target.className = "row-sub-target";
    target.textContent = m[2]!;
    node.append(verb, target);
  } else {
    node.textContent = raw;
  }
};

const formatHost = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
};

let latestSnapshot: PopupSnapshot | null = null;
let activeDiscovery: ActiveTabDiscovery | null = null;
let activeTabInfo: ActiveTabInfo | null = null;
let manualOpen = false;
let profileMenuOpen = false;
let busyKey: string | null = null;
let selectedHandoverEnvId: string | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

const showGlobalFeedback = (text: string | null, kind: "ok" | "err" | "muted" = "muted"): void => {
  const node = el("global-feedback");
  if (!text) {
    node.textContent = "";
    node.className = "feedback feedback-global hidden";
    return;
  }
  node.textContent = text;
  node.className =
    kind === "err"
      ? "feedback feedback-global feedback-err"
      : kind === "ok"
        ? "feedback feedback-global feedback-ok"
        : "feedback feedback-global";
};

const discoverActiveTab = async (): Promise<ActiveTabDiscovery | null> => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return null;
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: () => {
        const origin = typeof window.location?.origin === "string" ? window.location.origin : "";
        const hash = typeof window.location?.hash === "string" ? window.location.hash : "";
        const bridge = (
          window as {
            __T3_BROWSER_HOST_BRIDGE__?: {
              version?: number;
              listEnvironments?: () => ReadonlyArray<DetectedBridgeEnv>;
            };
          }
        ).__T3_BROWSER_HOST_BRIDGE__;
        const bridgeEnvs =
          bridge?.version === 1 && typeof bridge.listEnvironments === "function"
            ? bridge.listEnvironments()
            : [];
        const clerk = (
          window as {
            Clerk?: {
              user?: {
                imageUrl?: unknown;
                firstName?: unknown;
                lastName?: unknown;
                fullName?: unknown;
              } | null;
            };
          }
        ).Clerk;
        const clerkAvatar =
          typeof clerk?.user?.imageUrl === "string" &&
          /^https:\/\/[^\s]+$/i.test(clerk.user.imageUrl)
            ? clerk.user.imageUrl
            : undefined;
        const clerkName =
          typeof clerk?.user?.fullName === "string" && clerk.user.fullName.trim().length > 0
            ? clerk.user.fullName.trim()
            : [clerk?.user?.firstName, clerk?.user?.lastName]
                .filter(
                  (part): part is string => typeof part === "string" && part.trim().length > 0,
                )
                .join(" ")
                .trim();
        return { origin, hash, bridgeEnvs, clerkAvatar, clerkName };
      },
    });
    const payload = results[0]?.result as
      | {
          origin?: string;
          hash?: string;
          bridgeEnvs?: ReadonlyArray<DetectedBridgeEnv>;
          clerkAvatar?: string;
          clerkName?: string;
        }
      | undefined;
    if (!payload) return null;
    const tabOriginUrl = payload.origin || tab.url;
    const rawHashBundle = payload.hash ? decodePairingHash(payload.hash) : null;
    // Only trust a pairing hash or bridge when the active tab is app.t3.codes or one of the bundle's own routes.
    const hashBundle =
      rawHashBundle && isTrustedPairingSource(tabOriginUrl, rawHashBundle.routes)
        ? rawHashBundle
        : null;
    const bridgeEnvs = (Array.isArray(payload.bridgeEnvs) ? payload.bridgeEnvs : []).filter(
      (env) => Array.isArray(env.routes) && isTrustedPairingSource(tabOriginUrl, env.routes),
    );
    const isTrustedT3Tab =
      hashBundle !== null ||
      bridgeEnvs.length > 0 ||
      (typeof tabOriginUrl === "string" &&
        /^https:\/\/(app|accounts)\.t3\.codes(?:\/|$)/i.test(tabOriginUrl));
    if (isTrustedT3Tab && (payload.clerkAvatar || payload.clerkName)) {
      const nameParts = (payload.clerkName ?? "")
        .split(/\s+/)
        .filter((part) => part.length > 0 && !part.includes("@"));
      const initials =
        nameParts.length >= 2
          ? `${nameParts[0]![0] ?? ""}${nameParts[nameParts.length - 1]![0] ?? ""}`.toUpperCase()
          : nameParts.length === 1
            ? nameParts[0]!.slice(0, 2).toUpperCase()
            : undefined;
      void send({
        type: "setConnectProfileHint",
        ...(payload.clerkAvatar ? { avatarUrl: payload.clerkAvatar } : {}),
        ...(initials ? { initials } : {}),
      }).then((hintRes) => {
        if (hintRes.ok && hintRes.snapshot && latestSnapshot) {
          render(hintRes.snapshot);
        }
      });
    }
    if (!hashBundle && bridgeEnvs.length === 0) return null;
    return { tabId: tab.id, hashBundle, bridgeEnvs };
  } catch {
    return null;
  }
};

const fetchActiveTabInfo = async (): Promise<ActiveTabInfo | null> => {
  const res = await send<{ ok: boolean; activeTab?: ActiveTabInfo | null }>({
    type: "getActiveTabInfo",
  });
  return res.ok ? (res.activeTab ?? null) : null;
};

const clearHashOnTab = async (tabId: number): Promise<void> => {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        if (window.location.hash.includes("t3-browser-pair=")) {
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}`,
          );
        }
      },
    });
  } catch {
    // ignore
  }
};

const mintBundleOnTab = async (
  tabId: number,
  environmentId: string,
): Promise<{
  routes: ReadonlyArray<string>;
  token: string;
  environmentId: string;
  label: string;
  loopbackShared: boolean;
}> => {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [environmentId],
    func: async (envId: string) => {
      const bridge = (
        window as {
          __T3_BROWSER_HOST_BRIDGE__?: {
            mintPairingBundle?: (id: string) => Promise<unknown>;
          };
        }
      ).__T3_BROWSER_HOST_BRIDGE__;
      if (!bridge?.mintPairingBundle) {
        throw new Error("T3 Code bridge unavailable. Refresh the tab and try again.");
      }
      return await bridge.mintPairingBundle(envId);
    },
  });
  const bundle = results[0]?.result as
    | {
        routes: ReadonlyArray<string>;
        token: string;
        environmentId: string;
        label: string;
        loopbackShared: boolean;
      }
    | undefined;
  if (!bundle?.token || !Array.isArray(bundle.routes)) {
    throw new Error("Could not create pairing credential from this tab.");
  }
  return bundle;
};

const renderActiveTabBar = (snapshot: PopupSnapshot): void => {
  const section = el("active-tab-section");
  const card = el("active-tab-card");
  card.textContent = "";

  const connectedEnvs = snapshot.environments.filter((env) => env.state === "connected");
  if (!activeTabInfo || connectedEnvs.length === 0) {
    section.classList.add("hidden");
    return;
  }

  // Case 1: Active tab is already owned by an agent (agent-created or user-handed).
  if (activeTabInfo.ownedTab) {
    const tab = activeTabInfo.ownedTab;
    const envLabel =
      snapshot.environments.find((e) => e.environmentId === tab.environmentId)?.label ?? "agent";
    const row = document.createElement("div");
    row.className = "row";

    const left = document.createElement("div");
    left.className = "row-left";
    const dot = document.createElement("span");
    const effectivePaused = tab.paused || snapshot.settings.paused;
    const isDone = !effectivePaused && tab.lastAction === "Agent done";
    dot.className = `dot ${effectivePaused ? "dot-human" : isDone ? "dot-connected" : "dot-agent"}`;
    const info = document.createElement("div");
    info.className = "row-info";
    const title = document.createElement("div");
    title.className = "row-title";
    title.textContent = tab.paused ? "You have control" : `Shared with ${envLabel}`;
    const sub = document.createElement("div");
    sub.className = "row-sub";
    if (effectivePaused) {
      sub.textContent = tab.paused ? "Paused · Yours" : "Paused";
    } else if (tab.lastAction) {
      renderActionSubtitle(sub, tab.lastAction);
    } else {
      sub.textContent = tab.title || formatHost(tab.url ?? "");
    }
    info.append(title, sub);
    left.append(dot, info);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    const annotateBtn = document.createElement("button");
    annotateBtn.type = "button";
    annotateBtn.className = "btn btn-xs btn-ghost";
    annotateBtn.textContent = "Annotate";
    annotateBtn.addEventListener("click", async () => {
      await send({
        type: "startAnnotation",
        environmentId: tab.environmentId,
        chromeTabId: tab.chromeTabId,
      });
      window.close();
    });

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = tab.paused ? "btn btn-xs btn-primary" : "btn btn-xs btn-ghost";
    toggleBtn.textContent = tab.paused ? "Hand back" : "Control";
    toggleBtn.addEventListener("click", async () => {
      const res = await send({
        type: "control",
        environmentId: tab.environmentId,
        tabId: tab.externalTabId,
        action: tab.paused ? "resume" : "take-control",
      });
      activeTabInfo = await fetchActiveTabInfo();
      if (res.snapshot) render(res.snapshot);
    });

    const releaseBtn = document.createElement("button");
    releaseBtn.type = "button";
    releaseBtn.className = "icon-btn icon-btn-danger";
    const releaseLabel = tab.handedOverByUser ? "Take back tab" : "Close agent tab";
    releaseBtn.title = releaseLabel;
    releaseBtn.setAttribute("aria-label", releaseLabel);
    releaseBtn.appendChild(createCloseIcon());
    releaseBtn.addEventListener("click", async () => {
      const res = await send({
        type: "control",
        environmentId: tab.environmentId,
        tabId: tab.externalTabId,
        action: "stop",
      });
      activeTabInfo = await fetchActiveTabInfo();
      if (res.snapshot) render(res.snapshot);
    });

    actions.append(annotateBtn, toggleBtn, releaseBtn);
    row.append(left, actions);
    card.appendChild(row);
    section.classList.remove("hidden");
    return;
  }

  // Case 2: Active tab is a normal user tab that can be handed over to an agent.
  if (activeTabInfo.canHandOver) {
    const row = document.createElement("div");
    row.className = "row";

    const left = document.createElement("div");
    left.className = "row-left";
    const info = document.createElement("div");
    info.className = "row-info";
    const title = document.createElement("div");
    title.className = "row-title";
    title.textContent = activeTabInfo.title || formatHost(activeTabInfo.url);
    const sub = document.createElement("div");
    sub.className = "row-sub";
    sub.textContent = formatHost(activeTabInfo.url);
    info.append(title, sub);
    left.appendChild(info);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    if (connectedEnvs.length > 1) {
      const select = document.createElement("select");
      for (const env of connectedEnvs) {
        const opt = document.createElement("option");
        opt.value = env.environmentId;
        opt.textContent = env.label;
        if (selectedHandoverEnvId === env.environmentId) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener("change", () => {
        selectedHandoverEnvId = select.value;
      });
      actions.appendChild(select);
    }

    const handBtn = document.createElement("button");
    handBtn.type = "button";
    handBtn.className = "btn btn-xs btn-primary";
    handBtn.disabled = busyKey !== null;
    handBtn.textContent = busyKey === "handover" ? "Sharing…" : "Hand to agent";
    handBtn.addEventListener("click", async () => {
      busyKey = "handover";
      showGlobalFeedback(null);
      render(snapshot);
      try {
        const targetEnvId =
          selectedHandoverEnvId &&
          connectedEnvs.some((env) => env.environmentId === selectedHandoverEnvId)
            ? selectedHandoverEnvId
            : connectedEnvs[0]!.environmentId;
        const res = await send({
          type: "handOverActiveTab",
          environmentId: targetEnvId,
        });
        activeTabInfo = await fetchActiveTabInfo();
        if (res.ok && res.snapshot) {
          latestSnapshot = res.snapshot;
          showGlobalFeedback("Handed to T3. New thread opened.", "ok");
        } else {
          showGlobalFeedback(res.error ?? "Could not share tab.", "err");
        }
      } finally {
        busyKey = null;
        if (latestSnapshot) render(latestSnapshot);
      }
    });

    const annotateBtn = document.createElement("button");
    annotateBtn.type = "button";
    annotateBtn.className = "btn btn-xs btn-ghost";
    annotateBtn.disabled = busyKey !== null;
    annotateBtn.textContent = "Annotate";
    annotateBtn.addEventListener("click", async () => {
      const targetEnvId =
        selectedHandoverEnvId &&
        connectedEnvs.some((env) => env.environmentId === selectedHandoverEnvId)
          ? selectedHandoverEnvId
          : connectedEnvs[0]!.environmentId;
      const res = await send({
        type: "startAnnotation",
        environmentId: targetEnvId,
        chromeTabId: activeTabInfo!.chromeTabId,
      });
      if (res.ok) {
        window.close();
      } else {
        showGlobalFeedback(res.error ?? "Could not start annotation on this page.", "err");
      }
    });

    actions.append(annotateBtn, handBtn);
    row.append(left, actions);
    card.appendChild(row);
    section.classList.remove("hidden");
    return;
  }

  section.classList.add("hidden");
};

const renderQuickConnect = (snapshot: PopupSnapshot): boolean => {
  const section = el("quick-connect-section");
  const labelNode = el("quick-connect-label");
  const list = el("quick-connect-list");
  list.textContent = "";

  const pairedIds = new Set(snapshot.environments.map((env) => env.environmentId));

  if (activeDiscovery?.hashBundle) {
    const bundle = activeDiscovery.hashBundle;
    const firstRoute = bundle.routes[0] ?? "";
    const host = formatHost(firstRoute);
    const isRemote = (() => {
      try {
        return !isLoopbackHost(new URL(firstRoute).hostname);
      } catch {
        return true;
      }
    })();
    labelNode.textContent = "Ready to pair";

    const row = document.createElement("div");
    row.className = "row";
    const info = document.createElement("div");
    info.className = "row-info";
    const title = document.createElement("div");
    title.className = "row-title";
    title.textContent = bundle.label || host || "T3 Code";
    const sub = document.createElement("div");
    sub.className = "row-sub";
    sub.textContent = isRemote ? `${firstRoute} · remote host` : firstRoute || host;
    info.append(title, sub);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-xs btn-primary";
    btn.disabled = busyKey !== null;
    btn.textContent = busyKey === "hash" ? "Connecting…" : "Connect";
    btn.addEventListener("click", async () => {
      busyKey = "hash";
      showGlobalFeedback(null);
      render(snapshot);
      try {
        const res = await send({ type: "pairBundle", bundle });
        if (res.ok && res.snapshot) {
          await clearHashOnTab(activeDiscovery!.tabId);
          activeDiscovery = { ...activeDiscovery!, hashBundle: null };
          latestSnapshot = res.snapshot;
        } else {
          showGlobalFeedback(res.error ?? "Could not connect.", "err");
        }
      } finally {
        busyKey = null;
        if (latestSnapshot) render(latestSnapshot);
      }
    });

    row.append(info, btn);
    list.appendChild(row);
    section.classList.remove("hidden");
    return true;
  }

  const candidates = (activeDiscovery?.bridgeEnvs ?? []).filter(
    (env) => !pairedIds.has(env.environmentId),
  );
  if (candidates.length === 0) {
    section.classList.add("hidden");
    return false;
  }

  labelNode.textContent = "On this tab";
  for (const env of candidates) {
    const row = document.createElement("div");
    row.className = "row";
    const info = document.createElement("div");
    info.className = "row-info";
    const title = document.createElement("div");
    title.className = "row-title";
    title.textContent = env.label;
    const sub = document.createElement("div");
    sub.className = "row-sub";
    sub.textContent = formatHost(env.routes[0] ?? "");
    info.append(title, sub);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-xs btn-primary";
    btn.disabled = busyKey !== null;
    btn.textContent = busyKey === env.environmentId ? "Connecting…" : "Connect";
    btn.addEventListener("click", async () => {
      busyKey = env.environmentId;
      showGlobalFeedback(null);
      render(snapshot);
      try {
        const bundle = await mintBundleOnTab(activeDiscovery!.tabId, env.environmentId);
        const res = await send({ type: "pairBundle", bundle });
        if (res.ok && res.snapshot) {
          latestSnapshot = res.snapshot;
        } else {
          showGlobalFeedback(res.error ?? "Could not connect.", "err");
        }
      } catch (error) {
        showGlobalFeedback(error instanceof Error ? error.message : String(error), "err");
      } finally {
        busyKey = null;
        if (latestSnapshot) render(latestSnapshot);
      }
    });

    row.append(info, btn);
    list.appendChild(row);
  }

  section.classList.remove("hidden");
  return true;
};

const triggerConnectSignIn = async (snapshot: PopupSnapshot): Promise<void> => {
  busyKey = "connect-signin";
  showGlobalFeedback(null);
  render(snapshot);
  try {
    const res = await send<{
      ok: boolean;
      openedHostedApp?: boolean;
      snapshot?: PopupSnapshot;
      error?: string;
    }>({ type: "connectSignIn" });
    if (res.ok && res.snapshot) {
      latestSnapshot = res.snapshot;
      if (res.openedHostedApp) {
        window.close();
      }
    } else {
      showGlobalFeedback(res.error ?? "Could not start T3 Connect sign-in.", "err");
    }
  } finally {
    busyKey = null;
    if (latestSnapshot) render(latestSnapshot);
  }
};

const createUserOrbSvg = (): SVGSVGElement => {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const head = document.createElementNS(svgNS, "circle");
  head.setAttribute("cx", "8");
  head.setAttribute("cy", "5.5");
  head.setAttribute("r", "2.5");
  head.setAttribute("stroke", "currentColor");
  head.setAttribute("stroke-width", "1.4");
  const body = document.createElementNS(svgNS, "path");
  body.setAttribute("d", "M3.2 13c.7-2.2 2.5-3.4 4.8-3.4s4.1 1.2 4.8 3.4");
  body.setAttribute("stroke", "currentColor");
  body.setAttribute("stroke-width", "1.4");
  body.setAttribute("stroke-linecap", "round");
  svg.append(head, body);
  return svg;
};

const renderProfileOrb = (snapshot: PopupSnapshot): void => {
  const connect = snapshot.connect;
  const orb = el<HTMLButtonElement>("btn-profile-orb");
  const menu = el("profile-menu");
  orb.textContent = "";
  menu.textContent = "";

  orb.classList.toggle("signed-in", connect.signedIn);
  orb.setAttribute("aria-expanded", String(profileMenuOpen));
  orb.title = connect.signedIn ? "T3 Connect account" : "Sign in with T3 Connect";
  orb.setAttribute("aria-label", orb.title);

  if (connect.signedIn && connect.avatarUrl) {
    const img = document.createElement("img");
    img.src = connect.avatarUrl;
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      img.remove();
      const fallback = document.createElement("span");
      fallback.className = "profile-orb-initials";
      fallback.textContent = connect.initials ?? "T3";
      orb.prepend(fallback);
    });
    orb.appendChild(img);
  } else if (connect.signedIn && connect.initials) {
    const initials = document.createElement("span");
    initials.className = "profile-orb-initials";
    initials.textContent = connect.initials;
    orb.appendChild(initials);
  } else {
    orb.appendChild(createUserOrbSvg());
  }

  menu.classList.toggle("hidden", !profileMenuOpen);
  if (!profileMenuOpen) return;

  const head = document.createElement("div");
  head.className = "profile-menu-head";
  const title = document.createElement("div");
  title.className = "profile-menu-title";
  title.textContent = "T3 Connect";
  const sub = document.createElement("div");
  sub.className = connect.lastError ? "profile-menu-sub err" : "profile-menu-sub";
  sub.textContent = connect.signedIn
    ? (connect.lastError ?? (connect.syncing ? "Syncing machines…" : "Signed in"))
    : "Sync linked machines";
  head.append(title, sub);
  menu.appendChild(head);

  if (connect.signedIn) {
    const syncBtn = document.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "profile-menu-item";
    syncBtn.setAttribute("role", "menuitem");
    syncBtn.disabled = connect.syncing;
    syncBtn.textContent = connect.syncing ? "Syncing…" : "Sync machines";
    syncBtn.addEventListener("click", async () => {
      const res = await send({ type: "connectSync" });
      if (res.snapshot) render(res.snapshot);
    });

    const outBtn = document.createElement("button");
    outBtn.type = "button";
    outBtn.className = "profile-menu-item danger";
    outBtn.setAttribute("role", "menuitem");
    outBtn.textContent = "Sign out";
    outBtn.addEventListener("click", async () => {
      profileMenuOpen = false;
      const res = await send({ type: "connectSignOut" });
      if (res.snapshot) render(res.snapshot);
    });

    menu.append(syncBtn, outBtn);
  } else {
    const signInBtn = document.createElement("button");
    signInBtn.type = "button";
    signInBtn.className = "profile-menu-item";
    signInBtn.setAttribute("role", "menuitem");
    signInBtn.disabled = busyKey !== null;
    signInBtn.textContent = busyKey === "connect-signin" ? "Opening…" : "Sign in";
    signInBtn.addEventListener("click", () => {
      profileMenuOpen = false;
      void triggerConnectSignIn(snapshot);
    });
    menu.appendChild(signInBtn);
  }
};

const renderConnectSection = (snapshot: PopupSnapshot): void => {
  const section = el("connect-section");
  const card = el("connect-card");
  card.textContent = "";

  const connect = snapshot.connect;

  // Only show an inline banner while a device authorization code is waiting for approval.
  if (connect.deviceFlow) {
    section.classList.remove("section-compact");
    const row = document.createElement("div");
    row.className = "row";
    const info = document.createElement("div");
    info.className = "row-info";
    const title = document.createElement("div");
    title.className = "row-title";
    title.textContent = "Approve sign-in";
    const sub = document.createElement("div");
    sub.className = "row-sub";
    sub.textContent = "Confirm code in the opened tab";
    info.append(title, sub);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const chip = document.createElement("span");
    chip.className = "code-chip";
    chip.textContent = connect.deviceFlow.userCode;
    actions.appendChild(chip);

    row.append(info, actions);
    card.appendChild(row);
    section.classList.remove("hidden");
    return;
  }

  section.classList.add("hidden");
};

const render = (snapshot: PopupSnapshot): void => {
  latestSnapshot = snapshot;
  el<HTMLInputElement>("opt-incognito").checked = snapshot.settings.incognito;

  const hasActiveTabs = snapshot.tabs.length > 0;
  const isPaused = snapshot.settings.paused;
  const connectingCount = snapshot.environments.filter((env) => env.state === "connecting").length;

  const headerActions = el("header-actions");
  if (hasActiveTabs || isPaused) {
    headerActions.classList.remove("hidden");
    const pauseBtn = el<HTMLButtonElement>("btn-pause");
    pauseBtn.textContent = isPaused ? "Resume" : "Pause";
    pauseBtn.className = isPaused ? "btn btn-xs btn-primary" : "btn btn-xs btn-ghost";
  } else {
    headerActions.classList.add("hidden");
  }

  // Origin approvals
  const approvalsSection = el("approvals-section");
  const approvalsList = el("approvals-list");
  approvalsList.textContent = "";
  if (snapshot.pendingApprovals.length > 0) {
    approvalsSection.classList.remove("hidden");
    for (const approval of snapshot.pendingApprovals) {
      const card = document.createElement("div");
      card.className = "warn-card";
      const title = document.createElement("div");
      title.className = "warn-title";
      title.textContent = `Allow ${approval.origin}?`;
      const sub = document.createElement("div");
      sub.className = "warn-sub";
      sub.textContent = approval.url;
      const actions = document.createElement("div");
      actions.className = "warn-actions";
      for (const [label, decision, cls] of [
        ["Allow", "allow-thread", "btn btn-xs btn-primary"],
        ["Always", "allow-always", "btn btn-xs"],
        ["Deny", "deny", "btn btn-xs btn-danger"],
      ] as const) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = cls;
        btn.textContent = label;
        btn.addEventListener("click", async () => {
          const res = await send({
            type: "resolveApproval",
            approvalId: approval.approvalId,
            decision,
          });
          if (res.snapshot) render(res.snapshot);
        });
        actions.appendChild(btn);
      }
      card.append(title, sub, actions);
      approvalsList.appendChild(card);
    }
  } else {
    approvalsSection.classList.add("hidden");
  }

  renderActiveTabBar(snapshot);
  const hasQuickConnect = renderQuickConnect(snapshot);

  const showEmpty =
    snapshot.environments.length === 0 &&
    !hasQuickConnect &&
    !manualOpen &&
    !snapshot.connect.signedIn &&
    !snapshot.connect.deviceFlow;
  el("empty-section").classList.toggle("hidden", !showEmpty);

  // Environments list
  const envsSection = el("envs-section");
  const envsList = el("envs-list");
  envsList.textContent = "";
  if (snapshot.environments.length > 0) {
    envsSection.classList.remove("hidden");
    for (const env of snapshot.environments) {
      const row = document.createElement("div");
      row.className = "row";

      const left = document.createElement("div");
      left.className = "row-left";
      const dot = document.createElement("span");
      dot.className = `dot dot-${env.state}`;

      const info = document.createElement("div");
      info.className = "row-info";
      const titleLine = document.createElement("div");
      titleLine.className = "row-title-line";
      const name = document.createElement("span");
      name.className = "row-title";
      name.textContent = env.label;
      titleLine.appendChild(name);
      if (env.source === "connect") {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = "Connect";
        titleLine.appendChild(tag);
      } else if (env.loopbackShared) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = "Local";
        titleLine.appendChild(tag);
      }

      const sub = document.createElement("div");
      sub.className = env.lastError ? "row-sub row-sub-err" : "row-sub";
      sub.textContent = env.lastError ?? formatHost(env.activeRoute);
      info.append(titleLine, sub);
      left.append(dot, info);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      if (!env.needsRepair) {
        const accessBtn = document.createElement("button");
        accessBtn.type = "button";
        accessBtn.className = env.allowAllOrigins
          ? "btn btn-xs btn-ghost btn-ghost-active"
          : "btn btn-xs btn-ghost";
        accessBtn.title = env.allowAllOrigins
          ? "Full access enabled. Click to require per-site approval"
          : "Supervised (Ask). Click to allow all non-blocked sites without prompting";
        accessBtn.setAttribute("aria-pressed", String(env.allowAllOrigins));
        accessBtn.textContent = env.allowAllOrigins ? "Auto" : "Ask";
        accessBtn.addEventListener("click", async () => {
          const res = await send({
            type: "setEnvFullAccess",
            environmentId: env.environmentId,
            allowAllOrigins: !env.allowAllOrigins,
          });
          if (res.snapshot) render(res.snapshot);
        });
        actions.appendChild(accessBtn);
      }

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = env.needsRepair ? "btn btn-xs btn-primary" : "btn btn-xs btn-ghost";
      toggle.textContent = env.needsRepair ? "Pair again" : env.enabled ? "Disconnect" : "Connect";
      toggle.setAttribute(
        "aria-label",
        env.needsRepair
          ? `Pair ${env.label} again`
          : env.enabled
            ? `Disconnect ${env.label}`
            : `Connect ${env.label}`,
      );
      toggle.addEventListener("click", async () => {
        if (env.needsRepair) {
          manualOpen = true;
          render(snapshot);
          return;
        }
        const res = await send({
          type: "toggleEnv",
          environmentId: env.environmentId,
          enabled: !env.enabled,
        });
        if (res.snapshot) render(res.snapshot);
      });

      const unpair = document.createElement("button");
      unpair.type = "button";
      unpair.className = "icon-btn icon-btn-danger";
      unpair.title = "Remove environment";
      unpair.setAttribute("aria-label", `Remove ${env.label}`);
      unpair.appendChild(createCloseIcon());
      unpair.addEventListener("click", async () => {
        const res = await send({ type: "unpair", environmentId: env.environmentId });
        if (res.snapshot) render(res.snapshot);
      });

      actions.append(toggle, unpair);
      row.append(left, actions);
      envsList.appendChild(row);
    }
  } else {
    envsSection.classList.add("hidden");
  }

  // Other agent tabs (skip the currently active tab since it's already in the "This tab" bar)
  const otherTabs = snapshot.tabs.filter((tab) => tab.chromeTabId !== activeTabInfo?.chromeTabId);
  const tabsSection = el("tabs-section");
  const tabsList = el("tabs-list");
  tabsList.textContent = "";
  if (otherTabs.length > 0) {
    tabsSection.classList.remove("hidden");
    for (const tab of otherTabs) {
      const row = document.createElement("div");
      row.className = "row";

      const focusBtn = document.createElement("button");
      focusBtn.type = "button";
      focusBtn.className = "row-focus-btn";
      const tabTitle = tab.title || formatHost(tab.url ?? "") || "Agent tab";
      focusBtn.title = `Focus ${tabTitle}`;
      focusBtn.addEventListener("click", async () => {
        const res = await send({
          type: "control",
          environmentId: tab.environmentId,
          tabId: tab.externalTabId,
          action: "show-window",
        });
        if (res.snapshot) render(res.snapshot);
      });
      const effectivePaused = tab.paused || isPaused;
      const isDone = !effectivePaused && tab.lastAction === "Agent done";
      const dot = document.createElement("span");
      dot.className = `dot ${effectivePaused ? "dot-human" : isDone ? "dot-connected" : "dot-agent"}`;
      const info = document.createElement("div");
      info.className = "row-info";
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = tabTitle;
      const sub = document.createElement("div");
      if (effectivePaused) {
        sub.className = "row-sub";
        sub.textContent = tab.paused ? "Paused · Yours" : "Paused";
      } else if (tab.lastAction) {
        sub.className = "row-sub row-sub-live";
        renderActionSubtitle(sub, tab.lastAction);
      } else {
        sub.className = "row-sub";
        sub.textContent = tab.url ? formatHost(tab.url) : "about:blank";
      }
      info.append(title, sub);
      focusBtn.append(dot, info);

      const actions = document.createElement("div");
      actions.className = "row-actions";

      const ctrlBtn = document.createElement("button");
      ctrlBtn.type = "button";
      ctrlBtn.className = tab.paused ? "btn btn-xs btn-primary" : "btn btn-xs btn-ghost";
      ctrlBtn.textContent = tab.paused ? "Hand back" : "Control";
      ctrlBtn.addEventListener("click", async () => {
        const res = await send({
          type: "control",
          environmentId: tab.environmentId,
          tabId: tab.externalTabId,
          action: tab.paused ? "resume" : "take-control",
        });
        activeTabInfo = await fetchActiveTabInfo();
        if (res.snapshot) render(res.snapshot);
      });

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "icon-btn icon-btn-danger";
      stopBtn.title = tab.handedOverByUser ? "Take back tab" : "Close agent tab";
      stopBtn.setAttribute(
        "aria-label",
        tab.handedOverByUser ? "Take back tab" : "Close agent tab",
      );
      stopBtn.appendChild(createCloseIcon());
      stopBtn.addEventListener("click", async () => {
        const res = await send({
          type: "control",
          environmentId: tab.environmentId,
          tabId: tab.externalTabId,
          action: "stop",
        });
        activeTabInfo = await fetchActiveTabInfo();
        if (res.snapshot) render(res.snapshot);
      });

      actions.append(ctrlBtn, stopBtn);
      row.append(focusBtn, actions);
      tabsList.appendChild(row);
    }
  } else {
    tabsSection.classList.add("hidden");
  }

  // Synced sessions from other connected browsers (1-click continue here)
  const syncedSection = el("synced-section");
  const syncedList = el("synced-list");
  syncedList.textContent = "";
  const syncedThreads = snapshot.syncedThreads ?? [];
  if (syncedThreads.length > 0) {
    syncedSection.classList.remove("hidden");
    for (const entry of syncedThreads) {
      const primary = entry.tabs.find((t) => t.active) ?? entry.tabs[0];
      if (!primary) continue;
      const row = document.createElement("div");
      row.className = "row";

      const left = document.createElement("div");
      left.className = "row-left";
      const dot = document.createElement("span");
      dot.className = "dot dot-connected";
      const info = document.createElement("div");
      info.className = "row-info";
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = primary.title || formatHost(primary.url);
      const sub = document.createElement("div");
      sub.className = "row-sub";
      const extraCount = entry.tabs.length > 1 ? ` · +${entry.tabs.length - 1}` : "";
      sub.textContent = `From ${entry.sourceLabel} · ${formatHost(primary.url)}${extraCount}`;
      info.append(title, sub);
      left.append(dot, info);

      const actions = document.createElement("div");
      actions.className = "row-actions";
      const continueBtn = document.createElement("button");
      continueBtn.type = "button";
      continueBtn.className = "btn btn-xs btn-primary";
      const key = `sync:${entry.environmentId}:${entry.threadId}`;
      continueBtn.disabled = busyKey === key;
      continueBtn.textContent = busyKey === key ? "Opening…" : "Continue";
      continueBtn.addEventListener("click", async () => {
        busyKey = key;
        render(snapshot);
        const res = await send({
          type: "continueSyncedThread",
          environmentId: entry.environmentId,
          threadId: entry.threadId,
        });
        busyKey = null;
        if (!res.ok && res.error) {
          showGlobalFeedback(res.error, "err");
        } else {
          showGlobalFeedback(`Continued from ${entry.sourceLabel}.`, "ok");
        }
        activeTabInfo = await fetchActiveTabInfo();
        if (res.snapshot) render(res.snapshot);
        else render(snapshot);
      });
      actions.appendChild(continueBtn);

      row.append(left, actions);
      syncedList.appendChild(row);
    }
  } else {
    syncedSection.classList.add("hidden");
  }

  renderProfileOrb(snapshot);
  renderConnectSection(snapshot);

  el("manual-section").classList.toggle("hidden", !manualOpen);
  const manualToggleBtn = el("btn-toggle-manual");
  manualToggleBtn.textContent = manualOpen ? "Cancel" : "Pair link";
  manualToggleBtn.setAttribute("aria-expanded", String(manualOpen));
  manualToggleBtn.setAttribute("aria-controls", "manual-section");

  const shouldPoll =
    connectingCount > 0 || snapshot.connect.syncing || Boolean(snapshot.connect.deviceFlow);
  if (shouldPoll && !pollTimer) {
    pollTimer = setInterval(() => {
      void refreshSnapshotOnly();
    }, 1_000);
  } else if (!shouldPoll && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
};

const refreshSnapshotOnly = async (): Promise<void> => {
  const [res, tabInfo] = await Promise.all([send({ type: "getSnapshot" }), fetchActiveTabInfo()]);
  activeTabInfo = tabInfo;
  if (res.ok && res.snapshot) {
    render(res.snapshot);
  }
};

const init = async (): Promise<void> => {
  const [snapshotRes, discovered, tabInfo] = await Promise.all([
    send({ type: "getSnapshot" }),
    discoverActiveTab(),
    fetchActiveTabInfo(),
  ]);
  activeDiscovery = discovered;
  activeTabInfo = tabInfo;
  if (snapshotRes.ok && snapshotRes.snapshot) {
    render(snapshotRes.snapshot);
  }
};

el("btn-empty-connect").addEventListener("click", () => {
  if (latestSnapshot) void triggerConnectSignIn(latestSnapshot);
});

const closeManualPair = (restoreFocus = false): void => {
  manualOpen = false;
  const status = el("pair-status");
  status.textContent = "";
  status.className = "feedback hidden";
  if (latestSnapshot) render(latestSnapshot);
  if (restoreFocus) el("btn-toggle-manual").focus();
};

el("btn-toggle-manual").addEventListener("click", () => {
  if (manualOpen) {
    closeManualPair(false);
    return;
  }
  manualOpen = true;
  if (latestSnapshot) render(latestSnapshot);
  el<HTMLInputElement>("pair-input").focus();
});

el("btn-pause").addEventListener("click", async () => {
  const currentPaused = latestSnapshot?.settings.paused ?? false;
  const res = await send({ type: "updateSettings", paused: !currentPaused });
  if (res.ok && res.snapshot) render(res.snapshot);
});

el("btn-stop-all").addEventListener("click", async () => {
  const res = await send({ type: "stopAll" });
  activeTabInfo = await fetchActiveTabInfo();
  if (res.ok && res.snapshot) render(res.snapshot);
});

el<HTMLInputElement>("opt-incognito").addEventListener("change", async (event) => {
  const checked = (event.currentTarget as HTMLInputElement).checked;
  const res = await send({ type: "updateSettings", incognito: checked });
  if (res.ok && res.snapshot) render(res.snapshot);
});

const submitManualPair = async (): Promise<void> => {
  const input = el<HTMLInputElement>("pair-input");
  const status = el("pair-status");
  const raw = input.value.trim();
  if (!raw) {
    status.textContent = "Paste a pairing link from Settings → Browser.";
    status.className = "feedback feedback-err";
    return;
  }
  status.textContent = "Connecting…";
  status.className = "feedback";
  const res = await send({ type: "pair", raw });
  if (res.ok && res.snapshot) {
    input.value = "";
    manualOpen = false;
    status.textContent = "";
    status.className = "feedback hidden";
    activeTabInfo = await fetchActiveTabInfo();
    render(res.snapshot);
  } else {
    status.textContent = res.error ?? "Could not pair with that link.";
    status.className = "feedback feedback-err";
  }
};

el("btn-pair").addEventListener("click", () => {
  void submitManualPair();
});

el<HTMLInputElement>("pair-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    void submitManualPair();
  }
});

el("btn-profile-orb").addEventListener("click", (event) => {
  event.stopPropagation();
  profileMenuOpen = !profileMenuOpen;
  if (latestSnapshot) renderProfileOrb(latestSnapshot);
});

document.addEventListener("click", (event) => {
  if (!profileMenuOpen) return;
  const wrap = el("profile-wrap");
  if (!wrap.contains(event.target as Node)) {
    profileMenuOpen = false;
    if (latestSnapshot) renderProfileOrb(latestSnapshot);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && profileMenuOpen) {
    event.preventDefault();
    profileMenuOpen = false;
    if (latestSnapshot) renderProfileOrb(latestSnapshot);
    el("btn-profile-orb").focus();
    return;
  }
  if (event.key === "Escape" && manualOpen) {
    event.preventDefault();
    closeManualPair(true);
  }
});

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});

void init();
