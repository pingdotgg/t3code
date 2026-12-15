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

type Tied = Pick<MoorageWorkThreadTie, "environmentId" | "threadId">;

export const tiedTo = (thread: ScopedThreadRef) => (tie: Tied) =>
  tie.environmentId === thread.environmentId && tie.threadId === thread.threadId;

/** Opens a tied thread; its route also reads an older thread the list has not loaded. */
export function useOpenTiedThread() {
  const navigate = useNavigate();
  return (tie: Tied) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: tie.environmentId, threadId: tie.threadId },
    });
}
