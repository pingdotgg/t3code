import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useThreadHistory } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import { nextHistoryLoad } from "@t3tools/client-runtime/preview/canvas-arrival";
/** Do not page through an entire conversation just because its Canvas was opened. */
export function useEarlierDesigns(ref: ScopedThreadRef | null): (() => void) | null {
  const next = nextHistoryLoad(useThreadHistory(ref));
  const loadEarlier = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier designs",
    reportFailure: true,
  });
  if (!next || !ref) return null;
  return () => {
    void loadEarlier({
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        ...(next.gapSeamItemId === undefined ? {} : { gapSeamItemId: next.gapSeamItemId }),
      },
    });
  };
}
