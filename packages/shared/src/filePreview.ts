import {
  audioMimeTypeFromExtension,
  isWorkspaceImagePreviewPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
export {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  mediaKindFromPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import { parseUrl } from "./url.ts";
import { videoMimeType } from "./video.ts";

const EPUB_PREVIEW_PATH = "/epub-preview.html";

export function epubPreviewRequest(url: URL): { src: string; name: string } | null {
  const params = new URLSearchParams(url.hash.slice(1));
  const path = params.get("file");
  if (!path?.startsWith("/api/assets/")) return null;
  const asset = parseUrl(path, url.origin);
  if (asset?.origin !== url.origin || !asset.pathname.startsWith("/api/assets/")) return null;
  return { src: asset.href, name: params.get("name")?.slice(0, 300) || "EPUB" };
}

export function epubPreviewUrl(uri: string, name: string) {
  const asset = parseUrl(uri);
  if (!asset || (asset.protocol !== "https:" && asset.protocol !== "http:")) return null;
  if (!asset.pathname.startsWith("/api/assets/") || asset.username || asset.password) return null;
  const viewer = new URL(EPUB_PREVIEW_PATH, asset.origin);
  viewer.hash = new URLSearchParams({ file: asset.pathname + asset.search, name }).toString();
  return viewer.href;
}

export type FilePreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "html"
  | "markdown"
  | "mermaid"
  | "font"
  | "archive"
  | "sqlite"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "ipynb"
  | "text"
  | "unsupported";

export function filePreviewKind(
  file: { readonly name: string; readonly mimeType?: string },
  options?: { readonly richDocuments?: boolean },
): FilePreviewKind {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const name = file.name.toLowerCase();
  const extension = name.slice(name.lastIndexOf("."));
  const generic = !mime || GENERIC_MIME_TYPES.has(mime) || mime === "text/plain";
  const richDocuments = options?.richDocuments !== false;
  const office = richDocuments ? officePreviewKind(file) : null;
  if (office) return office;
  const binary = binaryPreviewKind(file);
  if (binary) return binary;
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  // Linux's MIME database assigns .mdx to Sega 32X ROMs; text decoding still rejects binary bytes.
  if (extension === ".mdx" && mime === "application/x-genesis-32x-rom") return "markdown";
  if (richDocuments && mime === "text/vnd.mermaid") return "mermaid";
  if (richDocuments && mime.startsWith("font/")) return "font";
  // Linux's MIME database also assigns .otf to OpenDocument formula templates.
  // FontFace validates the actual bytes before a specimen is shown.
  if (
    richDocuments &&
    extension === ".otf" &&
    mime === "application/vnd.oasis.opendocument.formula-template"
  )
    return "font";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/") && !generic) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (generic) {
    if (extension === ".pdf") return "pdf";
    if (/^\.html?$/.test(extension)) return "html";
    if (/^\.(md|markdown|mdown|mkd|mdx)$/.test(extension)) return "markdown";
    if (richDocuments && /^\.(mmd|mermaid)$/.test(extension)) return "mermaid";
    if (richDocuments && isWorkspaceFontPreviewPath(name)) return "font";
    if (richDocuments && extension === ".rtf") return "text";
    const media = mediaMimeTypeFromExtension(extension);
    if (media?.startsWith("image/")) return "image";
    if (media?.startsWith("video/")) return "video";
    if (audioMimeTypeFromExtension(extension) !== null) return "audio";
    if (
      /^\.(txt|log|json|jsonc|jsonl|ndjson|yaml|yml|toml|ini|conf|config|env|csv|tsv|xml|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyi|rb|go|rs|swift|kt|kts|java|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|graphql|gql|vue|svelte|r|lua|ex|exs|erl|hs|clj|dart|diff|patch|lock|properties|gradle)$/.test(
        extension,
      ) ||
      /^(dockerfile|makefile|gemfile|rakefile|license|readme|\.gitignore|\.gitattributes|\.editorconfig|\.env)(\.|$)/i.test(
        name.split(/[\\/]/).at(-1) ?? "",
      )
    )
      return "text";
  }
  if (
    mime.startsWith("text/") ||
    (extension === ".tsx" && mime === "application/x-tiled-tsx") ||
    // Windows labels .csv files as Excel sheets when Excel is installed.
    (extension === ".csv" && mime === "application/vnd.ms-excel") ||
    /^(application\/(json|.*\+json|xml|.*\+xml|javascript|x-javascript|yaml|x-yaml|toml|sql|typescript|x-shellscript|x-ruby|x-php|x-perl|x-awk|x-csh|x-fishscript|vnd\.dart))$/.test(
      mime,
    )
  )
    return "text";
  return "unsupported";
}

const BINARY_MIME_TYPES = new Map([
  [".zip", "application/zip"],
  [".jar", "application/java-archive"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
  [".tgz", "application/gzip"],
  [".dmg", "application/x-apple-diskimage"],
  [".sqlite", "application/vnd.sqlite3"],
  [".sqlite3", "application/vnd.sqlite3"],
  [".db", "application/vnd.sqlite3"],
]);

export function binaryPreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): "archive" | "sqlite" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (["application/vnd.sqlite3", "application/x-sqlite3", "application/x-sqlite"].includes(mime))
    return "sqlite";
  if (
    [
      "application/zip",
      "application/x-zip-compressed",
      "application/java-archive",
      "application/x-java-archive",
      "application/x-tar",
      "application/gzip",
      "application/x-gzip",
      "application/x-compressed-tar",
      "application/x-apple-diskimage",
    ].includes(mime)
  )
    return "archive";
  if (mime && !GENERIC_MIME_TYPES.has(mime) && mime !== "text/plain") return null;
  const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const inferred = BINARY_MIME_TYPES.get(extension);
  return inferred === "application/vnd.sqlite3" ? "sqlite" : inferred ? "archive" : null;
}

export const FILE_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

const OFFICE_MIME_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  ipynb: "application/x-ipynb+json",
} as const;

export type OfficePreviewKind = keyof typeof OFFICE_MIME_TYPES;

export function officePreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): OfficePreviewKind | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime === "text/rtf") return "rtf";
  for (const kind of Object.keys(OFFICE_MIME_TYPES) as OfficePreviewKind[]) {
    if (mime === OFFICE_MIME_TYPES[kind]) return kind;
    if (
      (!mime ||
        GENERIC_MIME_TYPES.has(mime) ||
        mime === "text/plain" ||
        ((kind === "docx" || kind === "xlsx" || kind === "pptx") &&
          (mime === "application/x-ole-storage" || mime === "application/cdfv2")) ||
        (kind === "ipynb" && mime === "application/json")) &&
      file.name.toLowerCase().endsWith(`.${kind}`)
    )
      return kind;
  }
  return null;
}

// The 100 most common Korean and Chinese characters from ICU's charset detector (csrmbcs.cpp,
// © Unicode, Inc., Unicode License), minus the punctuation both encodings share.
const COMMON_KOREAN = new Set(
  "가개거것게경고공과관구국권그기나내는니다대데도동되들라러력로를리마만말면무문미민법보부분비사상생서성소수스습시신아안야어없었에여오요용우원위유으은을음의이인일있자장적전정제조주중지진치터트하한할해헌화",
);
const COMMON_CHINESE = new Set(
  "报备本不成出大到的点动对多发法方分份复高个公股关国过和户恢会机技价件教就据看科可来理了论们能年盘器区全人日如上生时实是市手术数天网为文我五系下现新信行性学要也业一以用有育月在这中",
);

function countCommon(text: string, common: ReadonlySet<string>) {
  let count = 0;
  for (const char of text) if (common.has(char)) count++;
  return count;
}

// GB18030 accepts almost any pair of high bytes, so CP949 Korean also decodes as Chinese. Pick
// EUC-KR only on clear evidence: no Han in its reading (misread GBK leaves Hanja), and at least two
// common Korean characters, more than the common Chinese in the GB18030 reading. Hermes lacks both
// labels, so mobile installs a TextDecoder polyfill.
export function legacyTextEncoding(bytes: Uint8Array, truncated = false): "euc-kr" | "gb18030" {
  try {
    const korean = new TextDecoder("euc-kr", { fatal: true }).decode(bytes, { stream: truncated });
    if (/\p{Script=Han}/u.test(korean)) return "gb18030";
    const koreanScore = countCommon(korean, COMMON_KOREAN);
    const chinese = new TextDecoder("gb18030").decode(bytes, { stream: truncated });
    if (koreanScore >= 2 && koreanScore > countCommon(chinese, COMMON_CHINESE)) return "euc-kr";
  } catch {}
  return "gb18030";
}

function decodeBoundedText(bounded: Uint8Array, truncated: boolean) {
  // `stream` drops a multi-byte character the byte cap cut in half instead of failing on it.
  const decode = (label: string) =>
    new TextDecoder(label, { fatal: true }).decode(bounded, { stream: truncated });
  try {
    return decode("utf-8");
  } catch {}
  try {
    return decode(legacyTextEncoding(bounded, truncated));
  } catch {
    return null;
  }
}

export function decodeFilePreviewText(bytes: Uint8Array, truncated = false) {
  const bounded = bytes.subarray(0, FILE_TEXT_PREVIEW_MAX_BYTES);
  if (bounded.some((byte) => byte === 0))
    throw new Error("This file contains binary data and cannot be shown as text.");
  const isTruncated = truncated || bytes.length > bounded.length;
  const text = decodeBoundedText(bounded, isTruncated);
  if (text === null)
    throw new Error("This file is not UTF-8 text. Open it in another app to view its contents.");
  return { text, truncated: isTruncated };
}

export const WORKSPACE_BROWSER_PREVIEW_EXTENSIONS = [".htm", ".html", ".pdf"] as const;

const BROWSER_MIME_TYPE_BY_EXTENSION = new Map([
  [".htm", "text/html"],
  [".html", "text/html"],
  [".pdf", "application/pdf"],
]);

const FONT_MIME_TYPE_BY_EXTENSION = new Map([
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

export function isWorkspaceFontPreviewPath(path: string): boolean {
  return /\.(ttf|otf|woff2?)$/i.test(path);
}

export function hostPreviewMimeTypeFromExtension(extension: string): string | null {
  if (!/^\.[a-z0-9-]+$/i.test(extension)) return null;
  return (
    mediaMimeTypeFromExtension(extension) ??
    audioMimeTypeFromExtension(extension) ??
    BROWSER_MIME_TYPE_BY_EXTENSION.get(extension.toLowerCase()) ??
    FONT_MIME_TYPE_BY_EXTENSION.get(extension.toLowerCase()) ??
    BINARY_MIME_TYPES.get(extension.toLowerCase()) ??
    (Object.hasOwn(OFFICE_MIME_TYPES, extension.toLowerCase().slice(1))
      ? OFFICE_MIME_TYPES[extension.toLowerCase().slice(1) as OfficePreviewKind]
      : null) ??
    null
  );
}

function hasPreviewExtension(path: string, extensions: ReadonlyArray<string>): boolean {
  const literalPath = path.toLowerCase();
  return extensions.some((extension) => literalPath.endsWith(extension));
}

export function isWorkspaceBrowserPreviewPath(path: string): boolean {
  return hasPreviewExtension(path, WORKSPACE_BROWSER_PREVIEW_EXTENSIONS);
}

/** File viewers receive literal filesystem paths, not Markdown URLs. */
export function isWorkspaceVideoPreviewPath(path: string): boolean {
  return videoMimeType({ name: path, mimeType: "" }) !== null;
}

export function isWorkspacePreviewEntryPath(path: string): boolean {
  return (
    isWorkspaceBrowserPreviewPath(path) ||
    isWorkspaceImagePreviewPath(path) ||
    isWorkspaceFontPreviewPath(path) ||
    officePreviewKind({ name: path }) !== null ||
    binaryPreviewKind({ name: path }) !== null
  );
}
