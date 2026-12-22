import type { Middleware, XmlAST } from "react-native-svg";

type Styles = Record<string, string>;

const MAX_VALUE_LENGTH = 256;
const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
// The units both of Android's length parsers read; they throw on any other text, upper case included.
const UNIT = "(?:px|em|pt|pc|mm|cm|in|%)";
const LENGTH_RE = new RegExp(`^${NUMBER}${UNIT}?$`);
// What the library's shorthand parser reads a size from. It keeps the size's spelling, so the
// unit is checked here: `40PX` would reach Android as written.
const FONT_RE = new RegExp(`^(?:(?:normal|bold|italic) +)*\\d+(?:\\.\\d+)?${UNIT} +[^/]+$`);
const OPACITY_RE = new RegExp(`^${NUMBER}%?$`);
const PAINT_KEYWORD_RE = /^(?:none|currentColor|context-fill|context-stroke|url\(#.+\))$/;
const ROOT_PROPERTY_RE = /^(?:color|fill|stroke|font)/;
const FILLS_FORWARDS_RE = /(?<![\w-])(?:forwards|both)(?![\w-])/;
const INFINITE_RE = /(?<![\w-])infinite(?![\w-])/;
const FADE_PROPERTIES = new Set(["opacity", "fillOpacity", "strokeOpacity"]);

type Read = (value: string, isColor: (value: string) => boolean) => string | null;

const paint: Read = (value, isColor) =>
  /^currentcolor$/i.test(value)
    ? "currentColor"
    : PAINT_KEYWORD_RE.test(value) || isColor(value)
      ? value
      : null;
const matching =
  (pattern: RegExp): Read =>
  (value) =>
    pattern.test(value) ? value : null;
const opacity = matching(OPACITY_RE);
const text: Read = (value) => value;

/**
 * The stylesheet properties the renderer is given, each with a check of its value. Anything
 * else stays out: the native side throws on a length or keyword it cannot read.
 */
const READABLE: Readonly<Record<string, Read>> = {
  color: paint,
  fill: paint,
  floodColor: paint,
  lightingColor: paint,
  stopColor: paint,
  stroke: paint,
  opacity,
  fillOpacity: opacity,
  stopOpacity: opacity,
  strokeOpacity: opacity,
  fontSize: matching(LENGTH_RE),
  strokeWidth: matching(LENGTH_RE),
  display: matching(/^none$/),
  fillRule: matching(/^(?:nonzero|evenodd)$/),
  fontStyle: matching(/^(?:normal|italic|oblique)$/),
  fontWeight: matching(/^(?:normal|bold|bolder|lighter|[1-9]00)$/),
  strokeLinecap: matching(/^(?:butt|round|square)$/),
  strokeLinejoin: matching(/^(?:miter|round|bevel)$/),
  textAnchor: matching(/^(?:start|middle|end)$/),
  font: matching(FONT_RE),
  fontFamily: text,
};

/**
 * react-native-svg's `inlineStyles` copies stylesheet declarations as written, and the renderer
 * draws nothing for a paint it cannot read and throws natively on other values. This keeps a
 * stylesheet declaration only when {@link READABLE} accepts it, so anything else leaves the
 * element as it is drawn without a stylesheet. An element's own `style` is left as written.
 */
export function withSvgStylesheet(
  inlineStyles: Middleware,
  isColor: (value: string) => boolean,
): Middleware {
  return (document) => {
    const written = new Map<XmlAST, Styles>();
    forEachElement(document, (element) => {
      const style = styleOf(element);
      if (style) written.set(element, { ...style });
    });
    const root = inlineStyles(document);
    forEachElement(root, (element) => {
      const style = styleOf(element);
      if (!style) return;
      const own = written.get(element);
      // An entrance animation that keeps its last frame rests visible; the fade it starts
      // from must not be drawn as the still image.
      const restsAtLastFrame = fillsForwards(style);
      for (const [property, declared] of Object.entries(style)) {
        const authored = own?.[property];
        if (authored !== undefined) {
          style[property] = authored;
          continue;
        }
        const value =
          (element === root && !ROOT_PROPERTY_RE.test(property)) ||
          (restsAtLastFrame && FADE_PROPERTIES.has(property)) ||
          declared.length > MAX_VALUE_LENGTH
            ? null
            : readable(property, declared, isColor);
        if (value === null) delete style[property];
        else style[property] = value;
      }
    });
    return root;
  };
}

function readable(property: string, value: string, isColor: (value: string) => boolean) {
  const read = Object.hasOwn(READABLE, property) ? READABLE[property] : undefined;
  // A custom property's value depends on which rules match; it is not resolved here.
  return read === undefined || value.includes("var(") ? null : read(value, isColor);
}

function fillsForwards(style: Styles) {
  const animation = `${style.animation ?? ""} ${style.animationFillMode ?? ""} ${style.animationIterationCount ?? ""}`;
  return (
    animation.length <= 3 * MAX_VALUE_LENGTH &&
    FILLS_FORWARDS_RE.test(animation) &&
    !INFINITE_RE.test(animation)
  );
}

function styleOf(element: XmlAST): Styles | undefined {
  const { style } = element.props;
  return typeof style === "object" ? style : undefined;
}

function forEachElement(element: XmlAST, visit: (element: XmlAST) => void) {
  visit(element);
  for (const child of element.children) {
    if (typeof child !== "string") forEachElement(child, visit);
  }
}
