/** Reads a page's own description of itself from its `<head>`. Nothing is run or rendered. */
import { decodeHtmlAttribute } from "../../project/ProjectFaviconResolver.ts";

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 400;
const MAX_SITE_NAME = 80;
const MAX_IMAGE_URL = 4_096;

export interface PageHead {
  readonly title: string | null;
  readonly description: string | null;
  readonly siteName: string | null;
  readonly imageUrl: string | null;
}

/** Says when a page's chunks have reached the end of its `<head>`. */
export const isHeadComplete = () => {
  let tail = "";
  return (chunk: Uint8Array): boolean => {
    const text = tail + Buffer.from(chunk).toString("latin1");
    tail = text.slice(-8);
    return /<\/head|<body/i.test(text);
  };
};

const decodeText = (bytes: Uint8Array, contentType: string): string => {
  const start = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  const charset =
    /charset\s*=\s*"?([\w-]+)/i.exec(contentType)?.[1] ??
    /charset\s*=\s*["']?([\w-]+)/i.exec(start)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};

const TAG = /<(!--|\/?[a-z][a-z\d]*)/gi;
// Whitespace has its own branch, so a long run of it is passed once and not once per character.
const ATTRIBUTE = /[\s/]+|([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?|[^>]/y;
/** What these hold is text, not tags. */
const RAW_TEXT = new Set(["script", "style", "noscript", "template", "title"]);

/** The page's `<meta>` values by name, the first of each, and its `<title>`. */
const readTags = (html: string) => {
  const metas = new Map<string, string>();
  let title: string | undefined;
  TAG.lastIndex = 0;
  for (let tag = TAG.exec(html); tag !== null; tag = TAG.exec(html)) {
    const name = tag[1]!.toLowerCase();
    if (name === "/head" || name === "body") break;
    if (name === "!--") {
      const end = html.indexOf("-->", TAG.lastIndex);
      if (end === -1) break;
      TAG.lastIndex = end + 3;
      continue;
    }
    const attributes = new Map<string, string>();
    ATTRIBUTE.lastIndex = TAG.lastIndex;
    let at = TAG.lastIndex;
    for (let part = ATTRIBUTE.exec(html); part !== null; part = ATTRIBUTE.exec(html)) {
      at = ATTRIBUTE.lastIndex;
      const key = part[1]?.toLowerCase();
      if (name === "meta" && key !== undefined && !attributes.has(key))
        attributes.set(key, part[2] ?? part[3] ?? part[4] ?? "");
    }
    TAG.lastIndex = at;
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}`, "gi");
      close.lastIndex = at;
      const end = close.exec(html);
      if (name === "title") title ??= html.slice(at + 1, end?.index ?? at + 1);
      if (end === null) break;
      TAG.lastIndex = end.index;
      continue;
    }
    const key = (attributes.get("property") ?? attributes.get("name"))?.trim().toLowerCase();
    const content = attributes.get("content");
    if (key !== undefined && content?.trim() && !metas.has(key)) metas.set(key, content);
  }
  return { metas, title };
};

/** One line of plain text, without characters that hide or reorder what surrounds them. */
const clean = (value: string | undefined, max: number): string | null => {
  if (value === undefined) return null;
  const text = decodeHtmlAttribute(value.slice(0, max * 12), true)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/[\p{Cf}\p{Co}]/gu, (char) => (char === "‍" ? char : ""))
    .trim();
  if (text === "") return null;
  const characters = [...text];
  return characters.length <= max
    ? text
    : `${characters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
};

export const readPageHead = (page: {
  readonly url: URL;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}): PageHead => {
  const { metas, title } = readTags(decodeText(page.bytes, page.contentType));
  const first = (...names: ReadonlyArray<string>) =>
    names.map((name) => metas.get(name)).find((value) => value !== undefined);
  const image = first("og:image:secure_url", "og:image:url", "og:image", "twitter:image");
  const address = image === undefined ? "" : decodeHtmlAttribute(image, true).trim();
  const imageUrl =
    address !== "" && address.length <= MAX_IMAGE_URL && URL.canParse(address, page.url.href)
      ? new URL(address, page.url)
      : null;
  return {
    title: clean(first("og:title", "twitter:title") ?? title, MAX_TITLE),
    description: clean(
      first("og:description", "twitter:description", "description"),
      MAX_DESCRIPTION,
    ),
    siteName: clean(first("og:site_name", "application-name"), MAX_SITE_NAME),
    imageUrl: imageUrl && /^https?:$/.test(imageUrl.protocol) ? imageUrl.href : null,
  };
};
