/**
 * XML as SAML responses need it: a parser that refuses whatever could make two readers see
 * different documents, and Exclusive Canonicalization 1.0 (https://www.w3.org/TR/xml-exc-c14n/).
 *
 * Refused although XML allows it: document types and entities (which read files and explode),
 * comments, CDATA and processing instructions (which split text for some readers only).
 */

import * as Schema from "effect/Schema";

const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const MAX_DEPTH = 64;
/** Real responses hold a few hundred. */
const MAX_ELEMENTS = 10_000;

export class XmlError extends Schema.TaggedError<XmlError>()("XmlError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string): never => {
  throw new XmlError({ detail });
};

interface XmlName {
  readonly prefix: string;
  readonly local: string;
  readonly uri: string;
}
export interface XmlAttribute extends XmlName {
  readonly value: string;
}
export interface XmlElement extends XmlName {
  readonly attributes: ReadonlyArray<XmlAttribute>;
  /** In scope, by prefix; the default namespace has the empty prefix. */
  readonly namespaces: ReadonlyMap<string, string>;
  readonly children: ReadonlyArray<XmlElement | string>;
  readonly parent: XmlElement | null;
}

const NAME = String.raw`[\p{L}_][\p{L}\p{N}_.\-]*`;
const QNAME = String.raw`(?:(${NAME}):)?(${NAME})`;
const OPEN_TAG = new RegExp(`<${QNAME}`, "uy");
const CLOSE_TAG = new RegExp(`</${QNAME}[ \\t\\n]*>`, "uy");
const ATTRIBUTE = new RegExp(
  `[ \\t\\n]+${QNAME}[ \\t\\n]*=[ \\t\\n]*(?:"([^"<]*)"|'([^'<]*)')`,
  "uy",
);
const TAG_END = /[ \t\n]*(\/?)>/y;
const TEXT = /[^<]+/y;
const DECLARATION = /^<\?xml[ \t\n][^<>?]*\?>/;
/** By XML 1.0. */
const FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

const decodeReferences = (text: string) =>
  text.replace(/&([^;&]*)(;?)/g, (_whole, name: string, end: string) => {
    const code = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(name);
    const point = code ? parseInt(code[1] ?? code[2]!, code[1] ? 16 : 10) : undefined;
    const character =
      point === undefined
        ? Object.hasOwn(NAMED_ENTITIES, name)
          ? NAMED_ENTITIES[name]
          : undefined
        : point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
          ? String.fromCodePoint(point)
          : undefined;
    if (end !== ";" || character === undefined || FORBIDDEN_CHARACTER.test(character)) {
      return refuse("The document uses an entity that is not allowed.");
    }
    return character;
  });

export const parseXml = (source: string): XmlElement => {
  const xml = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (FORBIDDEN_CHARACTER.test(xml) || !xml.isWellFormed()) {
    return refuse("The document holds characters that are not allowed.");
  }
  let at = DECLARATION.exec(xml)?.[0].length ?? 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(xml);
    if (match) at = pattern.lastIndex;
    return match;
  };
  let elements = 0;

  // A loop, so that how deep the document nests is ours to limit and not the call stack's.
  type Open = XmlElement & { readonly children: Array<XmlElement | string> };
  let root: XmlElement | null = null;
  const open: Array<Open> = [];
  while (at < xml.length) {
    const parent = open.at(-1) ?? null;
    const text = take(TEXT)?.[0];
    if (text !== undefined) {
      if (parent) {
        if (text.includes("]]>")) return refuse("The document is not well formed.");
        parent.children.push(decodeReferences(text));
      } else if (/[^ \t\n]/.test(text)) {
        return refuse("The document has text outside its root element.");
      }
      continue;
    }
    if (xml.startsWith("<!", at) || xml.startsWith("<?", at)) {
      return refuse(
        "The document holds a document type, comment, CDATA section or processing instruction, which are not allowed.",
      );
    }
    const closing = take(CLOSE_TAG);
    if (closing) {
      const [, prefix = "", local] = closing;
      if (parent?.prefix !== prefix || parent.local !== local) {
        return refuse("The document is not well formed.");
      }
      open.pop();
      continue;
    }
    const opening = take(OPEN_TAG);
    if (!opening || (!parent && root)) return refuse("The document is not well formed.");
    if (++elements > MAX_ELEMENTS || open.length >= MAX_DEPTH) {
      return refuse("The document is too large.");
    }
    const namespaces = new Map(parent?.namespaces ?? [["xml", XML_NAMESPACE]]);
    const declared = new Set<string>();
    const given: Array<{ prefix: string; local: string; value: string }> = [];
    for (let match = take(ATTRIBUTE); match; match = take(ATTRIBUTE)) {
      const [, prefix = "", local, double, single] = match;
      const value = decodeReferences((double ?? single ?? "").replace(/[\t\n]/g, " "));
      if (prefix !== "xmlns" && !(prefix === "" && local === "xmlns")) {
        given.push({ prefix, local: local!, value });
        continue;
      }
      const name = prefix === "" ? "" : local!;
      if (
        declared.has(name) ||
        name === "xmlns" ||
        (name === "xml") !== (value === XML_NAMESPACE) ||
        value === XMLNS_NAMESPACE ||
        (name !== "" && value === "")
      ) {
        return refuse("The document declares a namespace that is not allowed.");
      }
      declared.add(name);
      namespaces.set(name, value);
    }
    const end = take(TAG_END);
    if (!end) return refuse("The document is not well formed.");
    const uriOf = (prefix: string) => {
      const uri = namespaces.get(prefix) ?? (prefix === "" ? "" : undefined);
      if (uri === undefined) return refuse("The document uses an undeclared namespace.");
      return uri;
    };
    const [, prefix = "", local] = opening;
    const attributes = given.map((name) => ({
      ...name,
      uri: name.prefix === "" ? "" : uriOf(name.prefix),
    }));
    if (new Set(attributes.map((name) => `${name.uri} ${name.local}`)).size < attributes.length) {
      return refuse("The document repeats an attribute.");
    }
    const element: Open = {
      prefix,
      local: local!,
      uri: uriOf(prefix),
      attributes,
      namespaces,
      children: [],
      parent,
    };
    if (parent) parent.children.push(element);
    else root = element;
    if (end[1] === "") open.push(element);
  }
  if (!root || open.length > 0) return refuse("The document is not well formed.");
  return root;
};

export const childElements = (element: XmlElement) =>
  element.children.filter((child) => typeof child !== "string");

export const childrenNamed = (element: XmlElement, uri: string, local: string) =>
  childElements(element).filter((child) => child.uri === uri && child.local === local);

/** The element and everything in it. */
export const selfAndDescendants = (element: XmlElement): ReadonlyArray<XmlElement> => {
  const found = [element];
  for (let index = 0; index < found.length; index++) found.push(...childElements(found[index]!));
  return found;
};

/** Of an attribute without a namespace, as all of SAML's are. */
export const attributeOf = (element: XmlElement, local: string) =>
  element.attributes.find((attribute) => attribute.uri === "" && attribute.local === local)?.value;

/** Null when it holds elements: part of its text would go unread. */
export const textOf = (element: XmlElement) =>
  element.children.every((child) => typeof child === "string")
    ? element.children.join("").trim()
    : null;

const escapeText = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");

export const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;")
    .replaceAll("\r", "&#xD;");

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const qualified = ({ prefix, local }: Pick<XmlName, "prefix" | "local">) =>
  prefix === "" ? local : `${prefix}:${local}`;

/** The exact bytes that are hashed and signed, as text. */
export const canonicalize = (
  element: XmlElement,
  options: {
    /** `InclusiveNamespaces`; `#default` is the empty prefix. */
    readonly inclusivePrefixes?: ReadonlyArray<string>;
    /** Left out, for the enveloped signature. */
    readonly without?: XmlElement;
  } = {},
): string => {
  const inclusive = (options.inclusivePrefixes ?? []).map((name) =>
    name === "#default" ? "" : name,
  );
  const render = (node: XmlElement, rendered: ReadonlyMap<string, string>): string => {
    const wanted = new Set([
      node.prefix,
      ...node.attributes.flatMap(({ prefix }) => (prefix === "" ? [] : [prefix])),
      ...inclusive.filter((prefix) => prefix === "" || node.namespaces.has(prefix)),
    ]);
    wanted.delete("xml");
    const inScope = new Map(rendered);
    let namespaces = "";
    for (const prefix of [...wanted].sort(compare)) {
      const uri = node.namespaces.get(prefix) ?? "";
      if ((rendered.get(prefix) ?? "") === uri) continue;
      inScope.set(prefix, uri);
      namespaces += ` ${prefix === "" ? "xmlns" : `xmlns:${prefix}`}="${escapeAttribute(uri)}"`;
    }
    const attributes = [...node.attributes]
      .sort((left, right) => compare(left.uri, right.uri) || compare(left.local, right.local))
      .map((attribute) => ` ${qualified(attribute)}="${escapeAttribute(attribute.value)}"`)
      .join("");
    const content = node.children
      .map((child) =>
        typeof child === "string"
          ? escapeText(child)
          : child === options.without
            ? ""
            : render(child, inScope),
      )
      .join("");
    const name = qualified(node);
    return `<${name}${namespaces}${attributes}>${content}</${name}>`;
  };
  return render(element, new Map());
};
