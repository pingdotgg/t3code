import type {
  PreviewAccessibility,
  PreviewAccessibilityUpdate,
  PreviewAccessibleNode,
} from "@t3tools/contracts/preview";
import type { PreviewStreamInput } from "./serverBrowserStream.ts";

const FONT = "24px Arial, sans-serif";
const MEASURE_CACHE_MAX = 4096;
const TEXT_INPUT_ROLES = new Set(["textbox", "combobox", "searchbox", "spinbutton"]);
const DESKTOP_FOCUS_ROLES = new Set([
  "button",
  "link",
  "slider",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "option",
  "menuitem",
  "treeitem",
]);

let instanceCounter = 0;

function createLineSpan(doc: Document): HTMLSpanElement {
  const span = doc.createElement("span");
  span.dir = "auto";
  Object.assign(span.style, {
    position: "absolute",
    lineHeight: "24px",
    whiteSpace: "pre",
    pointerEvents: "var(--t3-hit, auto)",
    transformOrigin: "top left",
  });
  return span;
}

// Text is transparent but must remain hit-testable: Windows queries the local
// browser's accessibility tree at a screen coordinate, even without a click event.
function renderNode(
  group: HTMLElement,
  node: PreviewAccessibleNode,
  measureWidth: (text: string) => number,
) {
  const doc = group.ownerDocument;
  // Pop-out windows have their own realm; compare against the owning window's constructor.
  const HTMLEl = doc.defaultView?.HTMLElement ?? HTMLElement;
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
  for (const [name, number] of [
    ["now", node.value],
    ["min", node.min],
    ["max", node.max],
  ] as const) {
    if (number !== undefined) group.setAttribute("aria-value" + name, String(number));
    else group.removeAttribute("aria-value" + name);
  }
  group.toggleAttribute("data-remote-focused", !!node.focused);
  // A link and its heading share the same text and click targets. A link by
  // itself has no aria-level, so expose the heading inside it.
  const first = group.firstElementChild;
  let content = group;
  if (node.role === "link" && node.level) {
    if (first instanceof HTMLEl && first.getAttribute("role") === "heading") {
      content = first;
    } else {
      content = doc.createElement("span");
      content.setAttribute("role", "heading");
      Object.assign(content.style, { position: "absolute", inset: "0" });
      group.replaceChildren(content);
    }
    content.setAttribute("aria-level", String(node.level));
  } else if (first?.getAttribute("role") === "heading") group.replaceChildren();
  while (content.children.length > node.lines.length) content.lastElementChild?.remove();
  for (const [index, [left, top, w, h, text]] of node.lines.entries()) {
    const current = content.children.item(index);
    const span = current instanceof HTMLEl ? current : content.appendChild(createLineSpan(doc));
    if (span.textContent !== text) span.textContent = text;
    span.style.left = left - x + "px";
    span.style.top = top - y + "px";
    if (text === "") {
      // Empty inputs and password boxes use their direct box size instead of scaling a 1px span.
      span.style.width = w + "px";
      span.style.height = h + "px";
      span.style.transform = "";
    } else {
      const natural = measureWidth(text);
      span.style.width = natural + "px";
      span.style.height = "24px";
      span.style.transform = "scale(" + w / natural + "," + h / 24 + ")";
    }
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
  const idPrefix = `t3-a11y-${++instanceCounter}-`;
  const layer = doc.createElement("div");
  layer.setAttribute("role", "group");
  layer.id = idPrefix + "layer";
  input.setAttribute("aria-controls", layer.id);
  const label = canvas.getAttribute("aria-label") ?? input.getAttribute("aria-label");
  if (label) layer.setAttribute("aria-label", label);
  Object.assign(layer.style, {
    position: "absolute",
    left: "0",
    top: "0",
    overflow: "hidden",
    contain: "layout style size",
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
  const measureCache = new Map<string, number>();
  const measureWidth = (text: string) => {
    const cached = measureCache.get(text);
    if (cached !== undefined) return cached;
    if (measureCache.size >= MEASURE_CACHE_MAX) measureCache.clear();
    const width = Math.max(1, measure.measureText(text).width);
    measureCache.set(text, width);
    return width;
  };
  const entries = new Map<number, { key: string; element: HTMLElement }>();
  let page: PreviewAccessibility | null = null;
  let moving = false;
  let focusedId: string | null = null;
  let frameWidth = 0;
  let frameHeight = 0;

  function syncActiveDescendant() {
    if (!layer.hidden && focusedId) input.setAttribute("aria-activedescendant", focusedId);
    else input.removeAttribute("aria-activedescendant");
  }

  // A screen reader can invoke a control without pointer events. Physical clicks
  // have a click count and already went through the stage's pointer handlers.
  function invoke(event: MouseEvent, group: HTMLElement, node: PreviewAccessibleNode) {
    if (
      moving ||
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
    const x = left + width / 2;
    const y = top + height / 2;
    const at = {
      type: "mouse",
      x,
      y,
      button: "left",
      modifiers: 0,
      clickCount: 1,
    } as const;
    const isCoarsePointer = doc.defaultView?.matchMedia?.("(pointer: coarse)").matches === true;
    if (
      TEXT_INPUT_ROLES.has(node.role) ||
      (!isCoarsePointer && DESKTOP_FOCUS_ROLES.has(node.role))
    ) {
      input.focus({ preventScroll: true });
    }
    send({
      type: "mouse",
      action: "move",
      x,
      y,
      button: "none",
      buttons: 0,
      modifiers: 0,
      clickCount: 0,
    });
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
      // Scale tolerance by both frame and page dimensions so 2x HiDPI + browser zoom
      // (150-300%) rounding never hides the overlay.
      Math.abs(frameWidth * page.height - frameHeight * page.width) >
        2 * (Math.max(frameWidth, frameHeight) + Math.max(page.width, page.height))
    ) {
      layer.hidden = true;
      canvas.removeAttribute("aria-hidden");
      syncActiveDescendant();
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
    syncActiveDescendant();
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
        // Keep the accessibility tree mounted so screen readers retain their place during
        // scrolling, while disabling hit testing and synthetic presses until layout settles.
        moving = true;
        layer.style.setProperty("--t3-hit", "none");
        return;
      }
      moving = false;
      layer.style.removeProperty("--t3-hit");
      page = next;
      focusedId = null;
      const stale = new Set(entries.keys());
      let cursor = layer.firstChild;
      for (const node of next?.nodes ?? []) {
        // Stable nodes keep a screen reader's reading position across unrelated updates.
        stale.delete(node.id);
        const key = JSON.stringify(node);
        const old = entries.get(node.id);
        const element = old?.element ?? doc.createElement("span");
        const domId = idPrefix + node.id;
        if (element.id !== domId) element.id = domId;
        if (node.focused) focusedId = domId;
        if (old?.key !== key) {
          const content = renderNode(element, node, measureWidth);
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
      observer.disconnect();
      input.removeAttribute("aria-activedescendant");
      input.removeAttribute("aria-controls");
      canvas.removeAttribute("aria-hidden");
      layer.remove();
      entries.clear();
      measureCache.clear();
      page = null;
    },
  };
}
