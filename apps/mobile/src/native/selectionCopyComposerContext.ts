import type { ComposerContextClipboardFragment } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import type { SelectionCopyEvent } from "react-native-enriched-markdown";
import { restoreLeadingSlashSkillLinks } from "../lib/enrichedLinkPresentation";

/**
 * Attaches T3 context metadata when a copied selection includes a context reference backed by
 * `fragment`, canonicalizing matched link labels to their record labels. Synthetic `/skill`
 * markdown links from user messages are restored to their original `/skill` text first, so the
 * synthetic URL never reaches the clipboard. Selections that change neither leave it untouched.
 */
export function writeCopiedSelectionComposerContext(
  event: Pick<SelectionCopyEvent, "format" | "text">,
  fragment: ComposerContextClipboardFragment,
  attach: (
    text: string,
    fragment: ComposerContextClipboardFragment,
    expectedText: string,
  ) => Promise<void>,
  rewriteClipboard?: (text: string, expectedText: string) => void,
): boolean {
  if (event.format === "imageUrls") return false;
  const recordById = new Map(fragment.records.map((record) => [record.contextId, record]));
  let matched = false;
  const canonical = replaceComposerContextReferences(event.text, (reference) => {
    const record = recordById.get(reference.contextId);
    if (!record) return reference.source;
    matched = true;
    return formatComposerContextReference({ ...reference, label: record.label });
  });
  const restored = restoreLeadingSlashSkillLinks(canonical);
  const restoredSlashSkill = restored !== canonical;
  if (!matched && !restoredSlashSkill) return false;
  if (restoredSlashSkill && rewriteClipboard) {
    rewriteClipboard(restored, event.text);
    return true;
  }
  if (!matched) return false;
  void attach(restored, fragment, event.text).catch(() => {});
  return true;
}
