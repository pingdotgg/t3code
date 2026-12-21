import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const SAVED_VIEW_NAME_MAX_LENGTH = 80;

export const SavedViewIdentity = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SAVED_VIEW_NAME_MAX_LENGTH)),
});

export function savedViewNameError(
  name: string,
  views: ReadonlyArray<typeof SavedViewIdentity.Type>,
  editingId?: string,
  resolve: MFunctionType = mFallback,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return resolve(msg("Enter a name for this view."));
  if (trimmed.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    return resolve(msg("Use {max} characters or fewer.", { max: SAVED_VIEW_NAME_MAX_LENGTH }));
  }
  return views.some(
    (view) => view.id !== editingId && view.name.toLowerCase() === trimmed.toLowerCase(),
  )
    ? resolve(msg("A view with this name already exists."))
    : null;
}

/** The view a list shows as chosen: the one picked or last matched, else the first match. */
export function savedViewSelection<View extends { readonly id: string }>(
  views: ReadonlyArray<View>,
  selectedId: string | null,
  matches: (view: View) => boolean,
): { readonly view: View | undefined; readonly modified: boolean } {
  const selected = views.find((view) => view.id === selectedId);
  if (selected) return { view: selected, modified: !matches(selected) };
  return { view: views.find(matches), modified: false };
}
