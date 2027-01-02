import { DIFFS_TAG_NAME, wrapCoreCSS } from "@pierre/diffs";

import { getSanitizedThemeCss, subscribeThemeCss } from "~/themeCss";

const PIERRE_CORE_CSS = wrapCoreCSS();

function isStylesheetElement(node: Node): node is HTMLElement {
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  return (
    element.tagName === "STYLE" ||
    (element.tagName === "LINK" && element.getAttribute("rel") === "stylesheet")
  );
}

function mutationsTouchStylesheets(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === "characterData") {
      if (record.target.parentNode && isStylesheetElement(record.target.parentNode)) return true;
      continue;
    }
    if (record.type === "attributes") {
      if (isStylesheetElement(record.target)) return true;
      continue;
    }
    for (const node of record.addedNodes) {
      if (isStylesheetElement(node)) return true;
    }
    for (const node of record.removedNodes) {
      if (isStylesheetElement(node)) return true;
    }
  }
  return false;
}

function syncRootAttributes(child: Document): void {
  const sourceRoot = document.documentElement;
  const targetRoot = child.documentElement;
  if (targetRoot.className !== sourceRoot.className) targetRoot.className = sourceRoot.className;
  if (targetRoot.style.cssText !== sourceRoot.style.cssText) {
    targetRoot.style.cssText = sourceRoot.style.cssText;
  }
  if (targetRoot.lang !== sourceRoot.lang) targetRoot.lang = sourceRoot.lang;
  if (targetRoot.dir !== sourceRoot.dir) targetRoot.dir = sourceRoot.dir;

  const sourceDataAttrs = new Map<string, string>();
  for (const attr of Array.from(sourceRoot.attributes)) {
    if (attr.name.startsWith("data-") && attr.name !== "data-panel-animations") {
      sourceDataAttrs.set(attr.name, attr.value);
    }
  }
  for (const attr of Array.from(targetRoot.attributes)) {
    if (
      attr.name.startsWith("data-") &&
      attr.name !== "data-panel-animations" &&
      !sourceDataAttrs.has(attr.name)
    ) {
      targetRoot.removeAttribute(attr.name);
    }
  }
  for (const [name, value] of sourceDataAttrs) {
    if (targetRoot.getAttribute(name) !== value) targetRoot.setAttribute(name, value);
  }
  if (targetRoot.getAttribute("data-panel-animations") !== "false") {
    targetRoot.setAttribute("data-panel-animations", "false");
  }
  if (child.body && child.body.className !== document.body.className) {
    child.body.className = document.body.className;
  }
}

function createHeadStylesheetSyncer(child: Document, styleAttr: string): () => void {
  const clonesBySource = new Map<Element, HTMLElement>();
  child.querySelectorAll(`[${styleAttr}]`).forEach((element) => element.remove());

  return () => {
    const sources = Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'));
    const sourceSet = new Set(sources);
    for (const [source, clone] of clonesBySource) {
      if (!sourceSet.has(source)) {
        clone.remove();
        clonesBySource.delete(source);
      }
    }
    let previousClone: HTMLElement | null = null;
    for (const source of sources) {
      let clone = clonesBySource.get(source);
      if (!clone) {
        clone = child.importNode(source, true) as HTMLElement;
        clone.setAttribute(styleAttr, "");
        clonesBySource.set(source, clone);
      } else if (source.tagName === "STYLE") {
        if (clone.textContent !== source.textContent) clone.textContent = source.textContent;
      } else if (source.tagName === "LINK") {
        for (const attr of ["href", "media", "crossorigin"] as const) {
          const next = source.getAttribute(attr);
          if (clone.getAttribute(attr) !== next) {
            if (next === null) clone.removeAttribute(attr);
            else clone.setAttribute(attr, next);
          }
        }
      }
      const expectedPrev = previousClone;
      const firstStyleNode = child.head.querySelector(`[${styleAttr}]`);
      const needsPlacement =
        clone.parentNode !== child.head ||
        (expectedPrev !== null && clone.previousElementSibling !== expectedPrev);
      if (needsPlacement) {
        if (expectedPrev?.parentNode === child.head) expectedPrev.after(clone);
        else if (firstStyleNode && firstStyleNode !== clone) firstStyleNode.before(clone);
        else child.head.append(clone);
      }
      previousClone = clone;
    }
  };
}

function attachAdoptedThemeSheet(child: Document): () => void {
  const childWin = child.defaultView as (Window & typeof globalThis) | null;
  const SheetCtor = childWin?.CSSStyleSheet;
  if (!SheetCtor || !Array.isArray(child.adoptedStyleSheets)) return () => {};
  const childSheet = new SheetCtor();
  const apply = () => {
    const css = getSanitizedThemeCss();
    try {
      childSheet.replaceSync(css);
    } catch {
      childSheet.replaceSync("");
    }
  };
  apply();
  child.adoptedStyleSheets = [...child.adoptedStyleSheets, childSheet];
  const unsubscribe = subscribeThemeCss(apply);
  return () => {
    unsubscribe();
    if (childWin && !childWin.closed && Array.isArray(child.adoptedStyleSheets)) {
      child.adoptedStyleSheets = child.adoptedStyleSheets.filter((sheet) => sheet !== childSheet);
    }
  };
}

export function ensureChildPierreCustomElement(childWin: Window): void {
  const realm = childWin as Window & typeof globalThis;
  const registry = realm.customElements;
  const BaseHTMLElement = realm.HTMLElement;
  if (!registry || !BaseHTMLElement || registry.get(DIFFS_TAG_NAME) != null) return;
  let sheet: CSSStyleSheet | null = null;
  class ChildFileDiffContainer extends BaseHTMLElement {
    constructor() {
      super();
      if (this.shadowRoot != null) return;
      const shadowRoot = this.attachShadow({ mode: "open" });
      if (realm.CSSStyleSheet && Array.isArray(shadowRoot.adoptedStyleSheets)) {
        if (sheet === null) {
          sheet = new realm.CSSStyleSheet();
          sheet.replaceSync(PIERRE_CORE_CSS);
        }
        shadowRoot.adoptedStyleSheets = [sheet];
      } else {
        const style = this.ownerDocument.createElement("style");
        style.dataset.pierreCore = "";
        style.textContent = PIERRE_CORE_CSS;
        shadowRoot.prepend(style);
      }
    }
  }
  registry.define(DIFFS_TAG_NAME, ChildFileDiffContainer);
}

export function observeChildDocumentAppearance(
  child: Document,
  styleAttr = "data-popout-style",
): () => void {
  const syncHead = createHeadStylesheetSyncer(child, styleAttr);
  syncRootAttributes(child);
  syncHead();
  const detachThemeSheet = attachAdoptedThemeSheet(child);

  const rootObserver = new MutationObserver(() => syncRootAttributes(child));
  rootObserver.observe(document.documentElement, { attributes: true });
  rootObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });

  const headObserver = new MutationObserver((records) => {
    if (mutationsTouchStylesheets(records)) syncHead();
  });
  headObserver.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["href", "rel", "media", "crossorigin"],
  });

  return () => {
    rootObserver.disconnect();
    headObserver.disconnect();
    detachThemeSheet();
  };
}
