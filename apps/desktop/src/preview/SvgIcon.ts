const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export type SvgNode = readonly [
  tag: string,
  attributes: Readonly<Record<string, string>>,
  children?: ReadonlyArray<SvgNode>,
];

// Preload scripts share the page's CSP, so HTML sinks such as innerHTML throw on pages that
// require Trusted Types (Google Chat, Gmail). Building nodes directly needs no policy.
export function createSvg(
  document: Document,
  [tag, attributes, children = []]: SvgNode,
): SVGElement {
  const element = document.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  for (const child of children) element.appendChild(createSvg(document, child));
  return element;
}
