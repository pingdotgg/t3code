import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  assistantCitationLabel,
  collectAssistantCitations,
  formatAssistantCitationHref,
  MAX_CITATION_HREF_LENGTH,
  parseAssistantCitationHref,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

// apps/web's AssistantCitationEmbed: a quoted response as a card that goes to its source.

export const CITATION_CARD_CLASS = {
  outer: "block",
  leadingGap: "mt-[0.65rem]",
  trailingGap: "mb-[0.65rem]",
  link: "block min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm text-muted-foreground! no-underline! wrap-break-word hover:bg-black/14 focus-visible:outline-2 focus-visible:outline-ring dark:bg-black/35 dark:hover:bg-black/50",
  preview: "line-clamp-2",
  mark: "rounded-sm bg-foreground/12 px-0.5 text-foreground",
  comment: "mt-1.5 block whitespace-pre-wrap",
} as const;

// A quote card is a block. These say nothing else shares its paragraph or list item on that side.
const LIST_MARKER = String.raw`(?:[-*+]|\d+[.)])[ \t]+`;
const CITATION_LEADS_BLOCK = new RegExp(
  String.raw`(?:(?:^|\n[ \t]*\n)[ \t>]*(?:${LIST_MARKER})?|\n[ \t>]*${LIST_MARKER})$`,
);
const CITATION_ENDS_BLOCK = new RegExp(
  String.raw`^[ \t]*(?:$|\n[ \t]*(?:\n|$)|\n[ \t>]*${LIST_MARKER})`,
);

const flat = (text: string) => text.replace(/\s+/g, " ");

const CITATION_HASH_PREFIX = "assistant-citation=";
const MAX_CITATION_HASH_LENGTH =
  CITATION_HASH_PREFIX.length + Math.ceil(MAX_CITATION_HREF_LENGTH / 3) * 4;

/**
 * apps/web's assistantCitationRoute: the source thread (or, for a side chat's quote, the parent
 * it redirects to), with a hash that reveals the quote there.
 * Base64url keeps hash normalization from decoding quote whitespace or source IDs.
 */
export const citationPath = (
  citation: AssistantCitation,
  routeThreadId: string = citation.threadId,
) =>
  `/${encodeURIComponent(citation.environmentId)}/${encodeURIComponent(routeThreadId)}#${CITATION_HASH_PREFIX}${Base64Url.encode(formatAssistantCitationHref(citation))}`;

/** apps/web's withoutAssistantCitationHash, for a `#hash`: empty when it reveals a quote. */
export const withoutCitationHash = (hash: string) =>
  hash.startsWith(`#${CITATION_HASH_PREFIX}`) ? "" : hash;

/** apps/web's assistantCitationFromLocation, from `location.hash`. */
export const citationFromHash = (hash: string): AssistantCitation | null => {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!value.startsWith(CITATION_HASH_PREFIX) || value.length > MAX_CITATION_HASH_LENGTH)
    return null;
  const decoded = Base64Url.decodeString(value.slice(CITATION_HASH_PREFIX.length));
  return Result.isSuccess(decoded) ? parseAssistantCitationHref(decoded.success) : null;
};

export const citationCardLabel = (citation: AssistantCitation, resolve: M) => {
  const { comment: _comment, ...quoted } = citation;
  return resolve(msg`Go to quoted response: ${{ label: assistantCitationLabel(quoted) }}`);
};

/** The card's preview: the whole response flat, or the quote marked between its context. */
export const citationPreview = (citation: AssistantCitation) => ({
  whole: citation.prefix === "" && citation.suffix === "",
  before: citation.prefix ? `…${flat(citation.prefix)}` : "",
  text: flat(citation.text),
  after: citation.suffix ? `${flat(citation.suffix)}…` : "",
});

/** A user message's text cut around its citations, each knowing whether it starts or ends a block. */
export const splitCitations = (text: string) => {
  const segments: Array<
    | { readonly _tag: "text"; readonly text: string }
    | {
        readonly _tag: "citation";
        readonly citation: AssistantCitation;
        readonly leading: boolean;
        readonly trailing: boolean;
      }
  > = [];
  let at = 0;
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    if (start > at) segments.push({ _tag: "text", text: text.slice(at, start) });
    segments.push({
      _tag: "citation",
      citation,
      leading: CITATION_LEADS_BLOCK.test(text.slice(0, start)),
      trailing: CITATION_ENDS_BLOCK.test(text.slice(end)),
    });
    at = end;
  }
  if (at < text.length) segments.push({ _tag: "text", text: text.slice(at) });
  return segments;
};

interface CitationLocation {
  readonly pathname: string;
  readonly hash: string;
}

/**
 * apps/web's pop-out citations: each thread pop-out, by its thread's path, with how to raise
 * its window and the views that read its location. A pop-out leaves the main window's URL alone.
 */
const popoutRoutes = new Map<
  string,
  { readonly reveal: () => void; readonly readers: Set<(location: CitationLocation) => void> }
>();

/** The path of a thread's route, as its view compares locations with it. */
export const threadPath = (environmentId: string, threadId: string) =>
  `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

/** Routes the thread's paths to its pop-out window until the returned function is called. */
export const registerPopoutRoute = (pathname: string, reveal: () => void): (() => void) => {
  const route = { reveal, readers: new Set<(location: CitationLocation) => void>() };
  popoutRoutes.set(pathname, route);
  return () => {
    if (popoutRoutes.get(pathname) === route) popoutRoutes.delete(pathname);
  };
};

/** A thread pop-out's own location, as its citation reveal reads it. */
export const popoutCitationLocations = (pathname: string) =>
  Stream.callback<CitationLocation>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const reader = (location: CitationLocation) => Queue.offerUnsafe(queue, location);
        popoutRoutes.get(pathname)?.readers.add(reader);
        return reader;
      }),
      (reader) => Effect.sync(() => popoutRoutes.get(pathname)?.readers.delete(reader)),
    ),
  );

/** Shows `path` in its thread's pop-out window, if it has one. */
export const routeToPopout = (path: string): boolean => {
  const url = new URL(path, window.location.origin);
  const route = popoutRoutes.get(url.pathname);
  if (route === undefined) return false;
  for (const reader of route.readers) reader({ pathname: url.pathname, hash: url.hash });
  route.reveal();
  return true;
};

export const navigateToPath = (path: string, options?: { readonly replace?: boolean }) => {
  if (routeToPopout(path)) return;
  if (options?.replace === true) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export const OpenCitationSource = Command.make(
  "OpenCitationSource",
  { args: { path: Schema.String, replace: Schema.optional(Schema.Boolean) } },
  ({ path, replace }) =>
    Effect.sync(() => {
      navigateToPath(path, { replace: replace === true });
      return Component.noop;
    }),
);

/** The current location as a citation reveal reads it, now and on each history move. */
export const citationLocations = Stream.callback<{
  readonly pathname: string;
  readonly hash: string;
}>((queue) =>
  // Test hosts have no window.
  typeof window === "undefined"
    ? Effect.void
    : Effect.acquireRelease(
        Effect.sync(() => {
          const offer = () =>
            Queue.offerUnsafe(queue, {
              pathname: window.location.pathname,
              hash: window.location.hash,
            });
          window.addEventListener("popstate", offer);
          window.addEventListener("hashchange", offer);
          offer();
          return offer;
        }),
        (offer) =>
          Effect.sync(() => {
            window.removeEventListener("popstate", offer);
            window.removeEventListener("hashchange", offer);
          }),
      ),
);

const hasContent = (node: Node | null, step: (node: Node) => Node | null) => {
  for (let current = node; current !== null; current = step(current)) {
    if ((current.textContent ?? "").trim().length > 0 || current.nodeName === "IMG") return true;
  }
  return false;
};

/**
 * client-runtime's citationFromViewedThread, read from the page: the quote opens in the thread
 * whose timeline shows the card when that timeline also shows the quoted reply, as a fork's
 * inherited history does. A reply scrolled out of the rendered rows leads to its own thread.
 */
function citationInViewedThread(card: Element, citation: AssistantCitation): AssistantCitation {
  const timeline = card.closest("[data-thread-timeline]");
  const viewed = timeline?.getAttribute("data-thread-timeline") ?? "";
  if (
    timeline === null ||
    timeline === undefined ||
    viewed === "" ||
    viewed === citation.threadId
  ) {
    return citation;
  }
  const source = timeline.querySelector(
    `[data-assistant-citation-source="${CSS.escape(citation.messageId)}"]`,
  );
  return source === null ? citation : { ...citation, threadId: ThreadId.make(viewed) };
}

/** Replaces a rendered citation link with its card. */
export function replaceWithCitationCard(
  anchor: HTMLAnchorElement,
  citation: AssistantCitation,
  resolve: M,
) {
  const leading = !hasContent(anchor.previousSibling, (node) => node.previousSibling);
  const trailing = !hasContent(anchor.nextSibling, (node) => node.nextSibling);
  const { comment, ...quoted } = citation;
  const outer = document.createElement("span");
  outer.className = [
    CITATION_CARD_CLASS.outer,
    leading ? "" : CITATION_CARD_CLASS.leadingGap,
    trailing ? "" : CITATION_CARD_CLASS.trailingGap,
  ]
    .filter(Boolean)
    .join(" ");
  // One copy boundary for the card and its comment, so a copied card carries the comment once.
  outer.dataset.markdownCopy = serializeAssistantCitation(citation);
  outer.dataset.assistantCitation = "";
  const link = document.createElement("a");
  const path = citationPath(citation);
  link.href = path;
  link.className = CITATION_CARD_CLASS.link;
  link.dataset.markdownCopy = serializeAssistantCitation(quoted);
  link.dataset.threadFindIgnore = "";
  link.setAttribute("aria-label", citationCardLabel(citation, resolve));
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    navigateToPath(citationPath(citationInViewedThread(link, citation)));
  });
  const preview = document.createElement("span");
  preview.className = CITATION_CARD_CLASS.preview;
  preview.dir = "auto";
  const parts = citationPreview(citation);
  if (parts.whole) {
    preview.textContent = parts.text;
  } else {
    const mark = document.createElement("mark");
    mark.className = CITATION_CARD_CLASS.mark;
    mark.textContent = parts.text;
    preview.append(parts.before, mark, parts.after);
  }
  link.append(preview);
  outer.append(link);
  if (comment) {
    const note = document.createElement("span");
    note.className = CITATION_CARD_CLASS.comment;
    note.dir = "auto";
    note.textContent = comment;
    outer.append(note);
  }
  anchor.replaceWith(outer);
}
