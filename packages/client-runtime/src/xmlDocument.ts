import { decodeHTMLStrict as decodeEntities } from "entities";

// `text` and `attrs` hold decoded values: escaped text is decoded once, CDATA stays literal.
export type XmlNode = {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
};

const namespacePrefixes: Record<string, string> = {
  "urn:oasis:names:tc:opendocument:xmlns:office:1.0": "office",
  "urn:oasis:names:tc:opendocument:xmlns:style:1.0": "style",
  "urn:oasis:names:tc:opendocument:xmlns:table:1.0": "table",
  "urn:oasis:names:tc:opendocument:xmlns:text:1.0": "text",
  "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0": "draw",
  "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0": "fo",
  "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0": "svg",
  "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0": "presentation",
  "http://openoffice.org/2010/draw": "drawooo",
  "urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0": "loext",
  "http://www.w3.org/1999/xlink": "xlink",
  "http://www.w3.org/1999/xhtml": "",
  "http://www.idpf.org/2007/opf": "",
  "http://www.daisy.org/z3986/2005/ncx/": "",
  "http://www.w3.org/2000/svg": "svg",
  "http://www.w3.org/1998/Math/MathML": "math",
  "http://www.w3.org/ns/SMIL": "smil",
  "http://www.w3.org/ns/ttml": "ttml",
  "http://www.w3.org/2006/04/ttaf1": "ttml",
  "http://www.w3.org/2006/10/ttaf1": "ttml",
  "http://www.idpf.org/2007/ops": "epub",
  "http://www.w3.org/XML/1998/namespace": "xml",
  "urn:oasis:names:tc:opendocument:xmlns:container": "",
};
export const MAX_XML_DEPTH = 100;
export const MAX_XML_NODES = 100_000;
const CRLF_OR_CR_RE = /\r\n?/g;

const isXmlWs = (ch: number) => ch === 32 || ch === 9 || ch === 10 || ch === 13;
const isXmlCtrl = (ch: number) => ch < 32 && ch !== 9 && ch !== 10 && ch !== 13;
const isXmlNameStart = (ch: number) =>
  (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
const isXmlNameChar = (ch: number) =>
  (ch >= 65 && ch <= 90) ||
  (ch >= 97 && ch <= 122) ||
  (ch >= 48 && ch <= 57) ||
  ch === 95 ||
  ch === 45 ||
  ch === 46;
const isUnsafeKey = (name: string) => name === "prototype" || name in Object.prototype;

export function expandXmlName(
  name: string,
  namespaces: Record<string, string>,
  attribute: boolean,
) {
  if (name.startsWith("#")) return name;
  const colon = name.indexOf(":");
  if (colon < 0 && attribute) return name;
  const uri = namespaces[colon < 0 ? "" : name.slice(0, colon)];
  if (!uri) return name;
  const prefix = Object.hasOwn(namespacePrefixes, uri) ? namespacePrefixes[uri] : undefined;
  const local = name.slice(colon + 1);
  return prefix === undefined ? "{" + uri + "}" + local : prefix ? prefix + ":" + local : local;
}

function decodeXmlText(raw: string): string | null {
  const len = raw.length;
  let pos = 0;
  let out = "";
  let useLib = false;
  while (pos < len) {
    const amp = raw.indexOf("&", pos);
    if (amp < 0) return useLib ? decodeEntities(raw) : out + raw.slice(pos);
    const semi = raw.indexOf(";", amp + 1);
    if (semi < 0 || semi === amp + 1) return null;
    if (!useLib) out += raw.slice(pos, amp);
    const start = amp + 1;
    if (raw.charCodeAt(start) === 35) {
      const isHex = raw.charCodeAt(start + 1) === 120;
      const digitsStart = start + (isHex ? 2 : 1);
      if (digitsStart >= semi) return null;
      let cp = 0;
      for (let i = digitsStart; i < semi; i++) {
        const ch = raw.charCodeAt(i);
        if (isHex) {
          if (ch >= 48 && ch <= 57) cp = cp * 16 + (ch - 48);
          else if (ch >= 65 && ch <= 70) cp = cp * 16 + (ch - 55);
          else if (ch >= 97 && ch <= 102) cp = cp * 16 + (ch - 87);
          else return null;
        } else {
          if (ch >= 48 && ch <= 57) cp = cp * 10 + (ch - 48);
          else return null;
        }
        if (cp > 0x10ffff) cp = 0x110000;
      }
      if (
        !useLib &&
        cp >= 1 &&
        (cp < 128 || cp >= 160) &&
        cp <= 0x10ffff &&
        (cp < 0xd800 || cp > 0xdfff)
      ) {
        out += String.fromCodePoint(cp);
      } else {
        useLib = true;
      }
    } else {
      if (semi - start > 20) return null;
      for (let i = start; i < semi; i++) {
        const ch = raw.charCodeAt(i);
        if (!(
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          (ch >= 48 && ch <= 57) ||
          ch === 95
        ))
          return null;
      }
      if (!useLib) {
        const entity = raw.slice(start, semi);
        if (entity === "amp") out += "&";
        else if (entity === "lt") out += "<";
        else if (entity === "gt") out += ">";
        else if (entity === "quot") out += '"';
        else if (entity === "apos") out += "'";
        else useLib = true;
      }
    }
    pos = semi + 1;
  }
  return useLib ? decodeEntities(raw) : out;
}

// Strict single-pass parser matching fast-xml-parser's AST for ordinary ASCII-tag documents.
// Returns null on any unsupported, malformed, or edge-case input so the caller can fall back verbatim.
export function tryParseXmlFast(source: string): XmlNode | null {
  const len = source.length;
  let pos = 0;
  let count = 0;
  const rootChildren: XmlNode[] = [];
  const rootNamespaces = Object.create(null) as Record<string, string>;

  const skipWs = () => {
    while (pos < len && isXmlWs(source.charCodeAt(pos))) pos++;
  };

  const readName = (): string | null => {
    if (pos >= len || !isXmlNameStart(source.charCodeAt(pos))) return null;
    const start = pos++;
    let colon = -1;
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 58) {
        if (colon >= 0) return null;
        colon = pos;
      } else if (!isXmlNameChar(ch)) {
        break;
      }
      pos++;
    }
    if (colon >= 0 && (pos === colon + 1 || !isXmlNameStart(source.charCodeAt(colon + 1))))
      return null;
    const raw = source.slice(start, pos);
    const local = colon < 0 ? raw : source.slice(colon + 1, pos);
    if (isUnsafeKey(raw) || isUnsafeKey(local)) return null;
    return raw;
  };

  const readAttrs = (endChar: number) => {
    let rawAttrs: Record<string, string> | null = null;
    let hasNs = false;
    while (true) {
      const beforeWs = pos;
      skipWs();
      if (pos >= len) return null;
      const ch = source.charCodeAt(pos);
      if (ch === endChar) {
        if (endChar === 63) {
          if (source.charCodeAt(pos + 1) !== 62) return null;
          pos += 2;
        } else {
          pos++;
        }
        return { attrs: rawAttrs, hasNs, selfClose: false };
      }
      if (endChar === 62 && ch === 47) {
        if (source.charCodeAt(pos + 1) !== 62) return null;
        pos += 2;
        return { attrs: rawAttrs, hasNs, selfClose: true };
      }
      if (rawAttrs !== null && pos === beforeWs) return null;
      const key = readName();
      if (!key) return null;
      skipWs();
      if (pos >= len || source.charCodeAt(pos) !== 61) return null;
      pos++;
      skipWs();
      if (pos >= len) return null;
      const quote = source.charCodeAt(pos);
      if (quote !== 34 && quote !== 39) return null;
      const valStart = ++pos;
      let hasCr = false;
      let hasAmp = false;
      while (pos < len) {
        const vch = source.charCodeAt(pos);
        if (vch === quote) break;
        if (vch === 60 || isXmlCtrl(vch)) return null;
        if (endChar === 63 && vch === 63 && source.charCodeAt(pos + 1) === 62) return null;
        if (vch === 13) hasCr = true;
        else if (vch === 38) hasAmp = true;
        pos++;
      }
      if (pos >= len) return null;
      const rawVal = source.slice(valStart, pos++);
      if (rawAttrs === null) rawAttrs = {};
      else if (Object.hasOwn(rawAttrs, key)) return null;
      if (key === "xmlns") {
        hasNs = true;
      } else if (key.startsWith("xmlns:")) {
        const prefix = key.slice(6);
        if (!prefix || prefix === "xmlns" || isUnsafeKey(prefix)) return null;
        hasNs = true;
      }
      const normalized = hasCr ? rawVal.replace(CRLF_OR_CR_RE, "\n") : rawVal;
      rawAttrs[key] = hasAmp ? decodeEntities(normalized) : normalized;
    }
  };

  let hadBom = false;
  if (pos < len && source.charCodeAt(pos) === 0xfeff) {
    hadBom = true;
    pos = 1;
  }

  if (pos + 5 <= len && source.startsWith("<?xml", pos)) {
    const afterXml = source.charCodeAt(pos + 5);
    if (!isXmlWs(afterXml)) return null;
    if (hadBom) {
      if (++count > MAX_XML_NODES) return null;
      rootChildren.push({ name: "#text", attrs: {}, children: [], text: "\uFEFF" });
    }
    pos += 5;
    const decl = readAttrs(63);
    if (!decl || decl.hasNs || !decl.attrs) return null;
    count += 2;
    if (count > MAX_XML_NODES) return null;
    rootChildren.push({
      name: "?xml",
      attrs: decl.attrs,
      children: [{ name: "#text", attrs: {}, children: [], text: "" }],
      text: "",
    });
  }

  type Frame = {
    rawName: string;
    node: XmlNode;
    namespaces: Record<string, string>;
    pendingText: string | null;
  };
  const stack: Frame[] = [];
  let sawRoot = false;

  const flushPending = (frame: Frame): boolean => {
    if (frame.pendingText === null) return true;
    if (++count > MAX_XML_NODES) return false;
    frame.node.children.push({ name: "#text", attrs: {}, children: [], text: frame.pendingText });
    frame.pendingText = null;
    return true;
  };

  const skipComment = (): boolean => {
    pos += 4;
    const end = source.indexOf("-->", pos);
    if (end < 0) return false;
    for (let i = pos; i < end; i++) {
      const ch = source.charCodeAt(i);
      if (isXmlCtrl(ch)) return false;
      if (ch === 45 && source.charCodeAt(i + 1) === 45) return false;
    }
    pos = end + 3;
    return true;
  };

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (stack.length === 0) {
      const end = lt < 0 ? len : lt;
      for (let i = pos; i < end; i++) {
        if (!isXmlWs(source.charCodeAt(i))) return null;
      }
      if (lt < 0) break;
      pos = lt;
    } else if (lt < 0) {
      return null;
    } else if (lt > pos) {
      let hasCr = false;
      let hasAmp = false;
      for (let i = pos; i < lt; i++) {
        const ch = source.charCodeAt(i);
        if (isXmlCtrl(ch)) return null;
        if (ch === 13) hasCr = true;
        else if (ch === 38) hasAmp = true;
        else if (
          ch === 93 &&
          i + 2 < lt &&
          source.charCodeAt(i + 1) === 93 &&
          source.charCodeAt(i + 2) === 62
        )
          return null;
      }
      const raw = source.slice(pos, lt);
      const normalized = hasCr ? raw.replace(CRLF_OR_CR_RE, "\n") : raw;
      const decoded = hasAmp ? decodeXmlText(normalized) : normalized;
      if (decoded === null) return null;
      const top = stack[stack.length - 1]!;
      top.pendingText = top.pendingText === null ? decoded : top.pendingText + decoded;
      pos = lt;
    }

    const next = source.charCodeAt(pos + 1);
    if (next === 47) {
      if (stack.length === 0) return null;
      pos += 2;
      const top = stack.pop()!;
      const closeStart = pos;
      const closeEnd = closeStart + top.rawName.length;
      if (closeEnd >= len || !source.startsWith(top.rawName, closeStart)) return null;
      pos = closeEnd;
      skipWs();
      if (pos >= len || source.charCodeAt(pos) !== 62) return null;
      pos++;
      if (!flushPending(top)) return null;
    } else if (next === 33) {
      if (source.startsWith("<!--", pos)) {
        if (!skipComment()) return null;
      } else if (stack.length > 0 && source.startsWith("<![CDATA[", pos)) {
        pos += 9;
        const end = source.indexOf("]]>", pos);
        if (end < 0) return null;
        let hasCr = false;
        for (let i = pos; i < end; i++) {
          const ch = source.charCodeAt(i);
          if (isXmlCtrl(ch)) return null;
          if (ch === 13) hasCr = true;
        }
        const top = stack[stack.length - 1]!;
        if (!flushPending(top)) return null;
        if (++count > MAX_XML_NODES) return null;
        const literal = hasCr
          ? source.slice(pos, end).replace(CRLF_OR_CR_RE, "\n")
          : source.slice(pos, end);
        top.node.children.push({
          name: "#text",
          attrs: {},
          children: [],
          text: literal,
        });
        pos = end + 3;
      } else {
        return null;
      }
    } else if (next === 63) {
      return null;
    } else {
      if (stack.length === 0) {
        if (sawRoot) return null;
        sawRoot = true;
      } else if (stack.length >= MAX_XML_DEPTH) {
        return null;
      }
      pos++;
      const rawName = readName();
      if (!rawName) return null;
      const parsedAttrs = readAttrs(62);
      if (!parsedAttrs) return null;
      if (++count > MAX_XML_NODES) return null;

      const inherited = stack.length === 0 ? rootNamespaces : stack[stack.length - 1]!.namespaces;
      let namespaces = inherited;
      let attrs: Record<string, string> = {};
      if (parsedAttrs.attrs !== null) {
        let needsExpand = false;
        if (parsedAttrs.hasNs) {
          namespaces = Object.create(inherited) as Record<string, string>;
          for (const key in parsedAttrs.attrs) {
            if (!Object.hasOwn(parsedAttrs.attrs, key)) continue;
            if (key === "xmlns") namespaces[""] = parsedAttrs.attrs[key]!;
            else if (key.startsWith("xmlns:")) namespaces[key.slice(6)] = parsedAttrs.attrs[key]!;
          }
        } else {
          for (const key in parsedAttrs.attrs) {
            if (!Object.hasOwn(parsedAttrs.attrs, key)) continue;
            const colon = key.indexOf(":");
            if (colon >= 0 && namespaces[key.slice(0, colon)]) {
              needsExpand = true;
              break;
            }
          }
        }
        if (parsedAttrs.hasNs || needsExpand) {
          for (const key in parsedAttrs.attrs) {
            if (!Object.hasOwn(parsedAttrs.attrs, key)) continue;
            attrs[expandXmlName(key, namespaces, true)] = parsedAttrs.attrs[key]!;
          }
        } else {
          attrs = parsedAttrs.attrs;
        }
      }

      const node: XmlNode = {
        name: expandXmlName(rawName, namespaces, false),
        attrs,
        children: [],
        text: "",
      };
      if (stack.length === 0) {
        rootChildren.push(node);
      } else {
        const parent = stack[stack.length - 1]!;
        if (!flushPending(parent)) return null;
        parent.node.children.push(node);
      }
      if (!parsedAttrs.selfClose) {
        stack.push({ rawName, node, namespaces, pendingText: null });
      }
    }
  }

  if (!sawRoot || stack.length !== 0) return null;
  return { name: "root", attrs: {}, children: rootChildren, text: "" };
}
