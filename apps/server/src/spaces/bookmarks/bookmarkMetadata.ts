import { SPACE_BOOKMARK_LIMITS, clipUtf16 } from "@t2code/contracts/spaces";

interface BookmarkMetadata {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
}

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const SNIFF_BYTES = 2048;
const MAX_TAG_CHARS = 8192;
const TAG_OPEN = /<\/?([a-z][a-z0-9]*)/iy;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const CHARSET_PARAMETER = /charset\s*=\s*["']?([a-z0-9_.:-]+)/i;
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g;
const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as const;
const SCRIPT_END = /<\/script/gi;
const STYLE_END = /<\/style/gi;
const TITLE_END = /<\/title/gi;

export const isHtmlContentType = (contentType: string | undefined) =>
  contentType !== undefined && HTML_TYPES.has(contentType.split(";", 1)[0]!.trim().toLowerCase());

const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

const charsetOf = (bytes: Uint8Array, contentType: string | undefined) =>
  (contentType === undefined ? undefined : CHARSET_PARAMETER.exec(contentType)?.[1]) ??
  CHARSET_PARAMETER.exec(latin1(bytes.subarray(0, SNIFF_BYTES)))?.[1];

const decodeHtml = (bytes: Uint8Array, contentType: string | undefined) => {
  const charset = charsetOf(bytes, contentType);
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};

const cleanText = (raw: string, max: number) => {
  const decoded = raw.replace(ENTITY, (_match, decimal, hex, named) => {
    if (named !== undefined) return NAMED_ENTITIES[named as keyof typeof NAMED_ENTITIES];
    const codePoint = Number.parseInt(decimal ?? hex, decimal === undefined ? 16 : 10);
    const surrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
    return codePoint === 0 || codePoint > 0x10ffff || surrogate
      ? ""
      : String.fromCodePoint(codePoint);
  });
  const text = decoded
    .replace(/[\t\n\r\f\v]/g, " ")
    .replace(/[\p{Cc}‪-‮⁦-⁩]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const clipped = clipUtf16(text, max).trim();
  return clipped === "" ? undefined : clipped;
};

/** The end of the tag that opens at `start`, or -1 when it does not close within a sane length. */
const tagEnd = (html: string, start: number) => {
  const limit = Math.min(html.length, start + MAX_TAG_CHARS);
  let quote = "";
  for (let index = start + 1; index < limit; index++) {
    const char = html[index]!;
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return index;
    }
  }
  return -1;
};

const skipTo = (html: string, end: RegExp, from: number) => {
  end.lastIndex = from;
  const found = end.exec(html);
  return found === null ? html.length : found.index;
};

const attributesOf = (tag: string) => {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (!attributes.has(name)) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
};

/** Title, description and site name from the head of an HTML document; nothing is fetched or executed. */
export function parseBookmarkMetadata(
  bytes: Uint8Array,
  contentType: string | undefined,
): BookmarkMetadata {
  const html = decodeHtml(bytes, contentType);
  const meta = new Map<string, string>();
  let documentTitle: string | undefined;
  let index = 0;
  while ((index = html.indexOf("<", index)) !== -1) {
    if (html.startsWith("<!--", index)) {
      const close = html.indexOf("-->", index + 4);
      if (close === -1) break;
      index = close + 3;
      continue;
    }
    TAG_OPEN.lastIndex = index;
    const opened = TAG_OPEN.exec(html);
    if (opened === null) {
      index += 1;
      continue;
    }
    const name = opened[1]!.toLowerCase();
    const closing = opened[0].startsWith("</");
    if (closing && name === "head") break;
    const end = tagEnd(html, index);
    if (end === -1) {
      index += MAX_TAG_CHARS;
      continue;
    }
    index = end + 1;
    if (closing) continue;
    if (name === "script" || name === "style") {
      index = skipTo(html, name === "script" ? SCRIPT_END : STYLE_END, index);
    } else if (name === "title") {
      const titleEnd = skipTo(html, TITLE_END, index);
      if (documentTitle === undefined) documentTitle = html.slice(index, titleEnd);
      index = titleEnd;
    } else if (name === "meta") {
      const attributes = attributesOf(html.slice(opened.index + opened[0].length, end));
      const key = (attributes.get("property") ?? attributes.get("name"))?.trim().toLowerCase();
      const content = attributes.get("content");
      if (key !== undefined && content !== undefined && !meta.has(key)) meta.set(key, content);
    }
  }
  const pick = (max: number, ...candidates: ReadonlyArray<string | undefined>) => {
    for (const candidate of candidates) {
      const text = candidate === undefined ? undefined : cleanText(candidate, max);
      if (text !== undefined) return text;
    }
    return undefined;
  };
  const title = pick(
    SPACE_BOOKMARK_LIMITS.maxTitleChars,
    meta.get("og:title"),
    meta.get("twitter:title"),
    documentTitle,
  );
  const description = pick(
    SPACE_BOOKMARK_LIMITS.maxDescriptionChars,
    meta.get("og:description"),
    meta.get("description"),
  );
  const siteName = pick(SPACE_BOOKMARK_LIMITS.maxSiteNameChars, meta.get("og:site_name"));
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(siteName === undefined ? {} : { siteName }),
  };
}
