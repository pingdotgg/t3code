import type { MouseEvent as ReactMouseEvent } from "react";

import { hastPlainTextDeep } from "./markdownHast.logic";

export const SANITIZED_FRAGMENT_PREFIX = "user-content-";

export function decodeMarkdownFragmentId(href: string): string {
  const encodedId = href.slice(1);
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

/** Compatibility alias for older links that include or omit a clobber prefix. */
export function legacyMarkdownFragmentId(id: string): string {
  let normalizedId = id;
  while (normalizedId.startsWith(SANITIZED_FRAGMENT_PREFIX)) {
    normalizedId = normalizedId.slice(SANITIZED_FRAGMENT_PREFIX.length);
  }
  return normalizedId;
}

export function renderedMarkdownFragmentId(id: string): string {
  // Remove the prefix added by sanitization or heading generation, not authored text.
  return id.startsWith(SANITIZED_FRAGMENT_PREFIX) ? id.slice(SANITIZED_FRAGMENT_PREFIX.length) : id;
}

function findMarkdownFragmentTarget(anchor: HTMLAnchorElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  // Add the sanitizer prefix without stripping prefixes that belong to the authored slug.
  const sanitizedId = `${SANITIZED_FRAGMENT_PREFIX}${decodedId}`;
  const normalizedId = legacyMarkdownFragmentId(decodedId);
  const matchesFragment = (element: HTMLElement) =>
    element.id === decodedId || legacyMarkdownFragmentId(element.id) === normalizedId;
  const markdownRoot = anchor.closest<HTMLElement>(".chat-markdown");
  if (markdownRoot) {
    const localTargets = Array.from(markdownRoot.querySelectorAll<HTMLElement>("[id]"));
    const localTarget =
      localTargets.find((element) => element.id === sanitizedId) ??
      localTargets.find(matchesFragment);
    if (localTarget) return localTarget;
  }

  return (
    document.getElementById(sanitizedId) ??
    document.getElementById(decodedId) ??
    Array.from(document.querySelectorAll<HTMLElement>("[id]")).find(matchesFragment) ??
    null
  );
}

export function handleMarkdownFragmentClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
  href: string,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  // Never let the browser follow the fragment or write it to the URL: desktop keeps
  // its route in the hash, so replacing the hash navigates away from the thread.
  event.preventDefault();
  findMarkdownFragmentTarget(event.currentTarget, href)?.scrollIntoView({ block: "start" });
}

type HeadingHastNode = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HeadingHastNode[];
};

// GitHub keeps Ruby's \p{Word} (UTS #18 \w), spaces and hyphens.
export function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-");
}

export function collectMarkdownIds(node: HeadingHastNode, ids: Set<string>) {
  if (node.properties) {
    const { id, dataFootnoteBackref, href } = node.properties;
    if (typeof id === "string") ids.add(id);
    // The footnotes section links back to every citation using its document-wide number.
    if (dataFootnoteBackref !== undefined && typeof href === "string" && href.startsWith("#")) {
      ids.add(SANITIZED_FRAGMENT_PREFIX + href.slice(1));
    }
  }
  if (node.children) for (const child of node.children) collectMarkdownIds(child, ids);
}

/**
 * Like the sanitizer's ids, they carry the `user-content-` prefix so they cannot clobber app
 * element ids; fragment lookup accounts for it.
 */
export function createHeadingIdAssigner(taken = new Set<string>()) {
  const nextSuffix = new Map<string, number>();
  return (tree: HeadingHastNode) => {
    collectMarkdownIds(tree, taken);
    const visit = (node: HeadingHastNode) => {
      if (node.type === "element" && node.tagName && /^h[1-6]$/.test(node.tagName)) {
        const slug = githubHeadingSlug(hastPlainTextDeep(node));
        if (node.properties?.id === undefined && slug) {
          let count = nextSuffix.get(slug) ?? 0;
          let id = `${SANITIZED_FRAGMENT_PREFIX}${slug}`;
          while (taken.has(id)) {
            count += 1;
            id = `${SANITIZED_FRAGMENT_PREFIX}${slug}-${count}`;
          }
          nextSuffix.set(slug, count);
          taken.add(id);
          node.properties = { ...node.properties, id };
        }
        return;
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
