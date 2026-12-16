// apps/web's sanitizeMath: Words' formulas keep these elements and presentation attributes only.
const MATH_ELEMENTS = new Set(["svg", "g", "text", "tspan", "rect", "path"]);
const MATH_ATTRIBUTES = new Set([
  "xmlns",
  "width",
  "height",
  "viewbox",
  "fill",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "role",
  "aria-label",
  "x",
  "y",
  "dx",
  "dy",
  "d",
  "transform",
  "stroke",
  "stroke-width",
  "text-anchor",
  "data-math-start",
  "data-math-end",
]);
const MATH_STYLE = /^(?:display|vertical-align|overflow|margin|white-space)$/;

// A formula wider than its block scrolls, with room for the glyphs that reach past its box; in a
// table it keeps its width and the table scrolls.
const MATH_SCROLL =
  "max-w-full overflow-x-auto overflow-y-hidden py-0.75 in-[.chat-markdown-table-container]:max-w-none in-[.chat-markdown-table-container]:overflow-visible";

function sanitizeMath(element: Element): boolean {
  if (!MATH_ELEMENTS.has(element.localName)) return false;
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase();
    if (name === "style") {
      const style = attribute.value
        .split(";")
        .filter((rule) => MATH_STYLE.test(rule.split(":")[0]?.trim() ?? ""))
        .join(";");
      if (style) element.setAttribute("style", style);
      else element.removeAttribute("style");
    } else if (!MATH_ATTRIBUTES.has(name)) element.removeAttribute(attribute.name);
  }
  for (const child of Array.from(element.children)) {
    if (!sanitizeMath(child)) child.remove();
  }
  return true;
}

/**
 * apps/web's mathWrapper: each formula Words drew sits in a span that copies and cites as its TeX,
 * carrying its place in the message. Any other SVG, written as raw HTML, shows as its text.
 */
export function drawMath(root: ParentNode) {
  for (const svg of root.querySelectorAll("svg")) {
    if (svg.parentElement?.closest("svg")) continue;
    const start = svg.getAttribute("data-math-start");
    const end = svg.getAttribute("data-math-end");
    if (start === null || end === null || !sanitizeMath(svg)) {
      svg.replaceWith(svg.textContent ?? "");
      continue;
    }
    svg.removeAttribute("data-math-start");
    svg.removeAttribute("data-math-end");
    const tex = (svg.getAttribute("aria-label") ?? "").trim();
    const display = /display:\s*block/.test(svg.getAttribute("style") ?? "");
    const wrapper = document.createElement("span");
    wrapper.dataset.mathStart = start;
    wrapper.dataset.mathEnd = end;
    if (display) {
      wrapper.className = `chat-markdown-math-display block px-0.5 ${MATH_SCROLL}`;
      wrapper.dataset.markdownMath = "display";
      wrapper.dataset.markdownCopy = `\\[\n${tex}\n\\]\n\n`;
    } else {
      // Fallback math fonts can overhang Words' SVG by ~0.2em, especially in headings.
      wrapper.className = `inline-block align-middle px-[0.25em] ${MATH_SCROLL}`;
      // An inherited rtl direction misplaces and clips the SVG's glyphs.
      wrapper.dir = "ltr";
      wrapper.dataset.markdownMath = "inline";
      wrapper.dataset.markdownCopy = `\\(${tex}\\)`;
    }
    svg.replaceWith(wrapper);
    wrapper.append(svg);
  }
}
