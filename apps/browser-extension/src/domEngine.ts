import { launchInPageAnnotator } from "./annotator.ts";
import type { CdpEngineCallbacks } from "./cdpEngine.ts";
import type { HudHistoryEntry, HudRect, HudUpdate } from "./hud.ts";
import {
  checkHardBlockedUrl,
  normalizeInputUrl,
  parseNavigableOrigin,
  syncTabLoopbackBlockRule,
} from "./security.ts";
import type { OwnedTabRecord, PendingOriginApprovalRecord } from "./types.ts";

const OWNED_TABS_SESSION_KEY = "t3_owned_tabs_v1";
const SHARED_HANDOVER_THREAD_ID = "__t3_shared__";
const MAX_SNAPSHOT_CHARS = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
const DEFAULT_SCREENCAST_LEASE_MS = 30_000;
const SCREENCAST_INTERVAL_MS = 800;
const POPUP_ADOPT_WINDOW_MS = 2_000;

interface DomRefMeta {
  readonly role: string;
  readonly name: string;
  readonly navVersion: number;
}

interface DomTabRuntime {
  record: OwnedTabRecord;
  activeOps: number;
  lastOpEndedMs: number;
  screencastEnabled: boolean;
  screencastLeaseTimer: ReturnType<typeof setTimeout> | null;
  screencastIntervalTimer: ReturnType<typeof setInterval> | null;
  screencastInFlight: boolean;
  annotating: boolean;
  queue: Promise<unknown>;
  loading: boolean;
  navVersion: number;
  generation: number;
  assignedGroupId: number | null;
  suppressGroupDetachUntilMs: number;
  refs: Map<string, DomRefMeta>;
  pendingApprovalWaiters: Map<string, { resolve: (allowed: boolean) => void; url: string }>;
  handoffWaiter: {
    readonly resolve: (outcome: "user-hand-back" | "auto-login-detected" | "cancelled") => void;
  } | null;
  autoAllowOrigins: boolean;
  hudNonce: string;
  recentActions: Array<HudHistoryEntry>;
}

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

const tabsUpdateRaw = (tabId: number, props: Record<string, unknown>): Promise<chrome.tabs.Tab> =>
  (
    chrome.tabs.update as unknown as (
      id: number,
      updateProperties: Record<string, unknown>,
    ) => Promise<chrome.tabs.Tab>
  )(tabId, props);

const execInTab = async <Args extends unknown[], Result>(
  tabId: number,
  func: (...args: Args) => Result | Promise<Result>,
  args: Args,
  world?: "MAIN" | "ISOLATED",
): Promise<Result | undefined> => {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    ...(world ? { world } : {}),
    args,
    func,
  });
  return results[0]?.result;
};

const downscaleImageBase64 = async (
  base64: string,
  mimeType: "image/png" | "image/jpeg",
  maxWidth: number,
  fallbackWidth: number,
  fallbackHeight: number,
): Promise<{ dataBase64: string; width: number; height: number }> => {
  const fallback = {
    dataBase64: base64,
    width: Math.max(1, Math.round(fallbackWidth)),
    height: Math.max(1, Math.round(fallbackHeight)),
  };
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
    return fallback;
  }
  try {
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
      const chunk = 0x8000;
      for (let i = 0; i < outBytes.length; i += chunk) {
        outBinary += String.fromCharCode(...outBytes.subarray(i, i + chunk));
      }
      return { dataBase64: btoa(outBinary), width, height };
    } finally {
      bitmap.close();
    }
  } catch {
    return fallback;
  }
};

// Self-contained function executed in isolated content-script world (zero eval / 100% CSP-safe).
function applyDomHudUpdateInPage(data: HudUpdate): void {
  try {
    const rootEl = document.documentElement;
    if (!rootEl) return;
    const KEY = "__t3DomAgentHudCtrl";
    const HOST_ID = "__t3_agent_hud_host__";
    const ATTR = "data-t3-agent-hud";

    interface HudCtrl {
      host: HTMLDivElement;
      frame: HTMLDivElement;
      scanBar: HTMLDivElement;
      box: HTMLDivElement;
      ripple: HTMLDivElement;
      cursor: HTMLDivElement;
      cursorTag: HTMLDivElement;
      dot: HTMLSpanElement;
      popDot: HTMLSpanElement;
      popEnv: HTMLSpanElement;
      popModeTag: HTMLSpanElement;
      popHandoff: HTMLDivElement;
      btnControl: HTMLButtonElement;
      btnStop: HTMLButtonElement;
      pillText: HTMLSpanElement;
      boxTimer: number;
      cursorTimer: number;
      hasPos: boolean;
      setCaptureHidden: (hidden: boolean) => void;
      cleanup: () => void;
      applyMeta: (meta: NonNullable<HudUpdate["meta"]>) => void;
      applyMode: (nextMode: "active" | "paused" | "done") => void;
    }

    const win = window as unknown as Record<string, unknown>;
    let ctrl = win[KEY] as HudCtrl | undefined;
    if (!ctrl || !ctrl.host || !ctrl.host.isConnected) {
      const ANN_ATTR = "data-t3-annotator-active";
      document.querySelectorAll(`[${ATTR}], #${HOST_ID}`).forEach((n) => n.remove());
      const host = document.createElement("div");
      host.id = HOST_ID;
      host.setAttribute(ATTR, "1");
      host.style.cssText =
        "all:initial;direction:ltr;position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:visible;contain:layout style;";
      const shadow = host.attachShadow({ mode: "closed" });

      const hudStyle = document.createElement("style");
      hudStyle.textContent = `
        :host {
          color-scheme: dark;
          --t3-font: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
          --t3-surface: #0d0d0d;
          --t3-hover: rgba(255, 255, 255, 0.05);
          --t3-border: rgba(255, 255, 255, 0.08);
          --t3-input: rgba(255, 255, 255, 0.14);
          --t3-fg: #f5f5f5;
          --t3-muted: #a3a3a3;
          --t3-faint: #808080;
          --t3-primary: oklch(0.571 0.21 264);
          --t3-danger: #f87171;
          --t3-danger-bg: rgba(239, 68, 68, 0.12);
          --t3-shadow: 0 0 0 1px rgba(0, 0, 0, 0.42), 0 8px 24px rgba(0, 0, 0, 0.52);
          direction: ltr;
          unicode-bidi: isolate;
          font-family: var(--t3-font);
          -webkit-font-smoothing: antialiased;
        }
        :host > *, button {
          direction: ltr;
          unicode-bidi: isolate;
          font-family: var(--t3-font);
          letter-spacing: normal;
          text-transform: none;
          font-style: normal;
          line-height: 1.35;
        }
        button:focus-visible { outline: 2px solid var(--t3-primary); outline-offset: 1px; }
        .pop-btn:hover { background: var(--t3-hover) !important; color: var(--t3-fg) !important; }
        .pop-btn-danger:hover { background: var(--t3-danger-bg) !important; color: var(--t3-danger) !important; }
        .t3-pill-working {
          border-color: rgba(129, 140, 248, 0.78) !important;
          box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.35), 0 0 22px rgba(99, 102, 241, 0.42), 0 8px 24px rgba(0, 0, 0, 0.52) !important;
        }
        .t3-pill-hue {
          position: absolute; inset: -2px; width: 300%; left: -100%; pointer-events: none; opacity: 0;
          background: linear-gradient(
            105deg,
            rgba(37, 99, 235, 0.48) 0%,
            rgba(139, 92, 246, 0.68) 24%,
            rgba(236, 72, 153, 0.58) 42%,
            rgba(56, 189, 248, 0.72) 56%,
            rgba(99, 102, 241, 0.66) 76%,
            rgba(37, 99, 235, 0.48) 100%
          );
          will-change: transform; transition: opacity 200ms ease;
        }
        .t3-pill-working .t3-pill-hue { opacity: 0.92; animation: t3-dom-pill-hue 2.4s ease-in-out infinite; }
        @keyframes t3-dom-pill-hue {
          0% { transform: translate3d(-33%, 0, 0); }
          50% { transform: translate3d(33%, 0, 0); }
          100% { transform: translate3d(-33%, 0, 0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .t3-pill-working .t3-pill-hue { animation: none !important; }
        }
      `;
      shadow.appendChild(hudStyle);

      const frame = document.createElement("div");
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText =
        "position:fixed;inset:0;box-sizing:border-box;box-shadow:inset 0 0 0 1.5px oklch(0.571 0.21 264 / 0.48);pointer-events:none;transition:box-shadow 140ms ease;";

      const scanBar = document.createElement("div");
      scanBar.style.cssText =
        "position:fixed;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,transparent 0%,rgba(59,110,246,0.95) 50%,transparent 100%);opacity:0;transform:translateX(-100%);pointer-events:none;";

      const box = document.createElement("div");
      box.style.cssText =
        "position:fixed;left:0;top:0;width:0;height:0;box-sizing:border-box;border:2px solid rgba(59,110,246,0.95);background:rgba(59,110,246,0.12);border-radius:6px;opacity:0;pointer-events:none;transition:opacity 180ms ease,transform 160ms cubic-bezier(0.22,1,0.36,1),width 160ms ease,height 160ms ease;";

      const ripple = document.createElement("div");
      ripple.style.cssText =
        "position:fixed;left:0;top:0;width:28px;height:28px;margin-left:-14px;margin-top:-14px;border-radius:999px;border:2px solid rgba(59,110,246,0.95);background:rgba(59,110,246,0.22);opacity:0;pointer-events:none;";

      const cursor = document.createElement("div");
      cursor.style.cssText =
        "position:fixed;left:0;top:0;opacity:0;pointer-events:none;will-change:transform;transition:transform 250ms cubic-bezier(0.22,1,0.36,1),opacity 180ms ease;display:flex;align-items:flex-start;gap:4px;";

      const svgNS = "http://www.w3.org/2000/svg";
      const arrow = document.createElementNS(svgNS, "svg");
      arrow.setAttribute("width", "24");
      arrow.setAttribute("height", "24");
      arrow.setAttribute("viewBox", "0 0 24 24");
      arrow.style.cssText =
        "display:block;flex-shrink:0;filter:drop-shadow(0 2px 5px rgba(0,0,0,0.45));transform:translate(-2px,-2px);";
      const path = document.createElementNS(svgNS, "path");
      path.setAttribute("d", "M4.5 3.5L19.5 11.2L12.6 13.1L9.6 19.6L4.5 3.5Z");
      path.setAttribute("fill", "#3b6ef6");
      path.setAttribute("stroke", "#ffffff");
      path.setAttribute("stroke-width", "1.8");
      path.setAttribute("stroke-linejoin", "round");
      arrow.appendChild(path);

      const cursorTag = document.createElement("div");
      cursorTag.style.cssText =
        "margin-top:16px;margin-left:-4px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 8px;border-radius:6px;background:#0a0a0a;border:1px solid rgba(255,255,255,0.16);color:#f5f5f5;font:500 11px/1.3 -apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.42);";
      cursorTag.textContent = "T3";
      cursor.append(arrow, cursorTag);

      // Floating bottom-center pill + expandable details popover
      const dock = document.createElement("div");
      dock.style.cssText =
        "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;";

      const popover = document.createElement("div");
      popover.style.cssText =
        "width:308px;max-width:calc(100vw - 24px);background:#0d0d0d;border:1px solid rgba(255,255,255,0.14);border-radius:8px;color:#f5f5f5;box-shadow:0 0 0 1px rgba(0,0,0,0.42),0 8px 24px rgba(0,0,0,0.52);overflow:hidden;pointer-events:auto;display:none;flex-direction:column;";

      const popHead = document.createElement("div");
      popHead.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,0.08);";

      const popTitleWrap = document.createElement("div");
      popTitleWrap.style.cssText = "display:flex;align-items:center;gap:7px;min-width:0;";
      const popDot = document.createElement("span");
      popDot.style.cssText =
        "width:6px;height:6px;border-radius:999px;background:#3b6ef6;flex-shrink:0;";
      const popEnv = document.createElement("span");
      popEnv.style.cssText =
        "font-size:12px;font-weight:500;color:#f5f5f5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      popEnv.textContent = "T3 Agent";
      popTitleWrap.append(popDot, popEnv);

      const popBadges = document.createElement("div");
      popBadges.style.cssText = "display:flex;align-items:center;gap:4px;flex-shrink:0;";
      const popModeTag = document.createElement("span");
      popModeTag.style.cssText =
        "font-size:10px;font-weight:500;color:#a3a3a3;border:1px solid rgba(255,255,255,0.1);border-radius:4px;padding:1px 5px;";
      popModeTag.textContent = "Auto";
      popBadges.appendChild(popModeTag);
      popHead.append(popTitleWrap, popBadges);

      const popHandoff = document.createElement("div");
      popHandoff.style.cssText =
        "display:none;padding:9px 12px;background:rgba(251,191,36,0.12);border-bottom:1px solid rgba(251,191,36,0.28);color:#fde68a;font-size:12px;line-height:1.4;";

      const popHostRow = document.createElement("div");
      popHostRow.style.cssText =
        "padding:7px 12px 0;font-size:11px;color:#737373;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

      const popList = document.createElement("div");
      popList.style.cssText =
        "padding:8px 12px;display:flex;flex-direction:column;gap:5px;max-height:144px;overflow-y:auto;";

      const popFooter = document.createElement("div");
      popFooter.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:4px;padding:5px 6px;border-top:1px solid rgba(255,255,255,0.08);";

      const btnBase =
        "height:26px;padding:0 6px;border-radius:6px;font-size:11.5px;font-weight:500;cursor:pointer;border:1px solid transparent;background:transparent;color:#a3a3a3;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;";
      const btnAnnotate = document.createElement("button");
      btnAnnotate.type = "button";
      btnAnnotate.className = "pop-btn";
      btnAnnotate.style.cssText = btnBase;
      btnAnnotate.textContent = "Annotate";

      const btnControl = document.createElement("button");
      btnControl.type = "button";
      btnControl.className = "pop-btn";
      btnControl.style.cssText = btnBase;
      btnControl.textContent = "Take control";

      const btnStop = document.createElement("button");
      btnStop.type = "button";
      btnStop.className = "pop-btn pop-btn-danger";
      btnStop.style.cssText = btnBase;
      btnStop.textContent = "Close tab";

      const popFooterLeft = document.createElement("div");
      popFooterLeft.style.cssText = "display:flex;align-items:center;gap:4px;";
      popFooterLeft.append(btnAnnotate, btnControl);
      popFooter.append(popFooterLeft, btnStop);
      popover.append(popHead, popHandoff, popHostRow, popList, popFooter);

      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "t3-pill-working";
      pill.setAttribute("aria-expanded", "false");
      pill.style.cssText =
        "position:relative;overflow:hidden;pointer-events:auto;cursor:pointer;display:inline-flex;align-items:center;gap:8px;height:32px;max-width:min(360px,calc(100vw - 32px));padding:0 13px 0 8px;border-radius:999px;background:#0d0d0d;border:1px solid oklch(0.62 0.2 264 / 0.48);color:#f5f5f5;font-size:12px;font-weight:500;box-shadow:0 0 0 1px rgba(0,0,0,0.42),0 8px 24px rgba(0,0,0,0.52);transition:border-color 140ms ease;";

      const pillHue = document.createElement("span");
      pillHue.className = "t3-pill-hue";
      pillHue.setAttribute("aria-hidden", "true");

      const badge = document.createElement("span");
      badge.style.cssText =
        "position:relative;z-index:1;width:18px;height:18px;border-radius:5px;background:#000;border:1px solid rgba(255,255,255,0.16);display:inline-grid;place-items:center;font:700 9px/1 -apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;color:#fff;flex-shrink:0;letter-spacing:-0.03em;";
      badge.textContent = "T3";

      const dot = document.createElement("span");
      dot.style.cssText = "display:none;";

      const pillText = document.createElement("span");
      pillText.style.cssText =
        "position:relative;z-index:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      pillText.textContent = "T3 Agent";

      const chevron = document.createElement("span");
      chevron.style.cssText = "display:none;";

      pill.append(pillHue, badge, pillText);
      dock.append(popover, pill);
      shadow.append(frame, scanBar, box, ripple, cursor, dock);
      rootEl.appendChild(host);

      let nonce = "";
      let mode: "active" | "paused" | "done" = "active";
      let handedOver = false;
      let history: ReadonlyArray<HudHistoryEntry> = [];
      let pinned = false;
      let hovered = false;
      let hoverCloseTimer = 0;

      const fmtAgo = (atMs: number): string => {
        const sec = Math.max(0, Math.round((Date.now() - atMs) / 1000));
        if (sec < 3) return "now";
        if (sec < 60) return `${sec}s`;
        return `${Math.round(sec / 60)}m`;
      };

      const renderHistory = (): void => {
        popHostRow.textContent = location.host || location.href;
        popList.textContent = "";
        if (!history.length) {
          const empty = document.createElement("div");
          empty.style.cssText = "font-size:11.5px;color:#737373;";
          empty.textContent = "Waiting for next action…";
          popList.appendChild(empty);
          return;
        }
        for (let i = 0; i < history.length; i++) {
          const entry = history[i];
          if (!entry) continue;
          const item = document.createElement("div");
          item.style.cssText =
            "display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;line-height:1.35;color:" +
            (i === 0 ? "#f5f5f5" : "#8a8a8a") +
            ";";
          const left = document.createElement("span");
          left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
          left.textContent = entry.text;
          const time = document.createElement("span");
          time.style.cssText =
            "font-size:10.5px;color:#666;flex-shrink:0;font-variant-numeric:tabular-nums;";
          time.textContent = fmtAgo(entry.atMs);
          item.append(left, time);
          popList.appendChild(item);
        }
      };

      const syncOpen = (): void => {
        const open = pinned || hovered;
        popover.style.display = open ? "flex" : "none";
        pill.style.borderColor = open ? "rgba(255,255,255,0.26)" : "rgba(255,255,255,0.14)";
        chevron.style.transform = open ? "rotate(180deg)" : "rotate(0deg)";
        if (open) renderHistory();
      };

      const scheduleHoverClose = (): void => {
        window.clearTimeout(hoverCloseTimer);
        hoverCloseTimer = window.setTimeout(() => {
          hovered = false;
          syncOpen();
        }, 160);
      };

      const cancelHoverClose = (): void => {
        window.clearTimeout(hoverCloseTimer);
        hovered = true;
        syncOpen();
      };

      pill.addEventListener("mouseenter", cancelHoverClose);
      pill.addEventListener("mouseleave", scheduleHoverClose);
      popover.addEventListener("mouseenter", cancelHoverClose);
      popover.addEventListener("mouseleave", scheduleHoverClose);

      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        pinned = !pinned;
        syncOpen();
      });

      const dispatchAction = (action: string): void => {
        if (!nonce) return;
        try {
          chrome.runtime.sendMessage({
            type: "hudAction",
            action,
            nonce,
          });
        } catch {
          // extension context invalidated
        }
      };

      btnAnnotate.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        pinned = false;
        hovered = false;
        syncOpen();
        dispatchAction("annotate");
      });

      btnControl.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        dispatchAction(mode === "paused" ? "resume" : "take-control");
      });

      btnStop.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        pinned = false;
        hovered = false;
        syncOpen();
        dispatchAction("stop");
      });

      let hiddenForCapture = false;
      const syncHostVisibility = (): void => {
        const annotating = rootEl.hasAttribute(ANN_ATTR);
        host.style.display = hiddenForCapture || annotating ? "none" : "";
      };
      const guardObserver = new MutationObserver(() => {
        syncHostVisibility();
        if (hiddenForCapture) return;
        const el = document.documentElement;
        if (el && host.parentNode !== el) {
          el.appendChild(host);
        }
      });
      guardObserver.observe(rootEl, {
        childList: true,
        attributes: true,
        attributeFilter: [ANN_ATTR],
      });
      syncHostVisibility();

      const onDocClick = (e: MouseEvent): void => {
        if (pinned && !e.composedPath().includes(dock)) {
          pinned = false;
          syncOpen();
        }
      };
      const onKeyDown = (e: KeyboardEvent): void => {
        if (e.key === "Escape" && (pinned || hovered)) {
          pinned = false;
          hovered = false;
          syncOpen();
        }
      };
      document.addEventListener("click", onDocClick, true);
      document.addEventListener("keydown", onKeyDown, true);

      ctrl = {
        host,
        frame,
        scanBar,
        box,
        ripple,
        cursor,
        cursorTag,
        dot,
        popDot,
        popEnv,
        popModeTag,
        popHandoff,
        btnControl,
        btnStop,
        pillText,
        boxTimer: 0,
        cursorTimer: 0,
        hasPos: false,
        setCaptureHidden: (hidden: boolean) => {
          hiddenForCapture = hidden;
          host.style.display = hidden ? "none" : "";
        },
        cleanup: () => {
          guardObserver.disconnect();
          document.removeEventListener("click", onDocClick, true);
          document.removeEventListener("keydown", onKeyDown, true);
        },
        applyMeta: (meta) => {
          nonce = meta.nonce;
          handedOver = meta.handedOverByUser;
          history = Array.isArray(meta.history) ? meta.history : history;
          popEnv.textContent = meta.envLabel ? "T3 · " + meta.envLabel : "T3 Agent";
          popModeTag.textContent = meta.handedOverByUser
            ? "Shared tab"
            : meta.autoAllowOrigins
              ? "Full access"
              : "Supervised";
          btnStop.textContent = handedOver ? "Take back" : "Close tab";
          if (typeof meta.handoffReason === "string" && meta.handoffReason.trim().length > 0) {
            popHandoff.textContent =
              "Agent needs you: " +
              meta.handoffReason.trim() +
              ". Resumes automatically once signed in, or click Hand back.";
            popHandoff.style.display = "block";
            pinned = true;
            syncOpen();
          } else {
            popHandoff.textContent = "";
            popHandoff.style.display = "none";
          }
          if (pinned || hovered) renderHistory();
        },
        applyMode: (nextMode) => {
          mode = nextMode;
          pill.classList.toggle("t3-pill-working", nextMode === "active");
          if (nextMode === "paused") {
            frame.style.boxShadow = "inset 0 0 0 1.5px rgba(251,191,36,0.56)";
            pill.style.borderColor = "rgba(251,191,36,0.46)";
            dot.style.background = "#fbbf24";
            popDot.style.background = "#fbbf24";
            cursor.style.opacity = "0";
            box.style.opacity = "0";
            btnControl.textContent = "Hand back";
            btnControl.style.background = "oklch(0.571 0.21 264)";
            btnControl.style.borderColor = "transparent";
            btnControl.style.color = "#ffffff";
          } else if (nextMode === "done") {
            frame.style.boxShadow = "inset 0 0 0 1.5px rgba(52,211,153,0.34)";
            pill.style.borderColor = "rgba(52,211,153,0.38)";
            dot.style.background = "#34d399";
            popDot.style.background = "#34d399";
            cursor.style.opacity = "0";
            box.style.opacity = "0";
            btnControl.textContent = "Take control";
            btnControl.style.background = "transparent";
            btnControl.style.borderColor = "transparent";
            btnControl.style.color = "#a3a3a3";
          } else {
            frame.style.boxShadow = "inset 0 0 0 1.5px oklch(0.571 0.21 264 / 0.48)";
            pill.style.borderColor = "oklch(0.62 0.2 264 / 0.48)";
            dot.style.background = "#3b6ef6";
            popDot.style.background = "#34d399";
            btnControl.textContent = "Take control";
            btnControl.style.background = "transparent";
            btnControl.style.borderColor = "transparent";
            btnControl.style.color = "#a3a3a3";
          }
        },
      };
      win[KEY] = ctrl;
    }

    if (data.meta) ctrl.applyMeta(data.meta);
    if (data.mode) ctrl.applyMode(data.mode);

    if (typeof data.status === "string" && data.status.length > 0) {
      ctrl.pillText.textContent = data.status;
    }

    if (data.scan && typeof ctrl.scanBar.animate === "function") {
      ctrl.scanBar.getAnimations().forEach((a) => a.cancel());
      ctrl.scanBar.animate(
        [
          { opacity: 0.9, transform: "translateX(-100%)" },
          { opacity: 1, transform: "translateX(0%)" },
          { opacity: 0, transform: "translateX(100%)" },
        ],
        { duration: 520, easing: "cubic-bezier(0.22,1,0.36,1)", iterations: 1 },
      );
    }

    if (data.clearHighlight) {
      window.clearTimeout(ctrl.boxTimer);
      ctrl.box.style.opacity = "0";
    }

    if (data.highlight) {
      const r = data.highlight;
      window.clearTimeout(ctrl.boxTimer);
      ctrl.box.style.transform =
        "translate3d(" + Math.round(r.x - 2) + "px," + Math.round(r.y - 2) + "px,0)";
      ctrl.box.style.width = Math.max(8, Math.round(r.width + 4)) + "px";
      ctrl.box.style.height = Math.max(8, Math.round(r.height + 4)) + "px";
      ctrl.box.style.opacity = "1";
      ctrl.boxTimer = window.setTimeout(() => {
        if (ctrl) ctrl.box.style.opacity = "0";
      }, 1200);
    }

    if (data.cursor) {
      const cx = Math.round(data.cursor.x);
      const cy = Math.round(data.cursor.y);
      window.clearTimeout(ctrl.cursorTimer);
      if (!ctrl.hasPos) {
        ctrl.hasPos = true;
        ctrl.cursor.style.transition = "opacity 180ms ease";
        ctrl.cursor.style.transform =
          "translate3d(" + Math.max(20, cx - 90) + "px," + Math.max(20, cy - 60) + "px,0)";
        ctrl.cursor.style.opacity = "1";
        void ctrl.cursor.offsetWidth;
        ctrl.cursor.style.transition =
          "transform 250ms cubic-bezier(0.22,1,0.36,1),opacity 180ms ease";
      }
      ctrl.cursor.style.opacity = "1";
      ctrl.cursor.style.transform = "translate3d(" + cx + "px," + cy + "px,0)";
      ctrl.cursorTag.textContent = data.cursor.label ? "T3 · " + data.cursor.label : "T3";

      if (data.cursor.click && typeof ctrl.ripple.animate === "function") {
        ctrl.ripple.getAnimations().forEach((a) => a.cancel());
        ctrl.ripple.style.transform = "translate3d(" + cx + "px," + cy + "px,0) scale(0.4)";
        ctrl.ripple.animate(
          [
            { opacity: 0.95, transform: "translate3d(" + cx + "px," + cy + "px,0) scale(0.45)" },
            { opacity: 0, transform: "translate3d(" + cx + "px," + cy + "px,0) scale(2.1)" },
          ],
          { duration: 380, easing: "cubic-bezier(0.22,1,0.36,1)", iterations: 1 },
        );
      }

      ctrl.cursorTimer = window.setTimeout(() => {
        if (ctrl) ctrl.cursor.style.opacity = "0.55";
      }, 2400);
    }
  } catch {
    // Ignore on pages without a writable document
  }
}

function setDomHudVisibilityInPage(visible: boolean): void {
  try {
    const win = window as unknown as Record<string, unknown>;
    const ctrl = win["__t3DomAgentHudCtrl"] as
      | { setCaptureHidden?: (hidden: boolean) => void; host?: HTMLElement }
      | undefined;
    if (ctrl && typeof ctrl.setCaptureHidden === "function") {
      ctrl.setCaptureHidden(!visible);
    } else if (ctrl?.host) {
      ctrl.host.style.display = visible ? "" : "none";
    }
  } catch {
    // ignore
  }
}

function removeDomHudInPage(): void {
  try {
    const win = window as unknown as Record<string, unknown>;
    const ctrl = win["__t3DomAgentHudCtrl"] as
      | { cleanup?: () => void; host?: HTMLElement }
      | undefined;
    if (ctrl) {
      if (typeof ctrl.cleanup === "function") ctrl.cleanup();
      if (ctrl.host) ctrl.host.remove();
    }
    delete win["__t3DomAgentHudCtrl"];
    document
      .querySelectorAll("[data-t3-agent-hud], #__t3_agent_hud_host__")
      .forEach((n) => n.remove());
  } catch {
    // ignore
  }
}

interface SnapshotExtractResult {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly lines: ReadonlyArray<string>;
  readonly refs: ReadonlyArray<{
    readonly refId: string;
    readonly role: string;
    readonly name: string;
  }>;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

// Self-contained DOM accessibility tree + ref registry extractor executed in isolated world.
function extractDomSnapshotInPage(gen: string, maxChars: number): SnapshotExtractResult {
  const sanitize = (text: string): string =>
    text.replace(/data:[^;\s"')]+;base64,[A-Za-z0-9+/=]{32,}/g, "data:<redacted>");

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
  ]);
  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "META",
    "LINK",
    "HEAD",
    "TITLE",
    "IFRAME",
  ]);

  const refMap = new Map<string, Element>();
  (window as unknown as Record<string, unknown>)["__t3DomRefs__"] = {
    gen,
    map: refMap,
  };

  const refs: Array<{ refId: string; role: string; name: string }> = [];
  const lines: Array<string> = [];
  let totalChars = 0;
  let refIndex = 0;

  const isHiddenEl = (el: Element): boolean => {
    if (el.id === "__t3_agent_hud_host__" || el.id === "__t3_annotator_host__") return true;
    if (el.hasAttribute("data-t3-agent-hud")) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if ((el as HTMLElement).hidden) return true;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return true;
    }
    return false;
  };

  const hasVisibleBox = (el: Element): boolean => {
    const style = window.getComputedStyle(el);
    if (style.display === "contents") return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const getImplicitRole = (el: Element): string => {
    const explicit = (el.getAttribute("role") ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (explicit && (INTERACTIVE_ROLES.has(explicit) || LANDMARK_ROLES.has(explicit))) {
      return explicit;
    }
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") {
      const sel = el as HTMLSelectElement;
      return sel.multiple || sel.size > 1 ? "listbox" : "combobox";
    }
    if (tag === "OPTION") return "option";
    if (tag === "INPUT") {
      const t = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (t === "hidden") return "";
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "HEADER") return "banner";
    if (tag === "FOOTER") return "contentinfo";
    if (tag === "FORM") return "form";
    if (tag === "DIALOG") return "dialog";
    if (tag === "TABLE") return "table";
    if (tag === "TR") return "row";
    if (tag === "TD" || tag === "TH") return "cell";
    if (tag === "UL" || tag === "OL") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "IMG") return "img";
    if ((el as HTMLElement).isContentEditable) return "textbox";
    if (
      el.hasAttribute("onclick") ||
      (el.hasAttribute("tabindex") && Number(el.getAttribute("tabindex")) >= 0)
    ) {
      return "button";
    }
    return "";
  };

  const getAccessibleName = (el: Element): string => {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .trim()
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
        .filter((s) => s.length > 0);
      if (parts.length > 0) return sanitize(parts.join(" ").replace(/\s+/g, " ")).slice(0, 140);
    }
    const ariaLabel = el.getAttribute("aria-label")?.trim();
    if (ariaLabel) return sanitize(ariaLabel.replace(/\s+/g, " ")).slice(0, 140);

    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      if (el.id) {
        try {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          const txt = lbl?.textContent?.replace(/\s+/g, " ").trim();
          if (txt) return sanitize(txt).slice(0, 140);
        } catch {
          // ignore
        }
      }
      const parentLabel = el.closest("label");
      if (parentLabel) {
        const clone = parentLabel.cloneNode(true) as HTMLElement;
        clone.querySelectorAll("input,textarea,select").forEach((n) => n.remove());
        const txt = clone.textContent?.replace(/\s+/g, " ").trim();
        if (txt) return sanitize(txt).slice(0, 140);
      }
      if ("placeholder" in el && el.placeholder) {
        return sanitize(el.placeholder.replace(/\s+/g, " ").trim()).slice(0, 140);
      }
      if (
        el instanceof HTMLInputElement &&
        (el.type === "submit" || el.type === "button" || el.type === "reset") &&
        el.value
      ) {
        return sanitize(el.value.replace(/\s+/g, " ").trim()).slice(0, 140);
      }
    }

    const alt = el.getAttribute("alt")?.trim();
    if (alt) return sanitize(alt.replace(/\s+/g, " ")).slice(0, 140);
    const titleAttr = el.getAttribute("title")?.trim();
    if (titleAttr) return sanitize(titleAttr.replace(/\s+/g, " ")).slice(0, 140);

    const tag = el.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      const inner = ((el as HTMLElement).innerText || el.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      if (inner) return sanitize(inner).slice(0, 140);
    }
    return "";
  };

  const getControlValue = (el: Element): string | undefined => {
    if (el instanceof HTMLInputElement) {
      const t = (el.type || "text").toLowerCase();
      if (t === "password") return undefined;
      if (t === "checkbox" || t === "radio") return el.checked ? "checked" : "unchecked";
      if (t === "button" || t === "submit" || t === "reset") return undefined;
      return el.value ? sanitize(el.value).slice(0, 120) : undefined;
    }
    if (el instanceof HTMLTextAreaElement) {
      return el.value ? sanitize(el.value).slice(0, 120) : undefined;
    }
    if (el instanceof HTMLSelectElement) {
      const selected = Array.from(el.selectedOptions)
        .map((o) => o.text.trim() || o.value)
        .filter((s) => s.length > 0)
        .join(", ");
      return selected ? sanitize(selected).slice(0, 120) : undefined;
    }
    if ((el as HTMLElement).isContentEditable) {
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      return txt ? sanitize(txt).slice(0, 120) : undefined;
    }
    return undefined;
  };

  const visit = (node: Element, depth: number): void => {
    if (totalChars >= maxChars) return;
    if (SKIP_TAGS.has(node.tagName)) return;
    if (isHiddenEl(node)) return;

    if (node.tagName === "SVG") {
      const role = getImplicitRole(node);
      const name = getAccessibleName(node);
      if (role && name && hasVisibleBox(node)) {
        const line = `${"  ".repeat(Math.min(depth, 10))}- ${role} ${JSON.stringify(name)}`;
        lines.push(line);
        totalChars += line.length + 1;
      }
      return;
    }

    const role = getImplicitRole(node);
    let nextDepth = depth;
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isLandmark = LANDMARK_ROLES.has(role);

    if ((isInteractive || isLandmark) && hasVisibleBox(node)) {
      const name = getAccessibleName(node);
      const val = getControlValue(node);
      if (isInteractive || name.length > 0) {
        let refSuffix = "";
        if (isInteractive) {
          const refId = `t3-${gen}-e${++refIndex}`;
          refMap.set(refId, node);
          refs.push({ refId, role, name });
          refSuffix = ` [ref=${refId}]`;
        }
        const labelPart = name ? ` ${JSON.stringify(name)}` : "";
        const valPart = val ? ` value=${JSON.stringify(val)}` : "";
        const line = `${"  ".repeat(Math.min(depth, 10))}- ${role}${labelPart}${valPart}${refSuffix}`;
        lines.push(line);
        totalChars += line.length + 1;
        nextDepth = depth + 1;
      }
    }

    const children = node.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child) visit(child, nextDepth);
      if (totalChars >= maxChars) break;
    }
    if (node.shadowRoot && totalChars < maxChars) {
      const shadowChildren = node.shadowRoot.children;
      for (let i = 0; i < shadowChildren.length; i++) {
        const child = shadowChildren[i];
        if (child) visit(child, nextDepth);
        if (totalChars >= maxChars) break;
      }
    }
  };

  const root = document.body || document.documentElement;
  if (root) visit(root, 0);

  const visibleText = sanitize((document.body?.innerText || "").slice(0, 16_000));
  return {
    url: location.href || "about:blank",
    title: document.title || "",
    visibleText,
    lines,
    refs,
    viewportWidth: Math.max(1, Math.round(window.innerWidth || 1280)),
    viewportHeight: Math.max(1, Math.round(window.innerHeight || 800)),
  };
}

interface ResolvedDomPoint {
  readonly found: true;
  readonly x: number;
  readonly y: number;
  readonly rect: HudRect;
  readonly label: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

interface UnresolvedDomPoint {
  readonly found: false;
  readonly staleRef?: boolean;
  readonly reason: string;
}

function resolveDomTargetInPage(input: {
  refId?: string;
  cssSelector?: string;
  x?: number;
  y?: number;
}): ResolvedDomPoint | UnresolvedDomPoint {
  const vw = Math.max(1, Math.round(window.innerWidth || 1280));
  const vh = Math.max(1, Math.round(window.innerHeight || 800));
  if (typeof input.x === "number" && typeof input.y === "number") {
    const el = document.elementFromPoint(input.x, input.y);
    const label = el
      ? (el.getAttribute("aria-label") || el.textContent || el.tagName)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60)
      : "";
    return {
      found: true,
      x: input.x,
      y: input.y,
      rect: { x: input.x - 6, y: input.y - 6, width: 12, height: 12 },
      label,
      viewportWidth: vw,
      viewportHeight: vh,
    };
  }
  let el: Element | null = null;
  if (input.refId) {
    const registry = (window as unknown as Record<string, unknown>)["__t3DomRefs__"] as
      | { map?: Map<string, Element> }
      | undefined;
    const candidate = registry?.map?.get(input.refId) ?? null;
    if (!candidate || !candidate.isConnected) {
      return {
        found: false,
        staleRef: true,
        reason: `Stale or unknown aria-ref '${input.refId}'. Take a fresh preview_snapshot.`,
      };
    }
    el = candidate;
  } else if (input.cssSelector) {
    try {
      el = document.querySelector(input.cssSelector);
    } catch {
      return {
        found: false,
        reason: `Invalid selector ${JSON.stringify(input.cssSelector)}.`,
      };
    }
    if (!el) {
      return {
        found: false,
        reason: `No visible element matched selector ${JSON.stringify(input.cssSelector)}.`,
      };
    }
  } else {
    return { found: false, reason: "Provide a locator, selector, or x/y coordinates." };
  }

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return {
      found: false,
      reason: "Target element is not visible or has no box.",
    };
  }
  const label = (
    el.getAttribute("aria-label") ||
    (el as HTMLInputElement).placeholder ||
    el.textContent ||
    el.tagName
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

  return {
    found: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    rect: {
      x: rect.left,
      y: rect.top,
      width: Math.max(4, rect.width),
      height: Math.max(4, rect.height),
    },
    label,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

function performMouseActionInPage(input: {
  refId?: string;
  cssSelector?: string;
  x: number;
  y: number;
  kind: "hover" | "click";
  button: string;
  clickCount: number;
}): { ok: boolean } {
  let el: Element | null = null;
  if (input.refId) {
    const registry = (window as unknown as Record<string, unknown>)["__t3DomRefs__"] as
      | { map?: Map<string, Element> }
      | undefined;
    const candidate = registry?.map?.get(input.refId) ?? null;
    if (candidate?.isConnected) el = candidate;
  } else if (input.cssSelector) {
    try {
      el = document.querySelector(input.cssSelector);
    } catch {
      el = null;
    }
  }
  if (!el) {
    el = document.elementFromPoint(input.x, input.y);
  }
  if (!el) return { ok: false };

  const buttonNum = input.button === "right" ? 2 : input.button === "middle" ? 1 : 0;
  const commonMouse: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: input.x,
    clientY: input.y,
    button: buttonNum,
    buttons: input.kind === "click" ? (buttonNum === 0 ? 1 : buttonNum === 2 ? 2 : 4) : 0,
    detail: input.clickCount,
  };

  if (typeof PointerEvent === "function") {
    el.dispatchEvent(
      new PointerEvent("pointerover", { ...commonMouse, pointerType: "mouse", isPrimary: true }),
    );
    el.dispatchEvent(
      new PointerEvent("pointerenter", {
        ...commonMouse,
        bubbles: false,
        pointerType: "mouse",
        isPrimary: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent("pointermove", { ...commonMouse, pointerType: "mouse", isPrimary: true }),
    );
  }
  el.dispatchEvent(new MouseEvent("mouseover", commonMouse));
  el.dispatchEvent(new MouseEvent("mouseenter", { ...commonMouse, bubbles: false }));
  el.dispatchEvent(new MouseEvent("mousemove", commonMouse));

  if (input.kind === "click") {
    if (typeof PointerEvent === "function") {
      el.dispatchEvent(
        new PointerEvent("pointerdown", { ...commonMouse, pointerType: "mouse", isPrimary: true }),
      );
    }
    el.dispatchEvent(new MouseEvent("mousedown", commonMouse));
    const focusable = (el as HTMLElement).closest?.(
      'a[href],button,input,textarea,select,[tabindex],[contenteditable="true"],[contenteditable=""]',
    ) as HTMLElement | null;
    if (focusable && typeof focusable.focus === "function") {
      try {
        focusable.focus({ preventScroll: true });
      } catch {
        focusable.focus();
      }
    } else if (typeof (el as HTMLElement).focus === "function") {
      try {
        (el as HTMLElement).focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }
    if (typeof PointerEvent === "function") {
      el.dispatchEvent(
        new PointerEvent("pointerup", {
          ...commonMouse,
          buttons: 0,
          pointerType: "mouse",
          isPrimary: true,
        }),
      );
    }
    el.dispatchEvent(new MouseEvent("mouseup", { ...commonMouse, buttons: 0 }));

    if (buttonNum === 2) {
      el.dispatchEvent(new MouseEvent("contextmenu", { ...commonMouse, buttons: 0 }));
    } else if (buttonNum === 1) {
      el.dispatchEvent(new MouseEvent("auxclick", { ...commonMouse, buttons: 0 }));
    } else {
      if (typeof (el as HTMLElement).click === "function") {
        (el as HTMLElement).click();
      } else {
        el.dispatchEvent(new MouseEvent("click", { ...commonMouse, buttons: 0 }));
      }
      if (input.clickCount >= 2) {
        el.dispatchEvent(new MouseEvent("dblclick", { ...commonMouse, buttons: 0, detail: 2 }));
      }
    }
  }
  return { ok: true };
}

function performTypeInPage(input: {
  refId?: string;
  cssSelector?: string;
  x?: number;
  y?: number;
  text: string;
  clear: boolean;
}): { ok: boolean } {
  let el: Element | null = null;
  if (input.refId) {
    const registry = (window as unknown as Record<string, unknown>)["__t3DomRefs__"] as
      | { map?: Map<string, Element> }
      | undefined;
    const candidate = registry?.map?.get(input.refId) ?? null;
    if (candidate?.isConnected) el = candidate;
  } else if (input.cssSelector) {
    try {
      el = document.querySelector(input.cssSelector);
    } catch {
      el = null;
    }
  } else if (typeof input.x === "number" && typeof input.y === "number") {
    el = document.elementFromPoint(input.x, input.y);
  }

  if (el instanceof HTMLElement) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    if (el.tagName === "LABEL") {
      el.click();
    }
  }

  let target: Element | null = el ?? document.activeElement;
  if (
    target &&
    !(target instanceof HTMLInputElement) &&
    !(target instanceof HTMLTextAreaElement) &&
    !(target as HTMLElement).isContentEditable
  ) {
    const active = document.activeElement;
    if (
      active &&
      (active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active as HTMLElement).isContentEditable)
    ) {
      target = active;
    } else {
      const nested = target.querySelector(
        'input:not([type="hidden"]),textarea,[contenteditable="true"],[contenteditable=""]',
      );
      if (nested) target = nested;
    }
  }

  if (!target) return { ok: false };
  if (target instanceof HTMLElement) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }

  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const proto =
      target instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    const setNativeValue = (val: string) => {
      if (setter) setter.call(target, val);
      else target.value = val;
    };

    let nextValue: string;
    if (input.clear) {
      nextValue = input.text;
    } else {
      const start = target.selectionStart;
      const end = target.selectionEnd;
      if (typeof start === "number" && typeof end === "number") {
        nextValue = target.value.slice(0, start) + input.text + target.value.slice(end);
      } else {
        nextValue = target.value + input.text;
      }
    }

    try {
      target.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          data: input.text,
          inputType: input.clear ? "insertReplacementText" : "insertText",
        }),
      );
    } catch {
      // InputEvent constructor may reject on some older engines
    }
    setNativeValue(nextValue);
    try {
      target.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: input.text,
          inputType: "insertText",
        }),
      );
    } catch {
      target.dispatchEvent(new Event("input", { bubbles: true }));
    }
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  }

  if ((target as HTMLElement).isContentEditable) {
    const editable = target as HTMLElement;
    if (input.clear) {
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(editable);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (!document.execCommand("delete")) {
          editable.textContent = "";
        }
      } catch {
        editable.textContent = "";
      }
    }
    if (input.text.length > 0) {
      let inserted = false;
      try {
        inserted = document.execCommand("insertText", false, input.text);
      } catch {
        inserted = false;
      }
      if (!inserted) {
        editable.textContent = (editable.textContent || "") + input.text;
        try {
          editable.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              data: input.text,
              inputType: "insertText",
            }),
          );
        } catch {
          editable.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    } else if (input.clear) {
      editable.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return { ok: true };
  }

  return { ok: false };
}

function performKeyPressInPage(input: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): void {
  const keyMap: Record<string, { code: string; keyCode: number }> = {
    Enter: { code: "Enter", keyCode: 13 },
    Tab: { code: "Tab", keyCode: 9 },
    Escape: { code: "Escape", keyCode: 27 },
    Backspace: { code: "Backspace", keyCode: 8 },
    Delete: { code: "Delete", keyCode: 46 },
    " ": { code: "Space", keyCode: 32 },
    Space: { code: "Space", keyCode: 32 },
    ArrowUp: { code: "ArrowUp", keyCode: 38 },
    ArrowDown: { code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { code: "ArrowRight", keyCode: 39 },
    Home: { code: "Home", keyCode: 36 },
    End: { code: "End", keyCode: 35 },
    PageUp: { code: "PageUp", keyCode: 33 },
    PageDown: { code: "PageDown", keyCode: 34 },
  };
  const key = input.key === "Space" ? " " : input.key;
  const mapped = keyMap[input.key] ?? keyMap[key];
  const code =
    mapped?.code ??
    (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^[0-9]$/.test(key) ? `Digit${key}` : key);
  const keyCode = mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

  const target =
    (document.activeElement as HTMLElement | null) ?? document.body ?? document.documentElement;
  if (!target) return;

  const init: KeyboardEventInit = {
    key,
    code,
    keyCode,
    which: keyCode,
    bubbles: true,
    cancelable: true,
    composed: true,
    altKey: input.altKey,
    ctrlKey: input.ctrlKey,
    metaKey: input.metaKey,
    shiftKey: input.shiftKey,
  };

  const downEvent = new KeyboardEvent("keydown", init);
  const notPrevented = target.dispatchEvent(downEvent);
  if (key === "Enter" || key.length === 1) {
    target.dispatchEvent(new KeyboardEvent("keypress", init));
  }

  if (notPrevented) {
    if ((input.metaKey || input.ctrlKey) && key.toLowerCase() === "a") {
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
      } else if (target.isContentEditable) {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(target);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } else if (key === "Enter") {
      if (
        target instanceof HTMLInputElement &&
        target.type !== "button" &&
        target.type !== "checkbox" &&
        target.type !== "radio"
      ) {
        const form = target.form;
        if (form) {
          if (typeof form.requestSubmit === "function") {
            try {
              form.requestSubmit();
            } catch {
              form.submit();
            }
          } else {
            form.submit();
          }
        }
      } else if (
        target.tagName === "BUTTON" ||
        target.tagName === "A" ||
        target.getAttribute("role") === "button" ||
        target.getAttribute("role") === "link"
      ) {
        target.click();
      }
    } else if (
      key === " " &&
      (target.tagName === "BUTTON" || target.getAttribute("role") === "button")
    ) {
      target.click();
    } else if (key === "Backspace") {
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? target.value.length;
        const nextVal =
          start !== end
            ? target.value.slice(0, start) + target.value.slice(end)
            : start > 0
              ? target.value.slice(0, start - 1) + target.value.slice(start)
              : target.value;
        const proto =
          target instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(target, nextVal);
        else target.value = nextVal;
        target.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else if (key === "Tab") {
      const focusables = Array.from(
        document.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (focusables.length > 0) {
        const idx = focusables.indexOf(target);
        const nextIdx = input.shiftKey
          ? idx <= 0
            ? focusables.length - 1
            : idx - 1
          : (idx + 1) % focusables.length;
        focusables[nextIdx]?.focus();
      }
    } else if (
      !(target instanceof HTMLInputElement) &&
      !(target instanceof HTMLTextAreaElement) &&
      !target.isContentEditable
    ) {
      if (key === "PageDown")
        window.scrollBy({ top: Math.round(window.innerHeight * 0.85), behavior: "instant" });
      else if (key === "PageUp")
        window.scrollBy({ top: -Math.round(window.innerHeight * 0.85), behavior: "instant" });
      else if (key === "ArrowDown") window.scrollBy({ top: 80, behavior: "instant" });
      else if (key === "ArrowUp") window.scrollBy({ top: -80, behavior: "instant" });
      else if (key === "Home") window.scrollTo({ top: 0, behavior: "instant" });
      else if (key === "End")
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    }
  }

  target.dispatchEvent(new KeyboardEvent("keyup", init));
}

function performScrollInPage(x: number, y: number, deltaX: number, deltaY: number): void {
  const hit = document.elementFromPoint(x, y);
  if (hit && typeof WheelEvent === "function") {
    hit.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        deltaX,
        deltaY,
      }),
    );
  }
  let el: Element | null = hit;
  while (el && el !== document.documentElement && el !== document.body) {
    const st = window.getComputedStyle(el);
    const canY =
      deltaY !== 0 &&
      el.scrollHeight > el.clientHeight &&
      /(auto|scroll|overlay)/.test(st.overflowY);
    const canX =
      deltaX !== 0 && el.scrollWidth > el.clientWidth && /(auto|scroll|overlay)/.test(st.overflowX);
    if (canY || canX) {
      const prevTop = el.scrollTop;
      const prevLeft = el.scrollLeft;
      el.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
      if (el.scrollTop !== prevTop || el.scrollLeft !== prevLeft) return;
    }
    el = el.parentElement;
  }
  window.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
}

function performSelectInPage(input: {
  refId?: string;
  cssSelector?: string;
  wanted: ReadonlyArray<string>;
}): { ok: true; selected: Array<string> } | { ok: false; error: string } {
  let el: Element | null = null;
  if (input.refId) {
    const registry = (window as unknown as Record<string, unknown>)["__t3DomRefs__"] as
      | { map?: Map<string, Element> }
      | undefined;
    const candidate = registry?.map?.get(input.refId) ?? null;
    if (candidate?.isConnected) el = candidate;
  } else if (input.cssSelector) {
    try {
      el = document.querySelector(input.cssSelector);
    } catch {
      el = null;
    }
  }
  if (!el) return { ok: false, error: "Could not resolve <select> element." };
  if (el.tagName !== "SELECT") {
    return { ok: false, error: "Target is not a <select> element." };
  }
  const selectEl = el as HTMLSelectElement;
  const selected: Array<string> = [];
  for (const opt of Array.from(selectEl.options)) {
    const match =
      input.wanted.includes(opt.value) ||
      input.wanted.includes(opt.label) ||
      input.wanted.includes(opt.text.trim());
    opt.selected = match;
    if (match) selected.push(opt.value);
  }
  selectEl.dispatchEvent(new Event("input", { bubbles: true }));
  selectEl.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, selected };
}

interface AuthFormState {
  readonly url: string;
  readonly title: string;
  readonly hasPasswordField: boolean;
  readonly hasOtpField: boolean;
  readonly hasCredentialForm: boolean;
  readonly isAuthUrl: boolean;
}

function inspectAuthFormInPage(): AuthFormState {
  const isVisible = (el: HTMLInputElement | null): boolean => {
    if (!el || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
  const hasPasswordField = inputs.some((el) => (el.type || "").toLowerCase() === "password");
  const hasOtpField = inputs.some((el) => {
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const idName = ((el.name || "") + " " + (el.id || "")).toLowerCase();
    return (
      ac.includes("one-time-code") ||
      /(^|[^a-z])(otp|totp|2fa|mfa|passcode|verification.?code)([^a-z]|$)/i.test(idName)
    );
  });
  const url = location.href || "";
  const host = (location.hostname || "").toLowerCase();
  const pathAndQuery = (location.pathname || "") + (location.search || "");
  const isAuthUrl =
    /^(accounts|login|signin|auth|sso|id)\./i.test(host) ||
    /(\/|^|[?&])(login|log-in|signin|sign-in|auth|oauth|sso|challenge|2fa|mfa|verify|otp|two-factor|checkpoint|session|consent)(\/|\b|$)/i.test(
      pathAndQuery,
    );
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
}

function focusCredentialFieldInPage(): boolean {
  const isVisible = (el: HTMLInputElement | null): boolean => {
    if (!el || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  };
  const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
  const isEmpty = (el: HTMLInputElement) => !el.value || el.value.trim().length === 0;
  const pick = (pred: (el: HTMLInputElement) => boolean) =>
    inputs.find((el) => isEmpty(el) && pred(el)) || inputs.find(pred);
  const target =
    pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("one-time-code")) ||
    pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("webauthn")) ||
    pick((el) => {
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      const t = (el.type || "").toLowerCase();
      const idName = ((el.name || "") + " " + (el.id || "")).toLowerCase();
      return (
        t === "email" || ac.includes("username") || /(user|email|login|identifier)/i.test(idName)
      );
    }) ||
    pick((el) => (el.type || "").toLowerCase() === "password");
  if (!target) return false;
  target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
  const r = target.getBoundingClientRect();
  const cx = Math.round(r.left + Math.min(r.width * 0.5, 48));
  const cy = Math.round(r.top + r.height * 0.5);
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: cx,
    clientY: cy,
    button: 0,
    buttons: 1,
    detail: 1,
  };
  if (typeof PointerEvent === "function") {
    target.dispatchEvent(
      new PointerEvent("pointerdown", { ...init, pointerType: "mouse", isPrimary: true }),
    );
  }
  target.dispatchEvent(new MouseEvent("mousedown", init));
  if (typeof PointerEvent === "function") {
    target.dispatchEvent(
      new PointerEvent("pointerup", { ...init, buttons: 0, pointerType: "mouse", isPrimary: true }),
    );
  }
  target.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
  target.click();
  return true;
}

export class DomEngine {
  private readonly callbacks: CdpEngineCallbacks;
  private readonly tabsByExternalId = new Map<string, DomTabRuntime>();
  private readonly tabsByChromeId = new Map<number, DomTabRuntime>();
  private readonly approvals = new Map<string, PendingOriginApprovalRecord>();
  private readonly annotatorNonces = new Map<
    number,
    { readonly nonce: string; readonly expiresAtMs: number }
  >();
  private readonly refNamespace = crypto.randomUUID().slice(0, 6);
  private snapshotCounter = 0;
  private platformOs = "linux";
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

  private getTabStorage(): chrome.storage.StorageArea {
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

  private createRuntime(record: OwnedTabRecord): DomTabRuntime {
    return {
      record,
      activeOps: 0,
      lastOpEndedMs: 0,
      screencastEnabled: false,
      screencastLeaseTimer: null,
      screencastIntervalTimer: null,
      screencastInFlight: false,
      annotating: false,
      queue: Promise.resolve(),
      loading: false,
      navVersion: 1,
      generation: 1,
      assignedGroupId: null,
      suppressGroupDetachUntilMs: 0,
      refs: new Map(),
      pendingApprovalWaiters: new Map(),
      handoffWaiter: null,
      autoAllowOrigins: false,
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
      if (rt.activeOps > 0 || rt.screencastEnabled || rt.annotating) return true;
    }
    return false;
  }

  getTabByChromeId(chromeTabId: number): OwnedTabRecord | null {
    return this.tabsByChromeId.get(chromeTabId)?.record ?? null;
  }

  handleDebuggerEvent(
    _source: { readonly tabId?: number },
    _method: string,
    _params: Record<string, unknown>,
  ): void {
    // No-op in DOM WebExtension engine.
  }

  handleDebuggerDetach(_source: { readonly tabId?: number }, _reason: string): void {
    // No-op in DOM WebExtension engine.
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

  handleChromeTabUpdated(
    chromeTabId: number,
    changeInfo: { readonly groupId?: number; readonly url?: string; readonly title?: string },
  ): void {
    if (typeof changeInfo.groupId === "number") {
      const rt = this.tabsByChromeId.get(chromeTabId);
      if (rt) {
        if (Date.now() < rt.suppressGroupDetachUntilMs) {
          if (changeInfo.groupId >= 0) rt.assignedGroupId = changeInfo.groupId;
        } else if (changeInfo.groupId === -1 && rt.assignedGroupId !== null) {
          rt.assignedGroupId = null;
          void this.releaseOwnedTab(rt);
          return;
        } else if (changeInfo.groupId >= 0) {
          rt.assignedGroupId = changeInfo.groupId;
        }
      }
    }
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;

    const status = (changeInfo as { status?: string }).status;
    if (status === "loading") {
      rt.loading = true;
    } else if (status === "complete") {
      rt.loading = false;
      // Re-inject HUD after top-level navigation finishes so the floating pill persists seamlessly.
      void this.updateHud(rt, {
        mode: rt.record.paused ? "paused" : "active",
        status: rt.record.paused
          ? rt.record.handoffReason
            ? "Your turn"
            : "You have control"
          : (rt.record.lastAction ?? "T3 Agent"),
        clearHighlight: true,
      }).catch(() => {});
    }

    let changed = false;
    if (
      typeof changeInfo.url === "string" &&
      changeInfo.url.length > 0 &&
      changeInfo.url !== rt.record.url
    ) {
      rt.navVersion++;
      rt.generation++;
      rt.refs.clear();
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

  handleExternalTabUpdated(
    chromeTabId: number,
    changeInfo: { readonly groupId?: number; readonly url?: string; readonly title?: string },
  ): void {
    this.handleChromeTabUpdated(chromeTabId, changeInfo);
  }

  handleChromeTabRemoved(chromeTabId: number): void {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    this.stopScreencastTimers(rt);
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
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(chromeTabId);
    void this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  handleChromeTabCreated(tab: chrome.tabs.Tab): void {
    if (tab.id === undefined) return;
    if (this.tabsByChromeId.has(tab.id)) return;
    const now = Date.now();
    // Adopt popups/target="_blank" tabs opened directly by an active (non-paused) owned tab.
    const opener =
      tab.openerTabId !== undefined ? this.tabsByChromeId.get(tab.openerTabId) : undefined;
    if (
      !opener ||
      opener.record.paused ||
      opener.lastOpEndedMs === 0 ||
      now - opener.lastOpEndedMs > POPUP_ADOPT_WINDOW_MS
    ) {
      return;
    }
    opener.lastOpEndedMs = 0;

    const externalTabId = `ext:${tab.id}:${crypto.randomUUID().slice(0, 8)}`;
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
    void chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
    if (tab.active) {
      const entry = this.activeTabByWindow.get(windowId);
      const prevTabId = entry?.current === tab.id ? entry.previous : entry?.current;
      if (prevTabId !== undefined && prevTabId !== tab.id) {
        void chrome.tabs.update(prevTabId, { active: true }).catch(() => {});
      }
    }
    void this.syncTabGroupVisual(runtime);
    void this.persistOwnedTabs();
    this.callbacks.onStateChanged(opener.record.environmentId);
  }

  handleTurnEnded(environmentId: string, threadId: string): void {
    for (const rt of this.tabsByExternalId.values()) {
      if (
        rt.record.environmentId === environmentId &&
        rt.record.threadId === threadId &&
        !rt.record.paused
      ) {
        rt.record = { ...rt.record, lastAction: "Agent done" };
        void this.updateHud(rt, {
          mode: "done",
          status: "Agent done",
          clearHighlight: true,
        }).catch(() => {});
        this.callbacks.onStateChanged(environmentId);
      }
    }
  }

  async handleHudAction(
    chromeTabId: number,
    payload: { readonly action?: unknown; readonly nonce?: unknown },
  ): Promise<void> {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    if (typeof payload.nonce !== "string" || payload.nonce !== rt.hudNonce) return;
    const action = payload.action;
    if (action === "take-control" || action === "resume" || action === "stop") {
      await this.handleControl({
        environmentId: rt.record.environmentId,
        tabId: rt.record.externalTabId,
        action,
      });
    } else if (action === "annotate") {
      await this.startAnnotationByChromeTabId(chromeTabId).catch(() => {});
    }
  }

  async setHudVisibleByChromeTabId(chromeTabId: number, visible: boolean): Promise<void> {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return;
    await this.setHudVisible(rt, visible);
  }

  private async updateHud(rt: DomTabRuntime, update: HudUpdate): Promise<void> {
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
    await execInTab(rt.record.chromeTabId, applyDomHudUpdateInPage, [enriched]).catch(() => {});
  }

  private async setHudVisible(rt: DomTabRuntime, visible: boolean): Promise<void> {
    await execInTab(rt.record.chromeTabId, setDomHudVisibilityInPage, [visible]).catch(() => {});
  }

  private async removeHud(rt: DomTabRuntime): Promise<void> {
    await execInTab(rt.record.chromeTabId, removeDomHudInPage, []).catch(() => {});
  }

  private async findTargetWindowId(incognito: boolean): Promise<number | undefined> {
    try {
      const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      if (lastFocused?.id !== undefined && Boolean(lastFocused.incognito) === incognito) {
        return lastFocused.id;
      }
    } catch {
      // ignore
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

  private async syncTabGroupVisual(rt: DomTabRuntime): Promise<void> {
    if (typeof chrome.tabs.group !== "function") return;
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
      if (typeof chrome.tabGroups?.update === "function") {
        await chrome.tabGroups.update(groupId, {
          title: paused ? "T3 · Yours" : "T3 Agent",
          color: paused ? "yellow" : "blue",
        });
      }
    } catch {
      rt.assignedGroupId = null;
    } finally {
      rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    }
  }

  async startAnnotationByChromeTabId(chromeTabId: number): Promise<boolean> {
    const rt = this.tabsByChromeId.get(chromeTabId);
    if (!rt) return false;
    rt.annotating = true;
    const nonce = crypto.randomUUID();
    this.annotatorNonces.set(chromeTabId, { nonce, expiresAtMs: Date.now() + 10 * 60_000 });
    await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
    await execInTab(rt.record.chromeTabId, launchInPageAnnotator, [
      {
        mode: "runtime" as const,
        nonce,
        environmentId: rt.record.environmentId,
        threadId: rt.record.threadId === SHARED_HANDOVER_THREAD_ID ? null : rt.record.threadId,
        tabId: rt.record.externalTabId,
      },
    ]);
    return true;
  }

  verifyAnnotatorNonce(chromeTabId: number, nonce: string, consume: boolean): boolean {
    const entry = this.annotatorNonces.get(chromeTabId);
    if (!entry || entry.nonce !== nonce || Date.now() > entry.expiresAtMs) {
      return false;
    }
    if (consume) {
      this.annotatorNonces.delete(chromeTabId);
      const rt = this.tabsByChromeId.get(chromeTabId);
      if (rt) rt.annotating = false;
    }
    return true;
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
        existing.record = { ...existing.record, paused: false, handoffReason: null };
        await this.syncTabGroupVisual(existing);
        await this.updateHud(existing, { mode: "active", status: "Shared with T3 Agent" });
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
    runtime.autoAllowOrigins = false;
    this.tabsByExternalId.set(externalTabId, runtime);
    this.tabsByChromeId.set(chromeTabId, runtime);
    await chrome.tabs.update(chromeTabId, { autoDiscardable: false }).catch(() => {});
    await this.syncTabGroupVisual(runtime);
    await syncTabLoopbackBlockRule(chromeTabId, !policy.loopbackShared);

    try {
      const liveMeta = await execInTab(
        chromeTabId,
        () => ({ url: location.href || "", title: document.title || "" }),
        [],
      ).catch(() => undefined);
      const liveUrl = liveMeta?.url || runtime.record.url || "about:blank";
      const liveTitle = liveMeta?.title || runtime.record.title;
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

  private stopScreencastTimers(rt: DomTabRuntime): void {
    rt.screencastEnabled = false;
    if (rt.screencastLeaseTimer) {
      clearTimeout(rt.screencastLeaseTimer);
      rt.screencastLeaseTimer = null;
    }
    if (rt.screencastIntervalTimer) {
      clearInterval(rt.screencastIntervalTimer);
      rt.screencastIntervalTimer = null;
    }
  }

  async releaseOwnedTab(rt: DomTabRuntime): Promise<void> {
    this.stopScreencastTimers(rt);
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
    await this.removeHud(rt);
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(rt.record.chromeTabId);
    this.annotatorNonces.delete(rt.record.chromeTabId);
    await syncTabLoopbackBlockRule(rt.record.chromeTabId, false);
    rt.suppressGroupDetachUntilMs = Date.now() + 1_200;
    rt.assignedGroupId = null;
    if (typeof chrome.tabs.ungroup === "function") {
      await chrome.tabs.ungroup([rt.record.chromeTabId]).catch(() => {});
    }
    await chrome.tabs.update(rt.record.chromeTabId, { autoDiscardable: true }).catch(() => {});
    if (!rt.record.handedOverByUser) {
      await chrome.tabs.update(rt.record.chromeTabId, { muted: false }).catch(() => {});
    }
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  async closeOwnedTab(rt: DomTabRuntime): Promise<void> {
    this.stopScreencastTimers(rt);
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
    this.tabsByExternalId.delete(rt.record.externalTabId);
    this.tabsByChromeId.delete(rt.record.chromeTabId);
    this.annotatorNonces.delete(rt.record.chromeTabId);
    await syncTabLoopbackBlockRule(rt.record.chromeTabId, false);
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

  private async allocateTab(input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly agentSessionId: string | null;
    readonly incognito: boolean;
    readonly autoAllowOrigins: boolean;
  }): Promise<DomTabRuntime> {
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
            ? "Could not open a Private/Incognito agent window. Allow the extension in Private Windows."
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
    // Keep separate calls because Firefox rejects unknown properties like autoDiscardable.
    await chrome.tabs.update(chromeTab.id!, { muted: true }).catch(() => {});
    await chrome.tabs.update(chromeTab.id!, { autoDiscardable: false }).catch(() => {});
    await this.syncTabGroupVisual(runtime);
    await syncTabLoopbackBlockRule(
      chromeTab.id!,
      !this.callbacks.getEnvPolicy(input.environmentId).loopbackShared,
    );
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(input.environmentId);
    return runtime;
  }

  private isOriginAllowed(rt: DomTabRuntime, origin: string): boolean {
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
    rt: DomTabRuntime,
    origin: string,
    url: string,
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
    }
    this.callbacks.onStateChanged(record.environmentId);
  }

  async resolveApproval(
    approvalId: string,
    decision: "allow-thread" | "allow-always" | "deny",
  ): Promise<void> {
    await this.resolveOriginApproval(approvalId, decision);
  }

  async syncEnvFullAccess(environmentId: string, allowAllOrigins: boolean): Promise<void> {
    for (const rt of this.tabsByExternalId.values()) {
      if (rt.record.environmentId !== environmentId) continue;
      if (!allowAllOrigins) rt.autoAllowOrigins = false;
      await this.updateHud(rt, {}).catch(() => {});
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
        await this.updateHud(rt, { mode: "paused", status: "Your turn", clearHighlight: true });
        await this.syncTabGroupVisual(rt);
        await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
        await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
      } else if (input.action === "resume") {
        rt.record = { ...rt.record, paused: false, handoffReason: null, lastAction: "T3 Agent" };
        await this.updateHud(rt, { mode: "active", status: "T3 Agent" });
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
    if (!input.enabled) {
      this.stopScreencastTimers(rt);
      return;
    }
    const wasEnabled = rt.screencastEnabled;
    rt.screencastEnabled = true;
    const leaseMs = Math.max(
      5_000,
      Math.min(input.leaseMs ?? DEFAULT_SCREENCAST_LEASE_MS, 120_000),
    );
    rt.screencastLeaseTimer = setTimeout(() => {
      this.stopScreencastTimers(rt);
    }, leaseMs);
    if (wasEnabled && rt.screencastIntervalTimer) return;

    const captureFrame = async (): Promise<void> => {
      if (!rt.screencastEnabled || rt.screencastInFlight) return;
      if (typeof chrome.tabs.captureVisibleTab !== "function") return;
      rt.screencastInFlight = true;
      try {
        // Only capture when our owned tab is active in its window — never leak pixels from an unowned tab.
        const tab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
        if (!tab?.active || tab.windowId === undefined) return;
        const dataUrl = await chrome.tabs
          .captureVisibleTab(tab.windowId, { format: "jpeg", quality: 60 })
          .catch(() => null);
        if (!dataUrl || !rt.screencastEnabled) return;
        const base64 = dataUrl.replace(/^data:image\/(?:jpeg|jpg|png);base64,/i, "");
        if (!base64) return;
        const viewport = await this.getViewportMetrics(rt);
        const shrunk = await downscaleImageBase64(
          base64,
          "image/jpeg",
          MAX_SCREENSHOT_WIDTH,
          viewport.width,
          viewport.height,
        );
        this.callbacks.onFrame({
          environmentId: rt.record.environmentId,
          threadId: rt.record.threadId,
          tabId: rt.record.externalTabId,
          dataBase64: shrunk.dataBase64,
          width: shrunk.width,
          height: shrunk.height,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
        });
      } finally {
        rt.screencastInFlight = false;
      }
    };

    void captureFrame();
    rt.screencastIntervalTimer = setInterval(() => {
      void captureFrame();
    }, SCREENCAST_INTERVAL_MS);
  }

  private async getViewportMetrics(rt: DomTabRuntime): Promise<{ width: number; height: number }> {
    const res = await execInTab(
      rt.record.chromeTabId,
      () => ({
        width: Math.max(1, Math.round(window.innerWidth || 1280)),
        height: Math.max(1, Math.round(window.innerHeight || 800)),
      }),
      [],
    ).catch(() => undefined);
    return res ?? { width: 1280, height: 800 };
  }

  private resolveThreadTab(
    environmentId: string,
    threadId: string,
    tabId?: string,
    claimHandover = true,
  ): DomTabRuntime | null {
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

  private async runOnTab<T>(
    rt: DomTabRuntime,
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
        const liveTab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
        if (!liveTab) {
          throw makeOpError("PreviewAutomationTabNotFoundError", "The browser tab was closed.");
        }
        const currentUrl = liveTab.url ?? rt.record.url ?? "about:blank";
        if (currentUrl !== rt.record.url) {
          rt.record = {
            ...rt.record,
            url: currentUrl,
            origin: parseNavigableOrigin(currentUrl)?.origin ?? null,
            ...(liveTab.title ? { title: liveTab.title } : {}),
          };
        }
        if (!options?.skipOriginCheck && currentUrl && currentUrl !== "about:blank") {
          const hardBlock = checkHardBlockedUrl(currentUrl, {
            blockedOrigins: this.callbacks.getBlockedOrigins(),
            loopbackShared: policy.loopbackShared,
          });
          if (hardBlock !== null) {
            throw makeOpError("PreviewAutomationExecutionError", hardBlock);
          }
          const parsed = parseNavigableOrigin(currentUrl);
          if (parsed && !this.isOriginAllowed(rt, parsed.origin)) {
            const approved = await this.requestOriginApproval(rt, parsed.origin, currentUrl);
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
    rt: DomTabRuntime | null,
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
    const liveTab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
    const viewport = await this.getViewportMetrics(rt);
    const title = liveTab?.title ?? rt.record.title ?? "";
    const url = liveTab?.url ?? rt.record.url;
    rt.record = {
      ...rt.record,
      title,
      ...(url ? { url, origin: parseNavigableOrigin(url)?.origin ?? rt.record.origin } : {}),
    };
    return {
      available: true,
      visible: rt.record.visible,
      tabId: rt.record.externalTabId,
      url: rt.record.url,
      title,
      loading: rt.loading,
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

  private async navigateTab(rt: DomTabRuntime, rawUrl: string): Promise<void> {
    let url = normalizeInputUrl(rawUrl);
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
    rt.loading = true;
    rt.navVersion++;
    rt.generation++;
    rt.refs.clear();
    await tabsUpdateRaw(rt.record.chromeTabId, { url });
    rt.record = {
      ...rt.record,
      url,
      origin: parsed?.origin ?? null,
    };

    const readyDeadline = Date.now() + 6_000;
    while (Date.now() < readyDeadline) {
      const tab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
      const tabStatus = (tab as { status?: string } | null)?.status;
      if (tab?.url && tab.url !== "about:blank") {
        rt.record = {
          ...rt.record,
          url: tab.url,
          origin: parseNavigableOrigin(tab.url)?.origin ?? rt.record.origin,
          ...(tab.title ? { title: tab.title } : {}),
        };
      }
      if (tabStatus === "complete") {
        rt.loading = false;
        break;
      }
      const readyState = await execInTab(
        rt.record.chromeTabId,
        () => document.readyState,
        [],
      ).catch(() => undefined);
      if (readyState === "interactive" || readyState === "complete") {
        if (readyState === "complete") rt.loading = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    await new Promise((r) => setTimeout(r, 180));
    await this.updateHud(rt, { mode: "active", status: `Viewing ${hostLabel}`, scan: true });
    await this.persistOwnedTabs();
    this.callbacks.onStateChanged(rt.record.environmentId);
  }

  private async captureTabPng(rt: DomTabRuntime): Promise<string | null> {
    if (typeof chrome.tabs.captureVisibleTab !== "function") return null;
    const ownedTab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
    if (!ownedTab || ownedTab.windowId === undefined) return null;
    const windowId = ownedTab.windowId;
    let previousActiveTabId: number | undefined;
    let activatedTemporarily = false;

    if (!ownedTab.active) {
      const activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
      const prevInWindow = activeTabs.find(
        (t) => t.windowId === windowId && t.id !== undefined && t.id !== rt.record.chromeTabId,
      );
      previousActiveTabId = prevInWindow?.id;
      try {
        await chrome.tabs.update(rt.record.chromeTabId, { active: true });
        activatedTemporarily = true;
        await new Promise((r) => setTimeout(r, 110));
      } catch {
        return null;
      }
    }

    await this.setHudVisible(rt, false);
    // Give the compositor one frame to hide the HUD pill cleanly before capture.
    await new Promise((r) => setTimeout(r, 35));

    try {
      const verified = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
      if (!verified?.active) return null;
      const dataUrl = await Promise.race([
        chrome.tabs.captureVisibleTab(windowId, { format: "png" }).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
      ]);
      if (!dataUrl) return null;
      return dataUrl.replace(/^data:image\/png;base64,/i, "");
    } finally {
      await this.setHudVisible(rt, true);
      if (activatedTemporarily && previousActiveTabId !== undefined) {
        await chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => {});
      }
    }
  }

  private async takeSnapshot(
    rt: DomTabRuntime,
    input: { pixelsRequired?: boolean; fullScreenshot?: boolean },
  ): Promise<Record<string, unknown>> {
    await this.updateHud(rt, { mode: "active", status: "Reading page…", scan: true });
    const gen = `${this.refNamespace}-${(++this.snapshotCounter).toString(36)}`;
    const extracted = await execInTab(rt.record.chromeTabId, extractDomSnapshotInPage, [
      gen,
      MAX_SNAPSHOT_CHARS,
    ]).catch(() => undefined);

    rt.refs.clear();
    if (extracted) {
      for (const item of extracted.refs) {
        rt.refs.set(item.refId, {
          role: item.role,
          name: item.name,
          navVersion: rt.navVersion,
        });
      }
    }

    const liveTab = await chrome.tabs.get(rt.record.chromeTabId).catch(() => null);
    const url = extracted?.url || liveTab?.url || rt.record.url || "about:blank";
    const title = extracted?.title || liveTab?.title || rt.record.title || "";
    const visibleText = sanitizeDataUrls(extracted?.visibleText ?? "");
    const widthInt = Math.max(1, Math.round(extracted?.viewportWidth ?? 1280));
    const heightInt = Math.max(1, Math.round(extracted?.viewportHeight ?? 800));
    rt.record = {
      ...rt.record,
      url,
      title,
      origin: parseNavigableOrigin(url)?.origin ?? rt.record.origin,
    };

    const base: Record<string, unknown> = {
      url,
      title,
      loading: rt.loading,
      visibleText,
      accessibilityTree: (extracted?.lines ?? []).join("\n"),
      consoleEntries: [],
      networkEntries: [],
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

    const capturedBase64 = await this.captureTabPng(rt);
    if (!capturedBase64) {
      return {
        ...base,
        screenshot: { width: widthInt, height: heightInt },
      };
    }

    const shrunk = await downscaleImageBase64(
      capturedBase64,
      "image/png",
      MAX_SCREENSHOT_WIDTH,
      widthInt,
      heightInt,
    );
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
              data: capturedBase64,
              width: widthInt,
              height: heightInt,
            },
          }
        : {}),
    };
  }

  private async resolveTargetPoint(
    rt: DomTabRuntime,
    input: { locator?: string; selector?: string; x?: number; y?: number },
  ): Promise<{
    x: number;
    y: number;
    rect: HudRect;
    label: string;
    viewportWidth: number;
    viewportHeight: number;
    refId?: string;
    cssSelector?: string;
  }> {
    const locator = input.locator?.trim();
    let refId: string | undefined;
    let cssSelector: string | undefined;

    if (typeof input.x === "number" && typeof input.y === "number") {
      // coordinates take precedence when no locator/selector
    } else if (locator?.startsWith("aria-ref=")) {
      refId = locator.slice("aria-ref=".length).trim();
      const meta = rt.refs.get(refId);
      if (!meta || meta.navVersion !== rt.navVersion) {
        throw makeOpError(
          "PreviewAutomationInvalidSelectorError",
          `Stale or unknown aria-ref '${refId}'. Take a fresh preview_snapshot.`,
          { staleRef: true },
        );
      }
    } else {
      cssSelector = input.selector?.trim() ?? locator;
      if (!cssSelector) {
        throw makeOpError(
          "PreviewAutomationInvalidSelectorError",
          "Provide a locator, selector, or x/y coordinates.",
        );
      }
    }

    const res = await execInTab(rt.record.chromeTabId, resolveDomTargetInPage, [
      {
        ...(refId ? { refId } : {}),
        ...(cssSelector ? { cssSelector } : {}),
        ...(typeof input.x === "number" ? { x: input.x } : {}),
        ...(typeof input.y === "number" ? { y: input.y } : {}),
      },
    ]);
    if (!res || !res.found) {
      throw makeOpError(
        "PreviewAutomationInvalidSelectorError",
        res?.reason ?? "Target element could not be resolved.",
        res?.staleRef ? { staleRef: true } : undefined,
      );
    }
    const refMeta = refId ? rt.refs.get(refId) : undefined;
    const label = refMeta?.name || res.label || refMeta?.role || "";
    return {
      x: res.x,
      y: res.y,
      rect: res.rect,
      label,
      viewportWidth: res.viewportWidth,
      viewportHeight: res.viewportHeight,
      ...(refId ? { refId } : {}),
      ...(cssSelector ? { cssSelector } : {}),
    };
  }

  private async inspectAuthFormState(rt: DomTabRuntime): Promise<AuthFormState> {
    const fallbackUrl = rt.record.url ?? "about:blank";
    const fallbackTitle = rt.record.title ?? "";
    const res = await execInTab(rt.record.chromeTabId, inspectAuthFormInPage, []).catch(
      () => undefined,
    );
    return (
      res ?? {
        url: fallbackUrl,
        title: fallbackTitle,
        hasPasswordField: false,
        hasOtpField: false,
        hasCredentialForm: false,
        isAuthUrl: false,
      }
    );
  }

  private async focusCredentialFieldForAutofill(rt: DomTabRuntime): Promise<boolean> {
    const ok = await execInTab(rt.record.chromeTabId, focusCredentialFieldInPage, []).catch(
      () => false,
    );
    return ok === true;
  }

  async handleRequest(input: {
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
  }) {
    return this.executeRequest(input);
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
    const { environmentId, request } = input;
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
            autoAllowOrigins: effectiveAutoAllow,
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
              const expectedNav = rt.navVersion;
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
                highlight: target.rect,
              });
              await new Promise((resolve) => setTimeout(resolve, 220));
              this.callbacks.onPointer({
                environmentId,
                threadId: request.threadId,
                tabId: rt.record.externalTabId,
                phase: "move",
                x: target.x,
                y: target.y,
                viewportWidth: target.viewportWidth,
                viewportHeight: target.viewportHeight,
                ...(target.label ? { targetLabel: target.label } : {}),
              });

              const button = (request.input["button"] as string | undefined) ?? "left";
              const clickCount =
                typeof request.input["clickCount"] === "number" ? request.input["clickCount"] : 1;

              if (op === "click") {
                if (rt.navVersion !== expectedNav) {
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
                  highlight: target.rect,
                });
                this.callbacks.onPointer({
                  environmentId,
                  threadId: request.threadId,
                  tabId: rt.record.externalTabId,
                  phase: "click",
                  x: target.x,
                  y: target.y,
                  viewportWidth: target.viewportWidth,
                  viewportHeight: target.viewportHeight,
                  ...(target.label ? { targetLabel: target.label } : {}),
                });
              }

              await execInTab(rt.record.chromeTabId, performMouseActionInPage, [
                {
                  ...(target.refId ? { refId: target.refId } : {}),
                  ...(target.cssSelector ? { cssSelector: target.cssSelector } : {}),
                  x: target.x,
                  y: target.y,
                  kind: op,
                  button,
                  clickCount,
                },
              ]);
              if (op === "click") {
                rt.lastOpEndedMs = Date.now();
              }
              return {};
            }

            case "type": {
              const text = String(request.input["text"] ?? "");
              const clear = request.input["clear"] === true;
              let refId: string | undefined;
              let cssSelector: string | undefined;
              let clickX: number | undefined;
              let clickY: number | undefined;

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
                refId = target.refId;
                cssSelector = target.cssSelector;
                clickX = target.x;
                clickY = target.y;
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
                  highlight: target.rect,
                });
                await new Promise((resolve) => setTimeout(resolve, 180));
                this.callbacks.onPointer({
                  environmentId,
                  threadId: request.threadId,
                  tabId: rt.record.externalTabId,
                  phase: "click",
                  x: target.x,
                  y: target.y,
                  viewportWidth: target.viewportWidth,
                  viewportHeight: target.viewportHeight,
                  ...(target.label ? { targetLabel: target.label } : {}),
                });
              } else {
                await this.updateHud(rt, { mode: "active", status: "Typing…" });
              }

              await execInTab(rt.record.chromeTabId, performTypeInPage, [
                {
                  ...(refId ? { refId } : {}),
                  ...(cssSelector ? { cssSelector } : {}),
                  ...(clickX !== undefined ? { x: clickX } : {}),
                  ...(clickY !== undefined ? { y: clickY } : {}),
                  text,
                  clear,
                },
              ]);
              return {};
            }

            case "press": {
              const rawKey = String(request.input["key"] ?? "");
              const mods = Array.isArray(request.input["modifiers"])
                ? (request.input["modifiers"] as ReadonlyArray<string>)
                : [];
              const isMac = this.platformOs === "mac";
              let altKey = false;
              let ctrlKey = false;
              let metaKey = false;
              let shiftKey = false;
              for (const mod of mods) {
                const m = mod === "ControlOrMeta" ? (isMac ? "Meta" : "Control") : mod;
                if (m === "Alt") altKey = true;
                if (m === "Control") ctrlKey = true;
                if (m === "Meta") metaKey = true;
                if (m === "Shift") shiftKey = true;
              }
              await this.updateHud(rt, { mode: "active", status: `Pressing ${rawKey}` });
              await execInTab(rt.record.chromeTabId, performKeyPressInPage, [
                { key: rawKey, altKey, ctrlKey, metaKey, shiftKey },
              ]);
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
              await execInTab(rt.record.chromeTabId, performScrollInPage, [
                pt.x,
                pt.y,
                deltaX,
                deltaY,
              ]);
              return {};
            }

            case "select": {
              const values = Array.isArray(request.input["values"])
                ? (request.input["values"] as ReadonlyArray<string>)
                : [];
              const target = await this.resolveTargetPoint(
                rt,
                request.input as { locator?: string; selector?: string },
              );
              await this.updateHud(rt, {
                mode: "active",
                status: target.label ? `Selecting "${target.label.slice(0, 32)}"` : "Selecting…",
                highlight: target.rect,
              });
              const res = await execInTab(rt.record.chromeTabId, performSelectInPage, [
                {
                  ...(target.refId ? { refId: target.refId } : {}),
                  ...(target.cssSelector ? { cssSelector: target.cssSelector } : {}),
                  wanted: values,
                },
              ]);
              if (!res || !res.ok) {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  res?.error ?? "Could not select option on target element.",
                );
              }
              return { selected: res.selected };
            }

            case "evaluate": {
              await this.updateHud(rt, { mode: "active", status: "Inspecting page…" });
              const expression = String(request.input["expression"] ?? "");
              const runEval = async (world?: "MAIN") =>
                execInTab(
                  rt.record.chromeTabId,
                  async (expr: string) => {
                    try {
                      const AsyncFunction = Object.getPrototypeOf(async function () {})
                        .constructor as new (...args: Array<string>) => () => Promise<unknown>;
                      let fn: () => Promise<unknown>;
                      try {
                        fn = new AsyncFunction(`return (${expr});`);
                      } catch {
                        fn = new AsyncFunction(expr);
                      }
                      const value = await fn();
                      return { ok: true as const, value: value === undefined ? null : value };
                    } catch (err) {
                      return {
                        ok: false as const,
                        error: err instanceof Error ? err.message : String(err),
                      };
                    }
                  },
                  [expression],
                  world,
                );

              let evalRes: { ok: true; value: unknown } | { ok: false; error: string } | undefined;
              try {
                evalRes = await runEval("MAIN");
              } catch {
                // Firefox <128 or Safari builds that reject world: "MAIN" fall back to isolated world.
                evalRes = await runEval(undefined);
              }
              if (!evalRes) {
                throw makeOpError(
                  "PreviewAutomationExecutionError",
                  "JavaScript evaluation failed on this page.",
                );
              }
              if (!evalRes.ok) {
                throw makeOpError("PreviewAutomationExecutionError", evalRes.error);
              }
              const serialized = JSON.stringify(evalRes.value ?? null) ?? "null";
              if (serialized.length > 64_000) {
                throw makeOpError(
                  "PreviewAutomationResultTooLargeError",
                  "Evaluation result exceeded 64 KB limit.",
                  { maximumBytes: 64_000 },
                );
              }
              rt.lastOpEndedMs = Date.now();
              return evalRes.value ?? null;
            }

            case "waitFor": {
              const deadline = Date.now() + Math.min(request.timeoutMs, 30_000);
              const text = typeof request.input["text"] === "string" ? request.input["text"] : null;
              const selector =
                typeof request.input["selector"] === "string"
                  ? request.input["selector"]
                  : typeof request.input["locator"] === "string" &&
                      !request.input["locator"].startsWith("aria-ref=")
                    ? request.input["locator"]
                    : null;
              const urlPattern =
                typeof request.input["urlIncludes"] === "string"
                  ? request.input["urlIncludes"]
                  : typeof request.input["url"] === "string"
                    ? request.input["url"]
                    : null;

              while (Date.now() < deadline) {
                const matched = await execInTab(
                  rt.record.chromeTabId,
                  (t: string | null, sel: string | null, u: string | null) => {
                    const textOk = t === null || (document.body?.innerText || "").includes(t);
                    let selOk = true;
                    if (sel !== null) {
                      try {
                        selOk = document.querySelector(sel) !== null;
                      } catch {
                        selOk = false;
                      }
                    }
                    const urlOk = u === null || location.href.includes(u);
                    return textOk && selOk && urlOk;
                  },
                  [text, selector, urlPattern],
                ).catch(() => false);
                if (matched === true) return {};
                await new Promise((r) => setTimeout(r, 150));
              }
              throw makeOpError("PreviewAutomationTimeoutError", "waitFor condition timed out.", {
                timeoutMs: request.timeoutMs,
              });
            }

            case "setColorScheme": {
              const scheme = String(request.input["colorScheme"] ?? "system");
              await execInTab(
                rt.record.chromeTabId,
                (value: string) => {
                  if (document.documentElement) {
                    document.documentElement.style.colorScheme = value === "system" ? "" : value;
                  }
                },
                [scheme],
              ).catch(() => {});
              return { colorScheme: scheme };
            }

            case "dialog": {
              const accept = request.input["accept"] !== false;
              return { handled: false, accept };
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
              await this.updateHud(rt, {
                mode: "paused",
                status: "Your turn",
                clearHighlight: true,
              });
              await this.syncTabGroupVisual(rt);
              await chrome.windows.update(rt.record.windowId, { focused: true }).catch(() => {});
              await chrome.tabs.update(rt.record.chromeTabId, { active: true }).catch(() => {});
              await this.persistOwnedTabs();
              this.callbacks.onStateChanged(rt.record.environmentId);

              // Wait briefly for window focus to settle, then focus/click the credential input so
              // Touch ID / iCloud Passwords / 1Password / Firefox Lockwise autofill prompts automatically.
              await new Promise((r) => setTimeout(r, 150));
              if (rt.record.paused) {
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
                  if (rt.loading) {
                    clearSinceMs = null;
                    return;
                  }
                  polling = true;
                  void this.inspectAuthFormState(rt)
                    .then(async (cur) => {
                      if (settled || !rt.record.paused) return;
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
                const postState = await this.inspectAuthFormState(rt);
                const postLoginOrigin = parseNavigableOrigin(
                  postState.url || rt.record.url || "",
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
                await this.updateHud(rt, { mode: "active", status: "Signed in, resuming…" });
                await this.syncTabGroupVisual(rt);
                await this.persistOwnedTabs();
                this.callbacks.onStateChanged(rt.record.environmentId);
              }
              const resumed = outcome === "user-hand-back" || outcome === "auto-login-detected";
              const finalState = resumed ? await this.inspectAuthFormState(rt) : null;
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
                `Operation '${op}' is not supported by this browser extension host.`,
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
        return {
          ok: false,
          error: error as { _tag: string; message: string; detail?: unknown },
        };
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
