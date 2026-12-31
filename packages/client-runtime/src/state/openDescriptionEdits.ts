import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

interface OpenDescriptionEditScope {
  readonly environmentId: EnvironmentId;
  /** The thread or list page whose panel holds the editor: another panel edits on its own. */
  readonly panelRef: ScopedThreadRef;
  readonly pullRequestUrl: string;
}

/** An editor left open on a pull request's description. Session-only. */
export interface OpenDescriptionEdit {
  readonly key: string;
  /** The body the editor opened from. */
  readonly body: string;
  /** Written in place, so typing notifies nobody. */
  text: string;
}

const openEdits = Atom.make<ReadonlyMap<string, OpenDescriptionEdit>>(new Map()).pipe(
  Atom.keepAlive,
);
const openEditFamily = Atom.family((key: string) =>
  Atom.make((get) => get(openEdits).get(key) ?? null),
);

function openDescriptionEditKey(scope: OpenDescriptionEditScope) {
  const { environmentId, panelRef, pullRequestUrl } = scope;
  return JSON.stringify([environmentId, panelRef.environmentId, panelRef.threadId, pullRequestUrl]);
}

export function openDescriptionEditAtom(scope: OpenDescriptionEditScope) {
  return openEditFamily(openDescriptionEditKey(scope));
}

export function openDescriptionEdit(
  registry: AtomRegistry.AtomRegistry,
  scope: OpenDescriptionEditScope,
  body: string,
): OpenDescriptionEdit {
  const edit = { key: openDescriptionEditKey(scope), body, text: body };
  registry.set(openEdits, new Map(registry.get(openEdits)).set(edit.key, edit));
  return edit;
}

export function typeDescriptionEdit(edit: OpenDescriptionEdit, text: string) {
  edit.text = text;
}

export function closeDescriptionEdit(
  registry: AtomRegistry.AtomRegistry,
  edit: OpenDescriptionEdit,
) {
  const edits = registry.get(openEdits);
  // An editor opened since then has its own text.
  if (edits.get(edit.key) !== edit) return;
  const remaining = new Map(edits);
  remaining.delete(edit.key);
  registry.set(openEdits, remaining);
}

/** Text typed since the save, in a panel that came back meanwhile, was not saved and stays. */
export function closeSavedDescriptionEdit(
  registry: AtomRegistry.AtomRegistry,
  edit: OpenDescriptionEdit,
  saved: string,
) {
  if (edit.text === saved) closeDescriptionEdit(registry, edit);
}

export function clearOpenDescriptionEditsEnvironment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  const prefix = `[${JSON.stringify(environmentId)},`;
  const edits = registry.get(openEdits);
  const remaining = new Map([...edits].filter(([key]) => !key.startsWith(prefix)));
  if (remaining.size !== edits.size) registry.set(openEdits, remaining);
}
