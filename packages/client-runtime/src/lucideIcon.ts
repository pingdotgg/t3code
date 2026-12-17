import { icons, type IconNode } from "lucide";

const byName: Readonly<Record<string, IconNode>> = icons;

/** A saved Lucide name such as "message-square-dashed" as SVG markup, or null when Lucide has no such icon. */
export function lucideIconSvg(name: string, color = "currentColor"): string | null {
  const key = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const nodes = Object.hasOwn(byName, key) ? byName[key] : undefined;
  return nodes ? lucideNodesSvg(nodes, color) : null;
}

export function lucideNodesSvg(nodes: IconNode, color = "currentColor"): string {
  const body = nodes
    .map(([tag, attributes]) => {
      const attrs = Object.entries(attributes)
        .map(([attr, value]) => `${attr}="${value}"`)
        .join(" ");
      return `<${tag} ${attrs}/>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body.replaceAll("currentColor", color)}</svg>`;
}
