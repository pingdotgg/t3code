export interface ExtensionAnnotationDraft {
  readonly id: string;
  readonly pageUrl: string;
  readonly pageTitle: string | null;
  readonly comment: string;
  readonly elements: ReadonlyArray<{
    readonly id: string;
    readonly element: {
      readonly pageUrl: string;
      readonly pageTitle: string | null;
      readonly tagName: string;
      readonly selector: string | null;
      readonly htmlPreview: string;
      readonly componentName: string | null;
      readonly source: null;
      readonly stack: ReadonlyArray<never>;
      readonly styles: string;
      readonly pickedAt: string;
    };
    readonly rect: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
  }>;
  readonly regions: ReadonlyArray<{
    readonly id: string;
    readonly rect: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
  }>;
  readonly strokes: ReadonlyArray<{
    readonly id: string;
    readonly color: string;
    readonly width: number;
    readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>;
    readonly bounds: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };
  }>;
  readonly styleChanges: ReadonlyArray<never>;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly devicePixelRatio: number;
  readonly cropRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly submission: "attach" | "send";
  readonly createdAt: string;
}

export interface AnnotatorLaunchOptions {
  readonly mode: "cdp" | "runtime";
  readonly bindingName?: string;
  readonly nonce?: string;
  readonly environmentId: string;
  readonly threadId: string | null;
  readonly tabId: string | null;
}

/**
 * Self-contained function executed in the target page's isolated world (either via
 * `chrome.scripting.executeScript` or CDP `Runtime.evaluate`). Must not reference
 * outer module closures.
 */
export function launchInPageAnnotator(opts: AnnotatorLaunchOptions): void {
  const HOST_ID = "__t3_annotator_host__";
  const ANN_ACTIVE_ATTR = "data-t3-annotator-active";
  const existing = document.getElementById(HOST_ID);
  if (existing) {
    existing.remove();
  }
  document.documentElement.setAttribute(ANN_ACTIVE_ATTR, "1");

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText =
    "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:auto;font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',system-ui,sans-serif;line-height:1.35;direction:ltr;-webkit-font-smoothing:antialiased;";
  const shadow = host.attachShadow({ mode: "closed" });

  const svgNS = "http://www.w3.org/2000/svg";
  const makeCloseSvg = (size = 12): SVGSVGElement => {
    const icon = document.createElementNS(svgNS, "svg");
    icon.setAttribute("viewBox", "0 0 12 12");
    icon.setAttribute("width", String(size));
    icon.setAttribute("height", String(size));
    icon.setAttribute("fill", "none");
    icon.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", "M3 3l6 6M9 3l-6 6");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.5");
    p.setAttribute("stroke-linecap", "round");
    icon.appendChild(p);
    return icon;
  };

  const styleEl = document.createElement("style");
  styleEl.textContent = `
    :host {
      color-scheme: dark;
      --t3-font: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
      --t3-bg: #000000;
      --t3-surface: #0d0d0d;
      --t3-hover: rgba(255, 255, 255, 0.05);
      --t3-active: rgba(255, 255, 255, 0.09);
      --t3-border: rgba(255, 255, 255, 0.08);
      --t3-input: rgba(255, 255, 255, 0.14);
      --t3-fg: #f5f5f5;
      --t3-muted: #a3a3a3;
      --t3-faint: #808080;
      --t3-primary: oklch(0.571 0.21 264);
      --t3-primary-hover: oklch(0.61 0.21 264);
      --t3-primary-wash: oklch(0.571 0.21 264 / 0.12);
      --t3-danger: #f87171;
      --t3-danger-bg: rgba(239, 68, 68, 0.14);
      --t3-radius: 8px;
      --t3-radius-sm: 6px;
      --t3-shadow: 0 0 0 1px rgba(0, 0, 0, 0.42), 0 8px 24px rgba(0, 0, 0, 0.52);
      --t3-ease: cubic-bezier(0.22, 1, 0.36, 1);
      font-family: var(--t3-font);
      font-size: 12px;
      line-height: 1.35;
      color: var(--t3-fg);
      direction: ltr;
      unicode-bidi: isolate;
    }
    :host > *, button, input {
      direction: ltr;
      unicode-bidi: isolate;
      font-family: var(--t3-font);
      letter-spacing: normal;
      text-transform: none;
      font-style: normal;
      line-height: 1.35;
    }
    * { box-sizing: border-box; }
    button:focus-visible {
      outline: 2px solid var(--t3-primary);
      outline-offset: 1px;
    }
    .backdrop { position: fixed; inset: 0; cursor: crosshair; }
    .backdrop.mode-pick { cursor: default; }
    .svg-layer { position: fixed; inset: 0; width: 100vw; height: 100vh; pointer-events: none; overflow: visible; }
    .hover-box {
      position: fixed; pointer-events: none; border: 1.5px solid var(--t3-primary);
      background: var(--t3-primary-wash); border-radius: 4px; display: none;
    }
    .hover-tip {
      position: fixed; pointer-events: none; display: none;
      background: var(--t3-surface); color: var(--t3-fg); border: 1px solid var(--t3-input);
      border-radius: var(--t3-radius-sm); padding: 3px 7px; font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis;
      box-shadow: var(--t3-shadow);
    }
    .pin-box {
      position: fixed; pointer-events: none; border: 1.5px solid var(--t3-primary);
      background: oklch(0.571 0.21 264 / 0.06); border-radius: 4px;
    }
    .pin-box.selected, .region-box.selected {
      border-width: 1.5px; border-color: var(--t3-primary);
      outline: 2px solid var(--t3-primary); outline-offset: 2px;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5);
    }
    .region-box .pin-badge { left: 10px; }
    .region-box .pin-del { right: 10px; }
    .region-box {
      position: fixed; pointer-events: auto; cursor: move; border: 1.5px dashed var(--t3-primary);
      background: oklch(0.571 0.21 264 / 0.08); border-radius: 4px;
    }
    .resize-handle {
      position: absolute; width: 9px; height: 9px; border-radius: 999px;
      background: #ffffff; border: 1.5px solid var(--t3-primary); pointer-events: auto;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.45);
    }
    .resize-nw { top: -5px; left: -5px; cursor: nwse-resize; }
    .resize-ne { top: -5px; right: -5px; cursor: nesw-resize; }
    .resize-sw { bottom: -5px; left: -5px; cursor: nesw-resize; }
    .resize-se { bottom: -5px; right: -5px; cursor: nwse-resize; }
    .stroke-move {
      position: fixed; height: 20px; padding: 0 6px; border-radius: var(--t3-radius-sm);
      background: var(--t3-surface); color: var(--t3-fg); border: 1px solid var(--t3-input);
      font-size: 10.5px; font-weight: 500; display: inline-flex; align-items: center; gap: 4px;
      cursor: move; pointer-events: auto; transform: translate(-50%, -100%);
      box-shadow: var(--t3-shadow);
    }
    .stroke-move.selected { border-color: var(--t3-primary); background: var(--t3-primary); color: #ffffff; }
    .stroke-move.selected .ann-chip-x { color: rgba(255, 255, 255, 0.8); }
    .stroke-move.selected .ann-chip-x:hover,
    .stroke-move.selected .ann-chip-x:focus-visible { color: #ffffff; }
    .pin-badge {
      position: absolute; top: -9px; left: -9px; min-width: 18px; height: 18px; padding: 0 5px;
      border-radius: 999px; background: var(--t3-primary); color: #ffffff;
      border: 1.5px solid var(--t3-surface);
      font-size: 10px; font-weight: 600;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45); pointer-events: auto; cursor: pointer;
    }
    .pin-badge:hover { background: var(--t3-primary-hover); }
    .pin-del {
      position: absolute; top: -9px; right: -9px; width: 18px; height: 18px;
      border-radius: 999px; background: var(--t3-surface); color: var(--t3-muted);
      border: 1px solid var(--t3-input);
      display: flex; align-items: center; justify-content: center;
      pointer-events: none; cursor: pointer; padding: 0;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
      opacity: 0; transition: opacity 100ms ease, background-color 100ms ease, color 100ms ease;
    }
    .pin-box.selected .pin-del,
    .region-box.selected .pin-del,
    .region-box:hover .pin-del,
    .pin-del:hover,
    .pin-del:focus-visible { opacity: 1; pointer-events: auto; }
    .pin-del:hover, .pin-del:focus-visible { background: var(--t3-danger); border-color: var(--t3-danger); color: #ffffff; }
    .pin-note {
      position: absolute; left: 0; top: calc(100% + 7px);
      max-width: min(240px, calc(100vw - 24px));
      background: var(--t3-surface); color: var(--t3-fg); border: 1px solid var(--t3-input);
      border-radius: var(--t3-radius-sm); padding: 3px 8px; font-size: 11px; line-height: 1.3;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      pointer-events: auto; cursor: pointer; box-shadow: var(--t3-shadow);
    }
    .pin-note.above { top: auto; bottom: calc(100% + 12px); }
    .chips-row {
      display: none; flex-wrap: wrap; gap: 4px; max-height: 56px; overflow-y: auto;
      scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
    }
    .ann-chip {
      display: inline-flex; align-items: center; gap: 2px;
      background: var(--t3-hover); border: 1px solid var(--t3-border);
      border-radius: var(--t3-radius-sm); padding: 1px 4px 1px 2px; font-size: 11px; color: var(--t3-muted);
      transition: border-color 100ms ease, background-color 100ms ease, color 100ms ease;
    }
    .ann-chip:hover { color: var(--t3-fg); background: var(--t3-active); }
    .ann-chip.selected {
      background: var(--t3-primary-wash); border-color: var(--t3-primary); color: var(--t3-fg);
    }
    .ann-chip.selected .ann-chip-x { color: var(--t3-muted); }
    .ann-chip-body {
      appearance: none; border: none; background: transparent; color: inherit;
      font: inherit; padding: 1px 3px; border-radius: 4px;
      display: inline-flex; align-items: center; gap: 5px; cursor: pointer;
    }
    .chip-num {
      min-width: 14px; height: 14px; padding: 0 3px; border-radius: 999px;
      background: var(--t3-primary); color: #ffffff;
      font-size: 9.5px; font-weight: 600;
      display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    .chip-label {
      max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .ann-chip-x {
      appearance: none; border: none; background: transparent; color: var(--t3-faint);
      cursor: pointer; padding: 0; width: 14px; height: 14px;
      display: inline-flex; align-items: center; justify-content: center; border-radius: 3px;
    }
    .ann-chip-x:hover, .ann-chip-x:focus-visible { color: var(--t3-danger); }
    .dock {
      position: fixed; bottom: 16px; left: 50%;
      width: min(520px, calc(100vw - 24px));
      background: var(--t3-surface); color: var(--t3-fg);
      border: 1px solid var(--t3-input); border-radius: var(--t3-radius);
      box-shadow: var(--t3-shadow);
      padding: 8px; display: flex; flex-direction: column; gap: 6px;
      pointer-events: auto;
      opacity: 0; transform: translate(-50%, 6px);
      transition: opacity 110ms var(--t3-ease), transform 110ms var(--t3-ease);
    }
    .dock.ready { opacity: 1; transform: translate(-50%, 0); }
    .dock.dock-top { top: 16px; bottom: auto; transform: translate(-50%, -6px); }
    .dock.dock-top.ready { opacity: 1; transform: translate(-50%, 0); }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .group { display: flex; align-items: center; gap: 4px; }
    .seg-group {
      display: inline-flex; align-items: center; gap: 2px;
      padding: 2px; border-radius: var(--t3-radius-sm);
      background: rgba(255, 255, 255, 0.04); border: 1px solid var(--t3-border);
    }
    .seg-btn {
      appearance: none; border: none; background: transparent; color: var(--t3-muted);
      border-radius: 4px; height: 22px; padding: 0 9px; font-size: 11.5px; font-weight: 500;
      cursor: pointer; transition: background-color 100ms ease, color 100ms ease;
    }
    .seg-btn:hover { color: var(--t3-fg); }
    .seg-btn.active { background: var(--t3-active); color: var(--t3-fg); }
    .tool-btn {
      appearance: none; border: 1px solid var(--t3-input); background: transparent;
      color: var(--t3-fg); border-radius: var(--t3-radius-sm); height: 28px; padding: 0 10px;
      font-size: 11.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
      display: inline-flex; align-items: center; justify-content: center;
      transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
    }
    .tool-btn:hover:not(:disabled) { background: var(--t3-hover); }
    .tool-btn.ghost {
      border-color: transparent; color: var(--t3-muted); height: 24px; padding: 0 7px;
    }
    .tool-btn.ghost:hover:not(:disabled) { background: var(--t3-hover); color: var(--t3-fg); }
    .tool-btn.icon-close {
      border-color: transparent; color: var(--t3-muted); width: 24px; height: 24px; padding: 0;
      margin-right: -4px;
    }
    .tool-btn.icon-close:hover { background: var(--t3-hover); color: var(--t3-fg); }
    .tool-btn.primary { background: var(--t3-primary); border-color: var(--t3-primary); color: #ffffff; }
    .tool-btn.primary:hover:not(:disabled) { background: var(--t3-primary-hover); border-color: var(--t3-primary-hover); }
    .tool-btn:disabled { opacity: 0.45; cursor: default; }
    .tool-btn.primary:disabled {
      background: var(--t3-hover); border-color: transparent; color: var(--t3-faint); opacity: 1;
    }
    .swatch {
      width: 14px; height: 14px; border-radius: 999px; border: none;
      cursor: pointer; padding: 0;
    }
    .swatch.active { box-shadow: 0 0 0 2px var(--t3-surface), 0 0 0 3px var(--t3-fg); }
    .status-note {
      font-size: 11px; color: var(--t3-muted); display: none;
      max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .input-row { display: flex; align-items: center; gap: 6px; }
    .comment {
      flex: 1; min-width: 0; height: 28px; background: var(--t3-bg); color: var(--t3-fg);
      border: 1px solid var(--t3-input); border-radius: var(--t3-radius-sm);
      padding: 0 9px; font-size: 12px; font-family: inherit; outline: none;
    }
    .comment:focus, .comment:focus-visible { border-color: var(--t3-primary); outline: none; }
    .comment::placeholder { color: var(--t3-faint); }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0.01ms !important; }
    }
  `;

  const backdrop = document.createElement("div");
  backdrop.className = "backdrop mode-pick";

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "svg-layer");

  const pinsLayer = document.createElement("div");
  const hoverBox = document.createElement("div");
  hoverBox.className = "hover-box";
  const hoverTip = document.createElement("div");
  hoverTip.className = "hover-tip";

  const dock = document.createElement("div");
  dock.className = "dock";

  const topRow = document.createElement("div");
  topRow.className = "row";

  const leftTools = document.createElement("div");
  leftTools.className = "group";

  const modeGroup = document.createElement("div");
  modeGroup.className = "seg-group";
  modeGroup.setAttribute("role", "tablist");

  const btnPick = document.createElement("button");
  btnPick.type = "button";
  btnPick.className = "seg-btn active";
  btnPick.setAttribute("role", "tab");
  btnPick.setAttribute("aria-selected", "true");
  btnPick.textContent = "Pick";

  const btnBox = document.createElement("button");
  btnBox.type = "button";
  btnBox.className = "seg-btn";
  btnBox.setAttribute("role", "tab");
  btnBox.setAttribute("aria-selected", "false");
  btnBox.textContent = "Box";

  const btnDraw = document.createElement("button");
  btnDraw.type = "button";
  btnDraw.className = "seg-btn";
  btnDraw.setAttribute("role", "tab");
  btnDraw.setAttribute("aria-selected", "false");
  btnDraw.textContent = "Draw";

  const colors = [
    { hex: "#ef4444", name: "Red" },
    { hex: "#5b7cfa", name: "Blue" },
    { hex: "#f59e0b", name: "Amber" },
    { hex: "#22c55e", name: "Green" },
  ] as const;
  let strokeColor: string = colors[0].hex;
  const swatchGroup = document.createElement("div");
  swatchGroup.className = "group";
  swatchGroup.style.display = "none";
  swatchGroup.style.marginLeft = "4px";
  swatchGroup.style.gap = "6px";
  const swatches: Array<HTMLButtonElement> = [];
  for (const c of colors) {
    const sw = document.createElement("button");
    sw.type = "button";
    const isActive = c.hex === strokeColor;
    sw.className = isActive ? "swatch active" : "swatch";
    sw.style.background = c.hex;
    sw.title = c.name;
    sw.setAttribute("aria-label", `${c.name} ink`);
    sw.setAttribute("aria-pressed", String(isActive));
    sw.addEventListener("click", (e) => {
      e.stopPropagation();
      strokeColor = c.hex;
      for (const s of swatches) {
        const active = s === sw;
        s.classList.toggle("active", active);
        s.setAttribute("aria-pressed", String(active));
      }
    });
    swatches.push(sw);
    swatchGroup.appendChild(sw);
  }

  modeGroup.append(btnPick, btnBox, btnDraw);
  leftTools.append(modeGroup, swatchGroup);

  const rightGroup = document.createElement("div");
  rightGroup.className = "group";
  const countMeta = document.createElement("span");
  countMeta.className = "status-note";

  const btnUndo = document.createElement("button");
  btnUndo.type = "button";
  btnUndo.className = "tool-btn ghost";
  btnUndo.textContent = "Undo";
  btnUndo.disabled = true;

  const btnClear = document.createElement("button");
  btnClear.type = "button";
  btnClear.className = "tool-btn ghost";
  btnClear.textContent = "Clear";
  btnClear.disabled = true;

  const btnCancel = document.createElement("button");
  btnCancel.type = "button";
  btnCancel.className = "tool-btn icon-close";
  btnCancel.setAttribute("aria-label", "Cancel (Esc)");
  btnCancel.title = "Cancel (Esc)";
  btnCancel.appendChild(makeCloseSvg());

  rightGroup.append(countMeta, btnUndo, btnClear, btnCancel);
  topRow.append(leftTools, rightGroup);

  const chipsRow = document.createElement("div");
  chipsRow.className = "chips-row";

  const inputRow = document.createElement("div");
  inputRow.className = "input-row";
  const commentInput = document.createElement("input");
  commentInput.type = "text";
  commentInput.className = "comment";
  commentInput.placeholder = "Describe what to change…";

  const btnAttach = document.createElement("button");
  btnAttach.type = "button";
  btnAttach.className = "tool-btn";
  btnAttach.textContent = "Attach";
  btnAttach.title = "Attach to draft";
  btnAttach.disabled = true;

  const btnSend = document.createElement("button");
  btnSend.type = "button";
  btnSend.className = "tool-btn primary";
  btnSend.textContent = "Send";
  btnSend.title = "Send to T3 (⌘↵)";
  btnSend.disabled = true;

  inputRow.append(commentInput, btnAttach, btnSend);
  dock.append(topRow, chipsRow, inputRow);
  shadow.append(styleEl, backdrop, svg, pinsLayer, hoverBox, hoverTip, dock);

  type Mode = "pick" | "box" | "draw";
  let mode: Mode = "pick";
  const elements: Array<{
    id: string;
    node: Element;
    element: ExtensionAnnotationDraft["elements"][number]["element"];
    rect: { x: number; y: number; width: number; height: number };
    note: string;
  }> = [];
  const regions: Array<{
    id: string;
    docRect: { x: number; y: number; width: number; height: number };
    rect: { x: number; y: number; width: number; height: number };
    note: string;
  }> = [];
  const strokes: Array<{
    id: string;
    color: string;
    width: number;
    docPoints: Array<{ x: number; y: number }>;
    points: Array<{ x: number; y: number }>;
    bounds: { x: number; y: number; width: number; height: number };
    note: string;
  }> = [];
  const undoStack: Array<{ kind: "element" | "region" | "stroke"; id: string }> = [];
  let selectedMark: { kind: "element" | "region" | "stroke"; id: string } | null = null;
  let generalNote = "";

  const getElementTargetLabel = (
    entry: (typeof elements)[number],
  ): { full: string; short: string } => {
    const node = entry.node as HTMLElement;
    const raw =
      node.getAttribute("aria-label") ||
      node.getAttribute("title") ||
      (node as HTMLInputElement).placeholder ||
      node.getAttribute("alt") ||
      node.innerText ||
      node.textContent ||
      entry.element.tagName;
    const full = raw.replace(/\s+/g, " ").trim() || entry.element.tagName;
    const short = full.length > 20 ? `${full.slice(0, 19).trimEnd()}…` : full;
    return { full, short };
  };

  const findMark = (sel: { kind: "element" | "region" | "stroke"; id: string } | null) => {
    if (!sel) return null;
    if (sel.kind === "element") {
      const idx = elements.findIndex((item) => item.id === sel.id);
      if (idx < 0) return null;
      const entry = elements[idx]!;
      return { mark: entry, rect: entry.rect, label: getElementTargetLabel(entry).short };
    }
    if (sel.kind === "region") {
      const idx = regions.findIndex((item) => item.id === sel.id);
      return idx >= 0
        ? { mark: regions[idx]!, rect: regions[idx]!.rect, label: `Box ${idx + 1}` }
        : null;
    }
    const idx = strokes.findIndex((item) => item.id === sel.id);
    return idx >= 0
      ? { mark: strokes[idx]!, rect: strokes[idx]!.bounds, label: `Draw ${idx + 1}` }
      : null;
  };

  const syncSubmitDisabled = () => {
    if (submitting) return;
    const hasContent =
      elements.length + regions.length + strokes.length > 0 || generalNote.trim().length > 0;
    btnAttach.disabled = !hasContent;
    btnSend.disabled = !hasContent;
  };

  const syncDockPosition = () => {
    const allItems: Array<{
      readonly rect: { x: number; y: number; width: number; height: number };
      readonly selected: boolean;
    }> = [
      ...elements.map((e) => ({
        rect: e.rect,
        selected: selectedMark?.kind === "element" && selectedMark.id === e.id,
      })),
      ...regions.map((r) => ({
        rect: r.rect,
        selected: selectedMark?.kind === "region" && selectedMark.id === r.id,
      })),
      ...strokes.map((s) => ({
        rect: s.bounds,
        selected: selectedMark?.kind === "stroke" && selectedMark.id === s.id,
      })),
    ];
    if (allItems.length === 0) {
      dock.classList.remove("dock-top");
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const dockW = dock.offsetWidth || Math.min(520, vw - 24);
    const dockH = (dock.offsetHeight || 96) + 16 + 8;
    const dockLeft = (vw - dockW) / 2;
    const dockRight = dockLeft + dockW;
    const overlapScore = (zoneTop: number, zoneBottom: number): number => {
      let score = 0;
      for (const item of allItems) {
        const r = item.rect;
        const hitsHoriz = r.x < dockRight + 8 && r.x + r.width > dockLeft - 8;
        const hitsVert = r.y < zoneBottom && r.y + r.height > zoneTop;
        if (hitsHoriz && hitsVert) {
          score += item.selected ? 10 : 1;
        }
      }
      return score;
    };
    const bottomScore = overlapScore(vh - dockH, vh);
    const topScore = overlapScore(0, dockH);
    dock.classList.toggle("dock-top", bottomScore > 0 && topScore < bottomScore);
  };

  const syncCommentInput = () => {
    const active = findMark(selectedMark);
    if (active) {
      commentInput.value = active.mark.note;
      commentInput.placeholder = `Note for ${active.label}…`;
    } else {
      selectedMark = null;
      commentInput.value = generalNote;
      commentInput.placeholder = "Describe what to change…";
    }
  };

  const selectMark = (
    next: { kind: "element" | "region" | "stroke"; id: string } | null,
    focusInput = false,
  ) => {
    selectedMark = next;
    if (next) {
      hoverBox.style.display = "none";
      hoverTip.style.display = "none";
    }
    syncCommentInput();
    syncDockPosition();
    renderMarks();
    if (focusInput) commentInput.focus();
  };

  commentInput.addEventListener("input", () => {
    const active = findMark(selectedMark);
    if (active) {
      active.mark.note = commentInput.value;
      renderMarks();
    } else {
      generalNote = commentInput.value;
    }
    syncSubmitDisabled();
  });

  let dragStart: { x: number; y: number } | null = null;
  let draftRegionEl: HTMLDivElement | null = null;
  let activePointerId: number | null = null;
  let activeStroke: {
    color: string;
    points: Array<{ x: number; y: number }>;
    poly: SVGPolylineElement;
  } | null = null;

  const cancelActiveDraft = () => {
    dragStart = null;
    if (draftRegionEl) {
      draftRegionEl.remove();
      draftRegionEl = null;
    }
    if (activeStroke) {
      activeStroke.poly.remove();
      activeStroke = null;
    }
    if (activePointerId !== null) {
      try {
        backdrop.releasePointerCapture(activePointerId);
      } catch {
        // ignore if already released
      }
      activePointerId = null;
    }
  };

  const setMode = (next: Mode) => {
    cancelActiveDraft();
    mode = next;
    backdrop.className = next === "pick" ? "backdrop mode-pick" : "backdrop";
    btnPick.classList.toggle("active", next === "pick");
    btnBox.classList.toggle("active", next === "box");
    btnDraw.classList.toggle("active", next === "draw");
    btnPick.setAttribute("aria-selected", String(next === "pick"));
    btnBox.setAttribute("aria-selected", String(next === "box"));
    btnDraw.setAttribute("aria-selected", String(next === "draw"));
    swatchGroup.style.display = next === "draw" ? "flex" : "none";
    if (next !== "pick") {
      hoverBox.style.display = "none";
      hoverTip.style.display = "none";
    }
  };

  const modeTabs = [
    { btn: btnPick, mode: "pick" as const },
    { btn: btnBox, mode: "box" as const },
    { btn: btnDraw, mode: "draw" as const },
  ];
  modeGroup.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    const idx = modeTabs.findIndex((t) => t.mode === mode);
    if (idx < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const nextIdx =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? modeTabs.length - 1
          : (idx + (e.key === "ArrowRight" ? 1 : modeTabs.length - 1)) % modeTabs.length;
    const nextTab = modeTabs[nextIdx]!;
    setMode(nextTab.mode);
    nextTab.btn.focus();
  });

  btnPick.addEventListener("click", (e) => {
    e.stopPropagation();
    setMode("pick");
  });
  btnBox.addEventListener("click", (e) => {
    e.stopPropagation();
    setMode("box");
  });
  btnDraw.addEventListener("click", (e) => {
    e.stopPropagation();
    setMode("draw");
  });

  const cssEscape = (value: string): string =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(value)
      : value.replace(/([^\w-])/g, "\\$1");

  const buildSelector = (el: Element): string => {
    if (el.id) return `#${cssEscape(el.id)}`;
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
    const parts: Array<string> = [];
    let cur: Element | null = el;
    for (
      let depth = 0;
      cur && depth < 5 && cur.tagName !== "BODY" && cur.tagName !== "HTML";
      depth++
    ) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      const cls = Array.from(cur.classList)
        .filter((c) => c.length > 0 && c.length < 36 && !/[:[\]()]/.test(c))
        .slice(0, 2)
        .map((c) => `.${cssEscape(c)}`)
        .join("");
      let seg = `${tag}${cls}`;
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((ch) => ch.tagName === cur!.tagName);
        if (siblings.length > 1) {
          seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  };

  const detectReactComponent = (el: Element): string | null => {
    const rec = el as unknown as Record<string, unknown>;
    const fiberKey = Object.keys(rec).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
    );
    if (!fiberKey) return null;
    let fiber = rec[fiberKey] as {
      type?: unknown;
      return?: unknown;
    } | null;
    for (let i = 0; i < 20 && fiber; i++) {
      const t = fiber.type as { displayName?: string; name?: string } | string | undefined;
      if (t && typeof t !== "string") {
        const name = t.displayName || t.name;
        if (name && /^[A-Z]/.test(name)) return name;
      }
      fiber = (fiber.return as typeof fiber) ?? null;
    }
    return null;
  };

  const extractElementPayload = (el: Element) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const styles = [
      `display:${cs.display}`,
      `position:${cs.position}`,
      `size:${Math.round(r.width)}x${Math.round(r.height)}`,
      `color:${cs.color}`,
      `bg:${cs.backgroundColor}`,
      `font:${cs.fontWeight} ${cs.fontSize}`,
      cs.padding !== "0px" ? `padding:${cs.padding}` : "",
      cs.borderRadius !== "0px" ? `radius:${cs.borderRadius}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    const tag = el.tagName.toLowerCase();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const attrs = Array.from(el.attributes)
      .filter((a) =>
        ["id", "class", "href", "role", "type", "name", "aria-label", "data-testid"].includes(
          a.name,
        ),
      )
      .map((a) => `${a.name}="${a.value.slice(0, 80)}"`)
      .join(" ");
    const htmlPreview = `<${tag}${attrs ? " " + attrs : ""}>${text}</${tag}>`.slice(0, 400);
    return {
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
      element: {
        pageUrl: location.href,
        pageTitle: document.title || null,
        tagName: tag,
        selector: buildSelector(el),
        htmlPreview,
        componentName: detectReactComponent(el),
        source: null,
        stack: [] as ReadonlyArray<never>,
        styles,
        pickedAt: new Date().toISOString(),
      },
    };
  };

  const removeById = (kind: "element" | "region" | "stroke", id: string) => {
    if (kind === "element") {
      const i = elements.findIndex((item) => item.id === id);
      if (i >= 0) elements.splice(i, 1);
    } else if (kind === "region") {
      const i = regions.findIndex((item) => item.id === id);
      if (i >= 0) regions.splice(i, 1);
    } else {
      const i = strokes.findIndex((item) => item.id === id);
      if (i >= 0) strokes.splice(i, 1);
    }
    const u = undoStack.findIndex((item) => item.kind === kind && item.id === id);
    if (u >= 0) undoStack.splice(u, 1);
    if (selectedMark?.kind === kind && selectedMark.id === id) {
      const fallback = undoStack[undoStack.length - 1] ?? null;
      selectedMark = fallback ? { kind: fallback.kind, id: fallback.id } : null;
      syncCommentInput();
    }
    syncDockPosition();
    renderMarks();
  };

  let transformOp:
    | {
        readonly kind: "move-region" | "resize-region";
        readonly region: (typeof regions)[number];
        readonly corner?: "nw" | "ne" | "sw" | "se";
        readonly startX: number;
        readonly startY: number;
        readonly origDocRect: { x: number; y: number; width: number; height: number };
      }
    | {
        readonly kind: "move-stroke";
        readonly stroke: (typeof strokes)[number];
        readonly startX: number;
        readonly startY: number;
        readonly origDocPoints: ReadonlyArray<{ x: number; y: number }>;
      }
    | null = null;

  const onWindowPointerMove = (e: PointerEvent) => {
    if (transformOp) {
      e.preventDefault();
      const dx = Math.round(e.clientX - transformOp.startX);
      const dy = Math.round(e.clientY - transformOp.startY);
      const sx = window.scrollX;
      const sy = window.scrollY;
      if (transformOp.kind === "move-region") {
        const nextDoc = {
          ...transformOp.origDocRect,
          x: transformOp.origDocRect.x + dx,
          y: transformOp.origDocRect.y + dy,
        };
        transformOp.region.docRect = nextDoc;
        transformOp.region.rect = {
          ...nextDoc,
          x: Math.round(nextDoc.x - sx),
          y: Math.round(nextDoc.y - sy),
        };
        renderMarks();
        return;
      }
      if (transformOp.kind === "resize-region") {
        const orig = transformOp.origDocRect;
        let left = orig.x;
        let top = orig.y;
        let right = orig.x + orig.width;
        let bottom = orig.y + orig.height;
        const minSize = 18;
        if (transformOp.corner === "nw" || transformOp.corner === "sw") {
          left = Math.min(right - minSize, orig.x + dx);
        }
        if (transformOp.corner === "ne" || transformOp.corner === "se") {
          right = Math.max(left + minSize, orig.x + orig.width + dx);
        }
        if (transformOp.corner === "nw" || transformOp.corner === "ne") {
          top = Math.min(bottom - minSize, orig.y + dy);
        }
        if (transformOp.corner === "sw" || transformOp.corner === "se") {
          bottom = Math.max(top + minSize, orig.y + orig.height + dy);
        }
        const nextDoc = { x: left, y: top, width: right - left, height: bottom - top };
        transformOp.region.docRect = nextDoc;
        transformOp.region.rect = {
          ...nextDoc,
          x: Math.round(nextDoc.x - sx),
          y: Math.round(nextDoc.y - sy),
        };
        renderMarks();
        return;
      }
      if (transformOp.kind === "move-stroke") {
        const nextDocPoints = transformOp.origDocPoints.map((pt) => ({
          x: pt.x + dx,
          y: pt.y + dy,
        }));
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        const projected = nextDocPoints.map((pt) => {
          const px = Math.round(pt.x - sx);
          const py = Math.round(pt.y - sy);
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
          return { x: px, y: py };
        });
        transformOp.stroke.docPoints = nextDocPoints;
        transformOp.stroke.points = projected;
        transformOp.stroke.bounds = {
          x: minX,
          y: minY,
          width: Math.max(4, maxX - minX),
          height: Math.max(4, maxY - minY),
        };
        renderMarks();
      }
      return;
    }
    if (dragStart || activeStroke) {
      e.preventDefault();
      updateActiveDraft(e.clientX, e.clientY);
    }
  };

  const onWindowPointerUp = (e: PointerEvent) => {
    if (transformOp) {
      transformOp = null;
      syncDockPosition();
      renderMarks();
      return;
    }
    if (dragStart || activeStroke) {
      finishDrag(e.clientX, e.clientY);
    }
  };

  const onWindowPointerCancel = () => {
    if (transformOp) {
      transformOp = null;
      syncDockPosition();
      renderMarks();
    }
    cancelActiveDraft();
  };

  const clampNoteHorizontal = (noteTag: HTMLDivElement, boxLeft: number) => {
    const w = noteTag.offsetWidth;
    if (w <= 0) return;
    const vw = window.innerWidth;
    const maxLeft = vw - 8 - w;
    const clampedAbs = Math.max(8, Math.min(maxLeft, boxLeft));
    noteTag.style.left = `${Math.round(clampedAbs - boxLeft)}px`;
  };

  const renderMarks = () => {
    pinsLayer.textContent = "";
    svg.textContent = "";
    chipsRow.textContent = "";

    const notesToClamp: Array<{ readonly el: HTMLDivElement; readonly boxLeft: number }> = [];
    const handlesToClamp: Array<{ readonly el: HTMLDivElement; readonly anchorX: number }> = [];
    const dockAtBottom = !dock.classList.contains("dock-top");
    const dockHeight = (dock.offsetHeight || 96) + 24;
    const bottomLimit = dockAtBottom ? window.innerHeight - dockHeight : window.innerHeight - 36;

    elements.forEach((entry, idx) => {
      const isSelected = selectedMark?.kind === "element" && selectedMark.id === entry.id;
      const box = document.createElement("div");
      box.className = isSelected ? "pin-box selected" : "pin-box";
      box.style.left = `${entry.rect.x}px`;
      box.style.top = `${entry.rect.y}px`;
      box.style.width = `${entry.rect.width}px`;
      box.style.height = `${entry.rect.height}px`;
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "pin-badge";
      badge.title = "Click to edit note for this element";
      badge.textContent = String(idx + 1);
      if (entry.rect.y < 14) badge.style.top = "2px";
      if (entry.rect.x < 14) badge.style.left = "2px";
      badge.addEventListener("pointerdown", (e) => e.stopPropagation());
      badge.addEventListener("click", (e) => {
        e.stopPropagation();
        selectMark({ kind: "element", id: entry.id }, true);
      });
      const delOverlay = document.createElement("button");
      delOverlay.type = "button";
      delOverlay.className = "pin-del";
      delOverlay.title = "Remove this element";
      delOverlay.setAttribute("aria-label", `Remove element #${idx + 1}`);
      if (entry.rect.y < 14) delOverlay.style.top = "2px";
      if (entry.rect.x + entry.rect.width > window.innerWidth - 14) delOverlay.style.right = "2px";
      delOverlay.appendChild(makeCloseSvg(10));
      delOverlay.addEventListener("pointerdown", (e) => e.stopPropagation());
      delOverlay.addEventListener("click", (e) => {
        e.stopPropagation();
        removeById("element", entry.id);
      });
      box.append(badge, delOverlay);
      if (entry.note.trim()) {
        const noteTag = document.createElement("div");
        const placeAbove = entry.rect.y + entry.rect.height + 34 > bottomLimit;
        noteTag.className = placeAbove ? "pin-note above" : "pin-note";
        noteTag.textContent = entry.note.trim();
        noteTag.addEventListener("pointerdown", (e) => e.stopPropagation());
        noteTag.addEventListener("click", (e) => {
          e.stopPropagation();
          selectMark({ kind: "element", id: entry.id }, true);
        });
        box.appendChild(noteTag);
        notesToClamp.push({ el: noteTag, boxLeft: entry.rect.x });
      }
      pinsLayer.appendChild(box);

      const targetLabel = getElementTargetLabel(entry);
      const chip = document.createElement("span");
      chip.className = isSelected ? "ann-chip selected" : "ann-chip";
      const chipBody = document.createElement("button");
      chipBody.type = "button";
      chipBody.className = "ann-chip-body";
      chipBody.title = targetLabel.full;
      chipBody.setAttribute("aria-pressed", String(isSelected));
      chipBody.addEventListener("click", (e) => {
        e.stopPropagation();
        selectMark({ kind: "element", id: entry.id }, true);
      });
      chipBody.addEventListener("keydown", (e) => {
        if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          e.stopPropagation();
          removeById("element", entry.id);
        }
      });
      const num = document.createElement("span");
      num.className = "chip-num";
      num.textContent = String(idx + 1);
      const label = document.createElement("span");
      label.className = "chip-label";
      label.textContent = targetLabel.short;
      chipBody.append(num, label);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ann-chip-x";
      del.setAttribute("aria-label", `Remove ${targetLabel.full}`);
      del.title = `Remove ${targetLabel.full}`;
      del.appendChild(makeCloseSvg(10));
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        removeById("element", entry.id);
      });
      chip.append(chipBody, del);
      chipsRow.appendChild(chip);
    });

    regions.forEach((region, idx) => {
      const isSelected = selectedMark?.kind === "region" && selectedMark.id === region.id;
      const box = document.createElement("div");
      box.className = isSelected ? "region-box selected" : "region-box";
      box.style.left = `${region.rect.x}px`;
      box.style.top = `${region.rect.y}px`;
      box.style.width = `${region.rect.width}px`;
      box.style.height = `${region.rect.height}px`;
      box.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        selectMark({ kind: "region", id: region.id }, false);
        transformOp = {
          kind: "move-region",
          region,
          startX: e.clientX,
          startY: e.clientY,
          origDocRect: { ...region.docRect },
        };
      });

      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "pin-badge";
      badge.title = "Click to edit note for this box";
      badge.textContent = `R${idx + 1}`;
      if (region.rect.y < 14) badge.style.top = "4px";
      badge.addEventListener("pointerdown", (e) => e.stopPropagation());
      badge.addEventListener("click", (e) => {
        e.stopPropagation();
        selectMark({ kind: "region", id: region.id }, true);
      });

      const delOverlay = document.createElement("button");
      delOverlay.type = "button";
      delOverlay.className = "pin-del";
      delOverlay.title = "Remove this box";
      delOverlay.setAttribute("aria-label", `Remove Box ${idx + 1}`);
      if (region.rect.y < 14) delOverlay.style.top = "4px";
      delOverlay.appendChild(makeCloseSvg(10));
      delOverlay.addEventListener("pointerdown", (e) => e.stopPropagation());
      delOverlay.addEventListener("click", (e) => {
        e.stopPropagation();
        removeById("region", region.id);
      });

      for (const corner of ["nw", "ne", "sw", "se"] as const) {
        const handle = document.createElement("div");
        handle.className = `resize-handle resize-${corner}`;
        handle.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          selectMark({ kind: "region", id: region.id }, false);
          transformOp = {
            kind: "resize-region",
            region,
            corner,
            startX: e.clientX,
            startY: e.clientY,
            origDocRect: { ...region.docRect },
          };
        });
        box.appendChild(handle);
      }

      box.append(badge, delOverlay);
      if (region.note.trim()) {
        const noteTag = document.createElement("div");
        const placeAbove = region.rect.y + region.rect.height + 34 > bottomLimit;
        noteTag.className = placeAbove ? "pin-note above" : "pin-note";
        noteTag.textContent = region.note.trim();
        noteTag.addEventListener("pointerdown", (e) => e.stopPropagation());
        noteTag.addEventListener("click", (e) => {
          e.stopPropagation();
          selectMark({ kind: "region", id: region.id }, true);
        });
        box.appendChild(noteTag);
        notesToClamp.push({ el: noteTag, boxLeft: region.rect.x });
      }
      pinsLayer.appendChild(box);

      const chip = document.createElement("span");
      chip.className = isSelected ? "ann-chip selected" : "ann-chip";
      const chipBody = document.createElement("button");
      chipBody.type = "button";
      chipBody.className = "ann-chip-body";
      chipBody.setAttribute("aria-pressed", String(isSelected));
      chipBody.addEventListener("click", (e) => {
        e.stopPropagation();
        selectMark({ kind: "region", id: region.id }, true);
      });
      chipBody.addEventListener("keydown", (e) => {
        if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          e.stopPropagation();
          removeById("region", region.id);
        }
      });
      const num = document.createElement("span");
      num.className = "chip-num";
      num.textContent = `R${idx + 1}`;
      const label = document.createElement("span");
      label.className = "chip-label";
      label.textContent = `Box ${idx + 1}`;
      chipBody.append(num, label);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ann-chip-x";
      del.setAttribute("aria-label", `Remove Box ${idx + 1}`);
      del.title = `Remove Box ${idx + 1}`;
      del.appendChild(makeCloseSvg(10));
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        removeById("region", region.id);
      });
      chip.append(chipBody, del);
      chipsRow.appendChild(chip);
    });

    strokes.forEach((s, idx) => {
      const isSelected = selectedMark?.kind === "stroke" && selectedMark.id === s.id;
      const poly = document.createElementNS(svgNS, "polyline");
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", s.color);
      poly.setAttribute("stroke-width", isSelected ? String(s.width + 1.5) : String(s.width));
      poly.setAttribute("stroke-linecap", "round");
      poly.setAttribute("stroke-linejoin", "round");
      poly.setAttribute("points", s.points.map((p) => `${p.x},${p.y}`).join(" "));
      svg.appendChild(poly);

      const anchor = s.points[0];
      if (anchor) {
        const handle = document.createElement("div");
        handle.className = isSelected ? "stroke-move selected" : "stroke-move";
        handle.style.left = `${anchor.x}px`;
        handle.style.top = `${Math.max(24, anchor.y - 6)}px`;
        handle.title = "Drag to move or click to edit note";
        const tag = document.createElement("span");
        tag.textContent = s.note.trim()
          ? `D${idx + 1}: ${s.note.trim().slice(0, 20)}`
          : `D${idx + 1}`;
        handle.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          selectMark({ kind: "stroke", id: s.id }, false);
          transformOp = {
            kind: "move-stroke",
            stroke: s,
            startX: e.clientX,
            startY: e.clientY,
            origDocPoints: s.docPoints.map((pt) => ({ ...pt })),
          };
        });
        handle.addEventListener("click", (e) => {
          e.stopPropagation();
          selectMark({ kind: "stroke", id: s.id }, true);
        });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "ann-chip-x";
        delBtn.title = "Remove this drawing";
        delBtn.setAttribute("aria-label", `Remove Draw ${idx + 1}`);
        delBtn.appendChild(makeCloseSvg(10));
        delBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          removeById("stroke", s.id);
        });
        handle.append(tag, delBtn);
        pinsLayer.appendChild(handle);
        handlesToClamp.push({ el: handle, anchorX: anchor.x });
      }

      const chip = document.createElement("span");
      chip.className = isSelected ? "ann-chip selected" : "ann-chip";
      const chipBody = document.createElement("button");
      chipBody.type = "button";
      chipBody.className = "ann-chip-body";
      chipBody.setAttribute("aria-pressed", String(isSelected));
      chipBody.addEventListener("click", (e) => {
        e.stopPropagation();
        selectMark({ kind: "stroke", id: s.id }, true);
      });
      chipBody.addEventListener("keydown", (e) => {
        if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          e.stopPropagation();
          removeById("stroke", s.id);
        }
      });
      const swatch = document.createElement("span");
      swatch.style.cssText = `width:8px;height:8px;border-radius:999px;background:${s.color};display:inline-block;flex-shrink:0;`;
      const label = document.createElement("span");
      label.className = "chip-label";
      label.textContent = `Draw ${idx + 1}`;
      chipBody.append(swatch, label);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ann-chip-x";
      del.setAttribute("aria-label", `Remove Draw ${idx + 1}`);
      del.title = `Remove Draw ${idx + 1}`;
      del.appendChild(makeCloseSvg(10));
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        removeById("stroke", s.id);
      });
      chip.append(chipBody, del);
      chipsRow.appendChild(chip);
    });

    const totalMarks = elements.length + regions.length + strokes.length;
    chipsRow.style.display = totalMarks > 0 ? "flex" : "none";
    const hasAny = totalMarks > 0;
    btnUndo.disabled = !hasAny;
    btnClear.disabled = !hasAny;
    syncSubmitDisabled();
    syncDockPosition();

    // Post-mount clamp notes and stroke handles using rendered dimensions.
    for (const item of notesToClamp) {
      clampNoteHorizontal(item.el, item.boxLeft);
    }
    const vw = window.innerWidth;
    for (const item of handlesToClamp) {
      const half = Math.ceil((item.el.offsetWidth || 40) / 2);
      const clampedX = Math.max(half + 8, Math.min(vw - half - 8, item.anchorX));
      item.el.style.left = `${clampedX}px`;
    }
  };

  const pickElementAt = (clientX: number, clientY: number): Element | null => {
    host.style.pointerEvents = "none";
    const hits = document.elementsFromPoint(clientX, clientY);
    host.style.pointerEvents = "auto";
    for (const el of hits) {
      if (
        el === host ||
        el.hasAttribute("data-t3-agent-hud") ||
        el.id === "__t3_agent_hud_host__" ||
        el.tagName === "HTML" ||
        el.tagName === "BODY"
      ) {
        continue;
      }
      return el;
    }
    return null;
  };

  let lastPointer: { x: number; y: number } | null = null;
  let hoveredElement: Element | null = null;
  let scrollRaf = 0;

  const updateHoverOverlay = (el: Element | null) => {
    hoveredElement = el;
    if (!el || mode !== "pick" || elements.some((item) => item.node === el)) {
      hoverBox.style.display = "none";
      hoverTip.style.display = "none";
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      hoverBox.style.display = "none";
      hoverTip.style.display = "none";
      return;
    }
    hoverBox.style.display = "block";
    hoverBox.style.left = `${r.left}px`;
    hoverBox.style.top = `${r.top}px`;
    hoverBox.style.width = `${r.width}px`;
    hoverBox.style.height = `${r.height}px`;
    const sel = buildSelector(el);
    hoverTip.style.display = "block";
    hoverTip.textContent = `${sel} · ${Math.round(r.width)}×${Math.round(r.height)}`;
    const tipW = hoverTip.offsetWidth || 220;
    hoverTip.style.left = `${Math.max(8, Math.min(window.innerWidth - tipW - 8, r.left))}px`;
    const tipTop = r.top >= 36 ? r.top - 28 : Math.min(window.innerHeight - 32, r.bottom + 8);
    hoverTip.style.top = `${Math.max(8, tipTop)}px`;
  };

  dock.addEventListener("pointerenter", () => updateHoverOverlay(null));

  const syncGeometryOnScroll = () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      let changed = false;
      for (const entry of elements) {
        if (!entry.node.isConnected) continue;
        const r = entry.node.getBoundingClientRect();
        const next = {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
        if (
          next.x !== entry.rect.x ||
          next.y !== entry.rect.y ||
          next.width !== entry.rect.width ||
          next.height !== entry.rect.height
        ) {
          entry.rect = next;
          changed = true;
        }
      }
      const sx = window.scrollX;
      const sy = window.scrollY;
      for (const region of regions) {
        const nextX = Math.round(region.docRect.x - sx);
        const nextY = Math.round(region.docRect.y - sy);
        if (nextX !== region.rect.x || nextY !== region.rect.y) {
          region.rect = { ...region.docRect, x: nextX, y: nextY };
          changed = true;
        }
      }
      for (const stroke of strokes) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        const projected = stroke.docPoints.map((pt) => {
          const px = Math.round(pt.x - sx);
          const py = Math.round(pt.y - sy);
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
          return { x: px, y: py };
        });
        if (
          projected[0] &&
          stroke.points[0] &&
          (projected[0].x !== stroke.points[0].x || projected[0].y !== stroke.points[0].y)
        ) {
          stroke.points = projected;
          stroke.bounds = {
            x: minX,
            y: minY,
            width: Math.max(4, maxX - minX),
            height: Math.max(4, maxY - minY),
          };
          changed = true;
        }
      }
      if (changed) {
        syncDockPosition();
        renderMarks();
      } else {
        syncDockPosition();
      }
      if (mode === "pick") {
        const el = lastPointer ? pickElementAt(lastPointer.x, lastPointer.y) : hoveredElement;
        updateHoverOverlay(el);
      }
    });
  };

  const updateActiveDraft = (clientX: number, clientY: number) => {
    if (mode === "box" && dragStart && draftRegionEl) {
      const x = Math.min(dragStart.x, clientX);
      const y = Math.min(dragStart.y, clientY);
      const w = Math.abs(clientX - dragStart.x);
      const h = Math.abs(clientY - dragStart.y);
      draftRegionEl.style.left = `${x}px`;
      draftRegionEl.style.top = `${y}px`;
      draftRegionEl.style.width = `${w}px`;
      draftRegionEl.style.height = `${h}px`;
      return true;
    }
    if (mode === "draw" && activeStroke) {
      const last = activeStroke.points[activeStroke.points.length - 1];
      if (!last || Math.hypot(clientX - last.x, clientY - last.y) >= 2.5) {
        activeStroke.points.push({ x: Math.round(clientX), y: Math.round(clientY) });
        activeStroke.poly.setAttribute(
          "points",
          activeStroke.points.map((p) => `${p.x},${p.y}`).join(" "),
        );
      }
      return true;
    }
    return false;
  };

  backdrop.addEventListener("pointermove", (e) => {
    lastPointer = { x: e.clientX, y: e.clientY };
    if (mode === "pick") {
      updateHoverOverlay(pickElementAt(e.clientX, e.clientY));
      return;
    }
    updateActiveDraft(e.clientX, e.clientY);
  });

  backdrop.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (mode === "pick") {
      const el = pickElementAt(e.clientX, e.clientY);
      if (!el) return;
      const existingIdx = elements.findIndex((item) => item.node === el);
      if (existingIdx >= 0) {
        const existing = elements[existingIdx]!;
        updateHoverOverlay(null);
        selectMark({ kind: "element", id: existing.id }, true);
      } else {
        const extracted = extractElementPayload(el);
        const id = `el-${Date.now().toString(36)}-${elements.length + 1}`;
        elements.push({
          id,
          node: el,
          element: extracted.element,
          rect: extracted.rect,
          note: "",
        });
        undoStack.push({ kind: "element", id });
        updateHoverOverlay(null);
        selectMark({ kind: "element", id }, true);
      }
      return;
    }
    if (mode === "box") {
      cancelActiveDraft();
      dragStart = { x: e.clientX, y: e.clientY };
      draftRegionEl = document.createElement("div");
      draftRegionEl.className = "region-box";
      draftRegionEl.style.pointerEvents = "none";
      draftRegionEl.style.left = `${e.clientX}px`;
      draftRegionEl.style.top = `${e.clientY}px`;
      draftRegionEl.style.width = "0px";
      draftRegionEl.style.height = "0px";
      pinsLayer.appendChild(draftRegionEl);
      activePointerId = e.pointerId;
      try {
        backdrop.setPointerCapture(e.pointerId);
      } catch {
        // ignore if capture unavailable
      }
      return;
    }
    if (mode === "draw") {
      cancelActiveDraft();
      const poly = document.createElementNS(svgNS, "polyline");
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", strokeColor);
      poly.setAttribute("stroke-width", "3");
      poly.setAttribute("stroke-linecap", "round");
      poly.setAttribute("stroke-linejoin", "round");
      const pt = { x: Math.round(e.clientX), y: Math.round(e.clientY) };
      poly.setAttribute("points", `${pt.x},${pt.y}`);
      svg.appendChild(poly);
      activeStroke = { color: strokeColor, points: [pt], poly };
      activePointerId = e.pointerId;
      try {
        backdrop.setPointerCapture(e.pointerId);
      } catch {
        // ignore if capture unavailable
      }
    }
  });

  const finishDrag = (clientX: number, clientY: number) => {
    if (activePointerId !== null) {
      try {
        backdrop.releasePointerCapture(activePointerId);
      } catch {
        // ignore if already released
      }
      activePointerId = null;
    }
    if (mode === "box" && dragStart) {
      const x = Math.round(Math.min(dragStart.x, clientX));
      const y = Math.round(Math.min(dragStart.y, clientY));
      const width = Math.round(Math.abs(clientX - dragStart.x));
      const height = Math.round(Math.abs(clientY - dragStart.y));
      dragStart = null;
      if (draftRegionEl) {
        draftRegionEl.remove();
        draftRegionEl = null;
      }
      if (width >= 10 && height >= 10) {
        const id = `reg-${Date.now().toString(36)}-${regions.length + 1}`;
        regions.push({
          id,
          docRect: { x: x + window.scrollX, y: y + window.scrollY, width, height },
          rect: { x, y, width, height },
          note: "",
        });
        undoStack.push({ kind: "region", id });
        selectMark({ kind: "region", id }, true);
      }
    } else if (mode === "draw" && activeStroke) {
      const pts = activeStroke.points;
      const color = activeStroke.color;
      activeStroke = null;
      if (pts.length >= 2) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of pts) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        const id = `stk-${Date.now().toString(36)}-${strokes.length + 1}`;
        const sx = window.scrollX;
        const sy = window.scrollY;
        strokes.push({
          id,
          color,
          width: 3,
          docPoints: pts.map((p) => ({ x: p.x + sx, y: p.y + sy })),
          points: pts,
          bounds: {
            x: minX,
            y: minY,
            width: Math.max(4, maxX - minX),
            height: Math.max(4, maxY - minY),
          },
          note: "",
        });
        undoStack.push({ kind: "stroke", id });
        selectMark({ kind: "stroke", id }, true);
        return;
      }
      renderMarks();
    }
  };

  backdrop.addEventListener("pointerup", (e) => finishDrag(e.clientX, e.clientY));

  backdrop.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) return;
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      let node: Element | null = pickElementAt(e.clientX, e.clientY);
      let scrolled = false;
      while (node && node !== document.documentElement && node !== document.body) {
        const style = window.getComputedStyle(node);
        const canY =
          Math.abs(dy) > 0 &&
          /(auto|scroll|overlay)/.test(style.overflowY) &&
          node.scrollHeight > node.clientHeight + 1;
        const canX =
          Math.abs(dx) > 0 &&
          /(auto|scroll|overlay)/.test(style.overflowX) &&
          node.scrollWidth > node.clientWidth + 1;
        if (canY || canX) {
          const beforeTop = node.scrollTop;
          const beforeLeft = node.scrollLeft;
          node.scrollBy({ left: dx, top: dy, behavior: "instant" });
          if (node.scrollTop !== beforeTop || node.scrollLeft !== beforeLeft) {
            scrolled = true;
            break;
          }
        }
        node = node.parentElement;
      }
      if (!scrolled) {
        window.scrollBy({ left: dx, top: dy, behavior: "instant" });
      }
      e.preventDefault();
      syncGeometryOnScroll();
    },
    { passive: false },
  );

  btnUndo.addEventListener("click", (e) => {
    e.stopPropagation();
    const last = undoStack.pop();
    if (last) removeById(last.kind, last.id);
  });

  btnClear.addEventListener("click", (e) => {
    e.stopPropagation();
    elements.length = 0;
    regions.length = 0;
    strokes.length = 0;
    undoStack.length = 0;
    selectedMark = null;
    generalNote = "";
    syncCommentInput();
    syncDockPosition();
    renderMarks();
  });

  const cleanup = (notifyCancel = false) => {
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", syncGeometryOnScroll, true);
    window.removeEventListener("resize", syncGeometryOnScroll);
    window.removeEventListener("pointermove", onWindowPointerMove, true);
    window.removeEventListener("pointerup", onWindowPointerUp, true);
    window.removeEventListener("pointercancel", onWindowPointerCancel, true);
    cancelActiveDraft();
    document.documentElement.removeAttribute(ANN_ACTIVE_ATTR);
    if (notifyCancel && opts.mode === "cdp" && opts.bindingName && opts.nonce) {
      const fn = (window as unknown as Record<string, unknown>)[opts.bindingName];
      if (typeof fn === "function") {
        (fn as (payload: string) => void)(
          JSON.stringify({ nonce: opts.nonce, action: "annotation-cancel" }),
        );
      }
    } else if (notifyCancel && opts.mode === "runtime" && opts.nonce) {
      chrome.runtime.sendMessage({ type: "cancelAnnotation", nonce: opts.nonce }, () => {
        void chrome.runtime.lastError;
      });
    }
    host.remove();
  };

  const cropAroundRect = (r: { x: number; y: number; width: number; height: number } | null) => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    if (!r) return { x: 0, y: 0, width: vw, height: vh };
    const pad = 48;
    const x = Math.max(0, Math.floor(r.x - pad));
    const y = Math.max(0, Math.floor(r.y - pad));
    const right = Math.min(vw, Math.ceil(r.x + r.width + pad));
    const bottom = Math.min(vh, Math.ceil(r.y + r.height + pad));
    return {
      x,
      y,
      width: Math.max(64, right - x),
      height: Math.max(64, bottom - y),
    };
  };

  let submitting = false;
  const submit = (submission: "attach" | "send") => {
    if (submitting) return;
    const totalMarks = elements.length + regions.length + strokes.length;
    if (totalMarks === 0 && !generalNote.trim()) {
      commentInput.focus();
      return;
    }
    submitting = true;
    btnAttach.disabled = true;
    btnSend.disabled = true;

    const nowIso = new Date().toISOString();
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const baseId = `ext-ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    const rawItems: Array<{
      comment: string;
      elements: ExtensionAnnotationDraft["elements"];
      regions: ExtensionAnnotationDraft["regions"];
      strokes: ExtensionAnnotationDraft["strokes"];
      cropRect: ExtensionAnnotationDraft["cropRect"];
    }> = [];

    for (const el of elements) {
      rawItems.push({
        comment: el.note.trim(),
        elements: [{ id: el.id, element: el.element, rect: el.rect }],
        regions: [],
        strokes: [],
        cropRect: cropAroundRect(el.rect),
      });
    }
    for (const reg of regions) {
      rawItems.push({
        comment: reg.note.trim(),
        elements: [],
        regions: [{ id: reg.id, rect: reg.rect }],
        strokes: [],
        cropRect: cropAroundRect(reg.rect),
      });
    }
    for (const stk of strokes) {
      rawItems.push({
        comment: stk.note.trim(),
        elements: [],
        regions: [],
        strokes: [
          {
            id: stk.id,
            color: stk.color,
            width: stk.width,
            points: stk.points,
            bounds: stk.bounds,
          },
        ],
        cropRect: cropAroundRect(stk.bounds),
      });
    }
    if (rawItems.length === 0) {
      rawItems.push({
        comment: generalNote.trim(),
        elements: [],
        regions: [],
        strokes: [],
        cropRect: cropAroundRect(null),
      });
    }

    // Build one individual annotation payload per mark; when sending multiple, attach 0..n-2 then send on n-1.
    const drafts: Array<ExtensionAnnotationDraft> = rawItems.map((item, idx) => ({
      id: rawItems.length === 1 ? baseId : `${baseId}-${idx + 1}`,
      pageUrl: location.href,
      pageTitle: document.title || null,
      comment: item.comment,
      elements: item.elements,
      regions: item.regions,
      strokes: item.strokes,
      styleChanges: [],
      viewportWidth: vw,
      viewportHeight: vh,
      devicePixelRatio: dpr,
      cropRect: item.cropRect,
      submission: idx === rawItems.length - 1 ? submission : "attach",
      createdAt: nowIso,
    }));

    // Hide the dock & hover chrome during capture so the screenshot shows the page + marks cleanly.
    dock.style.display = "none";
    hoverBox.style.display = "none";
    hoverTip.style.display = "none";

    const showResultAndClose = (ok: boolean, label: string) => {
      dock.style.display = "flex";
      btnUndo.style.display = "none";
      btnClear.style.display = "none";
      countMeta.style.display = "inline";
      countMeta.textContent = label;
      countMeta.style.color = ok ? "#34d399" : "#f87171";
      setTimeout(
        () => {
          if (ok) {
            cleanup(false);
          } else {
            btnUndo.style.display = "";
            btnClear.style.display = "";
            countMeta.style.display = "none";
            syncSubmitDisabled();
          }
        },
        ok ? 550 : 1800,
      );
    };

    const okLabel =
      drafts.length > 1
        ? submission === "send"
          ? `Sent ${drafts.length} to T3 ✓`
          : `Attached ${drafts.length} to T3 ✓`
        : submission === "send"
          ? "Sent to T3 ✓"
          : "Attached to T3 ✓";

    requestAnimationFrame(() => {
      if (opts.mode === "cdp" && opts.bindingName && opts.nonce) {
        const fn = (window as unknown as Record<string, unknown>)[opts.bindingName];
        if (typeof fn === "function") {
          (fn as (payload: string) => void)(
            JSON.stringify({
              nonce: opts.nonce,
              action: "annotation-submit",
              drafts,
            }),
          );
          setTimeout(() => showResultAndClose(true, okLabel), 260);
        } else {
          submitting = false;
          btnAttach.disabled = false;
          btnSend.disabled = false;
          showResultAndClose(false, "Reopen Annotate from the T3 toolbar icon.");
        }
      } else {
        chrome.runtime.sendMessage(
          {
            type: "submitAnnotation",
            nonce: opts.nonce,
            environmentId: opts.environmentId,
            threadId: opts.threadId,
            tabId: opts.tabId,
            drafts,
          },
          (resp) => {
            void chrome.runtime.lastError;
            const res = resp as { ok?: boolean; error?: string } | undefined;
            if (res?.ok) {
              showResultAndClose(true, okLabel);
            } else {
              submitting = false;
              btnAttach.disabled = false;
              btnSend.disabled = false;
              showResultAndClose(false, res?.error ?? "Not connected to T3.");
            }
          },
        );
      }
    });
  };

  btnAttach.addEventListener("click", (e) => {
    e.stopPropagation();
    submit("attach");
  });
  btnSend.addEventListener("click", (e) => {
    e.stopPropagation();
    submit("send");
  });
  btnCancel.addEventListener("click", (e) => {
    e.stopPropagation();
    cleanup(true);
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (!e.isTrusted || e.isComposing) return;
    const inComment =
      shadow.activeElement === commentInput || e.composedPath().includes(commentInput);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cleanup(true);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      submit("send");
      return;
    }
    if (!inComment && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
      const last = undoStack.pop();
      if (last) {
        e.preventDefault();
        e.stopPropagation();
        removeById(last.kind, last.id);
      }
      return;
    }
    if (e.key === "Enter" && inComment) {
      e.preventDefault();
      e.stopPropagation();
      if (elements.length + regions.length + strokes.length > 0 && selectedMark) {
        commentInput.blur();
      } else {
        submit("attach");
      }
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", syncGeometryOnScroll, true);
  window.addEventListener("resize", syncGeometryOnScroll);
  window.addEventListener("pointermove", onWindowPointerMove, true);
  window.addEventListener("pointerup", onWindowPointerUp, true);
  window.addEventListener("pointercancel", onWindowPointerCancel, true);

  document.documentElement.appendChild(host);
  requestAnimationFrame(() => dock.classList.add("ready"));
}

const base64ToBlob = (base64: string, mimeType: string): Blob => {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
};

const arrayBufferToBase64 = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

export const cropPngBase64ToDataUrl = async (
  rawBase64OrDataUrl: string,
  draft: ExtensionAnnotationDraft,
): Promise<{
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly cropRect: ExtensionAnnotationDraft["cropRect"];
} | null> => {
  const base64 = rawBase64OrDataUrl.replace(/^data:image\/png;base64,/i, "");
  if (!base64) return null;
  const fallback = {
    dataUrl: `data:image/png;base64,${base64}`,
    width: Math.max(1, Math.round(draft.viewportWidth)),
    height: Math.max(1, Math.round(draft.viewportHeight)),
    cropRect: draft.cropRect,
  };
  try {
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
      return fallback;
    }
    const bitmap = await createImageBitmap(base64ToBlob(base64, "image/png"));
    try {
      const scaleX = bitmap.width / Math.max(1, draft.viewportWidth);
      const scaleY = bitmap.height / Math.max(1, draft.viewportHeight);
      const sx = Math.max(0, Math.min(bitmap.width - 1, Math.floor(draft.cropRect.x * scaleX)));
      const sy = Math.max(0, Math.min(bitmap.height - 1, Math.floor(draft.cropRect.y * scaleY)));
      const sw = Math.max(1, Math.min(bitmap.width - sx, Math.ceil(draft.cropRect.width * scaleX)));
      const sh = Math.max(
        1,
        Math.min(bitmap.height - sy, Math.ceil(draft.cropRect.height * scaleY)),
      );
      const maxEdge = 1600;
      const shrink = Math.min(1, maxEdge / Math.max(sw, sh));
      const dw = Math.max(1, Math.round(sw * shrink));
      const dh = Math.max(1, Math.round(sh * shrink));
      const canvas = new OffscreenCanvas(dw, dh);
      const ctx = canvas.getContext("2d");
      if (!ctx) return fallback;
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
      const outBlob = await canvas.convertToBlob({ type: "image/png" });
      const outBase64 = arrayBufferToBase64(await outBlob.arrayBuffer());
      return {
        dataUrl: `data:image/png;base64,${outBase64}`,
        width: dw,
        height: dh,
        cropRect: draft.cropRect,
      };
    } finally {
      bitmap.close();
    }
  } catch {
    return fallback;
  }
};

export const buildPreviewAnnotationPayload = (
  draft: ExtensionAnnotationDraft,
  screenshot: {
    readonly dataUrl: string;
    readonly width: number;
    readonly height: number;
    readonly cropRect: ExtensionAnnotationDraft["cropRect"];
  } | null,
) => ({
  id: draft.id,
  pageUrl: draft.pageUrl,
  pageTitle: draft.pageTitle,
  comment: draft.comment,
  elements: draft.elements,
  regions: draft.regions,
  strokes: draft.strokes,
  styleChanges: draft.styleChanges,
  screenshot,
  createdAt: draft.createdAt,
});
