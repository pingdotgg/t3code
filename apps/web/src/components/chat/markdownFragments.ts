import type { MouseEvent as ReactMouseEvent } from "react";
import { githubHeadingSlug } from "@t3tools/shared/markdownStreamBlocks";

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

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

  const doc = anchor.ownerDocument;
  return (
    doc.getElementById(sanitizedId) ??
    doc.getElementById(decodedId) ??
    Array.from(doc.querySelectorAll<HTMLElement>("[id]")).find(matchesFragment) ??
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
  value?: unknown;
  properties?: Record<string, unknown>;
  children?: HeadingHastNode[];
};

// Math counts as its TeX source, as on GitHub, not as the glyphs its SVG draws.
function headingText(node: HeadingHastNode): string {
  if (node.properties?.dataMarkdownMath !== undefined) {
    return String(node.children?.[0]?.properties?.ariaLabel ?? "");
  }
  if (node.type === "text") return String(node.value ?? "");
  return node.children?.map(headingText).join("") ?? "";
}

function markdownHeadingSlug(node: HeadingHastNode): string {
  return githubHeadingSlug(headingText(node));
}

function visitHeadings(node: HeadingHastNode, visit: (heading: HeadingHastNode) => void) {
  if (node.type === "element" && node.tagName && /^h[1-6]$/.test(node.tagName)) visit(node);
  else node.children?.forEach((child) => visitHeadings(child, visit));
}

/**
 * Heading ids for a document read in parts, first to last. Like the sanitizer's ids, they carry
 * the `user-content-` prefix so they cannot clobber app element ids; fragment lookup accounts
 * for it.
 */
export function createHeadingIds() {
  const taken = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const reserve = (node: HeadingHastNode) => {
    const id = node.properties?.id;
    if (typeof id === "string") taken.add(id);
    node.children?.forEach(reserve);
  };
  const idFor = (heading: HeadingHastNode): string | undefined => {
    const slug = markdownHeadingSlug(heading);
    if (heading.properties?.id !== undefined || !slug) return undefined;
    let count = nextSuffix.get(slug) ?? 0;
    let id = `${SANITIZED_FRAGMENT_PREFIX}${slug}`;
    while (taken.has(id)) {
      count += 1;
      id = `${SANITIZED_FRAGMENT_PREFIX}${slug}-${count}`;
    }
    nextSuffix.set(slug, count);
    taken.add(id);
    return id;
  };
  /** Gives each heading the next of `ids`, as an earlier `assign` returned them. */
  const restore = (tree: HeadingHastNode, ids: ReadonlyArray<string | undefined>) => {
    let next = 0;
    visitHeadings(tree, (heading) => {
      const id = ids[next++];
      if (id !== undefined) heading.properties = { ...heading.properties, id };
    });
  };
  return {
    /** Keeps the ids the author wrote in `tree` from being given to a heading. */
    reserve,
    assign: (tree: HeadingHastNode): ReadonlyArray<string | undefined> => {
      const ids: Array<string | undefined> = [];
      visitHeadings(tree, (heading) => ids.push(idFor(heading)));
      restore(tree, ids);
      return ids;
    },
    restore,
  };
}

export function rehypeHeadingIds() {
  return (tree: HeadingHastNode) => {
    const ids = createHeadingIds();
    ids.reserve(tree);
    ids.assign(tree);
  };
}
