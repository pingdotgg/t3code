import type { Middleware, XmlAST } from "react-native-svg";

const MAX_VALUE_LENGTH = 1024;
const CUSTOM_PROPERTY_RE = /(?<![\w-])(--[\w-]+)\s*:\s*([^;{}]*)/g;
const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,((?:[^()]|\([^()]*\))*))?\)/g;
const PAINT_PROPERTIES = new Set([
  "color",
  "fill",
  "floodColor",
  "lightingColor",
  "stopColor",
  "stroke",
]);
const PAINT_KEYWORD_RE = /^(?:none|currentColor|context-fill|context-stroke|url\(#.+\))$/;
const ROOT_PROPERTY_RE = /^(?:color|fill|stroke|font)/;

/**
 * react-native-svg's `inlineStyles` copies stylesheet declarations as written. A paint it cannot
 * read (`var(--fg)`, `oklch(…)`, `inherit`) then draws nothing, where having no declaration draws
 * the default, so those are resolved or dropped. The root's style is also its native view's
 * style: only what it draws with is taken from the stylesheet, never layout such as `margin`.
 */
export function withSvgStylesheet(
  inlineStyles: Middleware,
  isColor: (value: string) => boolean,
): Middleware {
  return (document) => {
    const authored = new Set(Object.keys(styleOf(document) ?? {}));
    const root = inlineStyles(document);
    const resolve = customPropertyResolver(stylesheetText(root));
    forEachElement(root, (element) => {
      const style = styleOf(element);
      if (!style) return;
      for (const [property, declared] of Object.entries(style)) {
        let value = resolve(declared);
        if (value !== null && PAINT_PROPERTIES.has(property)) {
          if (/^currentcolor$/i.test(value)) value = "currentColor";
          else if (!PAINT_KEYWORD_RE.test(value) && !isColor(value)) value = null;
        }
        if (
          value === null ||
          (element === root && !authored.has(property) && !ROOT_PROPERTY_RE.test(property))
        ) {
          delete style[property];
        } else {
          style[property] = value;
        }
      }
    });
    return root;
  };
}

function styleOf(element: XmlAST) {
  const { style } = element.props;
  return typeof style === "object" ? style : undefined;
}

function forEachElement(element: XmlAST, visit: (element: XmlAST) => void) {
  visit(element);
  for (const child of element.children) {
    if (typeof child !== "string") forEachElement(child, visit);
  }
}

function stylesheetText(root: XmlAST) {
  let css = "";
  forEachElement(root, (element) => {
    if (element.tag === "style") css += `${element.children.filter(isText).join("")}\n`;
  });
  return css;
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
