import broadcastCss from "./broadcast.css?inline";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import { useClientSettings, useClientSettingsHydrationStatus } from "./useSettings";

const textBlock = "p, .line, [data-line], li, td, th, h1, h2, h3, h4, h5, h6, blockquote";

function broadcastAttributeTarget(element: Element | null): Element | null {
  // ProseMirror ignores attribute mutations on its contenteditable host, but rebuilds inner nodes.
  let host: Element | null = null;
  for (let current = element; current; current = current.parentElement) {
    if ("isContentEditable" in current && current.isContentEditable) host = current;
  }
  return host ?? element;
}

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

const hexGroup = "[\\da-f]{1,4}";
const ipv4Address = "(?:\\d{1,3}\\.){3}\\d{1,3}";
const ipv6Address = new RegExp(
  `(?<![\\w:])(?:(?:${hexGroup}:){6}${ipv4Address}|(?:${hexGroup}:){1,4}:${ipv4Address}|:(?:(?::${hexGroup}){0,5}:${ipv4Address}|(?::${hexGroup}){1,7})|(?:${hexGroup}:){7}${hexGroup}|(?:${hexGroup}:){1,5}(?::${hexGroup}){1,2}|(?:${hexGroup}:){1,4}(?::${hexGroup}){1,3}|(?:${hexGroup}:){1,3}(?::${hexGroup}){1,4}|(?:${hexGroup}:){1,2}(?::${hexGroup}){1,5}|${hexGroup}:(?::${hexGroup}){1,6}|(?:${hexGroup}:){1,6}:${hexGroup}|(?:${hexGroup}:){1,7}:)(?![\\w:]|\\.\\d)`,
);

const sensitive = new RegExp(
  [
    /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
    ipv6Address,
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
  const { ShadowRoot, StaticRange } = view;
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
  const ownerCounts = new Map<Element, number>();
  const maskedBlocks = new Map<Node, Element>();
  const maskedBlockCounts = new Map<Element, number>();

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  function queue(container: Node | null) {
    if (!container) return;
    const block = isElementOfAnyWindow(container) && container.closest(textBlock);
    dirty.add(block || container);
  }

  function releaseRanges(root: Node, candidateOwners: Set<Element>, candidateMasks: Set<Element>) {
    for (const { range, owner } of ranges.get(root) ?? []) {
      mask?.delete(range);
      if (!owner) continue;
      const count = (ownerCounts.get(owner) ?? 0) - 1;
      if (count > 0) ownerCounts.set(owner, count);
      else {
        ownerCounts.delete(owner);
        candidateOwners.add(owner);
      }
    }
    ranges.delete(root);
    const masked = maskedBlocks.get(root);
    if (!masked) return;
    maskedBlocks.delete(root);
    const count = (maskedBlockCounts.get(masked) ?? 0) - 1;
    if (count > 0) maskedBlockCounts.set(masked, count);
    else {
      maskedBlockCounts.delete(masked);
      candidateMasks.add(masked);
    }
  }

  function pruneAttributes(candidateOwners: Set<Element>, candidateMasks: Set<Element>) {
    for (const owner of candidateOwners) {
      if (!ownerCounts.has(owner)) owner.removeAttribute("data-broadcast-highlight");
    }
    for (const target of candidateMasks) {
      if (!maskedBlockCounts.has(target)) target.removeAttribute("data-broadcast-mask");
    }
  }

  function flush() {
    const candidateOwners = new Set<Element>();
    const candidateMasks = new Set<Element>();
    for (const root of dirty) releaseRanges(root, candidateOwners, candidateMasks);
    for (const root of dirty) {
      if (!root.isConnected) continue;
      const { text, parts } = inlineText(root);
      if (!mask) {
        if (
          isElementOfAnyWindow(root) &&
          !root.matches("input, textarea") &&
          text.search(sensitive) >= 0
        ) {
          const target = broadcastAttributeTarget(root);
          if (target) {
            maskedBlocks.set(root, target);
            maskedBlockCounts.set(target, (maskedBlockCounts.get(target) ?? 0) + 1);
            candidateMasks.delete(target);
            if (!target.hasAttribute("data-broadcast-mask")) {
              target.toggleAttribute("data-broadcast-mask", true);
            }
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
            const owner = broadcastAttributeTarget(
              part.node.parentElement ?? (root instanceof ShadowRoot ? root.host : null),
            );
            if (owner) {
              ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1);
              candidateOwners.delete(owner);
              if (!owner.hasAttribute("data-broadcast-highlight")) {
                owner.toggleAttribute("data-broadcast-highlight", true);
              }
            }
            painted.push({ range, owner });
          }
          if (part.end >= end) break;
          index++;
        }
      }
      if (painted.length) ranges.set(root, painted);
    }
    dirty.clear();
    pruneAttributes(candidateOwners, candidateMasks);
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
        if (ranges.has(node) || maskedBlocks.has(node)) dirty.add(node);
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
    const candidateOwners = new Set<Element>();
    const candidateMasks = new Set<Element>();
    for (const root of ranges.keys()) releaseRanges(root, candidateOwners, candidateMasks);
    for (const root of maskedBlocks.keys()) releaseRanges(root, candidateOwners, candidateMasks);
    pruneAttributes(candidateOwners, candidateMasks);
    registry?.delete("broadcast");
  };
}

export function useBroadcastModeEnabled() {
  const hydrationStatus = useClientSettingsHydrationStatus();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return hydrationStatus === "pending" || enabled;
}

export function useBroadcastMode(view: Window) {
  const enabled = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (enabled ? maskBroadcastText(view.document) : undefined), [enabled, view]);
  return enabled;
}
