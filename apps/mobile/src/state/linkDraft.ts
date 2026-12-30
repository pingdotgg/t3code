import { EMPTY_LINK_DRAFT, type LinkDraft } from "@t3tools/client-runtime/link-form";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

/** The link form of each environment, kept while the app runs so going back loses nothing. */
export const linkDraftAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<LinkDraft>(EMPTY_LINK_DRAFT).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:link-draft:${environmentId}`),
  ),
);
