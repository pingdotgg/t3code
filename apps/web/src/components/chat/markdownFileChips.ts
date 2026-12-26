import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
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
}

/** The file a link, image or inline code span links to, as ChatMarkdown renders it as a chip. */
function fileChipMeta(node: Element, base: MarkdownLinkBase): MarkdownFileLinkMeta | null {
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    // ChatMarkdown keeps prose `C:\x` as text on a host that cannot open drive paths.
    if (base.windowsDrivePaths === false && node.properties.dataBareDrivePath != null) return null;
    const href = normalizeMarkdownLinkHrefKey(node.properties.href);
    return href ? resolveMarkdownFileLinkMeta(href, base.cwd, base.dir, base.homeDirectory) : null;
  }
  if (node.tagName === "code" && node.properties.dataInlineCode != null) {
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
    const source = chatMarkdownImageSource(node.properties);
    if (!source) return null;
    const image = classifyMarkdownImageSource(source.classifiedSrc, base.dir);
    return shouldRenderMarkdownImageAsFileLink(image, mediaKindFromPath(source.classifiedSrc))
      ? resolveMarkdownFileLinkMeta(source.authoredSrc, base.cwd, base.dir, base.homeDirectory)
      : null;
  }
  return null;
}

/** The elements of `tree` that name a file, and the file each names. */
export function markdownFileChips(
  tree: Nodes,
  base: MarkdownLinkBase,
): Map<Element, MarkdownFileLinkMeta> {
  const chips = new Map<Element, MarkdownFileLinkMeta>();
  const visit = (node: Nodes) => {
    if (node.type === "element") {
      const meta = fileChipMeta(node, base);
      if (meta) chips.set(node, meta);
    } else if (node.type !== "root") return;
    node.children.forEach(visit);
  };
  visit(tree);
  return chips;
}
