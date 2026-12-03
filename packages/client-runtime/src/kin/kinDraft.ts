import { Atom } from "effect/reactivity";

/** Every Kin host uses the same org id, so the environment keeps two hosts' drafts apart. */
export const kinDraftKey = (environmentId: string, orgId: string, chatId: string) =>
  `${environmentId}:${orgId}:${chatId}`;

/**
 * Whether a draft goes when its host is removed from this device (signed out, or left). The next
 * person may sign in to the same host, so it is never kept for them.
 */
export const kinDraftGoesWith = (draftKey: string, environmentId: string): boolean =>
  draftKey.startsWith(`${environmentId}:`);

/** A Kin chat's draft in T3's composer drafts, web's and the phone's: a key no thread has. */
export const KIN_COMPOSER_DRAFT_PREFIX = "kin:";
export const kinComposerDraftKey = (draftKey: string) => `${KIN_COMPOSER_DRAFT_PREFIX}${draftKey}`;

/** Whether a composer draft is a Kin chat's that goes when its host is removed. */
export const kinComposerDraftGoesWith = (composerKey: string, environmentId: string): boolean =>
  composerKey.startsWith(KIN_COMPOSER_DRAFT_PREFIX) &&
  kinDraftGoesWith(composerKey.slice(KIN_COMPOSER_DRAFT_PREFIX.length), environmentId);

/** An unsent body put back in a chat's box, ahead of anything typed since. */
export const kinDraftJoin = (typed: string, body: string): string =>
  typed.trim().length === 0 ? body : `${body}\n\n${typed}`;

/** A prepared question readied in a chat's box: what was typed stays, and it is added once. */
export const kinDraftPrefill = (typed: string, prepared: string): string =>
  typed.includes(prepared) ? typed : kinDraftJoin(typed, prepared);

/**
 * What one Ask readies in a chat: its question added to what was typed, which stays, and its own
 * doc reference or none. The words or reference an earlier Ask readied and nobody touched are
 * replaced, never carried into this one; files the person attached aren't the Ask's and stay.
 */
export const kinAskDraft = <Ref>(
  typed: string,
  ask: {
    readonly question: string | null;
    readonly ref: Ref | null;
    /** The words the last Ask readied in this box, if any. */
    readonly readied?: string | null;
  },
): { readonly text: string; readonly ref: Ref | null } => {
  const untouched =
    ask.readied !== undefined && ask.readied !== null && typed.trim() === ask.readied.trim();
  const left = untouched ? "" : typed;
  return {
    text: ask.question === null ? left : kinDraftPrefill(left, ask.question),
    ref: ask.ref,
  };
};

/** Per chat box: open the photo picker once the box is on screen (Money's Add › Bills). */
export const kinPickPhotosAtom = Atom.family((draftKey: string) =>
  Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`kin:pick-photos:${draftKey}`)),
);

/** Per chat box: the words the last Ask readied there, so the next Ask replaces them untouched. */
export const kinReadiedDraftAtom = Atom.family((draftKey: string) =>
  Atom.make<string | null>(null).pipe(Atom.keepAlive, Atom.withLabel(`kin:readied:${draftKey}`)),
);
