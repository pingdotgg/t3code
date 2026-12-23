import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import type { SelectionCopyEvent } from "react-native-enriched-markdown";

/**
 * Attaches T3 context metadata when a copied selection includes a context reference backed by
 * `fragment`, canonicalizing matched link labels to their record labels. Selections without
 * matching records leave the native clipboard untouched.
 */
export function writeCopiedSelectionComposerContext(
  event: Pick<SelectionCopyEvent, "format" | "text">,
  fragment: ComposerContextClipboardFragment,
  attach: (
    text: string,
    fragment: ComposerContextClipboardFragment,
    expectedText: string,
  ) => Promise<void>,
  expand?: (reference: { readonly kind: string; readonly contextId: string }) => string | undefined,
): boolean {
  if (event.format === "imageUrls") return false;
  const recordById = new Map(fragment.records.map((record) => [record.contextId, record]));
  let matched = false;
  const expanded = expand
    ? replaceComposerContextReferences(
        event.text,
        (reference) => expand(reference) ?? reference.source,
      )
    : event.text;
  const canonical = replaceComposerContextReferences(expanded, (reference) => {
    const record = recordById.get(reference.contextId);
    if (!record) return reference.source;
    matched = true;
    return formatComposerContextReference({ ...reference, label: record.label });
  });
  if (!matched) return false;
  void attach(canonical, fragment, event.text).catch(() => {});
  return true;
}
