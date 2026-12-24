import { type ThemeDraft, themeDraft } from "@t3tools/client-runtime/theme-editor";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/registry.ts";

interface ThemeEditor {
  readonly initial: ThemeDraft;
  readonly draft: ThemeDraft;
}

/** The theme being edited. It outlives the sheet, so one closed by a swipe can open again as it was. */
export const themeEditorAtom = Atom.make<ThemeEditor | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:theme-editor"),
);

/** Starts a draft; the caller then opens the ThemeEditor route. */
export function startThemeEditor(theme: ThemeDefinition | null): void {
  const initial = themeDraft(theme);
  appAtomRegistry.set(themeEditorAtom, { initial, draft: initial });
}

export function updateThemeDraft(change: (draft: ThemeDraft) => ThemeDraft): void {
  const editor = appAtomRegistry.get(themeEditorAtom);
  if (editor === null) return;
  appAtomRegistry.set(themeEditorAtom, { ...editor, draft: change(editor.draft) });
}
