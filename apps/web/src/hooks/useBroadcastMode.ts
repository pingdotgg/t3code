import broadcastCss from "./broadcast.css?inline";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import { useClientSettings } from "./useSettings";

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
  const { StaticRange } = view;
  const registry = view.CSS.highlights;
  const mask = registry && new view.Highlight();
  if (mask) {
    mask.priority = 2147483647;
    registry.set("broadcast", mask);
  }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(broadcastCss);
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  const ranges = new Map<Node, StaticRange[]>();

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  function queue(node: Node) {
    if (ranges.has(node)) dirty.add(node);
    dirty.add(node.parentElement?.closest("p, .line, [data-line]") ?? node);
  }

  function flush() {
    for (const root of dirty) {
      for (const range of ranges.get(root) ?? []) mask?.delete(range);
      ranges.delete(root);
      if (!root.isConnected) continue;
      const text = root.textContent ?? "";
      if (!mask) {
        const element = isElementOfAnyWindow(root) ? root : root.parentElement;
        element?.toggleAttribute(
          "data-broadcast-mask",
          (element.textContent ?? "").search(sensitive) >= 0,
        );
        continue;
      }
      if (text.search(sensitive) < 0) continue;
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode();
      let offset = 0;
      const painted: StaticRange[] = [];
      for (const match of text.matchAll(sensitive)) {
        const end = match.index + match[0].length;
        while (node && offset < end) {
          const length = node.nodeValue?.length ?? 0;
          if (offset + length > match.index && length > 0) {
            const range = new StaticRange({
              startContainer: node,
              startOffset: Math.max(0, match.index - offset),
              endContainer: node,
              endOffset: Math.min(length, end - offset),
            });
            mask.add(range);
            painted.push(range);
          }
          if (offset + length >= end) break;
          offset += length;
          node = walker.nextNode();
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
      if (node.nodeType === Node.TEXT_NODE) queue(node);
      else if (isElementOfAnyWindow(node)) {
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

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target);
      else if (change.type === "attributes") scanField(change.target);
      else {
        if (isElementOfAnyWindow(change.target)) {
          const group = change.target.closest("p, .line, [data-line]");
          if (group) dirty.add(group);
        }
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
  }

  function disconnect(root: Document | ShadowRoot) {
    observers.get(root)?.disconnect();
    observers.delete(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((value) => value !== sheet);
    root.removeEventListener("input", input, true);
    root.removeEventListener("focusout", input);
    for (const field of root.querySelectorAll("[data-broadcast-mask]"))
      field.removeAttribute("data-broadcast-mask");
  }

  observe(doc);
  flush();
  return () => {
    for (const root of observers.keys()) disconnect(root);
    registry?.delete("broadcast");
  };
}

export function useBroadcastMode(view: Window) {
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (enabled ? maskBroadcastText(view.document) : undefined), [enabled, view]);
  return enabled;
}
