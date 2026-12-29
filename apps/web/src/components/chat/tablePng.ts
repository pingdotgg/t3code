import { numberedListItems } from "@t3tools/shared/markdownClipboard";

import { type Canvas2D, createCanvas } from "~/lib/imageCanvas";
import { encodeCanvas } from "~/lib/imageCompression";
import { textDirection } from "~/textDirection";
import { readPixelRatio } from "~/lib/pixelRatio";

/*
 * Paints a rendered table onto a canvas from the layout the browser has already computed: one
 * read pass over the table (computed styles and client rects, no DOM writes), then plain canvas
 * draws and an asynchronous PNG encode. Nothing is cloned, no styles are inlined, and nothing is
 * laid out a second time, as an SVG <foreignObject> snapshot would.
 */

/** Space around the table, in CSS pixels, so the outer columns are not cut at the image edge. */
const MARGIN = 16;
const MAX_SCALE = 3;
/** iOS Safari's canvas area limit. A larger table is drawn at a lower scale to fit. */
const MAX_CANVAS_AREA = 16_777_216;
const MAX_CANVAS_SIDE = 16_384;
const ELLIPSIS = "…";
/** Stands in for "no clip" on the axis an `overflow-x`/`overflow-y` box leaves visible. */
const UNBOUNDED = 1e6;
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";
const SVG_PAINT_PROPS =
  "color color-scheme fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin".split(
    " ",
  );
const SVG_CUSTOM_PROP_REF = /var\(\s*(--[\w-]+)/g;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type DrawOp =
  | { kind: "fill"; box: Box; color: string; radius: number; alpha: number }
  | { kind: "stroke"; box: Box; color: string; width: number; radius: number; alpha: number }
  | { kind: "mark"; box: Box; dash: boolean; alpha: number }
  | {
      kind: "text";
      text: string;
      x: number;
      y: number;
      font: string;
      color: string;
      direction: CanvasDirection;
      letterSpacing: string;
      alpha: number;
    }
  | { kind: "image"; box: Box; image: Promise<CanvasImageSource | null>; alpha: number }
  | { kind: "clip"; box: Box }
  | { kind: "unclip" };

interface Ellipsis {
  /** The content edge that text must not cross. */
  readonly right: number;
  done: boolean;
}

interface Scope {
  readonly style: CSSStyleDeclaration;
  readonly alpha: number;
  /** Inside an inline-level box: painted with the text, after every block background. */
  readonly inline: boolean;
  /** Decorations propagate to descendant text without being inherited in computed style. */
  readonly decorations: readonly CSSStyleDeclaration[];
  readonly ellipsis: Ellipsis | null;
  /** The numbers of the nearest list's items. */
  readonly itemNumbers: ReadonlyMap<Element, number> | null;
}

const ROMAN_DIGITS = Object.entries({
  m: 1000,
  cm: 900,
  d: 500,
  cd: 400,
  c: 100,
  xc: 90,
  l: 50,
  xl: 40,
  x: 10,
  ix: 9,
  v: 5,
  iv: 4,
  i: 1,
});

/** The text of an ordered marker, for the list styles chat Markdown uses. */
function orderedMarkerText(type: string, number: number): string | null {
  if (type !== "decimal" && type !== "lower-alpha" && type !== "lower-roman") return null;
  let text = "";
  let rest = number;
  if (type === "lower-alpha") {
    for (; rest > 0; rest = Math.floor((rest - 1) / 26))
      text = String.fromCharCode(97 + ((rest - 1) % 26)) + text;
  } else if (type === "lower-roman" && number < 4000) {
    for (const [digit, value] of ROMAN_DIGITS) for (; rest >= value; rest -= value) text += digit;
  }
  // Browsers also fall back to decimal outside a style's range.
  return `${text || number}.`;
}

const PRESERVED_SPACES = /^(?:pre|pre-wrap|break-spaces)$/;
// Arabic letters (plus tatweel) that join across soft line breaks, excluding right-joining-only and non-joining letters.
const ARABIC_JOINS_LEFT =
  /(?:(?![\u0621-\u0625\u0627\u0629\u062F-\u0632\u0648\u0671-\u0677\u0688-\u0699\u06C0\u06C3-\u06CB\u06CD\u06CF\u06D2\u06D3\u06D5\u06E5\u06E6\u06EE\u06EF])(?=\p{Script=Arabic})\p{L}|\u0640)\p{Mn}*$/u;
const ARABIC_JOINS_RIGHT =
  /^\p{Mn}*(?:(?![\u0621\u0674\u06E5\u06E6])(?=\p{Script=Arabic})\p{L}|\u0640)/u;

function isTransparent(color: string): boolean {
  return color === "transparent" || /^rgba\(.*,\s*0\)$/.test(color);
}

function isOpaque(color: string): boolean {
  return !color.startsWith("rgba(") && !color.includes("/");
}

function canvasFont(style: CSSStyleDeclaration): string {
  // Canvas fonts take a keyword for oblique, not an angle.
  const fontStyle = style.fontStyle.startsWith("oblique") ? "oblique" : style.fontStyle;
  return `${fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

function transformText(text: string, transform: string): string {
  if (transform === "uppercase") return text.toUpperCase();
  if (transform === "lowercase") return text.toLowerCase();
  if (transform === "capitalize")
    return text.replace(
      /(^|\s)(\p{L})/gu,
      (_, space: string, letter: string) => space + letter.toUpperCase(),
    );
  return text;
}

function cornerRadius(value: string, box: Box): number {
  const radius = Number.parseFloat(value) || 0;
  return value.endsWith("%") ? (Math.min(box.width, box.height) * radius) / 100 : radius;
}

const isElementNode = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE;
const isTextNode = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;
const isSvgElement = (node: Element): node is SVGElement => node.namespaceURI === SVG_NAMESPACE;
const isSvgRoot = (node: Element): node is SVGSVGElement =>
  node.namespaceURI === SVG_NAMESPACE && node.localName === "svg";
const isHtmlImage = (node: Element): node is HTMLImageElement =>
  node.namespaceURI === HTML_NAMESPACE && node.localName === "img";
const isHtmlInput = (node: Element): node is HTMLInputElement =>
  node.namespaceURI === HTML_NAMESPACE && node.localName === "input";
const isHtmlBr = (node: Node): node is HTMLBRElement =>
  isElementNode(node) && node.namespaceURI === HTML_NAMESPACE && node.localName === "br";

function inlineSvgPaint(
  source: SVGElement,
  target: SVGElement,
  style: CSSStyleDeclaration,
  view: Window,
  parent?: CSSStyleDeclaration,
): void {
  for (const prop of SVG_PAINT_PROPS) {
    const value = style.getPropertyValue(prop);
    if (!value || ((prop === "fill" || prop === "stroke") && /^url\(/i.test(value))) continue;
    if (!parent || value !== parent.getPropertyValue(prop) || source.hasAttribute(prop))
      target.style.setProperty(prop, value);
  }
  for (let i = 0; i < source.children.length; i++) {
    const child = source.children[i];
    const copy = target.children[i];
    if (child && copy && isSvgElement(child) && isSvgElement(copy))
      inlineSvgPaint(child, copy, view.getComputedStyle(child), view, style);
  }
}

/** A cross-origin image would taint the canvas and fail the whole encode, so test it alone. */
function isReadable(image: HTMLImageElement): boolean {
  const probe = createCanvas(1, 1, "srgb");
  try {
    probe?.context.drawImage(image, 0, 0, 1, 1);
    probe?.context.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

/** Replays draw ops; `images[i]` is the decoded source for an image op at index `i`. */
function paintOps(
  context: Canvas2D["context"],
  scale: number,
  ops: readonly DrawOp[],
  images: readonly (CanvasImageSource | null)[],
): void {
  context.textBaseline = "alphabetic";
  context.textAlign = "left";
  // Snaps hard edges to device pixels so 1px rules stay crisp at any scale.
  const snap = (value: number) => Math.round(value * scale) / scale;
  let font = "";
  for (const [index, op] of ops.entries()) {
    switch (op.kind) {
      case "fill": {
        context.globalAlpha = op.alpha;
        context.fillStyle = op.color;
        if (op.radius > 0) {
          context.beginPath();
          context.roundRect(op.box.x, op.box.y, op.box.width, op.box.height, op.radius);
          context.fill();
        } else {
          const x = snap(op.box.x);
          const y = snap(op.box.y);
          context.fillRect(
            x,
            y,
            Math.max(snap(op.box.x + op.box.width) - x, 1 / scale),
            Math.max(snap(op.box.y + op.box.height) - y, 1 / scale),
          );
        }
        break;
      }
      case "stroke": {
        const inset = op.width / 2;
        context.globalAlpha = op.alpha;
        context.strokeStyle = op.color;
        context.lineWidth = op.width;
        context.beginPath();
        context.roundRect(
          op.box.x + inset,
          op.box.y + inset,
          op.box.width - op.width,
          op.box.height - op.width,
          Math.max(op.radius - inset, 0),
        );
        context.stroke();
        break;
      }
      case "mark": {
        const { x, y, width: w, height: h } = op.box;
        // The fill's color can be any CSS color; reading it back is the simplest way to pick contrast.
        const p = context.getImageData((x + w / 2) * scale, (y + h / 2) * scale, 1, 1).data;
        context.save();
        context.globalAlpha = op.alpha;
        context.strokeStyle = p[0]! * 299 + p[1]! * 587 + p[2]! * 114 > 165_000 ? "#000" : "#fff";
        context.transform(w, 0, 0, h, x, y);
        context.lineWidth = Math.max(1.5 / Math.min(w, h), 0.14);
        context.lineCap = context.lineJoin = "round";
        context.stroke(new Path2D(op.dash ? "M.25 .5H.75" : "M.24 .52L.43 .71L.76 .31"));
        context.restore();
        break;
      }
      case "text": {
        context.globalAlpha = op.alpha;
        // Parsing a font string is the costly part of a text draw; most runs share one.
        if (op.font !== font) {
          font = op.font;
          context.font = op.font;
        }
        context.fillStyle = op.color;
        context.direction = op.direction;
        context.letterSpacing = op.letterSpacing;
        context.fillText(op.text, op.x, op.y);
        break;
      }
      case "image": {
        const image = images[index];
        if (!image) break;
        context.globalAlpha = op.alpha;
        context.drawImage(image, op.box.x, op.box.y, op.box.width, op.box.height);
        break;
      }
      case "clip": {
        context.save();
        context.beginPath();
        context.rect(op.box.x, op.box.y, op.box.width, op.box.height);
        context.clip();
        break;
      }
      case "unclip": {
        context.restore();
        // A restore puts the saved font back too.
        font = "";
        break;
      }
    }
  }
}

/** Copies a rendered `<table>` (and the backdrop behind it) into a PNG. */
export async function renderTablePng(table: HTMLTableElement): Promise<Blob> {
  // A detached table measures 0 x 0 and would copy an empty image over the clipboard.
  if (!table.isConnected) throw new Error("The table left the page before it was drawn.");
  const doc = table.ownerDocument;
  const view = doc.defaultView ?? window;
  const nodeFilter = view.NodeFilter ?? NodeFilter;
  const bounds = table.getBoundingClientRect();
  const width = bounds.width + MARGIN * 2;
  const height = bounds.height + MARGIN * 2;
  const scale = Math.min(
    Math.max(readPixelRatio(table.ownerDocument.defaultView ?? window), 1),
    MAX_SCALE,
    MAX_CANVAS_SIDE / width,
    MAX_CANVAS_SIDE / height,
    Math.sqrt(MAX_CANVAS_AREA / (width * height)),
  );
  // Rounding down keeps the canvas inside both caps; at most a pixel of margin is lost.
  const surface = createCanvas(
    Math.max(1, Math.floor(width * scale)),
    Math.max(1, Math.floor(height * scale)),
    "srgb",
  );
  if (!surface) throw new Error("A canvas is unavailable for the table image.");
  const { canvas, context } = surface;

  const originX = bounds.left - MARGIN;
  const originY = bounds.top - MARGIN;
  const toBox = (rect: DOMRect): Box => ({
    x: rect.left - originX,
    y: rect.top - originY,
    width: rect.width,
    height: rect.height,
  });

  // CSS paints block backgrounds and borders before inline content, whatever the tree order.
  const blockOps: DrawOp[] = [];
  const contentOps: DrawOp[] = [];
  const objectUrls: string[] = [];
  const range = doc.createRange();
  const fontMetrics = new Map<string, { ascent: number; descent: number }>();
  let graphemes: Intl.Segmenter | undefined;

  const metricsFor = (font: string) => {
    let metrics = fontMetrics.get(font);
    if (!metrics) {
      context.font = font;
      const measured = context.measureText("x");
      metrics = {
        ascent: measured.fontBoundingBoxAscent,
        descent: measured.fontBoundingBoxDescent,
      };
      fontMetrics.set(font, metrics);
    }
    return metrics;
  };

  /** A text rect is its line box or its content area; the baseline sits the same in both. */
  const baselineIn = (rect: DOMRect, font: string) => {
    const { ascent, descent } = metricsFor(font);
    return rect.top - originY + (rect.height - ascent - descent) / 2 + ascent;
  };

  const paintBox = (rect: DOMRect, style: CSSStyleDeclaration, alpha: number, ops: DrawOp[]) => {
    const box = toBox(rect);
    if (box.width <= 0 || box.height <= 0) return;
    const radius = cornerRadius(style.borderTopLeftRadius, box);
    if (!isTransparent(style.backgroundColor)) {
      ops.push({ kind: "fill", box, color: style.backgroundColor, radius, alpha });
    }
    const sides = (["Top", "Right", "Bottom", "Left"] as const).map((side) => ({
      side,
      width:
        style[`border${side}Style`] === "none" || style[`border${side}Style`] === "hidden"
          ? 0
          : Number.parseFloat(style[`border${side}Width`]) || 0,
      color: style[`border${side}Color`],
    }));
    const [first] = sides;
    if (
      radius > 0 &&
      first &&
      sides.every((side) => side.width === first.width && side.color === first.color)
    ) {
      if (first.width > 0 && !isTransparent(first.color)) {
        ops.push({ kind: "stroke", box, color: first.color, width: first.width, radius, alpha });
      }
      return;
    }
    for (const { side, width: lineWidth, color } of sides) {
      if (lineWidth <= 0 || isTransparent(color)) continue;
      const edge: Box =
        side === "Top"
          ? { ...box, height: lineWidth }
          : side === "Bottom"
            ? { ...box, y: box.y + box.height - lineWidth, height: lineWidth }
            : side === "Left"
              ? { ...box, width: lineWidth }
              : { ...box, x: box.x + box.width - lineWidth, width: lineWidth };
      ops.push({ kind: "fill", box: edge, color, radius: 0, alpha });
    }
  };

  const pushText = (text: string, rect: DOMRect, scope: Scope, direction?: CanvasDirection) => {
    const { style } = scope;
    const font = canvasFont(style);
    contentOps.push({
      kind: "text",
      text: transformText(text, style.textTransform),
      x: rect.left - originX,
      y: baselineIn(rect, font),
      font,
      color: style.color,
      direction: direction ?? (style.direction === "rtl" ? "rtl" : "ltr"),
      letterSpacing: style.letterSpacing === "normal" ? "0px" : style.letterSpacing,
      alpha: scope.alpha,
    });
  };

  /** A word broken across lines or bidi runs is drawn one contiguous run at a time. */
  const pushBrokenWord = (node: Text, offset: number, word: string, scope: Scope) => {
    graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    let run = "";
    let runStart = offset;
    let runRect: DOMRect | null = null;
    let runDir: CanvasDirection | undefined;
    for (const { segment, index } of graphemes.segment(word)) {
      range.setStart(node, offset + index);
      range.setEnd(node, offset + index + segment.length);
      const rect = range.getBoundingClientRect();
      let joined = false;
      if (runRect) {
        range.setStart(node, runStart);
        const rects = range.getClientRects();
        if (rects.length === 1 && rects[0]) {
          if (rects[0].left < runRect.left - 0.1) runDir ??= "rtl";
          else if (rects[0].right > runRect.right + 0.1) runDir ??= "ltr";
          run += segment;
          runRect = rects[0];
          continue;
        }
        joined =
          Math.abs(rect.top - runRect.top) >= 1 &&
          ARABIC_JOINS_LEFT.test(run) &&
          ARABIC_JOINS_RIGHT.test(segment);
        pushText(joined ? `${run}\u200D` : run, runRect, scope, joined ? "rtl" : runDir);
      }
      run = joined ? `\u200D${segment}` : segment;
      runStart = offset + index;
      runRect = rect;
      runDir = joined ? "rtl" : undefined;
    }
    if (runRect && run) pushText(run, runRect, scope, runDir);
  };

  /** Draws the longest prefix that fits before the ellipsis, as `text-overflow` does. */
  const pushTruncated = (node: Text, start: number, end: number, scope: Scope, right: number) => {
    context.font = canvasFont(scope.style);
    const limit = right - context.measureText(ELLIPSIS).width;
    range.setStart(node, start);
    let low = start;
    let high = end;
    let fitRight = 0;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      range.setEnd(node, middle);
      const rect = range.getBoundingClientRect();
      if (rect.right <= limit) {
        low = middle;
        fitRight = rect.right;
      } else {
        high = middle - 1;
      }
    }
    // Never end on half of a surrogate pair.
    if (low > start && /[\uD800-\uDBFF]/.test(node.data[low - 1] ?? "")) low -= 1;
    range.setEnd(node, Math.max(low, start + 1));
    const lineRect = range.getBoundingClientRect();
    const text = node.data.slice(start, low).trimEnd();
    if (text) pushText(text, lineRect, scope);
    else fitRight = lineRect.left;
    const markRect = new DOMRect(fitRight, lineRect.top, 0, lineRect.height);
    pushText(ELLIPSIS, markRect, scope);
  };

  const pushDecorations = (rects: DOMRectList, scope: Scope) => {
    if (!scope.decorations.length) return;
    const font = canvasFont(scope.style);
    const fontSize = Number.parseFloat(scope.style.fontSize) || 16;
    const { ascent } = metricsFor(font);
    for (const decoration of scope.decorations) {
      const thickness = Math.max(
        1,
        Number.parseFloat(decoration.textDecorationThickness) || fontSize / 16,
      );
      const lines = decoration.textDecorationLine.split(" ");
      for (const rect of rects) {
        const baseline = baselineIn(rect, font);
        for (const line of lines) {
          const y =
            line === "underline"
              ? baseline + fontSize * 0.1
              : line === "line-through"
                ? baseline - fontSize * 0.28
                : line === "overline"
                  ? baseline - ascent
                  : null;
          if (y === null) continue;
          contentOps.push({
            kind: "fill",
            box: {
              x: rect.left - originX,
              y: y - thickness / 2,
              width: rect.width,
              height: thickness,
            },
            color: decoration.textDecorationColor,
            radius: 0,
            alpha: scope.alpha,
          });
        }
      }
    }
  };

  const visitText = (node: Text, scope: Scope) => {
    const { style } = scope;
    if (style.visibility !== "visible") return;
    const data = node.data;
    const start = data.search(/\S/);
    if (start < 0) return;
    const end = data.trimEnd().length;
    range.setStart(node, start);
    range.setEnd(node, end);
    const rects = range.getClientRects();
    const [firstRect] = rects;
    if (!firstRect) return;
    const { ellipsis } = scope;
    if (ellipsis?.done) return;

    const slice = data.slice(start, end);
    const text = PRESERVED_SPACES.test(style.whiteSpace)
      ? slice
      : slice.replace(/[ \t\n\r\f]+/g, " ");
    // Chromium adds a rect for the part an ellipsis leaves visible, so a cut line has two.
    if (
      ellipsis &&
      style.direction !== "rtl" &&
      [...rects].some((rect) => rect.right > ellipsis.right + 0.5) &&
      [...rects].every((rect) => Math.abs(rect.top - firstRect.top) < 1)
    ) {
      ellipsis.done = true;
      pushTruncated(node, start, end, scope, ellipsis.right);
    } else if (rects.length === 1 && !/[\t\n\r\f]/.test(text)) {
      // One rect is one bidi level, so its letters give the direction layout used for it.
      pushText(text, firstRect, scope, textDirection(text));
    } else {
      // Wrapped lines, bidi runs, and tabs: place each word where layout put it.
      for (const match of slice.matchAll(/\S+/g)) {
        const wordStart = start + match.index;
        range.setStart(node, wordStart);
        range.setEnd(node, wordStart + match[0].length);
        const wordRects = range.getClientRects();
        const [wordRect] = wordRects;
        if (!wordRect) continue;
        if (wordRects.length === 1) pushText(match[0], wordRect, scope, textDirection(match[0]));
        else pushBrokenWord(node, wordStart, match[0], scope);
      }
    }
    pushDecorations(rects, scope);
  };

  const visitSvg = (svg: SVGSVGElement, style: CSSStyleDeclaration, alpha: number) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    inlineSvgPaint(svg, clone, style, view);
    // Utility classes turn a disclosure arrow, and the copy has no stylesheet.
    clone.style.rotate = style.rotate;
    // Sprite icons point at a shared <symbol> elsewhere in the document; carry it along.
    const defs = doc.createElementNS(svg.namespaceURI, "defs");
    const copied = new Set<string>();
    const clonedUses = [...clone.querySelectorAll("use")];
    const pending = [...clonedUses];
    for (let use = pending.pop(); use; use = pending.pop()) {
      const href = use.getAttribute("href") ?? use.getAttributeNS(XLINK_NAMESPACE, "href");
      const id = href?.startsWith("#") ? href.slice(1) : null;
      if (!id || copied.has(id) || svg.querySelector(`#${CSS.escape(id)}`)) continue;
      const target = doc.getElementById(id);
      if (!target) continue;
      copied.add(id);
      const copy = target.cloneNode(true) as Element;
      defs.append(copy);
      pending.push(...copy.querySelectorAll("use"));
    }
    if (copied.size) {
      // The copied symbols lose the page's cascade, so give each <use> the custom properties they read.
      const customProps = new Set(
        [...new XMLSerializer().serializeToString(defs).matchAll(SVG_CUSTOM_PROP_REF)].flatMap(
          (match) => match[1] ?? [],
        ),
      );
      const sourceUses = svg.querySelectorAll("use");
      clonedUses.forEach((clonedUse, i) => {
        const sourceUse = sourceUses[i];
        if (!sourceUse || !customProps.size) return;
        const computed = view.getComputedStyle(sourceUse);
        for (const prop of customProps) {
          const value = computed.getPropertyValue(prop).trim();
          if (value) clonedUse.style.setProperty(prop, value);
        }
      });
      clone.prepend(defs);
    }
    if (!clone.hasAttribute("viewBox")) {
      clone.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
    }
    // Rasterize at the output scale so icons stay sharp.
    clone.setAttribute("width", String(rect.width * scale));
    clone.setAttribute("height", String(rect.height * scale));
    const url = URL.createObjectURL(
      new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }),
    );
    objectUrls.push(url);
    const image = new Image();
    image.src = url;
    contentOps.push({
      kind: "image",
      box: toBox(rect),
      image: image.decode().then(
        () => image,
        () => null,
      ),
      alpha,
    });
  };

  const visitImage = (image: HTMLImageElement, style: CSSStyleDeclaration, alpha: number) => {
    if (!image.complete || image.naturalWidth === 0) return;
    // Desktop serves workspace assets from the server's origin, not the page's; the server
    // answers with CORS headers, so a CORS load of the same URL can be drawn.
    let source: Promise<CanvasImageSource | null> = Promise.resolve(image);
    if (!isReadable(image)) {
      const corsImage = new Image();
      corsImage.crossOrigin = "anonymous";
      corsImage.src = image.currentSrc || image.src;
      source = corsImage.decode().then(
        () => (isReadable(corsImage) ? corsImage : null),
        () => null,
      );
    }
    const rect = image.getBoundingClientRect();
    const inset = (side: "Top" | "Right" | "Bottom" | "Left") =>
      (Number.parseFloat(style[`border${side}Width`]) || 0) +
      (Number.parseFloat(style[`padding${side}`]) || 0);
    const box = toBox(rect);
    contentOps.push({
      kind: "image",
      box: {
        x: box.x + inset("Left"),
        y: box.y + inset("Top"),
        width: box.width - inset("Left") - inset("Right"),
        height: box.height - inset("Top") - inset("Bottom"),
      },
      image: source,
      alpha,
    });
  };

  /** The first line of an item's own content, and the font that placed it. */
  const firstLineOf = (item: Element, style: CSSStyleDeclaration) => {
    const walker = doc.createTreeWalker(
      item,
      nodeFilter.SHOW_ELEMENT | nodeFilter.SHOW_TEXT,
      (node) =>
        /^[OU]L$/.test(node.nodeName) ? nodeFilter.FILTER_REJECT : nodeFilter.FILTER_ACCEPT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let rect: DOMRect | undefined;
      if (isHtmlBr(node)) {
        rect = node.getClientRects()[0];
      } else if (isTextNode(node)) {
        const start = node.data.search(/\S/);
        if (start < 0) continue;
        range.setStart(node, start);
        range.setEnd(node, start + 1);
        rect = range.getClientRects()[0];
      }
      if (rect?.height && node.parentElement) {
        return { rect, font: canvasFont(view.getComputedStyle(node.parentElement)) };
      }
    }
    const { left, top, width: itemWidth } = item.getBoundingClientRect();
    const lineHeight =
      Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
    return { rect: new DOMRect(left, top, itemWidth, lineHeight), font: canvasFont(style) };
  };

  /** A `::marker` has no node or rect to read, so its place comes from the item's first line. */
  const pushListMarker = (item: Element, number: number, scope: Scope) => {
    const { style, alpha } = scope;
    const type = style.listStyleType;
    if (type === "none") return;
    const { color } = style;
    const rtl = style.direction === "rtl";
    const itemRect = item.getBoundingClientRect();
    const edge = (rtl ? itemRect.right : itemRect.left) - originX;
    const line = firstLineOf(item, style);
    const baseline = baselineIn(line.rect, line.font);
    if (type === "disc" || type === "circle" || type === "square") {
      const fontSize = Number.parseFloat(style.fontSize);
      const size = Math.max(4, fontSize * 0.35);
      const gap = fontSize * 0.55;
      const box = {
        x: rtl ? edge + gap : edge - gap - size,
        y: baseline - fontSize * 0.3 - size / 2,
        width: size,
        height: size,
      };
      const radius = type === "square" ? 0 : size / 2;
      contentOps.push(
        type === "circle"
          ? { kind: "stroke", box, color, width: 1, radius, alpha }
          : { kind: "fill", box, color, radius, alpha },
      );
      return;
    }
    const text = orderedMarkerText(type, number);
    if (!text) return;
    const font = canvasFont(style);
    context.font = font;
    const gap = context.measureText(" ").width;
    contentOps.push({
      kind: "text",
      text,
      x: rtl ? edge + gap : edge - gap - context.measureText(text).width,
      y: baseline,
      font,
      color,
      direction: rtl ? "rtl" : "ltr",
      letterSpacing: "0px",
      alpha,
    });
  };

  const visitElement = (element: Element, parent: Scope | null) => {
    const style = view.getComputedStyle(element);
    // Clipping hides visually hidden labels; other clip shapes are skipped too.
    const clipRect = style.getPropertyValue("clip");
    if (
      style.display === "none" ||
      style.clipPath !== "none" ||
      (clipRect !== "" && clipRect !== "auto")
    ) {
      return;
    }
    const alpha = (parent?.alpha ?? 1) * (Number.parseFloat(style.opacity) || 0);
    if (alpha <= 0) return;
    const visible = style.visibility === "visible";
    if (isSvgRoot(element)) {
      if (visible) visitSvg(element, style, alpha);
      return;
    }
    // Shapes inside an SVG belong to its root; MathML still descends to its text.
    if (isSvgElement(element)) return;
    if (isHtmlImage(element)) {
      if (visible) visitImage(element, style, alpha);
      return;
    }
    const isCheckbox = isHtmlInput(element) && element.type === "checkbox";
    if (isCheckbox && style.appearance !== "none") {
      const box = toBox(element.getBoundingClientRect());
      const size = Math.min(box.width, box.height);
      if (!visible || size <= 0) return;
      const radius = Math.max(2, size * 0.18);
      const dim = element.matches(":disabled") ? alpha * 0.5 : alpha;
      if (element.checked || element.indeterminate) {
        const color = style.accentColor !== "auto" ? style.accentColor : style.color;
        contentOps.push({ kind: "fill", box, color, radius, alpha: dim });
        contentOps.push({ kind: "mark", box, dash: element.indeterminate, alpha });
      } else {
        contentOps.push({ kind: "stroke", box, color: style.color, width: 1, radius, alpha: dim });
      }
      return;
    }

    const inline = (parent?.inline ?? false) || style.display.startsWith("inline");
    if (visible) {
      for (const rect of element.getClientRects()) {
        paintBox(rect, style, alpha, inline ? contentOps : blockOps);
      }
    }

    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    let clip: Box | null = null;
    let ellipsis = parent?.ellipsis ?? null;
    if (clipsX || clipsY) {
      const box = toBox(element.getBoundingClientRect());
      const left = box.x + (Number.parseFloat(style.borderLeftWidth) || 0);
      const top = box.y + (Number.parseFloat(style.borderTopWidth) || 0);
      const right = box.x + box.width - (Number.parseFloat(style.borderRightWidth) || 0);
      const bottom = box.y + box.height - (Number.parseFloat(style.borderBottomWidth) || 0);
      clip = {
        x: clipsX ? left : -UNBOUNDED,
        y: clipsY ? top : -UNBOUNDED,
        width: clipsX ? right - left : UNBOUNDED * 2,
        height: clipsY ? bottom - top : UNBOUNDED * 2,
      };
      // Both passes: a clipped block's descendants can be block-level boxes too.
      blockOps.push({ kind: "clip", box: clip });
      contentOps.push({ kind: "clip", box: clip });
      if (clipsX && style.textOverflow === "ellipsis") {
        const contentRight = right - (Number.parseFloat(style.paddingRight) || 0);
        ellipsis = { right: contentRight + originX, done: false };
      }
    }
    const scope: Scope = {
      style,
      alpha,
      inline,
      decorations:
        style.textDecorationLine === "none"
          ? (parent?.decorations ?? [])
          : [...(parent?.decorations ?? []), style],
      ellipsis,
      itemNumbers: /^[OU]L$/.test(element.tagName)
        ? new Map(numberedListItems(element).map(({ item, number }) => [item, number]))
        : (parent?.itemNumbers ?? null),
    };
    const itemNumber = parent?.itemNumbers?.get(element);
    if (visible && itemNumber !== undefined && style.display === "list-item") {
      pushListMarker(element, itemNumber, scope);
    }
    for (const child of element.childNodes) {
      if (isElementNode(child)) visitElement(child, scope);
      else if (isTextNode(child)) visitText(child, scope);
    }
    if (clip) {
      blockOps.push({ kind: "unclip" });
      contentOps.push({ kind: "unclip" });
    }
  };

  // The backdrop: the nearest opaque background behind the table and every layer above it.
  const backdrops: string[] = [];
  for (let element = table.parentElement; element; element = element.parentElement) {
    const color = view.getComputedStyle(element).backgroundColor;
    if (isTransparent(color)) continue;
    backdrops.push(color);
    if (isOpaque(color)) break;
  }

  visitElement(table, null);
  try {
    const images = await Promise.all(
      contentOps.map((op) => (op.kind === "image" ? op.image : null)),
    );

    // In device pixels: the canvas rounds its size, and a scaled fill could leave its last row half covered.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (const color of backdrops.toReversed()) {
      context.fillStyle = color;
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.scale(scale, scale);
    paintOps(context, scale, blockOps, []);
    paintOps(context, scale, contentOps, images);

    // A worker encode: Chromium runs main-thread encodes as idle tasks, ~1 s on a busy page.
    const blob = await encodeCanvas(canvas, "srgb", 1, "image/png");
    if (!blob) throw new Error("The table image could not be encoded.");
    return blob;
  } finally {
    for (const url of objectUrls) URL.revokeObjectURL(url);
  }
}
