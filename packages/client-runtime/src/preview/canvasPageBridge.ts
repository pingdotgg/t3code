import { blankNonMarkup } from "@t3tools/shared/htmlMarkup";
import { CANVAS_MOTION_SCRIPT, CANVAS_SNAPSHOT_LIMIT } from "@t3tools/shared/previewCanvas";

/**
 * A page on the canvas runs in a sandboxed frame the app cannot reach into, so it gets a small
 * script that reports the page's painted box, for a frame the size of the work; the element under
 * a point, the elements inside an area and the words selected, for comments on it; and holds its
 * motion still on request.
 */

/** The width pages are laid out at, as a desktop browser shows them. */
export const PAGE_VIEWPORT_WIDTH = 1280;
/** The height pages are laid out at; a page made to fill the screen fills this. */
export const PAGE_VIEWPORT_HEIGHT = 800;
/** A page shown whole is at most this tall; a longer one scrolls inside its frame. */
export const PAGE_MAX_HEIGHT = 60000;

const PAGE_MESSAGE_SOURCE = "t3-canvas-page";
const HOST_MESSAGE_SOURCE = "t3-canvas-host";

/** The part of a page that has something on it, in page px. */
export interface PageBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export function samePageBox(a: PageBox | null | undefined, b: PageBox | null | undefined): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

/** How many of an element's letters, spaces left out, tell it is still the same element. */
export const PAGE_ANCHOR_TEXT_CHARS = 24;

/** An element a comment is on, found again by its selector and the start of its words. */
export interface PageAnchor {
  readonly selector: string;
  /** Its first letters, spaces left out; empty when it has no words. */
  readonly text: string;
}

/** Where an element a comment is on starts now, in the page's px; null when it is gone. */
export interface PageAnchorPlace {
  readonly selector: string;
  readonly at: { readonly x: number; readonly y: number } | null;
}

/** One of the blocks a page's content stacks in, as the bridge finds them. */
export interface PageSection {
  /** Its heading, label or id; its tag when it has none. */
  readonly label: string;
  /** In the page's px. */
  readonly rect: PageBox;
}

/** The element under a comment's pin, as the agent reads it. */
export interface PickedPageElement {
  /** The label of the page section it is in, when the page has sections. */
  readonly section?: string | null;
  readonly tagName: string;
  readonly selector: string | null;
  readonly htmlPreview: string;
  readonly text: string;
  readonly styles: string;
  readonly rect: PageBox;
}

/** Words selected on a page, where they are in its frame, and the element holding them. */
export interface PageSelection {
  readonly text: string;
  /** In the frame's px, as the frame shows it now. */
  readonly rect: PageBox;
  /** In the page's px, scrolled or not. */
  readonly pageRect: PageBox;
  readonly element: PickedPageElement | null;
}

/** A part of a page that paints a colour, or a picture: a stand-in draws these while the canvas zooms. */
export interface PageBlock extends PageBox {
  readonly color: string;
  /** Its corner radius, in page px. */
  readonly r: number;
  /** Its opacity: lower when a filter, such as a blur, softens it. */
  readonly o: number;
}

/** The most blocks a page reports, its largest. */
const PAGE_BLOCKS_MAX = 200;

export type PageMessage =
  | { readonly type: "exit" }
  | { readonly type: "viewport"; readonly frame: PageBox }
  | { readonly type: "box"; readonly box: PageBox; readonly color: string | null }
  | { readonly type: "blocks"; readonly blocks: ReadonlyArray<PageBlock> }
  | { readonly type: "sections"; readonly sections: ReadonlyArray<PageSection> }
  | { readonly type: "anchors"; readonly anchors: ReadonlyArray<PageAnchorPlace> }
  | {
      readonly type: "picked";
      readonly requestId: string;
      readonly element: PickedPageElement | null;
    }
  | {
      readonly type: "area";
      readonly requestId: string;
      /** The area in the page's px. */
      readonly rect: PageBox;
      readonly elements: ReadonlyArray<PickedPageElement>;
    }
  | { readonly type: "selection"; readonly selection: PageSelection | null };

/**
 * Runs inside the page, before its own scripts. Plain ES2017, no imports. Shown whole, the page
 * is one long frame: it reports screen-size facts as one screen, and shows what waits for a scroll.
 */
const bridgeScript = (
  wholePage: boolean,
  width = PAGE_VIEWPORT_WIDTH,
  height = PAGE_VIEWPORT_HEIGHT,
  preview = false,
) => `(() => {
  const SOURCE = ${JSON.stringify(PAGE_MESSAGE_SOURCE)};
  const HOST = ${JSON.stringify(HOST_MESSAGE_SOURCE)};
  const WHOLE = ${wholePage ? "true" : "false"};
  const PREVIEW = ${preview ? "true" : "false"};
  const SCREEN_W = ${width}, SCREEN_H = ${height};
  const post = (message) => { try { parent.postMessage(Object.assign({ source: SOURCE }, message), "*"); } catch (e) {} };
  // Screen units mean one screen, however tall the frame grows: a hero made to fill the screen
  // stays one screen tall. Other origins' stylesheets cannot be read, so only the page's own are.
  const UNIT = /(-?\\d*\\.?\\d+)(?:s|l|d)?v(h|min|max)\\b/g;
  const HAS_UNIT = /\\d(?:s|l|d)?v(?:h|min|max)\\b/;
  const pinUnits = (value) => value.replace(UNIT, (_, n, unit) => {
    const base = unit === "h" ? SCREEN_H : unit === "min" ? Math.min(SCREEN_W, SCREEN_H) : Math.max(SCREEN_W, SCREEN_H);
    return +(parseFloat(n) * base / 100).toFixed(3) + "px";
  });
  const pinRules = (rules) => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const style = rule.style;
      if (style) {
        for (let j = 0; j < style.length; j++) {
          const name = style[j];
          const value = style.getPropertyValue(name);
          if (HAS_UNIT.test(value)) style.setProperty(name, pinUnits(value), style.getPropertyPriority(name));
        }
      }
      if (rule.cssRules) pinRules(rule.cssRules);
    }
  };
  const pinnedSheets = new WeakSet();
  const pinElement = (el) => {
    const value = el.getAttribute && el.getAttribute("style");
    if (value && HAS_UNIT.test(value)) el.setAttribute("style", pinUnits(value));
  };
  const pinSheets = () => {
    for (const sheet of document.styleSheets) {
      if (pinnedSheets.has(sheet)) continue;
      let rules;
      try { rules = sheet.cssRules; } catch (e) { continue; }
      pinnedSheets.add(sheet);
      pinRules(rules);
    }
  };
  const pinAll = () => {
    if (!WHOLE) return;
    pinSheets();
    for (const el of document.querySelectorAll("[style]")) pinElement(el);
  };
  // Only what changed is read: a page that animates by rewriting its DOM each frame would
  // otherwise have the whole document searched each frame.
  let sheetsQueued = false;
  const queueSheets = () => {
    if (sheetsQueued) return;
    sheetsQueued = true;
    Promise.resolve().then(() => { sheetsQueued = false; pinSheets(); });
  };
  const SHEET = /^(STYLE|LINK)$/;
  if (WHOLE) new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") { pinElement(record.target); continue; }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        pinElement(node);
        if (SHEET.test(node.tagName)) queueSheets();
        if (!node.firstElementChild) continue;
        for (const el of node.querySelectorAll("[style]")) pinElement(el);
        if (node.querySelector("style, link")) queueSheets();
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style"] });
  // A linked stylesheet has no rules until it loads.
  if (WHOLE) document.addEventListener("load", (event) => { if (event.target && event.target.tagName === "LINK") queueSheets(); }, true);
  if (WHOLE) {
    try { Object.defineProperty(window, "innerHeight", { configurable: true, get: () => SCREEN_H }); } catch (e) {}
    // Everything is on show at once, so what waits to be scrolled to is shown.
    const RealObserver = window.IntersectionObserver;
    if (typeof RealObserver === "function") {
      window.IntersectionObserver = class extends RealObserver {
        constructor(callback, options) { super(() => {}, options); this.t3Seen = callback; }
        observe(target) {
          super.observe(target);
          setTimeout(() => {
            const box = target.getBoundingClientRect();
            this.t3Seen([{ target: target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: box, intersectionRect: box, rootBounds: null, time: performance.now() }], this);
          }, 0);
        }
      };
    }
  }
  const colorOf = (el) => {
    const c = el ? getComputedStyle(el).backgroundColor : "";
    return c && c !== "transparent" && !/^rgba\\(.*,\\s*0\\)$/.test(c) ? c : null;
  };
  const paintedAt = (x, y) => {
    for (let el = document.elementFromPoint(x, y); el; el = el.parentElement) {
      const c = colorOf(el);
      if (c) return c;
    }
    return null;
  };
  // A block as the stand-in draws it: clipped by what clips it, rounded as it is, and faint when a
  // filter (a blur, a glow) softens it.
  const clipOf = (el) => {
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (getComputedStyle(p).overflow !== "visible") return p.getBoundingClientRect();
    }
    return null;
  };
  const blockOf = (el, box, sx, sy) => {
    const s = getComputedStyle(el);
    const image = s.backgroundImage;
    // A gradient draws as its first colour; a picture as one.
    const color = isMedia(el)
      ? MEDIA_BLOCK
      : colorOf(el) || (image && image !== "none" ? (FIRST_COLOR.exec(image) || [MEDIA_BLOCK])[0] : null);
    if (!color || s.visibility === "hidden" || s.opacity === "0") return null;
    const clip = clipOf(el);
    const left = Math.max(box.left, clip ? clip.left : -Infinity), top = Math.max(box.top, clip ? clip.top : -Infinity);
    const right = Math.min(box.right, clip ? clip.right : Infinity), bottom = Math.min(box.bottom, clip ? clip.bottom : Infinity);
    if (right - left < 1 || bottom - top < 1) return null;
    const corner = s.borderTopLeftRadius;
    const radius = /%$/.test(corner) ? (Math.min(box.width, box.height) * parseFloat(corner)) / 100 : parseFloat(corner) || 0;
    return {
      x: Math.round(left + sx), y: Math.round(top + sy), w: Math.round(right - left), h: Math.round(bottom - top),
      color: color, r: Math.round(Math.min(radius, box.width / 2, box.height / 2)), o: s.filter !== "none" ? 0.5 : 1,
    };
  };
  const painted = (el, pseudo) => {
    if (!el) return false;
    const s = getComputedStyle(el, pseudo || null);
    if (pseudo && (s.content === "none" || s.content === "normal")) return false;
    const bg = s.backgroundColor;
    return (bg && bg !== "transparent" && !/rgba\\(.*,\\s*0\\)$/.test(bg)) || s.backgroundImage !== "none";
  };
  // A design shown on a backdrop, the way a banner is opened on its own: one piece that paints
  // itself, with only a plain colour around it on every side. The frame is just that piece.
  const STAGE_GAP = 8;
  const shown = (el) => {
    if (el.hasAttribute("data-t3-canvas") || /^(SCRIPT|STYLE|LINK|META|TEMPLATE|NOSCRIPT)$/.test(el.tagName)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  };
  const isMedia = (el) => /^(img|canvas|video|svg|picture|iframe)$/i.test(el.tagName);
  const paints = (el) => painted(el) || painted(el, "::before") || painted(el, "::after") || isMedia(el);
  // How much of a piece is painted, by it or the parts it is made of, as a share of its box.
  const paintedShare = (piece) => {
    const o = piece.getBoundingClientRect();
    let covered = 0;
    const visit = (el, depth) => {
      if (paints(el)) {
        const r = el.getBoundingClientRect();
        covered += Math.max(0, Math.min(r.right, o.right) - Math.max(r.left, o.left)) * Math.max(0, Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top));
        return;
      }
      if (depth < 4) for (const child of el.children) visit(child, depth + 1);
    };
    visit(piece, 0);
    return covered / Math.max(1, o.width * o.height);
  };
  const artboard = (pageW, pageH, sx, sy, bounds) => {
    const root = document.documentElement, body = document.body;
    if (!(painted(root) || painted(body))) return null;
    if (getComputedStyle(root).backgroundImage !== "none" || getComputedStyle(body).backgroundImage !== "none") return null;
    const top = Array.prototype.filter.call(body.children, shown);
    // Words alone on a coloured page are a page: the colour is part of the design.
    if (top.length !== 1 || paintedShare(top[0]) < 0.5) return null;
    // A piece that clips is its own box; otherwise what overflows it counts too.
    const o = top[0].getBoundingClientRect();
    const box = getComputedStyle(top[0]).overflow !== "visible"
      ? { l: o.left + sx, t: o.top + sy, r: o.right + sx, b: o.bottom + sy }
      : bounds;
    if (box.l < STAGE_GAP || box.t < STAGE_GAP || pageW - box.r < STAGE_GAP || pageH - box.b < STAGE_GAP) return null;
    const x = Math.floor(box.l), y = Math.floor(box.t);
    return { x: x, y: y, w: Math.ceil(box.r) - x, h: Math.ceil(box.b) - y };
  };
  let last = "";
  const measure = () => {
    const root = document.documentElement;
    const body = document.body;
    if (!root || !body) return;
    // A frame that is not laid out (hidden) has no size to give; it measures again once shown.
    if (root.clientWidth < 1 || window.innerWidth < 1) return;
    const sx = window.scrollX, sy = window.scrollY;
    // A viewport already knows its size. Avoid a style and bounding-box scan
    // of the entire page on every frame while the user drags its corner.
    if (!WHOLE) {
      if (!PREVIEW && !last) {
        last = "viewport";
        post({type: "box", box: {x:0, y:0, w:innerWidth, h:innerHeight},
          color: colorOf(body) || colorOf(root) || "rgb(255, 255, 255)"});
      }
      reportSections(root, sx, sy, false);
      return;
    }
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    const all = body.getElementsByTagName("*");
    const found = [];
    // A captured document already has a definite width and scroll height. It never needs a sketch.
    for (let i = 0; !PREVIEW && i < all.length && i < 5000; i++) {
      const el = all[i];
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.hasAttribute("data-t3-canvas")) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      l = Math.min(l, box.left + sx); t = Math.min(t, box.top + sy);
      r = Math.max(r, box.right + sx); b = Math.max(b, box.bottom + sy);
      // What the page looks like in blocks: what paints a colour, and pictures, big enough to see.
      if (box.width * box.height < BLOCK_MIN_AREA) continue;
      const block = blockOf(el, box, sx, sy);
      if (block) { block.order = found.length; found.push(block); }
    }
    const width = root.clientWidth;
    const pageH = Math.max(root.scrollHeight, body.getBoundingClientRect().bottom + sy);
    let box = !PREVIEW && isFinite(l) ? artboard(width, pageH, sx, sy, { l: l, t: t, r: r, b: b }) : null;
    const piece = box !== null;
    if (PREVIEW) {
      // Captures keep the browser width and the whole scrollable document, including margins.
      box = { x: 0, y: 0, w: width, h: Math.ceil(pageH) };
    } else if (!piece && (painted(root) || painted(body) || !isFinite(l))) {
      // A painted page is all of its width, down to where its content ends.
      const bodyBox = body.getBoundingClientRect();
      const margin = parseFloat(getComputedStyle(body).marginBottom) || 0;
      // A cropped illustration can extend far past its overflow-hidden hero.
      const bottom = Math.max(isFinite(b) ? Math.min(b, pageH) : 0, bodyBox.bottom + sy + margin);
      box = { x: 0, y: 0, w: width, h: Math.max(1, Math.ceil(bottom)) };
    } else if (!piece) {
      // Otherwise the frame hugs what is drawn, with a little room for shadows.
      const pad = 8;
      const x = Math.max(0, Math.floor(l) - pad);
      const y = Math.max(0, Math.floor(t) - pad);
      box = { x: x, y: y, w: Math.max(1, Math.min(root.scrollWidth, Math.ceil(r) + pad) - x), h: Math.max(1, Math.ceil(Math.min(b, pageH)) + pad - y) };
    }
    if (WHOLE) {
      // A page still sized by the frame (screen units in a stylesheet the bridge cannot read)
      // grows by the same amount each time the frame does: it stops at the first repeat.
      const frameH = root.clientHeight;
      const excess = box.y + box.h - frameH;
      if (stuckBox) box = stuckBox;
      else if (lastFrameH > 0 && frameH > lastFrameH && excess > 0 && Math.abs(excess - lastExcess) <= 1) {
        stuckBox = Object.assign({}, box, { h: frameH - box.y });
        box = stuckBox;
      }
      lastFrameH = frameH;
      lastExcess = excess;
    }
    // The colours a stand-in paints while the canvas zooms: the page's, or for a piece on a
    // backdrop, the piece's.
    const color = (piece && paintedAt(box.x + box.w / 2 - sx, box.y + box.h / 2 - sy)) || colorOf(body) || colorOf(root) || "rgb(255, 255, 255)";
    const key = JSON.stringify(box) + color;
    if (key !== last) { last = key; post({ type: "box", box: box, color: color }); }
    // The largest blocks, drawn in the page's order, so later ones cover earlier ones as on the page.
    const seenBlocks = new Set();
    const blocks = found
      .filter((p) => { const k = [p.x, p.y, p.w, p.h, p.color].join(); if (seenBlocks.has(k)) return false; seenBlocks.add(k); return true; })
      .sort((p, q) => q.w * q.h - p.w * p.h).slice(0, BLOCKS_MAX)
      .sort((p, q) => p.order - q.order)
      .map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, color: p.color, r: p.r, o: p.o }));
    const blocksKey = JSON.stringify(blocks);
    if (blocksKey !== lastBlocks) { lastBlocks = blocksKey; post({ type: "blocks", blocks: blocks }); }
    reportSections(root, sx, sy, piece);
  };
  const reportSections = (root, sx, sy, piece) => {
    // A piece on a backdrop is one design, not a page of sections.
    sectionEls = WHOLE && piece ? [] : sectionsOf(root.clientWidth);
    const sections = sectionEls.map((el) => {
      const r = el.getBoundingClientRect();
      return { label: labelOf(el), rect: { x: Math.round(r.left + sx), y: Math.round(r.top + sy), w: Math.round(r.width), h: Math.round(r.height) } };
    });
    const sectionsKey = JSON.stringify(sections);
    if (sectionsKey !== lastSections) { lastSections = sectionsKey; post({ type: "sections", sections: sections }); }
    reportAnchors();
  };
  // Where the elements the page's comments are on start now, so their pins follow them.
  let anchorList = [], lastAnchors = "";
  const reportAnchors = () => {
    if (anchorList.length === 0) return;
    const found = anchorList.map((anchor) => {
      let el = null;
      try { el = document.querySelector(anchor.selector); } catch (e) {}
      const words = el ? (el.textContent || "").replace(/\\s+/g, "").slice(0, ${PAGE_ANCHOR_TEXT_CHARS}) : "";
      if (!el || (anchor.text && words !== anchor.text)) return { selector: anchor.selector, at: null };
      const r = el.getBoundingClientRect();
      if (PREVIEW) {
        const y = WHOLE ? r.top + window.scrollY : r.top;
        const height = WHOLE ? document.documentElement.scrollHeight : innerHeight;
        const visible = r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && y >= 0 && y < height;
        return { selector: anchor.selector, at: visible ? { x: Math.min(innerWidth, r.right), y } : null };
      }
      return { selector: anchor.selector, at: { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY) } };
    });
    const key = JSON.stringify(found);
    if (key !== lastAnchors) { lastAnchors = key; post({ type: "anchors", anchors: found }); }
  };
  let lastFrameH = 0, lastExcess = -1, stuckBox = null, lastSections = "", lastBlocks = "";
  const BLOCK_MIN_AREA = 1600, BLOCKS_MAX = ${PAGE_BLOCKS_MAX}, MEDIA_BLOCK = "rgba(127, 127, 127, 0.25)";
  const FIRST_COLOR = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^()]*\\)/i;
  // The blocks the content stacks in: down from the body while one block holds nearly all of
  // it, then its children that are wide and tall enough to be a section.
  let sectionEls = [];
  const sectionsOf = (width) => {
    let parentEl = document.body;
    for (let depth = 0; parentEl && depth < 6; depth++) {
      const blocks = Array.prototype.filter.call(parentEl.children, (c) =>
        !c.hasAttribute("data-t3-canvas") && c.tagName !== "SCRIPT" && c.tagName !== "STYLE" && c.getBoundingClientRect().height >= 1);
      const total = parentEl.getBoundingClientRect().height;
      if (blocks.length === 1 && total > 0 && blocks[0].getBoundingClientRect().height >= total * 0.9) { parentEl = blocks[0]; continue; }
      const found = blocks.filter((c) => { const r = c.getBoundingClientRect(); return r.height >= 120 && r.width >= width * 0.5; });
      return found.length >= 2 ? found.slice(0, 40) : [];
    }
    return [];
  };
  const labelOf = (el) => {
    const heading = el.querySelector("h1, h2, h3, h4");
    const named = el.getAttribute("aria-label") || (heading && heading.textContent) || el.id || "";
    const text = named.replace(/\\s+/g, " ").trim();
    return text ? text.slice(0, 48) : el.tagName.toLowerCase();
  };
  const sectionOf = (el) => {
    for (const section of sectionEls) if (section === el || section.contains(el)) return labelOf(section);
    return null;
  };
  let queued = false;
  const remeasure = () => {
    if (queued) return;
    queued = true;
    realFrame(() => { queued = false; measure(); });
  };
  const step = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id && /^[A-Za-z][\\w-]*$/.test(el.id) && document.querySelectorAll("#" + el.id).length === 1) return "#" + el.id;
    const parentEl = el.parentElement;
    if (!parentEl) return tag;
    const same = Array.prototype.filter.call(parentEl.children, (c) => c.tagName === el.tagName);
    return same.length > 1 ? tag + ":nth-of-type(" + (same.indexOf(el) + 1) + ")" : tag;
  };
  const selectorOf = (el) => {
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      const part = step(node);
      parts.unshift(part);
      if (part.charAt(0) === "#") break;
    }
    return parts.join(" > ") || null;
  };
  const stylesOf = (el) => {
    const s = getComputedStyle(el);
    return ["color", "background-color", "font-family", "font-size", "font-weight", "width", "height"]
      .map((name) => name + ": " + s.getPropertyValue(name)).join("; ");
  };
  const describe = (el) => {
    const box = el.getBoundingClientRect();
    return {
      section: sectionOf(el),
      tagName: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      htmlPreview: el.outerHTML.slice(0, 1200).replace(/data:image[^"']*/gi, "[image]"),
      text: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300),
      styles: stylesOf(el),
      rect: { x: Math.round(box.left + window.scrollX), y: Math.round(box.top + window.scrollY), w: Math.round(box.width), h: Math.round(box.height) },
    };
  };
  // Outlines on the elements a comment points at; a new comment clears them.
  let hovering = null, hoverBox = null;
  const outlines = [];
  const outlineAt = (el) => {
    const outline = document.createElement("div");
    outline.setAttribute("data-t3-canvas", "");
    outline.style.cssText = "position:absolute;pointer-events:none;z-index:2147483647;border-radius:2px;outline-offset:1px;" +
      "outline:2px solid #4285fa;background:rgba(66,133,250,0.08)";
    const box = el.getBoundingClientRect();
    outline.style.left = box.left + window.scrollX + "px";
    outline.style.top = box.top + window.scrollY + "px";
    outline.style.width = box.width + "px";
    outline.style.height = box.height + "px";
    document.documentElement.appendChild(outline);
    outlines.push(outline);
  };
  const clearOutlines = () => { while (outlines.length) outlines.pop().remove(); };
  const own = (el) => el && el !== document.documentElement && el !== document.body && !el.hasAttribute("data-t3-canvas");
  // The elements inside an area: the outermost ones mostly inside it, the largest first.
  const inside = (area) => {
    const found = [];
    const all = document.body ? document.body.getElementsByTagName("*") : [];
    for (let i = 0; i < all.length && i < 5000; i++) {
      const el = all[i];
      if (!own(el) || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
      const box = el.getBoundingClientRect();
      const size = box.width * box.height;
      if (size < 16) continue;
      const w = Math.min(box.right, area.x + area.w) - Math.max(box.left, area.x);
      const h = Math.min(box.bottom, area.y + area.h) - Math.max(box.top, area.y);
      if (w <= 0 || h <= 0 || (w * h) / size < 0.6) continue;
      if (found.some((outer) => outer.contains(el))) continue;
      found.push(el);
    }
    found.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return found.slice(0, 8);
  };
  // Motion held still, so a moment of a moving page can be commented on.
  const realFrame = window.requestAnimationFrame.bind(window);
  ${preview ? "" : CANVAS_MOTION_SCRIPT}
  // Selected words, reported once the selection settles, so the canvas can offer a comment.
  let selectionTimer = 0;
  const reportSelection = () => {
    clearTimeout(selectionTimer);
    const selection = document.getSelection();
    const text = selection ? selection.toString().replace(/\\s+/g, " ").trim() : "";
    if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !text) {
      post({ type: "selection", selection: null });
      return;
    }
    const range = selection.getRangeAt(0);
    const box = range.getBoundingClientRect();
    if (box.width < 1 && box.height < 1) { post({ type: "selection", selection: null }); return; }
    let holder = range.commonAncestorContainer;
    if (holder && holder.nodeType !== 1) holder = holder.parentElement;
    post({
      type: "selection",
      selection: {
        text: text.slice(0, 600),
        rect: { x: box.left, y: box.top, w: box.width, h: box.height },
        pageRect: { x: Math.round(box.left + window.scrollX), y: Math.round(box.top + window.scrollY), w: Math.round(box.width), h: Math.round(box.height) },
        element: own(holder) ? describe(holder) : null,
      },
    });
  };
  document.addEventListener("selectionchange", () => {
    clearTimeout(selectionTimer);
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) { reportSelection(); return; }
    selectionTimer = setTimeout(reportSelection, 250);
  });
  document.addEventListener("pointerup", () => setTimeout(reportSelection, 0));
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !data || data.source !== HOST) return;
    if (data.type === "hover") {
      const el = document.elementFromPoint(data.x, data.y);
      if (el === hovering) return;
      hoverBox?.remove();
      hoverBox = null;
      hovering = el;
      if (own(el)) {
        outlineAt(el);
        hoverBox = outlines.pop();
      }
      return;
    }
    if (data.type === "pick" || data.type === "area" || data.type === "clear") {
      hoverBox?.remove();
      hoverBox = null;
      hovering = null;
    }
    if (data.type === "pick") {
      if (!data.add) clearOutlines();
      const el = document.elementFromPoint(data.x, data.y);
      const target = own(el) ? el : null;
      if (target) outlineAt(target);
      post({ type: "picked", requestId: data.requestId, element: target ? describe(target) : null });
    } else if (data.type === "area") {
      if (!data.add) clearOutlines();
      const area = { x: data.x, y: data.y, w: data.w, h: data.h };
      let found = inside(area);
      if (found.length === 0) {
        const el = document.elementFromPoint(area.x + area.w / 2, area.y + area.h / 2);
        if (own(el)) found = [el];
      }
      post({
        type: "area",
        requestId: data.requestId,
        rect: { x: Math.round(area.x + window.scrollX), y: Math.round(area.y + window.scrollY), w: Math.round(area.w), h: Math.round(area.h) },
        elements: found.map(describe),
      });
    } else if (data.type === "clear") {
      clearOutlines();
    } else if (data.type === "anchors" && Array.isArray(data.anchors)) {
      anchorList = data.anchors.filter((a) => a && typeof a.selector === "string" && typeof a.text === "string");
      lastAnchors = "";
      reportAnchors();
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) post({type:"exit"});
  });
  // Scrolling and resizing only change the visible rectangle. Coalesce to one post per frame
  // and skip duplicate rectangles while dragging a frame's corner.
  let lastViewport = "";
  const reportViewport = () => {
    if (WHOLE) return;
    const frame = { x: scrollX, y: scrollY, w: innerWidth, h: innerHeight };
    const key = frame.x + "," + frame.y + "," + frame.w + "," + frame.h;
    if (key !== lastViewport) {
      lastViewport = key;
      post({ type: "viewport", frame: frame });
    }
    reportAnchors();
  };
  if (!WHOLE) {
    let pending = false;
    const scheduleViewport = () => {
      if (pending) return;
      pending = true;
      realFrame(() => { pending = false; reportViewport(); });
    };
    window.addEventListener("resize", scheduleViewport);
    window.addEventListener("scroll", scheduleViewport, { passive: true });
  }
  const start = () => {
    reportViewport();
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(remeasure);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(remeasure);
    setTimeout(remeasure, 400);
    setTimeout(remeasure, 1500);
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", () => { pinAll(); start(); });
  document.addEventListener("DOMContentLoaded", () => { pinAll(); remeasure(); });
})();`;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Only for an explicitly started project file in an opaque, scripts-only sandbox.
 * No network resources, nested frames, workers, forms or access to the parent.
 * Removing the frame stops timers too. Captured websites always use offlineCanvasPage.
 */
export function playCanvasDesign(html: string, width: number, height: number, whole: boolean) {
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  const bridge = bridgeScript(whole, width, height, true).replace(/<\/script/gi, "<\\/script");
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><script data-t3-canvas>${bridge}</script>${html}`;
}

export function offlineCanvasPage(
  html: string,
  width: number,
  height: number,
  nonce: string,
  wholePage = false,
) {
  // Policy and bridge precede all untrusted markup. Only the bridge has the per-frame nonce.
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`;
  const restoreScroll = wholePage
    ? ""
    : `document.addEventListener("DOMContentLoaded", () => {
    const {t3ScrollX,t3ScrollY}=document.documentElement.dataset;
    window.scrollTo({left:Number(t3ScrollX)||0,top:Number(t3ScrollY)||0,behavior:"instant"});
  }, {once:true});`;
  const bridge = (restoreScroll + bridgeScript(wholePage, width, height, true)).replace(
    /<\/script/gi,
    "<\\/script",
  );
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><script data-t3-canvas nonce="${nonce}">${bridge}</script><style>html{scrollbar-width:none}html::-webkit-scrollbar{display:none}*,*::after,*::before{animation-duration:0s!important;animation-delay:0s!important;transition:none!important}</style>${html}`;
}

export function hoverPageElement(frame: Window, x: number, y: number) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "hover", x, y }, "*");
}

export function withCanvasBridge(html: string, baseUrl: string, wholePage = true): string {
  const bridge = bridgeScript(wholePage).replace(/<\/script/gi, "<\\/script");
  const head = `<base href="${escapeAttribute(baseUrl)}"><script data-t3-canvas>${bridge}</script><style data-t3-canvas>html{scrollbar-width:none}html::-webkit-scrollbar{display:none}</style>`;
  const scan = blankNonMarkup(html);
  const headTag = /<head(?:\s[^>]*)?>/i.exec(scan);
  if (headTag) {
    const at = headTag.index + headTag[0].length;
    // A page's own <base> wins, so a page that sets one keeps it.
    const ownBase = /<base\s/i.test(scan);
    const injected = ownBase ? head.replace(/^<base [^>]*>/, "") : head;
    return html.slice(0, at) + injected + html.slice(at);
  }
  const htmlTag = /<html(?:\s[^>]*)?>/i.exec(scan);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(scan);
  const at = doctype ? doctype[0].length : 0;
  return `${html.slice(0, at)}${head}${html.slice(at)}`;
}

export function readPageMessage(data: unknown): PageMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as { source?: unknown; type?: unknown };
  if (message.source !== PAGE_MESSAGE_SOURCE) return null;
  if (message.type === "exit") return { type: "exit" };
  if (message.type === "viewport") {
    const { frame } = data as { frame?: unknown };
    return isPageBox(frame) ? { type: "viewport", frame } : null;
  }
  if (message.type === "box") {
    const { box, color } = data as { box?: unknown; color?: unknown };
    return isPageBox(box) ? { type: "box", box, color: isCssColor(color) ? color : null } : null;
  }
  if (message.type === "blocks") {
    const blocks = (data as { blocks?: unknown }).blocks;
    return {
      type: "blocks",
      blocks: Array.isArray(blocks) ? blocks.slice(0, PAGE_BLOCKS_MAX).filter(isPageBlock) : [],
    };
  }
  if (message.type === "anchors") {
    const anchors = (data as { anchors?: unknown }).anchors;
    return {
      type: "anchors",
      anchors: Array.isArray(anchors) ? anchors.filter(isAnchorPlace) : [],
    };
  }
  if (message.type === "sections") {
    const sections = (data as { sections?: unknown }).sections;
    return {
      type: "sections",
      sections: Array.isArray(sections) ? sections.filter(isPageSection) : [],
    };
  }
  if (message.type === "picked") {
    const { requestId, element } = data as { requestId?: unknown; element?: unknown };
    if (typeof requestId !== "string") return null;
    return { type: "picked", requestId, element: isPickedElement(element) ? element : null };
  }
  if (message.type === "area") {
    const { requestId, rect, elements } = data as {
      requestId?: unknown;
      rect?: unknown;
      elements?: unknown;
    };
    if (typeof requestId !== "string" || !isPageBox(rect)) return null;
    return {
      type: "area",
      requestId,
      rect,
      elements: Array.isArray(elements) ? elements.filter(isPickedElement) : [],
    };
  }
  if (message.type === "selection") {
    const selection = (data as { selection?: unknown }).selection;
    return { type: "selection", selection: isPageSelection(selection) ? selection : null };
  }
  return null;
}

function isPageSelection(value: unknown): value is PageSelection {
  if (typeof value !== "object" || value === null) return false;
  const selection = value as Record<string, unknown>;
  return (
    typeof selection.text === "string" &&
    selection.text.trim().length > 0 &&
    isFrameBox(selection.rect) &&
    isFrameBox(selection.pageRect) &&
    (selection.element === null || isPickedElement(selection.element))
  );
}

/** A box in a frame's px, which may be a single line's height or width. */
function isFrameBox(value: unknown): value is PageBox {
  if (typeof value !== "object" || value === null) return false;
  const box = value as Record<string, unknown>;
  return ["x", "y", "w", "h"].every(
    (key) => typeof box[key] === "number" && Number.isFinite(box[key]),
  );
}

/** The least a page draws: smaller is a page measured before it was laid out, not its size. */
const PAGE_MIN_SIZE = 2;

function isPageBox(value: unknown): value is PageBox {
  if (typeof value !== "object" || value === null) return false;
  const box = value as Record<string, unknown>;
  return (
    ["x", "y", "w", "h"].every(
      (key) => typeof box[key] === "number" && Number.isFinite(box[key]),
    ) &&
    (box.w as number) >= PAGE_MIN_SIZE &&
    (box.h as number) >= PAGE_MIN_SIZE
  );
}

function isAnchorPlace(value: unknown): value is PageAnchorPlace {
  if (typeof value !== "object" || value === null) return false;
  const place = value as Record<string, unknown>;
  if (typeof place.selector !== "string") return false;
  if (place.at === null) return true;
  const at = place.at as Record<string, unknown> | undefined;
  return typeof at?.x === "number" && typeof at.y === "number";
}

function isPageSection(value: unknown): value is PageSection {
  if (typeof value !== "object" || value === null) return false;
  const section = value as Record<string, unknown>;
  return typeof section.label === "string" && isPageBox(section.rect);
}

function isPageBlock(value: unknown): value is PageBlock {
  if (!isPageBox(value)) return false;
  const { color, r, o } = value as { color?: unknown; r?: unknown; o?: unknown };
  return (
    isCssColor(color) &&
    typeof r === "number" &&
    r >= 0 &&
    r <= PAGE_MAX_HEIGHT &&
    typeof o === "number" &&
    o >= 0 &&
    o <= 1
  );
}

/** A computed colour, as a page reports one: a page's words never reach a style unchecked. */
const CSS_COLOR = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([\w\s.,%/+-]*\)$/i;

function isCssColor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && CSS_COLOR.test(value);
}

function isPickedElement(value: unknown): value is PickedPageElement {
  if (typeof value !== "object" || value === null) return false;
  const element = value as Record<string, unknown>;
  return (
    (element.section === undefined ||
      element.section === null ||
      typeof element.section === "string") &&
    typeof element.tagName === "string" &&
    (element.selector === null || typeof element.selector === "string") &&
    typeof element.htmlPreview === "string" &&
    typeof element.text === "string" &&
    typeof element.styles === "string" &&
    isPageBox(element.rect)
  );
}

/**
 * Asks a page for the element at a point of its frame, outlining it. `add` keeps the outlines
 * of the comment's earlier places.
 */
export function requestPagePick(
  frame: Window,
  requestId: string,
  point: { readonly x: number; readonly y: number },
  add = false,
) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "pick", requestId, add, ...point }, "*");
}

/** Asks a page for the elements inside an area. The canvas owns the rectangle. */
export function requestPageArea(frame: Window, requestId: string, area: PageBox, add = false) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "area", requestId, add, ...area }, "*");
}

/** Holds a page's motion still (its animations, videos and animation frames), or lets it go. */
export function freezePage(frame: Window, on: boolean) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "freeze", on }, "*");
}

/** Asks a page where the elements its comments are on start now; it tells again as it changes. */
export function requestPageAnchors(frame: Window, anchors: ReadonlyArray<PageAnchor>) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "anchors", anchors }, "*");
}

export function clearPagePick(frame: Window) {
  frame.postMessage({ source: HOST_MESSAGE_SOURCE, type: "clear" }, "*");
}

/** The frame size for a page's box: as tall as the page, up to the limit. */
export function pageFrameSize(box: PageBox): { readonly w: number; readonly h: number } {
  return {
    w: Math.max(1, Math.round(box.w)),
    h: Math.min(PAGE_MAX_HEIGHT, Math.max(1, Math.round(box.h))),
  };
}

/** Accept a capture only for the requested navigation and a usable viewport. */
export function readCanvasSnapshot(raw: unknown, url: string) {
  if (typeof raw !== "string" || raw.length > CANVAS_SNAPSHOT_LIMIT) return null;
  try {
    const value = JSON.parse(raw);
    if (
      value?.url === url &&
      typeof value.html === "string" &&
      [value.width, value.height].every((n) => Number.isInteger(n) && n > 0 && n <= 16384)
    ) {
      return {
        html: value.html as string,
        width: value.width as number,
        height: value.height as number,
      };
    }
  } catch {
    return null;
  }
  return null;
}

// The viewer runs in a WebView on mobile, which sends no screenshot bytes to the composer.
export interface CanvasDraft {
  readonly url: string;
  readonly comment: string;
  /** Fractions of the captured viewport. */
  readonly area?: PageBox | undefined;
  readonly kind: "change" | "question";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly selector: string | null;
  readonly tag: string | null;
  readonly text: string;
}
export const CANVAS_VIEWPORTS = {
  desktop: { w: 1280, h: 800 },
  tablet: { w: 768, h: 1024 },
  mobile: { w: 390, h: 844 },
} as const;
