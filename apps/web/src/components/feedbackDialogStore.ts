import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const feedbackTargetAtom = Atom.make(
  (get) => get(managedRelaySessionAtom)?.accountId ?? null,
);
export const feedbackDialogAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export function showFeedback(accountId: string | null) {
  appAtomRegistry.set(feedbackDialogAtom, accountId);
}
