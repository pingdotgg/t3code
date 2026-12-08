import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { commands, useWorkstreamState } from "./state";
import { randomUUID } from "../../lib/utils";
import { CommandId, type WorkstreamThread } from "@t3tools/contracts";
import { workstreamTagChanges, readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readThreadShell } from "../../state/entities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { getClientSettings } from "../../hooks/useSettings";
export function useWorkstreamMoves() {
  const dispatch = useStableCallback(
    useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
      reportFailure: false,
    }),
  );
  const forget = useStableCallback(useAtomCommand(commands.forget, { reportFailure: false }));
  return useStableCallback(
    async (
      threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[],
      name: string | null | undefined,
      automatic: boolean = false,
    ) => {
      const organizer = useWorkstreamState.getState().organizer;
      if (!automatic && organizer) {
        const cleared = await forget({
          environmentId: organizer,
          input: {
            threads: threads.map((t) => ({ environmentId: t.environmentId, threadId: t.threadId })),
          },
        });
        if (cleared._tag !== "Success") return [...threads];
        useWorkstreamState.setState((s) => ({
          status: s.status
            ? {
                ...s.status,
                placements: s.status.placements.filter(
                  (p) =>
                    !threads.some(
                      (t) => t.environmentId === p.environmentId && t.threadId === p.threadId,
                    ),
                ),
              }
            : null,
        }));
      }
      const failed: (typeof threads)[number][] = [];
      for (const t of threads) {
        if (automatic && !getClientSettings().workstreamsEnabled) break;
        const tags =
          readThreadShell(scopeThreadRef(t.environmentId, t.threadId))?.source.tags ?? t.tags;
        if (automatic && readWorkstreamTag(tags) !== undefined) continue;
        let ok = true;
        for (const change of workstreamTagChanges(tags, name, automatic)) {
          const r = await dispatch({
            environmentId: t.environmentId,
            input: {
              type: "thread.tag.set",
              commandId: CommandId.make(randomUUID()),
              threadId: t.threadId,
              tag: change.tag,
              tagged: change.enabled,
            },
          });
          if (r._tag !== "Success") {
            ok = false;
            break;
          }
        }
        if (!ok) failed.push(t);
      }
      return failed;
    },
  );
}
