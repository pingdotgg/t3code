import type { Middleware, XmlAST } from "react-native-svg";

type Styles = Record<string, string>;

const MAX_VALUE_LENGTH = 256;
const CUSTOM_PROPERTY_RE = /(?<![\w-])(--[\w-]+)\s*:\s*([^;{}]*)/g;
const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,((?:[^()]|\([^()]*\))*))?\)/g;
const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
// The units both of Android's length parsers read; they throw on any other text, upper case included.
const LENGTH_RE = new RegExp(`^${NUMBER}(?:px|em|pt|pc|mm|cm|in|%)?$`);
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
  font: text,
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
    let css = "";
    forEachElement(document, (element) => {
      if (element.tag === "style") css += `${element.children.filter(isText).join("")}\n`;
      const style = styleOf(element);
      if (style) written.set(element, { ...style });
    });
    const root = inlineStyles(document);
    const resolve = customPropertyResolver(css);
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
            : readable(property, resolve(declared), isColor);
        if (value === null) delete style[property];
        else style[property] = value;
      }
    });
    return root;
  };
}

function readable(property: string, value: string | null, isColor: (value: string) => boolean) {
  const read = Object.hasOwn(READABLE, property) ? READABLE[property] : undefined;
  return value === null || read === undefined ? null : read(value, isColor);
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

function isText(child: XmlAST | string) {
  return typeof child === "string";
}

/** Returns null for a value that stays unresolved, so the caller drops its declaration. */
function customPropertyResolver(css: string) {
  const declared = new Map<string, string>();
  for (const [, name = "", value = ""] of css.matchAll(CUSTOM_PROPERTY_RE)) {
    declared.set(name, value.trim());
  }
  const resolved = new Map<string, string | null>();
  const property = (name: string) => {
    if (resolved.has(name)) return resolved.get(name) ?? null;
    // Null while resolving, so a property that refers to itself ends there.
    resolved.set(name, null);
    const value = declared.get(name);
    const result = value === undefined ? null : resolve(value);
    resolved.set(name, result);
    return result;
  };
  const resolve = (value: string): string | null => {
    if (!value.includes("var(")) return value;
    if (value.length > MAX_VALUE_LENGTH) return null;
    let unresolved = false;
    const result = value.replace(VAR_RE, (_match, name: string, fallback: string | undefined) => {
      const substitute =
        property(name) ?? (fallback === undefined ? null : resolve(fallback.trim()));
      if (substitute === null) unresolved = true;
      return substitute ?? "";
    });
    const settled = result.trim();
    return unresolved ||
      settled === "" ||
      settled.length > MAX_VALUE_LENGTH ||
      settled.includes("var(")
      ? null
      : settled;
  };
  return resolve;
}
