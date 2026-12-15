import type {
  MoorageWorkThreadHow,
  MoorageWorkThreadTie,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

export const HOW_LABEL: Record<MoorageWorkThreadHow, string> = {
  filed: "Filed here",
  worked_on: "Worked on here",
  handed: "Handed to another thread",
};

export const tiedTo =
  (thread: ScopedThreadRef) => (tie: Pick<MoorageWorkThreadTie, "environmentId" | "threadId">) =>
    tie.environmentId === thread.environmentId && tie.threadId === thread.threadId;

/** The thread an item names; its route also opens a draft not sent yet, or an older thread. */
export function useOpenTiedThread() {
  const navigate = useNavigate();
  return (tie: Pick<MoorageWorkThreadTie, "environmentId" | "threadId">) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: tie.environmentId, threadId: tie.threadId },
    });
}
