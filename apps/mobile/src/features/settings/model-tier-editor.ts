import type { EnvironmentId, ModelTier } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";

export interface ModelTierEditor {
  readonly environmentId: EnvironmentId;
  /** The tier as it was saved when the editor opened, or null for a new one. */
  readonly saved: ModelTier | null;
  readonly draft: ModelTier;
}

/** In an atom, so the draft survives while the model picker route is on top. */
export const modelTierEditorAtom = Atom.make<ModelTierEditor | null>(null).pipe(Atom.keepAlive);

const EMPTY_TIER: ModelTier = { name: "", description: "", modelSelection: null };

export function startModelTierEditor(environmentId: EnvironmentId, saved: ModelTier | null): void {
  appAtomRegistry.set(modelTierEditorAtom, { environmentId, saved, draft: saved ?? EMPTY_TIER });
}

export function updateModelTierDraft(update: (draft: ModelTier) => ModelTier): void {
  const editor = appAtomRegistry.get(modelTierEditorAtom);
  if (editor) appAtomRegistry.set(modelTierEditorAtom, { ...editor, draft: update(editor.draft) });
}

export function modelTierEditorHasChanges({ saved, draft }: ModelTierEditor): boolean {
  return JSON.stringify(draft) !== JSON.stringify(saved ?? EMPTY_TIER);
}
