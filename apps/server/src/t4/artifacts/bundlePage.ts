import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { type DefaultTreeAdapterTypes, parse } from "parse5";

import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";

const MIB = 1024 * 1024;
const MAX_FILE_BYTES = 10 * MIB;
export const MAX_PAGE_BYTES = 25 * MIB;
// A stylesheet can import others. Real pages nest one or two deep; this also ends an import loop.
const MAX_STYLE_DEPTH = 4;

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

export interface BundledPage {
  readonly html: string;
  /** Local files the page names that could not be packed in, as the page wrote them. */
  readonly missing: ReadonlyArray<string>;
  readonly tooLarge: boolean;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Web addresses, data URIs, in-page anchors and template placeholders are not local files. */
function isLocalReference(reference: string): boolean {
  const value = reference.trim();
  return (
    value !== "" &&
    !value.startsWith("#") &&
    !value.startsWith("//") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    !/[{}<>]|\$\(/.test(value)
  );
}

const CSS_REFERENCE =
  /url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"\n]*)"|'([^'\n]*)')/gi;
const STYLESHEET = /\.css$/i;
const SCRIPT = /\.m?js$/i;
const ASSET =
  /\.(?:avif|gif|ico|jpe?g|png|svg|webp|bmp|otf|ttf|woff2?|mp4|webm|m4v|ogv|mp3|wav|ogg|oga|m4a|aac|flac)$/i;
const IMAGE = /\.(?:avif|gif|ico|jpe?g|png|svg|webp|bmp)$/i;

const mimeTypeOf = (filePath: string) => {
  if (STYLESHEET.test(filePath)) return "text/css";
  if (SCRIPT.test(filePath)) return "text/javascript";
  const extension = /\.[^.]+$/.exec(filePath)?.[0] ?? "";
  return hostPreviewMimeTypeFromExtension(extension) ?? "application/octet-stream";
};

const dataUri = (mimeType: string, bytes: Uint8Array) =>
  `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;

const splice = (source: string, splices: ReadonlyArray<Splice>) => {
  const parts: Array<string> = [];
  let cursor = 0;
  for (const { start, end, text } of splices.toSorted((left, right) => left.start - right.start)) {
    parts.push(source.slice(cursor, start), text);
    cursor = end;
  }
  parts.push(source.slice(cursor));
  return parts.join("");
};

const attributeValue = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

const isElement = (node: DefaultTreeAdapterTypes.Node): node is Element => "tagName" in node;

function* elementsOf(node: ParentNode): Generator<Element> {
  for (const child of node.childNodes) {
    if (!isElement(child)) continue;
    yield child;
    yield* elementsOf(child);
    if (child.tagName === "template" && "content" in child) {
      yield* elementsOf(child.content as ParentNode);
    }
  }
}

const attributeOf = (element: Element, name: string) =>
  element.attrs.find((attribute) => attribute.name === name)?.value;

/** The attributes of an element whose value is one file the page loads. */
function fileAttributes(element: Element): ReadonlyArray<string> {
  switch (element.tagName) {
    case "img":
    case "script":
    case "audio":
    case "source":
    case "track":
    case "input":
      return ["src"];
    case "video":
      return ["src", "poster"];
    case "image":
      // parse5 splits `xlink:href` into a prefix and a name, so both spellings read as `href`.
      return ["href"];
    case "link":
      return /(?:^|\s)(?:stylesheet|icon|apple-touch-icon)(?:\s|$)/i.test(
        attributeOf(element, "rel") ?? "",
      )
        ? ["href"]
        : [];
    default:
      return [];
  }
}

/** Bytes, not the name, decide what counts as an image outside the page's own folder. */
const startsLikeImage = (bytes: Uint8Array) => {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  return (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("BM") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("RIFF") && head.slice(8) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)/.test(head.slice(4)) ||
    /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<!doctype[^>]*>\s*)*<svg[\s>]/i.test(
      new TextDecoder().decode(bytes.subarray(0, 4096)),
    )
  );
};

/**
 * Packs the styles, scripts, images and fonts a page loads from disk into the page itself, so the
 * stored copy still works once the folder it was written in is gone. Files come from the page's
 * own folder or `root`, never a hidden one; an image may be anywhere when named by absolute path.
 */
export const bundlePage = Effect.fn("bundlePage")(function* (input: {
  readonly html: string;
  /** The page's real path. */
  readonly pagePath: string;
  /** The thread's folder, for pages that load files from beside their own folder. */
  readonly root?: string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pageFolder = path.dirname(input.pagePath);
  const roots = [pageFolder];
  if (input.root !== undefined) {
    roots.push(yield* fileSystem.realPath(input.root).pipe(Effect.orElseSucceed(() => pageFolder)));
  }
  const missing = new Set<string>();
  const embedded = new Map<string, string>();
  let total = Buffer.byteLength(input.html);

  const readLocal = Effect.fn("bundlePage.readLocal")(function* (
    reference: string,
    folder: string,
  ) {
    const literal = reference.trim().replace(/[?#].*$/, "");
    const names = [...new Set([safeDecodeURIComponent(literal), literal])].filter(
      (name) => name !== "" && !name.includes("\0"),
    );
    const candidates = names.flatMap((name) =>
      path.isAbsolute(name)
        ? // A leading slash means the site's root in a web page, and a real path in an agent's.
          [name, path.join(pageFolder, name)]
        : [path.resolve(folder, name)],
    );
    for (const candidate of candidates) {
      if (!STYLESHEET.test(candidate) && !SCRIPT.test(candidate) && !ASSET.test(candidate)) {
        continue;
      }
      const file = yield* fileSystem.realPath(candidate).pipe(Effect.option);
      if (file._tag === "None") continue;
      const info = yield* fileSystem.stat(file.value).pipe(Effect.option);
      if (info._tag === "None" || info.value.type !== "File") continue;
      if (Number(info.value.size) > MAX_FILE_BYTES) continue;
      const home = roots.find((root) => isWithinRoot(path, file.value, root));
      const hidden =
        home !== undefined &&
        path
          .relative(home, file.value)
          .split(/[\\/]/)
          .some((segment) => segment.startsWith("."));
      const outside = home === undefined || hidden;
      if (outside && !(path.isAbsolute(names[0]!) && IMAGE.test(file.value))) continue;
      const bytes = yield* fileSystem.readFile(file.value).pipe(Effect.option);
      if (bytes._tag === "None" || (outside && !startsLikeImage(bytes.value))) continue;
      return { filePath: file.value, bytes: bytes.value };
    }
    return null;
  });

  const embed = Effect.fn("bundlePage.embed")(function* (
    reference: string,
    folder: string,
    depth: number,
  ): Effect.fn.Return<string | null> {
    const file = yield* readLocal(reference, folder);
    if (file === null) {
      missing.add(reference);
      return null;
    }
    const known = embedded.get(file.filePath);
    if (known !== undefined) {
      total += known.length;
      return known;
    }
    const isStyle = STYLESHEET.test(file.filePath);
    if (isStyle && depth >= MAX_STYLE_DEPTH) return null;
    const bytes = isStyle
      ? new TextEncoder().encode(
          yield* embedStyles(
            new TextDecoder().decode(file.bytes),
            path.dirname(file.filePath),
            depth + 1,
          ),
        )
      : file.bytes;
    const uri = dataUri(mimeTypeOf(file.filePath), bytes);
    embedded.set(file.filePath, uri);
    total += uri.length;
    return uri;
  });

  const embedStyles = Effect.fn("bundlePage.embedStyles")(function* (
    css: string,
    folder: string,
    depth: number,
  ): Effect.fn.Return<string> {
    const splices: Array<Splice> = [];
    for (const match of css.matchAll(CSS_REFERENCE)) {
      const imported = match[4] ?? match[5];
      const reference = match[1] ?? match[2] ?? match[3] ?? imported;
      if (reference === undefined || !isLocalReference(reference)) continue;
      if (total > MAX_PAGE_BYTES) break;
      const uri = yield* embed(reference, folder, depth);
      if (uri === null) continue;
      splices.push({
        start: match.index,
        end: match.index + match[0].length,
        text: imported === undefined ? `url("${uri}")` : `@import url("${uri}")`,
      });
    }
    return splice(css, splices);
  });

  const splices: Array<Splice> = [];
  const setAttribute = (element: Element, name: string, value: string) => {
    const attributes = element.sourceCodeLocation?.attrs ?? {};
    const spelled = Object.keys(attributes).find((key) => key === name || key === `xlink:${name}`);
    const at = spelled === undefined ? undefined : attributes[spelled];
    if (at === undefined) return;
    splices.push({
      start: at.startOffset,
      end: at.endOffset,
      text: `${spelled}="${attributeValue(value)}"`,
    });
  };

  const document = parse(input.html, { sourceCodeLocationInfo: true });
  for (const element of elementsOf(document)) {
    if (total > MAX_PAGE_BYTES) break;
    for (const name of fileAttributes(element)) {
      const reference = attributeOf(element, name);
      if (reference === undefined || !isLocalReference(reference)) continue;
      const uri = yield* embed(reference, pageFolder, 0);
      if (uri !== null) setAttribute(element, name, uri);
    }
    const srcset = attributeOf(element, "srcset");
    if (srcset !== undefined) {
      const entries: Array<string> = [];
      let changed = false;
      for (const entry of srcset.split(/,\s+/)) {
        const [reference = "", ...descriptor] = entry.trim().split(/\s+/);
        const uri = isLocalReference(reference) ? yield* embed(reference, pageFolder, 0) : null;
        changed ||= uri !== null;
        entries.push([uri ?? reference, ...descriptor].join(" "));
      }
      if (changed) setAttribute(element, "srcset", entries.join(", "));
    }
    const style = attributeOf(element, "style");
    if (style !== undefined && /url\(/i.test(style)) {
      const next = yield* embedStyles(style, pageFolder, 0);
      if (next !== style) setAttribute(element, "style", next);
    }
    if (element.tagName === "style") {
      const [text] = element.childNodes;
      const at = text?.sourceCodeLocation;
      if (at !== undefined && at !== null) {
        const css = input.html.slice(at.startOffset, at.endOffset);
        const next = yield* embedStyles(css, pageFolder, 0);
        if (next !== css) splices.push({ start: at.startOffset, end: at.endOffset, text: next });
      }
    }
  }
  if (total > MAX_PAGE_BYTES) {
    return { html: input.html, missing: [...missing], tooLarge: true } satisfies BundledPage;
  }
  return {
    html: splice(input.html, splices),
    missing: [...missing],
    tooLarge: false,
  } satisfies BundledPage;
});
