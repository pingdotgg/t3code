import { LanGroupAttachment, type LanGroupId, LanGroupMention } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** What the message box holds for a group while it is not sent: kept on this machine only. */
export const ComposerDraft = Schema.Struct({
  text: Schema.String,
  picked: Schema.Array(
    Schema.Struct({
      start: Schema.Number,
      end: Schema.Number,
      label: Schema.String,
      mention: LanGroupMention,
    }),
  ),
  /** Files already on the host, waiting for this message. */
  attachments: Schema.Array(LanGroupAttachment),
});
export type ComposerDraft = typeof ComposerDraft.Type;

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: "", picked: [], attachments: [] };

const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(ComposerDraft));
const draftKey = (groupId: LanGroupId) => `t3.lanGroup.draft.${groupId}`;

export function readComposerDraft(groupId: LanGroupId): ComposerDraft {
  try {
    const stored = localStorage.getItem(draftKey(groupId));
    return stored === null
      ? EMPTY_COMPOSER_DRAFT
      : Option.getOrElse(decodeDraft(stored), () => EMPTY_COMPOSER_DRAFT);
  } catch {
    return EMPTY_COMPOSER_DRAFT;
  }
}

/** Saves the draft, or forgets it once empty. */
export function writeComposerDraft(groupId: LanGroupId, draft: ComposerDraft): void {
  try {
    if (draft.text === "" && draft.attachments.length === 0) {
      localStorage.removeItem(draftKey(groupId));
    } else {
      localStorage.setItem(draftKey(groupId), JSON.stringify(draft));
    }
  } catch {
    // Storage full or blocked: the draft lives as long as the screen.
  }
}
