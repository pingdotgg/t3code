import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { artifactTemplateFromHastProperties } from "@t3tools/shared/codexArtifactTemplates";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import { shouldRenderMarkdownImageAsFileLink } from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import type { Element, Nodes } from "hast";

import {
  type MarkdownFileLinkMeta,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
} from "../../markdown-links";
import { hastPlainTextDeep } from "./markdownHast.logic";

export interface MarkdownLinkBase {
  readonly cwd: string | undefined;
  readonly dir: string | undefined;
  readonly homeDirectory?: string | undefined;
  readonly windowsDrivePaths?: boolean | undefined;
  readonly theme?: "dark" | "light" | undefined;
}

export function markdownLinkBaseKey(base: MarkdownLinkBase): string {
  return JSON.stringify([
    base.cwd ?? null,
    base.dir ?? null,
    base.homeDirectory ?? null,
    base.windowsDrivePaths ?? null,
    base.theme ?? null,
  ]);
}

/** The file a non-media image links to when ChatMarkdown renders it as a chip or fallback text. */
export function markdownImageFileLinkMeta(
  node: Element,
  base: MarkdownLinkBase,
): MarkdownFileLinkMeta | null {
  const source = chatMarkdownImageSource(node.properties, base.theme);
  if (!source) return null;
  const image = classifyMarkdownImageSource(source.classifiedSrc, base.dir);
  return shouldRenderMarkdownImageAsFileLink(image, mediaKindFromPath(source.classifiedSrc))
    ? resolveMarkdownFileLinkMeta(source.authoredSrc, base.cwd, base.dir, base.homeDirectory)
    : null;
}

/** The file a link, image or inline code span links to, as ChatMarkdown renders it as a chip. */
function fileChipMeta(
  node: Element,
  base: MarkdownLinkBase,
  inLink: boolean,
  parentIsPre: boolean,
): MarkdownFileLinkMeta | null {
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    // ChatMarkdown keeps prose `C:\x` as text on a host that cannot open drive paths.
    if (base.windowsDrivePaths === false && node.properties.dataBareDrivePath != null) return null;
    const href = normalizeMarkdownLinkHrefKey(node.properties.href);
    return href ? resolveMarkdownFileLinkMeta(href, base.cwd, base.dir, base.homeDirectory) : null;
  }
  if (
    node.tagName === "code" &&
    !parentIsPre &&
    !inLink &&
    node.properties.dataInlineCode != null
  ) {
    const meta = resolveInlineCodeFileLinkMeta(
      hastPlainTextDeep(node),
      base.cwd,
      base.dir,
      base.homeDirectory,
    );
    // ChatMarkdown keeps inline `C:\x` as code on a host that cannot open drive paths.
    return base.windowsDrivePaths === false && meta && isWindowsDrivePath(meta.filePath)
      ? null
      : meta;
  }
  if (node.tagName === "img") {
    // A chip inside a link would nest links, so ChatMarkdown renders alt text instead.
    return inLink ? null : markdownImageFileLinkMeta(node, base);
  }
  return null;
}

/** The elements of `tree` that name a file, and the file each names. */
export function markdownFileChips(
  tree: Nodes,
  base: MarkdownLinkBase,
): Map<Element, MarkdownFileLinkMeta> {
  const chips = new Map<Element, MarkdownFileLinkMeta>();
  const visit = (node: Nodes, inLink: boolean, parentIsPre: boolean) => {
    if (node.type === "element") {
      const href = node.properties.href ?? node.properties.src;
      if (typeof href === "string" && parseComposerContextHref(href)) return;
      if (node.tagName === "a" && typeof href === "string" && parseAssistantCitationHref(href)) {
        return;
      }
      const { className } = node.properties;
      if (Array.isArray(className) && className.includes("sr-only")) return;
      if (artifactTemplateFromHastProperties(node.properties)) return;
      const meta = fileChipMeta(node, base, inLink, parentIsPre);
      if (meta) chips.set(node, meta);
      const childInLink = inLink || node.tagName === "a";
      const childParentIsPre = node.tagName === "pre";
      for (const child of node.children) visit(child, childInLink, childParentIsPre);
    } else if (node.type === "root") {
      for (const child of node.children) visit(child, inLink, false);
    }
  };
  visit(tree, false, false);
  return chips;
}
