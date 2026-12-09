// In-tab interactive visual HUD for T3 Code agent tabs.
// Mounted in a closed Shadow DOM on document.documentElement (outside document.body,
// aria-hidden on passive layers, pointer-events: auto ONLY on the pill & popover)
// and hidden during model capture and active annotation.

export interface HudRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HudHistoryEntry {
  readonly text: string;
  readonly atMs: number;
}

export interface HudMeta {
  readonly envLabel: string;
  readonly autoAllowOrigins: boolean;
  readonly handedOverByUser: boolean;
  readonly handoffReason?: string | null;
  readonly nonce: string;
  readonly history: ReadonlyArray<HudHistoryEntry>;
}

export interface HudUpdate {
  readonly mode?: "active" | "paused" | "done";
  readonly status?: string;
  readonly cursor?: {
    readonly x: number;
    readonly y: number;
    readonly label?: string;
    readonly click?: boolean;
  };
  readonly highlight?: HudRect;
  readonly clearHighlight?: boolean;
  readonly scan?: boolean;
  readonly meta?: HudMeta;
}

export const HUD_BINDING_NAME = "__t3HudAction";
export const HUD_WORLD_NAME = "t3-agent-hud";
export const HUD_HOST_ATTR = "data-t3-agent-hud";
export const ANNOTATOR_ACTIVE_ATTR = "data-t3-annotator-active";
const HUD_GLOBAL_KEY = "__t3AgentHudCtrl";

export const buildHudUpdateExpression = (update: HudUpdate): string => {
  const payload = JSON.stringify(update);
  return `(() => {
    try {
      const rootEl = document.documentElement;
      if (!rootEl) return;
      const KEY = ${JSON.stringify(HUD_GLOBAL_KEY)};
      const ATTR = ${JSON.stringify(HUD_HOST_ATTR)};
      const ANN_ATTR = ${JSON.stringify(ANNOTATOR_ACTIVE_ATTR)};
      const BINDING = ${JSON.stringify(HUD_BINDING_NAME)};
      let ctrl = window[KEY];
      if (!ctrl || !ctrl.host || !ctrl.host.isConnected) {
        document.querySelectorAll("[" + ATTR + "]").forEach((n) => n.remove());
        const host = document.createElement("div");
        host.setAttribute(ATTR, "1");
        host.style.cssText = "all:initial;direction:ltr;position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:visible;contain:layout style;";
        const shadow = host.attachShadow({ mode: "closed" });

        const style = document.createElement("style");
        style.textContent = \`
          :host {
            color-scheme: dark;
            --t3-font: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
            --t3-bg: #000000;
            --t3-surface: #0d0d0d;
            --t3-hover: rgba(255, 255, 255, 0.05);
            --t3-border: rgba(255, 255, 255, 0.08);
            --t3-input: rgba(255, 255, 255, 0.14);
            --t3-fg: #f5f5f5;
            --t3-muted: #a3a3a3;
            --t3-faint: #808080;
            --t3-primary: oklch(0.571 0.21 264);
            --t3-primary-hover: oklch(0.61 0.21 264);
            --t3-ok: #34d399;
            --t3-warn: #fbbf24;
            --t3-danger: #f87171;
            --t3-danger-bg: rgba(239, 68, 68, 0.12);
            --t3-radius: 8px;
            --t3-radius-sm: 6px;
            --t3-shadow: 0 0 0 1px rgba(0, 0, 0, 0.42), 0 8px 24px rgba(0, 0, 0, 0.52);
            --t3-ease: cubic-bezier(0.22, 1, 0.36, 1);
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
          * { box-sizing: border-box; }
          .frame {
            position: fixed; inset: 0; pointer-events: none;
            box-shadow: inset 0 0 0 1.5px oklch(0.571 0.21 264 / 0.48);
            transition: box-shadow 140ms ease;
          }
          .frame.paused { box-shadow: inset 0 0 0 1.5px rgba(251, 191, 36, 0.56); }
          .frame.done { box-shadow: inset 0 0 0 1.5px rgba(52, 211, 153, 0.34); }
          .scan-bar {
            position: fixed; left: 0; right: 0; top: 0; height: 2px;
            background: linear-gradient(90deg, transparent 0%, var(--t3-primary) 50%, transparent 100%);
            opacity: 0; transform: translateX(-100%); pointer-events: none;
          }
          .box {
            position: fixed; left: 0; top: 0; width: 0; height: 0;
            border: 1.5px solid var(--t3-primary);
            background: oklch(0.571 0.21 264 / 0.1);
            border-radius: 6px; opacity: 0; pointer-events: none;
            transition: opacity 140ms ease, transform 140ms var(--t3-ease), width 140ms ease, height 140ms ease;
          }
          .ripple {
            position: fixed; left: 0; top: 0; width: 26px; height: 26px;
            margin-left: -13px; margin-top: -13px; border-radius: 999px;
            border: 1.5px solid var(--t3-primary);
            background: oklch(0.571 0.21 264 / 0.18);
            opacity: 0; pointer-events: none;
          }
          .cursor {
            position: fixed; left: 0; top: 0; opacity: 0; pointer-events: none;
            will-change: transform;
            transition: transform 240ms var(--t3-ease), opacity 140ms ease;
            display: flex; align-items: flex-start; gap: 4px;
          }
          .cursor-tag {
            margin-top: 22px; margin-left: -4px; max-width: 200px;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            padding: 3px 8px; border-radius: var(--t3-radius-sm);
            background: var(--t3-surface); border: 1px solid var(--t3-input);
            color: var(--t3-fg); font-size: 11px; font-weight: 500; line-height: 1.3;
            box-shadow: var(--t3-shadow);
          }
          .dock {
            position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
            display: flex; flex-direction: column; align-items: center; gap: 8px;
            pointer-events: none;
          }
          .popover {
            width: 308px; max-width: calc(100vw - 24px);
            background: var(--t3-surface);
            border: 1px solid var(--t3-input);
            border-radius: var(--t3-radius);
            color: var(--t3-fg);
            box-shadow: var(--t3-shadow);
            overflow: hidden;
            display: flex; flex-direction: column;
            opacity: 0; transform: translateY(4px);
            visibility: hidden; pointer-events: none;
            transition: opacity 120ms var(--t3-ease), transform 120ms var(--t3-ease), visibility 0s linear 120ms;
          }
          .popover.open {
            opacity: 1; transform: translateY(0);
            visibility: visible; pointer-events: auto;
            transition: opacity 120ms var(--t3-ease), transform 120ms var(--t3-ease), visibility 0s;
          }
          .pop-head {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 9px 12px; border-bottom: 1px solid var(--t3-border);
          }
          .pop-title-wrap {
            display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1;
          }
          .pop-title-stack {
            display: flex; align-items: baseline; gap: 5px; min-width: 0; flex: 1;
          }
          .pop-env {
            font-size: 12px; font-weight: 500; color: var(--t3-fg);
            white-space: nowrap; flex-shrink: 0;
          }
          .pop-host {
            font-size: 11px; color: var(--t3-faint);
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            font-variant-numeric: tabular-nums;
          }
          .pop-mode {
            font-size: 10.5px; font-weight: 500; color: var(--t3-faint);
            white-space: nowrap; flex-shrink: 0;
          }
          .pop-handoff {
            display: none; padding: 8px 12px;
            background: rgba(251, 191, 36, 0.1);
            border-bottom: 1px solid rgba(251, 191, 36, 0.24);
            color: #fde68a; font-size: 11.5px; line-height: 1.4;
          }
          .pop-list {
            padding: 9px 12px; display: flex; flex-direction: column; gap: 5px;
            max-height: 128px; overflow-y: auto;
            scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
          }
          .pop-row {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            font-size: 11.5px; line-height: 1.4; color: var(--t3-muted);
          }
          .pop-row-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          .pop-row-verb { color: var(--t3-faint); }
          .pop-row-target { color: var(--t3-muted); }
          .pop-row-time { font-size: 10.5px; color: var(--t3-faint); flex-shrink: 0; font-variant-numeric: tabular-nums; }
          .pop-footer {
            display: flex; align-items: center; justify-content: space-between; gap: 4px;
            padding: 5px 6px; border-top: 1px solid var(--t3-border);
          }
          .pop-footer-left { display: flex; align-items: center; gap: 4px; }
          .pop-btn {
            appearance: none; height: 26px; padding: 0 6px; border-radius: var(--t3-radius-sm);
            border: 1px solid transparent; background: transparent; color: var(--t3-muted);
            font: 500 11.5px/1 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
            white-space: nowrap; cursor: pointer;
            display: inline-flex; align-items: center; justify-content: center;
            transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
          }
          .pop-btn:hover { background: var(--t3-hover); color: var(--t3-fg); }
          .pop-btn:focus-visible { outline: 2px solid var(--t3-primary); outline-offset: 1px; }
          .pop-btn.primary { background: var(--t3-primary); color: #ffffff; padding: 0 9px; }
          .pop-btn.primary:hover { background: var(--t3-primary-hover); }
          .pop-btn.danger:hover, .pop-btn.danger:focus-visible {
            background: var(--t3-danger-bg); color: var(--t3-danger);
          }
          .pill {
            position: relative;
            overflow: hidden;
            pointer-events: auto; cursor: pointer;
            display: inline-flex; align-items: center; gap: 8px;
            height: 32px; max-width: min(360px, calc(100vw - 32px));
            padding: 0 13px 0 8px; border-radius: 999px;
            background: var(--t3-surface); border: 1px solid var(--t3-input);
            color: var(--t3-fg);
            font: 500 12px/1.2 var(--t3-font);
            box-shadow: var(--t3-shadow);
            transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
          }
          .pill.working {
            border-color: rgba(129, 140, 248, 0.78);
            box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.35), 0 0 22px rgba(99, 102, 241, 0.42), var(--t3-shadow);
          }
          .pill.working .pill-verb { color: rgba(255, 255, 255, 0.84); text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5); }
          .pill.working .pill-target { color: #ffffff; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5); }
          .pill.paused {
            border-color: rgba(251, 191, 36, 0.52);
          }
          .pill.done {
            border-color: rgba(52, 211, 153, 0.44);
          }
          .pill-hue {
            position: absolute;
            inset: -2px;
            width: 300%;
            left: -100%;
            pointer-events: none;
            opacity: 0;
            background: linear-gradient(
              105deg,
              rgba(37, 99, 235, 0.48) 0%,
              rgba(139, 92, 246, 0.68) 24%,
              rgba(236, 72, 153, 0.58) 42%,
              rgba(56, 189, 248, 0.72) 56%,
              rgba(99, 102, 241, 0.66) 76%,
              rgba(37, 99, 235, 0.48) 100%
            );
            will-change: transform;
            transition: opacity 200ms ease;
          }
          .pill.working .pill-hue {
            opacity: 0.92;
            animation: t3-pill-hue 2.4s ease-in-out infinite;
          }
          @keyframes t3-pill-hue {
            0% { transform: translate3d(-33%, 0, 0); }
            50% { transform: translate3d(33%, 0, 0); }
            100% { transform: translate3d(-33%, 0, 0); }
          }
          .pill:hover { border-color: rgba(255, 255, 255, 0.28); }
          .pill:focus-visible { outline: 2px solid var(--t3-primary); outline-offset: 2px; }
          .pill.open { border-color: rgba(255, 255, 255, 0.26); }
          .badge {
            position: relative; z-index: 1;
            width: 18px; height: 18px; border-radius: 5px; overflow: hidden;
            border: 1px solid var(--t3-input); background: #000000;
            display: inline-grid; place-items: center; flex-shrink: 0;
          }
          .dot {
            width: 6px; height: 6px; border-radius: 999px;
            background: var(--t3-primary); flex-shrink: 0;
          }
          .dot.connected { background: var(--t3-ok); }
          .dot.paused { background: var(--t3-warn); }
          .dot.done { background: var(--t3-ok); }
          .pill-text { position: relative; z-index: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          .pill-verb { color: var(--t3-muted); }
          .pill-target { color: var(--t3-fg); }
          @media (prefers-reduced-motion: reduce) {
            *, *::before, *::after { transition-duration: 0.01ms !important; animation: none !important; }
          }
        \`;
        shadow.appendChild(style);

        const frame = document.createElement("div");
        frame.className = "frame";
        frame.setAttribute("aria-hidden", "true");

        const scanBar = document.createElement("div");
        scanBar.className = "scan-bar";
        scanBar.setAttribute("aria-hidden", "true");

        const box = document.createElement("div");
        box.className = "box";
        box.setAttribute("aria-hidden", "true");

        const ripple = document.createElement("div");
        ripple.className = "ripple";
        ripple.setAttribute("aria-hidden", "true");

        const cursor = document.createElement("div");
        cursor.className = "cursor";
        cursor.setAttribute("aria-hidden", "true");

        const svgNS = "http://www.w3.org/2000/svg";
        const arrow = document.createElementNS(svgNS, "svg");
        arrow.setAttribute("width", "22");
        arrow.setAttribute("height", "22");
        arrow.setAttribute("viewBox", "0 0 24 24");
        arrow.style.cssText = "display:block;flex-shrink:0;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.45));transform:translate(-2px,-2px);";
        const arrowPath = document.createElementNS(svgNS, "path");
        arrowPath.setAttribute("d", "M4.5 3.5L19.5 11.2L12.6 13.1L9.6 19.6L4.5 3.5Z");
        arrowPath.setAttribute("fill", "oklch(0.571 0.21 264)");
        arrowPath.setAttribute("stroke", "#ffffff");
        arrowPath.setAttribute("stroke-width", "1.7");
        arrowPath.setAttribute("stroke-linejoin", "round");
        arrow.appendChild(arrowPath);

        const cursorTag = document.createElement("div");
        cursorTag.className = "cursor-tag";
        cursorTag.textContent = "T3";
        cursor.append(arrow, cursorTag);

        const dock = document.createElement("div");
        dock.className = "dock";

        const popover = document.createElement("div");
        popover.className = "popover";
        popover.id = "t3-hud-pop";
        popover.setAttribute("role", "region");
        popover.setAttribute("aria-label", "T3 Agent controls");

        const popHead = document.createElement("div");
        popHead.className = "pop-head";

        const popTitleWrap = document.createElement("div");
        popTitleWrap.className = "pop-title-wrap";
        const popDot = document.createElement("span");
        popDot.className = "dot connected";
        const popTitleStack = document.createElement("div");
        popTitleStack.className = "pop-title-stack";
        const popEnv = document.createElement("span");
        popEnv.className = "pop-env";
        popEnv.textContent = "T3 Code";
        const popHost = document.createElement("span");
        popHost.className = "pop-host";
        popTitleStack.append(popEnv, popHost);
        popTitleWrap.append(popDot, popTitleStack);

        const popModeTag = document.createElement("span");
        popModeTag.className = "pop-mode";
        popModeTag.textContent = "Auto";
        popHead.append(popTitleWrap, popModeTag);

        const popHandoff = document.createElement("div");
        popHandoff.className = "pop-handoff";

        const popList = document.createElement("div");
        popList.className = "pop-list";

        const popFooter = document.createElement("div");
        popFooter.className = "pop-footer";
        const popFooterLeft = document.createElement("div");
        popFooterLeft.className = "pop-footer-left";

        const btnAnnotate = document.createElement("button");
        btnAnnotate.type = "button";
        btnAnnotate.className = "pop-btn";
        btnAnnotate.textContent = "Annotate";

        const btnControl = document.createElement("button");
        btnControl.type = "button";
        btnControl.className = "pop-btn";
        btnControl.textContent = "Take control";

        const btnStop = document.createElement("button");
        btnStop.type = "button";
        btnStop.className = "pop-btn danger";
        btnStop.textContent = "Close tab";

        popFooterLeft.append(btnAnnotate, btnControl);
        popFooter.append(popFooterLeft, btnStop);
        popover.append(popHead, popHandoff, popList, popFooter);

        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "pill working";
        pill.setAttribute("aria-expanded", "false");
        pill.setAttribute("aria-controls", "t3-hud-pop");

        const pillHue = document.createElement("span");
        pillHue.className = "pill-hue";
        pillHue.setAttribute("aria-hidden", "true");

        const badge = document.createElement("span");
        badge.className = "badge";
        const logoSvg = document.createElementNS(svgNS, "svg");
        logoSvg.setAttribute("viewBox", "0 0 128 128");
        logoSvg.setAttribute("width", "16");
        logoSvg.setAttribute("height", "16");
        logoSvg.setAttribute("aria-hidden", "true");
        const logoPath = document.createElementNS(svgNS, "path");
        logoPath.setAttribute(
          "d",
          "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z",
        );
        logoPath.setAttribute("fill", "#ffffff");
        logoSvg.appendChild(logoPath);
        badge.appendChild(logoSvg);

        const pillText = document.createElement("span");
        pillText.className = "pill-text";
        pillText.textContent = "T3 Agent";

        pill.append(pillHue, badge, pillText);
        dock.append(popover, pill);
        shadow.append(frame, scanBar, box, ripple, cursor, dock);
        rootEl.appendChild(host);

        let nonce = "";
        let mode = "active";
        let handedOver = false;
        let currentStatusRaw = "T3 Agent";
        let history = [];
        let pinned = false;
        let hovered = false;
        let hoverCloseTimer = 0;
        let hiddenForCapture = false;

        const renderActionText = (targetEl, raw, verbCls, targetCls) => {
          targetEl.textContent = "";
          const m = raw.match(/^([A-Za-z]+(?:\\s+(?:into|to|on))?)\\s+["“](.+)["”]$/);
          if (m) {
            const verb = document.createElement("span");
            verb.className = verbCls;
            verb.textContent = m[1] + " ";
            const target = document.createElement("span");
            target.className = targetCls;
            target.textContent = m[2];
            targetEl.append(verb, target);
          } else {
            targetEl.textContent = raw;
          }
        };

        const setPillStatus = (raw) => {
          currentStatusRaw = raw;
          renderActionText(pillText, raw, "pill-verb", "pill-target");
          if (pinned || hovered) renderHistory();
        };

        const syncHostVisibility = () => {
          const annotating = rootEl.hasAttribute(ANN_ATTR);
          host.style.display = hiddenForCapture || annotating ? "none" : "";
        };

        const fmtAgo = (atMs) => {
          const sec = Math.max(0, Math.round((Date.now() - atMs) / 1000));
          if (sec < 3) return "now";
          if (sec < 60) return sec + "s";
          return Math.round(sec / 60) + "m";
        };

        const filterHistory = (entries) => {
          const hostName = location.host || "";
          const settled =
            Boolean(currentStatusRaw) &&
            currentStatusRaw !== "T3 Agent" &&
            !currentStatusRaw.startsWith("Opening ");
          const out = [];
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const txt = (entry && typeof entry.text === "string" ? entry.text : "").trim();
            if (!txt || txt === "T3 Agent") continue;
            if (out.length === 0 && txt === currentStatusRaw) continue;
            const prev = out[out.length - 1];
            if (prev && prev.text === txt) continue;
            if (hostName && txt === "Viewing " + hostName) continue;
            if (settled && hostName && txt.startsWith("Opening " + hostName)) continue;
            out.push(entry);
            if (out.length >= 5) break;
          }
          return out;
        };

        const renderHistory = () => {
          const hostName = location.host || location.href;
          popHost.textContent = hostName ? "· " + hostName : "";
          popList.textContent = "";
          const filtered = filterHistory(history);
          if (!filtered.length) {
            popList.style.display = "none";
            return;
          }
          popList.style.display = "flex";
          for (let i = 0; i < filtered.length; i++) {
            const entry = filtered[i];
            const item = document.createElement("div");
            item.className = "pop-row";
            const left = document.createElement("span");
            left.className = "pop-row-text";
            renderActionText(left, entry.text, "pop-row-verb", "pop-row-target");
            const time = document.createElement("span");
            time.className = "pop-row-time";
            time.textContent = fmtAgo(entry.atMs);
            item.append(left, time);
            popList.appendChild(item);
          }
        };

        const syncOpen = () => {
          const open = pinned || hovered;
          popover.classList.toggle("open", open);
          pill.classList.toggle("open", open);
          pill.setAttribute("aria-expanded", String(open));
          if (open) renderHistory();
        };

        const scheduleHoverClose = () => {
          clearTimeout(hoverCloseTimer);
          hoverCloseTimer = setTimeout(() => {
            hovered = false;
            syncOpen();
          }, 160);
        };

        const cancelHoverClose = () => {
          clearTimeout(hoverCloseTimer);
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

        const dispatchAction = (action) => {
          const fn = window[BINDING];
          if (typeof fn === "function" && nonce) {
            fn(JSON.stringify({ nonce, action }));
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

        // Self-heal if an SPA removes documentElement children, and hide while Annotator is active.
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

        const onDocClick = (e) => {
          if (pinned && !e.composedPath().includes(dock)) {
            pinned = false;
            syncOpen();
          }
        };
        const onKeyDown = (e) => {
          if (e.key === "Escape" && (pinned || hovered)) {
            const focusInsidePop = shadow.activeElement && popover.contains(shadow.activeElement);
            pinned = false;
            hovered = false;
            syncOpen();
            if (focusInsidePop) pill.focus();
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
          popDot,
          popEnv,
          popModeTag,
          popHandoff,
          btnControl,
          btnStop,
          pillText,
          setPillStatus,
          boxTimer: 0,
          cursorTimer: 0,
          hasPos: false,
          setCaptureHidden: (hidden) => {
            hiddenForCapture = hidden;
            syncHostVisibility();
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
            popEnv.textContent = meta.envLabel ? meta.envLabel : "T3 Agent";
            popModeTag.textContent = meta.handedOverByUser
              ? "Shared"
              : meta.autoAllowOrigins
                ? "Auto"
                : "Ask";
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
            frame.classList.toggle("paused", nextMode === "paused");
            frame.classList.toggle("done", nextMode === "done");
            pill.classList.toggle("working", nextMode === "active");
            pill.classList.toggle("paused", nextMode === "paused");
            pill.classList.toggle("done", nextMode === "done");
            popDot.classList.toggle("paused", nextMode === "paused");
            popDot.classList.toggle("connected", nextMode !== "paused");
            if (nextMode === "paused") {
              cursor.style.opacity = "0";
              box.style.opacity = "0";
              btnControl.textContent = "Hand back";
              btnControl.classList.add("primary");
            } else if (nextMode === "done") {
              cursor.style.opacity = "0";
              box.style.opacity = "0";
              btnControl.textContent = "Take control";
              btnControl.classList.remove("primary");
            } else {
              btnControl.textContent = "Take control";
              btnControl.classList.remove("primary");
            }
          },
        };
        window[KEY] = ctrl;
      }

      const data = ${payload};
      if (typeof data.status === "string" && data.status.length > 0) {
        ctrl.setPillStatus(data.status);
      }
      if (data.meta) ctrl.applyMeta(data.meta);
      if (data.mode) ctrl.applyMode(data.mode);

      if (data.scan) {
        ctrl.scanBar.getAnimations().forEach((a) => a.cancel());
        ctrl.scanBar.animate(
          [
            { opacity: 0.9, transform: "translateX(-100%)" },
            { opacity: 1, transform: "translateX(0%)" },
            { opacity: 0, transform: "translateX(100%)" },
          ],
          { duration: 480, easing: "cubic-bezier(0.22,1,0.36,1)", iterations: 1 },
        );
      }

      if (data.clearHighlight) {
        clearTimeout(ctrl.boxTimer);
        ctrl.box.style.opacity = "0";
      }

      if (data.highlight) {
        const r = data.highlight;
        clearTimeout(ctrl.boxTimer);
        ctrl.box.style.transform = "translate3d(" + Math.round(r.x - 2) + "px," + Math.round(r.y - 2) + "px,0)";
        ctrl.box.style.width = Math.max(8, Math.round(r.width + 4)) + "px";
        ctrl.box.style.height = Math.max(8, Math.round(r.height + 4)) + "px";
        ctrl.box.style.opacity = "1";
        ctrl.boxTimer = setTimeout(() => {
          ctrl.box.style.opacity = "0";
        }, 1200);
      }

      if (data.cursor) {
        const cx = Math.round(data.cursor.x);
        const cy = Math.round(data.cursor.y);
        clearTimeout(ctrl.cursorTimer);
        if (!ctrl.hasPos) {
          ctrl.hasPos = true;
          ctrl.cursor.style.transition = "opacity 140ms ease";
          ctrl.cursor.style.transform = "translate3d(" + Math.max(20, cx - 90) + "px," + Math.max(20, cy - 60) + "px,0)";
          ctrl.cursor.style.opacity = "1";
          void ctrl.cursor.offsetWidth;
          ctrl.cursor.style.transition = "transform 240ms cubic-bezier(0.22,1,0.36,1),opacity 140ms ease";
        }
        ctrl.cursor.style.opacity = "1";
        ctrl.cursor.style.transform = "translate3d(" + cx + "px," + cy + "px,0)";
        ctrl.cursorTag.textContent = data.cursor.label ? "T3 · " + data.cursor.label : "T3";
        ctrl.cursorTag.style.transform = "";
        const tagW = ctrl.cursorTag.offsetWidth || 120;
        const tagH = ctrl.cursorTag.offsetHeight || 22;
        const finalLeft = cx + 22;
        const finalTop = cy + 22;
        let dx = 0;
        let dy = 0;
        if (finalLeft + tagW > window.innerWidth - 8) {
          dx = window.innerWidth - 8 - (finalLeft + tagW);
        }
        if (finalLeft + dx < 8) {
          dx = 8 - finalLeft;
        }
        if (finalTop + tagH > window.innerHeight - 8) {
          dy = -(tagH + 28);
        }
        if (dx !== 0 || dy !== 0) {
          ctrl.cursorTag.style.transform = "translate3d(" + Math.round(dx) + "px," + Math.round(dy) + "px,0)";
        }

        if (data.cursor.click) {
          ctrl.ripple.getAnimations().forEach((a) => a.cancel());
          ctrl.ripple.style.transform = "translate3d(" + cx + "px," + cy + "px,0) scale(0.4)";
          ctrl.ripple.animate(
            [
              { opacity: 0.9, transform: "translate3d(" + cx + "px," + cy + "px,0) scale(0.45)" },
              { opacity: 0, transform: "translate3d(" + cx + "px," + cy + "px,0) scale(2.0)" },
            ],
            { duration: 360, easing: "cubic-bezier(0.22,1,0.36,1)", iterations: 1 },
          );
        }

        ctrl.cursorTimer = setTimeout(() => {
          ctrl.cursor.style.opacity = "0.55";
        }, 2400);
      }
    } catch {
      // Ignore on pages without a writable document
    }
  })()`;
};

export const buildHudVisibilityExpression = (visible: boolean): string => `(() => {
  try {
    const ctrl = window[${JSON.stringify(HUD_GLOBAL_KEY)}];
    if (ctrl && typeof ctrl.setCaptureHidden === "function") {
      ctrl.setCaptureHidden(${visible ? "false" : "true"});
    } else if (ctrl && ctrl.host) {
      ctrl.host.style.display = ${visible ? '""' : '"none"'};
    }
  } catch {}
})()`;

export const buildHudRemoveExpression = (): string => `(() => {
  try {
    const ctrl = window[${JSON.stringify(HUD_GLOBAL_KEY)}];
    if (ctrl) {
      if (typeof ctrl.cleanup === "function") ctrl.cleanup();
      if (ctrl.host) ctrl.host.remove();
    }
    delete window[${JSON.stringify(HUD_GLOBAL_KEY)}];
    document.querySelectorAll("[${HUD_HOST_ATTR}]").forEach((n) => n.remove());
  } catch {}
})()`;
