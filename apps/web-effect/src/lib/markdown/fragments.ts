// apps/web's markdownFragments: headings carry GitHub's ids, and a `#heading` link scrolls to its
// heading without touching the URL.

import { githubHeadingSlug } from "@t3tools/shared/markdownStreamBlocks";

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

/**
 * A drawn element's id as its link writes it: only the prefix sanitizing or heading ids added
 * comes off, so a heading such as "User Content Policy" keeps its own words.
 */
export function renderedMarkdownFragmentId(id: string): string {
  return id.startsWith(SANITIZED_FRAGMENT_PREFIX) ? id.slice(SANITIZED_FRAGMENT_PREFIX.length) : id;
}

/**
 * apps/web's rehypeHeadingIds: the id for each heading's text, its slug numbered past the ids
 * already `taken`, or null for a heading with no slug. Like the sanitizer's ids they carry the
 * `user-content-` prefix, so they cannot clobber app element ids; fragment lookup accounts for it.
 */
export function headingIds(
  texts: ReadonlyArray<string>,
  taken: ReadonlySet<string>,
): Array<string | null> {
  const used = new Set(taken);
  const nextSuffix = new Map<string, number>();
  return texts.map((text) => {
    const slug = githubHeadingSlug(text);
    if (!slug) return null;
    let count = nextSuffix.get(slug) ?? 0;
    let id = `${SANITIZED_FRAGMENT_PREFIX}${slug}`;
    while (used.has(id)) {
      count += 1;
      id = `${SANITIZED_FRAGMENT_PREFIX}${slug}-${count}`;
    }
    nextSuffix.set(slug, count);
    used.add(id);
    return id;
  });
}

const HEADING = "h1, h2, h3, h4, h5, h6";

/** A heading's text for its slug: math counts as its TeX source, as on GitHub, not its glyphs. */
export function headingSlugText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (node instanceof Element && node.hasAttribute("data-markdown-math")) {
    return node.querySelector("svg")?.getAttribute("aria-label") ?? "";
  }
  // A formula not drawn yet, as a whole Markdown file's headings are named.
  if (node instanceof Element && node.localName === "svg" && node.hasAttribute("data-math-start")) {
    return node.getAttribute("aria-label") ?? "";
  }
  let text = "";
  for (let child = node.firstChild; child; child = child.nextSibling)
    text += headingSlugText(child);
  return text;
}

/** Gives each heading under `root` without an id its `headingIds` id, returning those it named. */
export function assignHeadingIds(root: ParentNode): ReadonlySet<Element> {
  // A heading inside another's content, as raw HTML can write, keeps no id of its own.
  const headings = Array.from(root.querySelectorAll(HEADING)).filter(
    (heading) => !heading.hasAttribute("id") && !heading.parentElement?.closest(HEADING),
  );
  // apps/web's sanitizer prefixes raw ids before headings are named, so `id="foo"` holds
  // `user-content-foo` and a "Foo" heading numbers past it; `#foo` then reaches the raw anchor.
  const taken = new Set(
    Array.from(root.querySelectorAll("[id]"), (element) => element.id).flatMap((id) =>
      id.startsWith(SANITIZED_FRAGMENT_PREFIX) ? [id] : [id, `${SANITIZED_FRAGMENT_PREFIX}${id}`],
    ),
  );
  const ids = headingIds(headings.map(headingSlugText), taken);
  const named = new Set<Element>();
  headings.forEach((heading, index) => {
    const id = ids[index];
    if (!id) return;
    heading.id = id;
    named.add(heading);
  });
  return named;
}

/** The first element under `root` whose id names the same fragment as `normalizedId`. */
export function findFragmentIn(root: ParentNode, normalizedId: string): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>("[id]")) {
    if (legacyMarkdownFragmentId(element.id) === normalizedId) return element;
  }
  return null;
}

/** The first element under `root` drawn with the id a link writes as `id`. */
export function findRenderedFragmentIn(root: ParentNode, id: string): HTMLElement | null {
  for (const element of root.querySelectorAll<HTMLElement>("[id]")) {
    if (renderedMarkdownFragmentId(element.id) === id) return element;
  }
  return null;
}

function findMarkdownFragmentTarget(markdownRoot: HTMLElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  // Add the sanitizer prefix without stripping prefixes that belong to the authored slug.
  const sanitizedId = `${SANITIZED_FRAGMENT_PREFIX}${decodedId}`;
  const normalizedId = legacyMarkdownFragmentId(decodedId);
  const local = Array.from(markdownRoot.querySelectorAll<HTMLElement>("[id]"));
  const localTarget =
    local.find((element) => element.id === sanitizedId) ??
    local.find(
      (element) =>
        element.id === decodedId || legacyMarkdownFragmentId(element.id) === normalizedId,
    );
  if (localTarget) return localTarget;
  const document = markdownRoot.ownerDocument;
  return (
    document.getElementById(sanitizedId) ??
    document.getElementById(decodedId) ??
    findFragmentIn(document, normalizedId)
  );
}

/** A plain click that should not follow its link: a modifier or another button keeps its meaning. */
export function isPlainClick(event: MouseEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/** The `#fragment` href of the same-document link a click landed on. */
export function fragmentHrefOf(event: Event): string | null {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  return target.closest('a[href^="#"]')?.getAttribute("href") ?? null;
}

/** apps/web's handleMarkdownFragmentClick, for a click anywhere in the drawn Markdown `root`. */
export function listenForFragmentLinks(root: HTMLElement) {
  root.addEventListener("click", (event) => {
    const href = fragmentHrefOf(event);
    if (href === null || !isPlainClick(event)) return;
    // Never let the browser follow the fragment or write it to the URL: desktop keeps its route
    // in the hash, so replacing the hash navigates away from the thread.
    event.preventDefault();
    findMarkdownFragmentTarget(root, href)?.scrollIntoView({ block: "start" });
  });
}
