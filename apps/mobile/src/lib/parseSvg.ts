import { parse, type JsxAST, type Middleware, type XmlAST } from "react-native-svg";

// react-native-svg hands these attributes to native enums that end the app (iOS: abort()) on any
// other value, such as the valid CSS blend mode "overlay".
const FILTER_VALUES: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>> = {
  feBlend: { mode: ["normal", "multiply", "screen", "darken", "lighten"] },
  feColorMatrix: { type: ["matrix", "saturate", "hueRotate", "luminanceToAlpha"] },
  feComposite: { operator: ["over", "in", "out", "atop", "xor", "arithmetic"] },
  feGaussianBlur: { edgeMode: ["duplicate", "wrap", "none"] },
  filter: {
    filterUnits: ["userSpaceOnUse", "objectBoundingBox"],
    primitiveUnits: ["userSpaceOnUse", "objectBoundingBox"],
  },
};

// Without the attribute, react-native-svg uses its default, as the SVG spec does for invalid values.
function dropUnknownFilterValues(element: XmlAST): XmlAST {
  for (const [name, known] of Object.entries(FILTER_VALUES[element.tag] ?? {})) {
    const value = element.props[name];
    if (value !== undefined && !(typeof value === "string" && known.includes(value))) {
      delete element.props[name];
    }
  }
  for (const child of element.children) {
    if (typeof child !== "string") dropUnknownFilterValues(child);
  }
  return element;
}

/** `parse` from react-native-svg, for SVGs that T3 Code did not write. */
export function parseSvg(xml: string, applyStylesheet?: Middleware): JsxAST | null {
  return parse(xml, (root) =>
    dropUnknownFilterValues(applyStylesheet ? applyStylesheet(root) : root),
  );
}
