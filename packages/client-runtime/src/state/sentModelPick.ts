import type { ModelSelection } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentThreadStructure } from "./models.ts";

/** The accepted message that carried a composer's model pick. */
export interface SentModelPick {
  readonly messageId: string;
  readonly sequence: number;
}

/**
 * Calls `onSettled` once the message's run took the pick: the thread caught up with the send and
 * the run left the queue. Until then a follow-up naming the thread's own model would undo the pick.
 */
export function watchSentModelPick(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sent: SentModelPick;
  readonly sequenceAtom: Atom.Atom<number>;
  readonly threadAtom: Atom.Atom<EnvironmentThreadStructure | null>;
  /** The thread list streams apart from the open thread, and composers read the model from it. */
  readonly threadShellAtom: Atom.Atom<{ readonly modelSelection: ModelSelection } | null>;
  readonly onSettled: () => void;
}): () => void {
  const { sent } = input;
  const runsAtom = Atom.make((get) => get(input.threadAtom)?.projection.runs);
  // The sent message's run is among the newest, and keeps its place while it waits in the queue.
  let index = -1;
  const startedAtom = Atom.make((get) => {
    const runs = get(runsAtom);
    if (runs === undefined) return false;
    if (runs[index]?.userMessageId !== sent.messageId) {
      index = runs.findLastIndex((run) => run.userMessageId === sent.messageId);
    }
    return runs[index]?.status !== "queued";
  });
  const settledAtom = Atom.make((get) => {
    if (get(input.sequenceAtom) < sent.sequence || !get(startedAtom)) return false;
    const model = get(input.threadAtom)?.projection.thread.modelSelection;
    const listed = get(input.threadShellAtom)?.modelSelection;
    return model !== undefined && listed !== undefined && modelSelectionsEqual(model, listed);
  });
  return input.registry.subscribe(
    settledAtom,
    (settled) => {
      if (settled) input.onSettled();
    },
    { immediate: true },
  );
}
