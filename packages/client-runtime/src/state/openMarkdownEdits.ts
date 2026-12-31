import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

interface OpenMarkdownEditScope {
  readonly environmentId: EnvironmentId;
  /** The thread or list page whose panel holds the editor: another panel edits on its own. */
  readonly panelRef: ScopedThreadRef;
  /** The pull request or issue. */
  readonly url: string;
  readonly field: string;
}

/** An editor left open on a description or comment. Session-only. */
export interface OpenMarkdownEdit {
  readonly key: string;
  /** The body the editor opened from. */
  readonly body: string;
  /** Which of the comments sharing a scope is open. */
  readonly commentId: string | undefined;
  /** Written in place, so typing notifies nobody. Absent until something is typed. */
  text: string | undefined;
}

const openEdits = Atom.make<ReadonlyMap<string, OpenMarkdownEdit>>(new Map()).pipe(Atom.keepAlive);
const openEditFamily = Atom.family((key: string) =>
  Atom.make((get) => get(openEdits).get(key) ?? null),
);

function openMarkdownEditKey({ environmentId, panelRef, url, field }: OpenMarkdownEditScope) {
  return JSON.stringify([environmentId, panelRef.environmentId, panelRef.threadId, url, field]);
}

export function openMarkdownEditAtom(scope: OpenMarkdownEditScope) {
  return openEditFamily(openMarkdownEditKey(scope));
}

export function openMarkdownEdit(
  registry: AtomRegistry.AtomRegistry,
  scope: OpenMarkdownEditScope,
  body: string,
  commentId?: string,
): OpenMarkdownEdit {
  const edit = { key: openMarkdownEditKey(scope), body, commentId, text: undefined };
  registry.set(openEdits, new Map(registry.get(openEdits)).set(edit.key, edit));
  return edit;
}

export function typeMarkdownEdit(edit: OpenMarkdownEdit, text: string) {
  edit.text = text;
}

export function closeMarkdownEdit(registry: AtomRegistry.AtomRegistry, edit: OpenMarkdownEdit) {
  const edits = registry.get(openEdits);
  // An editor opened since then has its own text.
  if (edits.get(edit.key) !== edit) return;
  const remaining = new Map(edits);
  remaining.delete(edit.key);
  registry.set(openEdits, remaining);
}

/** Text typed since the save, in a panel that came back meanwhile, was not saved and stays. */
export function closeSavedMarkdownEdit(
  registry: AtomRegistry.AtomRegistry,
  edit: OpenMarkdownEdit,
  saved: string,
) {
  if (edit.text === undefined || edit.text === saved) closeMarkdownEdit(registry, edit);
}

export function clearOpenMarkdownEditsEnvironment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  const prefix = `[${JSON.stringify(environmentId)},`;
  const edits = registry.get(openEdits);
  const remaining = new Map([...edits].filter(([key]) => !key.startsWith(prefix)));
  if (remaining.size !== edits.size) registry.set(openEdits, remaining);
}
