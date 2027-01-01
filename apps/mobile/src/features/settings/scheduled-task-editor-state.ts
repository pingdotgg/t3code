import { rebaseMobileScheduledTaskDraft } from "@t3tools/client-runtime/scheduled-task-draft-rebase";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { NavigationState, PartialState } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";

import { findLinkedRoute } from "../../lib/appLinking";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  editDraft,
  hasScheduledTaskDraftChanges,
  type ScheduledTaskDraft,
} from "./scheduledTaskDraft";

export type ScheduledTaskEditor = {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly draft: ScheduledTaskDraft;
};

type ScheduledTaskEditorSession = {
  readonly id: number;
  /** What the form opened with; fields the user has not changed follow live task updates. */
  readonly initial: ScheduledTaskEditor | null;
  readonly current: ScheduledTaskEditor | null;
  /** Fields of `current` that stay the user's even where they equal `initial` again. */
  readonly kept?: ReadonlySet<PropertyKey> | undefined;
  readonly saving: boolean;
};

export const scheduledTaskEditorSessionAtom = Atom.make<ScheduledTaskEditorSession | null>(
  null,
).pipe(Atom.keepAlive);
let nextEditorId = 0;
let newTaskLinkAwaitsDiscard = false;

export function scheduledTaskEditorHasChanges(
  initial: ScheduledTaskEditor | null,
  current: ScheduledTaskEditor | null,
): boolean {
  return Boolean(
    initial &&
    current &&
    (initial.environmentId !== current.environmentId ||
      hasScheduledTaskDraftChanges(initial.draft, current.draft)),
  );
}

export function startScheduledTaskEditor(next: ScheduledTaskEditor | null): void {
  newTaskLinkAwaitsDiscard = false;
  appAtomRegistry.set(scheduledTaskEditorSessionAtom, {
    id: ++nextEditorId,
    initial: next,
    current: next,
    saving: false,
  });
}

export function updateScheduledTaskEditor(
  update:
    | ScheduledTaskEditor
    | null
    | ((current: ScheduledTaskEditor | null) => ScheduledTaskEditor | null),
  defaultEditor: ScheduledTaskEditor | null,
): void {
  const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
  const previous = session ? session.current : defaultEditor;
  appAtomRegistry.set(scheduledTaskEditorSessionAtom, {
    id: session?.id ?? 0,
    initial: session ? session.initial : previous,
    current: typeof update === "function" ? update(previous) : update,
    kept: session?.kept,
    saving: session?.saving ?? false,
  });
}

/** Takes a live update of the task being edited: what the user changed stays, the rest follows. */
export function rebaseScheduledTaskEditor(environmentId: EnvironmentId, task: ScheduledTask): void {
  const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
  if (!session?.initial || !session.current) return;
  const { initial, current } = session;
  const edited = current.draft.task;
  if (current.environmentId !== environmentId || edited?.id !== task.id || edited === task) return;
  const { base, draft, kept } = rebaseMobileScheduledTaskDraft(
    { base: initial.draft, draft: current.draft, kept: session.kept },
    editDraft(task),
  );
  appAtomRegistry.set(scheduledTaskEditorSessionAtom, {
    ...session,
    initial: { ...initial, draft: base },
    current: { ...current, draft },
    kept,
  });
}

/** The pending save lives with the draft so a new-task link cannot clear the task it writes. */
export function setScheduledTaskEditorSaving(
  saving: boolean,
  defaultEditor: ScheduledTaskEditor | null,
): void {
  const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
  appAtomRegistry.set(
    scheduledTaskEditorSessionAtom,
    session
      ? { ...session, saving }
      : { id: 0, initial: defaultEditor, current: defaultEditor, saving },
  );
}

/**
 * A saved task is the new baseline. Without it a later new-task link reads the saved edits as
 * unsaved, keeps them under "New", and saving there would overwrite the task.
 */
export function markScheduledTaskEditorSaved(): void {
  newTaskLinkAwaitsDiscard = false;
  const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
  if (session) {
    appAtomRegistry.set(scheduledTaskEditorSessionAtom, {
      ...session,
      initial: session.current,
      kept: undefined,
    });
  }
}

export function readScheduledTaskEditor(
  voiceOwnerKey: string,
  defaultEditor: ScheduledTaskEditor | null,
): ScheduledTaskEditor | null {
  const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
  if (`scheduled-task:${session?.id ?? 0}` !== voiceOwnerKey) return null;
  return session ? session.current : defaultEditor;
}

/**
 * A new-task link starts a fresh editor, or a warm app reopens the last task's draft under
 * "New" and saves over it. Links parse before the open editor's removal guard runs, so
 * unsaved changes stay until the user discards them there.
 */
export function takeScheduledTaskNewLink(
  state: PartialState<NavigationState> | undefined,
): PartialState<NavigationState> | undefined {
  if (findLinkedRoute(state, ["SettingsScheduledTaskNew"])) {
    const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom);
    // The open editor's removal guard refuses the link while the save is pending.
    if (session?.saving) return state;
    if (session && scheduledTaskEditorHasChanges(session.initial, session.current)) {
      newTaskLinkAwaitsDiscard = true;
    } else {
      appAtomRegistry.set(scheduledTaskEditorSessionAtom, null);
    }
  }
  return state;
}

/** Drops unsaved changes; a new-task link that waited on them then opens a fresh editor. */
export function discardScheduledTaskEditor(): void {
  if (newTaskLinkAwaitsDiscard) {
    newTaskLinkAwaitsDiscard = false;
    appAtomRegistry.set(scheduledTaskEditorSessionAtom, null);
    return;
  }
  startScheduledTaskEditor(null);
}
