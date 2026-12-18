import {
  audioMimeTypeFromExtension,
  isWorkspaceImagePreviewPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
export {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  mediaKindFromPath,
  /** @public Used by apps/mobile, which Cue keeps outside the pnpm workspace. */
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import { createLegacyTextEncodingDetector, type LegacyTextEncoding } from "./legacyTextEncoding.ts";
export { createLegacyTextEncodingDetector, type LegacyTextEncoding } from "./legacyTextEncoding.ts";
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
  const basename = name.split(/[\\/]/).at(-1) ?? "";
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
  // Chromium labels picked and dropped .woff files with the older application/font-woff type.
  if (richDocuments && mime === "application/font-woff") return "font";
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
  // Linux's MIME database labels go.mod as a tracker-module song or an object file.
  if (basename === "go.mod" && (mime === "audio/x-mod" || mime === "application/x-object"))
    return "text";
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
      /^\.(txt|log|json|jsonc|json5|jsonl|ndjson|yaml|yml|toml|tf|tfvars|hcl|proto|thrift|capnp|fbs|avsc|pbtxt|textproto|kdl|ron|hjson|dhall|prisma|ini|conf|config|cfg|env|csv|tsv|xml|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyi|pyw|pxd|pxi|rb|rake|gemspec|podspec|ru|rbs|rbi|erb|go|rs|swift|kt|kts|java|c|h|cc|cpp|hpp|cxx|hxx|hh|ipp|tpp|inl|cs|php|sh|bash|zsh|fish|ksh|csh|tcl|awk|sed|coffee|sql|graphql|gql|vue|svelte|astro|r|lua|ex|exs|erl|hs|lhs|purs|lean|agda|idr|tla|clj|cljs|cljc|edn|scala|sc|sbt|groovy|fs|fsi|fsx|ml|mli|elm|dart|nix|pl|pm|zig|zon|jl|nim|cr|gleam|sol|gd|gdshader|glsl|vert|frag|wgsl|hlsl|metal|csproj|fsproj|vbproj|vcxproj|props|targets|nuspec|sln|slnx|xaml|resx|vb|xcconfig|pbxproj|entitlements|plist|storyboard|xib|xcscheme|xcworkspacedata|xcprivacy|xcstrings|m|mm|lisp|scm|rkt|el|vim|nu|cmake|mk|mak|ninja|gn|gni|gyp|gypi|bp|puml|plantuml|cue|jsonnet|libsonnet|rego|v|sv|vhd|vhdl|s|asm|f90|f|f95|f03|f08|for|d|pas|ada|adb|ads|cob|cbl|cabal|hrl|hbs|handlebars|mustache|njk|liquid|pug|haml|slim|twig|ejs|eex|heex|leex|jinja|j2|diff|patch|srt|vtt|ass|ics|vcf|tex|bib|rst|adoc|org|rmd|qmd|typ|cls|sty|textile|pod|rdoc|lock|properties|gradle|bzl|bazel|ps1|psm1|psd1|bat|cmd)$/.test(
        extension,
      ) ||
      /^(?:\.gitmodules|\.gitconfig|\.git-blame-ignore-revs|\.mailmap|\.node-version|\.python-version|\.ruby-version|\.tool-versions|\.java-version|\.go-version|\.terraform-version|\.bazelversion|\.php-version|\.swift-version|\.bun-version|\.deno-version|\.clang-format|\.clang-tidy|\.clangd|\.swift-format|\.yamllint|\.flake8|\.htaccess|rust-toolchain|codeowners|notice|authors|contributors|changelog|build|workspace|meson\.build|configure\.ac|snakefile|earthfile|dangerfile|guardfile|capfile|cartfile|berksfile|project\.godot)$/.test(
        basename,
      ) ||
      /^\.(?:profile|bash_(?:profile|login|logout|aliases)|zprofile|zshenv|zlog(?:in|out)|log(?:in|out))$/.test(
        basename,
      ) ||
      /^(dockerfile|containerfile|jenkinsfile|procfile|vagrantfile|brewfile|justfile|tiltfile|caddyfile|go\.(?:mod|sum|work)|(?:gnu)?makefile|gemfile|pipfile|podfile|rakefile|fastfile|appfile|licen[cs]e(?:-[\w.-]+)?|copying|readme|\.[a-z]*ignore|\.[a-z]+rc|\.gitattributes|\.editorconfig|\.env)(\.|$)/i.test(
        basename,
      )
    )
      return "text";
  }
  if (
    mime.startsWith("text/") ||
    (extension === ".code-workspace" && (generic || mime === "application/x-code-workspace")) ||
    (extension === ".tsx" && mime === "application/x-tiled-tsx") ||
    // Windows labels .csv files as Excel sheets when Excel is installed; some
    // browsers and apps label them application/csv.
    (extension === ".csv" && (mime === "application/csv" || mime === "application/vnd.ms-excel")) ||
    /^(application\/(json|json5|.*\+json|x-ndjson|xml|xml-dtd|xml-external-parsed-entity|.*\+xml|javascript|x-javascript|yaml|.*\+yaml|x-yaml|toml|sql|x-sql|typescript|x-shellscript|x-sh|node|x-ruby|x-php|x-httpd-php|x-tcl|x-tex|x-latex|x-texinfo|x-perl|x-awk|x-csh|x-fishscript|x-powershell|x-bat|x-subrip|x-sami|x-desktop|x-m4|x-nuscript|x-cue|x-gdscript|x-godot-shader|x-godot-project|vnd\.coffeescript|vnd\.dart))$/.test(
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

// Hermes lacks the legacy decoders, so mobile installs a TextDecoder polyfill; any other runtime
// without them keeps the UTF-8-only error.
function decodeBoundedText(bounded: Uint8Array, truncated: boolean) {
  // `stream` drops a multi-byte character the byte cap cut in half instead of failing on it.
  const decode = (encoding: "utf-8" | LegacyTextEncoding) =>
    new TextDecoder(encoding, { fatal: true }).decode(bounded, { stream: truncated });
  try {
    return decode("utf-8");
  } catch {}
  try {
    const detector = createLegacyTextEncodingDetector();
    detector.push(bounded);
    return decode(detector.encoding());
  } catch {
    return null;
  }
}

export function decodeFilePreviewText(bytes: Uint8Array, truncated = false) {
  const bounded = bytes.subarray(0, FILE_TEXT_PREVIEW_MAX_BYTES);
  if (bounded.includes(0))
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

/** @public Used by apps/mobile, which Cue keeps outside the pnpm workspace. */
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
