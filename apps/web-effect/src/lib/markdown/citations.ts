import { Command, Component } from "@effect/ui";
import type { AssistantCitation } from "@t3tools/contracts";
import {
  assistantCitationLabel,
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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

/** The source thread's route; apps/web adds a hash that reveals the quote there. */
export const citationPath = (citation: AssistantCitation) =>
  `/${encodeURIComponent(citation.environmentId)}/${encodeURIComponent(citation.threadId)}`;

export const citationCardLabel = (citation: AssistantCitation, resolve: MFunctionType) => {
  const { comment: _comment, ...quoted } = citation;
  return resolve(msg("Go to quoted response: {label}", { label: assistantCitationLabel(quoted) }));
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

export const navigateToPath = (path: string) => {
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

export const OpenCitationSource = Command.make(
  "OpenCitationSource",
  { args: { path: Schema.String } },
  ({ path }) =>
    Effect.sync(() => {
      navigateToPath(path);
      return Component.noop;
    }),
);

const hasContent = (node: Node | null, step: (node: Node) => Node | null) => {
  for (let current = node; current !== null; current = step(current)) {
    if ((current.textContent ?? "").trim().length > 0 || current.nodeName === "IMG") return true;
  }
  return false;
};

/** Replaces a rendered citation link with its card. */
export function replaceWithCitationCard(
  anchor: HTMLAnchorElement,
  citation: AssistantCitation,
  resolve: MFunctionType,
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
    navigateToPath(path);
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
