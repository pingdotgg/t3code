import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";

const markAtom = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/**
 * apps/web's follow-up drafts, by the composer draft's key: a draft begun while its thread's turn
 * ran stays a follow-up when its composer unmounts and comes back, until the draft is emptied.
 */
export const FollowUpDrafts = UiAtom.family(markAtom, {
  name: "FollowUpDrafts",
  schema: Schema.Boolean,
});
