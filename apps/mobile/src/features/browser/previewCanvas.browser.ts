import type { CanvasFile } from "@t3tools/client-runtime/preview/canvas-files";
import {
  CANVAS_VIEWPORTS,
  offlineCanvasPage,
  playCanvasDesign,
  requestPageArea,
  pageFrameSize,
  readCanvasSnapshot,
  readPageMessage,
  requestPagePick,
  type CanvasDraft,
} from "@t3tools/client-runtime/preview/canvas-page-bridge";
import type { PreviewStreamConfiguration } from "@t3tools/client-runtime/preview/stream-document";

import { canvasTargetGesture, moveCanvasCard } from "./canvasGestures.browser";

type Labels = PreviewStreamConfiguration["labels"];
type Mode = keyof typeof CANVAS_VIEWPORTS | "original" | "full";
type Snapshot = NonNullable<ReturnType<typeof readCanvasSnapshot>>;
interface Reference {
  readonly url: string;
  readonly source: Snapshot | HTMLCanvasElement;
  readonly design?: { path: string; note: string };
  readonly offset: { x: number; y: number };
  mode: Mode;
  note: string;
}

const MAX_PINS = 4;
const MAX_PIXELS = 2_000_000;
const button = (label: string, action: (() => void) | null) => {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  el.style.cssText = "min-height:44px;padding:6px 12px;border:0;border-radius:10px;font:inherit";
  el.onclick = action;
  return el;
};

// The viewer can run on plain HTTP, where randomUUID is not available.
const nonce = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

function fallback(canvas: HTMLCanvasElement) {
  if (!canvas.width || !canvas.height) return null;
  const copy = document.createElement("canvas");
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (canvas.width * canvas.height)));
  copy.width = Math.floor(canvas.width * scale);
  copy.height = Math.floor(canvas.height * scale);
  const ctx = copy.getContext("2d");
  if (!ctx || !copy.width || !copy.height) return null;
  ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
  return copy;
}

// Both native clients use this viewer. References keep data only. Iframes, observers
// and listeners belong to one open dialog and are released on close or removal.
export function createPreviewCanvas(options: {
  readonly labels: Labels;
  readonly canvas: HTMLCanvasElement;
  readonly request: (id: string) => boolean;
  readonly pause: (paused: boolean) => void;
  readonly chooseDesign: (boardId: string) => void;
  readonly draft: (value: CanvasDraft) => void;
}) {
  const { labels } = options;
  const pins: Reference[] = [];
  let pending: { id: string; url: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let addDesign: ((boardId: string, file: CanvasFile) => void) | null = null;
  let board: HTMLDialogElement | null = null;
  let playing: { ref: Reference; stop: () => void } | null = null;
  let visibility: IntersectionObserver | null = null;
  const stopHidden = () => {
    if (document.hidden) playing?.stop();
  };
  const cleanups = new Map<Reference, () => void>();
  const close = () => {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    if (!board) return;
    for (const dispose of cleanups.values()) dispose();
    cleanups.clear();
    playing = null;
    visibility?.disconnect();
    visibility = null;
    document.removeEventListener("visibilitychange", stopHidden);
    board.close();
    board.remove();
    board = null;
    addDesign = null;
    options.pause(false);
  };
  const show = (current: Reference | null, boardId: string) => {
    const dialog = document.createElement("dialog");
    board = dialog;
    document.addEventListener("visibilitychange", stopHidden);
    const resets = new Set<() => void>();
    dialog.style.cssText =
      "margin:0;border:0;padding:0;max-width:none;max-height:none;width:100%;height:100%;overflow:auto;font:16px system-ui;color-scheme:light dark;color:CanvasText;background:Canvas";
    dialog.setAttribute("aria-label", labels.canvas);
    dialog.oncancel = (event) => {
      event.preventDefault();
      close();
    };
    const header = document.createElement("header");
    header.style.cssText =
      "display:flex;flex-wrap:wrap;gap:8px;position:sticky;top:0;z-index:2;background:Canvas;padding:12px";
    const pin = button(labels.pinSnapshot, () => {
      if (!current || pins.length >= MAX_PINS) return;
      pins.push(current);
      close();
    });
    pin.disabled = pins.length >= MAX_PINS;
    const compare = button(labels.designs, () => {
      playing?.stop();
      options.chooseDesign(boardId);
    });
    compare.disabled = pin.disabled;
    const reset = button(labels.reset, () => {
      for (const restore of resets) restore();
      dialog.scrollTo(0, 0);
    });
    header.append(button(labels.backToPreview, close));
    if (current) header.append(pin);
    header.append(compare, reset);
    const grid = document.createElement("section");
    grid.style.cssText =
      "isolation:isolate;position:relative;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));align-items:start;padding:0 12px 12px";
    dialog.append(header, grid);
    document.body.append(dialog);
    dialog.showModal();
    options.pause(true);
    const addCard = (ref: Reference) => {
      const card = document.createElement("article");
      card.style.cssText = "min-width:0;position:relative;background:Canvas";
      grid.append(card);
      card.onpointerdown = () => {
        if (playing && playing.ref !== ref) playing.stop();
        for (const sibling of grid.children) {
          if (sibling instanceof HTMLElement) sibling.style.zIndex = sibling === card ? "1" : "";
        }
      };
      const { source } = ref;
      if (ref.design) {
        const caption = document.createElement("strong");
        caption.style.overflowWrap = "anywhere";
        caption.textContent = ref.design.path;
        card.append(caption);
        if (ref.design.note) {
          const explanation = document.createElement("details");
          const summary = document.createElement("summary");
          summary.textContent = labels.agent;
          explanation.append(summary, ref.design.note);
          card.append(explanation);
        }
      }
      const tools = document.createElement("div");
      tools.style.cssText =
        "display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px";
      const move = button("✥", null);
      move.setAttribute("aria-label", labels.move);
      move.title = labels.move;
      tools.append(move);
      const resetPosition = moveCanvasCard(move, card, ref.offset);
      resets.add(resetPosition);
      const viewport = document.createElement("div");
      viewport.style.cssText =
        "max-height:55vh;overflow:auto;overscroll-behavior:contain;border:1px solid GrayText";
      const stage = document.createElement("div");
      stage.style.cssText = "position:relative;overflow:hidden";
      viewport.append(stage);
      const note = document.createElement("input");
      note.placeholder = labels.note;
      note.setAttribute("aria-label", labels.note);
      note.value = ref.note;
      note.maxLength = 7900;
      note.style.cssText =
        "box-sizing:border-box;font:inherit;width:100%;padding:10px;margin:8px 0;border:1px solid GrayText;border-radius:8px";
      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;align-items:center";
      const comment = document.createElement("input");
      comment.placeholder = labels.comment;
      comment.setAttribute("aria-label", labels.comment);
      comment.maxLength = 7900;
      comment.style.cssText = note.style.cssText;
      card.append(tools, viewport, note, comment, actions);
      const layer = document.createElement("div");
      layer.style.cssText =
        "position:absolute;inset:0;touch-action:none;cursor:crosshair;display:none";
      const marker = document.createElement("span");
      marker.style.cssText =
        "position:absolute;box-sizing:border-box;border:2px solid;display:none;pointer-events:none";
      const status = document.createElement("output");
      status.style.cssText = "display:block;overflow-wrap:anywhere;font-size:14px;margin:6px 0";
      card.append(status);
      let width = source.width;
      let height = source.height;
      let frame: HTMLIFrameElement | null = null;
      let pick: string | null = null;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cancelPick = () => {
        clearTimeout(timeout);
        pick = null;
      };
      let point: Pick<CanvasDraft, "x" | "y" | "tag" | "selector" | "text" | "area"> | null = null;
      // Let CSS size the stage. Writing its height inside ResizeObserver can
      // resize the observed viewport and trigger a fatal WebView error.
      const fit = () => {
        if (frame && stage.clientWidth)
          frame.style.transform = "scale(" + stage.clientWidth / width + ")";
      };
      const sizeFrame = (target: HTMLIFrameElement) => {
        stage.style.aspectRatio = width + " / " + height;
        target.width = String(width);
        target.height = String(height);
      };
      const select = button(labels.comment, () => {
        playing?.stop();
        const active = layer.style.display === "none";
        layer.style.display = active ? "block" : "none";
        select.setAttribute("aria-pressed", String(active));
        if (!active) {
          cancelPick();
          point = null;
          marker.style.display = "none";
        }
        status.textContent = active ? labels.pick : "";
        update();
      });
      const kind = document.createElement("select");
      kind.style.cssText = "font:inherit;height:44px";
      kind.setAttribute("aria-label", labels.kind);
      kind.add(new Option(labels.change, "change"));
      kind.add(new Option(labels.question, "question"));
      const add = button(labels.add, () => {
        if (!comment.value.trim() || !point || pick) return;
        options.draft({
          url: ref.url,
          comment: comment.value,
          kind: kind.value === "question" ? "question" : "change",
          width,
          height,
          ...point,
        });
        // The native owner dismisses Preview after inserting the draft. Keep the
        // comment available for retry if the composer has reached its context limit.
      });
      const update = () => {
        comment.hidden = kind.hidden = add.hidden = !point;
        add.disabled = !comment.value.trim() || !point || !!pick;
      };
      note.oninput = () => {
        ref.note = note.value;
      };
      comment.oninput = update;
      update();
      actions.append(kind, add);
      tools.append(select);
      const receive = (event: MessageEvent) => {
        if (!frame?.contentWindow || event.source !== frame.contentWindow) return;
        const message = readPageMessage(event.data);
        if (message?.type === "box" && ref.mode === "full") {
          height = pageFrameSize(message.box).h;
          sizeFrame(frame);
        }
        if (
          (message?.type === "picked" || message?.type === "area") &&
          message.requestId === pick &&
          point
        ) {
          cancelPick();
          const el = message.type === "area" ? message.elements[0] : message.element;
          if (el)
            point = {
              ...point,
              tag: el.tagName,
              selector: el.selector,
              text: (message.type === "area"
                ? message.elements.map((item) => item.text).join(" ")
                : el.text
              ).slice(0, 200),
            };
          status.textContent = point.text || point.selector || labels.comment;
          update();
        }
      };
      canvasTargetGesture(layer, marker, (x, y, area) => {
        point = { x, y, area, selector: null, tag: null, text: "" };
        status.textContent = area ? labels.area : labels.comment;
        if (frame?.contentWindow) {
          cancelPick();
          pick = nonce();
          // A snapshot can still be loading. Allow a location-only comment if the bridge is late.
          timeout = setTimeout(() => {
            pick = null;
            update();
          }, 1200);
          if (area)
            requestPageArea(frame.contentWindow, pick, {
              x: area.x * width,
              y: area.y * height,
              w: area.w * width,
              h: area.h * height,
            });
          else requestPagePick(frame.contentWindow, pick, { x: x * width, y: y * height });
        }
        update();
        comment.focus();
      });
      const observer = new ResizeObserver(fit);
      if (source instanceof HTMLCanvasElement) {
        tools.prepend(labels.screenshot);
        source.style.cssText =
          "position:static;width:100%;height:auto;display:block;touch-action:auto";
        source.setAttribute("role", "img");
        source.setAttribute("aria-label", labels.page);
        stage.append(source);
      } else {
        const menu = document.createElement("select");
        menu.style.cssText = "font:inherit;height:44px;max-width:100%";
        menu.setAttribute("aria-label", labels.viewport);
        for (const mode of ["original", "desktop", "tablet", "mobile", "full"] as const)
          menu.add(new Option(labels[mode], mode));
        menu.value = ref.mode;
        tools.prepend(menu);
        const render = () => {
          const mode = ref.mode;
          const preset = mode === "full" || mode === "original" ? null : CANVAS_VIEWPORTS[mode];
          width = preset?.w ?? source.width;
          height = preset?.h ?? source.height;
          marker.style.display = "none";
          layer.style.display = "none";
          select.setAttribute("aria-pressed", "false");
          point = null;
          cancelPick();
          status.textContent = "";
          update();
          frame?.remove();
          frame = document.createElement("iframe");
          frame.title = labels.page;
          frame.sandbox.add("allow-scripts");
          frame.referrerPolicy = "no-referrer";
          frame.style.cssText =
            "position:absolute;top:0;left:0;border:0;transform-origin:top left;background:white;pointer-events:none";
          sizeFrame(frame);
          // Live mode is reachable only through an explicit action on a project file.
          if (ref.design && playing?.ref === ref) {
            frame.style.pointerEvents = "auto";
            frame.srcdoc = playCanvasDesign(source.html, width, height, mode === "full");
          } else
            frame.srcdoc = offlineCanvasPage(source.html, width, height, nonce(), mode === "full");
          stage.prepend(frame);
          fit();
        };
        if (ref.design) {
          const stop = () => {
            visibility?.disconnect();
            visibility = null;
            playing = null;
            play.textContent = labels.play;
            render();
          };
          const play = button(labels.play, () => {
            const active = playing?.ref === ref;
            playing?.stop();
            if (active) return;
            playing = { ref, stop };
            play.textContent = labels.pause;
            render();
            viewport.scrollIntoView({ block: "nearest" });
            visibility = new IntersectionObserver((entries, observer) => {
              if (observer === visibility && entries.at(-1)?.isIntersecting === false) stop();
            });
            visibility.observe(viewport);
          });
          tools.append(play);
        }
        window.addEventListener("message", receive);
        observer.observe(stage);
        menu.onchange = () => {
          ref.mode = menu.value as Mode;
          render();
        };
        render();
      }
      stage.append(layer, marker);
      cleanups.set(ref, () => {
        cancelPick();
        // A pinned bitmap must not retain the detached dialog or its event handlers.
        if (source instanceof HTMLCanvasElement) source.remove();
        if (playing?.ref === ref) {
          visibility?.disconnect();
          visibility = null;
          playing = null;
        }
        resets.delete(resetPosition);
        observer.disconnect();
        window.removeEventListener("message", receive);
        card.remove();
      });
      if (ref !== current)
        actions.append(
          button(labels.removeSnapshot, () => {
            const index = pins.indexOf(ref);
            if (index >= 0) pins.splice(index, 1);
            cleanups.get(ref)?.();
            cleanups.delete(ref);
            pin.disabled = false;
            compare.disabled = false;
          }),
        );
    };
    if (current) addCard(current);
    for (const ref of pins) addCard(ref);
    addDesign = (id, file) => {
      if (id !== boardId || pins.length >= MAX_PINS) return;
      const ref: Reference = {
        url: "file:///" + file.path,
        design: { path: file.path, note: file.note },
        source: {
          html: file.html,
          width: CANVAS_VIEWPORTS.desktop.w,
          height: CANVAS_VIEWPORTS.desktop.h,
        },
        offset: { x: 0, y: 0 },
        mode: "original",
        note: "",
      };
      pins.push(ref);
      addCard(ref);
      pin.disabled = compare.disabled = pins.length >= MAX_PINS;
      grid.lastElementChild?.scrollIntoView({ block: "nearest" });
    };
    if (!current && !pins.length) options.chooseDesign(boardId);
  };
  const finish = (id: string, raw: string | null) => {
    if (!pending || pending.id !== id) return;
    const { url, timer } = pending;
    clearTimeout(timer);
    pending = null;
    const source = readCanvasSnapshot(raw, url) ?? fallback(options.canvas);
    if (source) show({ source, url, offset: { x: 0, y: 0 }, mode: "original", note: "" }, id);
  };
  return {
    close,
    addDesign: (boardId: string, file: CanvasFile) => addDesign?.(boardId, file),
    finish,
    get active() {
      return board !== null;
    },
    open(url: string) {
      if (board || pending) return;
      const id = nonce();
      if (!url || url === "about:blank") return show(null, id);
      pending = { id, url, timer: setTimeout(() => finish(id, null), 2400) };
      if (!options.request(id)) finish(id, null);
    },
    stop() {
      close();
      pins.length = 0;
    },
  };
}
