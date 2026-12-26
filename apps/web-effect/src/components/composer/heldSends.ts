import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";

import { UploadedAttachment } from "../../model.ts";

/** A file a held send waits for, by the id the page's queue uploads it under. */
export const HeldUpload = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["image", "file"]),
  /** The chips in the text that stand for it, which its attachment takes over. */
  replaces: Schema.Array(Schema.String),
});
export type HeldUpload = typeof HeldUpload.Type;

/** A held send that failed, with what goes back into its draft. */
export const HeldSendFailure = Schema.Struct({
  id: Schema.String,
  message: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(UploadedAttachment),
  previews: Schema.Record(Schema.String, Schema.String),
  waiting: Schema.Array(HeldUpload),
});
export type HeldSendFailure = typeof HeldSendFailure.Type;

const failuresAtom = Atom.family((_owner: string) =>
  Atom.make<ReadonlyArray<HeldSendFailure>>([]).pipe(Atom.keepAlive),
);

/**
 * apps/web's restoreComposerDraft for a send that waited on uploads: it may fail after its
 * composer left, so the failure waits here, by the draft's key, until that draft takes it back.
 */
export const HeldSendFailures = UiAtom.family(failuresAtom, {
  name: "HeldSendFailures",
  schema: Schema.Array(HeldSendFailure),
});
