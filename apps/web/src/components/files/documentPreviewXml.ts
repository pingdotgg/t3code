import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { decodeHTMLStrict as decodeEntities } from "entities";
import { PreviewError } from "./previewFailure";
import {
  expandXmlName,
  MAX_XML_DEPTH,
  MAX_XML_NODES,
  tryParseXmlFast,
  type XmlNode,
} from "@t3tools/client-runtime/xml-document";

export type { XmlNode };

type OrderedXml = { [key: string]: OrderedXml[] | Record<string, string> | string };
const ESCAPE_TEST_RE = /[&<>"]/;
const ESCAPE_RE = /[&<>"]/g;
const ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
export const escape = (value: string) =>
  ESCAPE_TEST_RE.test(value) ? value.replace(ESCAPE_RE, (ch) => ESCAPE_MAP[ch]!) : value;

export function parseXml(source: string): XmlNode {
  // EPUB XHTML commonly declares an external DTD: discard it without resolving it. Any other
  // declaration is rejected; CDATA, comments and processing instructions pass through untouched.
  let declares = false;
  source = source.replaceAll(
    /<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:]]>|$)|<!--[\s\S]*?(?:-->|$)|(<!DOCTYPE\s+[^<>[\]]*(?:\[\s*\]\s*)?>)|(<!\s*(?:DOCTYPE|ENTITY))/gi,
    (markup, externalDoctype?: string, declaration?: string) => {
      if (declaration) declares = true;
      return externalDoctype ? " " : markup;
    },
  );
  if (source.length > 8 * 1024 * 1024 || declares) throw new PreviewError({ code: "xml-invalid" });
  const fast = tryParseXmlFast(source);
  if (fast !== null) return fast;
  if (XMLValidator.validate(source) !== true) throw new PreviewError({ code: "xml-invalid" });
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
    cdataPropName: "#cdata",
  });
  let ordered: OrderedXml[];
  try {
    ordered = parser.parse(source) as OrderedXml[];
  } catch (cause) {
    const deep = cause instanceof Error && cause.message === "Maximum nested tags exceeded";
    throw new PreviewError({ code: deep ? "xml-too-deep" : "xml-invalid" });
  }
  let count = 0;
  function convert(
    items: OrderedXml[],
    depth: number,
    inherited: Record<string, string>,
  ): XmlNode[] {
    if (depth > MAX_XML_DEPTH) throw new PreviewError({ code: "xml-too-deep" });
    return items.map((item) => {
      if (++count > MAX_XML_NODES) throw new PreviewError({ code: "xml-too-much-content" });
      const name = Object.keys(item).find((key) => key !== ":@") ?? "#text";
      const value = item[name];
      if (name === "#text" && typeof value === "string" && !item[":@"]) {
        return { name, attrs: {}, children: [], text: decodeEntities(value) };
      }
      if (name === "#cdata") {
        const literal = Array.isArray(value)
          ? value.map((part) => part["#text"] ?? "").join("")
          : "";
        return { name: "#text", attrs: {}, children: [], text: literal };
      }
      const attrs = Object.fromEntries(
        Object.entries((item[":@"] ?? {}) as Record<string, string>).map(([key, value]) => {
          // fast-xml-parser accepts raw '<' in element attributes, which can mask declarations
          // above. Processing instructions end at their first '?>', so their data may hold '<'.
          if (!name.startsWith("?") && value.includes("<"))
            throw new PreviewError({ code: "xml-invalid" });
          return [key, decodeEntities(value)];
        }),
      );
      let namespaces = inherited;
      for (const [key, value] of Object.entries(attrs)) {
        if (key !== "xmlns" && !key.startsWith("xmlns:")) continue;
        if (namespaces === inherited)
          namespaces = Object.create(inherited) as Record<string, string>;
        namespaces[key === "xmlns" ? "" : key.slice(6)] = value;
      }
      return {
        name: expandXmlName(name, namespaces, false),
        attrs: Object.fromEntries(
          Object.entries(attrs).map(([key, value]) => [
            expandXmlName(key, namespaces, true),
            value,
          ]),
        ),
        children: Array.isArray(value) ? convert(value, depth + 1, namespaces) : [],
        text: typeof value === "string" ? decodeEntities(value) : "",
      };
    });
  }
  return {
    name: "root",
    attrs: {},
    children: convert(ordered, 0, Object.create(null) as Record<string, string>),
    text: "",
  };
}
export function find(node: XmlNode, name: string, skip?: string): XmlNode[] {
  const matches: XmlNode[] = [];
  const suffix = name.includes(":") ? null : `:${name}`;
  function visit(parent: XmlNode) {
    for (const child of parent.children) {
      if (child.name === skip) continue;
      if (child.name === name || (suffix !== null && child.name.endsWith(suffix)))
        matches.push(child);
      else if (child.children.length) visit(child);
    }
  }
  visit(node);
  return matches;
}
export function text(node: XmlNode): string {
  if (node.name === "office:annotation" || node.name === "text:script") return "";
  if (node.name === "text:s") return " ".repeat(repeat(node.attrs["text:c"], 100, 0));
  if (node.name === "text:tab") return "\t";
  if (node.name === "text:line-break") return "\n";
  // An XHTML line break, as in an EPUB heading or contents label, also separates words.
  if (node.name === "br") return "\n";
  if (node.name === "ruby") return rubyText(node, text);
  if (node.name === "text:ruby-text") {
    const reading = node.children.map(text).join("");
    return reading.trim() ? `(${reading})` : "";
  }
  if (node.name === "#text") return node.text;
  if (node.children.length === 1) return text(node.children[0]!);
  return node.children.map(text).join("");
}
// Not markdownClipboard's scriptNumber: its import chain decodes entities through `document`, which workers lack.
export function scriptNumber(script: "sup" | "sub", value: string): string | undefined {
  // A charge such as the 2+ of Ca²⁺ or the + of Na⁺ is a raised number too, as in the server text.
  if (!/^(?:[+−-]?\d+[+−-]?|[+−-])$/u.test(value)) return undefined;
  const glyphs = script === "sup" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻" : "₀₁₂₃₄₅₆₇₈₉₊₋";
  return value
    .replace(/\+/gu, glyphs[10]!)
    .replace(/[−-]/gu, glyphs[11]!)
    .replace(/\d/gu, (digit) => glyphs[+digit]!);
}
// A plain-text title cannot place an XHTML ruby reading above its base, so keep it in
// brackets, as an <rp> fallback would, unless the book already gives <rp> brackets.
export function rubyText(node: XmlNode, part: (node: XmlNode) => string): string {
  const parts = node.children.filter((child) => child.name !== "#text" || child.text.trim());
  return node.children
    .map((child) => {
      const value = part(child);
      const rtc = child.name === "rtc";
      if ((child.name !== "rt" && !rtc) || !value.trim()) return value;
      if (rtc && child.children.some((c) => c.name === "rp")) return value;
      const at = parts.indexOf(child);
      const before = parts[at - 1]?.name === "rp";
      const after = parts[at + 1]?.name === "rp";
      // A lone <rp> beside an <rtc> closes or opens the <rt> brackets next to it.
      return (rtc ? before && after : before || after) ? value : `(${value})`;
    })
    .join("");
}
export function archivePath(base: string, href: string): string | null {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(href)) return null;
  const parts = base.split("/").slice(0, -1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return null;
  }
  for (const part of decoded.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
export function previewImageSize(bytes: Uint8Array) {
  const size = readImageDimensions(bytes);
  return size && size.width <= 16_777_216 / size.height ? size : null;
}

export function imageFits(bytes: Uint8Array) {
  return previewImageSize(bytes) !== null;
}

export function repeat(value: string | undefined, max: number, min = 1) {
  const count = value === undefined ? 1 : value.trim() ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(count) || count < min)
    throw new PreviewError({ code: "repeated-content-invalid" });
  return Math.min(count, max);
}
