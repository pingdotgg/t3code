import type { ModelSelection, OrchestrationV2Run } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

/** A composer pick the server accepted with a message; the thread takes it when that run starts. */
export interface SentModelPick {
  readonly messageId: string;
  readonly sequence?: number | undefined;
  readonly modelSelection: ModelSelection;
}

/** The latest sent pick of each thread, by scoped thread key. */
export const sentModelPicksAtom = Atom.make<Readonly<Record<string, SentModelPick>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("sent-model-picks"),
);

export function rememberSentModelPick(
  registry: AtomRegistry.AtomRegistry,
  threadKey: string,
  pick: SentModelPick,
): void {
  registry.update(sentModelPicksAtom, (current) => ({ ...current, [threadKey]: pick }));
}

export function forgetSentModelPick(registry: AtomRegistry.AtomRegistry, threadKey: string): void {
  if (registry.get(sentModelPicksAtom)[threadKey] === undefined) return;
  registry.update(sentModelPicksAtom, ({ [threadKey]: _forgotten, ...rest }) => rest);
}

/** The sent pick while its message is still queued: a follow-up naming the thread's model undoes it. */
export function queuedModelPick(
  sent: SentModelPick | undefined,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">> | undefined,
): ModelSelection | undefined {
  return sent !== undefined &&
    runs?.some((run) => run.status === "queued" && run.userMessageId === sent.messageId)
    ? sent.modelSelection
    : undefined;
}
