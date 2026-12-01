import type { ComposerContextClipboardFragment } from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { SelectionCopyEvent } from "react-native-enriched-markdown";

/**
 * Rewrites the clipboard with T3 context metadata when a copied selection includes a context
 * reference backed by `fragment`. Selections without matching records keep the native clipboard.
 */
export function writeCopiedSelectionComposerContext(
  event: Pick<SelectionCopyEvent, "format" | "text">,
  fragment: ComposerContextClipboardFragment,
  write: (text: string, fragment: ComposerContextClipboardFragment) => Promise<void>,
): boolean {
  if (event.format === "imageUrls") return false;
  const recordIds = new Set(fragment.records.map((record) => record.contextId));
  const hasReferencedRecord = collectComposerContextReferences(event.text).some((reference) =>
    recordIds.has(reference.contextId),
  );
  if (!hasReferencedRecord) return false;
  void write(event.text, fragment).catch(() => {});
  return true;
}
