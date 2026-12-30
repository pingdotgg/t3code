import type {
  PreviewAccessibility,
  PreviewAccessibilityUpdate,
  PreviewAccessibleNode,
} from "@t3tools/contracts/preview";
import type { PreviewStreamInput } from "./serverBrowserStream.ts";

// Magnifier may consume the click before it reaches the browser. Defer just the
// two modifiers until we know whether the user is reading or using a shortcut.
function reserveReadingGesture(
  stage: HTMLElement,
  input: HTMLTextAreaElement,
  layer: HTMLElement,
  signal: AbortSignal,
) {
  const pending = new Map<string, KeyboardEvent>();
  let chord = false;
  let readingPointer: number | null = null;
  let rightAlt = false;
  const flush = () => {
    for (const event of pending.values()) input.dispatchEvent(new KeyboardEvent("keydown", event));
    pending.clear();
    chord = false;
  };
  const key = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    const down = event.type === "keydown";
    if (event.code === "AltRight") rightAlt = down;
    if (layer.hidden && !pending.size) return;
    if (!["AltLeft", "ControlLeft", "ControlRight"].includes(event.code)) {
      if (down) flush();
      return;
    }
    if (down) {
      if (!event.repeat) pending.set(event.code, event);
      chord = chord || (event.ctrlKey && event.altKey && !rightAlt);
    } else {
      if (!pending.has(event.code)) return;
      if (!chord) return flush();
      pending.delete(event.code);
      if (!pending.size) chord = false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const pointer = (event: PointerEvent) => {
    if (event.type === "pointerdown") {
      if (
        layer.hidden ||
        event.button !== 0 ||
        !event.ctrlKey ||
        !event.altKey ||
        rightAlt ||
        event.getModifierState("AltGraph")
      ) {
        readingPointer = null;
        flush();
        return;
      }
      readingPointer = event.pointerId;
      // The release must arrive here even when it happens outside the page.
      stage.setPointerCapture(event.pointerId);
    }
    if (event.pointerId !== readingPointer) return;
    if (event.type === "pointerup" || event.type === "pointercancel") readingPointer = null;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const options = { capture: true, signal };
  input.addEventListener("keydown", key, options);
  input.addEventListener("keyup", key, options);
  input.addEventListener(
    "blur",
    () => {
      pending.clear();
      chord = rightAlt = false;
      readingPointer = null;
    },
    options,
  );
  stage.addEventListener("wheel", flush, options);
  for (const name of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const) {
    stage.addEventListener(name, pointer, options);
  }
}

const FONT = "24px Arial, sans-serif";

// Text is transparent but must remain hit-testable: Windows queries the local
// browser's accessibility tree at a screen coordinate, even without a click event.
function renderNode(
  group: HTMLElement,
  node: PreviewAccessibleNode,
  measure: CanvasRenderingContext2D,
) {
  // Chromium turns a screen reader's press into pointer events at the center of this box. Around
  // every line of a wrapped link, that center can be other text, so the box is the first line.
  const [x, y, width, height] = node.lines[0]!;
  Object.assign(group.style, {
    position: "absolute",
    left: x + "px",
    top: y + "px",
    width: width + "px",
    height: height + "px",
    zIndex: node.floating ? "1" : "",
  });
  if (node.role !== "text") group.setAttribute("role", node.role);
  else group.removeAttribute("role");
  if (node.name) group.setAttribute("aria-label", node.name);
  else group.removeAttribute("aria-label");
  for (const state of [
    "checked",
    "pressed",
    "selected",
    "expanded",
    "disabled",
    "level",
  ] as const) {
    if (node[state] !== undefined && !(state === "level" && node.role === "link"))
      group.setAttribute("aria-" + state, String(node[state]));
    else group.removeAttribute("aria-" + state);
  }
  // These roles announce a number, which the server sends as the control's text.
  const value = node.lines[0]![4].trim();
  if (["slider", "spinbutton"].includes(node.role) && value && Number.isFinite(Number(value)))
    group.setAttribute("aria-valuenow", value);
  else group.removeAttribute("aria-valuenow");
  group.toggleAttribute("data-remote-focused", !!node.focused);
  // A link and its heading share the same text and click targets. A link by
  // itself has no aria-level, so expose the heading inside it.
  const first = group.firstElementChild;
  let content = group;
  if (node.role === "link" && node.level) {
    if (first instanceof HTMLElement && first.getAttribute("role") === "heading") {
      content = first;
    } else {
      content = group.ownerDocument.createElement("span");
      content.setAttribute("role", "heading");
      Object.assign(content.style, { position: "absolute", inset: "0" });
      group.replaceChildren(content);
    }
    content.setAttribute("aria-level", String(node.level));
  } else if (first?.getAttribute("role") === "heading") group.replaceChildren();
  while (content.children.length > node.lines.length) content.lastElementChild?.remove();
  for (const [index, [left, top, w, h, text]] of node.lines.entries()) {
    const current = content.children.item(index);
    const span =
      current instanceof HTMLElement
        ? current
        : content.appendChild(group.ownerDocument.createElement("span"));
    span.dir = "auto";
    if (span.textContent !== text) span.textContent = text;
    const natural = Math.max(1, measure.measureText(text).width);
    Object.assign(span.style, {
      position: "absolute",
      left: left - x + "px",
      top: top - y + "px",
      width: natural + "px",
      height: "24px",
      lineHeight: "24px",
      whiteSpace: "pre",
      pointerEvents: "auto",
      transformOrigin: "top left",
      transform: "scale(" + w / natural + "," + h / 24 + ")",
    });
  }
  return content;
}

/** Shared by web, Electron and the browser WebView. Keeps the video and keyboard focus intact. */
export function createPreviewAccessibility(
  canvas: HTMLCanvasElement,
  input: HTMLTextAreaElement,
  send: (message: PreviewStreamInput) => void,
) {
  const doc = canvas.ownerDocument;
  const stage = canvas.parentElement!;
  const layer = doc.createElement("div");
  layer.setAttribute("role", "document");
  const label = canvas.getAttribute("aria-label") ?? input.getAttribute("aria-label");
  if (label) layer.setAttribute("aria-label", label);
  Object.assign(layer.style, {
    position: "absolute",
    left: "0",
    top: "0",
    overflow: "hidden",
    pointerEvents: "none",
    touchAction: "none",
    color: "transparent",
    forcedColorAdjust: "none",
    userSelect: "none",
    webkitUserSelect: "none",
    webkitTouchCallout: "none",
    cursor: "default",
    transformOrigin: "top left",
    font: FONT,
    letterSpacing: "normal",
    textAlign: "left",
  });
  const measure = doc.createElement("canvas").getContext("2d")!;
  measure.font = FONT;
  const life = new AbortController();
  const entries = new Map<number, { key: string; element: HTMLElement }>();
  let page: PreviewAccessibility | null = null;
  let frameWidth = 0;
  let frameHeight = 0;
  let listening = false;
  // A screen reader can invoke a control without pointer events. Physical clicks
  // have a click count and already went through the stage's pointer handlers.
  function invoke(event: MouseEvent, group: HTMLElement, node: PreviewAccessibleNode) {
    if (
      event.detail !== 0 ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey ||
      input.disabled ||
      layer.hidden
    )
      return;
    const index =
      event.target === event.currentTarget || event.target === group
        ? 0
        : Array.prototype.indexOf.call(group.children, event.target);
    const span = group.children.item(index);
    const line = node.lines[index];
    if (!span || !line) return;
    const rect = span.getBoundingClientRect();
    if (doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== span)
      return;
    const [left, top, width, height] = line;
    const at = {
      type: "mouse",
      x: left + width / 2,
      y: top + height / 2,
      button: "left",
      modifiers: 0,
      clickCount: 1,
    } as const;
    if (["textbox", "combobox", "searchbox", "spinbutton"].includes(node.role)) {
      input.focus({ preventScroll: true });
    }
    send({ ...at, action: "down", buttons: 1 });
    send({ ...at, action: "up", buttons: 0 });
  }
  function align() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (
      !page?.nodes.length ||
      !w ||
      !h ||
      !frameWidth ||
      !frameHeight ||
      Math.abs(frameWidth * page.height - frameHeight * page.width) >
        2 * Math.max(page.width, page.height)
    ) {
      layer.hidden = true;
      canvas.removeAttribute("aria-hidden");
      return;
    }
    // Match object-fit: contain, including letterboxing and downsampled motion frames.
    const scale = Math.min(w / frameWidth, h / frameHeight);
    const imageWidth = frameWidth * scale;
    const imageHeight = frameHeight * scale;
    layer.style.width = page.width + "px";
    layer.style.height = page.height + "px";
    layer.style.transform =
      "translate(" +
      (w - imageWidth) / 2 +
      "px," +
      (h - imageHeight) / 2 +
      "px) scale(" +
      imageWidth / page.width +
      "," +
      imageHeight / page.height +
      ")";
    layer.hidden = false;
    canvas.setAttribute("aria-hidden", "true");
    if (!listening) {
      listening = true;
      reserveReadingGesture(stage, input, layer, life.signal);
    }
  }
  // A pop-out window's resize reaches only an observer made by that window.
  const observer = new (doc.defaultView ?? window).ResizeObserver(align);
  observer.observe(canvas);
  layer.hidden = true;
  canvas.after(layer);
  return {
    painted() {
      if (frameWidth === canvas.width && frameHeight === canvas.height) return;
      frameWidth = canvas.width;
      frameHeight = canvas.height;
      align();
    },
    update(next: PreviewAccessibilityUpdate) {
      if (next === "moving") {
        page = null;
        align();
        return;
      }
      page = next;
      const stale = new Set(entries.keys());
      let cursor = layer.firstChild;
      for (const node of next?.nodes ?? []) {
        // Stable nodes keep a screen reader's reading position across unrelated updates.
        stale.delete(node.id);
        const key = JSON.stringify(node);
        const old = entries.get(node.id);
        const element = old?.element ?? doc.createElement("span");
        if (old?.key !== key) {
          const content = renderNode(element, node, measure);
          element.onclick =
            node.disabled || ["text", "heading", "img"].includes(node.role)
              ? null
              : (event) => invoke(event, content, node);
          entries.set(node.id, { key, element });
        }
        if (element === cursor) cursor = cursor.nextSibling;
        else layer.insertBefore(element, cursor);
      }
      for (const id of stale) {
        entries.get(id)?.element.remove();
        entries.delete(id);
      }
      align();
    },
    stop() {
      life.abort();
      observer.disconnect();
      canvas.removeAttribute("aria-hidden");
      layer.remove();
      entries.clear();
      page = null;
    },
  };
}
