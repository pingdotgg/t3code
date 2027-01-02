import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const SAVED_VIEW_NAME_MAX_LENGTH = 80;

export const SavedViewIdentity = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SAVED_VIEW_NAME_MAX_LENGTH)),
});

export function savedViewNameError(
  name: string,
  views: ReadonlyArray<typeof SavedViewIdentity.Type>,
  editingId?: string,
  resolve: M = mSource,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return resolve(msg("Enter a name for this view."));
  if (trimmed.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    return resolve(msg`Use ${{ max: SAVED_VIEW_NAME_MAX_LENGTH }} characters or fewer.`);
  }
  return views.some(
    (view) => view.id !== editingId && view.name.toLowerCase() === trimmed.toLowerCase(),
  )
    ? resolve(msg("A view with this name already exists."))
    : null;
}

/** A cleared selection suppresses automatic matching until another view is chosen. */
export function savedViewSelection<View extends { readonly id: string }>(
  views: ReadonlyArray<View>,
  selectedId: string | null | false,
  matches: (view: View) => boolean,
): { readonly view: View | undefined; readonly modified: boolean } {
  if (selectedId === false) return { view: undefined, modified: false };
  const selected = views.find((view) => view.id === selectedId);
  if (selected) return { view: selected, modified: !matches(selected) };
  return { view: views.find(matches), modified: false };
}
