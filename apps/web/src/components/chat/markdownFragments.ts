import type { MouseEvent as ReactMouseEvent } from "react";

import { hastPlainTextDeep } from "./markdownHast.logic";

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

function decodeMarkdownFragmentId(href: string): string {
  const encodedId = href.slice(1);
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

function normalizeSanitizedFragmentId(id: string): string {
  let normalizedId = id;
  while (normalizedId.startsWith(SANITIZED_FRAGMENT_PREFIX)) {
    normalizedId = normalizedId.slice(SANITIZED_FRAGMENT_PREFIX.length);
  }
  return normalizedId;
}

export function normalizeMarkdownFragmentId(hrefOrId: string): string {
  const raw = hrefOrId.startsWith("#") ? decodeMarkdownFragmentId(hrefOrId) : hrefOrId;
  return normalizeSanitizedFragmentId(raw);
}

function findMarkdownFragmentTarget(anchor: HTMLAnchorElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  // Add the sanitizer prefix without stripping prefixes that belong to the authored slug.
  const sanitizedId = `${SANITIZED_FRAGMENT_PREFIX}${decodedId}`;
  const normalizedId = normalizeSanitizedFragmentId(decodedId);
  const matchesFragment = (element: HTMLElement) =>
    element.id === decodedId || normalizeSanitizedFragmentId(element.id) === normalizedId;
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
  const target = findMarkdownFragmentTarget(event.currentTarget, href);
  if (target) scrollToTop(target);
}

// scrollIntoView also scrolls overflow-hidden ancestors, shifting the panel under its header.
// Like it, scroll every real scroller outward, so a table viewport with no vertical range
// still lets the chat scroller reveal the target.
function scrollToTop(target: HTMLElement) {
  let scrolled = false;
  for (let node = target.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY !== "auto" && overflowY !== "scroll") continue;
    node.scrollTop += target.getBoundingClientRect().top - node.getBoundingClientRect().top;
    scrolled = true;
  }
  if (!scrolled) document.scrollingElement?.scrollBy(0, target.getBoundingClientRect().top);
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

/**
 * Like the sanitizer's ids, they carry the `user-content-` prefix so they cannot clobber app
 * element ids; fragment lookup accounts for it.
 */
export function rehypeHeadingIds() {
  return (tree: HeadingHastNode) => {
    const taken = new Set<string>();
    const collect = (node: HeadingHastNode) => {
      const id = node.properties?.id;
      if (typeof id === "string") taken.add(id);
      node.children?.forEach(collect);
    };
    collect(tree);
    const nextSuffix = new Map<string, number>();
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
