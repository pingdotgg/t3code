import broadcastCss from "./broadcast.css?inline";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import { useClientSettings, useClientSettingsHydrated } from "./useSettings";

const textBlock = "p, .line, [data-line], li, td, th, h1, h2, h3, h4, h5, h6, blockquote";
// Not [contenteditable]: dictation makes the composer read-only, and the mask must not change then.
const editor = ".ProseMirror";

function inlineText(root: Node) {
  const block = isElementOfAnyWindow(root) && root.matches(textBlock);
  const parts: Array<{ node: Node; start: number; end: number }> = [];
  let text = "";
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node, start, end: text.length });
    } else if (node !== root && isElementOfAnyWindow(node) && (!block || node.matches(textBlock))) {
      // Outside rich text, join only adjacent text siblings. Nested blocks own their ranges.
      text += "\n";
    } else {
      for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
    }
  }
  collect(root);
  return { text, parts };
}

const sensitive = new RegExp(
  [
    /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
    /(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[\da-f]{0,4}::[\da-f]{1,4}\b/,
    /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/,
    /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/,
    /(?:US\$|[$€£])\s?\d[\d,.\u00a0\u202f]*|\b\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|[$€£]|USD\b)/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "gi",
);

export function maskBroadcastText(doc: Document) {
  const view = doc.defaultView;
  if (!view) return;
  const { HTMLElement, PointerEvent, ShadowRoot, StaticRange } = view;
  const registry = view.CSS.highlights;
  const mask = registry && new view.Highlight();
  if (mask) {
    mask.priority = 2147483647;
    registry.set("broadcast", mask);
  }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(broadcastCss);
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  type MaskedRange = { range: StaticRange; owner: Element | null };
  const ranges = new Map<Node, MaskedRange[]>();
  const maskedInEditors = new Set<Element>();
  const hiddenEditors = new Set<HTMLElement>();

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  function queue(container: Node | null) {
    if (!container) return;
    const block = isElementOfAnyWindow(container) && container.closest(textBlock);
    dirty.add(block || container);
  }

  function clearRanges(root: Node) {
    for (const { range, owner } of ranges.get(root) ?? []) {
      mask?.delete(range);
      owner?.removeAttribute("data-broadcast-highlight");
    }
    ranges.delete(root);
  }

  function flush() {
    for (const root of dirty) clearRanges(root);
    for (const root of dirty) {
      if (!root.isConnected) continue;
      const { text, parts } = inlineText(root);
      if (!mask) {
        if (isElementOfAnyWindow(root) && !root.matches("input, textarea")) {
          const matched = text.search(sensitive) >= 0;
          const host = root.closest(editor);
          if (!host) {
            root.toggleAttribute("data-broadcast-mask", matched);
            continue;
          }
          // Editors ignore attribute changes only on their root, so the whole editor is hidden.
          if (matched) maskedInEditors.add(root);
          else maskedInEditors.delete(root);
          let hidden = false;
          for (const block of maskedInEditors) {
            if (!block.isConnected) maskedInEditors.delete(block);
            else if (host.contains(block)) hidden = true;
          }
          host.toggleAttribute("data-broadcast-mask", hidden);
          if (host instanceof HTMLElement) {
            if (hidden) hiddenEditors.add(host);
            else hiddenEditors.delete(host);
          }
        }
        continue;
      }
      const painted: MaskedRange[] = [];
      let index = 0;
      for (const match of text.matchAll(sensitive)) {
        const end = match.index + match[0].length;
        while (index < parts.length) {
          const part = parts[index]!;
          if (part.start >= end) break;
          if (part.end > match.index && part.end > part.start) {
            const range = new StaticRange({
              startContainer: part.node,
              startOffset: Math.max(0, match.index - part.start),
              endContainer: part.node,
              endOffset: Math.min(part.end, end) - part.start,
            });
            mask.add(range);
            const parent =
              part.node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
            // An editor redraws an element whose attributes change, and the redraw is masked again.
            // broadcast.css styles editor text in forced colors without the attribute.
            const owner = parent?.closest(editor) ? null : parent;
            owner?.toggleAttribute("data-broadcast-highlight", true);
            painted.push({ range, owner });
          }
          if (part.end >= end) break;
          index++;
        }
      }
      if (painted.length) ranges.set(root, painted);
    }
    dirty.clear();
  }

  function scanField(node: Node) {
    if (
      isElementOfAnyWindow(node) &&
      (node.localName === "input" || node.localName === "textarea") &&
      "value" in node &&
      typeof node.value === "string"
    ) {
      node.toggleAttribute("data-broadcast-mask", node.value.search(sensitive) >= 0);
    }
  }
  function visit(root: Node) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node: Node | null = root;
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) queue(node.parentNode);
      else if (isElementOfAnyWindow(node)) {
        if (ranges.has(node)) dirty.add(node);
        scanField(node);
        const shadow = node.shadowRoot;
        if (shadow && node.isConnected && !observers.has(shadow)) observe(shadow);
        if (shadow && !node.isConnected && observers.has(shadow)) {
          disconnect(shadow);
          visit(shadow);
        }
      }
      node = walker.nextNode();
    }
  }
  function input(event: Event) {
    if (isElementOfAnyWindow(event.target)) scanField(event.target);
  }

  // A hidden editor is clipped away, so a press on it lands beneath; focus the editor instead.
  function focusHiddenEditor(event: Event) {
    if (!(event instanceof PointerEvent)) return;
    for (const host of hiddenEditors) {
      if (!host.isConnected) {
        hiddenEditors.delete(host);
        continue;
      }
      const box = host.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
      // Without this, the press moves focus to the element beneath.
      event.preventDefault();
      host.focus();
      return;
    }
  }

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target.parentNode);
      else if (change.type === "attributes") scanField(change.target);
      else {
        queue(change.target);
        change.removedNodes.forEach(visit);
        change.addedNodes.forEach(visit);
        scanField(change.target);
      }
    }
    flush();
  }

  function observe(root: Document | ShadowRoot) {
    const observer = new MutationObserver(onChanges);
    observers.set(root, observer);
    root.adoptedStyleSheets.push(sheet);
    const container = root === doc ? doc.body : root;
    visit(container);
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["value", "type"],
    });
    root.addEventListener("input", input, true);
    // React blur handlers may restore an uncontrolled input's value without an input event.
    root.addEventListener("focusout", input);
    if (!mask) root.addEventListener("pointerdown", focusHiddenEditor, true);
  }

  function disconnect(root: Document | ShadowRoot) {
    observers.get(root)?.disconnect();
    observers.delete(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((value) => value !== sheet);
    root.removeEventListener("input", input, true);
    root.removeEventListener("focusout", input);
    root.removeEventListener("pointerdown", focusHiddenEditor, true);
    for (const field of root.querySelectorAll("[data-broadcast-mask]"))
      field.removeAttribute("data-broadcast-mask");
  }

  observe(doc);
  flush();
  return () => {
    for (const root of observers.keys()) disconnect(root);
    for (const root of ranges.keys()) clearRanges(root);
    registry?.delete("broadcast");
  };
}

export function useBroadcastModeEnabled() {
  const hydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return !hydrated || enabled;
}

export function useBroadcastMode(view: Window) {
  const enabled = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (enabled ? maskBroadcastText(view.document) : undefined), [enabled, view]);
  return enabled;
}
