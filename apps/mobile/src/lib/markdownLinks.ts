import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  inlineCodeFilePathCandidate,
  isCustomAppLink,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { MARKDOWN_FILE_ICON_SOURCES } from "./markdownFileIcons.generated";

export type MarkdownLinkPresentation =
  | {
      readonly kind: "external";
      readonly href: string;
      readonly host: string;
    }
  | {
      readonly kind: "file";
      readonly href: string;
      readonly icon: MarkdownFileIcon;
      readonly label: string;
      readonly path: string;
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly kind: "link";
      readonly href: string | null;
    };

export type MarkdownFileIcon = keyof typeof MARKDOWN_FILE_ICON_SOURCES;

export { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";

/** Native link and media APIs have no document scheme to inherit from protocol-relative URLs. */
export function normalizeNativeMarkdownUrl(value: string): string {
  return value.startsWith("//") ? `https:${value}` : value;
}

export function resolveMarkdownAppLink(href: string): string | null {
  const url = normalizeMarkdownLinkDestination(href);
  return isCustomAppLink(url) ? url : null;
}

export function resolveMarkdownLinkPresentation(href: string): MarkdownLinkPresentation {
  const normalized = normalizeMarkdownLinkDestination(href);
  try {
    const parsed = new URL(normalizeNativeMarkdownUrl(normalized));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return {
        kind: "external",
        href: parsed.toString(),
        host: parsed.hostname,
      };
    }
  } catch {}

  const target = parseMarkdownFileLink(normalized);
  if (target) {
    return {
      kind: "file",
      href: normalized,
      icon: resolveMarkdownFileIcon(target.path),
      label: fileLinkLabel(target, new Map()),
      path: target.path,
      ...(target.line ? { line: target.line } : {}),
      ...(target.column ? { column: target.column } : {}),
    };
  }

  return {
    kind: "link",
    href:
      /^(?:mailto|tel):/i.test(normalized) || parseThreadLinkHref(normalized) !== null
        ? normalized
        : null,
  };
}

export function resolveMarkdownInlineCodePresentation(
  content: string,
): Extract<MarkdownLinkPresentation, { readonly kind: "file" }> | null {
  const candidate = inlineCodeFilePathCandidate(content);
  if (candidate === null) return null;
  const presentation = resolveMarkdownLinkPresentation(candidate);
  return presentation.kind === "file" ? presentation : null;
}
