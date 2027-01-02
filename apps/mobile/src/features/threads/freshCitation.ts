import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { insertComposerCitation } from "../../state/use-composer-drafts";

/** A citation just inserted by Cite, located by where its chip landed in the draft. */
export interface FreshCitation {
  readonly draftKey: string;
  readonly citation: AssistantCitation;
  readonly source: string;
  readonly start: number;
}

/** The quote whose comment is open. Shared, so a full-screen preview can open it on the thread behind. */
export const freshCitationAtom = Atom.make<FreshCitation | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:fresh-citation"),
);

/** Adds the quote to the draft and opens its comment; false when it would not fit. */
export function citeInDraft(draftKey: string, citation: AssistantCitation): boolean {
  const inserted = insertComposerCitation(draftKey, citation);
  if (!inserted) return false;
  appAtomRegistry.set(freshCitationAtom, { draftKey, citation, ...inserted });
  return true;
}

export const freshCitationSource = (fresh: FreshCitation, comment: string) =>
  serializeAssistantCitation(withAssistantCitationComment(fresh.citation, comment));

/**
 * Where the chip is in the draft now. A paste that lands while the sheet is open moves it, so this
 * takes the copy nearest its old place; null once the chip is gone.
 */
export function freshCitationStart(text: string, fresh: FreshCitation): number | null {
  let nearest: number | null = null;
  for (let at = text.indexOf(fresh.source); at !== -1; at = text.indexOf(fresh.source, at + 1)) {
    if (nearest === null || Math.abs(at - fresh.start) < Math.abs(nearest - fresh.start)) {
      nearest = at;
    }
  }
  return nearest;
}
