import {
  type ExternalEditorDescriptor,
  isLocalEditorFileUrl,
  LOCAL_FILE_LINK_SCHEMES,
  localFileLinkSchemes,
} from "@t3tools/contracts";
import type { Root } from "hast";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";

import { CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES } from "./codexArtifactTemplates.ts";
import {
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
  parseMarkdownSandboxFileLink,
} from "./markdownLinks.ts";
import { THREAD_LINK_PROTOCOL } from "./threadLinks.ts";

type MarkdownImageHastNode = {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: MarkdownImageHastNode[];
};

function meaningfulHastChildren(node: MarkdownImageHastNode): MarkdownImageHastNode[] {
  return (node.children ?? []).filter(
    (child) => !(child.type === "text" && (child as { value?: string }).value?.trim() === ""),
  );
}

const STANDALONE_IMAGE_BLOCKS = new Set([
  "p",
  "div",
  "li",
  "td",
  "th",
  "figure",
  "center",
  "blockquote",
]);

function soleImageDescendant(node: MarkdownImageHastNode): MarkdownImageHastNode | undefined {
  const children = meaningfulHastChildren(node);
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (only?.type !== "element") return undefined;
  if (only.tagName === "img") return only;
  return only.tagName === "a" ||
    only.tagName === "strong" ||
    only.tagName === "em" ||
    only.tagName === "picture"
    ? soleImageDescendant(only)
    : undefined;
}

const BLOCK_ELEMENTS = new Set([
  ...STANDALONE_IMAGE_BLOCKS,
  "address",
  "article",
  "aside",
  "dd",
  "details",
  "dl",
  "dt",
  "figcaption",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "pre",
  "section",
  "summary",
  "table",
  "ul",
]);

const isBlockOrEdge = (node: MarkdownImageHastNode | undefined) =>
  !node || (node.type === "element" && BLOCK_ELEMENTS.has(node.tagName ?? ""));

// A raw-HTML image block between other blocks sits directly under the root, with no paragraph of
// its own; it is standalone when nothing inline shares its line.
function markRootImageBlocks(root: MarkdownImageHastNode) {
  const children = meaningfulHastChildren(root).filter((child) => child.type !== "comment");
  children.forEach((child, index) => {
    if (isBlockOrEdge(child)) return;
    const image = soleImageDescendant({ children: [child] });
    if (image && isBlockOrEdge(children[index - 1]) && isBlockOrEdge(children[index + 1])) {
      image.properties = { ...image.properties, dataStandalone: true };
    }
  });
}

function markStandaloneImages(node: MarkdownImageHastNode) {
  if (node.type === "root") markRootImageBlocks(node);
  else if (node.tagName && STANDALONE_IMAGE_BLOCKS.has(node.tagName)) {
    const image = soleImageDescendant(node);
    if (image) image.properties = { ...image.properties, dataStandalone: true };
  }
  node.children?.forEach((child) => {
    if (child.type === "element") markStandaloneImages(child);
  });
}

const COLOR_SCHEME_MEDIA =
  /^[\t\n\f\r ]*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)[\t\n\f\r ]*$/i;
const FIRST_SRCSET_URL = /^[\t\n\f\r ]*([^\t\n\f\r ]+)/;

function normalizeUrlScheme(url: string): string {
  return url.replace(/^(?:https?|file):/i, (scheme) => scheme.toLowerCase());
}

/**
 * The renderer resolves an `<img>`'s `src` (workspace files, host media) but never a `<source>`'s
 * `srcset`, which would load unresolved whenever its media matched. A color-scheme source moves
 * onto the `<img>` for the renderer to pick by theme; every source is then dropped.
 */
function moveColorSchemeSourcesToImage(picture: MarkdownImageHastNode) {
  if (!picture.children) return;
  const image = picture.children.find((child) => child.tagName === "img");
  for (const source of picture.children) {
    if (source.tagName !== "source" || !image) continue;
    const media = source.properties?.media;
    const scheme = typeof media === "string" ? COLOR_SCHEME_MEDIA.exec(media)?.[1] : undefined;
    const srcSet = source.properties?.srcSet;
    const candidate = Array.isArray(srcSet) ? srcSet[0] : srcSet;
    // HTML srcset splits URLs on ASCII whitespace only, so U+00A0 in filenames stays intact.
    const url =
      typeof candidate === "string"
        ? (FIRST_SRCSET_URL.exec(candidate)?.[1]?.replace(/,+$/, "") ?? "")
        : "";
    const key = scheme?.toLowerCase() === "dark" ? "dataDarkSrc" : "dataLightSrc";
    // As in a browser, the first source that matches a scheme is the one shown.
    if (scheme && url && image.properties?.[key] === undefined) {
      // The sanitizer reads a drive letter as a protocol; as a file URL it resolves to the same path.
      const value = isWindowsDrivePathHref(url) ? `file:///${url.replaceAll("\\", "/")}` : url;
      image.properties = { ...image.properties, [key]: value };
    }
  }
  picture.children = picture.children.filter((child) => child.tagName !== "source");
}

export function rehypePreserveImageSourceMeta() {
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const src = node.properties?.src;
      const title = node.properties?.title;
      if (node.type === "element" && node.tagName === "picture") {
        moveColorSchemeSourcesToImage(node);
      }
      if (node.type === "element" && node.tagName === "img") {
        node.properties = {
          ...node.properties,
          ...(typeof src === "string" && isWindowsDrivePathHref(src) ? { dataLocalSrc: src } : {}),
          ...(typeof title === "string" ? { dataMarkdownTitle: title } : {}),
        };
        for (const key of ["src", "dataDarkSrc", "dataLightSrc"]) {
          const value = node.properties[key];
          if (typeof value === "string") node.properties[key] = normalizeUrlScheme(value);
        }
      }
      node.children?.forEach(visit);
    };

    visit(tree);
    markStandaloneImages(tree);
  };
}

const IMAGE_SRC_PROTOCOLS = [...(defaultSchema.protocols?.src ?? []), "file", "t3-context"];
const NORMALIZED_HREF_SCHEMES = new Set([...(defaultSchema.protocols?.href ?? []), "file"]);

// The sanitizer compares schemes case-sensitively, so lowercase accepted link schemes first.
function normalizeHrefScheme(href: string): string {
  return href.replace(/^([a-z][a-z0-9+.-]*):/i, (match, scheme: string) => {
    const lower = scheme.toLowerCase();
    return NORMALIZED_HREF_SCHEMES.has(lower) ? `${lower}:` : match;
  });
}

function normalizeLocalFileHref(
  href: string,
  editors?: ReadonlyArray<ExternalEditorDescriptor>,
): string {
  if (/^sandbox:/i.test(href)) {
    return parseMarkdownSandboxFileLink(href) ? href.replace(/^sandbox:/i, "sandbox:") : "";
  }
  // Without a scheme the URL constructor only throws, which costs microseconds per relative link.
  if (!href.includes(":")) return href;
  // The sanitizer reads `.gitignore:3` or `README.md:3` as an unknown URL scheme and drops it;
  // `file:2026/a.md` has an allowed scheme and keeps its target.
  const prefix = /^([^/:]+):\d/.exec(href)?.[1];
  const keepsHref =
    !prefix || (CHAT_MARKDOWN_SANITIZE_SCHEMA.protocols?.href?.includes(prefix) ?? false);
  const file = !keepsHref && parseMarkdownFileLink(href);
  if (file) {
    // The parser reads `src\a.ts:3` and `~\a.md:3` with `/`; behind `./` the `\` would stay literal.
    const slashed = href.replace(/^[^:]+/, (path) => path.replace(/\\|%5c/gi, "/"));
    return slashed !== href && !/\\|%5c/i.test(file.path) ? slashed : `./${href}`;
  }
  try {
    const url = new URL(href);
    return isLocalEditorFileUrl(url, editors) ? url.href : href;
  } catch {
    // Not an absolute URL; the sanitizer decides.
    return href;
  }
}

export function rehypeNormalizeLocalFileLinks(options?: {
  readonly editors?: ReadonlyArray<ExternalEditorDescriptor>;
}) {
  const editors = options?.editors;
  return (tree: MarkdownImageHastNode) => {
    const visit = (node: MarkdownImageHastNode) => {
      const href = node.properties?.href;
      if (node.type === "element" && node.tagName === "a" && typeof href === "string") {
        const normalized = normalizeLocalFileHref(normalizeHrefScheme(href), editors);
        if (normalized !== href) node.properties = { ...node.properties, href: normalized };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
  };
}

export function createChatMarkdownSanitizeSchema(
  editors?: ReadonlyArray<ExternalEditorDescriptor>,
): Schema {
  const editorSchemes =
    editors === undefined ? LOCAL_FILE_LINK_SCHEMES : localFileLinkSchemes(editors);
  return {
    ...defaultSchema,
    attributes: {
      ...defaultSchema.attributes,
      "*": (defaultSchema.attributes?.["*"] ?? []).filter((attribute) => attribute !== "title"),
      // Fence languages plus the two math classes the web chat's math plugin emits.
      code: [
        ["className", /^language-./, "math-inline", "math-display"],
        "dataCodeMeta",
        "dataInlineCode",
      ],
      blockquote: [...(defaultSchema.attributes?.blockquote ?? []), "dataAlert"],
      // Spaces typed at the start of a user's line (keepLeadingWhitespace).
      span: [...(defaultSchema.attributes?.span ?? []), "dataLeadingWhitespace"],
      div: [...(defaultSchema.attributes?.div ?? []), ...CODEX_ARTIFACT_TEMPLATE_HAST_PROPERTIES],
      a: [...(defaultSchema.attributes?.a ?? []), "dataPullRequestAutolink", "dataBareDrivePath"],
      img: [
        ...(defaultSchema.attributes?.img ?? []),
        "dataDarkSrc",
        "dataLightSrc",
        "dataLocalSrc",
        "dataMarkdownTitle",
        "dataStandalone",
      ],
    },
    protocols: {
      ...defaultSchema.protocols,
      href: [
        ...(defaultSchema.protocols?.href ?? []),
        "file",
        "sandbox",
        "t3-citation",
        "t3-context",
        THREAD_LINK_PROTOCOL,
        // Scheme only: the renderer's URL transform checks the rest of the link shape.
        ...editorSchemes,
      ],
      src: IMAGE_SRC_PROTOCOLS,
      dataDarkSrc: IMAGE_SRC_PROTOCOLS,
      dataLightSrc: IMAGE_SRC_PROTOCOLS,
    },
  };
}

export const CHAT_MARKDOWN_SANITIZE_SCHEMA: Schema = createChatMarkdownSanitizeSchema();

const sanitizeSchemasByEditors = new WeakMap<ReadonlyArray<ExternalEditorDescriptor>, Schema>();

function sanitizeSchemaForEditors(editors?: ReadonlyArray<ExternalEditorDescriptor>): Schema {
  if (editors === undefined) return CHAT_MARKDOWN_SANITIZE_SCHEMA;
  let schema = sanitizeSchemasByEditors.get(editors);
  if (schema === undefined) {
    schema = createChatMarkdownSanitizeSchema(editors);
    sanitizeSchemasByEditors.set(editors, schema);
  }
  return schema;
}

/** Sanitizes one tree with the chat's schema, as the last rehype plugin does. */
export const sanitizeChatHast = (
  tree: Root,
  editors?: ReadonlyArray<ExternalEditorDescriptor>,
): Root => sanitize(tree, sanitizeSchemaForEditors(editors)) as Root;

export type ChatMarkdownImageProperties = {
  readonly src?: unknown;
  readonly dataLocalSrc?: unknown;
  readonly dataDarkSrc?: unknown;
  readonly dataLightSrc?: unknown;
};

/** Keep the authored path for file links and normalize Windows separators for classification. */
export function chatMarkdownImageSource(
  properties?: ChatMarkdownImageProperties,
  theme?: "dark" | "light",
) {
  const themeSrc =
    theme === undefined
      ? undefined
      : properties?.[theme === "dark" ? "dataDarkSrc" : "dataLightSrc"];
  const localSrc = typeof themeSrc === "string" ? undefined : properties?.dataLocalSrc;
  const source =
    typeof themeSrc === "string"
      ? themeSrc
      : typeof localSrc === "string"
        ? localSrc
        : properties?.src;
  if (typeof source !== "string") return null;
  const authoredSrc = normalizeMarkdownLinkDestination(source);
  return {
    authoredSrc,
    classifiedSrc: typeof localSrc === "string" ? authoredSrc.replaceAll("\\", "/") : authoredSrc,
  };
}
